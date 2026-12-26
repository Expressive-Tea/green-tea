import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Bus, EventPayload } from '../bus';
import type { Logger } from '../logger';
import { HttpError } from '../signals';
import { connectSocket, type SocketCtor } from '../http/ws-adapter';
import { sendWhenDrained, trySendFrame, type WsSocket } from '../http/ws-core';
import { encode, decode, MESH_PROTOCOL_VERSION, type Manifest, type RequestEnvelope, type Frame } from './protocol';
import { MeshStreamReader } from './stream';

/**
 * Client handle to a remote mesh server: its manifest, an RPC caller, and a close().
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface Link {
  manifest: Manifest;
  rpc(kind: 'scope' | 'route', name: string, ctx: RequestEnvelope, signal?: AbortSignal): Promise<unknown>;
  close(): void;
}

/**
 * What tells a call its client left. Node passes the response and Deno the Request itself, both
 * polled by the link's sweep instead of listened on per call; anything else passes an AbortSignal.
 */
export type RequestAbort = AbortSignal | ServerResponse | Request;

export interface AppLink extends Link {
  rpc(kind: 'scope' | 'route', name: string, ctx: RequestEnvelope, abort?: RequestAbort): Promise<unknown>;
  /** Whether a session is adopted right now, so an RPC would go out instead of answering 503. */
  up(): boolean;
  /** RPCs not yet settled, waiting for a slot included, which `least-inflight` balancing reads (#104). */
  inflight(): number;
}

/**
 * Marks the 503 of a call that was sent and then cut off by its session ending. Such a call may
 * have run on the teapot, so a pool retries it on another member only when it is a GET or HEAD
 * route (#105). A call refused before it was sent carries no mark and is always safe to retry.
 */
export const MESH_CALL_DROPPED = Symbol('mesh.callDropped');

export function wasDropped(error: unknown): boolean {
  return typeof error === 'object' && error !== null && MESH_CALL_DROPPED in error;
}

/**
 * Backoff bounds for reconnection. `false` disables reconnecting entirely.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface ReconnectOptions {
  /** Delay before the first retry; doubles from here (default: 500ms). */
  initialDelayMs?: number;
  /** Ceiling the doubling stops at (default: 30s). */
  maxDelayMs?: number;
}

/**
 * What to do when a reconnecting teapot answers with a manifest that no longer backs the graph.
 *
 * `'refuse'` (default) hangs up on that session and keeps retrying. `'reconcile'` (#106) takes the
 * manifest as it is: a pool routes each step and route only to the members that export it, and a
 * step no member exports answers 503 until one does. The graph itself stays as boot built it.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export type ManifestPolicy = 'refuse' | 'reconcile';

/**
 * A connection failure the peer decided, rather than one the network caused.
 *
 * The distinction is what boot retry needs: a refused secret or a version mismatch will fail
 * identically forever, so retrying one spends a deploy's patience to reach the same error. It is
 * derived from whether the socket ever *opened* — a peer that accepted the connection and then hung
 * up before the manifest rejected us on purpose; one that never accepted it may simply not be up.
 */
export function isPermanentRefusal(error: unknown): boolean {
  return (error as { meshRefused?: boolean } | undefined)?.meshRefused === true;
}

/** Tag an error as a decision by the peer, so the caller does not retry it. */
function refused(message: string): Error {
  const error = new Error(message) as Error & { meshRefused: boolean };
  error.meshRefused = true;

  return error;
}

/** One RPC awaiting a response or an open stream's terminal frame. */
type PendingEntry = {
  /** The token or route asked for. Kept so an error can be reported by name — the frame only carries the id. */
  name: string;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  abort?: AbortSource;
  /** Set only when the call has an abort source to listen on. */
  onAbort: (() => void) | undefined;
  /** The sweep generation the call was sent in; a Deno request is only read once it is two old. */
  gen: number;
  stream?: MeshStreamReader;
  /** `performance.now()` when sent, or 0 when nothing listened to RPC events then (#97). */
  started: number;
  /** The request's ids, for the RPC events. */
  correlation: RequestEnvelope['correlation'];
};

type RpcReqFrame = Extract<Frame, { type: 'rpc-req' }>;

/** Calls held back per slot the teapot has. Past that the teacup is overloaded, and waiting only hides it. */
const WAITING_PER_SLOT = 4;

/**
 * A link's unsettled calls, by id. The teapot refuses a peer's calls past `maxInflightPerPeer`, so
 * the ones that do not fit wait here, in order, and go out as slots free up. A route whose remote
 * steps overlap (#147) holds several slots, so it reaches the limit with few clients.
 */
