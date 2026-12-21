/**
 * What the A/B harnesses share: `compare.ts` (req/s), `boot.ts` (time to first response) and
 * `stream.ts` (streaming). Each one runs the same server file from two trees, base and head, on one
 * box in one sitting, alternating which side goes first. See the header of `compare.ts`.
 */
import { spawn } from 'child_process';

// The runtime both sides' servers run on. The harness itself always runs on Node.
export const RUNTIME = process.env.AB_RUNTIME ?? 'node';
export const HEAD = process.cwd();

function requireBase(): string {
  const base = process.env.AB_BASE;
  if (base) return base;
  console.error(
    'AB_BASE must point at a worktree of the revision to compare against — see the header of bench/compare.ts.',
  );
  process.exit(1);
}

export const BASE = requireBase();

export function log(m: string): void {
  process.stderr.write(`[${process.argv[1]?.split('/').pop()?.replace(/\.ts$/, '')}] ${m}\n`);
}

export interface Server {
  /** Resolves with the first stdout match of `re`; rejects if the process exits or `ms` passes first. */
  waitFor(re: RegExp, ms?: number): Promise<RegExpExecArray>;
  kill(): Promise<void>;
}

/** Starts `bench/servers/<server>.ts` from `cwd` on `RUNTIME`, so each side compiles against its own `src/`. */
export function start(cwd: string, server: string, env: Record<string, string> = {}): Server {
  const file = `bench/servers/${server}.ts`;
  const [cmd, args] =
    RUNTIME === 'deno'
      ? ['deno', ['run', '-A', file]]
      : RUNTIME === 'bun'
        ? ['bun', [file]]
        : [process.execPath, ['--import', 'tsx', file]];
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, TSX_TSCONFIG_PATH: 'bench/tsconfig.json', ...env },
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.on('data', (d) => (stdout += d));
  const exited = new Promise<number | null>((r) => child.on('exit', r));

  const waitFor = (re: RegExp, ms = 15000): Promise<RegExpExecArray> =>
    new Promise((resolve, reject) => {
      const check = (): boolean => {
        const m = re.exec(stdout);
        if (m) {
          clearTimeout(t);
          child.stdout.off('data', check);
          resolve(m);
        }
        return !!m;
      };
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`no ${re} in ${ms} ms:\n${stderr}`));
      }, ms);
      if (check()) return;
      child.stdout.on('data', check);
      void exited.then((c) => {
        clearTimeout(t);
        reject(new Error(`exited ${c}:\n${stderr}`));
      });
    });

  const kill = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already dead */
      }
    }, 2000);
    child.kill('SIGTERM');
    await exited;
    clearTimeout(t);
  };

  return { waitFor, kill };
}

/**
 * Base first on even rounds, head first on odd ones. Thermal drift and background load over a long
 * run are real; alternating spreads them across both sides instead of charging them to whichever went
 * second.
 */
export function order(round: number): Array<['base' | 'head', string]> {
  return round % 2 === 0
    ? [
        ['base', BASE],
        ['head', HEAD],
      ]
    : [
        ['head', HEAD],
        ['base', BASE],
      ];
}

export const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * True when the two sides' sample ranges do not overlap at all.
 *
 * A weak signal on its own and stated as such: with three samples a pair of overlapping
 * distributions separates by chance often enough to fool you, which it did the first time this was
 * run. Treat a flagged row as "measure it again with more rounds", never as a result.
 */
export const separated = (a: number[], b: number[]): boolean => {
  const [x, y] = [[...a].sort((p, q) => p - q), [...b].sort((p, q) => p - q)];
  return x[0] > y[y.length - 1] || y[0] > x[x.length - 1];
};

export interface Row {
  name: string;
  base: number;
  head: number;
  delta: number;
  separated: boolean;
  samples: { base: number[]; head: number[] };
}

export function row(name: string, samples: { base: number[]; head: number[] }): Row {
  const base = median(samples.base);
  const head = median(samples.head);
  return {
    name,
    base,
    head,
    delta: ((head - base) / base) * 100,
    separated: separated(samples.base, samples.head),
    samples,
  };
}

/** Prints the markdown table every harness ends with. `digits` applies to values under 1,000 (ms, KB). */
export function table(rows: Row[], digits = 0): void {
  const f = (n: number): string => {
    const d = Math.abs(n) >= 1000 ? 0 : digits;
    return n.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });
  };
  console.log('\n| Scenario | base | head | Δ | |');
  console.log('| --- | --- | --- | --- | --- |');
  for (const r of rows) {
    const flag = r.separated ? 'ranges do not overlap — re-run with more rounds' : 'overlaps';
    // A percentage of a value near zero (RSS growth of -1.1 vs -2.5 MB read +127.6%) means nothing.
    const delta = Math.abs(r.base) < 1 ? '—' : `${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(1)}%`;
    console.log(`| ${r.name} | ${f(r.base)} | ${f(r.head)} | ${delta} | ${flag} |`);
  }
}
