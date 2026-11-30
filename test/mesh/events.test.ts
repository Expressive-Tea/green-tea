import { describe, it, expect } from 'vitest';
import { createApp, Step, Route, Get, Module, needs, type EventPayload } from '../../src/index';

// #97: which teapot a mesh event concerns, and how long each RPC took, on existing payload fields.

@Step({ provides: 'auth', needs: [], export: true })
class Auth {
  run() {
    return { auth: { ok: true } };
  }
}
@Step({ provides: 'broken', needs: [], export: true })
class Broken {
  run(): never {
    throw new Error('db down');
  }
}
@Step({ provides: 'slow', needs: [], export: true })
class Slow {
  async run() {
    await new Promise((r) => setTimeout(r, 300));
    return { slow: true };
  }
}
@Module({ mountpoint: '/api', steps: [Auth, Broken, Slow] })
class TeapotModule {}

@Route('/t')
class Ctl {
  @Get('/auth')
  auth(@needs('auth') auth: any) {
    return { auth };
  }
  @Get('/broken')
  broken(@needs('broken') broken: any) {
    return { broken };
  }
  @Get('/slow')
  slow(@needs('slow') slow: any) {
    return { slow };
  }
}
@Module({ mountpoint: '/api', controllers: [Ctl] })
class TeacupModule {}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

async function pair() {
  const teapot = createApp({ modules: [TeapotModule], experimental: true, logger: quiet, mesh: { secret: 's' } });
  const server = await teapot.listen(0);
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/__mesh__/control`;
  const teacup = createApp({
    modules: [TeacupModule],
    experimental: true,
    logger: quiet,
    mesh: { teapots: [{ url, secret: 's' }], timeoutMs: 100 },
  });
  const seen: Record<string, EventPayload[]> = { teacup: [], teapot: [] };
  for (const kind of ['mesh:connect', 'mesh:rpc', 'mesh:rpc:error'] as const) {
    teacup.bus.on(kind, (e) => seen.teacup!.push({ ...e, scope: kind }));
    teapot.bus.on(kind, (e) => seen.teapot!.push({ ...e, scope: kind }));
  }
  const close = async () => {
    await teacup.close();
    await teapot.close();
    server.close();
  };
  return { teacup, url, seen, close };
}

const get = (path: string) => new Request(`http://x/api/t${path}`, { headers: { 'x-request-id': 'req-97' } });

describe('mesh events carry the peer and the RPC latency (#97)', () => {
  it('mesh:connect names the teapot, and mesh:rpc carries url, durationMs and the request ids', async () => {
    const { teacup, url, seen, close } = await pair();
    try {
      expect((await teacup.fetch(get('/auth'))).status).toBe(200);

      expect(seen.teacup!.find((e) => e.scope === 'mesh:connect')).toMatchObject({ name: url, url });
      const rpc = seen.teacup!.find((e) => e.scope === 'mesh:rpc');
      expect(rpc).toMatchObject({ name: 'auth', url, requestId: 'req-97' });
      expect(rpc!.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      await close();
    }
  });

  it('an error answer is mesh:rpc:error with status and latency on both sides, joined by requestId', async () => {
    const { teacup, url, seen, close } = await pair();
    try {
      expect((await teacup.fetch(get('/broken'))).status).toBe(500);

      const cup = seen.teacup!.find((e) => e.scope === 'mesh:rpc:error');
      expect(cup).toMatchObject({ name: 'broken', url, status: 500, requestId: 'req-97' });
      expect(cup!.durationMs).toBeGreaterThanOrEqual(0);
      const pot = seen.teapot!.find((e) => e.scope === 'mesh:rpc:error');
      expect(pot).toMatchObject({ name: 'broken', status: 500, requestId: 'req-97' });
      expect(pot!.durationMs).toBeGreaterThanOrEqual(0);
      expect(seen.teacup!.some((e) => e.scope === 'mesh:rpc')).toBe(false);
    } finally {
      await close();
    }
  });

  it('a timeout is mesh:rpc:error with status 504 and the time it waited', async () => {
    const { teacup, url, seen, close } = await pair();
    try {
      expect((await teacup.fetch(get('/slow'))).status).toBe(504);

      const err = seen.teacup!.find((e) => e.scope === 'mesh:rpc:error');
      expect(err).toMatchObject({ name: 'slow', url, status: 504, requestId: 'req-97' });
      expect(err!.durationMs).toBeGreaterThanOrEqual(90);
    } finally {
      await close();
    }
  });
});
