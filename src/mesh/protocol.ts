/**
 * Version of the mesh wire protocol. Peers are separate processes on separate deploy
 * cadences — possibly on different runtimes — so the frame shapes are a contract between
 * green-tea versions, not an internal detail. Peers refuse each other on mismatch rather
 * than misparsing downstream.
 *
 * **This is a compatibility boundary, not a changelog.** Bump it only when a peer running the
 * old version would *misparse a frame or misbehave silently*:
 *
 * - removing or renaming a field, or changing its type or meaning;
 * - adding a **required** field;
 * - adding a frame type that expects an answer — an old peer cannot decode it, drops it as
 *   undecodable, and the sender waits for a reply that will never come.
 *
 * Adding an **optional** field is not one of those: `decode` validates only the fields a frame
 * type requires and passes extras through untouched, so an old peer ignores what it does not
 * know and keeps answering. That is degraded, not broken, and does not earn a bump.
 *
 * Bumping per change would make the number mean "work happened" rather than "we are
 * incompatible", which is the one thing it is here to say.
 *
 * **One exception has been taken, and its terms are the point.** The manifest's `scopes` field was
 * renamed to `steps` at v1 — a rename, which the first rule above would otherwise cover — without a
 * bump. It was allowed because there is no deployed pair the rename could split: mesh is experimental,
 * every app using it is gated behind `experimental: true`, and both peers ship out of this one
 * repo, so a teacup and a teapot are always on the same version. Each of those three has to hold
 * for the exception to; the first mesh release that drops `experimental` retires it, and a rename
 * after that earns a bump like any other.
 *
 * **The owner extended that exception on 2026-11-24.** While mesh is experimental, new
 * frames enter v1 without a bump or negotiation. Teacup and teapot must run the same core version.
 */
export const MESH_PROTOCOL_VERSION = 1;

/**
 * Serialized request context sent across the mesh for a scope or route RPC.
 *
 * `correlation` and `url` are optional by protocol, not by intent: a teapot running an older
 * green-tea simply ignores them, which costs the correlation of that hop and nothing else.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface RequestEnvelope {
  method: string;
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  /** The requested URL, so a teapot's handler sees the same path its caller did. */
  url?: string;
  /**
   * The caller's request identity, so a request that crosses the mesh keeps one id end to end.
   * Without it every hop opens a new investigation, in the one place a distributed trace is
   * the whole point.
   */
  correlation?: { requestId?: string; traceId?: string };
}

/**
 * Manifest entry for an exported route.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface RouteEntry {
  method: string;
  pattern: string;
  /** Omitted for buffered routes. */
  transport?: 'sse' | 'ndjson' | 'negotiate';
}

/**
 * A mesh server's advertised steps and routes.
 *
 * Steps only: a provider's value is the object it builds, which cannot cross a JSON wire, so
 * exporting one is refused at boot (`collectProviders`). Every entry here is request-scope and
 * lazy — the token exists in the teacup's graph, and running it is an RPC.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export interface Manifest {
  steps: string[];
  routes: RouteEntry[];
  /** The exported steps that are guards. Omitted when there are none. */
  guards?: string[];
}

/**
 * Discriminated union of every message on the mesh wire. The handshake frames carry `v`.
 *
 * `ping`/`pong` are application frames rather than WebSocket protocol pings on purpose: the `ws`
 * package exposes `ws.ping()`, but the platform `WebSocket` that Deno and Bun provide does not,
 * so a protocol-level heartbeat could not work on every runtime mesh claims to support.
 *
 * @experimental Part of the mesh, which needs `createApp({ experimental: true })`: outside the
 * API freeze, so it may change in any release.
 */
export type Frame =
  | { type: 'hello'; v: number; secret: string }
  | {
      type: 'manifest';
      v: number;
      steps: string[];
      routes: RouteEntry[];
      guards?: string[];
      /** The teapot's `maxInflightPerPeer`, so the teacup holds the calls past it instead of sending them. */
      maxInflight?: number;
    }
  | { type: 'rpc-req'; id: string; kind: 'scope' | 'route'; name: string; ctx: RequestEnvelope }
  | { type: 'rpc-res'; id: string; ok: true; result: unknown }
  | { type: 'rpc-res'; id: string; ok: true; stream: true }
  | { type: 'rpc-res'; id: string; ok: false; error: { message: string; status?: number } }
  | { type: 'cancel'; id: string }
  | { type: 'rpc-credit'; id: string }
  | { type: 'rpc-chunk'; id: string; data?: unknown; sse?: { id?: string; event?: string; retry?: number } }
  | { type: 'rpc-end'; id: string; error?: string }
  | { type: 'ping' }
  | { type: 'pong' };

