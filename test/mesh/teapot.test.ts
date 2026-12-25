import { describe, it, expect, vi } from 'vitest';
import { buildManifest, createAppMeshControl, createMeshControl } from '../../src/mesh/teapot';
import { encode, decode, MESH_PROTOCOL_VERSION } from '../../src/mesh/protocol';
import { channel } from '../../src/channel';
import { MESH_SEND_READY, sendWhenDrained, trySendFrame, type MeshDrainSocket, type WsSocket } from '../../src/http/ws-core';
import { Unauthorized } from '../../src/signals';

const V = MESH_PROTOCOL_VERSION;

/** Lets the control loop drain: it consumes `inbound` asynchronously and does not await RPCs. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * A fake neutral WsSocket — the same capability `nodeSocket` builds on Node and `app.upgrade`
 * hands over on Deno/Bun. `close` also ends `inbound`, mirroring a real socket's close.
 */
const fakeSocket = () => {
  const inbound = channel<unknown>();
  const ac = new AbortController();
  const sent: any[] = [];
  const close = vi.fn((_code?: number, _reason?: string) => {
    inbound.close();
    ac.abort();
  });
  const socket: WsSocket = {
    inbound,
    abort: ac.signal,
    isOpen: true,
    send: (data: string) => {
      sent.push(decode(data));
    },
    close,
    terminate: () => ac.abort(),
  };

  /** Deliver a frame the way a peer would, then let the loop process it. */
  const deliver = async (frame: unknown) => {
    inbound.push(encode(frame as never));
    await settle();
  };

  return { socket, sent, close, deliver, inbound };
};

describe('buildManifest', () => {
  it('builds a manifest from step tokens and routes', () => {
    expect(buildManifest({ steps: ['auth'], routes: [{ method: 'GET', pattern: '/u/:id' }] })).toEqual({
      steps: ['auth'],
      routes: [{ method: 'GET', pattern: '/u/:id' }],
    });
  });
});

it('sends immediately on a writable control socket without overtaking a queued frame', async () => {
  const { socket } = fakeSocket();
  const send = vi.fn();
  let writable = true;
  let drain!: () => void;
  const blocked = new Promise<void>((resolve) => { drain = resolve; });
  const controlSocket: MeshDrainSocket = {
    ...socket,
    send,
    drained: () => blocked,
    [MESH_SEND_READY]: () => writable,
  };

  const identity = (frame: string) => frame;
  expect(trySendFrame(controlSocket, 'first', identity)).toBe(true);
  expect(send.mock.calls).toEqual([['first']]);

  writable = false;
  const second = sendWhenDrained(controlSocket, () => 'second');
  writable = true;
  expect(trySendFrame(controlSocket, 'third', identity)).toBe(false);
  const third = sendWhenDrained(controlSocket, () => 'third');
  expect(send.mock.calls).toEqual([['first']]);
  drain();
  await Promise.all([second, third]);
  const fourth = sendWhenDrained(controlSocket, () => 'fourth');
  expect(send.mock.calls).toEqual([['first'], ['second'], ['third'], ['fourth']]);
  await fourth;
});

