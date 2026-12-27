// src/http/core.ts — runtime-neutral request handling core, shared by the Node adapter and (later) app.fetch.
import { HttpError, NotFound } from '../signals';
import { renderError } from '../transformers';
import { isStreamResult, type PipelineResult } from '../pipeline';
import { buildSecurityHeaders, resolveCors, corsPreflightHeaders } from '../security';
import { resolveRoute, allowedMethods, normalizeRequestPath, parseQuery } from './router';
import { pickEncoder } from './stream';
import { acquireBody, type AcquiredBody, type BodyReader } from './body';
import { bodyEtag, findHeader, isNotModified, notModifiedHeaders, staticEtag } from './conditional';
import type { StaticHit } from '../views';
import type { Encoding } from './compression';
import type { RouteDef, HttpOptions, MatchedRoute } from './types';
import type { StreamEncoder } from '../encoders';
import type { Bus } from '../bus';
import type { ServerResponse } from 'node:http';
import { isDenoServerRequest } from './peer';

/**
 * `randomUUID` from the web-standard global, which every supported runtime exposes without a flag:
 * Node (the `engines` floor is 22; the global arrived unflagged in 19), Deno, Bun and workerd.
 *
 * Node 18 lacked it, and this used to fall back to `node:crypto` there. That fallback went with the
 * Node 18 floor.
 */
const randomUUID = (): string => crypto.randomUUID();

/**
 * A runtime-neutral inbound request.
 *
 * The body arrives as a {@link BodyReader} rather than a value, and that is the whole reason this
 * core resolves each request exactly once. When the adapter had to hand over an already-parsed
 * body, it first had to route the request itself — a body is only read for a request that reaches
 * a handler — so both the adapter and `dispatch` resolved the same route from the same inputs, and
 * a four-route app walked its table two and a half times per request. Handing over the *ability*
 * to read instead of the result moves that decision here, where the route is known anyway.
 */
export interface NeutralRequest {
  method: string;
  url: string; // path + query, e.g. "/users/9?x=1"
  headers: Record<string, string | string[] | undefined>;
  /** Called only once a route matches, so an unmatched request still never reads a body. */
  readBody: BodyReader;
  /** The runtime's own request object, passed back to {@link readBody} untouched and never inspected here. */
  source: unknown;
  /** Node uses the response's lifetime for mesh cancellation, including after the upload ends. */
  response?: ServerResponse;
  secure: boolean;
  /**
   * The client address, resolved only when something reads `ctx.ip`. A function of `source` rather
   * than a closure, so an adapter passes one module-level function and allocates nothing per request.
   */
  resolveIp: (source: unknown, opts: HttpOptions | undefined) => string;
  requestId: string;
  traceId?: string;
}

// Module scope, not a local inside `correlateRequest`. Declared there it was a closure allocated
// on every single request, which measured at 0.16 us against a ~4.4 us one — 45% of the whole
// observability overhead, for a helper that captures nothing.
const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/**
 * Derives a request's identity from its headers, for the adapters to stamp on a `NeutralRequest`.
 *
 * **Called by the adapters, not by {@link handle}**, and the placement is the point. An adapter's
 * `BodyReader` renders its own `413` (`server.ts`, `web.ts`) without `handle()` ever producing it,
 * so identity has to exist before the read starts. Generating it in here would leave precisely the
 * failures an operator most wants to correlate with nothing to correlate them by.
 *
 * An `x-request-id` from a gateway is adopted rather than replaced — a service behind a proxy must
 * not open a second identity for a request that already has one. `traceparent` is carried through
 * untouched: core implements no propagation spec, and W3C Trace Context belongs to the exporter.
 */
