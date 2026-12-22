import { Bus, type Correlation } from './bus';
import { renderError, type ErrorRenderer } from './transformers';
import { isAsyncIterable } from './channel';
import type { TransformerFn, Transport } from './metadata';
import { TransportMismatchError } from './signals';
import type { Logger } from './logger';

/** A single step in a request pipeline: a named unit whose `run` merges its output into the shared context. */
export interface PipelineStep {
  name: string;
  origin: string;
  run: (ctx: any) => any;
}
/**
 * A fully materialized HTTP response produced by a transformer.
 *
 * @experimental Public only through the mesh (`MeshControlDeps`, `RemoteRoute`), which needs
 * `createApp({ experimental: true })`: outside the API freeze, so it may change in any release.
 */
export interface ResponseShape {
  status: number;
  /** A value may be an array: `set-cookie` arrays are sent one line per element, others joined with `, `. */
  headers: Record<string, string | string[]>;
  body: string;
}
/**
 * A streaming response; the async iterable is written to the socket and bypasses the transformer.
 * @experimental Public only through mesh resolvers and remote routes.
 */
export interface StreamResult {
  stream: AsyncIterable<unknown>;
}
/** The outcome of {@link runPipeline}: either a buffered response or a stream. */
export type PipelineResult = ResponseShape | StreamResult;

/** What a route's declared transport requires its handler to return. */
export type ReturnContract = 'buffer' | 'stream' | 'either';

/** Return contract per transport. A new transport just adds a row. `ws` never reaches runPipeline (filtered earlier). */
export const TRANSPORT_RETURN: Record<Transport, ReturnContract> = {
  buffer: 'buffer',
  sse: 'stream',
  ndjson: 'stream',
  ws: 'stream',
  negotiate: 'either',
};

/** Type guard narrowing a {@link PipelineResult} to a {@link StreamResult}. */
export function isStreamResult(result: PipelineResult): result is StreamResult {
  return 'stream' in result;
}

/**
 * Run `steps` in order, merging each step's output into the context and emitting
 * `request:step:enter`/`leave` on the bus. The single place steps are executed — every
 * transport (HTTP, ws, mesh) goes through here so observability is uniform by construction.
 */
export async function runSteps(
  steps: PipelineStep[],
  seed: Record<string, unknown>,
  bus: Bus,
  correlation: Correlation = {},
): Promise<any> {
  // context is intentionally `any`: each step merges arbitrary keys into the accumulator
  const context: any = seed;
  // One timestamp per boundary, not one pair per step: a step's end is the next one's start, so
  // N steps need N+1 readings rather than 2N. Measured at 25.2ns vs 45.3ns per step, against a
  // ~10.19us request — 0.25%, below the 0.3% run-to-run CV of the project's own benchmark, which
  // is why this is always on instead of hiding behind a flag nobody could tune with evidence.
  // Hoisted out of the loop: listeners are registered at boot, so re-deciding this per step buys
  // nothing. When nothing is listening — the common case — the whole block below costs a branch
  // instead of building four payloads and reading three clocks for an audience of nobody.
  const watchingEnter = bus.hasListeners('request:step:enter');
  const watchingLeave = bus.hasListeners('request:step:leave');
  const watchingError = bus.hasListeners('request:step:error');
  const timing = watchingLeave || watchingError;
  let mark = timing ? performance.now() : 0;

  for (const step of steps) {
    if (watchingEnter) bus.emit('request:step:enter', { name: step.name, scope: step.origin, ...correlation });

    try {
      // Await only what is awaitable. A synchronous step, the usual kind, returns its object
      // directly, and awaiting it anyway queued a microtask per step for nothing: in isolation that
      // was about a fifth of what running three steps cost.
      let output = step.run(context);
      if (typeof output?.then === 'function') output = await output;
      Object.assign(context, output);
    } catch (error) {
      // Emitted here, where the step that failed is still known. The outer catch in runPipeline
      // only sees "something in the pipeline threw" and used to report `name: 'pipeline'`, which
      // threw away the one fact the event exists to carry. Rethrown unchanged — this observes.
      if (watchingError) {
        bus.emit('request:step:error', {
          name: step.name,
          scope: step.origin,
          error,
          durationMs: performance.now() - mark,
          ...correlation,
        });
      }

      throw error;
    }

    if (timing) {
      const now = performance.now();
      if (watchingLeave)
        bus.emit('request:step:leave', { name: step.name, scope: step.origin, durationMs: now - mark, ...correlation });
      mark = now;
    }
  }

  return context;
}

