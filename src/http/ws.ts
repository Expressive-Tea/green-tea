import type http from 'http';
import { channel } from '../channel';
import type { Bus } from '../bus';
import {
  runWsConnection,
  matchWsRoute,
  trackUntil,
  boundInbound,
  controlBounds,
  wsMessageBytes,
  HELLO_FRAME_BYTES,
  WS_HIGH_WATER_MARK,
  MESH_SEND_READY,
  type MeshDrainSocket,
  type WsRequest,
} from './ws-core';
import type { WsRouteDef, MeshControl, RequestLimits } from './types';
import { normalizeRequestPath } from './router';
import { nodeRequire } from '../node-require';
import { MESH_CONTROL_DISABLED_REASON, MESH_CONTROL_PATH } from '../mesh/teapot';
import { wsOriginAllowed, type CorsOptions } from '../security';
import type { Logger } from '../logger';

/** Lazily loads the optional `ws` peer dependency's `WebSocketServer`, or null when it is not installed. */
function loadWss(): any | null {
  try {
    // `ws` is an OPTIONAL peer dependency: lazy-required so installs without WebSocket
    // support don't fail. When absent this throws and we fall back to null (501 on upgrade).
    return nodeRequire<{ WebSocketServer: unknown }>('ws').WebSocketServer;
  } catch {
    return null;
  }
}

/** Writes a bodyless HTTP status to the raw socket and destroys it. */
function rejectUpgrade(socket: any, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** Handles the mesh-control upgrade path; returns true when the request was for the mesh control endpoint. */
function handleMeshUpgrade(
  wss: any,
  meshControl: MeshControl,
  path: string,
  req: http.IncomingMessage,
  socket: any,
  head: Buffer,
  streams?: Set<() => void>,
  limits?: RequestLimits,
): boolean {
  if (path !== meshControl.path) return false;

  if (!wss) {
    rejectUpgrade(socket, 501, 'Not Implemented');
    return true;
  }

  // An RPC carries a whole request body, so once the peer authenticates the channel is bounded by
  // the teapot's body limit rather than `maxWsMessageBytes` (#120). `wss` is built with that bound
  // as `maxPayload`; until the hello is accepted, `boundInbound` holds the peer to hello size, and
  // `capPreAuthBytes` keeps `ws` from assembling anything larger first.
  const bounds = controlBounds(limits, meshControl.maxFrameBytes);

  // nodeSocket, not the raw ws: the control channel is the last consumer that spoke the
  // `ws` EventEmitter API directly. It now takes the same neutral socket every route does.
  // Tracked like any other long-lived socket: a connected teacup has no reason to hang up, so
  // an untracked control channel leaves the teapot's server.close() waiting on it forever.
  // serveFrames swallows its own failures, so the floating promise cannot reject.
  wss.handleUpgrade(req, socket, head, (ws: any) => {
    const lift = capPreAuthBytes(ws, socket, head);
    const neutral = boundInbound(nodeSocket(ws), bounds.preAuth, bounds.authed, lift);

    void trackUntil(neutral, meshControl.handle(neutral), streams);
  });
  return true;
}

/** Bytes an unauthenticated control peer may send: one hello-sized frame plus headers and a close frame. */
const PRE_AUTH_WIRE_BYTES = HELLO_FRAME_BYTES + 1024;

/**
 * Closes a control peer that sends more than a hello's worth of bytes before its hello is accepted.
 * `maxPayload` is set once per `WebSocketServer`, and the control channel's must fit an
 * authenticated RPC (about 7 MB at the defaults), so without this an unauthenticated peer could
 * make `ws` assemble a frame that size before `boundInbound` sees it and refuses it. This counts
 * raw socket bytes instead, so the peer is closed `1009` about 64 KiB in. Returns the function that
 * stops counting, for when the peer authenticates.
 *
 * Installed in the `handleUpgrade` callback, after `ws` has attached its own `data` listener: a
 * listener added earlier would switch the socket to flowing mode and lose chunks `ws` never saw.
 */
function capPreAuthBytes(ws: any, socket: any, head: Buffer): () => void {
  let received = head.length;

  const count = (chunk: Buffer) => {
    received += chunk.length;

    if (received > PRE_AUTH_WIRE_BYTES) {
      socket.off('data', count);
      // 1009, as every other runtime closes an oversized frame. Paused, so `ws` reads nothing more
      // of it; `end` still flushes the close frame. `ws` destroys the socket at its close timeout.
      ws.close(1009, 'message too big');
      socket.pause();
      socket.end();
    }
  };

  socket.on('data', count);
  return () => socket.off('data', count);
}

/** Accepts an upgrade to the reserved mesh path on an app without a control channel, then closes it 1008. */
function refuseMeshUpgrade(wss: any, req: http.IncomingMessage, socket: any, head: Buffer): void {
  if (!wss) {
    rejectUpgrade(socket, 501, 'Not Implemented');
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws: { close(code: number, reason: string): void }) =>
    ws.close(1008, MESH_CONTROL_DISABLED_REASON),
  );
}

