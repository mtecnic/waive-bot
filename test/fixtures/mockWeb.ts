import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

/**
 * A small web server on this machine for fetch tests. It stands in for public
 * sites: tests map made-up host names to it. Every request is recorded with
 * the Host header it carried, so a test can tell which "site" was asked.
 */
export interface MockWebRequest {
  method: string;
  path: string;
  host: string;
  headers: http.IncomingHttpHeaders;
}

export interface MockWebRoute {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Send the body compressed although the client asked for it plain. */
  gzip?: boolean;
  /** Milliseconds between the pieces of a body sent in pieces. */
  slowChunkMs?: number;
  /** Pieces to send when `slowChunkMs` is set; the body is repeated this many times. */
  chunks?: number;
  /** Never answer at all. */
  hang?: boolean;
}

export interface MockWeb {
  port: number;
  /** "127.0.0.1:<port>", the form the test-host mapping takes. */
  address: string;
  requests: MockWebRequest[];
  /** Set or replace the answer for a path. A function sees the request. */
  route(path: string, answer: MockWebRoute | ((req: MockWebRequest) => MockWebRoute)): void;
  /** A redirect from `path` to `location` (any status of the redirect family). */
  redirect(path: string, location: string, status?: number): void;
  close(): Promise<void>;
}

export interface MockWebOptions {
  /** Serve https with this key and certificate (see makeTestCertificate). */
  tls?: { key: string; cert: string };
}

export interface TestCertificate {
  /** A file holding the made-up authority's certificate, for NODE_EXTRA_CA_CERTS. */
  caFile: string;
  key: string;
  cert: string;
  remove(): void;
}

/**
 * A throwaway certificate authority and one server certificate for the given
 * made-up host names, made with the openssl program. Nothing here is a real
 * credential: the files live in a temporary folder and are removed by the test.
 * Returns null where openssl is not installed.
 */
export function makeTestCertificate(hostnames: string[]): TestCertificate | null {
  const dir = mkdtempSync(join(tmpdir(), 'waivebot-cert-'));
  const run = (args: string[]): void => void execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  try {
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=waivebot test authority']);
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', `/CN=${hostnames[0] ?? 'localhost'}`]);
    writeFileSync(join(dir, 'ext.cnf'), `subjectAltName=${hostnames.map((name) => `DNS:${name}`).join(',')}\nbasicConstraints=CA:FALSE\n`);
    run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '2', '-extfile', 'ext.cnf']);
    return {
      caFile: join(dir, 'ca.pem'),
      key: readFileSync(join(dir, 'server.key'), 'utf8'),
      cert: readFileSync(join(dir, 'server.pem'), 'utf8'),
      remove: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
}

export async function startMockWeb(options: MockWebOptions = {}): Promise<MockWeb> {
  const routes = new Map<string, MockWebRoute | ((req: MockWebRequest) => MockWebRoute)>();
  const requests: MockWebRequest[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const path = req.url ?? '/';
    const seen: MockWebRequest = { method: req.method ?? 'GET', path, host: req.headers.host ?? '', headers: req.headers };
    requests.push(seen);
    const found = routes.get(path) ?? routes.get(path.split('?')[0] ?? path);
    if (found === undefined) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body><main><h1>Not found</h1><p>There is no such page on this site.</p></main></body></html>');
      return;
    }
    const answer = typeof found === 'function' ? found(seen) : found;
    if (answer.hang === true) return;
    const raw = typeof answer.body === 'string' ? Buffer.from(answer.body, 'utf8') : Buffer.from(answer.body ?? new Uint8Array(0));
    const body = answer.gzip === true ? gzipSync(raw) : raw;
    const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', ...(answer.gzip === true ? { 'content-encoding': 'gzip' } : {}), ...answer.headers };
    if (answer.slowChunkMs === undefined) {
      res.writeHead(answer.status ?? 200, { ...headers, 'content-length': String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(answer.status ?? 200, headers);
    let left = answer.chunks ?? 5;
    const step = (): void => {
      if (res.destroyed) return;
      if (left <= 0) {
        res.end();
        return;
      }
      left -= 1;
      res.write(body);
      const timer = setTimeout(() => {
        timers.delete(timer);
        step();
      }, answer.slowChunkMs);
      timers.add(timer);
    };
    step();
  };
  const server = options.tls !== undefined ? https.createServer({ key: options.tls.key, cert: options.tls.cert }, handler) : http.createServer(handler);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    address: `127.0.0.1:${port}`,
    requests,
    route: (path, answer) => void routes.set(path, answer),
    redirect: (path, location, status = 302) => void routes.set(path, { status, headers: { location }, body: '' }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
