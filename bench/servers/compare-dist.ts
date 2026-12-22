// A/B bench server. Identical file dropped into both trees, so each side compiles against its own
// `src/`. Adds the two paths the standard bench server does not exercise and this release changed:
// secure-by-default headers, and a `cors.origins` predicate.
import 'reflect-metadata';
import { createApp, Step, Route, Get, Post, Module, needs, param, body } from '../../dist/index.mjs';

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
const steps = [S1, S2, S3, S4, S5];

@Route('/')
class Bench {
  @Get('/hello') hello() { return { hello: 'world' }; }
  @Get('/users/:id') user(@param('id') id: string) { return { id }; }
  @Get('/pipeline') pipeline(@needs('s3') s3: number) { return { hello: 'world', s3 }; }
  @Post('/validate') validate(@body(emailSchema) b: any) { return { email: b.email }; }
  @Get('/steps/5') steps5(@needs('s5') s5: number) { return { hello: 'world', s5 }; }
  // Reads the counter without resetting it — the read itself carries no Origin, so it cannot
  // change what it reports.
  @Get('/cors-calls') corsCalls() { return { calls: corsCalls }; }
}

@Module({ mountpoint: '/', steps, controllers: [Bench] })
class BenchModule {}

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

const app = createApp({
  modules: [BenchModule],
  security: process.env.GT_SECURE === '1',
  ...(cors ? { cors } : {}),
});

async function main() {
  try { if (app.inspect('/hello').length === 0) throw new Error('empty'); }
  catch { console.error('DECORATORS_NOT_APPLIED'); process.exit(1); }
  const server = await app.listen(0);
  server.keepAliveTimeout = 5000;
  console.log(`READY ${(server.address() as any).port}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
