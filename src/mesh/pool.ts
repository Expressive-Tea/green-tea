import type { AppLink } from './link';

/**
 * One logical teapot served by several members (#103): a link that hands each RPC to the next member
 * that is up, round robin (#104). A member that is down is skipped (#105); with none up, the call
 * goes to the next member anyway, so it fails the way a single down link fails, `retry-after` and all.
 *
 * A pool of one is how a plain `url` entry is served, so every teapot takes the same path.
 *
 * `manifest` is the first member's until a member reconnects with different routes, then that
 * member's: members are expected to export the same thing, and routing each token only to the
 * members that export it is `onManifestChange: 'reconcile'` (#106).
 */
export interface Pool extends AppLink {
  readonly members: readonly AppLink[];
  add(member: AppLink): void;
}

export function createPool(): Pool {
  const members: AppLink[] = [];
  let next = 0;

  const pick = (): AppLink => {
    // ponytail: a linear scan per call, fine for the handful of members a pool has.
    for (let i = 0; i < members.length; i++) {
      const member = members[(next + i) % members.length]!;
      if (!member.up()) continue;
      next = (next + i + 1) % members.length;
      return member;
    }

    const fallback = members[next % members.length]!;
    next = (next + 1) % members.length;
    return fallback;
  };

  const pool: Pool = {
    members,
    manifest: { steps: [], routes: [] },
    add(member) {
      if (!members.length) pool.manifest = member.manifest;
      members.push(member);
    },
    rpc: (kind, name, ctx, abort) => pick().rpc(kind, name, ctx, abort),
    up: () => members.some((member) => member.up()),
    close: () => {
      for (const member of members) member.close();
    },
  };

  return pool;
}
