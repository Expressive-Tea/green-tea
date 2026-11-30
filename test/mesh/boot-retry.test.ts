import * as net from 'node:net';
import { describe, it, expect } from 'vitest';
import { createApp, Step, Route, Get, Module, needs } from '../../src/index';

@Step({ provides: 'auth', needs: [], export: true })
class Auth {
  run() {
    return { auth: { ok: true } };
  }
}
@Module({ mountpoint: '/api', steps: [Auth] })
class TeapotModule {}

@Route('/local')
class LocalCtl {
  @Get('/who')
  who(@needs('auth') auth: any) {
    return { auth };
  }
}
@Module({ mountpoint: '/api', controllers: [LocalCtl] })
class TeacupModule {}

@Route('/ping')
class PingCtl {
  @Get('/')
  ping() {
    return { ok: true };
  }
}
@Module({ mountpoint: '/api', controllers: [PingCtl] })
class LocalOnlyModule {}

// A step (not a route handler) needing 'auth' so the missing-dependency check that fires is
// `topoSort`'s — the one that gets the "these teapots did not connect" note — rather than the
// route-level `assertNeedsSatisfiable` check, which is untouched by this change.
@Step({ provides: 'profile', needs: ['auth'] })
class NeedsAuth {
  run() {
    return { profile: {} };
  }
}
@Module({ mountpoint: '/api', steps: [NeedsAuth] })
class NeedsAuthModule {}

/** A free port, taken by opening and immediately closing a server on port 0. */
const freePort = async (): Promise<number> =>
  new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

