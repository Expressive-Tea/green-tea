// node: prefix, not a bare specifier: this is the mesh auth path, and on Deno/Bun a bare
// 'crypto' leans on node-compat resolution heuristics. Buffer + timingSafeEqual resolve
// under node-compat on both; edge/workerd is out of scope (see the cross-runtime spec).
import crypto from 'node:crypto';
import type { Bus } from '../bus';
import { HELLO_FRAME_BYTES, sendWhenDrained, trySendFrame, widenInbound, type WsSocket } from '../http/ws-core';
import { isStreamResult, type ResponseShape, type StreamResult } from '../pipeline';
import { HttpError, isHttpError } from '../signals';
import { MeshStreamWriter } from './stream';
import {
  encode,
  decode,
  untransportable,
  MESH_PROTOCOL_VERSION,
  type Manifest,
  type RequestEnvelope,
  type RouteEntry,
  type Frame,
} from './protocol';

/**
 * WebSocket path where a teapot exposes its mesh control channel.
 *
 * Reserved in every app, mesh or not (D17): `createApp` refuses a route that claims it, and an upgrade
 * to it on an app without a control channel closes `1008` on every adapter.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export const MESH_CONTROL_PATH = '/__mesh__/control';

/**
 * Close reason for an upgrade to {@link MESH_CONTROL_PATH} on an app with no control channel. One
 * string shared by `app.upgrade` and the Node listener, so every adapter refuses it identically (D17).
 */
export const MESH_CONTROL_DISABLED_REASON =
  'mesh control channel not enabled: this app exports nothing, or has no mesh.secret';

/**
 * How long an unauthenticated peer may hold the control channel open before it is hung up on.
 *
 * The teacup has always bounded its side of the handshake; the teapot had no equivalent, so a peer
 * could connect and simply never send `hello`, holding a socket indefinitely without proving
 * anything. Generous on purpose — this is a deadline against silence, not a latency budget.
 */
const HANDSHAKE_TIMEOUT_MS = 10_000;

/** `limits.maxBodyBytes`'s default, which a teapot without one is sized for. */
const DEFAULT_MAX_BODY_BYTES = 1_000_000;

/**
 * The most a body byte can grow inside an `rpc-req` envelope. The envelope is JSON, and a text
 * body travels as a JSON string, so a control character (`\u0001`) becomes the six characters of its
 * escape. Nothing a body can hold grows more: a `"` or backslash doubles, a JSON number such as
 * `1e20` re-encodes to about five times its length, a multipart `Buffer` to at most four, and
 * non-ASCII text is not escaped at all.
 */
const WORST_ESCAPE = 6;

/** Room in a frame for everything but the body: headers, params, query, url and the envelope. */
const ENVELOPE_HEADROOM = 1_048_576;

/**
 * Largest control frame a teapot accepts, in characters, when the largest body it may be sent is
 * `maxBodyBytes` (#120): the body at its worst escaping plus {@link ENVELOPE_HEADROOM}, so any body
 * within the limit fits. 7,048,576 at the 1 MB default.
 *
 * `decode` runs `JSON.parse` on peer-controlled input, so the parse is capped by this figure — and
 * an unauthenticated peer never gets near it: until its `hello` is accepted, the channel takes only
 * hello-sized frames (`HELLO_FRAME_BYTES`, `controlBounds` in `ws-core`). Applies to the control
 * channel only: user WebSocket routes keep `limits.maxWsMessageBytes`.
 */
export function controlFrameLimit(maxBodyBytes = DEFAULT_MAX_BODY_BYTES): number {
  return WORST_ESCAPE * maxBodyBytes + ENVELOPE_HEADROOM;
}

/**
 * Assemble a {@link Manifest} from exported step tokens and HTTP routes.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export function buildManifest(args: { steps: string[]; routes: RouteEntry[]; guards?: string[] }): Manifest {
  return { steps: [...args.steps], routes: args.routes, ...(args.guards?.length && { guards: [...args.guards] }) };
}

/** One accepted secret and the teacup it identifies; no id under a shared `secret`. */
type SecretEntry = { id: string | undefined; secret: string };

/** An authenticated control connection: who it is (#101) and its RPCs still running (#98). */
type Peer = { calls: Map<string, PeerCall>; id: string | undefined };

class PeerCall {
  private controller?: AbortController;
  reason?: HttpError;
  stream?: MeshStreamWriter;

  constructor(
    readonly frame: RpcReqFrame,
    readonly started: number,
  ) {}

