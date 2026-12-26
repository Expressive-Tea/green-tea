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
  /** A later step does not depend on this one, so it can run while this one is pending. */
  overlaps?: boolean;
  /** Positions, in the same list, of the steps that need this one. */
  dependents?: number[];
  /**
   * Set when another step can run at the same time: only these keys of the output are merged. Two such
   * steps could return the same undeclared key, and the last one to finish would win.
   */
  merges?: string[];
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

/** Merges a step's output into the context: all of it, or the declared keys when the step can overlap another. */
function mergeOutput(context: any, step: PipelineStep, output: any): void {
  if (!step.merges) Object.assign(context, output);
  // `overrides` are not checked for what they return, and `Object.assign` accepts nothing at all.
  else if (output != null) for (const key of step.merges) if (key in Object(output)) context[key] = output[key];
}

/**
 * Run `steps` in order, overlapping those that do not need each other, merging each step's output into the context and emitting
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

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    if (watchingEnter) bus.emit('request:step:enter', { name: step.name, scope: step.origin, ...correlation });

    try {
      // Await only what is awaitable. A synchronous step, the usual kind, returns its object
      // directly, and awaiting it anyway queued a microtask per step for nothing: in isolation that
      // was about a fifth of what running three steps cost.
      let output = step.run(context);

      if (typeof output?.then === 'function') {
        // Not awaited, so a failure in the tree is not reported a second time by the catch below.
        if (step.overlaps) return new StepTree(steps, index, context, bus, correlation).run(output, mark);
        output = await output;
      }

      mergeOutput(context, step, output);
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
 * Runs the rest of a route's steps once the one at `first` has returned a promise: each step starts
 * as soon as the steps it needs are done, so steps that do not need each other overlap.
 *
 * The first failure answers the request and no further step starts. Steps already running are not
 * stopped; their events still fire, and their late output or rejection is dropped.
 */
class StepTree {
  /** Settles with the context once every step is done, or with the first failure. */
  readonly result: Promise<any>;
  /** How many steps each one still waits for; -1 once started. Steps before `first` are done. */
  private readonly waits: number[];
  private left: number;
  private failed = false;
  private resolve!: (context: any) => void;
  private reject!: (error: unknown) => void;

  constructor(
    private readonly steps: PipelineStep[],
    private readonly first: number,
    private readonly context: any,
    private readonly bus: Bus,
    private readonly correlation: Correlation,
  ) {
    this.left = steps.length - first;
    this.waits = new Array(steps.length).fill(0);
    for (let i = first; i < steps.length; i++) for (const next of steps[i].dependents ?? []) this.waits[next]++;

    this.result = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  /** Takes over with the first step already `running` since `start`. */
  run(running: PromiseLike<unknown>, start: number): Promise<any> {
    this.waits[this.first] = -1;
    this.track(this.steps[this.first], start, running);
    for (let i = this.first + 1; i < this.steps.length; i++) if (this.waits[i] === 0) this.launch(i);
    return this.result;
  }

  private launch(index: number): void {
    if (this.failed) return;
    const { bus, correlation } = this;
    const step = this.steps[index];
    this.waits[index] = -1;
    if (bus.hasListeners('request:step:enter'))
      bus.emit('request:step:enter', { name: step.name, scope: step.origin, ...correlation });
    const start =
      bus.hasListeners('request:step:leave') || bus.hasListeners('request:step:error') ? performance.now() : 0;
    let output: any;

    try {
      output = step.run(this.context);
    } catch (error) {
      return this.fail(step, start, error);
    }

    if (typeof output?.then === 'function') this.track(step, start, output);
    else this.done(step, start, output);
  }

  private track(step: PipelineStep, start: number, output: PromiseLike<unknown>): void {
    Promise.resolve(output).then(
      (value) => this.done(step, start, value),
      (error) => this.fail(step, start, error),
    );
  }

  private done(step: PipelineStep, start: number, output: unknown): void {
    try {
      if (!this.failed) mergeOutput(this.context, step, output);
    } catch (error) {
      return this.fail(step, start, error);
    }

    if (this.bus.hasListeners('request:step:leave')) this.bus.emit('request:step:leave', this.timed(step, start));
    if (this.failed) return;
    if (--this.left === 0) return this.resolve(this.context);
    for (const next of step.dependents ?? []) if (--this.waits[next] === 0) this.launch(next);
  }

  private fail(step: PipelineStep, start: number, error: unknown): void {
    this.failed = true;
    if (this.bus.hasListeners('request:step:error'))
      this.bus.emit('request:step:error', { ...this.timed(step, start), error });
    this.reject(error);
  }

  private timed(step: PipelineStep, start: number) {
    return { name: step.name, scope: step.origin, durationMs: performance.now() - start, ...this.correlation };
  }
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
