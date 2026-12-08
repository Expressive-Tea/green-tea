// Mutual TLS between teacup and teapot (#102): the teapot is a plain `createApp({ tls })` with a
// client certificate required, and only a teacup presenting one its CA signed gets a session.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { createApp, Step, Route, Get, Module, needs, type TlsOptions } from '../../src/index';

const pem = (name: string) => readFileSync(join(__dirname, '..', 'fixtures', 'mesh-tls', name));
const SECRET = 's3cr3t';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

@Step({ provides: 'config', needs: [], export: true })
class Config {
  run() {
    return { config: { region: 'mx' } };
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

type Tls = { cert?: Buffer; key?: Buffer; ca?: Buffer };

async function teapot() {
  const app = createApp({
    modules: [TeapotModule],
    experimental: true,
    logger: quiet,
    // `TlsOptions` does not declare requestCert/rejectUnauthorized; listen() passes them to node:https as
    // given. Typed after stable: adding them now would reopen the API freeze (owner, 2026-12-07).
    tls: {
      key: pem('server.key'),
      cert: pem('server.crt'),
      ca: pem('ca.crt'),
      requestCert: true,
      rejectUnauthorized: true,
    } as TlsOptions,
    mesh: { secret: SECRET },
  });
  const server = await app.listen(0);
  const url = `wss://localhost:${(server.address() as { port: number }).port}/__mesh__/control`;

  return { url, close: async () => (await app.close(), server.close()) };
}

/** A teacup on `url` presenting `tls`; one boot attempt, so a refused handshake degrades at once. */
async function ask(url: string, tls: Tls) {
  const teacup = createApp({
    modules: [TeacupModule],
    experimental: true,
    logger: quiet,
    mesh: { teapots: [{ url, secret: SECRET, tls }], bootTimeoutMs: 0, reconnect: false },
  });
  const res = await teacup.fetch(new Request('http://x/api/local/who'));
  await teacup.close();

  return res;
}

describe('mesh mTLS (#102)', () => {
  it('serves a teacup whose client certificate the teapot trusts', async () => {
    const t = await teapot();
    const res = await ask(t.url, { cert: pem('client.crt'), key: pem('client.key'), ca: pem('ca.crt') });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ config: { region: 'mx' } });
    await t.close();
  });

  it('refuses a teacup with no certificate, or one the CA did not sign', async () => {
    const t = await teapot();
    expect((await ask(t.url, { ca: pem('ca.crt') })).status).toBe(503);
    expect((await ask(t.url, { cert: pem('rogue.crt'), key: pem('rogue.key'), ca: pem('ca.crt') })).status).toBe(503);
    await t.close();
  });

  it('fails createApp on tls it cannot use', () => {
    const make = (url: string, tls: Tls) =>
      createApp({ modules: [TeacupModule], experimental: true, mesh: { teapots: [{ url, secret: SECRET, tls }] } });
    expect(() => make('ws://127.0.0.1:1/__mesh__/control', { ca: pem('ca.crt') })).toThrow(/needs a wss:\/\/ url/);
    expect(() => make('wss://localhost:1/__mesh__/control', { cert: pem('client.crt') })).toThrow(/both cert and key/);
  });
});