class PendingCalls extends Map<string, PendingEntry> {
  /** The teapot's limit; none when it did not announce one. */
  slots = Infinity;
  /** Registered above but not sent yet. */
  readonly waiting = new Map<string, RpcReqFrame>();
  /** Given up here and still running on the teapot, which holds their slots until it says so. */
  readonly cancelled = new Set<string>();

  constructor(readonly obs: { bus?: Bus; url: string }) {
    super();
  }

  full(): boolean {
    return this.size - this.waiting.size + this.cancelled.size >= this.slots;
  }

  /** Whether waiting makes sense: there is room, and some slot is not held by an open stream. */
  canWait(): boolean {
    if (this.waiting.size >= this.slots * WAITING_PER_SLOT) return false;
    if (this.cancelled.size) return true;
    for (const [id, entry] of this) if (!entry.stream && !this.waiting.has(id)) return true;
    return false;
  }

  /** The teapot is done with a call: send what was waiting for its slot. */
  release(id: string, socket: WsSocket): void {
    if (this.cancelled.size) this.cancelled.delete(id);

    for (const [next, frame] of this.waiting) {
      if (this.full()) return;
      this.waiting.delete(next);
      sendRpcRequest(socket, this, frame);
    }
  }

  /** The session is over, and every slot with it. */
  reset(): void {
    this.clear();
    this.waiting.clear();
    this.cancelled.clear();
  }
}

const noSlot = (name: string): HttpError =>
  new HttpError(503, `mesh: too many concurrent calls to the teapot: '${name}' got no slot`, undefined, {
    'retry-after': '1',
  });

/**
 * The `mesh:rpc` / `mesh:rpc:error` payload for one call (#97). A plain function over plain fields:
 * a closure per call measured ~4% of mesh RPC throughput, for events most apps never listen to.
 */
function rpcEvent(entry: Pick<PendingEntry, 'name' | 'started' | 'correlation'>, url: string): EventPayload {
  return {
    name: entry.name,
    url,
    durationMs: entry.started ? performance.now() - entry.started : undefined,
    requestId: entry.correlation?.requestId,
    traceId: entry.correlation?.traceId,
  };
}

/** Whether anything listens to RPC events, so a call is worth timing. */
function observed(bus: Bus | undefined): boolean {
  return bus !== undefined && (bus.hasListeners('mesh:rpc') || bus.hasListeners('mesh:rpc:error'));
}

type AbortSource = AbortSignal | Request | Socket;

/**
 * Node: the response's socket, not the response. Holding the response in the pending entry cost
 * ~3.5% of mesh RPC throughput in GC; the socket outlives the request, so referencing it is free.
 * HTTP/1.1 only reports a client leaving by closing the socket, so the signal is the same.
 * `null` means the client is already gone.
 */
function abortSource(abort: RequestAbort | undefined): AbortSource | null | undefined {
  if (!abort || 'aborted' in abort || 'signal' in abort) return abort;
  const socket = abort.socket;
  if (socket && !socket.destroyed) return socket;
  return abort.writableFinished ? undefined : null;
}

/** Per-link state for noticing Node and Deno clients that left while their RPC waits. */
interface ClientSweep {
  pending: PendingCalls;
  state: LinkState;
  obs: { bus?: Bus; url: string };
  timer: ReturnType<typeof setInterval> | undefined;
  /** Ticks so far, so a call's age is counted in sweeps rather than timed per call. */
  gen: number;
}

/**
 * Node: poll waiting calls for a closed response instead of listening on each one. A 'close'
 * listener per response cost ~4% of mesh RPC throughput; a sweep costs nothing per call, and
 * a call that ends before the first sweep never needed cancelling. A call is cancelled at most
 * SWEEP_MS after its client leaves.
 *
 * Deno: the same sweep, over the Request. Its first `signal` read starts a native cancellation
 * op, so it is read only for a call that has outlived a whole sweep (two generations), and then
 * polled. A per-request wrapper with its own batch timer and a listener per call cost ~5% of
 * Deno mesh RPC throughput (jarvis, 2026-12-20). A Deno call is cancelled at most ~3 × SWEEP_MS
 * after its client leaves.
 */
const SWEEP_MS = 50;

function armSweep(sweep: ClientSweep): void {
  if (sweep.timer) return;
  sweep.timer = setInterval(sweepClients, SWEEP_MS, sweep);
  sweep.timer.unref?.();
}

function sweepClients(sweep: ClientSweep): void {
  let waiting = false;
  const gen = ++sweep.gen;

  for (const [id, entry] of sweep.pending) {
    const abort = entry.abort;
    if (!abort || 'aborted' in abort) continue;
    if ('signal' in abort && gen - entry.gen < 2) waiting = true;
    else if (isAborted(abort) && sweep.state.socket) expireRpc(sweep.pending, id, sweep.state.socket, sweep.obs);
    else waiting = true;
  }

  if (!waiting) {
    clearInterval(sweep.timer);
    sweep.timer = undefined;
  }
}

