import { describe, it, expect, afterEach } from 'vitest';
import { createApp, Step, Route, Get, Sse, Module, needs } from '../../src/index';
import { connectAppLink } from '../../src/mesh/link';

// #98: a teapot caps how many RPCs one peer may have running. #147: the teacup holds the rest back.

@Step({ provides: 'slow', needs: [], export: true })
class Slow {
  async run() {
    await new Promise((r) => setTimeout(r, 200));
    return { slow: true };
  }
}
@Module({ mountpoint: '/api', steps: [Slow] })
class TeapotModule {}

@Route('/t')
class Ctl {
  @Get('/')
  get(@needs('slow') slow: any) {
    return { slow };
  }
}
@Module({ mountpoint: '/api', controllers: [Ctl] })
class TeacupModule {}

@Step({ provides: 'work', needs: [], export: true })
class Work2 { run() { return { work: true }; } }
@Module({ mountpoint: '/', steps: [Work2] })
class TeapotModule2 {}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const env = { method: 'GET', params: {}, query: {}, body: undefined, headers: {} };
const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

/** A teapot whose `work` step takes `ms` and ignores cancellation, and a `tick` stream that never ends. */
async function serveTeapot(cap: number, ms = 60) {
  const seen = { running: 0, most: 0, started: 0, refused: 0 };
  @Step({ provides: 'work', needs: [], export: true })
  class Work {
    async run() {
      seen.started++;
      seen.most = Math.max(seen.most, ++seen.running);
      await wait(ms);
      seen.running--;
      return { work: true };
    }
  }
  @Route('/s')
  class Streams {
    @Sse('/tick', { export: true })
    async *tick() { while (true) { yield 1; await wait(10); } }
    @Sse('/big', { export: true })
    async *big() { try { yield 'x'.repeat(8_000_000); } finally { await wait(100); } }
  }
  @Module({ mountpoint: '/', steps: [Work], controllers: [Streams] })
  class M {}
  const app = createApp({ modules: [M], experimental: true, logger: quiet, mesh: { secret: 's', maxInflightPerPeer: cap } });
  app.bus.on('mesh:rpc:error', (e) => { if (e.status === 503) seen.refused++; });
  const server = await app.listen(0);
  cleanup.push(async () => { await app.close(); server.close(); });
  return { seen, app, url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/__mesh__/control` };
}

async function linkTo(url: string, opts: Record<string, unknown> = {}) {
  const link = await connectAppLink({ url, secret: 's', ...opts });
  cleanup.push(() => link.close());
  return link;
}

const status = (call: Promise<unknown>) => call.then(() => 200, (e) => e.status);

describe('calls past the teapot\'s limit wait on the teacup (#147)', () => {
  it('sends them as slots free up, so the teapot refuses none', async () => {
    const { seen, url } = await serveTeapot(2, 20);
    const link = await linkTo(url);
    const calls = Array.from({ length: 8 }, () => status(link.rpc('scope', 'work', env)));
    expect(link.inflight()).toBe(8); // what `least-inflight` balances on counts the ones waiting
    expect(await Promise.all(calls)).toEqual(Array(8).fill(200));
    expect(seen).toMatchObject({ most: 2, started: 8, refused: 0 });
    expect(link.inflight()).toBe(0);
  });

  it('refuses at once when four calls per slot already wait', async () => {
    const { seen, url } = await serveTeapot(1, 20);
    const link = await linkTo(url);
    const calls = Array.from({ length: 5 }, () => status(link.rpc('scope', 'work', env)));
    await expect(link.rpc('scope', 'work', env)).rejects.toMatchObject({ status: 503, headers: { 'retry-after': '1' } });
    expect(seen.started).toBeLessThan(5);
    expect(await Promise.all(calls)).toEqual(Array(5).fill(200));
  });

  it('a cancelled call keeps its slot until the teapot is done with it', async () => {
    const { seen, url } = await serveTeapot(1, 80);
    const link = await linkTo(url);
    const ac = new AbortController();
    const first = status(link.rpc('scope', 'work', env, ac.signal));
    const next = status(link.rpc('scope', 'work', env));
    await wait(20);
    ac.abort();
    expect(await first).toBe(499);
    const late = status(link.rpc('scope', 'work', env)); // the slot is still taken, though nothing is pending on it
    expect(await Promise.all([next, late])).toEqual([200, 200]);
    expect(seen).toMatchObject({ most: 1, started: 3, refused: 0 });
  });

  it('a call whose client leaves while it waits never reaches the teapot', async () => {
    const { seen, url } = await serveTeapot(1, 40);
    const link = await linkTo(url);
    const ac = new AbortController();
    const first = status(link.rpc('scope', 'work', env));
    const waiting = status(link.rpc('scope', 'work', env, ac.signal));
    ac.abort();
    expect(await waiting).toBe(499);
    expect(await first).toBe(200);
    expect(await status(link.rpc('scope', 'work', env))).toBe(200);
    expect(seen.started).toBe(2);
  });

  it('a request JSON cannot carry fails at once and holds no slot, sent or waiting', async () => {
    const { seen, url } = await serveTeapot(1);
    const link = await linkTo(url, { timeoutMs: 2000 });
    const poison = { ...env, body: { n: BigInt(1) } };
    const status = (call: Promise<unknown>) => call.then(() => 200, (e) => e.status);

    expect(await status(link.rpc('scope', 'work', poison))).toBe(500);
    const calls = [env, poison, env].map((ctx) => status(link.rpc('scope', 'work', ctx)));
    expect(await Promise.all(calls)).toEqual([200, 500, 200]);
    expect(seen).toMatchObject({ started: 2, refused: 0 });
    expect((link as any).inflight()).toBe(0);
  });

  it('a stream that fails is closed before its slot is reused', async () => {
    const { seen, url } = await serveTeapot(1);
    const link = await linkTo(url);
    const { stream } = (await link.rpc('route', '/s/big', env)) as { stream: AsyncIterable<unknown> };
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow();
    await link.rpc('scope', 'work', env);
    expect(seen.refused).toBe(0);
  });

  it('does not wait behind open streams, and a closed stream gives its slot back', async () => {
    const { url } = await serveTeapot(1, 5);
    const link = await linkTo(url);
    const { stream } = (await link.rpc('route', '/s/tick', env)) as { stream: AsyncIterable<unknown> };
    const chunks = stream[Symbol.asyncIterator]();
    await chunks.next();
    expect(await status(link.rpc('scope', 'work', env))).toBe(503);
    await chunks.return!();
    expect(await status(link.rpc('scope', 'work', env))).toBe(200);
  });

  it('a dropped session fails the waiting calls, and the next one starts with every slot free', async () => {
    const { app, url } = await serveTeapot(1, 100);
    const link = await linkTo(url, { reconnect: { initialDelayMs: 10, maxDelayMs: 10 } });
    const ac = new AbortController();
    const calls = [status(link.rpc('scope', 'work', env, ac.signal)), status(link.rpc('scope', 'work', env))];
    ac.abort(); // leaves a cancelled call the dropped teapot will never report
    await app.close();
    expect(await Promise.all(calls)).toEqual([499, 503]);
    expect(link.inflight()).toBe(0);

    const port = Number(new URL(url).port);
    const again = createApp({ modules: [TeapotModule2], experimental: true, logger: quiet, mesh: { secret: 's', maxInflightPerPeer: 1 } });
    const server = await again.listen(port);
    cleanup.push(async () => { await again.close(); server.close(); });
    while (!link.up()) await wait(10);
    expect(await status(link.rpc('scope', 'work', env))).toBe(200);
  });
});

describe('mesh maxInflightPerPeer (#98)', () => {
  it('a route that needs a remote step waits past the cap instead of answering 503', async () => {
    const teapot = createApp({
      modules: [TeapotModule],
      experimental: true,
      logger: quiet,
      mesh: { secret: 's', maxInflightPerPeer: 2 },
    });
    const refused: unknown[] = [];
    teapot.bus.on('mesh:rpc:error', (e) => refused.push(e.status));
    const server = await teapot.listen(0);
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/__mesh__/control`;
    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger: quiet,
      mesh: { teapots: [{ url, secret: 's' }] },
    });

    try {
      await teacup.ready();
      const get = () => teacup.fetch(new Request('http://x/api/t'));
      const results = await Promise.all([get(), get(), get()]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(refused).toEqual([]);
    } finally {
      await teacup.close();
      await teapot.close();
      server.close();
    }
  }, 15_000);

  it('rejects a cap that is not a positive integer', async () => {
    const teapot = createApp({
      modules: [TeapotModule],
      experimental: true,
      logger: quiet,
      mesh: { secret: 's', maxInflightPerPeer: 0 },
    });

    try {
      await expect(teapot.ready()).rejects.toThrow(/maxInflightPerPeer must be a positive integer/);
    } finally {
      await teapot.close();
    }
  });
});
