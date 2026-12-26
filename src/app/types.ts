import type http from 'http';
import type { Bus } from '../bus';
import type { Logger } from '../logger';
import type { TeardownFn } from '../lifecycle';
import type { GraphNode } from '../graph';
import type { GraphView } from '../graph-viz';
import type { HttpMethod, Transport } from '../metadata';
import type { ArgSpec } from '../params';
import type { OpenApiDoc, OpenApiInfo } from '../openapi';
import type { WsRequest, WsSocket } from '../http/ws-core';
import { JsonTransformer } from '../transformers';

/** One entry in an {@link App.inspect} listing: a provider, step or handler and where it came from. */
export interface InspectLine {
  name: string;
  kind: 'provider' | 'step' | 'handler';
  origin: string;
}

/** A node in an {@link Explain} chain, annotated with the keys it needs and provides. */
export interface ExplainNode {
  name: string;
  kind: 'provider' | 'step' | 'handler';
  origin: string;
  needs: string[];
  provides: string[];
}

/** A full route explanation: its match criteria and the ordered provider/step/handler chain. */
export interface Explain {
  pattern: string;
  method: HttpMethod;
  transport: Transport;
  chain: ExplainNode[];
}

/** A running application instance with lifecycle, introspection and graph-export methods. */
export interface App {
  listen(port: number): Promise<http.Server>;
  /**
   * Drains in-flight work, closes the server and mesh links, then runs teardown, all within
   * `timeoutMs` (default `shutdownTimeoutMs`, else 10s).
   *
   * With `createApp({ health })` on, `/__ready__` answers `503 {"status":"draining"}` from the first
   * line of this call, and the listener stays open for `health.drainDelayMs` before draining starts.
   * That window is part of `timeoutMs`. On Deno and Bun the same happens in the `close()` that
   * `serveDeno()`/`serveBun()` return.
   */
  close(options?: { timeoutMs?: number }): Promise<void>;
  /**
   * Wires `SIGINT`/`SIGTERM` to `closer` and returns a close that also unregisters them — or
   * returns `closer` untouched when `createApp({ handleSignals })` was not set.
   *
   * `listen()`, `serveDeno()` and `serveBun()` each call this with the closer that actually drains
   * their server, which is why the option is declared once on `createApp` and works on all three.
   * Call it yourself only if you serve the app some other way.
   */
  handleSignals<T extends (options?: { timeoutMs?: number }) => Promise<void>>(closer: T): T;
  /**
   * Resolves the dependency graph, then returns. For a mesh app that means connecting to its
   * teapots and splicing their scopes in — a mesh graph is not knowable without asking. For every
   * other app it is a no-op, so code holding an `App` can `await app.ready()` before
   * `inspect()`/`graph()`/`explain()` without caring which kind it was handed.
   *
   * Deliberately *not* a full boot: it does not run provider factories. Resolving the graph and
   * being ready to serve are different things, and drawing a diagram should not open your
   * database connections. Serving (`fetch`/`upgrade`/`listen`) boots the providers as well, and
   * shares this same memoized step — calling both never resolves the graph twice.
   */
  ready(): Promise<void>;
  /**
   * Boots the providers now, instead of on the first request.
   *
   * The three serving helpers call it for you: `listen()` before it accepts a connection,
   * `serveDeno()` and `serveBun()` before they bind. Calling it by hand is for the paths that have
   * no startup of their own — `app.fetch` and `app.upgrade` driven by your own server, where a
   * provider that throws fails *every* request, answered by the runtime with a 500 that never
   * reaches `onError`, because the boot memo keeps the rejection. Calling this first turns that into
   * a startup failure, which is where a bad key or an unreachable database belongs.
   *
   * Idempotent, and shares its memo with `listen()` and `fetch()`: calling both boots once. Unlike
   * `ready()`, it does run provider factories.
   *
   * On workerd there is no startup outside a request, so calling it moves nothing.
   */
  boot(): Promise<void>;
  /** Web-Standards handler: run a Fetch API Request through the graph and return a Response (Node/Deno/Bun/edge). WS not included. */
  fetch(request: Request): Promise<Response>;
  /** Run a WebSocket upgrade through the graph using an adapter-provided socket (Deno/Bun/edge). Node uses its own listener path. */
  upgrade(request: WsRequest, socket: WsSocket): Promise<void>;
  inspect(routePath: string): InspectLine[];
  graph(): GraphView;
  toMermaid(): string;
  toDOT(): string;
  explain(routePath: string): Explain;
  /** Generate a structural OpenAPI 3.1 document from the registered routes. */
  openapi(info?: OpenApiInfo): OpenApiDoc;
  /** Names of optional providers that failed to boot and are running degraded (empty until {@link App.listen}). */
  degraded(): string[];
  bus: Bus;
  /**
   * Where framework diagnostics are written — the one passed to `createApp({ logger })`, or the
   * default. Exposed so the Deno and Bun adapters report through the application's logger rather
   * than reaching past it to `console`, and so a plugin or a test can read what core would write.
   */
  logger: Logger;
}

