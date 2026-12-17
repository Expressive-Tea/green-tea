import { describe, it, expect, vi } from 'vitest';
import { createApp, Step, Route, Get, Module, Transformer, needs } from '../../src/index';

const SECRET = 's3cr3t';

@Step({ provides: 'config', needs: [], export: true })
class Config { run() { return { config: { region: 'mx' } }; } }

@Step({ provides: 'auth', needs: [], export: true })
class Auth { run(ctx: any) { return { auth: { token: ctx.headers?.['x-token'] ?? 'anon' } }; } }

@Route('/remote')
class RemoteCtl { @Get('/ping', { export: true }) ping() { return { pong: true }; } }

@Module({ mountpoint: '/api', steps: [Config, Auth], controllers: [RemoteCtl] })
class TeapotModule {}

@Route('/local')
class LocalCtl {
  @Get('/who')
  who(@needs('config') config: any, @needs('auth') auth: any) { return { config, auth }; }
}
@Module({ mountpoint: '/api', controllers: [LocalCtl] })
class TeacupModule {}

// Two teapots exporting the SAME route and no scopes — a scope clash would throw first
// (setRunner enforces unique tokens), which would hide the route clash under test.
@Route('/dup')
class DupCtl {
  @Get('/ping', { export: true })
  ping() {
    return { pong: true };
  }
}
@Module({ mountpoint: '/api', controllers: [DupCtl] })
class DupTeapotModule {}

@Route('/shape')
class ParamIdCtl {
  @Get('/:id', { export: true })
  get() {
    return { from: 'id' };
  }
}
@Module({ mountpoint: '/api', controllers: [ParamIdCtl] })
class ParamIdTeapotModule {}

@Route('/shape')
class ParamNameCtl {
  @Get('/:name', { export: true })
  get() {
    return { from: 'name' };
  }
}
@Module({ mountpoint: '/api', controllers: [ParamNameCtl] })
class ParamNameTeapotModule {}

@Route('/c')
class PlainCtl {
  @Get('/ok')
  ok() {
    return { ok: true };
  }
}
@Module({ mountpoint: '/', controllers: [PlainCtl] })
class PlainTeacupModule {}

// A teacup declaring a route locally at the same path a teapot exports it.
@Route('/dup')
class ShadowCtl {
  @Get('/ping')
  ping() {
    return { from: 'local' };
  }
}
@Module({ mountpoint: '/api', controllers: [ShadowCtl] })
class ShadowTeacupModule {}

