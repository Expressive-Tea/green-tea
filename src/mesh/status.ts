// The dev-only mesh status page (#109): `GET /__mesh__/status`, opt-in with `mesh: { status: true }`.
// JSON for tools (`Accept: application/json`), HTML otherwise, like `/__graph__`. Everything on it is
// read from state the mesh already keeps or from `mesh:*` events, and the events are only listened to
// when the page is on, so an app without it pays nothing (RPC timing runs only with a listener).
import type { Bus } from '../bus';
import type { RouteDef } from '../http/types';
import type { AppLink } from './link';

/** One member of a teapot entry, as the teacup sees it. */
export interface MemberStatus {
  url: string;
  up: boolean;
  inflight: number;
  /** Round trips of the last {@link SAMPLES} answered calls, in ms; absent before the first. */
  p50?: number;
  p99?: number;
}

export interface TeapotStatus {
  name: string;
  balance: string;
  members: MemberStatus[];
  steps: string[];
  routes: string[];
}

export interface MeshStatus {
  /** Teacup side: each configured teapot entry. */
  teapots: TeapotStatus[];
  /** Teacup side: tokens served 503 because no connected teapot exports them (#96). */
  degraded: string[];
  /** Teapot side: open control connections per teacup identity (`shared` for the one-secret form). */
  teacups: Record<string, number>;
}

/** A teapot entry as the status page reads it: its config, its joined links, and every url it knows. */
export interface PoolView {
  name: string;
  balance: string;
  urls: string[];
  linkOf(url: string): AppLink | undefined;
}

// ponytail: a fixed window per member; a histogram if anyone needs percentiles over a longer span.
const SAMPLES = 256;

function percentile(sorted: number[], p: number): number {
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! * 10) / 10;
}

/**
 * Starts listening on `bus` for what the page shows that no state holds: the latency of answered
 * calls per member url (teacup), and the teacups connected by identity (teapot).
 */
export function watchMesh(bus: Bus) {
  const latency = new Map<string, number[]>();
  const teacups: Record<string, number> = {};

  bus.on('mesh:rpc', (e) => {
    if (typeof e.url !== 'string' || typeof e.durationMs !== 'number') return;
    const window = latency.get(e.url) ?? latency.set(e.url, []).get(e.url)!;
    window.push(e.durationMs);
    if (window.length > SAMPLES) window.shift();
  });

  const count = (delta: number) => (e: { name?: string; scope?: string }) => {
    if (e.name !== 'teapot') return;
    const who = e.scope ?? 'shared';
    teacups[who] = (teacups[who] ?? 0) + delta;
    if (teacups[who]! <= 0) delete teacups[who];
  };

  bus.on('mesh:connect', count(1));
  bus.on('mesh:disconnect', count(-1));

  const member = (url: string, link: AppLink | undefined): MemberStatus => {
    const window = latency.get(url);
    const sorted = window?.length ? [...window].sort((a, b) => a - b) : undefined;
    return {
      url,
      up: link?.up() ?? false,
      inflight: link?.inflight() ?? 0,
      ...(sorted && { p50: percentile(sorted, 50), p99: percentile(sorted, 99) }),
    };
  };

  return {
    status(pools: PoolView[], degraded: string[]): MeshStatus {
      return {
        teapots: pools.map((pool) => {
          const exporter = pool.urls.map(pool.linkOf).find((link) => link);
          return {
            name: pool.name,
            balance: pool.balance,
            members: pool.urls.map((url) => member(url, pool.linkOf(url))),
            steps: exporter ? [...exporter.manifest.steps] : [],
            routes: exporter ? exporter.manifest.routes.map((r) => `${r.method} ${r.pattern}`) : [],
          };
        }),
        degraded,
        teacups: { ...teacups },
      };
    },
  };
}

const escape = (s: unknown) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function teapotHtml(t: TeapotStatus): string {
  const rows = t.members
    .map(
      (m) =>
        `<tr><td>${escape(m.url)}</td><td class="${m.up ? 'up' : 'down'}">${m.up ? 'up' : 'down'}</td>` +
        `<td>${m.inflight}</td><td>${m.p50 ?? '—'}</td><td>${m.p99 ?? '—'}</td></tr>`,
    )
    .join('');
  return (
    `<h2>${escape(t.name)} <small>${escape(t.balance)}</small></h2>` +
    `<table><tr><th>member</th><th>link</th><th>in flight</th><th>p50 ms</th><th>p99 ms</th></tr>${rows}</table>` +
    `<p><b>steps</b> ${escape(t.steps.join(', ') || '—')}<br><b>routes</b> ${escape(t.routes.join(', ') || '—')}</p>`
  );
}

export function statusHtml(s: MeshStatus): string {
  const teacups = Object.entries(s.teacups)
    .map(([who, n]) => `<li>${escape(who)} × ${n}</li>`)
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>green-tea mesh</title>
<style>body{font:13px/1.5 ui-monospace,Menlo,monospace;margin:20px;color:#1c2128}table{border-collapse:collapse}
td,th{border:1px solid #d0d7de;padding:3px 8px;text-align:left}.up{color:#1a7f37}.down{color:#cf222e}small{color:#57606a}
@media (prefers-color-scheme: dark){body{background:#0d1117;color:#e6edf3}td,th{border-color:#30363d}}</style></head><body>
<h1>Mesh status</h1>
${s.teapots.map(teapotHtml).join('') || '<p>No teapots configured.</p>'}
<h2>Degraded tokens</h2><p>${escape(s.degraded.join(', ') || 'none')}</p>
<h2>Connected teacups</h2>${teacups ? `<ul>${teacups}</ul>` : '<p>none</p>'}
</body></html>`;
}

/** What the dev status page reads from the teacup's teapots (#109). */
export interface MeshView {
  pools: () => PoolView[];
  degraded: () => string[];
}

/**
 * The status page for an app: no routes and no listener when `mesh.status` is off. When on, listening
 * starts at once, before any link connects, and `show` hands it the teacup's teapots once spliced.
 */
export function meshStatusPage(mesh: { status?: boolean } | undefined, bus: Bus) {
  let view: MeshView | undefined;

  const show = (next: MeshView) => {
    view = next;
  };

  if (!mesh?.status) return { show, routes: [] as RouteDef[] };
  const watch = watchMesh(bus);

  return { show, routes: [meshStatusRoute(() => watch.status(view?.pools() ?? [], view?.degraded() ?? []))] };
}

export const MESH_STATUS_PATH = '/__mesh__/status';

/** The `GET /__mesh__/status` route over `status`. */
export function meshStatusRoute(status: () => MeshStatus): RouteDef {
  return {
    method: 'GET',
    pattern: MESH_STATUS_PATH,
    transport: 'buffer',
    handler: async (req) => {
      const s = status();
      return String(req.headers['accept'] ?? '').includes('application/json')
        ? { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(s) }
        : { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: statusHtml(s) };
    },
  };
}