/** Internal per-route plan: match criteria, its resolved provider/step closure, and the compiled handler. */
export interface RoutePlan {
  pattern: string;
  method: HttpMethod;
  transport: Transport;
  origin: string;
  declaration: string;
  providers: GraphNode[];
  steps: GraphNode[];
  handlerName: string;
  needs: string[];
  run: (ctx: any) => Promise<unknown>;
  transformer: typeof JsonTransformer;
  duplicates?: 'array' | 'last';
  maxBodyBytes?: number;
  maxParts?: number;
  args: ArgSpec[];
}

/**
 * Mesh networking options: a secret to gate this node's exports and/or remote teapots to connect to.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface MeshConfig {
  /** Teapot side: the one secret every teacup shares. Such a teacup has no identity; see `secrets`. */
  secret?: string;
  /**
   * Teapot side, instead of `secret`: one secret per teacup, keyed by its id (#101). The teacup sends
   * its secret as before, and the teapot knows who it is from which one matched: the id is `scope` on
   * the teapot's `mesh:connect`, `mesh:disconnect` and `mesh:rpc:error`.
   *
   * An array accepts every secret in it, which is how a secret rotates without downtime: add the
   * new one, move the teacup over, then drop the old one. Two teacups may not share a secret, and an
   * empty secret or list fails the boot.
   */
  secrets?: Record<string, string | string[]>;
  /**
   * Teacup side: the teapots to connect to. `tls` is for a `wss://` teapot that requires a client
   * certificate (mutual TLS, #102): `cert` and `key` are this teacup's, PEM, and `ca` the
   * authority that signed the teapot's own certificate when the runtime would not trust it.
   * `ca` alone trusts a private teapot without presenting a certificate.
   *
   * mTLS decides *which* teacups may open the connection; the teapot does not read an identity
   * from the certificate (Bun exposes none), so identity stays `mesh.secrets`. The teapot side is
   * `createApp({ tls: { key, cert, ca, requestCert: true, rejectUnauthorized: true } })` served with
   * `app.listen()`, on Node, Deno and Bun alike. `serveDeno` cannot require a client certificate.
   * `TlsOptions` is frozen until stable and does not declare `requestCert` or `rejectUnauthorized`;
   * `listen()` passes them to `node:https` as given, so write the object `as TlsOptions` for now.
   * The client goes through the `ws` peer dependency, on every runtime, so it must be installed.
   *
   * `urls` instead of `url` makes the entry a pool (#103): one logical teapot served by several
   * members, which must all export the same steps and routes. Each call goes to the next member that
   * is connected, round robin; a member that is down is skipped. `name` labels the teapot in logs
   * and `mesh:*` events, and defaults to the first url. Every member shares `secret` and `tls`.
   *
   * `discover` instead finds the members in DNS: its host is resolved to one member per address
   * (A/AAAA, such as a Kubernetes headless service), with the url's scheme, port and path, and
   * resolved again every `discoveryIntervalMs`. With `tls`, the certificate is checked against
   * the host the url names. `balance` picks the member for each call: `'round-robin'` (default)
   * or `'least-inflight'`, the member with the fewest calls waiting. A GET or HEAD route whose
   * member dropped mid-call is retried once on another member; nothing else is retried.
   */
  teapots?: Array<{
    name?: string;
    url?: string;
    urls?: string[];
    discover?: string;
    balance?: 'round-robin' | 'least-inflight';
    secret: string;
    tls?: {
      cert?: string | Uint8Array;
      key?: string | Uint8Array;
      ca?: string | Uint8Array | Array<string | Uint8Array>;
    };
  }>;
  /**
   * Dev only: serve `GET /__mesh__/status` (#109), like `devGraph` serves `/__graph__`. It shows each
   * teapot entry with its members (link up or down, calls in flight, p50/p99 of the last 256 answered
   * calls), the steps and routes it exports, the tokens served degraded, and on a teapot the connected
   * teacups by identity. HTML, or JSON with `Accept: application/json`. It exposes the mesh's
   * topology unauthenticated, so leave it off in production; `mesh:*` events are what to collect there.
   */
  status?: boolean;
  /** How often a `discover` entry is resolved again (default: 30s). */
  discoveryIntervalMs?: number;
  /** How long an RPC may wait for its teapot before failing with 504 (default: 30s). */
  timeoutMs?: number;
  /**
   * Teapot side: how many RPCs one connected teacup may have running at once (default: 256), so a
   * slow step does not let one peer pile up unbounded work. Counted per connection. The teapot
   * announces it, and the teacup holds the calls past it, in order, until one finishes. The wait
   * counts against `timeoutMs`. A call that gets no slot in that time answers `503` with
   * `retry-after`; so does one that finds four calls per slot already waiting, or every slot held
   * by an open stream. A route whose remote steps do not need each other takes a slot for each.
   */
  maxInflightPerPeer?: number;
  /**
   * Gap between heartbeat pings to each teapot (default: 15s). Two unanswered rounds close the
   * link, so a half-open connection surfaces as an immediate 503 instead of every request paying
   * `timeoutMs` first. Lower it to notice a dead teapot sooner, at the cost of more chatter.
   */
  heartbeatMs?: number;
  /**
   * Reconnect to a teapot after its link drops (default: on). A dropped link used to stay dead for
   * the life of the process, which meant deploying a teapot forced a restart of every teacup.
   *
   * `false` restores that fail-once behaviour. An object tunes the backoff, which doubles from
   * `initialDelayMs` (500ms) up to `maxDelayMs` (30s) with jitter, so teacups that went down
   * together do not come back in lockstep.
   *
   * It also decides what a dropped teapot's routes do (D15). While a link is reconnecting its routes
   * stay in the table and answer `503` with `retry-after`, and `Allow` keeps them. A link that gives
   * up for good — dropped with `reconnect: false`, or refused permanently (a wrong secret, a
   * protocol mismatch) while reconnecting — has its routes removed: they answer `404` and leave
   * `Allow`. Each change emits `mesh:routes` with `{ url, added, removed }`. A teapot that missed
   * `bootTimeoutMs` is retried in the background with this backoff, unless it is `false`.
   */
  reconnect?: boolean | { initialDelayMs?: number; maxDelayMs?: number };
  /**
   * What to do when a returning teapot's manifest no longer exports something the graph was
   * validated against at boot (default: `'refuse'`).
   *
   * `'refuse'` hangs up on that session and keeps retrying — a partial deploy may still restore it.
   * Serving against a manifest that no longer backs the graph would surface as a 500 that looks
   * like application code.
   *
   * `'reconcile'` (#106) takes the manifest as it is, which is what a rolling deploy of a pool
   * needs: members may export different steps and routes, at boot and after it, and each step and
   * route is sent only to the members that export it. A step no member exports answers 503 until one
   * does; a route no member exports answers 404. The graph stays as boot built it, so a step that
   * appears only after boot is not added.
   *
   * Under `'refuse'` only steps count. Routes are not part of the graph, so a returning teapot's routes replace its
   * old ones: a route it added is served, one it dropped answers `404` (D15).
   */
  onManifestChange?: 'refuse' | 'reconcile';
  /**
   * How long boot keeps trying to reach a teapot before giving up on it (default: `timeoutMs`,
   * so 30s). Attempts use the same backoff as reconnection.
   *
   * A teapot that is merely slow to start — a container scheduled a moment later, a network that
   * has not settled — should not fail a deploy, and this is the grace for that. When the deadline
   * passes the teacup warns and starts anyway: every export is a step or a proxied route, so
   * nothing needed that link resolved by boot.
   *
   * A teapot that never connected sent no manifest, so its routes are not registered: they 404
   * rather than 503. A token a local node needs that nothing provides is served **degraded**
   * instead (#96): a request-scope step that answers `503` with `retry-after`, announced once by a
   * warn and a `mesh:degraded` event. With every teapot connected an unknown token still fails the
   * boot, so a typo stays a boot error. A permanent refusal — a wrong secret, a protocol mismatch —
   * fails at once without spending the grace.
   *
   * After boot, such a teapot keeps being retried in the background with the `reconnect` backoff
   * (not with `reconnect: false`, and then a degraded token sends no `retry-after`). When it
   * connects, its routes are served and the degraded tokens it exports serve again
   * (`mesh:restored`); its other steps are not added, because the graph was fixed at boot (D15).
   *
   * `0` means one attempt and no grace. That is the attempt count boot used to have, and nothing
   * more: exhausting it no longer fails the boot, so a single unreachable teapot still warns and
   * starts.
   */
  bootTimeoutMs?: number;
  /**
   * Allow `ws://` teapots that are not on this machine (default: `false`). The handshake sends the
   * teapot's secret verbatim, so without this `createApp` refuses a cleartext link off loopback. Set
   * it only when the network already encrypts the link, for example a service mesh with mutual TLS;
   * each such teapot is still logged as a warning.
   */
  allowInsecure?: boolean;
}

/**
 * Lifecycle participation for an application that does not want to be a plugin.
 *
 * Every method is optional, and the shape is an object rather than a single callback so later
 * stages (`onBoot`, `onReady`) can be added without a breaking change. Only `onShutdown` exists.
 */
export interface Hooks {
  /** Run before the app closes. Awaited, bounded by `close()`'s deadline, failures logged. */
  onShutdown?: TeardownFn;
}
