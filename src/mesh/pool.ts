import type { AppLink } from './link';
import { wasDropped } from './link';
import type { RequestEnvelope } from './protocol';
import { HttpError } from '../signals';

/**
 * How a pool picks the member for a call (#104). `'round-robin'` takes turns; `'least-inflight'`
 * takes the member with the fewest calls still waiting, so a slow member gets fewer, and takes
 * turns between members that tie.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export type BalanceStrategy = 'round-robin' | 'least-inflight';

/** Each strategy's score for a member that is up: the lowest wins, and ties take turns. */
const SCORE: Record<BalanceStrategy, (member: AppLink) => number> = {
  'round-robin': () => 0,
  'least-inflight': (member) => member.inflight(),
};

/**
 * One logical teapot served by several members (#103): a link that hands each call to a member
 * that is up, chosen by the pool's strategy (#104). A member that is down is skipped (#105); with
 * none up, the call goes to the next member anyway, so it fails the way a single down link fails,
 * `retry-after` and all.
 *
 * A GET or HEAD route whose call was cut off by its member dropping is retried once on another
 * member that is up. Nothing else is retried: a step or a write may already have run (#105).
 *
 * A pool of one is how a plain `url` entry is served, so every teapot takes the same path.
 */
export interface Pool extends AppLink {
  readonly members: readonly AppLink[];
  add(member: AppLink): void;
  remove(index: number): void;
}

const idempotent = (ctx: RequestEnvelope): boolean => ctx.method === 'GET' || ctx.method === 'HEAD';

/** The index of the member for the next call: the best-scoring one that is up, from `next` on. */
function pickIndex(members: readonly AppLink[], next: number, score: (member: AppLink) => number): number {
  let best = -1;
  let bestScore = Infinity;

  // ponytail: a linear scan per call, fine for the handful of members a pool has.
  for (let i = 0; i < members.length; i++) {
    const at = (next + i) % members.length;
    const member = members[at]!;
    if (!member.up()) continue;
    const s = score(member);
    if (s < bestScore) [best, bestScore] = [at, s];
  }

  // None up: the next one anyway, so the call fails as a down link does.
  return best === -1 ? next % members.length : best;
}

type Call = Parameters<AppLink['rpc']>;

/** Runs a GET or HEAD route call, and once more on another member that is up if its member dropped it. */
async function withRetry(first: AppLink, pick: () => AppLink, call: Call): Promise<unknown> {
  try {
    return await first.rpc(...call);
  } catch (error) {
    if (!wasDropped(error)) throw error;
    const second = pick();
    if (second === first || !second.up()) throw error;
    return second.rpc(...call);
  }
}

export function createPool(name: string, strategy: BalanceStrategy = 'round-robin'): Pool {
  const members: AppLink[] = [];
  const score = SCORE[strategy];
  let next = 0;

  const pick = (): AppLink => {
    if (!members.length) throw new HttpError(503, `mesh: teapot ${name} has no members`);
    const chosen = pickIndex(members, next, score);
    next = (chosen + 1) % members.length;
    return members[chosen]!;
  };

  const pool: Pool = {
    members,
    manifest: { steps: [], routes: [] },
    add(member) {
      if (!members.length) pool.manifest = member.manifest;
      members.push(member);
    },
    remove(index) {
      members.splice(index, 1);
    },
    rpc: (kind, route, ctx, abort) => {
      const first = pick();
      // Only a call that may be retried pays for the extra await.
      return kind === 'route' && members.length > 1 && idempotent(ctx)
        ? withRetry(first, pick, [kind, route, ctx, abort])
        : first.rpc(kind, route, ctx, abort);
    },
    up: () => members.some((member) => member.up()),
    inflight: () => members.reduce((sum, member) => sum + member.inflight(), 0),
    close: () => {
      for (const member of members) member.close();
    },
  };

  return pool;
}
