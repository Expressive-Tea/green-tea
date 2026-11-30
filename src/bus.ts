/**
 * Names of every lifecycle event the framework emits over the {@link Bus}.
 *
 * ### The request pair is a guarantee
 *
 * **Every `request:end` is preceded by a `request:start` carrying the same `requestId`.** A
 * consumer may open per-request state on the first and close it on the second without checking
 * whether the request got as far as a route — a shed `503` emits the pair as surely as a `200`
 * does.
 *
 * This is a promise to emitters as much as to subscribers: a terminal path that emits one must
 * emit the other, in that order. It held by accident until `maxConcurrentRequests` added the first
 * terminal path that does not reach the router, and `test/lifecycle-pairing.test.ts` enumerates
 * every response shape so that the next one cannot break it quietly. The alternative — documenting
 * `request:end` as standalone — was rejected because it makes the obvious consumer wrong: an
 * in-flight gauge counting `start` up and `end` down would drift negative under shedding, which is
 * exactly when an operator is reading it.
 *
 * ### `request:end` is terminal and universal; the others are additional
 *
 * `request:end` fires for every dispatched request — handled, thrown and unmatched alike — and is
 * the only one of these carrying the real status. **Count it, and nothing else.**
 * `request:failed` and `route:unmatched` describe the *same* request and fire in addition to it, so
 * a consumer that counts them as separate outcomes counts one request twice. See `EventPayload`.
 */
export type LifecycleEvent =
  | 'boot:provider:start'
  | 'boot:provider:ok'
  | 'boot:provider:fail'
  | 'request:step:enter'
  | 'request:step:leave'
  | 'request:step:error'
  // A streaming connection — SSE, NDJSON or a WebSocket — from established to gone. Deliberately
  // *not* the request span: a route returning an `AsyncIterable` is done in milliseconds while its
  // connection may live for hours, so `request:end` fires at the handler's return and these three
  // describe what outlives it. They carry the opening request's `requestId` and `traceId`, which is
  // what lets a consumer join the two rather than watch them as unrelated streams of events.
  | 'stream:open'
  | 'stream:close'
  | 'stream:error'
  | 'mesh:connect'
  | 'mesh:disconnect'
  | 'mesh:rpc:error'
  // One teacup→teapot RPC that answered (#97): `name` the token or route pattern, `url` the
  // teapot, `durationMs` the round trip, plus the request's `requestId`/`traceId`. Its failures
  // (an error answer, a 504 timeout, a 503 when the link drops mid-call) are `mesh:rpc:error`
  // with the same fields and `status`.
  | 'mesh:rpc'
  // A boot-time connect attempt that failed and will be retried until `bootTimeoutMs` passes.
  // Separate from `mesh:disconnect`, which is a link that was up and went away — this one never
  // came up, and a deploy watching for trouble wants to tell those apart.
  | 'mesh:boot:retry'
  // A teacup's remote routes changed after boot (D15): a late teapot connected, a returning one
  // exported a different set, or a link gave up for good. Carries `url`, `added` and `removed`.
  | 'mesh:routes'
  // A token a local node needs has no producer while a teapot is absent, so it is served degraded:
  // its requests answer 503 until a late teapot exports it (#96). Once per token, at boot; the
  // 503s themselves are counted by `request:end`. `mesh:restored` is the same token served again.
  | 'mesh:degraded'
  | 'mesh:restored'
  | 'plugin:mounted'
  // Paired: see the guarantee above. `request:start` has no status and no duration — it says a
  // request arrived, not that it routed.
  | 'request:start'
  | 'request:end'
  // "handler code threw", and *additional* to the `request:end` that follows it — a rendered 422 is
  // also a throw, which is a thing a status alone cannot express.
  | 'request:failed'
  | 'route:matched'
  // Covers a 404 *and* a 405 — the report's `route.not_found` names one outcome and would
  // misreport the other, and "no route ran" is the fact a consumer actually wants. It is also not
  // a synonym for "the request failed": a static file served from `createApp({ static })` matched
  // no route either, and answers 200. Read the status from the `request:end` that follows.
  | 'route:unmatched';