describe('mesh skeleton integration', () => {
  it('teacup resolves remote app-scope + request-scope into a local handler', async () => {
    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: SECRET } });
    const tServer = await teapot.listen(0);
    const tPort = (tServer.address() as any).port;
    const url = `ws://127.0.0.1:${tPort}/__mesh__/control`;

    const teacup = createApp({ modules: [TeacupModule], experimental: true, mesh: { teapots: [{ url, secret: SECRET }] } });
    const cServer = await teacup.listen(0);
    const cPort = (cServer.address() as any).port;

    const res = await fetch(`http://127.0.0.1:${cPort}/api/local/who`, { headers: { 'x-token': 'abc' } });
    expect(await res.json()).toEqual({ config: { region: 'mx' }, auth: { token: 'abc' } });

    tServer.close(); cServer.close();
  });

  it('authenticates per-teacup secrets through createApp and names the teacup (#101)', async () => {
    const teapot = createApp({
      modules: [TeapotModule],
      experimental: true,
      mesh: { secrets: { web: ['old', SECRET], jobs: 'jobs-secret' } },
    });
    const seen: unknown[] = [];
    teapot.bus.on('mesh:connect', (e) => seen.push(e.scope));
    const tServer = await teapot.listen(0);
    const url = `ws://127.0.0.1:${(tServer.address() as any).port}/__mesh__/control`;

    const teacup = createApp({ modules: [TeacupModule], experimental: true, mesh: { teapots: [{ url, secret: SECRET }] } });
    const cServer = await teacup.listen(0);
    const res = await fetch(`http://127.0.0.1:${(cServer.address() as any).port}/api/local/who`, { headers: { 'x-token': 'abc' } });
    expect(await res.json()).toEqual({ config: { region: 'mx' }, auth: { token: 'abc' } });
    expect(seen).toEqual(['web']);

    tServer.close(); cServer.close();
  });

  it('re-runs the RPC on every request rather than caching a boot value', async () => {
    // A dedicated single-step teapot/teacup pair, not the shared TeapotModule above: exporting
    // two scopes (config + auth) makes resolveScope re-run the whole step graph per scope RPC,
    // which would make a call counter here track that unrelated behaviour instead of the thing
    // this test guards. With one exported step, a per-request counter is unambiguous: a step
    // re-runs where a provider used to be resolved once at boot and cached for the process
    // lifetime — this is the regression guard for removing the remote app-scope splice, proving
    // it does not quietly reintroduce a cached value.
    let calls = 0;
    @Step({ provides: 'counter', needs: [], export: true })
    class Counter {
      run() {
        calls += 1;
        return { counter: calls };
      }
    }
    @Module({ mountpoint: '/api', steps: [Counter] })
    class CounterTeapotModule {}

    @Route('/local')
    class CounterLocalCtl {
      @Get('/counter')
      counter(@needs('counter') counter: number) {
        return { counter };
      }
    }
    @Module({ mountpoint: '/api', controllers: [CounterLocalCtl] })
    class CounterTeacupModule {}

    const teapot = createApp({ modules: [CounterTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const tServer = await teapot.listen(0);
    const tPort = (tServer.address() as any).port;
    const url = `ws://127.0.0.1:${tPort}/__mesh__/control`;

    const teacup = createApp({
      modules: [CounterTeacupModule],
      experimental: true,
      mesh: { teapots: [{ url, secret: SECRET }] },
    });
    const cServer = await teacup.listen(0);
    const cPort = (cServer.address() as any).port;
    const hit = () => fetch(`http://127.0.0.1:${cPort}/api/local/counter`).then((r) => r.json() as Promise<{ counter: number }>);

    expect((await hit()).counter).toBe(1);
    expect((await hit()).counter).toBe(2);

    tServer.close(); cServer.close();
  });

  it('mesh is gated behind experimental: true', () => {
    expect(() => createApp({ modules: [TeapotModule], mesh: { secret: SECRET } })).toThrow(/alpha feature/);
  });

  it('teapot still serves its own local route (regression)', async () => {
    const app = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: SECRET } });
    const s = await app.listen(0); const p = (s.address() as any).port;
    const res = await fetch(`http://127.0.0.1:${p}/api/remote/ping`);
    expect(await res.json()).toEqual({ pong: true });
    s.close();
  });

  it('refuses to boot when two teapots export the same route, naming both', async () => {
    // Two separate entries are two teapots, not a pool: picking one silently would be a wrong
    // answer callers could come to depend on. Balancing is opt-in through one entry's `urls` (#103).
    const a = createApp({ modules: [DupTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const b = createApp({ modules: [DupTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const aServer = await a.listen(0);
    const bServer = await b.listen(0);
    const url = (s: any) => `ws://127.0.0.1:${(s.address() as any).port}/__mesh__/control`;

    const teacup = createApp({
      modules: [PlainTeacupModule],
      experimental: true,
      mesh: {
        teapots: [
          { url: url(aServer), secret: SECRET },
          { url: url(bServer), secret: SECRET },
        ],
      },
    });

    await expect(teacup.fetch(new Request('http://x/c/ok'))).rejects.toThrow(/GET \/api\/dup\/ping/);
    await expect(teacup.fetch(new Request('http://x/c/ok'))).rejects.toThrow(/list their urls under one entry/);

    aServer.close();
    bServer.close();
  });

  it('refuses ambiguous remote routes that differ only by parameter name', async () => {
    const a = createApp({ modules: [ParamIdTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const b = createApp({ modules: [ParamNameTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const aServer = await a.listen(0);
    const bServer = await b.listen(0);
    const url = (s: any) => `ws://127.0.0.1:${(s.address() as any).port}/__mesh__/control`;
    const teacup = createApp({
      modules: [PlainTeacupModule],
      experimental: true,
      mesh: { teapots: [{ url: url(aServer), secret: SECRET }, { url: url(bServer), secret: SECRET }] },
    });

    try {
      await expect(teacup.ready()).rejects.toThrow(/ambiguous remote route.*GET \/api\/shape\/:name/i);
    } finally {
      await teacup.close();
      aServer.close();
      bServer.close();
    }
  });

  it('accepts the same route from a single teapot (regression: no false positive)', async () => {
    const a = createApp({ modules: [DupTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const aServer = await a.listen(0);
    const url = `ws://127.0.0.1:${(aServer.address() as any).port}/__mesh__/control`;

    const teacup = createApp({
      modules: [PlainTeacupModule],
      experimental: true,
      mesh: { teapots: [{ url, secret: SECRET }] },
    });

    const res = await teacup.fetch(new Request('http://x/api/dup/ping'));
    expect(await res.json()).toEqual({ pong: true });

    await teacup.close();
    aServer.close();
  });

  it('gives a local route precedence over a remote one, and says so', async () => {
    // Local-wins is the design: your own code beats an imported one, and it is how you
    // override a teapot. But it used to be an accident of [...local, ...remote] ordering
    // with nothing said, so a shadowed export looked like a broken teapot.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teapot = createApp({ modules: [DupTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const tServer = await teapot.listen(0);
    const url = `ws://127.0.0.1:${(tServer.address() as any).port}/__mesh__/control`;

    const teacup = createApp({
      modules: [ShadowTeacupModule],
      experimental: true,
      mesh: { teapots: [{ url, secret: SECRET }] },
    });

    try {
      const res = await teacup.fetch(new Request('http://x/api/dup/ping'));
      expect(await res.json()).toEqual({ from: 'local' }); // local wins, not the teapot's {pong:true}

      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toMatch(/GET \/api\/dup\/ping/);
      expect(warned).toMatch(/local/i);
      expect(warned).toContain(url); // which teapot got shadowed
    } finally {
      warn.mockRestore();
      await teacup.close();
      tServer.close();
    }
  });

  it('does not warn when a remote route has no local twin', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teapot = createApp({ modules: [DupTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const tServer = await teapot.listen(0);
    const url = `ws://127.0.0.1:${(tServer.address() as any).port}/__mesh__/control`;

    const teacup = createApp({
      modules: [PlainTeacupModule],
      experimental: true,
      mesh: { teapots: [{ url, secret: SECRET }] },
    });

    try {
      await teacup.fetch(new Request('http://x/c/ok'));
      const shadowWarnings = warn.mock.calls.filter((c) => String(c[0]).includes('precedence'));
      expect(shadowWarnings).toEqual([]);
    } finally {
      warn.mockRestore();
      await teacup.close();
      tServer.close();
    }
  });

  it('rejects a bad secret (teacup boot fails)', async () => {
    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: SECRET } });
    const tServer = await teapot.listen(0); const tPort = (tServer.address() as any).port;
    const teacup = createApp({ modules: [TeacupModule], experimental: true, mesh: { teapots: [{ url: `ws://127.0.0.1:${tPort}/__mesh__/control`, secret: 'WRONG' }], timeoutMs: 800 } });
    await expect(teacup.listen(0)).rejects.toThrow();
    tServer.close();
  });
});

describe('mesh: Set-Cookie arrays (CARD-14, T10)', () => {
  it('a remote route that returns two cookies reaches the teacup client as two lines', async () => {
    @Route('/jar')
    class JarCtl {
      @Get('/two', { export: true })
      @Transformer(() => ({ headers: { 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] }, body: '{}' }))
      two() {
        return null;
      }
    }
    @Module({ mountpoint: '/api', controllers: [JarCtl] })
    class JarTeapotModule {}

    const teapot = createApp({ modules: [JarTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const tServer = await teapot.listen(0);
    const url = `ws://127.0.0.1:${(tServer.address() as any).port}/__mesh__/control`;
    const teacup = createApp({ modules: [PlainTeacupModule], experimental: true, mesh: { teapots: [{ url, secret: SECRET }] } });
    const cServer = await teacup.listen(0);

    try {
      const res = await fetch(`http://127.0.0.1:${(cServer.address() as any).port}/api/jar/two`);
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    } finally {
      tServer.close();
      cServer.close();
    }
  });
});

describe('mesh: compression of remote routes (CARD-16)', () => {
  it('a remote buffered response is compressed by the teacup like a local one', async () => {
    const { gunzipSync } = await import('node:zlib');
    const http = await import('node:http');
    const payload = { rows: Array.from({ length: 200 }, (_, i) => ({ i, name: `row ${i}` })) };

    @Route('/big')
    class BigCtl {
      @Get('/json', { export: true })
      json() {
        return payload;
      }
    }
    @Module({ mountpoint: '/api', controllers: [BigCtl] })
    class BigTeapotModule {}

    const teapot = createApp({ modules: [BigTeapotModule], experimental: true, mesh: { secret: SECRET } });
    const tServer = await teapot.listen(0);
    const url = `ws://127.0.0.1:${(tServer.address() as any).port}/__mesh__/control`;
    const teacup = createApp({
      modules: [PlainTeacupModule],
      experimental: true,
      compression: true,
      mesh: { teapots: [{ url, secret: SECRET }] },
    });
    const cServer = await teacup.listen(0);

    try {
      const raw = await new Promise<{ headers: Record<string, unknown>; bytes: Buffer }>((resolve, reject) => {
        http
          .get(
            { port: (cServer.address() as any).port, path: '/api/big/json', headers: { 'accept-encoding': 'gzip' } },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () => resolve({ headers: res.headers, bytes: Buffer.concat(chunks) }));
            },
          )
          .on('error', reject);
      });
      expect(raw.headers['content-encoding']).toBe('gzip');
      expect(String(raw.headers.vary)).toMatch(/Accept-Encoding/);
      expect(JSON.parse(gunzipSync(raw.bytes).toString())).toEqual(payload);
    } finally {
      tServer.close();
      cServer.close();
    }
  });
});
