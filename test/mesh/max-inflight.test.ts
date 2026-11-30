import { describe, it, expect } from 'vitest';
import { createApp, Step, Route, Get, Module, needs } from '../../src/index';

// #98: a teapot caps how many RPCs one peer may have running; over the cap, 503 + retry-after.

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

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

describe('mesh maxInflightPerPeer (#98)', () => {
  it('answers 503 with retry-after over the cap, and serves again once calls finish', async () => {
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
      const statuses = results.map((r) => r.status).sort();

      expect(statuses).toEqual([200, 200, 503]);
      expect(results.find((r) => r.status === 503)!.headers.get('retry-after')).toBe('1');
      expect(refused).toEqual([503]);

      // the counter went back down: the cap is on concurrency, not a budget that runs out
      expect((await get()).status).toBe(200);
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