/**
 * Data carried by a lifecycle event: the subject's name plus optional scope, error, timing and
 * the fields that say which request it belongs to.
 *
 * Everything past `name` is optional and stays that way. Boot and mesh events have no request to
 * name, and requiring a shape they cannot fill would only mean inventing values for it.
 *
 * ### One failed request produces three events
 *
 * A single request that throws emits `request:start`, then `request:failed`, then `request:end`.
 * All three carry the same `requestId`, and the first implementation anyone writes counts the
 * failure twice — once from `request:failed` and once from the `request:end` that follows it,
 * under whatever status it invents for the one that had none. `route:unmatched` overlaps the same
 * way: it fires *in addition to* the `request:end` that follows, so a 404 is two events and one
 * outcome.
 *
 * The division of labour, which is the thing to build against:
 *
 * - **`request:end`** — terminal, universal, and the only one carrying the status the client
 *   received. This is the request counter and the latency histogram.
 * - **`request:failed`** — *handler code threw*, which no status can express on its own: a
 *   rendered `422` is also a throw. This is a separate error counter, not a second request
 *   counter.
 * - **`route:unmatched`** — *no route ran*, covering 404 and 405 alike. Also additional.
 *
 * `logRequests` gets this right and is worth reading as a reference (`src/logger.ts`): it takes
 * the outcome from `request:end` and only the message from `request:failed`.
 */
export interface EventPayload {
  /**
   * What the event is about, for a human reading a log line.
   *
   * **Never use this as a metric label.** On the request events it is caller-controlled: for a
   * matched request it is the route pattern, but on `request:start` and `route:unmatched` it is
   * built from the path that arrived. A matched path is bounded by the route table; an unmatched
   * one is bounded by nothing at all, and a scanner walking `/aaa`, `/aab`, `/aac` becomes one
   * label per distinct URL — a memory leak with a metrics backend attached. Label on {@link route},
   * which is bounded by construction.
   */
  name: string;
  scope?: string;
  error?: unknown;
  durationMs?: number;
  /** Correlates every event of one request. Adopted from `x-request-id` when a gateway sent one. */
  requestId?: string;
  /** A `traceparent` header carried verbatim. Core parses nothing — that is the exporter's job. */
  traceId?: string;
  /**
   * The matched *pattern* (`/users/:id`), never the concrete path — see {@link Correlation}.
   *
   * Bounded by the route table, which is what makes it the field to label a metric on. When nothing
   * matched it is `'<unmatched>'` rather than absent, on `route:unmatched` and on the `request:end`
   * that follows it: a single series for every path that was never a route, instead of a fallback
   * each consumer invents and some get wrong. It cannot collide with a real pattern, which always
   * starts with `/`.
   */
  route?: string;
  method?: string;
  transport?: string;
  /**
   * The status the client received. Present on `request:end` always, and on `request:failed`
   * except when a custom `onError` renderer threw while producing it — the one case where the
   * framework does not know what was sent, and will not guess.
   */
  status?: number;
  /**
   * The teapot a teacup-side mesh event concerns: `mesh:connect`, `mesh:disconnect`, `mesh:rpc`,
   * `mesh:rpc:error` and `mesh:routes`. Bounded by `MeshConfig.teapots`, so it is safe as a label.
   */
  url?: string;
  /** `mesh:routes`: routes added to the remote table, as `'METHOD /pattern'`. */
  added?: string[];
  /** `mesh:routes`: routes removed from the remote table, as `'METHOD /pattern'`. */
  removed?: string[];
}

/**
 * The subset of {@link EventPayload} that identifies a request, spread into each of its events.
 *
 * `route` carries the matched pattern rather than the URL that arrived, and that is load-bearing
 * rather than cosmetic: a metrics consumer that labels a counter with a concrete path gets one
 * label per distinct URL, and unbounded label cardinality takes down the metrics backend rather
 * than the application. Handing anyone that shape by default would be the framework's fault.
 */