export function correlateRequest(headers: Record<string, string | string[] | undefined>): {
  requestId: string;
  traceId?: string;
} {
  const incoming = first(headers['x-request-id'])?.trim();
  const traceId = first(headers.traceparent)?.trim();

  // `randomUUID` is not the lazy choice here, it is the measured one. Every supported runtime
  // already batches entropy behind it, so the obvious "faster" replacements are not:
  //
  //   crypto.randomUUID()                       76 ns
  //   batched getRandomValues + hex, 12 bytes   50 ns   cross-runtime, saves 0.26% of a request
  //   batched + Buffer.toString('hex')          49 ns   Node-only, so it cannot be used here
  //   uint32 -> toString(36) from a pool       114 ns
  //   Math.random() x2 -> base36               265 ns   3.5x SLOWER; string work dominates
  //   getRandomValues per call, unbatched      472 ns
  //
  // The only cross-runtime win is 26 ns, against ~10.19 us for a real socketed request. A hand-
  // rolled entropy pool is not worth 0.26%. A lazy getter is separately useless: the adapters and
  // the payload builders both spread this object, and the first spread materialises it.
  return { requestId: incoming || randomUUID(), traceId: traceId || undefined };
}

/** The neutral shape of a response: a fully buffered body, or a stream to pipe frame-by-frame. */
export type NeutralOutcome =
  | { kind: 'buffered'; status: number; headers: Record<string, string | string[]>; body: string | Buffer }
  | {
      kind: 'stream';
      headers: Record<string, string | string[]>;
      stream: AsyncIterable<unknown>;
      encoder: StreamEncoder;
      /** The client cancelled the stream. Only the Fetch adapter calls it: on Node the response's own `close` says so. */
      onCancel: () => void;
      /** The matched route's pattern, for naming the stream lifecycle events. */
      route: string;
      /** Set by `compressOutcome`: the adapter encodes each frame with it and flushes. */
      encoding?: Encoding;
    };

/** {@link handle}'s result for a normal (non-preflight) request. */
export interface HandleResult {
  injected: Record<string, string>;
  outcome: NeutralOutcome;
}

/** {@link handle}'s result for a CORS preflight: the caller must answer with 204 + these headers. */
export interface Preflight {
  preflight: Record<string, string>;
}

/**
 * Computes the security + CORS headers that get injected into every response for a request — the same
 * authoritative set {@link handle} applies to its outcomes. Shared with `buildFetch` (src/http/web.ts)
 * so early-failure responses (413/400/501, before a route even matches) carry the same headers Node's
 * `patchResponseHeaders` would have installed up-front.
 */
export function computeInjected(
  opts: HttpOptions | undefined,
  req: { secure: boolean; headers: Record<string, string | string[] | undefined> },
): Record<string, string> {
  const injected: Record<string, string> = { ...buildSecurityHeaders(opts?.security ?? true, req.secure) };
  if (opts?.cors) Object.assign(injected, resolveCors(opts.cors, req, opts.logger));
  return injected;
}

function errorOutcome(
  error: unknown,
  req: NeutralRequest,
  injected: Record<string, string>,
  opts: HttpOptions | undefined,
  headers: Record<string, string | string[]> = {},
): HandleResult {
  const rendered = renderError(error, req, opts?.onError, opts?.logger);
  return {
    injected,
    outcome: bodyless({
      kind: 'buffered',
      status: rendered.status,
      headers: { ...rendered.headers, ...headers },
      body: req.method === 'HEAD' ? '' : rendered.body,
    }),
  };
}

type Buffered = Extract<NeutralOutcome, { kind: 'buffered' }>;

/**
 * A `304` has no body on any adapter, and none of the headers that describe one. This is the one
 * place every buffered outcome passes through on its way out, so a handler that throws
 * `NotModified` — rendered by the default renderer as a JSON envelope — answers the same bodiless
 * `304` the ETag path does. Node would drop the body of a 304 by itself; the fetch adapters already
 * null it; the `content-type` would still have gone out on both.
 */
function bodyless(outcome: Buffered): Buffered {
  if (outcome.status !== 304) return outcome;
  return { kind: 'buffered', status: 304, headers: notModifiedHeaders(outcome.headers), body: '' };
}

/**
 * Answers a static hit: `ETag` + `Last-Modified` from the resolver's `stat`, `Cache-Control` from the
 * `static` option, and a `304` — decided before the file is read, so a revalidation costs a `stat`
 * and nothing more. HEAD never reads either.
 */