/**
 * Run `steps` in order over a context seeded from `seed`, then invoke `handler`.
 * An async-iterable handler result becomes a stream; anything else is run through `transformer`.
 * Errors are caught, emitted on `bus`, and converted to an error response.
 */
export async function runPipeline(args: {
  steps: PipelineStep[];
  handler: (ctx: any) => unknown;
  transformer: TransformerFn;
  seed: Record<string, unknown>;
  bus: Bus;
  transport: Transport;
  onError?: ErrorRenderer;
  logger?: Logger;
  correlation?: Correlation;
}): Promise<PipelineResult> {
  const { steps, handler, transformer, seed, bus, transport, onError, logger, correlation = {} } = args;
  // context is intentionally `any`: each step merges arbitrary keys into the accumulator
  // The seed itself, not a copy. Both callers build it fresh per request, and a spread would evaluate
  // `ctx.ip`'s accessor, resolving on every request the address most routes never read.
  let context: any = seed;

  try {
    context = await runSteps(steps, context, bus, correlation);
    const result = await handler(context);

    // A handler returns a value and a transformer shapes the response. A Fetch `Response` is not a
    // value: JSON-encoded, it went out as `200 {}`, with its status, headers and body all lost.
    if (typeof Response !== 'undefined' && result instanceof Response) {
      throw new TypeError(
        'a handler returned a Response object, which green-tea does not send as is. Return a plain value ' +
          '(sent as JSON), use @Transformer to set the status and headers, or throw an HttpError for an error status',
      );
    }

    const streaming = isAsyncIterable(result);
    const contract = TRANSPORT_RETURN[transport];

    if (contract === 'buffer' && streaming) {
      throw new TransportMismatchError(transport, 'stream', context.req as { method?: string; url?: string });
    }

    if (contract === 'stream' && !streaming) {
      throw new TransportMismatchError(transport, 'value', context.req as { method?: string; url?: string });
    }

    if (streaming) return { stream: result }; // stream path: transformer bypassed
    const transformed = transformer(result);
    return { status: transformed.status ?? 200, headers: transformed.headers ?? {}, body: transformed.body };
  } catch (error) {
    const req = (context.req ?? {}) as { method?: string; url?: string; headers?: Record<string, unknown> };
    let status: number | undefined;

    try {
      const rendered = renderError(
        error,
        { method: req.method ?? '', url: req.url ?? '', headers: (context.headers ?? req.headers ?? {}) as never },
        onError,
        logger,
      );
      status = rendered.status;
      return rendered;
    } finally {
      // Both fire for a failing step, deliberately: `request:step:error` above marks the span,
      // this marks the trace. A tracing exporter needs each, and only emitting the outer one is
      // what produces a trace that says a request failed without saying where.
      //
      // Emitted after the render rather than before it, because the status is only decided there:
      // `onError` may turn any throw into any status, so deriving one from the error would be a
      // guess that a custom renderer makes wrong.
      //
      // In `finally` rather than after the call, so that nothing between here and the emit can cost
      // us the only record that a request failed. `renderError` already contains a throwing
      // `onError` and degrades to the built-in rendering, so this is a second line rather than the
      // first — but a failure whose reporting is what broke is the worst one to lose.
      if (bus.hasListeners('request:failed'))
        bus.emit('request:failed', { name: correlation.route ?? 'pipeline', error, status, ...correlation });
    }
  }
}