export type Correlation = Pick<EventPayload, 'requestId' | 'traceId' | 'route' | 'method' | 'transport'>;

/**
 * The read-only half of the {@link Bus}, as `@needs('events')` hands it over.
 *
 * `on` and deliberately not `emit`: a channel anything can write to is not an observation channel,
 * and the framework's own events would stop being trustworthy the moment a node could forge one.
 * Plugins get exactly this same narrowing.
 *
 * `on` returns its own unsubscribe. Use it — a `@Provider` that subscribes should release in
 * `dispose()`, and a `@Step` should not subscribe at all, since it runs once per request and would
 * add a listener each time. A plugin, which gets `on` and `onShutdown` together, is the home this
 * token exists to point at rather than replace.
 */
export interface Events {
  on: Bus['on'];
}

/**
 * Where a bus reports a listener that failed. Kept outside the class, so the exported `Bus` type is
 * unchanged under the API freeze; `createApp` registers its logger here for the bus it builds.
 */
const listenerErrorReporters = new WeakMap<Bus, (event: LifecycleEvent, error: unknown) => void>();

/** Listeners already reported, so a broken one logs once rather than on every event (#77). */
const reportedListeners = new WeakSet<(p: EventPayload) => void>();

/** Internal: route listener failures on `bus` to `report`, once per listener. Not in the public barrel. */
export function reportListenerErrors(bus: Bus, report: (event: LifecycleEvent, error: unknown) => void): void {
  listenerErrorReporters.set(bus, report);
}

/** In-process pub/sub for framework lifecycle events; observer failures are swallowed so they never break the pipeline. */
export class Bus {
  private readonly listeners = new Map<LifecycleEvent, Set<(p: EventPayload) => void>>();

  /** Subscribe `listener` to `event`; returns an unsubscribe function. */
  on(event: LifecycleEvent, listener: (p: EventPayload) => void): () => void {
    const listenerSet = this.listeners.get(event) ?? new Set();
    listenerSet.add(listener);
    this.listeners.set(event, listenerSet);
    return () => listenerSet.delete(listener);
  }

  /**
   * Whether anything is listening to `event` — for skipping the *construction* of a payload nobody
   * will read.
   *
   * Not a micro-optimisation looking for a problem. A correlated payload is built by spreading the
   * request's identity into it, and that spread was measured at ~197 ns per request on a two-step
   * pipeline — against a ~4.5 µs in-process request, on a path where the overwhelmingly common
   * case is an application that subscribes to nothing at all. `emit` cannot help: its argument is
   * already built by the time it is called. Only the caller can decline to build it.
   */
  hasListeners(event: LifecycleEvent): boolean {
    const listenerSet = this.listeners.get(event);
    return listenerSet !== undefined && listenerSet.size > 0;
  }

  private reportFailure(event: LifecycleEvent, listener: (p: EventPayload) => void, error: unknown): void {
    const report = listenerErrorReporters.get(this);
    if (!report || reportedListeners.has(listener)) return;

    reportedListeners.add(listener);

    try {
      report(event, error);
    } catch {
      /* a broken logger must not break the pipeline either */
    }
  }

  /** Dispatch `payload` to every listener of `event`; a throwing listener is isolated and does not affect the others. */
  emit(event: LifecycleEvent, payload: EventPayload): void {
    for (const listener of this.listeners.get(event) ?? []) {
      try {
        // An async listener's failure arrives as a rejection, not a throw. Unhandled, it exits Node
        // (#70), so it gets the same isolation as a sync throw.
        const result: unknown = listener(payload);

        if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, (error: unknown) =>
            this.reportFailure(event, listener, error),
          );
        }
      } catch (error) {
        // observers must never break the pipeline, but a silent failure hides a broken plugin (#77)
        this.reportFailure(event, listener, error);
      }
    }
  }
}