async function staticOutcome(hit: StaticHit, req: NeutralRequest): Promise<Buffered> {
  const etag = staticEtag(hit.size, hit.mtimeMs);
  const headers: Record<string, string> = {
    'content-type': hit.contentType,
    etag,
    'last-modified': new Date(hit.mtimeMs).toUTCString(),
    'cache-control': hit.cacheControl,
  };

  if (isNotModified(req.headers, etag, hit.mtimeMs))
    return bodyless({ kind: 'buffered', status: 304, headers, body: '' });

  return { kind: 'buffered', status: 200, headers, body: req.method === 'HEAD' ? '' : await hit.read() };
}

/**
 * `createApp({ etag: true })` for a handler response: a buffered `200` to GET/HEAD gets a weak ETag
 * from its body — computed before HEAD blanks the body, so HEAD and GET carry the same tag — unless
 * the handler set one, which is kept and only compared. A match becomes a bodiless `304`. The
 * handler has already run: this saves bandwidth, not work.
 */
function tagged(
  result: { status: number; headers: Record<string, string | string[]>; body: string },
  req: NeutralRequest,
): Buffered {
  const key = findHeader(result.headers, 'etag');
  const existing = key === undefined ? undefined : result.headers[key];
  // ETag is single-valued: from an array, the last value wins, as a repeated `setHeader` would.
  const own = Array.isArray(existing) ? existing[existing.length - 1] : existing;
  const etag = own ?? bodyEtag(result.body);
  const headers = { ...result.headers, [key ?? 'etag']: etag };

  if (isNotModified(req.headers, etag)) return bodyless({ kind: 'buffered', status: 304, headers, body: '' });

  return { kind: 'buffered', status: 200, headers, body: req.method === 'HEAD' ? '' : result.body };
}

async function unmatchedOutcome(
  routes: RouteDef[],
  opts: HttpOptions | undefined,
  req: NeutralRequest,
  path: string,
  injected: Record<string, string>,
): Promise<HandleResult> {
  if ((req.method === 'GET' || req.method === 'HEAD') && opts?.static) {
    const hit = await opts.static(path);
    if (hit) return { injected, outcome: await staticOutcome(hit, req) };
  }

  const allow = allowedMethods(routes, path);

  if (req.method === 'OPTIONS' && allow.length) {
    return {
      injected,
      outcome: { kind: 'buffered', status: 204, headers: { allow: allow.join(', ') }, body: '' },
    };
  }

  const error = allow.length ? new HttpError(405, 'Method Not Allowed') : new NotFound('Not Found');
  return errorOutcome(error, req, injected, opts, allow.length ? { allow: allow.join(', ') } : {});
}

/**
 * The `route` reported for a request no route matched.
 *
 * A bounded value rather than an empty field, and deliberately unlike any pattern a user can
 * declare — a route pattern starts with `/`, so this cannot collide with one. It aggregates as a
 * single series where the concrete path would produce one per distinct URL.
 */
export const UNMATCHED_ROUTE = '<unmatched>';

/** What `dispatch` learned along the way that `handle` needs in order to describe the request afterwards. */
interface Trace {
  route?: string;
}

/**
 * Runtime-neutral request handler: security/CORS headers, preflight short-circuit, route match / 404 / 405,
 * route-handler invocation with error rendering, and the buffered-vs-stream decision. Does no I/O — the
 * caller (a Node adapter, a fetch adapter, …) reads/writes the actual request/response.
 *
 * Wraps {@link dispatch} with the request-level lifecycle events. `request:end` fires when the handler
 * returns, **not** when a stream it produced finishes: a route that returns an `AsyncIterable` is done
 * here in milliseconds while its connection may live for hours, and ending the span at close would put
 * hour-long SSE connections and 2 ms buffered replies in one latency distribution, ruining both.
 * `stream:open`/`stream:close` already describe the connection, and now carry the same `requestId`.
 */
