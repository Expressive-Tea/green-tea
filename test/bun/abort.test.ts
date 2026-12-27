// `@abort()` and `@rawBody()` under Bun.serve. Run with: npm run test:bun
import 'reflect-metadata';
import { test } from 'bun:test';
import { createApp } from '../../src/index.ts';
import { serveBun } from '../../src/bun.ts';
import { AbortModule, checkAbort } from '../fixtures/abort-app.ts';

test('@abort() fires when the client leaves, and only then', async () => {
  const server = await serveBun(createApp({ modules: [AbortModule] }), { port: 0, hostname: '127.0.0.1' } as never);
  try {
    await checkAbort(`http://127.0.0.1:${server.port}`);
  } finally {
    await server.close({ timeoutMs: 500 });
  }
}, 10_000);
