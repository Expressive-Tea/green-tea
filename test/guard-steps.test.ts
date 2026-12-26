import { describe, it, expect, afterEach } from 'vitest';
import net from 'net';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { createApp, Module, Route, Get, Ws, Step, needs, HttpError } from '../src';
import { decode } from '../src/mesh/protocol';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});
const quiet = { debug() {}, info() {}, warn() {}, error() {} } as any;
const apps: any[] = [];
afterEach(async () => { while (apps.length) await apps.pop().close(); });

type Spec = { needs?: string[]; guard?: boolean; export?: boolean; run?: (ctx: any) => any };

/** Step classes from a table, in table order. Each logs `+name` when it starts and `-name` when it ends. */
function stepsOf(specs: Record<string, Spec>, log: string[]) {
  return Object.entries(specs).map(([name, { run, ...opts }]) => {
    @Step({ provides: name, ...opts }) class S {
      run(ctx: any) {
        log.push('+' + name);
        const out = run?.(ctx);
        if (typeof out?.then !== 'function') { log.push('-' + name); return { [name]: 1, ...out }; }
        return out.then((o: any) => { log.push('-' + name); return { [name]: 1, ...o }; });
      }
    }
    return S;
  });
}

function build(specs: Record<string, Spec>, wants: string[], opts: Record<string, unknown> = {}) {
  const log: string[] = [];
  const steps = stepsOf(specs, log);
  @Step({ provides: 'all', needs: wants }) class All { run(ctx: any) { return { all: { ...ctx } }; } }
  @Route('/') class R {
    @Get('/') get(@needs('all') all: any) { return Object.fromEntries(wants.map((w) => [w, all[w]])); }
    @Ws('/ws') async *ws(@needs('all') _all: any) { yield { ok: true }; }
  }
  @Module({ mountpoint: '/', steps: [...steps, All], controllers: [R] }) class M {}
  const app: any = createApp({ modules: [M], logger: quiet, ...opts });
  apps.push(app);
  return { app, log, get: () => app.fetch(new Request('http://x/')) };
}

const no = (status: number, ms?: number) => ms === undefined
  ? () => { throw new HttpError(status, 'no'); }
  : async () => { await wait(ms); throw new HttpError(status, 'no'); };
const slow = (ms: number) => async () => { await wait(ms); return {}; };