/** Builds the neutral WsRequest from a Node upgrade request. Same values the old open() read from req.socket. */
function nodeWsRequest(req: http.IncomingMessage): WsRequest {
  return {
    url: req.url ?? '/',
    headers: req.headers,
    protocol: (req.socket as any).encrypted ? 'https' : 'http',
    ip: req.socket.remoteAddress ?? '',
  };
}

/** Wraps a `ws` socket as a neutral WsSocket: inbound channel + abort on close + send/close/terminate. */
/**
 * Gap between protocol pings on a Node WebSocket. A peer that has not answered the previous ping by
 * the next one is terminated, so a half-open connection (a client that vanished without a FIN) is
 * reaped within about two intervals instead of holding its slot under `maxConnections` forever
 * (GHSA-g96c-wq2v-87vc). Browsers and `ws` answer pings by themselves; nothing in the app sees them.
 * Deno, Bun and the edge manage idle sockets in the runtime.
 */
export const WS_PING_MS = 30_000;

export function nodeSocket(ws: any): MeshDrainSocket {
  const inbound = channel<unknown>({ buffer: Infinity }); // ponytail: bounded per frame by boundInbound (#107), never by drop-oldest
  const ac = new AbortController();
  // `drained` callers waiting for the send buffer to fall to the mark (#41). Released by a send
  // callback, which `ws` runs once that frame is written to the TCP socket, or by the close.
  const waiters: Array<() => void> = [];
  const release = () => waiters.splice(0).forEach((resolve) => resolve());
  const backedUp = () => ws.readyState === 1 && ws.bufferedAmount > WS_HIGH_WATER_MARK;

  const written = () => {
    if (!backedUp()) release();
  };

  let answered = true;
  ws.on('pong', () => {
    answered = true;
  });
  const heartbeat = setInterval(() => {
    if (!answered) {
      (ws.terminate ?? ws.close).call(ws);
      return;
    }

    answered = false;

    try {
      ws.ping();
    } catch {
      /* closing; the close handler clears this timer */
    }
  }, WS_PING_MS);
  heartbeat.unref?.();

  ws.on('message', (data: Buffer) => inbound.push(data.toString()));
  ws.on('close', () => {
    clearInterval(heartbeat);
    inbound.close();
    ac.abort();
    release();
  });
  ws.on('error', (err: unknown) => inbound.fail(err));
  return {
    inbound,
    abort: ac.signal,
    get isOpen() {
      return ws.readyState === 1; // 1 = OPEN
    },
    send: (data) => ws.send(data, written),
    [MESH_SEND_READY]: () => ws.readyState === 1 && ws.bufferedAmount <= WS_HIGH_WATER_MARK,
    drained: () => (backedUp() ? new Promise<void>((resolve) => waiters.push(resolve)) : Promise.resolve()),
    close: (code, reason) => {
      try {
        ws.close(code, reason);
      } catch {
        /* already closed */
      }
    },
    terminate: () => (ws.terminate ?? ws.close).call(ws),
  };
}