const isString = (value: unknown): value is string => typeof value === 'string';
const isNumber = (value: unknown): boolean => typeof value === 'number';
const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null;

/** A manifest route entry: both fields reach `compilePattern`, so both must really be strings. */
function isRouteEntry(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { method, pattern, transport } = value as RouteEntry;
  return (
    isString(method) &&
    isString(pattern) &&
    (transport === undefined || transport === 'sse' || transport === 'ndjson' || transport === 'negotiate')
  );
}

/** Rejects a frame whose fields don't match its `type` tag. `bad` always throws. */
type ShapeCheck = (frame: Record<string, unknown>, bad: (why: string) => never) => void;

const checkId: ShapeCheck = (frame, bad) => {
  if (!isString(frame.id)) bad('id must be a string');
};

const isSseField = (value: unknown): boolean => value === undefined || (isString(value) && !/[\r\n\0]/.test(value));

function isSseFields(value: unknown): boolean {
  if (!isObject(value) || Array.isArray(value)) return false;
  const { id, event, retry } = value as NonNullable<Extract<Frame, { type: 'rpc-chunk' }>['sse']>;
  return isSseField(id) && isSseField(event) && (retry === undefined || Number.isInteger(retry));
}

/**
 * Field checks per frame type. `decode` is the mesh's trust boundary: past it, frames are fed
 * straight to the scope/route resolvers, so a bad shape must die here rather than surface as a
 * confusing failure downstream. A new frame type must add a row — the compiler fails until it does.
 */
const SHAPE: Record<Frame['type'], ShapeCheck> = {
  hello: (frame, bad) => {
    if (!isNumber(frame.v)) bad('missing protocol version');
    if (!isString(frame.secret)) bad('secret must be a string');
  },
  manifest: (frame, bad) => {
    if (!isNumber(frame.v)) bad('missing protocol version');
    if (!Array.isArray(frame.steps) || !Array.isArray(frame.routes)) bad('steps and routes must be arrays');
    // Array.isArray above already guarantees this, but TS does not carry that narrowing through a
    // `never`-typed callback parameter — the cast is safe, not a bypass.
    if (!(frame.steps as unknown[]).every(isString)) bad('every step must be a string');
    if (frame.guards !== undefined && !(Array.isArray(frame.guards) && frame.guards.every(isString)))
      bad('guards must be an array of strings');
    if (frame.maxInflight !== undefined && !(Number.isInteger(frame.maxInflight) && (frame.maxInflight as number) > 0))
      bad('maxInflight must be a positive integer');
    // Checked for the same reason steps are: past `decode` a route entry goes straight to
    // `compilePattern`, where a non-string `pattern` dies as a boot `TypeError` about a peer's
    // frame — a failure that reads like a green-tea bug rather than a malformed manifest.
    if (!(frame.routes as unknown[]).every(isRouteEntry))
      bad('every route must have a string method and pattern and a supported transport');
  },
  'rpc-req': (frame, bad) => {
    if (!isString(frame.id)) bad('id must be a string');
    if (frame.kind !== 'scope' && frame.kind !== 'route') bad("kind must be 'scope' or 'route'");
    if (!isString(frame.name)) bad('name must be a string');
    if (!isObject(frame.ctx)) bad('ctx must be an object');
  },
  'rpc-res': (frame, bad) => {
    if (!isString(frame.id)) bad('id must be a string');
    if (typeof frame.ok !== 'boolean') bad('ok must be a boolean');
    if (frame.ok === false && !isObject(frame.error)) bad('error must be an object when ok is false');
    if (frame.stream !== undefined && (frame.stream !== true || frame.ok !== true))
      bad('stream must mark a successful response');
  },
  cancel: checkId,
  'rpc-credit': checkId,
  'rpc-chunk': (frame, bad) => {
    checkId(frame, bad);
    if (frame.sse !== undefined && !isSseFields(frame.sse)) bad('invalid SSE fields');
  },
  'rpc-end': (frame, bad) => {
    checkId(frame, bad);
    if (frame.error !== undefined && !isString(frame.error)) bad('error must be a string');
  },
  ping: () => {
    /* the tag is the whole frame */
  },
  pong: () => {
    /* the tag is the whole frame */
  },
};

