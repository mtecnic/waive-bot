import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { CALLBACK_PATH, CALLBACK_TIMEOUT_MS, startLoopbackServer } from '../../../src/main/oauth/loopbackServer';

/** A request with an exact Host header, which fetch does not allow setting. */
function get(port: number, path: string, host?: string, method = 'GET'): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: host ?? `127.0.0.1:${port}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('X-33 / E1 the loopback redirect: one address, one answer, then gone', () => {
  it('listens on 127.0.0.1 on a port of its own and serves only /oauth/callback', async () => {
    const server = await startLoopbackServer();
    try {
      expect(server.port).toBeGreaterThan(1023);
      expect(server.redirectUri).toBe(`http://127.0.0.1:${server.port}${CALLBACK_PATH}`);
      expect((await get(server.port, '/')).status).toBe(404);
      expect((await get(server.port, '/oauth/callback/extra?state=s&code=c')).status).toBe(404);
      expect((await get(server.port, '/oauth/callback?state=s&code=c', undefined, 'POST')).status).toBe(405);
      // A visit that is not an answer does not use up the one callback.
      expect((await get(server.port, '/oauth/callback')).status).toBe(400);
      expect((await get(server.port, '/oauth/callback?code=only')).status).toBe(400);
    } finally {
      await server.close();
    }
    expect(CALLBACK_TIMEOUT_MS).toBe(300_000);
  });

  it('ignores a request whose Host is not 127.0.0.1:<port>, whatever it carries', async () => {
    const server = await startLoopbackServer();
    try {
      for (const host of ['localhost', `localhost:${server.port}`, 'evil.example', `127.0.0.1:${server.port + 1}`, `[::1]:${server.port}`]) {
        expect((await get(server.port, '/oauth/callback?state=s&code=c', host)).status, host).toBe(400);
      }
      // Still waiting: none of those counted.
      const real = await get(server.port, '/oauth/callback?state=s&code=the-code');
      expect(real.status).toBe(200);
      const outcome = await server.wait();
      expect(outcome.kind).toBe('callback');
    } finally {
      await server.close();
    }
  });

  it('answers exactly one callback with a fixed page and closes the port', async () => {
    const server = await startLoopbackServer();
    const first = await get(server.port, '/oauth/callback?state=abc&code=<script>alert(1)</script>');
    expect(first.status).toBe(200);
    expect(first.body).toContain('You can close this tab');
    // Nothing from the request is echoed, and the page may run nothing.
    expect(first.body).not.toContain('script');
    expect(first.headers['cache-control']).toBe('no-store');
    expect(String(first.headers['content-security-policy'])).toContain("default-src 'none'");
    const outcome = await server.wait();
    expect(outcome.kind === 'callback' && outcome.params.get('state')).toBe('abc');
    await server.close();
    await expect(get(server.port, '/oauth/callback?state=abc&code=again')).rejects.toThrow();
  });

  it('gives up after the time allowed, and when the sign-in is cancelled, closing the port both times', async () => {
    const timed = await startLoopbackServer({ timeoutMs: 40 });
    expect(await timed.wait()).toEqual({ kind: 'timeout' });
    await timed.close();
    await expect(get(timed.port, '/oauth/callback?state=s&code=c')).rejects.toThrow();

    const controller = new AbortController();
    const cancelled = await startLoopbackServer({ signal: controller.signal });
    controller.abort();
    expect(await cancelled.wait()).toEqual({ kind: 'aborted' });
    await cancelled.close();
    await expect(get(cancelled.port, '/oauth/callback?state=s&code=c')).rejects.toThrow();

    const already = new AbortController();
    already.abort();
    expect(await (await startLoopbackServer({ signal: already.signal })).wait()).toEqual({ kind: 'aborted' });
  });

  it('can be closed any number of times, before or after an answer', async () => {
    const server = await startLoopbackServer();
    await Promise.all([server.close(), server.close()]);
    expect(await server.wait()).toEqual({ kind: 'aborted' });
    await server.close();
  });
});