describe('createMeshControl', () => {
  const manifest = buildManifest({
    steps: ['config', 'auth'],
    routes: [{ method: 'GET', pattern: '/u/:id' }],
  });
  const make = (over: Partial<Parameters<typeof createMeshControl>[0]> = {}) =>
    createMeshControl({
      secret: 'good',
      manifest,
      resolveScope: async (name) => ({ resolved: name }),
      resolveRoute: async () => ({ status: 200, headers: {}, body: 'route-body' }),
      ...over,
    });

  it('exposes the reserved control path', () => {
    expect(make().path).toBe('/__mesh__/control');
  });

  it('rejects a bad secret and closes', async () => {
    const t = fakeSocket();
    make().handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'wrong' });
    expect(t.close).toHaveBeenCalledWith(1008);
    expect(t.sent).toEqual([]);
  });

  it('answers a good hello with the manifest, stamped with the protocol version', async () => {
    const t = fakeSocket();
    make().handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    expect(t.sent[0]).toMatchObject({ type: 'manifest', v: V, steps: manifest.steps });
  });

  it('rejects a version-skewed peer before checking its secret, naming both versions', async () => {
    const t = fakeSocket();
    make().handle(t.socket);
    // correct secret, wrong protocol: must still be refused — and not as an auth failure
    await t.deliver({ type: 'hello', v: V + 1, secret: 'good' });
    expect(t.sent).toEqual([]);
    const [code, reason] = t.close.mock.calls[0];
    expect(code).toBe(1008);
    expect(reason).toContain(String(V));
    expect(reason).toContain(String(V + 1));
  });

  it('refuses a version-skewed peer even when its secret is also wrong', async () => {
    const t = fakeSocket();
    make().handle(t.socket);
    await t.deliver({ type: 'hello', v: V + 1, secret: 'wrong' });
    expect(t.sent).toEqual([]);
    expect(t.close).toHaveBeenCalled();
  });

  it('does NOT process rpc before handshake', async () => {
    const t = fakeSocket();
    make().handle(t.socket);
    await t.deliver({ type: 'rpc-req', id: '1', kind: 'scope', name: 'config', ctx: {} });
    expect(t.sent).toEqual([]);
  });

  it('resolves an exported scope after handshake', async () => {
    const t = fakeSocket();
    make().handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    await t.deliver({ type: 'rpc-req', id: '7', kind: 'scope', name: 'config', ctx: {} });
    expect(t.sent.find((f: any) => f.type === 'rpc-res')).toEqual({
      type: 'rpc-res',
      id: '7',
      ok: true,
      result: { resolved: 'config' },
    });
  });

  it('never answers a cancelled RPC, and frees its slot and says so only after settlement', async () => {
    const t = fakeSocket();
    let finish!: (value: unknown) => void;
    const held = new Promise((resolve) => { finish = resolve; });
    const signals: AbortSignal[] = [];
    const running = make({
      maxInflightPerPeer: 1,
      resolveScope: async (name, _env, signal) => {
        signals.push(signal);
        return name === 'config' ? held : 'ok';
      },
    }).handle(t.socket);
    try {
      await t.deliver({ type: 'hello', v: V, secret: 'good' });
      await t.deliver({ type: 'rpc-req', id: 'held', kind: 'scope', name: 'config', ctx: {} });
      await t.deliver({ type: 'cancel', id: 'held' });
      expect(signals[0].aborted).toBe(true);
      await t.deliver({ type: 'rpc-req', id: 'over', kind: 'scope', name: 'auth', ctx: {} });
      expect(t.sent[1]).toMatchObject({ type: 'rpc-res', id: 'over', error: { status: 503 } });
      expect(signals).toHaveLength(1);

      finish('finished');
      await settle();
      await t.deliver({ type: 'rpc-req', id: 'next', kind: 'scope', name: 'auth', ctx: {} });
      expect(t.sent[2]).toEqual({ type: 'rpc-end', id: 'held' });
      expect(t.sent[3]).toMatchObject({ type: 'rpc-res', id: 'next', ok: true });
      expect(t.sent).toHaveLength(4);
    } finally {
      finish(undefined);
      t.close();
      await running;
    }
  });

  it('creates the signal only when read, including after its RPC has already been cancelled', async () => {
    const t = fakeSocket();
    let readLate!: () => void;
    const resume = new Promise<void>((resolve) => { readLate = resolve; });
    let lateSignal: AbortSignal | undefined;
    const running = createAppMeshControl({
      secret: 'good',
      manifest,
      resolveScope: async (name, _env, rpc) => {
        if (name === 'auth') return 'fast';
        await resume;
        lateSignal = rpc.signal;
        return 'late';
      },
      resolveRoute: async () => ({ status: 200, headers: {}, body: '' }),
    }).handle(t.socket);
    const constructed = vi.fn();
    class TrackingController extends AbortController {
      constructor() {
        super();
        constructed();
      }
    }
    vi.stubGlobal('AbortController', TrackingController);
    try {
      await t.deliver({ type: 'hello', v: V, secret: 'good' });
      await t.deliver({ type: 'rpc-req', id: 'fast', kind: 'scope', name: 'auth', ctx: {} });
      await t.deliver({ type: 'rpc-req', id: 'late', kind: 'scope', name: 'config', ctx: {} });
      await t.deliver({ type: 'cancel', id: 'late' });
      expect(constructed).not.toHaveBeenCalled();

      readLate();
      await settle();
      expect(constructed).toHaveBeenCalledTimes(1);
      expect(lateSignal?.aborted).toBe(true);
      expect(lateSignal?.reason).toMatchObject({ status: 499 });
      expect(t.sent.slice(1)).toEqual([
        { type: 'rpc-res', id: 'fast', ok: true, result: 'fast' },
        { type: 'rpc-end', id: 'late' },
      ]);
    } finally {
      vi.unstubAllGlobals();
      readLate();
      t.close();
      await running;
    }
  });

  it('aborts all outstanding RPCs when their peer socket closes', async () => {
    const t = fakeSocket();
    const signals: AbortSignal[] = [];
    const running = make({
      resolveScope: async (_name, _env, signal) => {
        signals.push(signal);
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      },
    }).handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    for (const id of ['one', 'two']) await t.deliver({ type: 'rpc-req', id, kind: 'scope', name: 'auth', ctx: {} });
    t.close();
    await running;
    expect(signals.map((signal) => signal.reason)).toEqual([
      expect.objectContaining({ status: 499, message: 'mesh peer disconnected' }),
      expect.objectContaining({ status: 499, message: 'mesh peer disconnected' }),
    ]);
    expect(t.sent.map((frame) => frame.type)).toEqual(['manifest']);
  });

  it('rejects an unexported scope', async () => {
    const t = fakeSocket();
    make().handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    await t.deliver({ type: 'rpc-req', id: '8', kind: 'scope', name: 'secretsvc', ctx: {} });
    const res: any = t.sent.find((f: any) => f.type === 'rpc-res');
    expect(res.ok).toBe(false);
    expect(res.error.status).toBe(403);
  });

  it('serves an exported route for its exported method', async () => {
    const resolveRoute = vi.fn(async () => ({ status: 200, headers: {}, body: 'ok' }));
    const t = fakeSocket();
    make({ resolveRoute }).handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    await t.deliver({ type: 'rpc-req', id: 'r1', kind: 'route', name: '/u/:id', ctx: { method: 'GET' } });
    expect(t.sent.find((f: any) => f.type === 'rpc-res')).toMatchObject({ id: 'r1', ok: true });
    expect(resolveRoute).toHaveBeenCalledOnce();
  });

  it('refuses another method on an exported pattern without running it', async () => {
    const resolveRoute = vi.fn(async () => ({ status: 200, headers: {}, body: 'ran' }));
    const t = fakeSocket();
    make({ resolveRoute }).handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    for (const method of ['DELETE', 'POST', 'get', undefined]) {
      await t.deliver({ type: 'rpc-req', id: String(method), kind: 'route', name: '/u/:id', ctx: { method } });
    }
    const res = t.sent.filter((f: any) => f.type === 'rpc-res');
    expect(res).toHaveLength(4);
    expect(res.every((f: any) => !f.ok && f.error.status === 403)).toBe(true);
    expect(resolveRoute).not.toHaveBeenCalled();
  });

  it('propagates a thrown HttpError status in the error frame', async () => {
    const t = fakeSocket();
    make({
      resolveScope: async () => {
        throw new Unauthorized('nope');
      },
    }).handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    await t.deliver({ type: 'rpc-req', id: '9', kind: 'scope', name: 'config', ctx: {} });
    const res: any = t.sent.find((f: any) => f.type === 'rpc-res');
    expect(res).toMatchObject({ id: '9', ok: false, error: { message: 'nope', status: 401 } });
  });

  it('masks an internal error message instead of sending it to the teacup (GHSA-gm9h-7577-x57w)', async () => {
    const seen: unknown[] = [];
    const bus = { emit: (e: string, p: { error: unknown }) => e === 'mesh:rpc:error' && seen.push(p.error) } as never;
    const t = fakeSocket();
    make({
      bus,
      resolveScope: async () => {
        throw new Error('pg: password authentication failed for user admin@10.0.0.5');
      },
    }).handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    await t.deliver({ type: 'rpc-req', id: '10', kind: 'scope', name: 'config', ctx: {} });
    const res: any = t.sent.find((f: any) => f.type === 'rpc-res');
    expect(res).toMatchObject({ id: '10', ok: false, error: { message: 'Internal Server Error', status: 500 } });
    // the teapot keeps the real error for its own observers
    expect((seen[0] as Error).message).toMatch(/password authentication failed/);
  });

  it('serves overlapping RPCs concurrently rather than head-of-line blocking', async () => {
    // the loop must not await handleRpc: a slow call would otherwise stall every later one.
    // fast is delivered second but resolves first, which can only happen if they overlap.
    const t = fakeSocket();
    make({
      resolveScope: async (name) => {
        if (name === 'config') await new Promise((r) => setTimeout(r, 30));
        return { resolved: name };
      },
    }).handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    t.inbound.push(encode({ type: 'rpc-req', id: 'slow', kind: 'scope', name: 'config', ctx: {} as never }));
    t.inbound.push(encode({ type: 'rpc-req', id: 'fast', kind: 'scope', name: 'auth', ctx: {} as never }));
    await new Promise((r) => setTimeout(r, 60));

    const ids = t.sent.filter((f: any) => f.type === 'rpc-res').map((f: any) => f.id);
    expect(ids).toEqual(['fast', 'slow']);
  });

  it('holds rpc responses while the peer is backed up and drops cancelled responses (#41, #99)', async () => {
    const t = fakeSocket();
    let open: () => void = () => {};
    let gate: Promise<void> | undefined;
    t.socket.drained = () => gate ?? Promise.resolve();
    make().handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    gate = new Promise<void>((resolve) => (open = resolve));
    await t.deliver({ type: 'rpc-req', id: '1', kind: 'scope', name: 'config', ctx: {} });
    await t.deliver({ type: 'rpc-req', id: '2', kind: 'scope', name: 'secretsvc', ctx: {} });
    await t.deliver({ type: 'rpc-req', id: '3', kind: 'scope', name: 'auth', ctx: {} });
    await t.deliver({ type: 'cancel', id: '3' });
    expect(t.sent.filter((f: any) => f.type === 'rpc-res')).toEqual([]);
    open();
    await settle();
    expect(t.sent.filter((f: any) => f.type === 'rpc-res').map((f: any) => [f.id, f.ok])).toEqual([
      ['1', true],
      ['2', false],
    ]);
  });

  it('drops a held response when the socket closes while waiting (#41)', async () => {
    const t = fakeSocket();
    let gate: Promise<void> | undefined;
    t.socket.drained = () => gate ?? Promise.resolve();
    make().handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret: 'good' });
    let open: () => void = () => {};
    gate = new Promise<void>((resolve) => (open = resolve));
    await t.deliver({ type: 'rpc-req', id: '1', kind: 'scope', name: 'config', ctx: {} });
    t.close();
    open(); // a real socket releases its drained() waiters on close
    await settle();
    expect(t.sent.filter((f: any) => f.type === 'rpc-res')).toEqual([]);
  });
});

