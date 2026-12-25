// The mesh failure-semantics matrix (#108): one row per failure, with the status, retry-after, event
// and log a caller and an operator see. The same rows run on Node, Deno and Bun, and the docs mesh
// guide prints this table, so a runtime that answers differently fails here rather than in prod.
//
// The teacup is always driven through app.fetch, so its link uses the runtime's own WebSocket client;
// the teapot is served by the runtime's server through `serve`.
import { createApp, Step, Route, Get, Module, needs, HttpError, type App } from '../../src/index';

export type Serve = (app: App) => Promise<{ port: number; stop(): Promise<void> }>;

export interface Observed {
  status: number | 'boot error';
  retryAfter: boolean;
  events: string[];
  log: string;
}

export interface FailureRow {
  failure: string;
  expect: { status: number | 'boot error'; retryAfter: boolean; event?: string; log?: RegExp };
  run(serve: Serve): Promise<Observed>;
}

const SECRET = 'matrix';
const EVENTS = [
  'mesh:connect',
  'mesh:disconnect',
  'mesh:rpc:error',
  'mesh:boot:retry',
  'mesh:routes',
  'mesh:degraded',
] as const;

@Step({ provides: 'auth', needs: [], export: true })
class Auth {
  run() {
    return { auth: { ok: true } };
  }
}
@Step({ provides: 'slow', needs: [], export: true })
class Slow {
  async run() {
    await new Promise((r) => setTimeout(r, 300));
    return { slow: true };
  }
}
@Route('/svc')
class SvcCtl {
  @Get('/ping', { export: true })
  ping() {
    return { pong: true };
  }
  @Get('/conflict', { export: true })
  conflict(): never {
    throw new HttpError(409, 'taken');
  }
}
@Module({ mountpoint: '/api', steps: [Auth, Slow], controllers: [SvcCtl] })
class TeapotModule {}

@Route('/local')
class LocalCtl {
  @Get('/who')
  who(@needs('auth') auth: unknown) {
    return { auth };
  }
  @Get('/slow')
  slow(@needs('slow') slow: unknown) {
    return { slow };
  }
}
@Module({ mountpoint: '/api', controllers: [LocalCtl] })
class TeacupModule {}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
const control = (port: number) => `ws://127.0.0.1:${port}/__mesh__/control`;

function teapot(mesh: Record<string, unknown> = {}) {
  return createApp({ modules: [TeapotModule], experimental: true, logger: quiet, mesh: { secret: SECRET, ...mesh } });
}

/** A port nothing listens on: one the runtime's own server held a moment ago. */
async function deadPort(serve: Serve): Promise<number> {
  const t = await serve(teapot());
  await t.stop();
  return t.port;
}

/** A teacup on `ports` that records the mesh events and the warn/error lines it emits. */
function teacup(ports: number[], mesh: Record<string, unknown> = {}, secret = SECRET) {
  const seen = { events: [] as string[], log: [] as string[] };
  const record = (m: string) => void seen.log.push(m);
  const app = createApp({
    modules: [TeacupModule],
    experimental: true,
    logger: { debug() {}, info() {}, warn: record, error: record },
    mesh: {
      teapots: [ports.length === 1 ? { url: control(ports[0]!), secret } : { urls: ports.map(control), secret }],
      reconnect: { initialDelayMs: 1000, maxDelayMs: 1000 },
      heartbeatMs: 50,
      bootTimeoutMs: 100,
      ...mesh,
    },
  });
  for (const kind of EVENTS) app.bus.on(kind, () => void seen.events.push(kind));
  return { app, seen };
}

async function get(app: App, path: string) {
  const res = await app.fetch(new Request(`http://matrix.test/api${path}`));
  await res.body?.cancel();
  return res;
}

/** GET `path` until it answers `status` (or 2 s pass), and report the last answer. */
async function until(app: App, path: string, status: number) {
  const deadline = Date.now() + 2000;
  let res = await get(app, path);
  while (res.status !== status && Date.now() < deadline) {
    await settle(25);
    res = await get(app, path);
  }
  return res;
}

function observed(res: Response, seen: { events: string[]; log: string[] }): Observed {
  return {
    status: res.status,
    retryAfter: res.headers.has('retry-after'),
    events: seen.events,
    log: seen.log.join('\n'),
  };
}

