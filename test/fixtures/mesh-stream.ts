import { abort, createApp, Get, HttpError, Module, needs, Route, Sse, sse, Step, Stream } from '../../src/index';
import assert from 'node:assert/strict';

export const waitForAbort = (signal: AbortSignal): Promise<void> =>
  signal.aborted ? Promise.resolve() : new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));

export function meshStreamFixture(maxBodyBytes?: number) {
  let started!: (signal: AbortSignal) => void;
  let reading!: (signal: AbortSignal) => void;
  let stopped!: () => void;
  const startedSignal = new Promise<AbortSignal>((resolve) => { started = resolve; });
  const readingStream = new Promise<AbortSignal>((resolve) => { reading = resolve; });
  const stoppedStream = new Promise<void>((resolve) => { stopped = resolve; });
  let pulls = 0;

  @Step({ provides: 'remoteWait', needs: [], export: true })
  class Wait {
    async run(ctx: { abort: AbortSignal }) {
      const signal = ctx.abort;
      started(signal);
      await waitForAbort(signal);
      return { remoteWait: true };
    }
  }

  @Route('/')
  class Remote {
    @Get('/remote-wait', { export: true })
    async wait(@abort() signal: AbortSignal) {
      started(signal);
      await waitForAbort(signal);
      return true;
    }

    @Sse('/sse', { export: true })
    async *events() {
      yield sse({ seq: 1 }, { id: 'one', event: 'item', retry: 123 });
      yield { seq: 2 };
    }

    @Stream('/ndjson', { export: true })
    async *json() {
      yield sse({ seq: 1 }, { id: 'one', event: 'item', retry: 123 });
      yield { seq: 2 };
    }

    @Stream('/idle', { export: true })
    async *idle(@abort() signal: AbortSignal) {
      try {
        yield { ready: true };
        reading(signal);
        await waitForAbort(signal);
      } finally {
        stopped();
      }
    }

    @Stream('/fast', { export: true })
    async *fast() {
      try {
        for (let seq = 0; seq < 100; seq++) {
          pulls++;
          yield { seq };
        }
      } finally {
        stopped();
      }
    }

    @Stream('/too-big', { export: true })
    async *big() {
      yield '🫖'.repeat(300_000); // below the minimum control frame cap in characters, above it in UTF-8 bytes
    }

    @Sse('/fails', { export: true })
    async *fails() {
      yield { ok: true };
      throw new HttpError(503, 'source unavailable');
    }
  }

  @Module({ mountpoint: '/', controllers: [Remote], steps: [Wait] })
  class Teapot {}

  @Route('/')
  class Local {
    @Get('/local-wait')
    wait(@needs('remoteWait') result: unknown) {
      return result;
    }
  }

  @Module({ mountpoint: '/', controllers: [Local] })
  class Teacup {}

  return {
    teapot: createApp({ modules: [Teapot], experimental: true, mesh: { secret: 's' }, limits: { maxBodyBytes } }),
    teacup: (port: number, timeoutMs?: number) => createApp({
      modules: [Teacup],
      experimental: true,
      mesh: { teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 's' }], timeoutMs, reconnect: false },
    }),
    startedSignal,
    readingStream,
    stoppedStream,
    pulls: () => pulls,
  };
}

/** `serveBun` opens every stream with one blank line, so Bun completes the response head (#127). */
const opened = (body: string): string => body.replace(/^\n/, '');

/** Exercise the native Request.signal and stream-cancel paths of a real Fetch adapter. */
export async function checkNativeMeshStreams(port: number, fixture: ReturnType<typeof meshStreamFixture>) {
  const url = `http://127.0.0.1:${port}`;
  const events = await fetch(`${url}/sse`);
  assert.equal(events.headers.get('content-type'), 'text/event-stream');
  assert.equal(opened(await events.text()), 'retry: 123\nevent: item\nid: one\ndata: {"seq":1}\n\ndata: {"seq":2}\n\n');
  const json = await fetch(`${url}/ndjson`);
  assert.equal(json.headers.get('content-type'), 'application/x-ndjson');
  assert.equal(opened(await json.text()), '{"seq":1}\n{"seq":2}\n');

  const client = new AbortController();
  const idle = await fetch(`${url}/idle`, { signal: client.signal });
  const reader = idle.body!.getReader();
  try {
    let first = '';
    while (!opened(first)) first += new TextDecoder().decode((await reader.read()).value);
    assert.equal(opened(first), '{"ready":true}\n');
    const remote = await fixture.readingStream;
    client.abort();
    await fixture.stoppedStream;
    assert.equal(remote.reason?.status, 499);
    assert.equal(remote.reason?.message, 'mesh rpc cancelled by teacup');
  } finally {
    await reader.cancel().catch(() => {});
  }

  const pending = new AbortController();
  const request = fetch(`${url}/local-wait`, { signal: pending.signal });
  const abandoned = assert.rejects(request, { name: 'AbortError' });
  const remote = await fixture.startedSignal;
  pending.abort();
  await abandoned;
  await waitForAbort(remote);
  assert.equal(remote.reason?.status, 499);
}
