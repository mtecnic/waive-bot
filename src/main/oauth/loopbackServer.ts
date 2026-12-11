import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export const CALLBACK_PATH = '/oauth/callback';
/** How long the browser has to come back before the sign-in is abandoned. */
export const CALLBACK_TIMEOUT_MS = 5 * 60_000;

export type LoopbackOutcome = { kind: 'callback'; params: URLSearchParams } | { kind: 'timeout' } | { kind: 'aborted' };

export interface LoopbackServer {
  readonly port: number;
  /** http://127.0.0.1:<port>/oauth/callback, exactly as it must be sent to the sign-in server both times. */
  readonly redirectUri: string;
  /** Settles once: the first callback, the timeout, or the abort. The server is closed by the time it settles. */
  wait(): Promise<LoopbackOutcome>;
  /** Safe to call any number of times. */
  close(): Promise<void>;
}

// Fixed text, no script, nothing from the request: the address bar of this page holds the one-time code.
const DONE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Waivebot</title></head>
<body style="font-family: system-ui, sans-serif; margin: 3rem auto; max-width: 30rem; text-align: center">
<h1 style="font-size: 1.4rem">You can close this tab</h1>
<p>Go back to Waivebot to see whether the mailbox was connected.</p>
</body></html>`;

function answer(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    connection: 'close',
  });
  res.end(body);
}

/**
 * The address a sign-in comes back to: a web server on 127.0.0.1 only, on a
 * port the system picks, alive for one sign-in. It serves one path, answers
 * one callback and is then closed; it is also closed when time runs out or
 * the owner cancels.
 *
 * A request whose Host header is not exactly 127.0.0.1:<port> is not a
 * callback, whatever its path: that is how a web page that points a name of
 * its own at 127.0.0.1 would arrive.
 */
export async function startLoopbackServer(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<LoopbackServer> {
  const sockets = new Set<Socket>();
  let settle: (outcome: LoopbackOutcome) => void = () => undefined;
  let settled = false;
  const outcome = new Promise<LoopbackOutcome>((resolve) => {
    settle = resolve;
  });
  let closing: Promise<void> | null = null;
  // Set once the port is open; `close` may run before that.
  const waiting: { timer?: ReturnType<typeof setTimeout> } = {};
  let port = 0;

  const server: Server = createServer((req, res) => {
    if (req.headers.host !== `127.0.0.1:${port}`) return answer(res, 400, 'Not found.');
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    } catch {
      return answer(res, 400, 'Not found.');
    }
    if (url.pathname !== CALLBACK_PATH) return answer(res, 404, 'Not found.');
    if (req.method !== 'GET') return answer(res, 405, 'Not found.');
    if (settled) return answer(res, 410, 'This sign-in has already been answered.');
    // Something that is not an answer at all (a stray visit) does not use up the one callback.
    if (!url.searchParams.has('state') || (!url.searchParams.has('code') && !url.searchParams.has('error'))) return answer(res, 400, 'Not found.');
    answer(res, 200, DONE_PAGE, 'text/html; charset=utf-8');
    finish({ kind: 'callback', params: url.searchParams });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  // A header that never ends must not hold the port open.
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  server.maxHeadersCount = 50;

  const close = (): Promise<void> => {
    if (closing !== null) return closing;
    if (waiting.timer !== undefined) clearTimeout(waiting.timer);
    options.signal?.removeEventListener('abort', onAbort);
    closing = new Promise<void>((resolve) => {
      server.close(() => resolve());
      // The reply above ends its connection itself; anything still open after a moment is cut.
      setTimeout(() => {
        for (const socket of sockets) socket.destroy();
      }, 250).unref();
    });
    if (!settled) finish({ kind: 'aborted' });
    return closing;
  };
  function finish(result: LoopbackOutcome): void {
    if (settled) return;
    settled = true;
    settle(result);
    void close();
  }
  function onAbort(): void {
    finish({ kind: 'aborted' });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Port 0: the system picks a free one. 127.0.0.1 only, never every interface.
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;

  waiting.timer = setTimeout(() => finish({ kind: 'timeout' }), options.timeoutMs ?? CALLBACK_TIMEOUT_MS);
  waiting.timer.unref();
  if (options.signal?.aborted === true) finish({ kind: 'aborted' });
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  return { port, redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, wait: () => outcome, close };
}