describe('steps run as a tree', () => {
  it('steps that do not need each other overlap, and one starts as soon as its own needs are done', async () => {
    const { get, log } = build({ a: { run: slow(5) }, slow: { run: slow(40) }, b: { needs: ['a'], run: slow(5) } }, ['b', 'slow']);
    expect((await get()).status).toBe(200);
    // `b` waits for `a` only, not for the slow step at the same depth as `a`.
    expect(log).toEqual(['+a', '+slow', '-a', '+b', '-b', '-slow']);
  });

  it('a step two others need runs once', async () => {
    const { get, log } = build({ root: { run: slow(5) }, l: { needs: ['root'], run: slow(5) }, r: { needs: ['root'], run: slow(1) } }, ['l', 'r']);
    expect(await (await get()).json()).toEqual({ l: 1, r: 1 });
    expect(log.filter((e) => e === '+root')).toHaveLength(1);
  });

  it('a chain is not overlapped, and mixes with synchronous steps', async () => {
    const { get, log } = build({ a: { run: slow(3) }, b: { needs: ['a'] }, c: { needs: ['b'], run: slow(1) }, d: {} }, ['c', 'd']);
    expect((await get()).status).toBe(200);
    expect(log).toEqual(['+a', '+d', '-d', '-a', '+b', '-b', '+c', '-c']);
  });

  it('the first failure answers, starts nothing more, and a later one is not an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const seen = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', seen);
    const { get, log, app } = build({ late: { run: no(500, 20) }, first: { run: no(401, 5) }, next: { needs: ['late'] }, sync: { run: slow(10) }, after: { needs: ['sync'] } }, ['next', 'first', 'after']);
    const events: string[] = [];
    app.bus.on('request:step:error', (p: any) => events.push(p.name));
    app.bus.on('request:failed', (p: any) => events.push(`failed ${p.status}`));
    expect((await get()).status).toBe(401);
    await wait(40);
    process.off('unhandledRejection', seen);
    expect(unhandled).toEqual([]);
    expect(log).not.toContain('+next');
    expect(log).not.toContain('+after');
    expect(events).toEqual(['first', 'failed 401', 'late']); // the late span still closes
  });

  it('a synchronous throw while another step is pending answers, and later steps do not start', async () => {
    const { get, log } = build({ a: { run: slow(10) }, b: { run: no(403) }, c: {} }, ['a', 'b', 'c']);
    expect((await get()).status).toBe(403);
    expect(log).toEqual(['+a', '+b']);
  });

  it('a step that can overlap merges only what it provides, whichever finishes first', async () => {
    const extra = (from: string, ms?: number) => ms === undefined ? () => ({ x: from }) : async () => { await wait(ms); return { x: from, b: from }; };
    const seen = async (specs: Record<string, Spec>, wants: string[]) => {
      let ctx: any;
      const { get } = build({ ...specs, end: { needs: wants, run: (c) => { ctx = { ...c }; } } }, ['end']);
      expect((await get()).status).toBe(200);
      return ctx;
    };
    for (const [a, b] of [[1, 15], [15, 1], [undefined, 1], [undefined, undefined]] as const) {
      const ctx = await seen({ a: { run: extra('a', a) }, b: { run: extra('b', b) } }, ['a', 'b']);
      expect(ctx).toMatchObject({ a: 1, b: b === undefined ? 1 : 'b' });
      expect(ctx).not.toHaveProperty('x');
    }
    // Nothing can run at the same time as a step in a chain, so it still merges everything.
    expect(await seen({ a: { run: extra('a', 1) }, c: { needs: ['a'] } }, ['c'])).toHaveProperty('x', 'a');
  });

  it('an override that returns nothing, or sets the context itself, still works on steps that overlap', async () => {
    for (const [override, a] of [[() => undefined, undefined], [(ctx: any) => { ctx.a = 1; }, 1], [(ctx: any) => { ctx.a = 1; return {}; }, 1]] as const) {
      const t = build({ a: {}, b: {} }, ['a', 'b'], { overrides: { a: override } });
      const res = await t.get();
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).a ?? undefined).toBe(a);
    }
  });

  it('each step reports its own duration', async () => {
    const { get, app } = build({ a: { run: slow(40) }, b: { run: slow(5) } }, ['a', 'b']);
    const ms: Record<string, number> = {};
    app.bus.on('request:step:leave', (p: any) => { ms[p.name] = p.durationMs; });
    await get();
    expect(ms.a).toBeGreaterThan(30);
    expect(ms.b).toBeLessThan(25);
  });
});

describe('guard: true', () => {
  it('a guard that rejects keeps every other step from starting, wherever it is listed', async () => {
    const guard: Spec = { guard: true, run: no(401, 5) };
    for (const specs of [{ auth: guard, charge: {} }, { charge: {}, auth: guard }] as Record<string, Spec>[]) {
      const { get, log } = build(specs, ['charge', 'auth']);
      expect((await get()).status).toBe(401);
      expect(log).toEqual(['+auth']);
    }
  });

  it('guards run one at a time, in list order, before the steps that overlap', async () => {
    const { get, log } = build({ x: { run: slow(5) }, limit: { guard: true, run: slow(5) }, y: { run: slow(5) }, auth: { guard: true, run: slow(1) } }, ['x', 'y', 'auth', 'limit']);
    expect((await get()).status).toBe(200);
    expect(log.slice(0, 4)).toEqual(['+limit', '-limit', '+auth', '-auth']);
    expect(log.slice(4, 6)).toEqual(['+x', '+y']);
  });

  it('needs wins: a guard runs after what it needs, and a guard that rejects first saves the next one\'s needs', async () => {
    const specs = (ip: () => any): Record<string, Spec> => ({ charge: {}, session: { run: slow(2) }, ip: { guard: true, run: ip }, auth: { guard: true, needs: ['session'], run: slow(1) } });
    const ok = build(specs(slow(1)), ['charge', 'ip', 'auth']);
    expect((await ok.get()).status).toBe(200);
    expect(ok.log).toEqual(['+ip', '-ip', '+session', '-session', '+auth', '-auth', '+charge', '-charge']);
    const blocked = build(specs(no(403, 1)), ['charge', 'ip', 'auth']);
    expect((await blocked.get()).status).toBe(403);
    expect(blocked.log).toEqual(['+ip']);
  });

  it('explain() keeps the graph as declared', () => {
    const { app } = build({ charge: {}, auth: { guard: true } }, ['charge', 'auth']);
    expect(app.explain('/').chain.map((n: any) => n.name).slice(-4, -1)).toEqual(['charge', 'auth', 'all']);
  });

  it('a plugin guard with no output runs before the module\'s steps', async () => {
    const gate = { name: 'gate', mount: (api: any) => api.scope.add({ kind: 'step', name: 'gate', needs: ['req'], provides: [], guard: true, run: no(401) }) };
    const { get, log } = build({ charge: {} }, ['charge'], { plugins: [gate] });
    expect((await get()).status).toBe(401);
    expect(log).toEqual([]);
  });

  it('a plugin provider cannot be a guard', () => {
    const bad = { name: 'bad', mount: (api: any) => api.scope.add({ kind: 'provider', name: 'p', needs: [], provides: ['p'], guard: true, run: () => ({ p: 1 }) }) };
    expect(() => createApp({ modules: [], plugins: [bad], logger: quiet })).toThrow(/cannot be a guard/);
  });

  it('holds on a WebSocket route', async () => {
    const { app, log } = build({ charge: {}, auth: { guard: true, run: no(401, 2) } }, ['charge', 'auth']);
    const port = await freePort();
    await app.listen(port);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    expect(await new Promise((r) => ws.on('close', r))).toBe(4401);
    expect(log).toEqual(['+auth']);
  });
});

