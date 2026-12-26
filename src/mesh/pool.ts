import type { AppLink } from './link';
import { wasDropped } from './link';
import type { Manifest, RequestEnvelope } from './protocol';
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
  /** Recomputes `manifest` from the members' own: call it after a member's manifest changed. */
  refresh(): void;
}

/** What one manifest exports, by kind, built once per manifest object. */
type Exports = Record<'scope' | 'route', Set<string>>;
const EXPORTS = new WeakMap<Manifest, Exports>();

// No key is built per call: a string per RPC is the kind of cost the mesh hot path has paid for before.
function exportsOf(manifest: Manifest): Exports {
  let keys = EXPORTS.get(manifest);

  if (!keys) {
    keys = { scope: new Set(manifest.steps), route: new Set(manifest.routes.map((r) => r.pattern)) };
    EXPORTS.set(manifest, keys);
  }

  return keys;
}

/**
 * Everything any member exports (#106): a step or route is served while one member has it, and
 * each call goes only to members that have it. Under `'refuse'` the members agree, so this is
 * simply their manifest.
 */
function merged(members: readonly AppLink[]): Manifest {
  const steps = new Set<string>();
  const routes = new Map<string, Manifest['routes'][number]>();
  const guards = new Set<string>(); // a guard for one member is a guard for the pool

  for (const { manifest } of members) {
    for (const step of manifest.steps) steps.add(step);
    for (const guard of manifest.guards ?? []) guards.add(guard);
    for (const route of manifest.routes)
      if (!routes.has(`${route.method} ${route.pattern}`)) routes.set(`${route.method} ${route.pattern}`, route);
  }

  return { steps: [...steps], routes: [...routes.values()], guards: [...guards] };
}

const idempotent = (ctx: RequestEnvelope): boolean => ctx.method === 'GET' || ctx.method === 'HEAD';

/**
 * The index of the member for the next call: of those that export `key`, the best-scoring one that
 * is up, from `next` on. None up: the first that exports it anyway, so the call fails as a down
 * link does. -1 when no member exports it.
 */
function pickIndex(
  members: readonly AppLink[],
  next: number,
  score: (member: AppLink) => number,
  kind: 'scope' | 'route',
  token: string,
): number {
  let best = -1;
  let bestScore = Infinity;
  let fallback = -1;

  // ponytail: a linear scan per call, fine for the handful of members a pool has.
  for (let i = 0; i < members.length; i++) {
    const at = (next + i) % members.length;
    const member = members[at]!;
    if (!exportsOf(member.manifest)[kind].has(token)) continue;
    if (fallback === -1) fallback = at;
    if (!member.up()) continue;
    const s = score(member);
    if (s < bestScore) [best, bestScore] = [at, s];
  }

  return best === -1 ? fallback : best;
}

type Call = Parameters<AppLink['rpc']>;

/** Runs a GET or HEAD route call, and once more on another member that is up if its member dropped it. */
async function withRetry(first: AppLink, pick: (kind: Call[0], name: string) => AppLink, call: Call): Promise<unknown> {
  try {
    return await first.rpc(...call);
  } catch (error) {
    if (!wasDropped(error)) throw error;
    const second = pick(call[0], call[1]);
    if (second === first || !second.up()) throw error;
    return second.rpc(...call);
  }
}

export function createPool(name: string, strategy: BalanceStrategy = 'round-robin'): Pool {
  const members: AppLink[] = [];
  const score = SCORE[strategy];
  let next = 0;

  const pick = (kind: 'scope' | 'route', token: string): AppLink => {
    // A pool of one (every plain `url` entry) has nothing to choose: no scan, no score.
    if (members.length === 1 && exportsOf(members[0]!.manifest)[kind].has(token)) return members[0]!;
    const chosen = pickIndex(members, next, score, kind, token);
    if (chosen === -1) throw new HttpError(503, `mesh: no member of teapot ${name} exports '${token}'`);
    next = (chosen + 1) % members.length;
    return members[chosen]!;
  };

  const pool: Pool = {
    members,
    manifest: { steps: [], routes: [] },
    add(member) {
      members.push(member);
      pool.refresh();
    },
    remove(index) {
      members.splice(index, 1);
      pool.refresh();
    },
    refresh() {
      pool.manifest = merged(members);
    },
    rpc: (kind, route, ctx, abort) => {
      const first = pick(kind, route);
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
