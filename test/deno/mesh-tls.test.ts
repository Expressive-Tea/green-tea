// mTLS between teacup and teapot on Deno (#102). The teapot is served by `app.listen()`, not
// `serveDeno`: `Deno.serve` has no option to require a client certificate.
//
// Run with: npm run test:deno
import 'npm:reflect-metadata';
import { readFileSync } from 'node:fs';
import { assertEquals } from 'jsr:@std/assert';
import { createApp, Step, Route, Get, Module, needs } from '../../src/index.ts';

const pem = (name: string) => readFileSync(new URL(`../fixtures/mesh-tls/${name}`, import.meta.url));
const SECRET = 's3cr3t';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

@Step({ provides: 'config', needs: [], export: true })
class Config {
  run() {
    return { config: { runtime: 'deno' } };
  }
}
@Module({ mountpoint: '/api', steps: [Config] })
class TeapotModule {}

@Route('/local')
class LocalCtl {
  @Get('/who')
  who(@needs('config') config: unknown) {
    return { config };
  }
}
@Module({ mountpoint: '/api', controllers: [LocalCtl] })
class TeacupModule {}

/** Teapot through `app.listen()`: deno's node:https, which can require a client certificate. */
async function teapot() {
  const app = createApp({
    modules: [TeapotModule],
    experimental: true,
    logger: quiet,
    tls: { key: pem('server.key'), cert: pem('server.crt'), ca: pem('ca.crt'), requestCert: true, rejectUnauthorized: true },
    mesh: { secret: SECRET },
  });
  const server = await app.listen(0);
  const url = `wss://localhost:${(server.address() as { port: number }).port}/__mesh__/control`;

  return { url, close: async () => (await app.close(), server.close()) };
}

async function ask(url: string, tls: Record<string, unknown>) {
  const teacup = createApp({
    modules: [TeacupModule],
    experimental: true,
    logger: quiet,
    mesh: { teapots: [{ url, secret: SECRET, tls }], bootTimeoutMs: 0, reconnect: false },
  });
  const res = await teacup.fetch(new Request('http://x/api/local/who'));
  const body = res.status === 200 ? await res.json() : undefined;
  await teacup.close();

  return { status: res.status, body };
}

Deno.test('mesh mTLS on Deno: a trusted client certificate gets a session, others do not', async () => {
  const t = await teapot();
  try {
    const ok = await ask(t.url, { cert: pem('client.crt'), key: pem('client.key'), ca: pem('ca.crt') });
    assertEquals(ok, { status: 200, body: { config: { runtime: 'deno' } } });
    assertEquals((await ask(t.url, { ca: pem('ca.crt') })).status, 503);
    assertEquals((await ask(t.url, { cert: pem('rogue.crt'), key: pem('rogue.key'), ca: pem('ca.crt') })).status, 503);
  } finally {
    await t.close();
  }
});
