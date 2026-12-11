import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrokerFetch } from '../../../src/agent-host/broker/brokerFetch';
import type { BrokerFetchInit, BrokerFetchReply } from '../../../src/agent-host/mainLink';
import { BROKER_SECRET_MARKER } from '../../../src/main/broker/credentialBroker';
import type { Seen, Upstream } from './helpers';
import { linkOver, makeBroker, startUpstream } from './helpers';

const SECRET = 'sk-canary-77c0d1e2f3a4b5c6';
let up: Upstream;
beforeAll(async () => {
  up = await startUpstream();
});
afterAll(async () => {
  await up.close();
});

function world() {
  const made = makeBroker();
  const link = linkOver(made.broker);
  const handle = made.broker.mint(SECRET, { origins: [up.origin], label: 'provider test' });
  return { ...made, link, handle, fetch: createBrokerFetch(link) };
}

describe('the broker fetch has the shape of fetch (D3)', () => {
  it('takes a string or a URL, a method, headers and a text or byte body, and gives back a real Response', async () => {
    const w = world();
    const response = await w.fetch(`${up.origin}/v1/chat?x=1`, { method: 'POST', headers: { Authorization: `Bearer ${w.handle}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ hello: 'wörld' }) });
    expect(response).toBeInstanceOf(Response);
    expect([response.ok, response.status, response.headers.get('content-type')]).toEqual([true, 200, 'application/json']);
    const echo = (await response.json()) as Seen;
    expect(echo).toMatchObject({ method: 'POST', url: '/v1/chat?x=1', body: '{"hello":"wörld"}' });
    // The server got the real key; what came back to this side has the marker where the server repeated it.
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(echo.headers.authorization).toBe(`Bearer ${BROKER_SECRET_MARKER}`);
    // What crossed to main held the handle, never the key.
    expect(JSON.stringify(w.link.asked.map((init) => ({ ...init, body: undefined })))).not.toContain(SECRET);
    expect(w.link.asked[0]?.headers).toMatchObject({ authorization: `Bearer ${w.handle}`, 'content-type': 'application/json' });

    const bytes = await w.fetch(new URL(`${up.origin}/bytes`), { method: 'PUT', headers: new Headers({ 'x-api-key': w.handle }), body: new Uint8Array([104, 105]) });
    expect(((await bytes.json()) as Seen).body).toBe('hi');
    expect(up.seen.at(-1)?.headers['x-api-key']).toBe(SECRET);
    const plain = await w.fetch(`${up.origin}/get`, { headers: [['authorization', `Bearer ${w.handle}`]] });
    expect(((await plain.json()) as Seen).method).toBe('GET');
  });

  it('feeds the body as a stream, piece by piece, while the answer is still open', async () => {
    const w = world();
    let finish: (() => void) | undefined;
    up.on('/sse', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      finish = () => res.end('data: two\n\n');
    });
    const response = await w.fetch(`${up.origin}/sse`, { headers: { authorization: `Bearer ${w.handle}` } });
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const first = await reader?.read();
    expect(decoder.decode(first?.value)).toBe('data: one\n\n');
    finish?.();
    const second = await reader?.read();
    expect(decoder.decode(second?.value)).toBe('data: two\n\n');
    expect((await reader?.read())?.done).toBe(true);
  });

  it('refuses a body that is a stream, a Request object and methods that are not carried', async () => {
    const w = world();
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    await expect(w.fetch(`${up.origin}/x`, { method: 'POST', headers: { authorization: `Bearer ${w.handle}` }, body: stream, duplex: 'half' } as RequestInit)).rejects.toBeInstanceOf(TypeError);
    await expect(w.fetch(new Request(`${up.origin}/x`))).rejects.toBeInstanceOf(TypeError);
    await expect(w.fetch(`${up.origin}/x`, { method: 'TRACE' })).rejects.toBeInstanceOf(TypeError);
    expect(w.link.asked).toHaveLength(0);
  });

  it('hands a redirect back instead of following it', async () => {
    const w = world();
    up.on('/moved', (_req, res) => {
      res.writeHead(307, { location: 'https://elsewhere.example.test/next' });
      res.end();
    });
    const before = up.seen.length;
    const response = await w.fetch(`${up.origin}/moved`, { headers: { authorization: `Bearer ${w.handle}` } });
    expect([response.status, response.headers.get('location')]).toEqual([307, 'https://elsewhere.example.test/next']);
    expect(up.seen).toHaveLength(before + 1);
  });

  it('rejects like fetch does when the request was refused or failed, with the kind attached and no secret in the words', async () => {
    const w = world();
    const noHandle = await w.fetch(`${up.origin}/x`).catch((err: unknown) => err);
    expect(noHandle).toBeInstanceOf(TypeError);
    expect(noHandle).toMatchObject({ brokerError: 'no-handle' });
    const elsewhere = await w.fetch('https://evil.example.test/x', { headers: { authorization: `Bearer ${w.handle}` } }).catch((err: unknown) => err);
    expect(elsewhere).toMatchObject({ brokerError: 'refused-destination' });
    expect(String((elsewhere as Error).message)).not.toContain(w.handle);
    expect(w.audit).toHaveLength(1);
  });

  it('stops when the signal says so: before the request, while waiting, and in the middle of the body', async () => {
    const w = world();
    const already = new AbortController();
    already.abort();
    await expect(w.fetch(`${up.origin}/x`, { headers: { authorization: `Bearer ${w.handle}` }, signal: already.signal })).rejects.toMatchObject({ name: 'AbortError' });

    up.on('/hang', () => undefined);
    const waiting = new AbortController();
    const pending = w.fetch(`${up.origin}/hang`, { headers: { authorization: `Bearer ${w.handle}` }, signal: waiting.signal });
    setTimeout(() => waiting.abort(), 30);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    let closed = false;
    up.on('/open', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('part');
      res.on('close', () => {
        closed = true;
      });
    });
    const mid = new AbortController();
    const response = await w.fetch(`${up.origin}/open`, { headers: { authorization: `Bearer ${w.handle}` }, signal: mid.signal });
    const reader = response.body?.getReader();
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe('part');
    mid.abort();
    await expect(reader?.read()).rejects.toBeDefined();
    await expect.poll(() => closed).toBe(true);
  });

  it('a reader that walks away stops the transfer in main too', async () => {
    let aborted = false;
    const fetchVia = createBrokerFetch({
      brokerFetch: (_init: BrokerFetchInit): Promise<BrokerFetchReply> =>
        Promise.resolve({
          head: { ok: true, status: 200, statusText: 'OK', headers: {} },
          body: {
            [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined), return: () => Promise.resolve({ done: true as const, value: undefined }) }),
          },
          abort: () => {
            aborted = true;
          },
        }),
    });
    const response = await fetchVia('https://api.example.test/x');
    await response.body?.cancel();
    expect(aborted).toBe(true);
  });

  it('passes the pinned address and the time limit along, and nothing else beyond the request', async () => {
    const w = world();
    const init = { headers: { authorization: `Bearer ${w.handle}` }, pinnedAddress: '203.0.113.7', timeoutMs: 2500 };
    await w.fetch(`${up.origin}/pin`, init);
    expect(w.link.asked.at(-1)).toEqual({ url: `${up.origin}/pin`, method: 'GET', headers: { authorization: `Bearer ${w.handle}` }, pinnedAddress: '203.0.113.7', timeoutMs: 2500 });
  });
});
