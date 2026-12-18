/**
 * #103 / #104 / #105: one logical teapot served by several members. Calls go round robin over the
 * members that are up, a member that is down is skipped, a late member joins, and members that
 * export different things fail the boot.
 */
import 'reflect-metadata';
import net from 'net';
import type { AddressInfo } from 'net';
import dns from 'dns';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createApp, Route, Get, Post, Module, Step, needs } from '../../src/index';
import type { App, MeshConfig } from '../../src/app/types';

const SECRET = 'pool-secret';
const FAST = { initialDelayMs: 20, maxDelayMs: 60 };
const controlUrl = (port: number) => `ws://127.0.0.1:${port}/__mesh__/control`;

/** A teapot module whose exported route answers with `id`, so a test can see which member served. */
function member(id: string, extra = false) {
  @Route('/who')
  class WhoCtl {
    @Get('/', { export: true }) who() {
      return { id };
    }
  }
  @Route('/more')
  class MoreCtl {
    @Get('/', { export: true }) more() {
      return { more: true };
    }
  }
  @Module({ mountpoint: '/api', controllers: extra ? [WhoCtl, MoreCtl] : [WhoCtl] })
  class Teapot {}
  return Teapot;
}

@Module({ mountpoint: '/api', controllers: [] })
class TeacupModule {}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const open: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (open.length) await open.pop()!.close();
});

async function teapotOn(port: number, module: new () => unknown): Promise<App> {
  const teapot = createApp({ modules: [module], experimental: true, mesh: { secret: SECRET } });
  await teapot.listen(port);
  open.push(teapot);
  return teapot;
}

function teacup(teapots: MeshConfig['teapots'], warnings: string[] = [], extra: Partial<MeshConfig> = {}): App {
  const app = createApp({
    modules: [TeacupModule],
    experimental: true,
    logger: { debug() {}, info() {}, warn: (m: string) => warnings.push(m), error: (m: string) => warnings.push(m) },
    mesh: { teapots, bootTimeoutMs: 100, timeoutMs: 1000, heartbeatMs: 1000, reconnect: FAST, ...extra },
  });
  open.unshift(app); // closed before the teapots
  return app;
}

const who = async (app: App): Promise<string> => {
  const res = await app.fetch(new Request('http://mesh.test/api/who'));
  return res.status === 200 ? ((await res.json()) as { id: string }).id : String(res.status);
};

async function until(check: () => Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('mesh pools', () => {
  it('sends calls round robin over the members, in config order', async () => {
    const [a, b] = [await freePort(), await freePort()];
    await teapotOn(a, member('a'));
    await teapotOn(b, member('b'));
    const app = teacup([{ urls: [controlUrl(a), controlUrl(b)], secret: SECRET }]);
    await app.ready();

    const seen = [];
    for (let i = 0; i < 4; i++) seen.push(await who(app));
    expect(seen).toEqual(['a', 'b', 'a', 'b']);
  });

  it('skips a member that is down, and takes it back when it returns', async () => {
    const [a, b] = [await freePort(), await freePort()];
    await teapotOn(a, member('a'));
    const down = await teapotOn(b, member('b'));
    const app = teacup([{ urls: [controlUrl(a), controlUrl(b)], secret: SECRET }]);
    await app.ready();

    await down.close();
    open.splice(open.indexOf(down), 1);
    await until(async () => (await who(app)) === 'a' && (await who(app)) === 'a');
    for (let i = 0; i < 4; i++) expect(await who(app)).toBe('a');

    await teapotOn(b, member('b'));
    await until(async () => [await who(app), await who(app)].includes('b'));
  });

  it('a member absent at boot joins the pool when it comes up', async () => {
    const [a, b] = [await freePort(), await freePort()];
    await teapotOn(a, member('a'));
    const warnings: string[] = [];
    const app = teacup([{ urls: [controlUrl(a), controlUrl(b)], secret: SECRET }], warnings);
    await app.ready();
    expect(await who(app)).toBe('a');
    expect(await who(app)).toBe('a');

    await teapotOn(b, member('b'));
    await until(async () => [await who(app), await who(app)].includes('b'));
  });

  it('a pool none of whose members connected starts absent, then serves once one does', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const app = teacup([{ name: 'whos', urls: [controlUrl(a), controlUrl(b)], secret: SECRET }]);
    await app.ready();
    expect(await who(app)).toBe('404');

    await teapotOn(b, member('b'));
    await until(async () => (await who(app)) === 'b');
  });

  it('fails the boot when the members export different things', async () => {
    const [a, b] = [await freePort(), await freePort()];
    await teapotOn(a, member('a'));
    await teapotOn(b, member('b', true));
    const app = teacup([{ name: 'whos', urls: [controlUrl(a), controlUrl(b)], secret: SECRET }]);
    await expect(app.ready()).rejects.toThrow(/members of teapot whos export different steps or routes/);
  });

  it('refuses an entry with both url and urls, an empty list, or a name used twice', () => {
    const make = (teapots: MeshConfig['teapots']) => () =>
      createApp({ modules: [TeacupModule], experimental: true, mesh: { teapots } });
    const url = controlUrl(1);

    expect(make([{ url, urls: [url], secret: SECRET }])).toThrow(/exactly one of url, urls or discover/);
    expect(make([{ secret: SECRET }])).toThrow(/exactly one of url, urls or discover/);
    expect(make([{ urls: [], secret: SECRET }])).toThrow(/empty urls list/);
    expect(make([{ urls: [url, url], secret: SECRET }])).toThrow(/same url twice/);
    expect(
      make([
        { url, secret: SECRET },
        { name: url, url: controlUrl(2), secret: SECRET },
      ]),
    ).toThrow(/two teapot entries are named/);
  });
});

