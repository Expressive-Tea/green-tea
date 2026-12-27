// `@abort()` and `@rawBody()` under Deno.serve. Run with: npm run test:deno
import 'npm:reflect-metadata';
import { createApp } from '../../src/index.ts';
import { serveDeno } from '../../src/deno.ts';
import { AbortModule, checkAbort } from '../fixtures/abort-app.ts';

Deno.test('@abort() fires when the client leaves, and only then', async () => {
  const server = await serveDeno(createApp({ modules: [AbortModule] }), {
    hostname: '127.0.0.1',
    port: 0,
    onListen: () => {},
  });
  try {
    await checkAbort(`http://127.0.0.1:${(server as unknown as { addr: { port: number } }).addr.port}`);
  } finally {
    await server.close({ timeoutMs: 500 });
  }
});