function releasePending(entry: PendingEntry): void {
  clearTimeout(entry.timer);
  const { abort, onAbort } = entry;
  if (!abort || !onAbort) return;
  if ('aborted' in abort) abort.removeEventListener('abort', onAbort);
}

function isAborted(abort: AbortSource | undefined): boolean {
  if (!abort) return false;
  if ('aborted' in abort) return abort.aborted;
  return 'signal' in abort ? abort.signal.aborted : abort.destroyed;
}

function sendCancel(pending: PendingCalls, socket: WsSocket, id: string): void {
  // A cancel must also be able to overtake RPC requests held by socket backpressure.
  try {
    if (!socket.isOpen) return;
    // Only a teapot that announced its limit says when a cancelled call is over.
    if (pending.slots !== Infinity) pending.cancelled.add(id);
    socket.send(encode({ type: 'cancel', id }));
  } catch {
    /* the RPC is already settled if the socket closed during cancellation */
  }
}

/** Mutable per-link state: which socket is current, and whether the application hung up for good. */
interface LinkState {
  socket: WsSocket | undefined;
  closed: boolean;
  retry: ReturnType<typeof setTimeout> | undefined;
  /** When the scheduled reconnect attempt fires (epoch ms), for the `retry-after` a 503 carries. */
  retryAt: number | undefined;
}

/** One established connection: its socket, the manifest it announced, and its heartbeat. */
interface Session {
  socket: WsSocket;
  manifest: Manifest;
  /** The teapot's limit on this peer's calls; Infinity when it did not announce one. */
  slots: number;
  heartbeat: { stop: () => void; markAlive: () => void };
}

const DEFAULT_INITIAL_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;

/**
 * Reject and clear every in-flight RPC — used when a session ends.
 * 503, not a bare Error: a dead upstream is not "this service broke", and the status is what
 * tells a caller it may retry and an operator where to look. A bare Error renders as a 500.
 */
function rejectAllPending(
  pending: PendingCalls,
  reason: string,
  headers?: Record<string, string>,
  obs?: { bus?: Bus; url: string },
): void {
  for (const [, entry] of pending) {
    releasePending(entry);
    // A call cut off mid-request by the session ending is an RPC failure like any other (#97).
    obs?.bus?.emit('mesh:rpc:error', { ...rpcEvent(entry, obs.url), status: 503, error: new Error(reason) });
    const error = Object.assign(new HttpError(503, reason, undefined, headers), { [MESH_CALL_DROPPED]: true });
    if (entry.stream) entry.stream.end(error);
    else entry.reject(error);
  }

  pending.reset();
}

function encodeRequest(frame: RpcReqFrame): string {
  try {
    return encode(frame);
  } catch {
    throw new HttpError(500, `mesh cannot send the request for '${frame.name}': it holds a value JSON cannot carry`);
  }
}

function sendRpcRequest(socket: WsSocket, pending: PendingCalls, frame: RpcReqFrame): void {
  // A queued request must be checked again at drain, since it may already have timed out.
  try {
    if (trySendFrame(socket, frame, encodeRequest)) return;
    void sendWhenDrained(socket, () => {
      if (pending.has(frame.id)) return encodeRequest(frame);
      pending.release(frame.id, socket); // the teapot never sees it, so it will not free its slot
      return undefined;
    }).catch((error) => unsendable(pending, frame.id, socket, error));
  } catch (error) {
    unsendable(pending, frame.id, socket, error);
  }
}

/** A request that cannot be encoded never reaches the teapot: fail it now and pass its slot on. */
function unsendable(pending: PendingCalls, id: string, socket: WsSocket, error: unknown): void {
  // Any other failure is the socket's: it closing, or the timeout, will settle the call.
  if (!(error instanceof HttpError)) return;
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  releasePending(entry);
  const { bus, url } = pending.obs;
  bus?.emit('mesh:rpc:error', { ...rpcEvent(entry, url), status: error.status, error });
  entry.reject(error);
  pending.release(id, socket);
}

