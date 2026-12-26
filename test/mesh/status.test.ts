import { describe, it, expect } from 'vitest';
import { createApp, Step, Route, Get, Module, needs } from '../../src/index';

// #109: the dev-only mesh status page and the remote nodes in /__graph__.

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

@Step({ provides: 'auth', needs: [], export: true })
class Auth {
  run() {
    return { auth: { ok: true } };
  }
}
@Route('/svc')
class SvcCtl {
  @Get('/ping', { export: true })
  ping() {
    return { pong: true };
  }
}
@Module({ mountpoint: '/api', steps: [Auth], controllers: [SvcCtl] })
class TeapotModule {}

@Route('/local')
class LocalCtl {
  @Get('/who')
  who(@needs('auth') auth: unknown, @needs('billing') billing: unknown) {
    return { auth, billing };
  }
}
@Module({ mountpoint: '/api', controllers: [LocalCtl] })
class TeacupModule {}

async function teapot(status = false) {
  const app = createApp({ modules: [TeapotModule], experimental: true, logger: quiet, mesh: { secret: 's', status } });
  const server = await app.listen(0);
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/__mesh__/control`;
  return {
    app,
    url,
    stop: async () => {
      await app.close();
      server.close();
    },
  };
}

const json = async (app: ReturnType<typeof createApp>, path: string) =>
  (await app.fetch(new Request(`http://x${path}`, { headers: { accept: 'application/json' } }))).json() as Promise<any>;

describe('mesh status page (#109)', () => {
  it('is not served unless mesh.status is on', async () => {
    const t = await teapot();
    try {
      expect((await t.app.fetch(new Request('http://x/__mesh__/status'))).status).toBe(404);
    } finally {
      await t.stop();
    }
  });

  it('shows each pool member, its exports, latency, and the degraded tokens', async () => {
    const a = await teapot();
    const b = await teapot();
    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger: quiet,
      devGraph: true,
      mesh: {
        teapots: [
          { name: 'core', urls: [a.url, b.url], secret: 's' },
          { name: 'billing', url: 'ws://127.0.0.1:1/__mesh__/control', secret: 's' },
        ],
        bootTimeoutMs: 50,
        status: true,
      },
    });
    try {
      // Its `billing` token is degraded, so it answers 503 before asking `core` for anything.
      expect((await teacup.fetch(new Request('http://x/api/local/who'))).status).toBe(503);
      await teacup.fetch(new Request('http://x/api/svc/ping'));
      await b.stop();
      await new Promise((r) => setTimeout(r, 100));
      const s = await json(teacup, '/__mesh__/status');

      expect(s.teapots.map((t: any) => t.name)).toEqual(['core', 'billing']);
      const core = s.teapots[0];
      expect(core.balance).toBe('round-robin');
      expect(core.steps).toEqual(['auth']);
      expect(core.routes).toEqual(['GET /api/svc/ping']);
      expect(core.members.map((m: any) => [m.url, m.up])).toEqual([
        [a.url, true],
        [b.url, false],
      ]);
      expect(core.members.some((m: any) => typeof m.p50 === 'number' && m.p99 >= m.p50)).toBe(true);
      expect(s.teapots[1].members).toEqual([{ url: 'ws://127.0.0.1:1/__mesh__/control', up: false, inflight: 0 }]);
      expect(s.degraded).toEqual(['billing']);

      const html = await (await teacup.fetch(new Request('http://x/__mesh__/status'))).text();
      expect(html).toContain('<h2>core <small>round-robin</small></h2>');

      const graph = await (await teacup.fetch(new Request('http://x/__graph__'))).text();
      expect(graph).toContain('"origin":"mesh:core"');
    } finally {
      await teacup.close();
      await a.stop();
    }
  });

  it('on a teapot, counts the connected teacups by identity', async () => {
    const t = await teapot(true);
    const teacup = createApp({
      modules: [],
      experimental: true,
      logger: quiet,
      mesh: { teapots: [{ url: t.url, secret: 's' }] },
    });
    try {
      await teacup.ready();
      await new Promise((r) => setTimeout(r, 50));
      expect((await json(t.app, '/__mesh__/status')).teacups).toEqual({ shared: 1 });
      await teacup.close();
      await new Promise((r) => setTimeout(r, 100));
      expect((await json(t.app, '/__mesh__/status')).teacups).toEqual({});
    } finally {
      await t.stop();
    }
  });
});
