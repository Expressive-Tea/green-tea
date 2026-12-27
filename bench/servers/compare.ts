// A/B bench server. Identical file dropped into both trees, so each side compiles against its own
// `src/`. Adds the two paths the standard bench server does not exercise and this release changed:
// secure-by-default headers, and a `cors.origins` predicate.
import 'reflect-metadata';
import { createApp, Step, Route, Get, Post, Sse, Module, needs, param, body, rawBody, ctx } from '../../src/index';

type Ctor = new (...args: any[]) => any;

const emailSchema = {
  '~standard': { version: 1 as const, vendor: 'bench', validate: (v: any) =>
    (v && typeof v.email === 'string' && v.email.includes('@')) ? { value: v } : { issues: [{ message: 'invalid email' }] } },
};

// Written out, one literal key each, the way an app writes its steps. A factory returning
// `{ [`s${n}`]: n }` built the key per request and made one object-literal site carry five shapes,
// which V8 handles megamorphically: on /steps/5 that cost the bench's own step code about 1.8 us per
// request, more than green-tea's step runner. No app pays it, so the bench should not either.
@Step({ provides: 's1', needs: [] }) class S1 { run() { return { s1: 1 }; } }
@Step({ provides: 's2', needs: ['s1'] }) class S2 { run() { return { s2: 2 }; } }
@Step({ provides: 's3', needs: ['s2'] }) class S3 { run() { return { s3: 3 }; } }
@Step({ provides: 's4', needs: ['s3'] }) class S4 { run() { return { s4: 4 }; } }
@Step({ provides: 's5', needs: ['s4'] }) class S5 { run() { return { s5: 5 }; } }
// Independent of each other, unlike s1..s5: what a request can overlap.
const io = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
@Step({ provides: 'f1', needs: [] }) class F1 { run() { return { f1: 1 }; } }
@Step({ provides: 'f2', needs: [] }) class F2 { run() { return { f2: 2 }; } }
@Step({ provides: 'f3', needs: [] }) class F3 { run() { return { f3: 3 }; } }
@Step({ provides: 'm1', needs: [] }) class M1 { async run() { return { m1: 1 }; } }
@Step({ provides: 'm2', needs: [] }) class M2 { async run() { return { m2: 2 }; } }
@Step({ provides: 'm3', needs: [] }) class M3 { async run() { return { m3: 3 }; } }
@Step({ provides: 'w1', needs: [] }) class W1 { async run() { await io(5); return { w1: 1 }; } }
@Step({ provides: 'w2', needs: [] }) class W2 { async run() { await io(5); return { w2: 2 }; } }
@Step({ provides: 'w3', needs: [] }) class W3 { async run() { await io(5); return { w3: 3 }; } }
const guard = { guard: true }; // spread, so the file still type-checks against a revision without guards
@Step({ provides: 'g1', needs: [], ...guard }) class G1 { run() { return { g1: 1 }; } }
const steps = [S1, S2, S3, S4, S5, F1, F2, F3, M1, M2, M3, W1, W2, W3, G1];

// ~8 KB of JSON: well over the 1024-byte compression threshold, and repetitive the way list
// responses are, so the encoders do real work rather than bailing out on incompressible input.
const BIG = Array.from({ length: 120 }, (_, i) => ({ id: i, name: `user ${i}`, email: `user${i}@example.com`, active: i % 2 === 0 }));

@Route('/')
class Bench {
  @Get('/hello') hello() { return { hello: 'world' }; }
  @Get('/users/:id') user(@param('id') id: string) { return { id }; }
  @Get('/pipeline') pipeline(@needs('s3') s3: number) { return { hello: 'world', s3 }; }
  @Post('/validate') validate(@body(emailSchema) b: any) { return { email: b.email }; }
  @Get('/big') big() { return BIG; }
  @Get('/steps/5') steps5(@needs('s5') s5: number) { return { hello: 'world', s5 }; }
  @Get('/fan/sync') fanSync(@needs('f1') a: number, @needs('f2') b: number, @needs('f3') c: number) { return { a, b, c }; }
  @Get('/fan/async') fanAsync(@needs('m1') a: number, @needs('m2') b: number, @needs('m3') c: number) { return { a, b, c }; }
  @Get('/fan/io') fanIo(@needs('w1') a: number, @needs('w2') b: number, @needs('w3') c: number) { return { a, b, c }; }
  @Get('/guarded') guarded(@needs('f1') a: number, @needs('f2') b: number, @needs('g1') g: number) { return { a, b, g }; }
  // A finite stream, so autocannon can count it as one request: the per-event loop (next(), encode,
  // write, drain) runs 100 times per request, which is the path a stream change touches (#26).
  @Sse('/sse') sse() {
    return (async function* () { for (let i = 0; i < 100; i++) yield { i }; })();
  }
  // Reads the counter without resetting it — the read itself carries no Origin, so it cannot
  // change what it reports.
  // Both read values that are only created when asked for. A revision without them answers `undefined`.
  @Post('/raw') raw(@rawBody() bytes: any) { return { size: bytes?.length ?? 0 }; }
  @Get('/abort') abort(@ctx() c: any) { return { aborted: c.abort?.aborted ?? false }; }
  @Get('/cors-calls') corsCalls() { return { calls: corsCalls }; }
}