/** Register one RPC in `pending` by id, send its request, and reject it on timeout. */
function sendRpc(
  socket: WsSocket | undefined,
  pending: PendingCalls,
  id: string,
  kind: 'scope' | 'route',
  name: string,
  ctx: RequestEnvelope,
  timeoutMs: number,
  downHeaders: () => Record<string, string> | undefined,
  obs?: { bus?: Bus; url: string },
  abort?: RequestAbort,
  sweep?: ClientSweep,
): Promise<unknown> {
  const source = abortSource(abort);

  // Not a Deno request's signal: reading it here would start the native op on every call.
  if (source === null || (source && !('signal' in source) && isAborted(source))) {
    return Promise.reject(new HttpError(499, 'mesh client disconnected'));
  }

  // Answer now rather than in timeoutMs. A closed socket cannot deliver the frame, so waiting
  // would make every request to a downed teapot hang for the full timeout (30s by default)
  // before failing anyway — the caller pays for a verdict already known. This is also the
  // window a reconnecting link sits in: down, and answering immediately.
  if (!socket?.isOpen) {
    return Promise.reject(new HttpError(503, `mesh link is down: cannot resolve '${name}'`, undefined, downHeaders()));
  }

  const full = pending.full();

  if (full && !pending.canWait()) {
    const error = noSlot(name);
    obs?.bus?.emit('mesh:rpc:error', {
      ...rpcEvent({ name, started: 0, correlation: ctx.correlation }, obs.url),
      status: error.status,
      error,
    });
    return Promise.reject(error);
  }

  const started = observed(obs?.bus) ? performance.now() : 0;

  return new Promise((resolveCall, rejectCall) => {
    const entry: PendingEntry = {
      name,
      started,
      correlation: ctx.correlation,
      resolve: resolveCall,
      reject: rejectCall,
      // Extra setTimeout arguments rather than a closure: a closure per call measured ~4% of mesh
      // RPC throughput in week 1, and this is the same hot path.
      timer: setTimeout(expireRpc, timeoutMs, pending, id, socket, obs),
      abort: source,
      onAbort: undefined,
      gen: sweep?.gen ?? 0,
    };
    pending.set(id, entry);

    // Only a call that can be abandoned pays for a listener (and the closure it needs).
    if (source && !('aborted' in source)) {
      if (sweep) armSweep(sweep);
    } else if (source) {
      const onAbort = (): void => expireRpc(pending, id, socket, obs);
      entry.onAbort = onAbort;
      source.addEventListener('abort', onAbort);
    }

    const frame: RpcReqFrame = { type: 'rpc-req', id, kind, name, ctx };
    if (full) pending.waiting.set(id, frame);
    else sendRpcRequest(socket, pending, frame);
  });
}

/**
 * End a pending call that the teapot has not answered: on timeout (504) or when its client went
 * away (499). Either way the teapot is told to stop through a cancel frame (#99).
 */
function expireRpc(
  pending: PendingCalls,
  id: string,
  socket: WsSocket,
  obs: { bus?: Bus; url: string } | undefined,
): void {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  const unsent = pending.waiting.delete(id);
  releasePending(entry);

  if (entry.stream) {
    entry.stream.end();
    sendCancel(pending, socket, id);
    return;
  }

  // 504: the link is alive but the teapot did not answer in time — a gateway timeout, which is a
  // different operational story from a link that is down, or from a call that never got a slot.
  const error = isAborted(entry.abort)
    ? new HttpError(499, 'mesh client disconnected')
    : unsent
      ? noSlot(entry.name)
      : new HttpError(504, `mesh rpc timeout: ${entry.name}`);
  obs?.bus?.emit('mesh:rpc:error', { ...rpcEvent(entry, obs.url), status: error.status, error });
  entry.reject(error);
  if (!unsent) sendCancel(pending, socket, id);
}

/** Settle a pending RPC from its `rpc-res` frame — resolve on ok, reject (and emit) on error. */
function settleRpcResponse(hs: Handshake, frame: Extract<Frame, { type: 'rpc-res' }>): void {
  const { pending, socket, bus, url } = hs;
  const entry = pending.get(frame.id);
  if (!entry || entry.stream) return;

  if (frame.ok && 'stream' in frame) {
    const id = frame.id;

    clearTimeout(entry.timer);
    const stream = new MeshStreamReader(socket, id, () => {
      if (!pending.delete(id)) return;
      releasePending(entry);
      sendCancel(pending, socket, id);
    });
    entry.stream = stream;
    if (entry.started) bus?.emit('mesh:rpc', rpcEvent(entry, url));
    entry.resolve({ stream });
    return;
  }

  pending.delete(frame.id);
  releasePending(entry);

  if (frame.ok) {
    if (entry.started) bus?.emit('mesh:rpc', rpcEvent(entry, url));
    entry.resolve(frame.result);
  } else {
    // `entry.name`, not `frame.id`: the id is a per-link counter, so this event used to report
    // "0" or "1" where every other emitter reports what failed — including the teapot's own
    // emit for the same call, which made the two sides of one failure impossible to line up.
    bus?.emit('mesh:rpc:error', { ...rpcEvent(entry, url), status: frame.error.status ?? 500, error: frame.error });
    // A teapot's 503 is load shedding (maxInflightPerPeer): tell the client when to come back.
    const headers = frame.error.status === 503 ? { 'retry-after': '1' } : undefined;
    entry.reject(new HttpError(frame.error.status ?? 500, frame.error.message, undefined, headers));
  }
}

