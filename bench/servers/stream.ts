// Streaming server (#26). Copied into both trees, like `compare.ts`, so each side compiles against
// its own `src/`. `bench/stream.ts` drives it; `/stats` is how it reads the server's side.
import 'reflect-metadata';
import { createApp, Route, Get, Sse, Module } from '../../src/index';

let produced = 0;
let opened = 0;
const KB = 'x'.repeat(1024);

const rss = (): number => {
  const d = (globalThis as { Deno?: { memoryUsage(): { rss: number } } }).Deno;
  return d ? d.memoryUsage().rss : process.memoryUsage().rss;
};

@Route('/')
class Streams {
  // As fast as the source can go: the per-event loop (next(), encode, write, drain) is the cost.
  @Sse('/fast') fast() {
    opened++;
    return (async function* () { for (let i = 0; ; i++) { produced++; yield { i }; } })();
  }
  // 1 KB per event, endless, for a client that stops reading: bounded buffering keeps `produced` and
  // RSS flat; a missed drain wait lets both grow for as long as the client is paused.
  @Sse('/big') big() {
    opened++;
    return (async function* () { for (;;) { produced++; yield { kb: KB }; } })();
  }
  // A subscription with nothing to say: what a held connection costs is the response, the ping
  // timer and the suspended iterator.
  @Sse('/idle') idle() {
    opened++;
    return (async function* () { await new Promise(() => {}); yield {}; })();
  }
  @Get('/stats') stats() { return { produced, opened, rss: rss() }; }
}

@Module({ mountpoint: '/', controllers: [Streams] })
class StreamModule {}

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

listen(createApp({ modules: [StreamModule] }))
  .then((port) => console.log(`READY ${port}`))
  .catch((e) => { console.error(e); process.exit(1); });