  get signal(): AbortSignal {
    if (!this.controller) {
      this.controller = new AbortController();
      if (this.reason) this.controller.abort(this.reason);
    }

    return this.controller.signal;
  }

  abort(reason: HttpError): void {
    this.reason = reason;
    this.controller?.abort(reason);
    void this.stream?.cancel();
  }
}

/**
 * Flatten `secret` / `secrets` into the list the handshake checks, refusing what would make an
 * identity ambiguous or a secret empty. The id comes from *which* secret matched, so the hello frame
 * stays as it is (protocol v1) and an older teacup authenticates unchanged.
 */
function secretEntries(deps: Pick<MeshControlDeps, 'secret' | 'secrets'>): SecretEntry[] {
  if (deps.secret !== undefined && deps.secrets !== undefined)
    throw new Error('mesh: set mesh.secret or mesh.secrets, not both');
  const entries: SecretEntry[] =
    deps.secrets === undefined
      ? [{ id: undefined, secret: deps.secret as string }]
      : Object.entries(deps.secrets).flatMap(([id, value]) =>
          (Array.isArray(value) ? value : [value]).map((secret) => ({ id, secret })),
        );
  if (deps.secrets !== undefined && Object.values(deps.secrets).some((v) => Array.isArray(v) && v.length === 0))
    throw new Error('mesh.secrets: a teacup needs at least one secret');
  const owner = new Map<string, string | undefined>();

  for (const { id, secret } of entries) {
    if (typeof secret !== 'string' || secret === '')
      throw new Error(`mesh: ${id === undefined ? 'mesh.secret' : `mesh.secrets['${id}']`} must be a non-empty string`);
    // Two teacups on one secret: whichever matched first would win, so the identity is a guess.
    if (owner.has(secret) && owner.get(secret) !== id)
      throw new Error(`mesh.secrets: '${owner.get(secret)}' and '${id}' share a secret, so neither can be told apart`);
    owner.set(secret, id);
  }

  if (!entries.length) throw new Error('mesh.secrets: no teacup configured');

  return entries;
}

/**
 * The entry `offered` matches, or undefined. Every entry is compared, with no early exit, so the
 * time taken says nothing about which teacup (or how many) the teapot knows.
 */
function matchSecret(offered: string, keys: SecretEntry[]): SecretEntry | undefined {
  let found: SecretEntry | undefined;
  for (const entry of keys) if (safeEqual(offered, entry.secret) && !found) found = entry;

  return found;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left);
  const rightBuf = Buffer.from(right);
  if (leftBuf.length !== rightBuf.length) return false;
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

/**
 * Dependencies for the mesh control handler: shared secret, manifest, and scope/route resolvers.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface MeshControlDeps {
  /** The one secret every teacup shares; such a peer has no identity. Give this or `secrets`. */
  secret?: string;
  /** One secret per teacup, keyed by its id; an array accepts each of its secrets (rotation, #101). */
  secrets?: Record<string, string | string[]>;
  manifest: Manifest;
  resolveScope: (name: string, env: RequestEnvelope, signal: AbortSignal) => Promise<unknown>;
  resolveRoute: (name: string, env: RequestEnvelope, signal: AbortSignal) => Promise<ResponseShape | StreamResult>;
  bus?: Bus;
  /**
   * The largest request body this teapot accepts, which sizes the control frames it parses
   * ({@link controlFrameLimit}). Defaults to the 1 MB body default.
   */
  maxBodyBytes?: number;
  /** In-flight RPCs one peer may hold before the next answers 503 (#98). Default {@link MAX_INFLIGHT_PER_PEER}. */
  maxInflightPerPeer?: number;
}

// The app can seed a lazy context getter. The public control handler still passes a native signal.
export type RpcAbort = { readonly signal: AbortSignal };

type AppMeshControlDeps = Omit<MeshControlDeps, 'resolveScope' | 'resolveRoute'> & {
  resolveScope: (name: string, env: RequestEnvelope, rpc: RpcAbort) => Promise<unknown>;
  resolveRoute: (name: string, env: RequestEnvelope, rpc: RpcAbort) => Promise<ResponseShape | StreamResult>;
};

/**
 * Default cap on one peer's concurrent RPCs. A cancelled call holds its slot until the work
 * settles, so a step that ignores its signal cannot bypass the cap.
 */
const MAX_INFLIGHT_PER_PEER = 256;

/** The rpc-req member of the {@link Frame} union. */
type RpcReqFrame = Extract<Frame, { type: 'rpc-req' }>;

