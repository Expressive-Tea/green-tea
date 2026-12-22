import 'reflect-metadata';
import { createApp, Step, Route, Get, Post, Module, needs, param, body } from '../../dist/index.mjs';


// Same BenchModule as green-tea.ts, but loaded from `dist/` rather than `src/`.
//
// The runtimes table exists to vary the runtime. The Deno and Bun servers import the built bundle
// because that is the only form those runtimes can load here, so a Node row reading `src/` through
// tsx would vary the load form at the same time and the table would answer neither question.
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
  @Get('/steps/0') steps0() { return { hello: 'world' }; }
  @Get('/steps/3') steps3(@needs('s3') s3: number) { return { hello: 'world', s3 }; }
  @Get('/steps/5') steps5(@needs('s5') s5: number) { return { hello: 'world', s5 }; }
}

@Module({ mountpoint: '/', steps, controllers: [Bench] })
class BenchModule {}

const app = createApp({ modules: [BenchModule], security: false });

async function main(): Promise<void> {
  const server = await app.listen(0);
  server.keepAliveTimeout = 5000; // parity value (all servers use 5000)
  console.log(`READY ${(server.address() as { port: number }).port}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