/** Attaches WebSocket upgrade handling to the server: routes to `wsRoutes` or a mesh control path. */
export function attachWs(
  server: http.Server,
  wsRoutes: WsRouteDef[],
  bus?: Bus,
  meshControl?: MeshControl,
  streams?: Set<() => void>,
  limits?: RequestLimits,
  cors?: CorsOptions,
  logger?: Logger,
): void {
  if (wsRoutes.length === 0 && !meshControl) return;
  const WebSocketServer = loadWss();
  // `maxPayload` is the pre-buffer half of `maxWsMessageBytes`: `ws` refuses an oversized frame,
  // fragmented or not, before it is assembled, and closes 1009 itself. `boundInbound` repeats the
  // check on the decoded text, which is the only half Deno and the edge have.
  const wss = WebSocketServer ? new WebSocketServer({ noServer: true, maxPayload: wsMessageBytes(limits) }) : null;
  // The control channel's own server, so its larger bound (#120) never reaches a user route.
  const meshWss =
    WebSocketServer && meshControl
      ? new WebSocketServer({
          noServer: true,
          maxPayload: controlBounds(limits, meshControl.maxFrameBytes).authed.maxWsMessageBytes,
        })
      : null;
  server.on('upgrade', (req, socket, head) => {
    // A peer that resets mid-rejection must not raise an unhandled 'error' on a socket nobody
    // else is listening to yet: that is as fatal as a throw.
    socket.on('error', () => {});

    // Nothing thrown in here may escape. This is a raw EventEmitter listener, so a throw is an
    // uncaught exception that takes the whole process down, not a 500 for one client.
    try {
      routeUpgrade({ wss, meshWss, wsRoutes, bus, meshControl, streams, limits, cors, logger }, req, socket, head);
    } catch {
      if (socket.writable) rejectUpgrade(socket, 500, 'Internal Server Error');
      else socket.destroy();
    }
  });
}

/** What every upgrade on one server shares. */
interface UpgradeEnv {
  wss: any;
  /** The mesh control channel's server, bounded by its own frame limit (#120). */
  meshWss: any;
  wsRoutes: WsRouteDef[];
  bus?: Bus;
  meshControl?: MeshControl;
  streams?: Set<() => void>;
  limits?: RequestLimits;
  cors?: CorsOptions;
  logger?: Logger;
}

/** Routes one upgrade: validates the path the way HTTP does, then mesh control, then the ws route table. */
function routeUpgrade(env: UpgradeEnv, req: http.IncomingMessage, socket: any, head: Buffer): void {
  const { wss, meshWss, wsRoutes, bus, meshControl, streams, limits } = env;
  let path: string;

  // The same normalization the HTTP path runs (`dispatch` in core.ts). Without it a malformed
  // escape reaches `decodeURIComponent` in the matcher and throws, and `//` silently matches.
  try {
    path = normalizeRequestPath((req.url ?? '/').split('?')[0]);
  } catch {
    rejectUpgrade(socket, 400, 'Bad Request');
    return;
  }

  if (meshControl && handleMeshUpgrade(meshWss, meshControl, path, req, socket, head, streams, limits)) return;

  // The reserved path with no control channel: refused exactly as `app.upgrade` refuses it on Deno,
  // Bun and the edge — accept, then close 1008 with the same reason (D17). Never falls through to the
  // ws route table: the boot already refuses any route that claims this path.
  if (path === MESH_CONTROL_PATH) {
    refuseMeshUpgrade(wss, req, socket, head);
    return;
  }

  // Cross-site WebSocket hijacking guard (GHSA-p697-fpqx-pgf3), after the control channel, which
  // authenticates with its secret rather than cookies. The fetch adapters run the same check.
  const origin = req.headers.origin;

  if (!wsOriginAllowed(origin, req.headers.host, env.cors, env.logger)) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return;
  }

  const route = matchWsRoute(wsRoutes, path);

  if (!route) {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  if (!wss) {
    rejectUpgrade(socket, 501, 'Not Implemented');
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws: any) => {
    void runWsConnection(boundInbound(nodeSocket(ws), limits), nodeWsRequest(req), route, bus, streams);
  });
}