/** Build a 403 "not exported" error for an unknown scope/route token. */
function notExported(name: string): Error {
  const error: any = new Error(`not exported: ${name}`);
  error.status = 403;

  return error;
}

/**
 * Validate an unauthenticated hello frame; reply with the manifest on success or close on mismatch.
 * The version is checked *before* the secret: a skewed peer is not an auth failure, and telling it
 * "wrong secret" would send its operator hunting the wrong bug.
 */
function handleHandshake(
  socket: WsSocket,
  frame: Frame,
  deps: AppMeshControlDeps,
  keys: SecretEntry[],
): Peer | undefined {
  if (frame.type !== 'hello') {
    socket.close(1008);

    return undefined;
  }

  if (frame.v !== MESH_PROTOCOL_VERSION) {
    socket.close(
      1008,
      `mesh protocol version mismatch: peer speaks v${frame.v}, this teapot speaks v${MESH_PROTOCOL_VERSION}`,
    );

    return undefined;
  }

  const match = matchSecret(frame.secret, keys);

  if (!match) {
    socket.close(1008);

    return undefined;
  }

  // The peer holds the secret now: lift the hello-sized bounds its socket was given to the ones
  // that carry RPC bodies (#120, #148). A socket bounded without a second phase is left as it is.
  widenInbound(socket);
  socket.send(
    encode({
      type: 'manifest',
      v: MESH_PROTOCOL_VERSION,
      steps: deps.manifest.steps,
      routes: deps.manifest.routes,
      guards: deps.manifest.guards,
      maxInflight: deps.maxInflightPerPeer ?? MAX_INFLIGHT_PER_PEER,
    }),
  );
  deps.bus?.emit('mesh:connect', { name: 'teapot', scope: match.id });

  return { calls: new Map(), id: match.id };
}

/** Resolve an authenticated rpc-req against the exported scopes/routes, enforcing export gating. */
function resolveRpc(
  call: PeerCall,
  deps: AppMeshControlDeps,
  exportedScopes: Set<string>,
  exportedRoutes: Set<string>,
): Promise<unknown> {
  const { kind, name, ctx } = call.frame;

  if (kind === 'scope') {
    if (!exportedScopes.has(name)) throw notExported(name);

    return deps.resolveScope(name, ctx, call);
  }

  // Method and pattern, both: the route is run for the method the peer sends, so gating on the
  // pattern alone let an export of `GET /x` reach an unexported `DELETE /x`. A teacup sends a HEAD
  // on a remote GET as that GET (D16), so no HEAD mapping is needed here.
  if (!exportedRoutes.has(`${ctx?.method} ${name}`)) throw notExported(name);

  return deps.resolveRoute(name, ctx, call);
}

/**
 * Sends one frame once the socket has room (#41): RPCs are served concurrently, so without the wait
 * a peer that stops reading grows the send buffer by one response per request it keeps sending.
 */
function reply(socket: WsSocket, frame: Frame, call?: PeerCall): Promise<void> {
  return sendWhenDrained(socket, () => (call?.reason ? undefined : encode(frame)));
}

function emitRpcError(bus: Bus | undefined, call: PeerCall, scope: string | undefined, status: number, error: unknown) {
  bus?.emit('mesh:rpc:error', {
    name: call.frame.name,
    scope,
    error,
    status,
    durationMs: performance.now() - call.started,
    requestId: call.frame.ctx?.correlation?.requestId,
    traceId: call.frame.ctx?.correlation?.traceId,
  });
}

function cancelRpc(call: PeerCall | undefined, deps: AppMeshControlDeps, peer: Peer, reason: string): void {
  if (!call || call.reason) return;
  const error = new HttpError(499, reason);
  call.abort(error);
  emitRpcError(deps.bus, call, peer.id, error.status, error);
}