export function handle(
  routes: RouteDef[],
  opts: HttpOptions | undefined,
  req: NeutralRequest,
  injected?: Record<string, string>,
): Promise<HandleResult | Preflight> {
  const bus = opts?.bus;

  // Deliberately not `async`. Wrapping `dispatch` in a second async frame costs a promise and two
  // microtask ticks per request — measured at 0.43 us, an order of magnitude more than the four
  // Map lookups this branch avoids. An unobserved app returns dispatch's own promise untouched.
  if (
    bus === undefined ||
    !(
      bus.hasListeners('request:start') ||
      bus.hasListeners('request:end') ||
      bus.hasListeners('route:matched') ||
      bus.hasListeners('route:unmatched')
    )
  ) {
    return dispatch(routes, opts, req, undefined, undefined, injected);
  }

  return observedDispatch(routes, opts, req, bus, injected);
}

/**
 * Whether anything is listening for the request pair — the one check both adapters need before
 * paying for a `performance.now()` on a request they are about to refuse.
 */
export function watchingRequests(bus: Bus | undefined): bus is Bus {
  return bus !== undefined && (bus.hasListeners('request:start') || bus.hasListeners('request:end'));
}

/**
 * Emits the lifecycle pair for a request shed before routing.
 *
 * A shed request never reaches {@link handle}, so `observedDispatch` — the emitter every other
 * terminal path goes through — never sees it, and an adapter that emitted only `request:end` would
 * be the first thing in the tree to break the pairing {@link LifecycleEvent} guarantees. Both
 * events are emitted here, in order, so a consumer that opens per-`requestId` state on
 * `request:start` and closes it on `request:end` does not start leaking half-open entries the first
 * time a server sheds — under load, which is when it can least afford them.
 *
 * Each event keeps its own listener guard: the pairing is a promise to a subscriber of *both*, and
 * costs nothing for a subscriber of one.
 */
export function emitShedPair(
  bus: Bus,
  req: { method: string; url: string; requestId?: string; traceId?: string },
  startedAt: number,
): void {
  const name = `${req.method} ${req.url}`;

  if (bus.hasListeners('request:start'))
    bus.emit('request:start', { name, method: req.method, requestId: req.requestId, traceId: req.traceId });

  if (bus.hasListeners('request:end'))
    bus.emit('request:end', {
      name,
      method: req.method,
      status: 503,
      durationMs: performance.now() - startedAt,
      requestId: req.requestId,
      traceId: req.traceId,
    });
}

async function observedDispatch(
  routes: RouteDef[],
  opts: HttpOptions | undefined,
  req: NeutralRequest,
  bus: Bus,
  injected?: Record<string, string>,
): Promise<HandleResult | Preflight> {
  const watchingEnd = bus.hasListeners('request:end');
  const startedAt = watchingEnd ? performance.now() : 0;
  const trace: Trace = {};

  if (bus.hasListeners('request:start'))
    bus.emit('request:start', {
      name: `${req.method} ${req.url}`,
      method: req.method,
      requestId: req.requestId,
      traceId: req.traceId,
    });

  const result = await dispatch(routes, opts, req, bus, trace, injected);

  if (watchingEnd) {
    // A preflight is a 204 the router never routed; a stream has no status of its own and is a 200
    // by the time anything is piped.
    const status = 'preflight' in result ? 204 : result.outcome.kind === 'buffered' ? result.outcome.status : 200;
    bus.emit('request:end', {
      name: trace.route ?? `${req.method} ${req.url}`,
      method: req.method,
      route: trace.route,
      status,
      durationMs: performance.now() - startedAt,
      requestId: req.requestId,
      traceId: req.traceId,
    });
  }

  return result;
}

/** Internal request lifetime, read only when forwarding a mesh call. */
export const MESH_REQUEST_ABORT: unique symbol = Symbol('mesh request abort');

/**
 * Deno: the first read of `Request.signal` starts a native op, which cost a small route 40% of its
 * throughput, so it is read only for a handler still running after this long. One timer for all of them.
 * A client that leaves is noticed that much later at worst.
 */
const FOLLOW_AFTER_MS = 50;
let followers: RouteRequest[] = [];

