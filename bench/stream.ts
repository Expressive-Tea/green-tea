/**
 * Streaming, base against head (#26). `compare.ts` measures an SSE response as req/s of a finite
 * 100-event stream; this measures what a stream change can actually cost, which is not req/s:
 *
 * - **events/s** down one connection, the source as fast as it can go;
 * - **KB per held connection**: server RSS growth with `AB_HELD` idle subscriptions open (the
 *   response, the ping timer, the suspended iterator);
 * - **a paused client**: events the server produced and RSS it grew while one client read nothing
 *   for `AB_DURATION` s. Backpressure working means both stay small and flat; a missed drain wait
 *   shows as growth for as long as the pause lasts.
 *
 * Each measurement gets a fresh server, so one cannot inherit another's heap. Memory rows are RSS,
 * which includes allocator and GC slack: read them as order of magnitude across rounds, not to the
 * percent. Not covered: gzip streams (`compare.ts` has `sse 100 events + gzip`), ndjson, WebSocket.
 *
 * Usage: as `compare.ts`, after copying `bench/servers/stream.ts` into the base tree.
 *
 *   AB_BASE=/tmp/base npm run bench:stream
 *
 * Env: `AB_BASE` (required), `AB_RUNTIME` (node | deno | bun), `AB_ROUNDS` (5), `AB_DURATION` (10),
 * `AB_HELD` (500), `AB_OUT` (bench/stream-results.json).
 */
import http from 'http';
import { writeFileSync } from 'fs';
import { log, order, row, start, table } from './ab';

const ROUNDS = Number(process.env.AB_ROUNDS ?? 5);
const DURATION = Number(process.env.AB_DURATION ?? 10);
// Under the Node adapter's default `limits.maxConnections` (1000), which also has to admit the
// `/stats` reads, and under a container's usual 1024 open files: the point is the default app.
const HELD = Number(process.env.AB_HELD ?? 500);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Stats {
  produced: number;
  opened: number;
  rss: number;
}
const stats = async (port: number): Promise<Stats> =>
  (await (await fetch(`http://127.0.0.1:${port}/stats`)).json()) as Stats;

/** Opens one SSE request with its own socket; resolves once headers arrive. */
function open(port: number, path: string): Promise<{ res: http.IncomingMessage; close: () => void }> {
  return new Promise((resolve, reject) => {
    let closing = false;
    // A stream that never sends its response head (Bun before #127, on an idle source) would
    // otherwise leave the run waiting forever with nothing in the log.
    const t = setTimeout(() => {
      closing = true;
      req.destroy();
      reject(new Error(`${path}: no response head in 10 s`));
    }, 10_000);
    const req = http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      clearTimeout(t);
      if (res.statusCode !== 200) reject(new Error(`${path}: ${res.statusCode}`));
      resolve({
        res,
        close: () => {
          closing = true;
          req.destroy();
        },
      });
    });
    // A socket destroyed on purpose at the end of a measurement is not a failure; any other error,
    // a reset before headers included, fails the run instead of leaving it waiting forever.
    req.on('error', (e) => {
      if (!closing) reject(e);
    });
  });
}

async function throughput(port: number): Promise<number> {
  const { res, close } = await open(port, '/fast');
  let events = 0;
  let tail = '';
  let counting = false;
  res.setEncoding('utf8');
  res.on('data', (chunk: string) => {
    // A frame ends in a blank line; a chunk boundary can split the `\n\n`, so carry a trailing `\n`.
    const s = tail + chunk;
    if (counting) events += s.split('\n\n').length - 1;
    tail = s.endsWith('\n') && !s.endsWith('\n\n') ? '\n' : '';
  });
  await sleep(1000); // warmup, discarded
  counting = true;
  await sleep(DURATION * 1000);
  counting = false;
  close();
  if (events === 0) throw new Error('/fast: no events — not measuring what it claims');
  return events / DURATION;
}

async function held(port: number): Promise<number> {
  const before = (await stats(port)).rss;
  // In batches: a burst of a thousand connects overflows the listen backlog (128 on macOS), and
  // Deno resets the overflow rather than queueing it.
  const conns: Array<{ close: () => void }> = [];
  for (let i = 0; i < HELD; i += 50) {
    conns.push(...(await Promise.all(Array.from({ length: Math.min(50, HELD - i) }, () => open(port, '/idle')))));
  }
  // Headers arrive before the handler's generator is suspended; wait until the server has them all.
  while ((await stats(port)).opened < HELD) await sleep(100);
  await sleep(1000);
  const after = (await stats(port)).rss;
  for (const c of conns) c.close();
  return (after - before) / HELD / 1024;
}

async function paused(port: number): Promise<{ produced: number; growthMb: number }> {
  const before = await stats(port);
  const { res, close } = await open(port, '/big');
  res.pause();
  await sleep(DURATION * 1000);
  const after = await stats(port);
  close();
  return { produced: after.produced - before.produced, growthMb: (after.rss - before.rss) / 1024 / 1024 };
}

const NAMES = {
  eps: 'events/s, 1 connection',
  held: `KB per held connection (${HELD} idle)`,
  produced: `paused client: events produced in ${DURATION} s`,
  growth: `paused client: RSS growth (MB)`,
};

async function measure<T>(cwd: string, f: (port: number) => Promise<T>): Promise<T> {
  const s = start(cwd, 'stream');
  try {
    return await f(Number((await s.waitFor(/READY (\d+)/))[1]));
  } finally {
    await s.kill();
  }
}

async function main(): Promise<void> {
  const samples: Record<string, { base: number[]; head: number[] }> = {};
  for (const n of Object.values(NAMES)) samples[n] = { base: [], head: [] };

  for (let round = 0; round < ROUNDS; round++) {
    for (const [side, cwd] of order(round)) {
      const eps = await measure(cwd, throughput);
      const kb = await measure(cwd, held);
      const p = await measure(cwd, paused);
      samples[NAMES.eps][side].push(eps);
      samples[NAMES.held][side].push(kb);
      samples[NAMES.produced][side].push(p.produced);
      samples[NAMES.growth][side].push(p.growthMb);
      log(
        `round ${round + 1} ${side.padEnd(4)} ${Math.round(eps).toLocaleString()} ev/s, ${kb.toFixed(1)} KB/conn, paused: ${p.produced} events, ${p.growthMb.toFixed(1)} MB`,
      );
    }
  }

  const rows = Object.values(NAMES).map((n) => row(n, samples[n]));
  writeFileSync(
    process.env.AB_OUT ?? 'bench/stream-results.json',
    JSON.stringify({ rounds: ROUNDS, duration: DURATION, held: HELD, rows }, null, 2),
  );
  console.log('\nevents/s: higher is better. Every other row: lower is better.');
  table(rows, 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