async function serveStream(
  socket: WsSocket,
  source: AsyncIterable<unknown>,
  call: PeerCall,
  deps: Pick<MeshControlDeps, 'bus' | 'maxBodyBytes'>,
  scope: string | undefined,
): Promise<void> {
  const {
    frame: { id },
    signal,
  } = call;
  const stream = new MeshStreamWriter(source);
  call.stream = stream;
  const maxFrameBytes = controlFrameLimit(deps.maxBodyBytes);

  try {
    if (signal.aborted || socket.abort.aborted) return;
    await reply(socket, { type: 'rpc-res', id, ok: true, stream: true }, call);
    await stream.pump(socket, id, signal, maxFrameBytes);
    if (!signal.aborted) await reply(socket, { type: 'rpc-end', id }, call);
  } catch (error) {
    if (signal.aborted || socket.abort.aborted) return;
    emitRpcError(deps.bus, call, scope, isHttpError(error) ? error.status : 500, error);
    // The teacup reuses the slot on `rpc-end`, so the source is closed first. A source that threw already is.
    await stream.cancel();
    const message = isHttpError(error) ? error.message : 'Internal Server Error';
    const end = encode({ type: 'rpc-end', id, error: message });
    await sendWhenDrained(socket, () => {
      if (signal.aborted) return undefined;
      return Buffer.byteLength(end) <= maxFrameBytes
        ? end
        : encode({ type: 'rpc-end', id, error: 'Internal Server Error' });
    });
  } finally {
    await stream.cancel();
  }
}

/** Serve one authenticated rpc-req and retain its slot until the work settles. */
async function handleRpc(
  socket: WsSocket,
  frame: RpcReqFrame,
  deps: AppMeshControlDeps,
  exportedScopes: Set<string>,
  exportedRoutes: Set<string>,
  peer: Peer,
): Promise<void> {
  const { id, name } = frame;
  const call = new PeerCall(frame, performance.now());
  peer.calls.set(id, call);

  try {
    const result = await resolveRpc(call, deps, exportedScopes, exportedRoutes);

    if (frame.kind === 'route' && isStreamResult(result as ResponseShape | StreamResult)) {
      await serveStream(socket, (result as StreamResult).stream, call, deps, peer.id);
      return;
    }

    if (call.reason || socket.abort.aborted) return;
    // Checked here, on the side that still holds the real value. Past `encode` the evidence is
    // gone: JSON turns a pool into `{}`, which arrives looking alive and fails at the call site.
    const offender = untransportable(result);

    if (offender) {
      // An HttpError so its text crosses the hop: it is the framework's own diagnostic for a
      // developer mistake and carries nothing from the application.
      throw new HttpError(
        500,
        `mesh cannot transport '${name}': ${offender.path} is ${offender.what}. ` +
          'The wire is JSON, so a mesh export carries data, never behaviour — export what the ' +
          'handle produces rather than the handle.',
      );
    }

    const response = { type: 'rpc-res', id, ok: true, result } as const;
    if (!trySendFrame(socket, response, encode)) await reply(socket, response, call);
  } catch (err) {
    if (!call.reason && !socket.abort.aborted) await replyRpcError(socket, call, deps.bus, peer.id, err);
  } finally {
    peer.calls.delete(id); // one promise less on the hot path than a `.finally()` per call
    // A cancelled call gets no answer, but its slot was taken until now: tell the teacup it is free.
    if (call.reason && !socket.abort.aborted) void reply(socket, { type: 'rpc-end', id });
  }
}

async function replyRpcError(
  socket: WsSocket,
  call: PeerCall,
  bus: Bus | undefined,
  scope: string | undefined,
  err: unknown,
) {
  const status = isHttpError(err) ? err.status : ((err as { status?: number } | undefined)?.status ?? 500);
  // The full error stays in the event, since internal error text may contain credentials.
  const message = isHttpError(err) || status < 500 ? (err as Error).message : 'Internal Server Error';
  emitRpcError(bus, call, scope, status, err);
  await reply(socket, { type: 'rpc-res', id: call.frame.id, ok: false, error: { message, status } }, call);
}

function acceptRpc(
  socket: WsSocket,
  frame: RpcReqFrame,
  deps: AppMeshControlDeps,
  exportedScopes: Set<string>,
  exportedRoutes: Set<string>,
  peer: Peer,
  maxInflight: number,
): void {
  if (peer.calls.has(frame.id)) return; // one owner for each in-flight id

  if (peer.calls.size < maxInflight) {
    void handleRpc(socket, frame, deps, exportedScopes, exportedRoutes, peer);
    return;
  }

  // Refuse before any work starts. A teacup holds these calls back itself, so this is for a peer that
  // does not. The teacup turns this 503 into a `retry-after`.
  deps.bus?.emit('mesh:rpc:error', {
    name: frame.name,
    scope: peer.id,
    status: 503,
    error: new Error('mesh peer over maxInflightPerPeer'),
  });
  void reply(socket, {
    type: 'rpc-res',
    id: frame.id,
    ok: false,
    error: { message: `mesh: too many concurrent calls from this peer (max ${maxInflight})`, status: 503 },
  });
}