function followLater(request: RouteRequest): void {
  if (followers.push(request) > 1) return;
  setTimeout(() => {
    const due = followers;
    followers = [];
    for (const waiting of due) waiting.follow();
  }, FOLLOW_AFTER_MS);
}

/**
 * The request a route handler receives.
 *
 * `ip` is resolved on its first read and kept. Most routes never read it, and on Bun resolving it
 * is a native call. A step may assign it, as it may any key. The accessor is on the prototype rather
 * than in an object literal: a literal with an accessor is a slow object in V8 and JSC, and every
 * read of every key paid for it, which cost Node and Deno 15-24%.
 */
class RouteRequest {
  method: string;
  url: string;
  headers: NeutralRequest['headers'];
  query: Record<string, string>;
  protocol: 'http' | 'https';
  requestId: string;
  traceId: string | undefined;
  private resolved: string | undefined = undefined;
  private client: AbortController | undefined = undefined;
  private handled = false;
  private gone = false;

  constructor(
    private readonly req: NeutralRequest,
    private readonly opts: HttpOptions | undefined,
    public params: Record<string, string>,
    public body: unknown,
    public rawBody: Uint8Array | undefined,
  ) {
    this.method = req.method;
    this.url = req.url;
    this.headers = req.headers;
    this.query = parseQuery(req.url);
    this.protocol = req.secure ? 'https' : 'http';
    this.requestId = req.requestId;
    this.traceId = req.traceId;
  }

  get ip(): string {
    return (this.resolved ??= this.req.resolveIp(this.req.source, this.opts));
  }

  set ip(value: string) {
    this.resolved = value;
  }

  /**
   * Lazy, like `ip`: most routes never ask, and a controller and a listener per request are not free.
   *
   * On Node the response's `close` covers the whole exchange; it also fires after a response that ended
   * well, which is not a disconnect. A Fetch `Request` has its own signal, trusted only until the handler
   * returns, because Deno may abort it when the response completes. From there the stream's `cancel` counts.
   */
  get abort(): AbortSignal {
    if (this.client) return this.client.signal;
    const client = (this.client = new AbortController());
    const { response } = this.req;

    if (response) {
      const closed = () => {
        if (!response.writableFinished) client.abort();
      };

      if (response.destroyed) closed();
      else response.on('close', closed);
    } else if (this.gone) client.abort();
    else if (!this.handled) {
      const source = this.req.source as Request | undefined;
      if (source && isDenoServerRequest(source)) followLater(this);
      else this.follow();
    }

    return client.signal;
  }

  /** Passes on the abort of the request's own signal, until the handler returns. */
  follow(): void {
    const { client } = this;
    if (!client || this.handled) return;
    const source = (this.req.source as Request | undefined)?.signal;
    if (source?.aborted) client.abort(source.reason);
    else source?.addEventListener('abort', () => this.handled || client.abort(source.reason), { once: true });
  }

  /** The handler has returned, so the request's own signal no longer says anything about the client. */
  finish(): void {
    this.handled = true;
  }

  /** The client cancelled the stream this request returned. */
  hangUp(): void {
    this.gone = true;
    this.client?.abort();
  }

  get [MESH_REQUEST_ABORT](): AbortSignal | ServerResponse | Request | undefined {
    const { response, source } = this.req;
    if (response) return response;

    const request = source as Request | undefined;
    // Deno: the Request itself, not its signal. The first `signal` read starts a native op, so the
    // mesh link reads it only for a call that outlived a sweep (see `sweepClients` in mesh/link.ts).
    if (request && isDenoServerRequest(request)) return request;
    return request?.signal;
  }

  /**
   * A stream body runs after the response has started, when the socket the address would come
   * from may already be gone, so once a stream is returned an address nothing has read yet is `''`.
   */
  seal(): void {
    this.resolved ??= '';
  }
}