function settleStreamFrame(hs: Handshake, frame: Extract<Frame, { type: 'rpc-chunk' | 'rpc-end' }>): void {
  const entry = hs.pending.get(frame.id);
  if (!entry?.stream) return;

  if (frame.type === 'rpc-chunk') {
    entry.stream.receive(frame);
    return;
  }

  hs.pending.delete(frame.id);
  releasePending(entry);
  const error = frame.error === undefined ? undefined : new HttpError(500, frame.error);
  entry.stream.end(error);
  if (error) hs.bus?.emit('mesh:rpc:error', { ...rpcEvent(entry, hs.url), status: error.status, error });
}

/** Default gap between heartbeat pings. Two missed rounds close the link. */
const HEARTBEAT_MS = 15_000;

/**
 * Close code for a link we hang up on because its teapot went quiet.
 *
 * Not 1011: a *client* may only send 1000 or 3000-4999 — anything else throws `invalid code`,
 * and our neutral close swallows throws, so a reserved code would leave the link open while
 * looking like it closed. 4000+ is the application range, so 4011 mirrors 1011's meaning.
 */
const CLOSE_HEARTBEAT_TIMEOUT = 4011;

/**
 * Pings the teapot on an interval and closes the link if a round goes unanswered.
 *
 * A TCP connection can die without either side noticing — a dropped route, a killed container,
 * a NAT timing out — leaving the socket "open" with nobody home. Without this, a teacup only
 * learns on the next request, which pays the full rpc timeout before failing. Closing the socket
 * turns that into an immediate 503 from the dead-link guard, emits `mesh:disconnect`, and starts
 * the reconnect backoff.
 *
 * The interval is unref'd, so a heartbeat never holds the process open by itself.
 */
function startHeartbeat(socket: WsSocket, everyMs: number): { stop: () => void; markAlive: () => void } {
  let answered = true;

  const timer = setInterval(() => {
    if (!answered) {
      socket.close(CLOSE_HEARTBEAT_TIMEOUT, 'mesh heartbeat timeout'); // aborts -> disconnect + reject pending
      return;
    }

    answered = false;
    socket.send(encode({ type: 'ping' }));
  }, everyMs);
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
    markAlive: () => {
      answered = true;
    },
  };
}

/** Handle for the in-flight handshake, so the frame loop can settle the session promise. */
interface Handshake {
  url: string;
  socket: WsSocket;
  pending: PendingCalls;
  bus?: Bus;
  resolve: (session: Session) => void;
  reject: (error: unknown) => void;
  onManifest: (socket: WsSocket) => Session['heartbeat'];
  onPong: () => void;
}

/** Settle the handshake from a `manifest` frame: refuse a version mismatch, else hand back the session. */
function settleManifest(frame: Extract<Frame, { type: 'manifest' }>, hs: Handshake): void {
  if (frame.v !== MESH_PROTOCOL_VERSION) {
    hs.socket.close();
    hs.reject(
      refused(
        `mesh protocol version mismatch at ${hs.url}: teapot speaks v${frame.v}, this teacup speaks v${MESH_PROTOCOL_VERSION}`,
      ),
    );

    return;
  }

  const heartbeat = hs.onManifest(hs.socket);

  // `mesh:connect` is emitted by the caller, not here: a reconnect whose manifest no longer backs
  // the graph is refused after this point, and announcing a connection we are about to hang up on
  // would tell an operator the opposite of what happened.
  hs.resolve({
    socket: hs.socket,
    manifest: { steps: frame.steps, routes: frame.routes, guards: frame.guards },
    slots: frame.maxInflight ?? Infinity,
    heartbeat,
  });
}

/** Consume the session's inbound frames until it closes, settling the handshake then each RPC. */
async function readFrames(hs: Handshake): Promise<void> {
  for await (const data of hs.socket.inbound) {
    let frame: Frame;

    try {
      frame = decode(String(data));
    } catch {
      continue; // undecodable frames are ignored
    }

    if (frame.type === 'manifest') settleManifest(frame, hs);
    else if (frame.type === 'pong') hs.onPong();
    else if (frame.type === 'rpc-res') settleRpcResponse(hs, frame);
    else if (frame.type === 'rpc-chunk' || frame.type === 'rpc-end') settleStreamFrame(hs, frame);

    // An answer that opens a stream keeps its slot until the stream's `rpc-end`.
    if (frame.type === 'rpc-end' || (frame.type === 'rpc-res' && !('stream' in frame)))
      hs.pending.release(frame.id, hs.socket);
  }
}

/** Everything a link needs to open one session, shared by the first connect and every retry. */
interface SessionArgs {
  url: string;
  secret: string;
  timeoutMs: number;
  heartbeatMs: number;
  pending: PendingCalls;
  bus?: Bus;
  Ctor?: SocketCtor;
  onEnd: () => void;
}

