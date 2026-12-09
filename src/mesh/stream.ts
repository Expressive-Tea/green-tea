import { channel } from '../channel';
import { isSseEvent, sse } from '../encoders';
import { sendWhenDrained, type WsSocket } from '../http/ws-core';
import { HttpError } from '../signals';
import { encode, type Frame } from './protocol';

type Chunk = Extract<Frame, { type: 'rpc-chunk' }>;

/** One credit per next(): the teapot stays idle until the HTTP adapter asks for an item. */
export class MeshStreamReader implements AsyncIterableIterator<unknown> {
  private readonly items = channel<unknown>({ buffer: 1 });
  private readonly reader = this.items[Symbol.asyncIterator]();
  private waiting = false;

  constructor(
    private readonly socket: WsSocket,
    private readonly id: string,
    private readonly cancel: () => void,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<unknown> {
    return this;
  }

  next(): Promise<IteratorResult<unknown>> {
    if (this.items.closed) return this.reader.next();
    if (this.waiting) return Promise.reject(new Error('mesh stream already has a pending read'));
    this.waiting = true;
    const next = this.reader.next();
    void sendWhenDrained(this.socket, () =>
      this.items.closed ? undefined : encode({ type: 'rpc-credit', id: this.id }),
    ).catch((error) => {
      this.end(error);
      this.cancel();
    });
    return next;
  }

  receive({ data, sse: fields }: Chunk): void {
    if (!this.waiting) {
      this.end(new Error('mesh stream sent a chunk without credit'));
      this.cancel();
      return;
    }

    this.waiting = false;
    this.items.push(fields ? sse(data, { id: fields.id, event: fields.event, retry: fields.retry }) : data);
  }

  end(error?: unknown): void {
    if (error === undefined) this.items.close();
    else this.items.fail(error);
  }

  return(): Promise<IteratorResult<unknown>> {
    this.end(); // wake any pending next(), including an idle stream
    this.cancel();
    return Promise.resolve({ done: true, value: undefined });
  }
}

async function closeIterator(iterator: AsyncIterator<unknown>): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    /* cleanup must settle even if the source's return throws */
  }
}

function chunkFrame(id: string, value: unknown, maxFrameBytes: number): string {
  // Preserve the SSE brand across JSON by carrying its fields separately from the payload.
  const raw = encode(
    isSseEvent(value)
      ? { type: 'rpc-chunk', id, data: value.data, sse: { id: value.id, event: value.event, retry: value.retry } }
      : { type: 'rpc-chunk', id, data: value },
  );
  if (Buffer.byteLength(raw) > maxFrameBytes)
    throw new HttpError(500, 'mesh stream chunk exceeds the control frame limit');
  return raw;
}

/** Retains the teapot's in-flight slot while the iterator and its cleanup are running. */
export class MeshStreamWriter {
  private readonly credits = channel<void>({ buffer: 1 });
  private readonly credit = this.credits[Symbol.asyncIterator]();
  private readonly iterator: AsyncIterator<unknown>;
  private cleanup?: Promise<void>;
  private done = false;

  constructor(stream: AsyncIterable<unknown>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  grant(): void {
    this.credits.push(undefined);
  }

  cancel(): Promise<void> | undefined {
    this.credits.close();
    if (!this.done) this.cleanup ??= closeIterator(this.iterator);
    return this.cleanup;
  }

  async pump(socket: WsSocket, id: string, signal: AbortSignal, maxFrameBytes: number): Promise<void> {
    while (!(await this.credit.next()).done && !signal.aborted) {
      const next = await this.iterator.next();
      if (signal.aborted) return;

      if (next.done) {
        this.done = true;
        return;
      }

      const chunk = chunkFrame(id, next.value, maxFrameBytes);
      await sendWhenDrained(socket, () => (signal.aborted ? undefined : chunk));
    }
  }
}
