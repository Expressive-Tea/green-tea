// Boot-time server (#26). Copied into both trees, like `compare.ts`, so each side compiles against
// its own `src/`.
//
// GT_PROVIDERS independent app-scoped providers, each taking GT_LATENCY ms to provide. Providers are
// lazy until the first request is served, so the clock runs from just before `createApp()` to the
// first answered request, in-process: module loading and the runtime's own start-up stay out of it.
// With every provider independent the whole set is one topo level, which is the shape where booting
// them concurrently pays: N × latency serially, about one latency concurrently.
import 'reflect-metadata';
import { createApp, Provider, Route, Get, Module } from '../../src/index';

const N = Number(process.env.GT_PROVIDERS ?? 10);
const LATENCY = Number(process.env.GT_LATENCY ?? 50);

const providers = Array.from({ length: N }, (_, i) => {
  @Provider({ provides: `p${i}` })
  class P {
    async provide() {
      await new Promise((r) => setTimeout(r, LATENCY));
      return { [`p${i}`]: i };
    }
  }
  return P;
});

@Route('/')
class Hello {
  @Get('/hello') hello() { return { hello: 'world' }; }
}

@Module({ mountpoint: '/', providers, controllers: [Hello] })
class BootModule {}

// Each runtime through its own adapter, the way an app deploys there (same as `compare.ts`).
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
  return ((await app.listen(0)).address() as any).port;
}

async function main() {
  const t0 = performance.now();
  const app = createApp({ modules: [BootModule] });
  const port = await listen(app);
  const res = await fetch(`http://127.0.0.1:${port}/hello`);
  await res.arrayBuffer();
  if (res.status !== 200) throw new Error(`first request answered ${res.status}`);
  console.log(`BOOT ${(performance.now() - t0).toFixed(2)}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