const collect = () => {
  const lines: string[] = [];
  return {
    lines,
    logger: { debug() {}, info() {}, warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
  };
};

describe('mesh boot retry', () => {
  it('waits for a teapot that starts late, rather than failing the deploy', async () => {
    const port = await freePort();
    const { lines, logger } = collect();

    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 'good' }],
        timeoutMs: 500,
        bootTimeoutMs: 4000,
      },
    });

    // the teapot arrives *after* the teacup has already started trying
    const pending = teacup.fetch(new Request('http://x/api/local/who'));
    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'good' } });
    await new Promise((r) => setTimeout(r, 300));
    const server = await teapot.listen(port);

    try {
      const res = await pending;
      expect(res.status).toBe(200);
      expect(lines.some((l) => l.includes('of boot budget left'))).toBe(true);
    } finally {
      await teacup.close();
      await teapot.close();
      server.close();
    }
  }, 15_000);

  it('serves a needed token degraded once the budget is spent, instead of failing the boot (#96)', async () => {
    const { lines, logger } = collect();
    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: 'ws://127.0.0.1:1/__mesh__/control', secret: 'good' }],
        timeoutMs: 200,
        bootTimeoutMs: 600,
      },
    });

    try {
      const res = await teacup.fetch(new Request('http://x/api/local/who'));
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(lines.some((l) => l.includes('starting without it'))).toBe(true);
      const warn = lines.find((l) => l.includes('serving it degraded'));
      expect(warn).toContain("'auth'");
      expect(warn).toContain('ws://127.0.0.1:1/__mesh__/control');
    } finally {
      await teacup.close();
    }
  }, 15_000);

  it('still fails the boot on an unknown token when every teapot connected — typos stay boot errors', async () => {
    @Route('/typo')
    class TypoCtl {
      @Get('/')
      who(@needs('auht') auth: any) {
        return { auth };
      }
    }
    @Module({ mountpoint: '/api', controllers: [TypoCtl] })
    class TypoModule {}

    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'good' } });
    const server = await teapot.listen(0);
    const port = (server.address() as { port: number }).port;
    const teacup = createApp({
      modules: [TypoModule],
      experimental: true,
      logger: collect().logger,
      mesh: { teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 'good' }] },
    });

    try {
      await expect(teacup.ready()).rejects.toThrow(
        /needs 'auht' but nothing \(local or mesh\) provides it — did you mean 'auth'/,
      );
    } finally {
      await teacup.close();
      await teapot.close();
      server.close();
    }
  }, 15_000);

  it('does not retry a wrong secret — the teapot refused, and it will refuse again', async () => {
    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'good' } });
    const server = await teapot.listen(0);
    const port = (server.address() as { port: number }).port;
    const { lines, logger } = collect();

    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 'WRONG' }],
        timeoutMs: 500,
        bootTimeoutMs: 30_000,
      },
    });

    try {
      const started = Date.now();
      await expect(teacup.fetch(new Request('http://x/api/local/who'))).rejects.toThrow(/mesh/);
      // with a 30s budget, retrying would have taken 30s to reach the same error
      expect(Date.now() - started).toBeLessThan(3000);
      expect(lines.some((l) => l.includes('refused this peer'))).toBe(true);
      expect(lines.filter((l) => l.includes('of boot budget left'))).toEqual([]);
    } finally {
      await teacup.close();
      await teapot.close();
      server.close();
    }
  }, 40_000);

  it('boots when a teapot is unreachable and nothing local needs it', async () => {
    const teacup = createApp({
      modules: [LocalOnlyModule], // declares no needs on a remote token
      experimental: true,
      mesh: {
        teapots: [{ url: 'ws://127.0.0.1:9/x', secret: 's' }],
        secret: 's',
        bootTimeoutMs: 300,
      },
    });

    try {
      await expect(teacup.ready()).resolves.toBeUndefined();
      const res = await teacup.fetch(new Request('http://x/api/ping'));
      expect(res.status).toBe(200);
    } finally {
      await teacup.close();
    }
  }, 15_000);

  it('names the teapot in the log a later 404 points back to', async () => {
    // A route the absent teapot would have exported 404s, because nothing was ever registered for a
    // manifest that never arrived. That is the right status — you cannot serve what was never
    // declared — but a bare 404 is indistinguishable from a typo in the path. The boot log is the
    // only place the two are told apart, so it has to name *which* teapot and say that no manifest
    // was exchanged. The unreachable error itself is a socket error and does not reliably carry
    // the url, so the url is passed in rather than scraped out of the message.
    const { lines, logger } = collect();
    const teacup = createApp({
      modules: [LocalOnlyModule],
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: 'ws://127.0.0.1:9/x', secret: 's' }],
        secret: 's',
        bootTimeoutMs: 300,
      },
    });

    try {
      await teacup.ready();
      const gaveUp = lines.find((line) => line.includes('starting without it'));

      expect(gaveUp).toBeDefined();
      expect(gaveUp).toContain('ws://127.0.0.1:9/x');
      expect(gaveUp).toMatch(/no manifest was ever exchanged/i);
      expect(gaveUp).toMatch(/404/);

      // and the retry lines on the way there name it too, so a deploy tailing logs sees which one
      expect(lines.some((line) => /retrying/.test(line) && line.includes('ws://127.0.0.1:9/x'))).toBe(true);
    } finally {
      await teacup.close();
    }
  }, 15_000);

  it('boots when a local step needs a token the absent teapot owned, and that step answers 503', async () => {
    @Route('/profile')
    class ProfileCtl {
      @Get('/')
      get(@needs('profile') profile: any) {
        return { profile };
      }
    }
    @Module({ mountpoint: '/api', steps: [NeedsAuth], controllers: [ProfileCtl] })
    class ProfileModule {}

    const teacup = createApp({
      modules: [ProfileModule], // a step with needs: ['auth'], and a route needing that step
      experimental: true,
      logger: collect().logger,
      mesh: {
        teapots: [{ url: 'ws://127.0.0.1:9/x', secret: 's' }],
        secret: 's',
        bootTimeoutMs: 300,
      },
    });

    try {
      await expect(teacup.ready()).resolves.toBeUndefined();
      expect((await teacup.fetch(new Request('http://x/api/profile'))).status).toBe(503);
    } finally {
      await teacup.close();
    }
  }, 15_000);

  it('leaves no reconnect supervisor behind when the boot never reached its teapot', async () => {
    // Every failed boot attempt used to leak one. `openSession`'s abort listener runs `onEnd` even
    // when the connect promise *rejects*, and `onEnd` schedules a retry — but a link that never
    // resolved was never handed to anyone, so it was never pushed to `meshLinks` and `close()`
    // could not reach it. Before the app was allowed to start without a teapot the process died
    // with them; now it survives, and each one holds a socket open forever.
    const port = await freePort();
    const { logger } = collect();
    const teacupConnects: string[] = [];

    const teacup = createApp({
      modules: [LocalOnlyModule], // nothing local needs the teapot, so the boot is allowed to finish
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 'good' }],
        timeoutMs: 200,
        bootTimeoutMs: 600, // several attempts, each of which used to leave a supervisor running
        reconnect: { initialDelayMs: 20, maxDelayMs: 60 }, // a leak would hammer, not trickle
      },
    });
    teacup.bus.on('mesh:connect', (event) => teacupConnects.push(event.name));

    await teacup.ready();
    await teacup.close();

    // Only now does the teapot arrive. Nothing in this process holds a link to it.
    const teapotConnects: string[] = [];
    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'good' } });
    teapot.bus.on('mesh:connect', (event) => teapotConnects.push(event.name));
    const server = await teapot.listen(port);

    try {
      await new Promise((r) => setTimeout(r, 500)); // ~8 retries at the bounds above

      expect(teacupConnects).toEqual([]);
      // the teapot side, so this fails on a socket that opened even if the teacup never adopted it
      expect(teapotConnects).toEqual([]);
    } finally {
      await teapot.close();
      server.close();
    }
  }, 15_000);

  it('bootTimeoutMs: 0 makes one attempt, as before', async () => {
    const { lines, logger } = collect();
    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: 'ws://127.0.0.1:1/__mesh__/control', secret: 'good' }],
        timeoutMs: 200,
        bootTimeoutMs: 0,
      },
    });

    try {
      expect((await teacup.fetch(new Request('http://x/api/local/who'))).status).toBe(503);
      expect(lines.filter((l) => l.includes('of boot budget left'))).toEqual([]);
    } finally {
      await teacup.close();
    }
  }, 15_000);

  it('a degraded token serves again once its teapot connects late (#96)', async () => {
    const port = await freePort();
    const { logger } = collect();
    const events: string[] = [];
    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 'good' }],
        timeoutMs: 500,
        bootTimeoutMs: 0,
        reconnect: { initialDelayMs: 20, maxDelayMs: 60 },
      },
    });
    teacup.bus.on('mesh:degraded', (e) => events.push(`degraded ${e.name}`));
    teacup.bus.on('mesh:restored', (e) => events.push(`restored ${e.name}`));

    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'good' } });
    let server: Awaited<ReturnType<typeof teapot.listen>> | undefined;

    try {
      expect((await teacup.fetch(new Request('http://x/api/local/who'))).status).toBe(503);
      server = await teapot.listen(port);
      await new Promise((r) => setTimeout(r, 400));

      const res = await teacup.fetch(new Request('http://x/api/local/who'));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { auth: unknown }).auth).toEqual({ ok: true });
      expect(events).toEqual(['degraded auth', 'restored auth']);
    } finally {
      await teacup.close();
      await teapot.close();
      server?.close();
    }
  }, 15_000);

  it('says once, as an error, when every late teapot connected and none exports a degraded token', async () => {
    const port = await freePort();
    const { lines, logger } = collect();
    @Route('/typo')
    class TypoCtl {
      @Get('/')
      who(@needs('auht') auth: any) {
        return { auth };
      }
    }
    @Module({ mountpoint: '/api', controllers: [TypoCtl] })
    class TypoModule {}

    const teacup = createApp({
      modules: [TypoModule],
      experimental: true,
      logger,
      mesh: {
        teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 'good' }],
        timeoutMs: 500,
        bootTimeoutMs: 0,
        reconnect: { initialDelayMs: 20, maxDelayMs: 60 },
      },
    });

    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'good' } });
    let server: Awaited<ReturnType<typeof teapot.listen>> | undefined;

    try {
      await teacup.ready();
      server = await teapot.listen(port);
      await new Promise((r) => setTimeout(r, 400));

      expect((await teacup.fetch(new Request('http://x/api/typo'))).status).toBe(503);
      expect(lines.filter((l) => l.includes("none exports 'auht'"))).toHaveLength(1);
    } finally {
      await teacup.close();
      await teapot.close();
      server?.close();
    }
  }, 15_000);

  it('sends no retry-after for a degraded token when nothing will ever retry (reconnect: false)', async () => {
    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger: collect().logger,
      mesh: {
        teapots: [{ url: 'ws://127.0.0.1:1/__mesh__/control', secret: 'good' }],
        bootTimeoutMs: 0,
        reconnect: false,
      },
    });

    try {
      const res = await teacup.fetch(new Request('http://x/api/local/who'));
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBeNull();
    } finally {
      await teacup.close();
    }
  }, 15_000);

  it('connects absent teapots in parallel, so three of them cost one boot budget (#95)', async () => {
    // Sequential connects spent bootTimeoutMs per absent teapot: 3 × 600ms here, ~1.8s.
    const teacup = createApp({
      modules: [LocalOnlyModule],
      experimental: true,
      logger: collect().logger,
      mesh: {
        teapots: [9, 10, 11].map((port) => ({ url: `ws://127.0.0.1:${port}/x`, secret: 's' })),
        secret: 's',
        bootTimeoutMs: 600,
      },
    });

    try {
      const started = Date.now();
      await teacup.ready();
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      await teacup.close();
    }
  }, 15_000);

  it('still fails fast on a refusal while another teapot is absent', async () => {
    // In parallel the refusal no longer waits for the absent teapot's budget to run out first.
    const teapot = createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'good' } });
    const server = await teapot.listen(0);
    const port = (server.address() as { port: number }).port;

    const teacup = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger: collect().logger,
      mesh: {
        teapots: [
          { url: 'ws://127.0.0.1:9/x', secret: 's' },
          { url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 'WRONG' },
        ],
        timeoutMs: 500,
        bootTimeoutMs: 30_000,
      },
    });

    try {
      const started = Date.now();
      await expect(teacup.ready()).rejects.toThrow(/mesh/);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await teacup.close();
      await teapot.close();
      server.close();
    }
  }, 40_000);
});
