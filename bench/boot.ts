/**
 * Boot time, base against head (#26): wall-clock from `createApp()` to the first answered request.
 *
 * Every `compare.ts` table measures req/s on a server that is already up, so a change to boot — such
 * as independent providers booting concurrently, 616 ms → 210 ms for three providers of 200 ms —
 * shows nowhere there. The saving grows with how wide the provider graph is, so the cases are a
 * width sweep at a fixed latency, plus one at zero latency: the framework's own boot cost with
 * nothing to wait on, which is where a regression in graph building would show.
 *
 * Usage: as `compare.ts`, after copying `bench/servers/boot.ts` into the base tree.
 *
 *   AB_BASE=/tmp/base npm run bench:boot
 *
 * Env: `AB_BASE` (required), `AB_RUNTIME` (node | deno | bun), `AB_ROUNDS` (10), `AB_ONLY`,
 * `AB_OUT` (bench/boot-results.json). Lower is better: a positive Δ is a slower boot.
 */
import { writeFileSync } from 'fs';
import { log, order, row, start, table } from './ab';

const ROUNDS = Number(process.env.AB_ROUNDS ?? 10);

const CASES = [
  ...[3, 10, 30].map((n) => ({ name: `${n} providers × 50 ms`, env: { GT_PROVIDERS: String(n), GT_LATENCY: '50' } })),
  { name: '30 providers × 0 ms', env: { GT_PROVIDERS: '30', GT_LATENCY: '0' } },
];

const ONLY = process.env.AB_ONLY;
const RUN_CASES = ONLY ? CASES.filter((c) => ONLY.split(',').some((k) => c.name.includes(k.trim()))) : CASES;

async function main(): Promise<void> {
  const samples: Record<string, { base: number[]; head: number[] }> = {};
  for (const c of RUN_CASES) samples[c.name] = { base: [], head: [] };

  for (let round = 0; round < ROUNDS; round++) {
    for (const [side, cwd] of order(round)) {
      for (const c of RUN_CASES) {
        const s = start(cwd, 'boot', c.env);
        try {
          const ms = Number((await s.waitFor(/BOOT ([\d.]+)/))[1]);
          samples[c.name][side].push(ms);
          log(`round ${round + 1} ${side.padEnd(4)} ${c.name.padEnd(24)} ${ms.toFixed(1)} ms`);
        } finally {
          await s.kill();
        }
      }
    }
  }

  const rows = RUN_CASES.map((c) => row(c.name, samples[c.name]));
  writeFileSync(process.env.AB_OUT ?? 'bench/boot-results.json', JSON.stringify({ rounds: ROUNDS, rows }, null, 2));
  console.log('\nms from createApp() to the first answered request; lower is better.');
  table(rows, 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
