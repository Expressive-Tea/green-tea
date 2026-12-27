// `@abort()` on HTTP. It was `undefined` on every route that was not a WebSocket, though the docs
// promised it on streams, so a handler that cleaned up in its listener failed the request.
import 'reflect-metadata';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { abort, createApp, Get, Module, Route, Sse, Step, Stream, needs, type App } from '../src/index';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; !check(); i++) {
    if (i === 100) throw new Error('it never happened');
    await settle(10);
  }
}

function build() {
  const signals: AbortSignal[] = [];
  let late: (() => AbortSignal) | undefined;

  @Step({ provides: 'seen', needs: ['req'] })
  class Seen {
    run(ctx: any) {
      return { seen: ctx.abort };
    }
  }

  @Route('/')
  class Routes {
    /** Never yields: only the signal can tell it that the client is gone. */
    @Sse('/idle') idle(@abort() signal: AbortSignal, @needs('seen') seen: AbortSignal) {
      signals.push(signal, seen);
      return (async function* () {
        await new Promise(() => {});
        yield 1;
      })();
    }
    @Stream('/negotiated') negotiated(@abort() signal: AbortSignal) {
      signals.push(signal);
      return (async function* () {
        yield 1;
        await new Promise(() => {});
      })();
    }
    @Sse('/ends') ends(@abort() signal: AbortSignal) {
      signals.push(signal);
      return (async function* () {
        yield 1;
      })();
    }
    /** Reads the signal for the first time when the client has already gone. */
    @Sse('/late') late(@needs('req') req: { abort: AbortSignal }) {
      late = () => req.abort;
      return (async function* () {
        await new Promise(() => {});
        yield 1;
      })();
    }
    @Get('/slow') async slow(@abort() signal: AbortSignal) {
      signals.push(signal);
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      return 'nobody reads this';
    }
    @Get('/quick') quick(@abort() signal: AbortSignal) {
      signals.push(signal);
      return 'ok';
    }
  }

  @Module({ mountpoint: '/', steps: [Seen], controllers: [Routes] })
  class M {}
  return { app: createApp({ modules: [M], logger: silent }), signals, late: () => late!() };
}

interface Client {
  /** Resolves when the response has started, with a way to leave. */
  open(path: string): Promise<() => void>;
  read(path: string): Promise<string>;
}

const open: App[] = [];
afterEach(async () => {
  for (const app of open.splice(0)) await app.close();
});

const CLIENTS: Array<[string, (app: App) => Promise<Client>]> = [
  [
    'fetch',
    async (app) => ({
      open: async (path) => {
        const res = await app.fetch(new Request(`http://x${path}`));
        return () => void res.body!.cancel();
      },
      read: async (path) => (await app.fetch(new Request(`http://x${path}`))).text(),
    }),
  ],
  [
    'node',
    async (app) => {
      const server = (await app.listen(0)) as unknown as { address(): { port: number } };
      open.push(app);
      const base = `http://127.0.0.1:${server.address().port}`;
      return {
        open: (path) =>
          new Promise((resolve) => {
            const req = http.get(`${base}${path}`, () => resolve(() => req.destroy()));
            req.on('error', () => {});
          }),
        read: async (path) => (await fetch(`${base}${path}`)).text(),
      };
    },
  ],
];

describe.each(CLIENTS)('@abort() over HTTP, %s', (_name, connect) => {
  it('fires on a stream that has nothing to say, in the handler and in a step', async () => {
    const { app, signals } = build();
    const leave = await (await connect(app)).open('/idle');
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBe(signals[1]);
    await settle();
    expect(signals[0].aborted).toBe(false);
    leave();
    await until(() => signals[0].aborted);
  });

  it('fires on @Stream', async () => {
    const { app, signals } = build();
    const leave = await (await connect(app)).open('/negotiated');
    expect(signals[0].aborted).toBe(false);
    leave();
    await until(() => signals[0].aborted);
  });

  it('is already aborted when it is first read after the client left', async () => {
    const { app, late } = build();
    const leave = await (await connect(app)).open('/late');
    leave();
    await settle(50);
    expect(late().aborted).toBe(true);
  });

  it('does not fire when a response simply ends', async () => {
    const { app, signals } = build();
    const client = await connect(app);
    expect(await client.read('/ends')).toBe('data: 1\n\n');
    expect(await client.read('/quick')).toBe('"ok"');
    await settle();
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
  });
});

it('a buffered handler hears that its client left: Node', async () => {
  const { app, signals } = build();
  const server = (await app.listen(0)) as unknown as { address(): { port: number } };
  open.push(app);
  const req = http.get(`http://127.0.0.1:${server.address().port}/slow`);
  req.on('error', () => {});
  await until(() => signals.length === 1);
  req.destroy();
  await until(() => signals[0].aborted);
});

it("a buffered handler hears that its client left: the Request's own signal", async () => {
  const { app, signals } = build();
  const client = new AbortController();
  const res = app.fetch(new Request('http://x/slow', { signal: client.signal }));
  await until(() => signals.length === 1);
  client.abort();
  await res;
  expect(signals[0].aborted).toBe(true);
});
