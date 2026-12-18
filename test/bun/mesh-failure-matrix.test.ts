// #108: the mesh failure-semantics matrix on Bun, the same rows as test/mesh/failure-matrix.test.ts.
import 'reflect-metadata';
import { test, expect } from 'bun:test';
import { serveBun } from '../../src/bun';
import { FAILURE_ROWS, mismatch, type Serve } from '../fixtures/mesh-failures';

const serve: Serve = async (app) => {
  const server = await serveBun(app, { port: 0, hostname: '127.0.0.1' });
  return {
    port: server.port,
    stop: async () => {
      server.stop(true);
      await app.close();
    },
  };
};

for (const row of FAILURE_ROWS) {
  test(`mesh failure matrix on Bun: ${row.failure}`, async () => {
    expect(mismatch(row, await row.run(serve))).toBeUndefined();
  }, 10_000);
}