function cancelPeer(peer: Peer, deps: AppMeshControlDeps): void {
  for (const call of peer.calls.values()) cancelRpc(call, deps, peer, 'mesh peer disconnected');
}

/** Drive one control connection to completion: handshake, then serve RPCs until the socket ends. */
async function serveFrames(
  socket: WsSocket,
  deps: AppMeshControlDeps,
  exportedScopes: Set<string>,
  exportedRoutes: Set<string>,
  maxFrameChars: number,
  keys: SecretEntry[],
): Promise<void> {
  // Set by the handshake: who the peer is, and the calls still using its in-flight budget.
  let peer: Peer | undefined;
  const maxInflight = deps.maxInflightPerPeer ?? MAX_INFLIGHT_PER_PEER;
  // Armed before the loop, and cleared by the handshake. An unauthenticated peer that simply
  // says nothing is indistinguishable from a slow one until this fires.
  const handshakeTimer = setTimeout(() => {
    if (!peer) socket.close(1008, 'mesh handshake timeout');
  }, HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref?.();

  try {
    for await (const data of socket.inbound) {
      const raw = String(data);

      // Checked before `decode`, because decoding is the expensive part being defended. Until the
      // handshake, nothing larger than a hello is parsed, whatever the socket in front allowed.
      if (raw.length > (peer ? maxFrameChars : HELLO_FRAME_BYTES)) {
        socket.close(1009, 'mesh frame too large');
        break;
      }

      let frame: Frame;

      try {
        frame = decode(raw);
      } catch {
        continue; // undecodable frames are ignored, as before
      }

      if (!peer) {
        peer = handleHandshake(socket, frame, deps, keys);
        if (peer) clearTimeout(handshakeTimer);
        continue;
      }

      // answered only after the handshake: an unauthenticated peer gets no signal at all
      if (frame.type === 'ping') {
        socket.send(encode({ type: 'pong' }));
        continue;
      }

      // Deliberately not awaited: RPCs overlap on one connection.
      if (frame.type === 'rpc-req') acceptRpc(socket, frame, deps, exportedScopes, exportedRoutes, peer, maxInflight);
      else if (frame.type === 'cancel') cancelRpc(peer.calls.get(frame.id), deps, peer, 'mesh rpc cancelled by teacup');
      else if (frame.type === 'rpc-credit') peer.calls.get(frame.id)?.stream?.grant();
    }
  } catch {
    /* socket failed; the disconnect emit below is the same signal a clean close gives */
  } finally {
    clearTimeout(handshakeTimer);
    if (peer) cancelPeer(peer, deps);
    deps.bus?.emit('mesh:disconnect', { name: 'teapot', scope: peer?.id });
  }
}

/**
 * Build a control handler that authenticates peers and serves scope/route RPCs from the manifest.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export function createMeshControl(deps: MeshControlDeps): {
  path: string;
  maxFrameBytes: number;
  handle: (socket: WsSocket) => Promise<void>;
} {
  return createAppMeshControl({
    ...deps,
    resolveScope: (name, env, rpc) => deps.resolveScope(name, env, rpc.signal),
    resolveRoute: (name, env, rpc) => deps.resolveRoute(name, env, rpc.signal),
  });
}

export function createAppMeshControl(deps: AppMeshControlDeps) {
  const exportedScopes = new Set(deps.manifest.steps);
  const exportedRoutes = new Set(deps.manifest.routes.map((route) => `${route.method} ${route.pattern}`));
  const maxFrameChars = controlFrameLimit(deps.maxBodyBytes);
  const keys = secretEntries(deps);

  return {
    path: MESH_CONTROL_PATH,
    /**
     * The inbound bound a server puts on this channel's WebSocket in place of
     * `limits.maxWsMessageBytes` (#120). The same figure as the character check below: the two agree
     * on ASCII, and on other text the byte bound is the one that binds — a body measured in bytes by
     * `maxBodyBytes` stays about that many bytes inside the envelope, so it still fits.
     */
    maxFrameBytes: maxFrameChars,
    /**
     * Resolves when the connection ends, mirroring `runWsConnection` — so `app.upgrade` can await
     * the control channel's lifetime the same way it awaits a regular ws route's.
     * `channel` is fan-out and subscribes when the async iterator is created, which `for await`
     * does synchronously, so the loop is live before any frame can arrive.
     */
    handle(socket: WsSocket): Promise<void> {
      return serveFrames(socket, deps, exportedScopes, exportedRoutes, maxFrameChars, keys);
    },
  };
}