/** Runs the matched route's handler, turning a throw into the standard error envelope. */
async function runHandler(
  matched: MatchedRoute,
  req: NeutralRequest,
  acquired: AcquiredBody,
  opts: HttpOptions | undefined,
): Promise<{ result: PipelineResult; request: RouteRequest }> {
  const request = new RouteRequest(req, opts, matched.params, acquired.body, acquired.bytes);
  let result: PipelineResult;

  try {
    result = await matched.def.handler(request);
  } catch (error) {
    result = renderError(error, req, opts?.onError, opts?.logger);
  }

  request.finish();
  if (isStreamResult(result)) request.seal();
  return { result, request };
}

async function dispatch(
  routes: RouteDef[],
  opts: HttpOptions | undefined,
  req: NeutralRequest,
  bus: Bus | undefined,
  trace: Trace | undefined,
  precomputed?: Record<string, string>,
): Promise<HandleResult | Preflight> {
  // Both adapters compute this before routing, because a response written above `handle()` — a
  // shed 503, a 413 from the body reader — has to carry the same headers as one written below it.
  // Recomputing here would run `security` and, worse, the `origins` predicate a second time for
  // one request. `computeInjected` stays as the fallback for callers that have nothing yet.
  const injected = precomputed ?? computeInjected(opts, req);
  let path: string;

  try {
    path = normalizeRequestPath(req.url.split('?')[0]);
  } catch {
    return errorOutcome(new HttpError(400, 'Bad Request'), req, injected, opts);
  }

  if (opts?.cors && req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    return { preflight: corsPreflightHeaders(opts.cors, req, injected) };
  }

  const matched = resolveRoute(routes, req.method, path);

  if (!matched) {
    // `name` here is the path that arrived, and it is the one value in this payload that must never
    // become a metric label: a matched route's path is bounded by the route table, an unmatched one
    // is bounded by nothing at all, and a scanner walking /aaa, /aab, /aac is a memory leak with a
    // metrics backend attached. So the event carries a bounded `route` as well, and so does the
    // `request:end` that follows it, rather than leaving every consumer to invent the same fallback
    // and some of them to get it wrong.
    if (trace) trace.route = UNMATCHED_ROUTE;

    if (bus?.hasListeners('route:unmatched'))
      bus.emit('route:unmatched', {
        name: `${req.method} ${path}`,
        route: UNMATCHED_ROUTE,
        method: req.method,
        requestId: req.requestId,
        traceId: req.traceId,
      });

    return unmatchedOutcome(routes, opts, req, path, injected);
  }

  if (trace) trace.route = matched.def.pattern;

  if (bus?.hasListeners('route:matched'))
    bus.emit('route:matched', {
      name: matched.def.pattern,
      route: matched.def.pattern,
      method: req.method,
      transport: matched.def.transport,
      requestId: req.requestId,
      traceId: req.traceId,
    });

  // `req` is passed straight through as the error context: a `NeutralRequest` already has the
  // `method`/`url`/`headers` an `ErrorRequest` is, so copying those three fields into a fresh
  // object per request bought nothing.
  const acquired = await acquireBody(req.readBody, req.source, matched, opts, req);

  // The adapter rendered this one itself (a 413 it had to answer while reading), or `acquireBody`
  // did (a malformed or unsupported body). Either way it is already the standard envelope, and the
  // caller merges `injected` into it exactly as it does for every other outcome.
  if ('fail' in acquired) return { injected, outcome: { kind: 'buffered', ...acquired.fail } };

  const { result, request } = await runHandler(matched, req, acquired, opts);

  if (isStreamResult(result)) {
    const encoder = pickEncoder(matched.def.transport, String(req.headers.accept ?? ''));
    return {
      injected,
      outcome: {
        kind: 'stream',
        headers: encoder.headers,
        stream: result.stream,
        encoder,
        onCancel: () => request.hangUp(),
        route: matched.def.pattern,
      },
    };
  }

  if (opts?.etag && result.status === 200 && (req.method === 'GET' || req.method === 'HEAD'))
    return { injected, outcome: tagged(result, req) };

  return {
    injected,
    outcome: bodyless({
      kind: 'buffered',
      status: result.status,
      headers: result.headers,
      body: req.method === 'HEAD' ? '' : result.body,
    }),
  };
}
