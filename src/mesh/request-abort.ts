// Deno starts a native cancellation op on the first Request.signal read. Give buffered RPCs
// one batch interval to finish before starting it. Two cohorts bound the delay to 8–16 ms.
const OBSERVATION_INTERVAL_MS = 8;
let queued = new Set<DenoRequestAbort>();
let next = new Set<DenoRequestAbort>();
let scheduled = false;

function observeRequests(): void {
  for (const request of queued) request.observe();
  queued.clear();
  [queued, next] = [next, queued];

  scheduled = queued.size > 0;
  if (scheduled) setTimeout(observeRequests, OBSERVATION_INTERVAL_MS);
}

function queueRequest(request: DenoRequestAbort): Set<DenoRequestAbort> {
  const batch = scheduled ? next : queued;
  batch.add(request);

  if (!scheduled) {
    scheduled = true;
    setTimeout(observeRequests, OBSERVATION_INTERVAL_MS);
  }

  return batch;
}

/** One native listener per Deno request, shared by its pending mesh calls. */
export class DenoRequestAbort {
  private signal?: AbortSignal;
  private batch?: Set<DenoRequestAbort>;
  private listener?: () => void;
  private otherListeners?: Set<() => void>;

  constructor(private readonly request: Request) {}

  get aborted(): boolean {
    return this.signal?.aborted === true;
  }

  addEventListener(_event: 'abort', stop: () => void): void {
    if (this.listener) {
      (this.otherListeners ??= new Set()).add(stop);
      return;
    }

    this.listener = stop;
    if (!this.signal) this.batch = queueRequest(this);
  }

  removeEventListener(_event: 'abort', stop: () => void): void {
    if (this.listener !== stop) {
      this.otherListeners?.delete(stop);
      return;
    }

    const remaining = this.otherListeners?.values().next().value;

    if (remaining) {
      this.listener = remaining;
      this.otherListeners!.delete(remaining);
      return;
    }

    this.listener = undefined;
    this.batch?.delete(this);
    this.batch = undefined;
  }

  observe(): void {
    if (this.signal || !this.listener) return;
    this.batch?.delete(this);
    this.batch = undefined;
    this.signal = this.request.signal;
    if (this.signal.aborted) this.handleEvent();
    else this.signal.addEventListener('abort', this, { once: true });
  }

  handleEvent(): void {
    const { listener, otherListeners } = this;
    this.listener = undefined;
    this.otherListeners = undefined;
    listener?.();
    if (otherListeners) for (const stop of otherListeners) stop();
  }
}
