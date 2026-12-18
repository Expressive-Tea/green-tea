import { describe, it, expect } from 'vitest';
import { FAILURE_ROWS, mismatch, type Serve } from '../fixtures/mesh-failures';

// #108: the mesh failure-semantics matrix on Node. Deno and Bun run the same rows.
const serveNode: Serve = async (app) => {
  const server = await app.listen(0);
  return {
    port: (server.address() as { port: number }).port,
    stop: async () => {
      await app.close();
      server.close();
    },
  };
};

describe('mesh failure-semantics matrix (#108)', () => {
  for (const row of FAILURE_ROWS) {
    it(
      row.failure,
      async () => {
        expect(mismatch(row, await row.run(serveNode))).toBeUndefined();
      },
      10_000,
    );
  }
});
