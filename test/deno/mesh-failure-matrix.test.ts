// #108: the mesh failure-semantics matrix on Deno, the same rows as test/mesh/failure-matrix.test.ts.
// Run with: npm run test:deno
import 'npm:reflect-metadata';
import { assertEquals } from 'jsr:@std/assert';
import { serveDeno } from '../../src/deno.ts';
import { FAILURE_ROWS, mismatch, type Serve } from '../fixtures/mesh-failures.ts';

const serve: Serve = async (app) => {
  const server = await serveDeno(app, { port: 0, hostname: '127.0.0.1' });
  return {
    port: (server.addr as Deno.NetAddr).port,
    stop: async () => {
      await server.shutdown();
      await app.close();
    },
  };
};

for (const row of FAILURE_ROWS) {
  Deno.test(`mesh failure matrix on Deno: ${row.failure}`, async () => {
    assertEquals(mismatch(row, await row.run(serve)), undefined);
  });
}