/** A member whose `/slow` routes wait until `release()`, and that says which member answered. */
function slowMember(id: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const reached = new Promise<void>((resolve) => (entered = resolve));

  @Route('/who')
  class WhoCtl {
    @Get('/', { export: true }) who() {
      return { id };
    }
    @Get('/slow', { export: true }) async slow() {
      entered();
      await gate;
      return { id };
    }
    @Post('/slow', { export: true }) async write() {
      entered();
      await gate;
      return { id };
    }
  }
  @Module({ mountpoint: '/api', controllers: [WhoCtl] })
  class Teapot {}
  return { Teapot, release, reached };
}

describe('mesh pools: balancing and retry', () => {
  it("'least-inflight' sends new calls away from a member that is still busy", async () => {
    const [pa, pb] = [await freePort(), await freePort()];
    const a = slowMember('a');
    const b = slowMember('b');
    await teapotOn(pa, a.Teapot);
    await teapotOn(pb, b.Teapot);
    const app = teacup([{ urls: [controlUrl(pa), controlUrl(pb)], secret: SECRET, balance: 'least-inflight' }]);
    await app.ready();

    const busy = app.fetch(new Request('http://mesh.test/api/who/slow')); // a: one call waiting
    await a.reached;
    expect([await who(app), await who(app), await who(app)]).toEqual(['b', 'b', 'b']);
    a.release();
    expect(((await (await busy).json()) as { id: string }).id).toBe('a');
  });

  it('retries a GET cut off by its member dropping on another member, and never a POST', async () => {
    const [pa, pb] = [await freePort(), await freePort()];
    const a = slowMember('a');
    const b = slowMember('b');
    const dropping = await teapotOn(pa, a.Teapot);
    await teapotOn(pb, b.Teapot);
    b.release();
    const app = teacup([{ urls: [controlUrl(pa), controlUrl(pb)], secret: SECRET }]);
    await app.ready();

    const get = app.fetch(new Request('http://mesh.test/api/who/slow')); // round robin: a
    const post = app.fetch(new Request('http://mesh.test/api/who/slow', { method: 'POST' })); // b
    await a.reached;
    const write = await post;
    expect(((await write.json()) as { id: string }).id).toBe('b');

    const write2 = app.fetch(new Request('http://mesh.test/api/who/slow', { method: 'POST' })); // a again
    await new Promise((resolve) => setTimeout(resolve, 50));
    await dropping.close({ timeoutMs: 50 });
    open.splice(open.indexOf(dropping), 1);

    const read = await get;
    expect(read.status).toBe(200);
    expect(((await read.json()) as { id: string }).id).toBe('b');
    expect((await write2).status).toBe(503);
  });
});

describe('mesh pools: DNS discovery', () => {
  type Found = { address: string; family: number }[];

  function stubLookup(answer: () => Found | Error) {
    return vi.spyOn(dns.promises, 'lookup').mockImplementation((async () => {
      const found = answer();
      if (found instanceof Error) throw found;
      return found;
    }) as never);
  }

  function discoveringTeacup(port: number, warnings: string[] = []) {
    const app = createApp({
      modules: [TeacupModule],
      experimental: true,
      logger: { debug() {}, info() {}, warn: (m: string) => warnings.push(m), error: (m: string) => warnings.push(m) },
      mesh: {
        teapots: [{ discover: `ws://teapots.test:${port}/__mesh__/control`, secret: SECRET }],
        discoveryIntervalMs: 30,
        allowInsecure: true, // teapots.test is not loopback by name; the stub points it there
        bootTimeoutMs: 100,
        timeoutMs: 1000,
        heartbeatMs: 1000,
        reconnect: FAST,
      },
    });
    open.unshift(app);
    return app;
  }

  it('connects one member per address, follows the record as it changes, and keeps members on a failed lookup', async () => {
    const port = await freePort();
    await teapotOn(port, member('a'));
    let answer: Found | Error = [{ address: '127.0.0.1', family: 4 }];
    const lookup = stubLookup(() => answer);
    const connected: string[] = [];
    const app = discoveringTeacup(port);
    app.bus.on('mesh:connect', (e) => connected.push(String(e.url)));
    await app.ready();

    expect(lookup).toHaveBeenCalledWith('teapots.test', { all: true });
    expect(await who(app)).toBe('a');

    answer = new Error('ENOTFOUND teapots.test');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await who(app)).toBe('a');

    answer = [];
    await until(async () => (await who(app)) === '404');

    answer = [{ address: '127.0.0.1', family: 4 }];
    await until(async () => (await who(app)) === 'a');
    expect(connected.filter((url) => url === `ws://127.0.0.1:${port}/__mesh__/control`).length).toBe(2);
  });

  it('starts absent when the name does not resolve at boot, and serves once it does', async () => {
    const port = await freePort();
    await teapotOn(port, member('a'));
    let answer: Found | Error = new Error('ENOTFOUND teapots.test');
    stubLookup(() => answer);
    const warnings: string[] = [];
    const app = discoveringTeacup(port, warnings);
    await app.ready();
    expect(await who(app)).toBe('404');
    expect(warnings.some((w) => w.includes('could not resolve ws://teapots.test'))).toBe(true);

    answer = [{ address: '127.0.0.1', family: 4 }];
    await until(async () => (await who(app)) === 'a');
  });
});

