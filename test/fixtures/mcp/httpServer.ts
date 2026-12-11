import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in Model Context Protocol server over Streamable HTTP, for tests
 * only. It is written from the protocol's public description: one address
 * that takes a POST per message and answers with 202, one JSON message or a
 * stream of events; a session id handed out on `initialize`; and a
 * protocol-version header on later requests. Nothing here was checked
 * against a real server.
 */
export interface MockMcpHttpOptions {
  /** When set, every request must carry `Authorization: Bearer <this>`. */
  bearer?: string;
  /** Answer requests with a stream of events (with a notice before the answer) instead of one JSON body. */
  sse?: boolean;
  /** `/moved` answers with a redirect to `/mcp` on this server; `/away` answers with one to this other origin. */
  awayOrigin?: string;
  /** Every request is answered 401 with a pointer to a sign-in service, as a server that only takes OAuth does. */
  oauthOnly?: boolean;
  /** Answer `initialize` with this revision whatever was offered. */
  revision?: string;
}

export interface RecordedMcpRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface MockMcpHttp {
  origin: string;
  url: string;
  requests: RecordedMcpRequest[];
  sessions: Set<string>;
  /** Makes the server forget every session, as a restart would. */
  forgetSessions(): void;
  close(): Promise<void>;
}

const TOOLS = [
  { name: 'echo', description: 'Returns the text it was given.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'whoami', description: 'Says which headers the request carried.', inputSchema: { type: 'object', properties: {} } },
];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

export async function startMockMcpHttp(options: MockMcpHttpOptions = {}): Promise<MockMcpHttp> {
  const requests: RecordedMcpRequest[] = [];
  const sessions = new Set<string>();

  const answer = (res: ServerResponse, message: Record<string, unknown>, extra: Record<string, string> = {}): void => {
    if (options.sse === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream', ...extra });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'working' } })}\n\n`);
      res.write(': a comment line\n\n');
      res.write('data: this is not json\n\n');
      res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', ...extra });
    res.end(JSON.stringify(message));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const raw = await readBody(req);
    let body: unknown;
    try {
      body = raw === '' ? null : JSON.parse(raw);
    } catch {
      body = raw;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(', ') : (value ?? '');
    requests.push({ method: req.method ?? '', path, headers, body });

    if (path === '/moved') {
      res.writeHead(307, { location: '/mcp' });
      res.end();
      return;
    }
    if (path === '/away') {
      res.writeHead(307, { location: `${options.awayOrigin ?? 'http://127.0.0.1:9'}/mcp` });
      res.end();
      return;
    }
    if (options.oauthOnly === true) {
      if (path === '/mcp') {
        res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="http://${req.headers.host ?? ''}/.well-known/oauth-protected-resource"` });
        res.end();
        return;
      }
      // The sign-in machinery a client could go looking for. A request here is recorded above, and a test fails on it.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ authorization_servers: [`http://${req.headers.host ?? ''}`], registration_endpoint: `http://${req.headers.host ?? ''}/register`, client_id: 'made-up' }));
      return;
    }
    if (path !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (options.bearer !== undefined && headers['authorization'] !== `Bearer ${options.bearer}`) {
      res.writeHead(401, { 'www-authenticate': 'Bearer' });
      res.end();
      return;
    }
    const session = headers['mcp-session-id'];
    if (req.method === 'DELETE') {
      if (session !== undefined) sessions.delete(session);
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== 'POST' || typeof body !== 'object' || body === null) {
      res.writeHead(405);
      res.end();
      return;
    }
    const message = body as { id?: number | string; method?: string; params?: Record<string, unknown> };
    if (message.method === 'initialize') {
      const id = randomUUID();
      sessions.add(id);
      const offered = typeof message.params?.['protocolVersion'] === 'string' ? message.params['protocolVersion'] : '';
      answer(res, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: options.revision ?? offered, capabilities: { tools: {} }, serverInfo: { name: 'stand-in-http', version: '1.0.0' } } }, { 'mcp-session-id': id });
      return;
    }
    if (session === undefined) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (!sessions.has(session)) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (message.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    switch (message.method) {
      case 'ping':
        answer(res, { jsonrpc: '2.0', id: message.id, result: {} });
        return;
      case 'tools/list':
        answer(res, { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
        return;
      case 'tools/call': {
        const name = message.params?.['name'];
        const args = (message.params?.['arguments'] ?? {}) as Record<string, unknown>;
        const text = name === 'echo' ? String(args['text'] ?? '') : name === 'whoami' ? `authorization=${headers['authorization'] ?? 'none'} version=${headers['mcp-protocol-version'] ?? 'none'}` : null;
        if (text === null) answer(res, { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } });
        else answer(res, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }] } });
        return;
      }
      default:
        answer(res, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
    }
  };

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    url: `${origin}/mcp`,
    requests,
    sessions,
    forgetSessions: () => sessions.clear(),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
