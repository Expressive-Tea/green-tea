// A two-member pool (#103) for the runtime suites: each member exports the same step, answering
// with its own id, so the round robin is visible through a local route that needs it.
import { createApp, Step, Route, Get, Module, needs } from '../../src/index';

export const POOL_SECRET = 'pool-secret';

export function poolMember(id: string) {
  @Step({ provides: 'origin', needs: [], export: true })
  class Origin {
    run() {
      return { origin: id };
    }
  }
  @Module({ mountpoint: '/api', steps: [Origin] })
  class Member {}
  return createApp({ modules: [Member], experimental: true, mesh: { secret: POOL_SECRET } });
}

@Route('/local')
class OriginCtl {
  @Get('/origin')
  origin(@needs('origin') origin: string) {
    return { origin };
  }
}
@Module({ mountpoint: '/api', controllers: [OriginCtl] })
class PoolTeacup {}

export function poolTeacup(ports: number[]) {
  return createApp({
    modules: [PoolTeacup],
    experimental: true,
    mesh: { teapots: [{ urls: ports.map((p) => `ws://127.0.0.1:${p}/__mesh__/control`), secret: POOL_SECRET }] },
  });
}

/** A teacup whose pool is found in DNS: `localhost`, so the real resolver answers. */
export function discoveringTeacup(port: number) {
  return createApp({
    modules: [PoolTeacup],
    experimental: true,
    mesh: {
      teapots: [{ discover: `ws://localhost:${port}/__mesh__/control`, secret: POOL_SECRET }],
      bootTimeoutMs: 300,
    },
  });
}

/** The member that served each of `n` calls, in order. */
export async function origins(app: ReturnType<typeof createApp>, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const res = await app.fetch(new Request('http://pool.test/api/local/origin'));
    out.push(((await res.json()) as { origin: string }).origin);
  }
  return out;
}
