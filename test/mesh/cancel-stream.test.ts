import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { type EventPayload } from '../../src/index';
import { meshStreamFixture, waitForAbort } from '../fixtures/mesh-stream';

async function pair(timeoutMs?: number, maxBodyBytes?: number) {
  const fixture = meshStreamFixture(maxBodyBytes);
  const t = await fixture.teapot.listen(0);
  const teacup = fixture.teacup((t.address() as AddressInfo).port, timeoutMs);
  const c = await teacup.listen(0);
  return {
    ...fixture,
    teacup,
    server: c,
    address: `http://127.0.0.1:${(c.address() as AddressInfo).port}`,
    close: async () => {
      await teacup.close();
      await fixture.teapot.close();
    },
  };
}

describe('mesh cancellation over a real HTTP connection', () => {
  it('keeps the 504 timeout and cancels the remote scope with the original request id', async () => {
    const m = await pair(200);
    try {
      const errors: EventPayload[] = [];
      const cupErrors: EventPayload[] = [];
      m.teapot.bus.on('mesh:rpc:error', (event) => errors.push(event));
      m.teacup.bus.on('mesh:rpc:error', (event) => cupErrors.push(event));
      const response = fetch(`${m.address}/local-wait`, { headers: { 'x-request-id': 'timeout-test' } });
      await waitForAbort(await m.startedSignal);
      expect((await response).status).toBe(504);
      expect(errors).toEqual([expect.objectContaining({ name: 'remoteWait', status: 499, requestId: 'timeout-test' })]);
      expect(cupErrors).toEqual([expect.objectContaining({ status: 504, requestId: 'timeout-test' })]);
    } finally {
      await m.close();
    }
  });

  it.each(['/local-wait', '/remote-wait'])('forwards client disconnect on %s', async (path) => {
    const m = await pair();
    const client = new AbortController();
    const writes: Array<{ mock: { calls: unknown[] } }> = [];
    const ended = new Promise<void>((resolve) => m.teacup.bus.on('request:end', () => resolve()));
    m.server.prependListener('request', (_req, res) => { writes.push(vi.spyOn(res, 'writeHead')); });
    try {
      const request = fetch(m.address + path, { signal: client.signal });
      const observed = expect(request).rejects.toMatchObject({ name: 'AbortError' });
      const remote = await m.startedSignal;
      client.abort();
      await observed;
      await waitForAbort(remote);
      expect(remote.reason).toMatchObject({ status: 499, message: 'mesh rpc cancelled by teacup' });
      await ended;
      await new Promise((resolve) => setImmediate(resolve));
      expect(writes.map((spy) => spy.mock.calls.length)).toEqual([0]);
    } finally {
      client.abort();
      await m.close();
    }
  });
});

describe('mesh streaming over a real control link', () => {
  it('uses the local SSE and NDJSON encoders, including SSE fields and Accept negotiation', async () => {
    const m = await pair();
    try {
      const sseBody = 'retry: 123\nevent: item\nid: one\ndata: {"seq":1}\n\ndata: {"seq":2}\n\n';
      const events = await fetch(`${m.address}/sse`);
      expect(events.status).toBe(200);
      expect(events.headers.get('content-type')).toBe('text/event-stream');
      expect(await events.text()).toBe(sseBody);

      const json = await fetch(`${m.address}/ndjson`);
      expect(json.status).toBe(200);
      expect(json.headers.get('content-type')).toBe('application/x-ndjson');
      expect(await json.text()).toBe('{"seq":1}\n{"seq":2}\n');

      const negotiated = await fetch(`${m.address}/ndjson`, { headers: { accept: 'text/event-stream' } });
      expect(await negotiated.text()).toBe(sseBody);
    } finally {
      await m.close();
    }
  });

  it('holds the producer to one chunk ahead of a paused Fetch body reader', async () => {
    const m = await pair();
    const response = await m.teacup.fetch(new Request('http://x/fast'));
    const reader = response.body!.getReader();
    try {
      await vi.waitFor(() => expect(m.pulls()).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(m.pulls()).toBe(1); // the native ReadableStream prefetched one chunk
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"seq":0}\n');
      await vi.waitFor(() => expect(m.pulls()).toBe(2));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(m.pulls()).toBe(2);
      await reader.cancel();
      await m.stoppedStream;
    } finally {
      await reader.cancel();
      await m.close();
    }
  });

  it('runs the remote generator finally when the client disconnects during a pending read', async () => {
    const m = await pair();
    const client = new AbortController();
    try {
      const response = await fetch(`${m.address}/idle`, { signal: client.signal });
      expect(new TextDecoder().decode((await response.body!.getReader().read()).value)).toBe('{"ready":true}\n');
      const signal = await m.readingStream;
      client.abort();
      await m.stoppedStream;
      expect(signal.reason).toMatchObject({ status: 499, message: 'mesh rpc cancelled by teacup' });
    } finally {
      client.abort();
      await m.close();
    }
  });

  it.each(['text/event-stream', 'application/x-ndjson'])('frames a dropped teapot as a local %s stream error', async (accept) => {
    const m = await pair();
    try {
      const response = await fetch(`${m.address}/idle`, { headers: { accept } });
      const body = response.text();
      await m.readingStream;
      await m.teapot.close();
      const expected = accept === 'text/event-stream'
        ? /^data: {"ready":true}\n\nevent: error\ndata: {"error":"mesh link to .* is down"}\n\n$/
        : /^{"ready":true}\n{"error":"mesh link to .* is down"}\n$/;
      expect(await body).toMatch(expected);
      await m.stoppedStream;
    } finally {
      await m.close();
    }
  });

  it('delivers source errors and oversized chunks as terminal frames without dropping the link', async () => {
    const m = await pair(undefined, 1);
    try {
      const oversized = await fetch(`${m.address}/too-big`);
      expect(await oversized.text()).toBe('{"error":"mesh stream chunk exceeds the control frame limit"}\n');
      const fails = await fetch(`${m.address}/fails`);
      expect(await fails.text()).toBe('data: {"ok":true}\n\nevent: error\ndata: {"error":"source unavailable"}\n\n');
      expect((await fetch(`${m.address}/ndjson`)).status).toBe(200);
    } finally {
      await m.close();
    }
  });
});
