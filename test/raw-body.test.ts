// The bytes as they arrived. A webhook's signature covers those and not the parsed value: the same
// JSON with other spaces parses to the same object and has another signature.
import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  body,
  createApp,
  ctx,
  Get,
  Module,
  needs,
  Post,
  Provider,
  rawBody,
  Route,
  Step,
  Unauthorized,
  type App,
} from '../src/index';

const SECRET = 'whsec';
const sign = (bytes: string | Uint8Array): string => createHmac('sha256', SECRET).update(bytes).digest('hex');
const text = (bytes: Uint8Array | undefined): string | null => (bytes ? new TextDecoder().decode(bytes) : null);

@Step({ provides: 'signed', needs: ['rawBody'], guard: true })
class Signed {
  run(ctx: any) {
    if (!ctx.rawBody || sign(ctx.rawBody) !== ctx.headers['x-signature']) throw new Unauthorized('bad signature');
    return { signed: true };
  }
}

@Route('/')
class Hooks {
  @Post('/hook') hook(@needs('signed') _s: true, @body('id') id: number) {
    return { id };
  }
  @Post('/raw') raw(@rawBody() bytes: Uint8Array | undefined, @needs('rawBody') same: Uint8Array | undefined) {
    return { text: text(bytes), bytes: bytes instanceof Uint8Array, same: bytes === same };
  }
  @Post('/undeclared') undeclared(@ctx() c: any) {
    try {
      return { read: c.rawBody };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }
  @Get('/raw') none(@rawBody() bytes: Uint8Array | undefined) {
    return { text: text(bytes) };
  }
}

@Module({ mountpoint: '/', steps: [Signed], controllers: [Hooks] })
class HookModule {}

/** Runs one request through `app.fetch` and through the Node adapter. */
const ADAPTERS: Array<[string, (app: App, path: string, init: RequestInit) => Promise<Response>]> = [
  ['fetch', async (app, path, init) => app.fetch(new Request(`http://x${path}`, init))],
  [
    'node',
    async (app, path, init) => {
      const server = (await app.listen(0)) as unknown as { address(): { port: number } };
      try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
        return new Response(await res.arrayBuffer(), res);
      } finally {
        await app.close();
      }
    },
  ],
];

describe.each(ADAPTERS)('raw body, %s', (_name, send) => {
  const app = () => createApp({ modules: [HookModule], logger: { debug() {}, info() {}, warn() {}, error() {} } });
  const json = { 'content-type': 'application/json' };

  it('lets a guard check a signature over JSON that JSON.stringify would not write', async () => {
    const payload = '{ "id": 1.0,\n  "note": "\\u8336" }';
    const ok = await send(app(), '/hook', {
      method: 'POST',
      body: payload,
      headers: { ...json, 'x-signature': sign(payload) },
    });
    expect([ok.status, await ok.json()]).toEqual([200, { id: 1 }]);

    const altered = JSON.stringify(JSON.parse(payload));
    const bad = await send(app(), '/hook', {
      method: 'POST',
      body: altered,
      headers: { ...json, 'x-signature': sign(payload) },
    });
    expect(bad.status).toBe(401);
  });

  it('gives the same bytes to @rawBody() and to @needs, whatever the content type', async () => {
    for (const [type, payload] of [
      ['application/json', '{"a": 1}'],
      ['application/x-www-form-urlencoded', 'a=1&a=2'],
      ['text/plain', 'té'],
    ]) {
      const res = await send(app(), '/raw', { method: 'POST', body: payload, headers: { 'content-type': type } });
      expect(await res.json()).toEqual({ text: payload, bytes: true, same: true });
    }
  });

  it('says how to declare it when a route reads it undeclared, instead of handing back undefined', async () => {
    const res = await send(app(), '/undeclared', { method: 'POST', body: '{"a": 1}', headers: json });
    expect(((await res.json()) as { error: string }).error).toMatch(
      /add 'rawBody' to the step's needs, or use @rawBody\(\)/,
    );
  });

  it('is undefined when there is no body', async () => {
    expect(await (await send(app(), '/raw', {})).json()).toEqual({ text: null });
  });
});

it('a token an app already called rawBody or abort keeps its value', async () => {
  @Provider({ provides: 'abort' })
  class Mine {
    provide() {
      return { abort: 'mine' };
    }
  }

  @Step({ provides: 'rawBody', needs: ['req'] })
  class AlsoMine {
    run() {
      return { rawBody: 'also mine' };
    }
  }

  @Route('/')
  class Uses {
    @Get('/') get(@needs('abort') a: string, @needs('rawBody') b: string) {
      return [a, b];
    }
  }

  @Module({ mountpoint: '/', providers: [Mine], steps: [AlsoMine], controllers: [Uses] })
  class UsesModule {}

  const res = await createApp({ modules: [UsesModule] }).fetch(new Request('http://x/'));
  expect(await res.json()).toEqual(['mine', 'also mine']);
});