/** How much of a value the transport check walks before it stops looking. */
const TRANSPORT_SCAN_BUDGET = 10_000;

/** Names what a value is, for an error a reader can act on: `Pool`, `Map`, `Date`, `function`. */
function describe(value: unknown): string {
  if (typeof value === 'function') return 'a function';
  const name = (value as object).constructor?.name;

  return name ? `a ${name} instance` : 'an object with no prototype';
}

/**
 * Find the first part of `value` that cannot survive the wire, or `undefined` if all of it can.
 *
 * The wire is JSON, so the mesh transports **data, never behaviour**. Before this check, exporting a
 * value with methods — a connection pool, a client, a `Map` — serialized to `{}` and arrived looking
 * alive: truthy, an object, and missing every method. The failure then surfaced as
 * `db.query is not a function` at the call site, arbitrarily far from the export that caused it.
 *
 * The rule is an allowlist rather than a denylist, on purpose. `Date` is refused too: it would
 * arrive as a string, which is not the type the caller declared and is the same silent difference
 * in a smaller costume.
 *
 * Bounded by a node budget so a large legitimate payload is never turned into an error by the cost
 * of checking it — past the budget the value is assumed fine, since the shapes this catches are
 * structural and show up immediately.
 */
export function untransportable(value: unknown, path = 'result'): Offender | undefined {
  return walk(value, path, { left: TRANSPORT_SCAN_BUDGET });
}

/** What could not cross, and where it sat in the value. */
type Offender = { path: string; what: string };

/** Remaining nodes the scan may visit, shared across the whole walk. */
type Budget = { left: number };

/** Values JSON cannot represent at all, whatever they are nested in. */
function isBehaviour(kind: string): boolean {
  return kind === 'function' || kind === 'symbol' || kind === 'bigint';
}

/**
 * Whether a container survives the round trip as itself: a plain object or a null-prototype bag.
 * Anything else is a class instance whose identity JSON discards — `Pool`, `Map`, `Set`, `Date`.
 */
function isPlainContainer(node: object): boolean {
  const proto = Object.getPrototypeOf(node);

  return proto === Object.prototype || proto === null;
}

/** Walk labelled children in order, returning the first offender. */
function walkEntries(entries: Array<[string, unknown]>, budget: Budget): Offender | undefined {
  for (const [at, item] of entries) {
    const found = walk(item, at, budget);

    if (found) return found;
  }

  return undefined;
}

/** One node of the scan: reject behaviour and class instances, otherwise descend. */
function walk(node: unknown, at: string, budget: Budget): Offender | undefined {
  if (budget.left-- <= 0 || node === null) return undefined;
  const kind = typeof node;

  if (isBehaviour(kind)) return { path: at, what: describe(node) };
  if (kind !== 'object') return undefined;

  if (Array.isArray(node)) {
    return walkEntries(
      node.map((item, index) => [`${at}[${index}]`, item] as [string, unknown]),
      budget,
    );
  }

  if (!isPlainContainer(node as object)) return { path: at, what: describe(node) };

  return walkEntries(
    Object.entries(node as Record<string, unknown>).map(([key, item]) => [`${at}.${key}`, item] as [string, unknown]),
    budget,
  );
}

/** Serialize a frame to a JSON wire string. */
export function encode(frame: Frame): string {
  return JSON.stringify(frame);
}

/** Parse a wire string into a frame, throwing if the `type` tag is unknown or the shape is malformed. */
export function decode(json: string): Frame {
  const parsed = JSON.parse(json) as Record<string, unknown>;
  const type = parsed.type;
  // own-property check, not a bare lookup: `type` is peer-controlled, and SHAPE['constructor']
  // would otherwise resolve up the prototype chain to a truthy non-check.
  const known = isString(type) && Object.prototype.hasOwnProperty.call(SHAPE, type);
  const check = known ? SHAPE[type as Frame['type']] : undefined;

  if (!check) throw new Error(`unknown frame type: ${String(type)}`);

  check(parsed, (why) => {
    throw new Error(`malformed ${String(type)} frame: ${why}`);
  });

  return parsed as unknown as Frame;
}