describe('guard: true over the mesh', () => {
  it('a remote guard guards the teacup\'s steps, and runs first on the teapot too', async () => {
    const port = await freePort();
    const remote: string[] = [];
    // `quota` needs both: on the teapot its own guard has to come before the other step.
    const steps = stepsOf({ audit: {}, auth: { guard: true, export: true, run: no(401, 2) }, quota: { needs: ['audit', 'auth'], export: true } }, remote);
    @Module({ mountpoint: '/', steps }) class Pot {}
    const teapot: any = createApp({ modules: [Pot], experimental: true, mesh: { secret: 's' }, logger: quiet });
    apps.push(teapot);
    await teapot.listen(port);

    const mesh = { teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 's' }] };
    const cup = build({ charge: {} }, ['charge', 'auth'], { experimental: true, mesh });
    await cup.app.ready();
    expect((await cup.get()).status).toBe(401);
    expect(cup.log).toEqual([]);

    remote.length = 0;
    const other = build({}, ['quota'], { experimental: true, mesh });
    await other.app.ready();
    expect((await other.get()).status).toBe(401);
    expect(remote).toEqual(['+auth']);
  });

  it.each(['refuse', 'reconcile'] as const)('a step that becomes a guard on a redeploy guards the teacup too (%s)', async (onManifestChange) => {
    const port = await freePort();
    const serve = async (spec: any) => {
      @Module({ mountpoint: '/', steps: stepsOf({ auth: { export: true, ...spec } }, []) }) class Pot {}
      const app: any = createApp({ modules: [Pot], experimental: true, mesh: { secret: 's' }, logger: quiet });
      apps.push(app);
      await app.listen(port);
      return app;
    };
    const before = await serve({});

    const mesh = {
      teapots: [{ url: `ws://127.0.0.1:${port}/__mesh__/control`, secret: 's' }],
      reconnect: { initialDelayMs: 20, maxDelayMs: 20 },
      onManifestChange,
    };
    const cup = build({ charge: {} }, ['charge', 'auth'], { experimental: true, mesh });
    await cup.app.ready();
    expect((await cup.get()).status).toBe(200);
    cup.log.length = 0;

    const back = new Promise<void>((resolve) => cup.app.bus.on('mesh:connect', () => resolve()));
    await before.close();
    await serve({ guard: true, run: no(401, 2) });
    await back;
    expect((await cup.get()).status).toBe(401);
    expect(cup.log).toEqual([]);
  });

  it('a manifest with malformed guards is refused', () => {
    expect(() => decode(JSON.stringify({ type: 'manifest', v: 1, steps: [], routes: [], guards: [1] }))).toThrow(/guards/);
  });
});