describe('per-teacup identity and secret rotation (#101)', () => {
  const manifest = buildManifest({ steps: ['config'], routes: [] });
  const events: Array<[string, any]> = [];
  const bus = { emit: (e: string, p: unknown) => events.push([e, p]) } as never;
  const make = (secrets: Record<string, string | string[]>, secret?: string) =>
    createMeshControl({
      secret,
      secrets,
      manifest,
      bus,
      resolveScope: async () => {
        throw new Error('boom');
      },
      resolveRoute: async () => ({ status: 200, headers: {}, body: '' }),
    });
  const hello = async (control: ReturnType<typeof make>, secret: string) => {
    const t = fakeSocket();
    void control.handle(t.socket);
    await t.deliver({ type: 'hello', v: V, secret });
    return t;
  };

  it('names the teacup whose secret matched, on connect, rpc:error and disconnect', async () => {
    events.length = 0;
    const t = await hello(make({ billing: 'b-secret', search: 's-secret' }), 's-secret');
    expect(t.sent[0]).toMatchObject({ type: 'manifest' });
    await t.deliver({ type: 'rpc-req', id: '1', kind: 'scope', name: 'config', ctx: {} });
    t.socket.close();
    await settle();
    expect(events.map(([e, p]) => [e, p.scope])).toEqual([
      ['mesh:connect', 'search'],
      ['mesh:rpc:error', 'search'],
      ['mesh:disconnect', 'search'],
    ]);
  });

  it('accepts every secret in a list, so a secret rotates without downtime', async () => {
    const control = make({ billing: ['old', 'new'] });
    expect((await hello(control, 'old')).sent[0]).toMatchObject({ type: 'manifest' });
    expect((await hello(control, 'new')).sent[0]).toMatchObject({ type: 'manifest' });
    const wrong = await hello(control, 'neither');
    expect(wrong.close).toHaveBeenCalledWith(1008);
    expect(wrong.sent).toEqual([]);
  });

  it('leaves scope unset under a shared secret', async () => {
    events.length = 0;
    await hello(createMeshControl({ secret: 'good', manifest, bus, resolveScope: async () => 1, resolveRoute: async () => ({ status: 200, headers: {}, body: '' }) }), 'good');
    expect(events[0]).toEqual(['mesh:connect', { name: 'teapot', scope: undefined }]);
  });

  it('refuses at build time what would make an identity ambiguous or a secret empty', () => {
    expect(() => make({ a: 's' }, 'also')).toThrow(/not both/);
    expect(() => make({ a: 'same', b: ['other', 'same'] })).toThrow(/'a' and 'b' share a secret/);
    expect(() => make({ a: [] })).toThrow(/at least one secret/);
    expect(() => make({ a: '' })).toThrow(/non-empty string/);
    expect(() => make({})).toThrow(/no teacup/);
    expect(() => make({ a: ['k', 'k'] })).not.toThrow(); // a repeat within one teacup is harmless
  });
});