/**
 * Open one authenticated session: connect, handshake, and resolve once the manifest arrives.
 *
 * `onEnd` fires when this session's socket aborts — on a clean close and on an error alike — and is
 * where the supervisor rejects in-flight RPCs and decides whether to retry. It fires for a session
 * that never handshook too, which is what turns a refused connection into a scheduled retry rather
 * than a silent stall.
 */
function openSession(args: SessionArgs): Promise<Session> {
  const { socket, opened } = connectSocket(args.url, args.Ctor ?? undefined);
  let heartbeat: Session['heartbeat'] | undefined;
  let handshook = false;
  let accepted = false;

  return new Promise<Session>((resolve, reject) => {
    const connectTimer = setTimeout(() => {
      socket.close();
      reject(new Error(`mesh connect timeout: ${args.url}`));
    }, args.timeoutMs);

    const hs: Handshake = {
      url: args.url,
      socket,
      pending: args.pending,
      bus: args.bus,
      resolve,
      reject,
      onManifest: (established) => {
        handshook = true;
        clearTimeout(connectTimer);
        // started only once authenticated: an unauthenticated peer should not be pinging
        heartbeat = startHeartbeat(established, args.heartbeatMs);

        return heartbeat;
      },
      onPong: () => heartbeat?.markAlive(),
    };

    opened.then(
      () => {
        accepted = true;
        socket.send(encode({ type: 'hello', v: MESH_PROTOCOL_VERSION, secret: args.secret }));
      },
      (error) => reject(error),
    );

    // abort fires on close *and* on error (see eventSocket), covering both paths the raw
    // 'close' listener used to: a refused handshake and a dropped link.
    socket.abort.addEventListener(
      'abort',
      () => {
        clearTimeout(connectTimer);
        heartbeat?.stop();

        if (!handshook) {
          // Opened and then hung up before answering: the teapot refused this peer — a bad secret,
          // or a version it would not speak. Never opened: it may just not be listening yet.
          const message = `mesh handshake failed: ${args.url}`;

          reject(accepted ? refused(message) : new Error(message));
        }

        args.onEnd();
      },
      { once: true },
    );

    void readFrames(hs).catch(() => {
      /* inbound failed; the abort listener above reports it */
    });
  });
}

/** A manifest's step tokens, flattened to the set the refusal check compares. */
function stepKeys(manifest: Manifest): Set<string> {
  return new Set(manifest.steps);
}

/**
 * The steps the boot manifest had that a returning one does not.
 *
 * The graph was validated at boot against the first manifest and is already serving. A step token
 * that vanished cannot be validated away after the fact, so a manifest missing one is refused
 * rather than accepted — see `ManifestPolicy`. Extra steps are ignored: the graph is fixed at boot
 * and nothing new is spliced into it.
 *
 * Routes are not compared. They are not part of the graph, so a returning teapot's routes replace
 * the old ones instead (D15): a route it added is served, one it dropped is removed.
 */
export function missingFromManifest(booted: Manifest, returned: Manifest): string[] {
  const steps = stepKeys(returned);
  const missing: string[] = [];

  for (const step of booted.steps) {
    if (!steps.has(step)) missing.push(`step '${step}'`);
  }

  return missing;
}

/**
 * `retry-after` for a 503 while the link is down and will try again: the seconds until the next
 * attempt, at least 1. Nothing when it will not try again, so a client is not told to come back to
 * a link that has given up.
 */
function retryAfter(state: LinkState, reconnects: boolean): Record<string, string> | undefined {
  if (state.closed || !reconnects) return undefined;
  const waitMs = state.retryAt === undefined ? 0 : state.retryAt - Date.now();

  return { 'retry-after': String(Math.max(1, Math.ceil(waitMs / 1000))) };
}

/** A session dropped with reconnection off: the link is gone for good, if it was ever up. */
function dropWithoutReconnect(adopted: boolean, giveUp: () => void): void {
  if (adopted) giveUp();
}

/** Stop a link for good and say so: a drop with reconnection off, or a permanent refusal (D15). */
function stopForGood(state: LinkState, onGone: (() => void) | undefined): void {
  if (state.closed) return;
  state.closed = true;
  clearTimeout(state.retry);
  state.retry = undefined;
  onGone?.();
}

/**
 * Whether a failed reconnect attempt was the teapot refusing this peer on purpose, in which case the
 * link gives up. Retrying reaches the same answer forever, so the link stops and its routes go (D15),
 * the same verdict boot gives a refusal.
 */