/** A member exporting step 'origin' (unless `withStep` is false) and route /api/who; the teacup's /api/local/origin needs the step. */
function stepMember(id: string, withStep = true) {
  @Step({ provides: 'origin', needs: [], export: true })
  class Origin {
    run() {
      return { origin: id };
    }
  }
  @Route('/who')
  class WhoCtl {
    @Get('/', { export: true }) who() {
      return { id };
    }
  }
  @Module({ mountpoint: '/api', controllers: [WhoCtl], steps: withStep ? [Origin] : [] })
  class Teapot {}
  return Teapot;
}

@Route('/local')
class OriginCtl {
  @Get('/origin') origin(@needs('origin') origin: string) {
    return { origin };
  }
}
@Module({ mountpoint: '/api', controllers: [OriginCtl] })
class OriginTeacup {}

describe("mesh pools: onManifestChange 'reconcile' (#106)", () => {
  const more = async (app: App) => (await app.fetch(new Request('http://mesh.test/api/more'))).status;

  it('sends a route only to the members that export it, under either policy', async () => {
    const [a, b] = [await freePort(), await freePort()];
    await teapotOn(a, member('a'));
    const app = teacup([{ urls: [controlUrl(a), controlUrl(b)], secret: SECRET }]);
    await app.ready();
    expect(await more(app)).toBe(404);

    await teapotOn(b, member('b', true)); // b also exports /api/more
    await until(async () => (await more(app)) === 200);
    for (let i = 0; i < 4; i++) expect(await more(app)).toBe(200); // never sent to a, which would 404
    await until(async () => [await who(app), await who(app)].includes('b'));
  });

  it('boots with members that export different things, and serves the union', async () => {
    const [a, b] = [await freePort(), await freePort()];
    await teapotOn(a, member('a'));
    await teapotOn(b, member('b', true));
    const app = teacup([{ urls: [controlUrl(a), controlUrl(b)], secret: SECRET }], [], {
      onManifestChange: 'reconcile',
    });
    await app.ready();

    for (let i = 0; i < 4; i++) expect(await more(app)).toBe(200);
    expect([await who(app), await who(app)].sort()).toEqual(['a', 'b']);
  });

  it('takes back a member that returns without a step, sends the step elsewhere, and 503s once nobody has it', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const first = await teapotOn(a, stepMember('a'));
    const keeper = await teapotOn(b, stepMember('b'));
    const app = createApp({
      modules: [OriginTeacup],
      experimental: true,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      mesh: {
        teapots: [{ urls: [controlUrl(a), controlUrl(b)], secret: SECRET }],
        onManifestChange: 'reconcile',
        bootTimeoutMs: 100,
        timeoutMs: 1000,
        heartbeatMs: 1000,
        reconnect: FAST,
      },
    });
    open.unshift(app);
    await app.ready();
    const origin = async () => {
      const res = await app.fetch(new Request('http://mesh.test/api/local/origin'));
      return res.status === 200 ? ((await res.json()) as { origin: string }).origin : String(res.status);
    };
    expect([await origin(), await origin()].sort()).toEqual(['a', 'b']);

    await first.close();
    open.splice(open.indexOf(first), 1);
    await teapotOn(a, stepMember('a2', false)); // back on the same address, without the step
    await until(async () => (await who(app)) === 'a2' || (await who(app)) === 'a2'); // a is serving again
    for (let i = 0; i < 4; i++) expect(await origin()).toBe('b');

    await keeper.close();
    open.splice(open.indexOf(keeper), 1);
    await until(async () => (await origin()) === '503');
  });
});
