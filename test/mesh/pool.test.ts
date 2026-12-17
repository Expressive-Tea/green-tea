/**
 * #103 / #104 / #105: one logical teapot served by several members. Calls go round robin over the
 * members that are up, a member that is down is skipped, a late member joins, and members that
 * export different things fail the boot.
 */
import 'reflect-metadata';
import net from 'net';
import type { AddressInfo } from 'net';
import { describe, it, expect, afterEach } from 'vitest';
import { createApp, Route, Get, Module } from '../../src/index';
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
  while (open.length) await open.pop()!.close();
});

async function teapotOn(port: number, module: new () => unknown): Promise<App> {
  const teapot = createApp({ modules: [module], experimental: true, mesh: { secret: SECRET } });
  await teapot.listen(port);
  open.push(teapot);
  return teapot;
}

function teacup(teapots: MeshConfig['teapots'], warnings: string[] = []): App {
  const app = createApp({
    modules: [TeacupModule],
    experimental: true,
    logger: { debug() {}, info() {}, warn: (m: string) => warnings.push(m), error: (m: string) => warnings.push(m) },
    mesh: { teapots, bootTimeoutMs: 100, timeoutMs: 1000, heartbeatMs: 1000, reconnect: FAST },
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

    expect(make([{ url, urls: [url], secret: SECRET }])).toThrow(/exactly one of url or urls/);
    expect(make([{ secret: SECRET }])).toThrow(/exactly one of url or urls/);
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