function refusedWhileReconnecting(
  url: string,
  error: unknown,
  logger: Logger | undefined,
  giveUp: () => void,
): boolean {
  if (!isPermanentRefusal(error)) return false;
  logger?.warn(`mesh: ${url} refused this peer while reconnecting (${(error as Error).message}) — giving up on it.`);
  giveUp();

  return true;
}

/**
 * Hang up on a session whose manifest no longer backs the graph, and return the fingerprint now logged.
 *
 * Logged once per distinct manifest, not once per attempt: at the 30s ceiling this would otherwise be
 * ~2,880 identical lines a day. A rollback can still fix it, which is why the link keeps retrying
 * rather than giving up.
 */
function refuseSession(
  session: Session,
  missing: string[],
  logged: string,
  url: string,
  logger: Logger | undefined,
): string {
  session.heartbeat.stop();
  session.socket.close();
  const fingerprint = missing.join('|');

  if (fingerprint !== logged) {
    logger?.warn(
      `mesh: refusing to reconnect to ${url} — its manifest no longer exports ${missing.join(', ')}, ` +
        'which the graph was validated against at boot. Retrying in case this is a partial deploy.',
    );
  }

  return fingerprint;
}

/**
 * A session was adopted. When it is a returning one: take its routes (D15), and its steps too under
 * `'reconcile'`, which is what lets a pool stop sending a step to a member that dropped it (#106).
 * Under `'refuse'` the boot steps stay, since the session was only adopted because it has them. Its
 * guards are always taken: a step that became one must guard here too.
 */
function reconnected(
  returning: boolean,
  link: Link,
  returned: Manifest,
  onReconnect: ((manifest: Manifest) => void) | undefined,
  reconciles: boolean,
): void {
  if (!returning) return;
  const { steps } = reconciles ? returned : link.manifest;
  link.manifest = { steps, guards: returned.guards, routes: returned.routes };
  onReconnect?.(link.manifest);
}

/** Resolved backoff bounds, or `undefined` when the caller turned reconnection off. */
function backoffBounds(
  reconnect: boolean | ReconnectOptions | undefined,
): { initial: number; max: number } | undefined {
  if (reconnect === false) return undefined;
  const opts = typeof reconnect === 'object' ? reconnect : {};

  return {
    initial: opts.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS,
    max: opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
  };
}

/**
 * Open a WebSocket link to a mesh server, handshake with `secret`, and resolve once its manifest
 * arrives. The returned `Link` outlives any single socket: when a session drops, the link keeps its
 * identity — the graph captured `rpc` at boot — and reconnects underneath it.
 *
 * `Ctor` is injectable to exercise both client implementations on a single runtime.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export function connectLink(args: {
  url: string;
  secret: string;
  timeoutMs?: number;
  heartbeatMs?: number;
  bus?: Bus;
  Ctor?: SocketCtor;
  /** Reconnect after a dropped session (default: on). `false` restores the old fail-once behaviour. */
  reconnect?: boolean | ReconnectOptions;
  /** What to do when a returning teapot's manifest no longer backs the graph (default: `'refuse'`). */
  onManifestChange?: ManifestPolicy;
  logger?: Logger;
  /**
   * Called each time a dropped link reconnects and its session is adopted, after `link.manifest`
   * has taken the returning manifest's routes. Not called for the first connection: the caller
   * has the link, and its manifest, when the returned promise resolves.
   */
  onReconnect?: (manifest: Manifest) => void;
  /**
   * Called once when the link gives up for good: its session dropped with `reconnect: false`, or a
   * reconnect attempt was refused permanently (a wrong secret, a protocol mismatch). Not called by
   * `close()`, which is the application hanging up, not the teapot going away.
   */
  onGone?: () => void;
}): Promise<Link> {
  return connectAppLink(args);
}