// Filler routes, so the width of the route table becomes a dimension the harness can see.
//
// Every matcher cost discussed for this file — the specificity scan, the per-candidate
// `decodeURIComponent`, the per-request `compilePattern` lookups — scales with how many candidate
// routes a request has to walk past. At the six routes the cross-framework table uses, all of them
// measure as noise, which says nothing about them and everything about the instrument. `/users/:id`
// is declared last so a request for it pays the full scan.
function fillerRoutes(count: number): Ctor[] {
  return Array.from({ length: count }, (_, i) => {
    @Route(`/filler${i}`)
    class Filler {
      @Get('/:a/:b') ab(@param('a') a: string) {
        return { a };
      }
    }
    return Filler as Ctor;
  });
}

const EXTRA = Number(process.env.GT_ROUTES ?? 0);

@Module({ mountpoint: '/', steps, controllers: [...fillerRoutes(EXTRA), Bench] })
class BenchModule {}

// Mesh RPC (GT_MESH=1): a teapot in this same process exports one step, and `/mesh` on the teacup
// needs it, so every request is one teacup→teapot round trip over the loopback control channel.
const MESH = process.env.GT_MESH === '1';
@Step({ provides: 'remote', needs: [], export: true })
class Remote { run() { return { remote: { ok: true } }; } }
const remote = (provides: string, ms = 0): Ctor => {
  @Step({ provides, needs: [], export: true }) class R { async run() { if (ms) await io(ms); return { [provides]: 1 }; } }
  return R;
};
@Module({ mountpoint: '/', steps: [Remote, remote('r1'), remote('r2'), remote('r3'), remote('q1', 5), remote('q2', 5), remote('q3', 5)] })
class TeapotModule {}
@Route('/')
class MeshBench {
  @Get('/mesh') mesh(@needs('remote') remote: unknown) { return { hello: 'world', remote }; }
  @Get('/mesh/fan') fan(@needs('r1') a: number, @needs('r2') b: number, @needs('r3') c: number) { return { a, b, c }; }
  @Get('/mesh/io') io(@needs('q1') a: number, @needs('q2') b: number, @needs('q3') c: number) { return { a, b, c }; }
}
@Module({ mountpoint: '/', controllers: [MeshBench] })
class MeshModule {}

// A predicate rather than a list: that is the shape `cors.origins` takes a function for, and the
// one this release stopped evaluating two and three times per request.
const ALLOWED = new Set(['http://bench.example']);
let corsCalls = 0;
const cors =
  process.env.GT_CORS === '1'
    ? {
        origins: (o: string) => {
          corsCalls++;
          return ALLOWED.has(o);
        },
      }
    : undefined;

// Only passed when asked for, so the file still boots against a revision without compression.
const teapot = MESH ? createApp({ modules: [TeapotModule], experimental: true, mesh: { secret: 'bench' } }) : undefined;
let meshUrl = '';
const app = createApp({
  modules: MESH ? [BenchModule, MeshModule] : [BenchModule],
  ...(MESH ? { experimental: true, mesh: { teapots: [{ get url() { return meshUrl; }, secret: 'bench' }] } } : {}),
  security: process.env.GT_SECURE === '1',
  ...(cors ? { cors } : {}),
  ...(process.env.GT_COMPRESS === '1' ? { compression: true } : {}),
  // Static serving: path checks (dotfiles, traversal) run on every request that reaches it.
  ...(process.env.GT_STATIC === '1' ? { static: 'bench/public' } : {}),
});

// Each runtime through its own adapter, the way an app deploys there: Deno and Bun take the fetch
// path (`src/http/web.ts`), Node the `node:http` one. `AB_RUNTIME` in the harness picks the binary.
async function listen(app: ReturnType<typeof createApp>): Promise<number> {
  const g = globalThis as { Deno?: unknown; Bun?: unknown };
  if (g.Deno) {
    const { serveDeno } = await import('../../src/deno');
    return new Promise((resolve) => {
      void serveDeno(app, { port: 0, hostname: '127.0.0.1', onListen: (a: { port: number }) => resolve(a.port) });
    });
  }
  if (g.Bun) {
    const { serveBun } = await import('../../src/bun');
    return (await serveBun(app, { port: 0, hostname: '127.0.0.1' })).port;
  }
  const server = await app.listen(0);
  server.keepAliveTimeout = 5000;
  return (server.address() as any).port;
}

async function main() {
  // A mesh graph is finalized at boot, once the teapot has answered, so introspection waits for it.
  if (teapot) {
    meshUrl = `ws://127.0.0.1:${await listen(teapot)}/__mesh__/control`;
    await app.ready();
  }
  try { if (app.inspect('/hello').length === 0) throw new Error('empty'); }
  catch { console.error('DECORATORS_NOT_APPLIED'); process.exit(1); }
  console.log(`READY ${await listen(app)}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