export const FAILURE_ROWS: FailureRow[] = [
  {
    failure: 'Teapot absent at boot: a route it would export',
    expect: { status: 404, retryAfter: false, event: 'mesh:boot:retry', log: /unreachable after \d+ attempt/ },
    async run(serve) {
      const t = teacup([await deadPort(serve)]);
      try {
        return observed(await get(t.app, '/svc/ping'), t.seen);
      } finally {
        await t.app.close();
      }
    },
  },
  {
    failure: 'Teapot absent at boot: a token a local node needs',
    expect: { status: 503, retryAfter: true, event: 'mesh:degraded', log: /auth/ },
    async run(serve) {
      const t = teacup([await deadPort(serve)]);
      try {
        return observed(await get(t.app, '/local/who'), t.seen);
      } finally {
        await t.app.close();
      }
    },
  },
  {
    failure: 'Teapot refuses the teacup (wrong secret)',
    expect: { status: 'boot error', retryAfter: false, log: /refused/ },
    async run(serve) {
      const p = await serve(teapot());
      const t = teacup([p.port], {}, 'wrong');
      try {
        await t.app.ready();
        return observed(await get(t.app, '/local/who'), t.seen);
      } catch (error) {
        return {
          status: 'boot error',
          retryAfter: false,
          events: t.seen.events,
          log: [...t.seen.log, String(error)].join('\n'),
        };
      } finally {
        await t.app.close();
        await p.stop();
      }
    },
  },
  {
    failure: 'Link drops, reconnecting',
    expect: { status: 503, retryAfter: true, event: 'mesh:disconnect' },
    async run(serve) {
      const p = await serve(teapot());
      const t = teacup([p.port]);
      try {
        await until(t.app, '/local/who', 200);
        await p.stop();
        return observed(await until(t.app, '/local/who', 503), t.seen);
      } finally {
        await t.app.close();
      }
    },
  },
  {
    failure: 'Link gives up (`reconnect: false`): a route it exported',
    expect: { status: 404, retryAfter: false, event: 'mesh:routes' },
    async run(serve) {
      const p = await serve(teapot());
      const t = teacup([p.port], { reconnect: false });
      try {
        await until(t.app, '/svc/ping', 200);
        await p.stop();
        return observed(await until(t.app, '/svc/ping', 404), t.seen);
      } finally {
        await t.app.close();
      }
    },
  },
  {
    failure: 'Teapot does not answer within `timeoutMs`',
    expect: { status: 504, retryAfter: false, event: 'mesh:rpc:error' },
    async run(serve) {
      const p = await serve(teapot());
      const t = teacup([p.port], { timeoutMs: 100 });
      try {
        await until(t.app, '/local/who', 200);
        return observed(await get(t.app, '/local/slow'), t.seen);
      } finally {
        await t.app.close();
        await p.stop();
      }
    },
  },
  {
    failure: 'Teapot answers with an error',
    expect: { status: 409, retryAfter: false },
    async run(serve) {
      const p = await serve(teapot());
      const t = teacup([p.port]);
      try {
        return observed(await get(t.app, '/svc/conflict'), t.seen);
      } finally {
        await t.app.close();
        await p.stop();
      }
    },
  },
  {
    failure: "Over the teapot's `maxInflightPerPeer`: waits for a slot",
    expect: { status: 200, retryAfter: false },
    async run(serve) {
      const p = await serve(teapot({ maxInflightPerPeer: 1 }));
      const t = teacup([p.port]);
      try {
        await until(t.app, '/local/who', 200);
        const [, second] = await Promise.all([
          get(t.app, '/local/slow'),
          settle(50).then(() => get(t.app, '/local/slow')),
        ]);
        return observed(second!, t.seen);
      } finally {
        await t.app.close();
        await p.stop();
      }
    },
  },
  {
    failure: "Over the teapot's `maxInflightPerPeer`, and no slot within `timeoutMs`",
    expect: { status: 503, retryAfter: true, event: 'mesh:rpc:error' },
    async run(serve) {
      const p = await serve(teapot({ maxInflightPerPeer: 1 }));
      const t = teacup([p.port], { timeoutMs: 150 });
      try {
        await until(t.app, '/local/who', 200);
        const [, second] = await Promise.all([
          get(t.app, '/local/slow'),
          settle(50).then(() => get(t.app, '/local/slow')),
        ]);
        return observed(second!, t.seen);
      } finally {
        await t.app.close();
        await p.stop();
      }
    },
  },
  {
    failure: 'One pool member down',
    expect: { status: 200, retryAfter: false, event: 'mesh:disconnect' },
    async run(serve) {
      const [a, b] = [await serve(teapot()), await serve(teapot())];
      const t = teacup([a.port, b.port]);
      try {
        await until(t.app, '/local/who', 200);
        await b.stop();
        await settle(200);
        const answers = [];
        for (let i = 0; i < 4; i++) answers.push(await get(t.app, '/local/who'));
        return observed(answers.find((r) => r.status !== 200) ?? answers[0]!, t.seen);
      } finally {
        await t.app.close();
        await a.stop();
      }
    },
  },
  {
    failure: 'Every pool member down',
    expect: { status: 503, retryAfter: true, event: 'mesh:disconnect' },
    async run(serve) {
      const [a, b] = [await serve(teapot()), await serve(teapot())];
      const t = teacup([a.port, b.port]);
      try {
        await until(t.app, '/local/who', 200);
        await Promise.all([a.stop(), b.stop()]);
        return observed(await until(t.app, '/local/who', 503), t.seen);
      } finally {
        await t.app.close();
      }
    },
  },
];

/** What differs between a row's expectation and what the runtime did, or undefined. */
export function mismatch(row: FailureRow, got: Observed): string | undefined {
  const wrong: string[] = [];
  if (got.status !== row.expect.status) wrong.push(`status ${got.status}`);
  if (got.retryAfter !== row.expect.retryAfter) wrong.push(`retry-after ${got.retryAfter ? 'present' : 'absent'}`);
  if (row.expect.event && !got.events.includes(row.expect.event))
    wrong.push(`no ${row.expect.event} (saw ${got.events.join(', ') || 'none'})`);
  if (row.expect.log && !row.expect.log.test(got.log))
    wrong.push(`no log matching ${row.expect.log} (logged: ${got.log || 'nothing'})`);
  return wrong.length ? `${row.failure}: ${wrong.join('; ')}` : undefined;
}