export function connectAppLink(args: Parameters<typeof connectLink>[0]): Promise<AppLink> {
  const timeoutMs = args.timeoutMs ?? 30_000;
  const heartbeatMs = args.heartbeatMs ?? HEARTBEAT_MS;
  const bounds = backoffBounds(args.reconnect);
  const state: LinkState = { socket: undefined, closed: false, retry: undefined, retryAt: undefined };
  let refusalLogged = '';
  let adopted = false; // a session was adopted at least once, so the link has something to lose

  const downHeaders = (): Record<string, string> | undefined => retryAfter(state, bounds !== undefined);
  const obs = { bus: args.bus, url: args.url }; // one per link, not one per RPC
  const pending = new PendingCalls(obs);
  const sweep: ClientSweep = { pending, state, obs, timer: undefined, gen: 0 };
  const giveUp = (): void => stopForGood(state, args.onGone);
  const reconciles = args.onManifestChange === 'reconcile';

  const link: AppLink = {
    // replaced with the real manifest before this object escapes. A reconnect keeps the boot
    // manifest's steps, because the graph is fixed at boot, and takes the returning one's routes.
    manifest: { steps: [], routes: [] },
    rpc: (kind, name, ctx, signal) =>
      sendRpc(state.socket, pending, String(counter++), kind, name, ctx, timeoutMs, downHeaders, obs, signal, sweep),
    // The same test `sendRpc` makes, so a member picked as up does not answer "down" in the same tick.
    up: () => !state.closed && state.socket?.isOpen === true,
    inflight: () => pending.size,
    close: () => {
      // Terminal, by contract. `closeLinks` runs on shutdown, and a link that reconnected after
      // the application hung up would leave a process that cannot exit.
      state.closed = true;
      clearTimeout(state.retry);
      state.socket?.close();
    },
  };
  // ids only need to be unique within this link: `pending` is per-link, so a per-link counter
  // suffices (no module-global sequence, no test-order coupling).
  let counter = 0;

  const sessionArgs = (onEnd: () => void): SessionArgs => ({
    url: args.url,
    secret: args.secret,
    timeoutMs,
    heartbeatMs,
    pending,
    bus: args.bus,
    Ctor: args.Ctor,
    onEnd,
  });

  /** Schedule the next attempt, doubling from `initial` up to `max` with jitter. */
  const scheduleRetry = (attempt: number): void => {
    if (state.closed || !bounds) return;
    const capped = Math.min(bounds.initial * 2 ** attempt, bounds.max);
    // Full jitter: peers that went down together must not come back in lockstep and stampede
    // the teapot the moment it returns.
    const delay = Math.round(capped / 2 + Math.random() * (capped / 2));

    clearTimeout(state.retry);
    state.retryAt = Date.now() + delay;
    state.retry = setTimeout(() => void attemptReconnect(attempt + 1), delay);
    state.retry.unref?.();
  };

  /** End the current session: nothing can be delivered on it, so fail what was waiting. */
  const endSession = (attempt: number): void => {
    state.socket = undefined;
    args.bus?.emit('mesh:disconnect', { name: args.url, url: args.url });
    // Scheduled before the rejection, so the 503s carry the real wait in `retry-after`.
    scheduleRetry(attempt);
    rejectAllPending(pending, `mesh link to ${args.url} is down`, downHeaders(), obs);
    // With reconnection off, a link that was up and dropped is gone for good (D15). `adopted`
    // keeps a first connect that never succeeded out of this: that link never escaped.
    if (!bounds) dropWithoutReconnect(adopted, giveUp);
  };

  /** Adopt an established session, or refuse it when its manifest no longer backs the graph. */
  const adopt = (session: Session): boolean => {
    const missing = reconciles ? [] : missingFromManifest(link.manifest, session.manifest);

    if (missing.length > 0) {
      refusalLogged = refuseSession(session, missing, refusalLogged, args.url, args.logger);
      return false;
    }

    refusalLogged = '';
    state.socket = session.socket;
    pending.slots = session.slots;
    const returning = adopted;
    adopted = true;
    args.bus?.emit('mesh:connect', { name: args.url, url: args.url });
    reconnected(returning, link, session.manifest, args.onReconnect, reconciles);

    return true;
  };

  const attemptReconnect = async (attempt: number): Promise<void> => {
    if (state.closed) return;

    try {
      const session = await openSession(sessionArgs(() => endSession(attempt)));

      if (state.closed) {
        session.socket.close(); // hung up while this attempt was in flight
        return;
      }

      if (!adopt(session)) scheduleRetry(attempt);
    } catch (error) {
      // A permanent refusal ends the link. Otherwise: openSession's own abort listener already
      // scheduled the retry through `onEnd`; a rejection that never opened a socket (a bad URL,
      // DNS) needs one scheduled here instead.
      if (!refusedWhileReconnecting(args.url, error, args.logger, giveUp) && !state.socket && !state.retry)
        scheduleRetry(attempt);
    }
  };

  return openSession(sessionArgs(() => endSession(0))).then(
    (session) => {
      link.manifest = session.manifest;
      adopt(session);

      return link;
    },
    (error) => {
      // The first connect failed, so this `Link` never escaped — nobody holds it and nobody can
      // ever call `close()` on it. But `openSession`'s abort listener has already run `onEnd`,
      // which scheduled a retry: left alone, that supervisor reconnects forever to a handle no
      // caller has, and `closeLinks` cannot reach it because the link was never pushed to
      // `meshLinks`. Boot already retries above this (`connectUntilDeadline`), so a second
      // supervisor underneath it is pure leak — every failed attempt used to leave one behind.
      // Reconnection for a link that *did* connect is untouched: this path runs only on the
      // initial rejection, and a session that drops later still goes through `endSession`.
      state.closed = true;
      clearTimeout(state.retry);
      throw error;
    },
  );
}
