// `@abort()` and `@rawBody()` on a real server, for the Deno and Bun suites.
import { abort, Get, Module, Post, rawBody, Route, Sse } from '../../src/index';

export const seen: Record<string, AbortSignal> = {};

@Route('/')
class Ctl {
  @Sse('/idle') idle(@abort() signal: AbortSignal) {
    seen.idle = signal;
    return (async function* () {
      await new Promise(() => {});
      yield 1;
    })();
  }
  @Sse('/ends') ends(@abort() signal: AbortSignal) {
    seen.ends = signal;
    return (async function* () {
      yield 1;
    })();
  }
  @Get('/quick') quick(@abort() signal: AbortSignal) {
    seen.quick = signal;
    return 'ok';
  }
  @Get('/slow') async slow(@abort() signal: AbortSignal) {
    seen.slow = signal;
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    return null;
  }
  @Post('/raw') raw(@rawBody() bytes: Uint8Array) {
    return new TextDecoder().decode(bytes);
  }
}

@Module({ mountpoint: '/', controllers: [Ctl] })
export class AbortModule {}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; !check(); i++) {
    if (i === 300) throw new Error(`never happened: ${what}`);
    await settle(10);
  }
}

/** Drives the server at `base` and throws on the first signal that is wrong. */
export async function checkAbort(base: string): Promise<void> {
  const raw = await fetch(`${base}/raw`, {
    method: 'POST',
    body: '{ "a": 1.0 }',
    headers: { 'content-type': 'application/json' },
  });
  if ((await raw.json()) !== '{ "a": 1.0 }') throw new Error('the raw body is not what was sent');

  await (await fetch(`${base}/ends`)).text();
  await (await fetch(`${base}/quick`)).text();

  for (const path of ['idle', 'slow']) {
    const client = new AbortController();
    const res = fetch(`${base}/${path}`, { signal: client.signal })
      .then((r) => r.text())
      .catch(() => ''); // the client leaving is the point
    await until(`${path} started`, () => path in seen);
    await settle(100);
    if (seen[path].aborted) throw new Error(`${path}: aborted while the client was there`);
    client.abort();
    await until(`${path} aborted`, () => seen[path].aborted);
    await res;
  }

  if (seen.ends.aborted || seen.quick.aborted) throw new Error('aborted by a response that ended well');
}
