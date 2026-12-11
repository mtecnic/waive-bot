import type { McpTransport as McpTransportConfig } from '../../shared/mcp';
import type { SandboxPolicy } from '../../shared/sandbox';
import { parseSse } from '../../providers/sse';
import type { StdioService, StdioServiceOptions, StdioServiceSpec } from '../sandbox/stdioService';
import { McpError, MCP_PROTOCOL_VERSIONS } from './client';
import type { JsonRpcMessage, McpTransport } from './types';

/** The most one line from a server on this computer may hold. A longer one ends the connection. */
export const MCP_MAX_LINE_BYTES = 1024 * 1024;
/** How much of a server's error output is kept for the log. */
export const MCP_MAX_LOG_BYTES = 64 * 1024;
/** The most one HTTP answer may hold, as a JSON body or as one event of a stream. */
export const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

const SESSION_HEADER = 'mcp-session-id';
const PROTOCOL_HEADER = 'mcp-protocol-version';
const MAX_REDIRECTS = 3;

/**
 * What the owner reads when a server that was saved without a sign-in, or with a key, turns out to want a
 * sign-in in the browser (SEC13, X-47). Nothing is looked up or started from here: the owner chooses it.
 */
export const MCP_NEEDS_SIGN_IN =
  'This server needs a sign-in in the browser. In this version you choose that yourself: add the server again with "Sign in in the browser", then choose Sign in. If the server can give you a key instead, add the key here.';
/** A server set to sign in, with no sign-in saved (or one that ended). */
export const MCP_SIGN_IN_FIRST = 'You are not signed in to this server. Choose Sign in.';
/** A server set to sign in that did not take the saved sign-in. */
export const MCP_SIGN_IN_AGAIN = 'This server did not accept the saved sign-in. Choose Sign in to sign in again.';
/** A sign-in token only ever reaches this process as a handle, which is worth something only on a request the main process makes. */
export const MCP_SIGN_IN_NOT_POSSIBLE = 'Signing in to add-on servers is not available in this setup of the app.';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMessage(text: string): JsonRpcMessage | null {
  try {
    const value: unknown = JSON.parse(text);
    // A batch (an array) was only ever allowed by one revision and is never sent to a client that did not ask.
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export interface StdioTransportDeps {
  /** The containment rules main resolved for this server (`policy.service`). Without one the server is not started. */
  policy: SandboxPolicy;
  startService(spec: StdioServiceSpec, policy: SandboxPolicy, options: StdioServiceOptions): Promise<StdioService>;
  /** The most one line from the server may hold; a longer one ends the connection. */
  maxLineBytes: number;
  log(message: string, err?: unknown): void;
}

/**
 * Newline-delimited JSON-RPC over the standard streams of a program started
 * through the sandbox (sandbox/stdioService.ts). This file starts nothing
 * itself: what the program may see and touch is decided by the policy main
 * resolved and by the runner.
 */
export function createStdioTransport(config: Extract<McpTransportConfig, { kind: 'stdio' }>, deps: StdioTransportDeps): McpTransport {
  let service: StdioService | undefined;
  let closed = false;
  let malformed = 0;
  let answered = false;
  const messageListeners: ((message: JsonRpcMessage) => void)[] = [];
  const closeListeners: ((reason: string) => void)[] = [];

  return {
    async start() {
      if (closed) throw new McpError('closed', 'The add-on server is not connected.');
      const started = await deps.startService({ command: config.command, args: [...config.args] }, deps.policy, {
        maxLineBytes: deps.maxLineBytes,
        maxLogBytes: MCP_MAX_LOG_BYTES,
        platform: process.platform,
        // The owner's own choice for this server; without it the program runs in the container wherever one works.
        ...(config.runUncontained ? { uncontained: true } : {}),
        log: deps.log,
      });
      if (closed) {
        // Closed while the program was starting: it must not be left running with nobody attached.
        await started.stop();
        throw new McpError('closed', 'The add-on server is not connected.');
      }
      service = started;
      started.onLine((line) => {
        const message = parseMessage(line);
        if (message === null) {
          // A program that prints a greeting or a log line on its output is common. Such a line is dropped, not fatal.
          malformed += 1;
          return;
        }
        answered = true;
        for (const cb of messageListeners) cb(message);
      });
      started.onExit(() => {
        if (closed) return;
        closed = true;
        // A program that is not installed, or was given the wrong arguments, ends before it ever says anything.
        // Said plainly when the program was held in the container: it may simply be unable to run there (it needs
        // files or tools outside its own folder). It is not started outside the container in its place; that is
        // the owner's choice to make, per server.
        const hint = started.contained ? ' It was started inside the protective container on this computer, where it can use only its own working folder and the tools the app found. If it cannot work that way and you trust it, switch on "Run without the container" for it.' : '';
        const reason = answered ? 'The add-on program stopped.' : `The add-on program stopped before it answered. Check that the program is installed and that its name and arguments are right.${hint}`;
        for (const cb of closeListeners) cb(reason);
      });
    },
    send(message) {
      if (closed || service === undefined) return Promise.reject(new McpError('closed', 'The add-on server is not connected.'));
      // JSON.stringify never puts a raw line break inside a string, so one message is always one line.
      if (!service.write(`${JSON.stringify(message)}\n`)) return Promise.reject(new McpError('closed', 'The add-on program is no longer running.'));
      return Promise.resolve();
    },
    onMessage: (cb) => {
      messageListeners.push(cb);
    },
    onClose: (cb) => {
      closeListeners.push(cb);
    },
    async close() {
      if (closed) return;
      closed = true;
      await service?.stop();
    },
    contained: () => service?.contained,
    malformed: () => malformed,
  };
}

export interface HttpTransportDeps {
  fetch: typeof fetch;
  /** The server's bearer token or a broker handle for it; null when the server needs none. */
  token(): Promise<string | null>;
  log(message: string, err?: unknown): void;
}

/** Reads a body to its end, or fails once it is longer than the limit. Nothing is buffered beyond it. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new McpError('protocol', 'The add-on server sent an answer that is too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Streamable HTTP: every message is a POST to one address, answered with
 * nothing (202), one JSON message, or a stream of events carrying messages.
 *
 * - Requests go only to the origin of the saved address. A redirect inside
 *   that origin is followed by hand; a redirect anywhere else is refused,
 *   so a key can never be carried to a host the owner did not name.
 * - The session id the server hands out on `initialize` and the agreed
 *   revision ride on every later request. The revision header is also sent
 *   on the first request, with the revision being offered: the earlier
 *   project met servers that refuse a POST without it.
 * - The key is injected per request by `deps.token()` and never kept here.
 *   When the host is not given the key at all, `token()` returns a broker
 *   handle and `deps.fetch` is the main process's fetch, which swaps it.
 * - A server the owner signed in to (`auth: 'oauth'`) is sent that
 *   sign-in's token like a key. The sign-in itself happens in the main
 *   process, when the owner asks for it.
 * - A 401 from a server that wants a sign-in ends with a plain message
 *   and `needsSignIn`. Nothing is looked up or registered from here: this
 *   process never sends a request to a metadata or registration address
 *   (X-47).
 * - The optional listening stream (GET) is not opened, so a server's
 *   notices arrive only inside the answer to a request.
 *
 * Tested against a local stand-in only (test/fixtures/mcp/httpServer.ts).
 * No server on the internet was contacted.
 */
export function createHttpTransport(config: Extract<McpTransportConfig, { kind: 'http' }>, deps: HttpTransportDeps): McpTransport {
  const endpoint = new URL(config.url);
  const origin = endpoint.origin;
  let current = endpoint.toString();
  let sessionId: string | undefined;
  let protocolVersion = MCP_PROTOCOL_VERSIONS[0] ?? '';
  let open = false;
  let closed = false;
  let malformed = 0;
  const lifetime = new AbortController();
  const messageListeners: ((message: JsonRpcMessage) => void)[] = [];
  const closeListeners: ((reason: string) => void)[] = [];

  const deliver = (text: string): void => {
    const message = parseMessage(text);
    if (message === null) {
      malformed += 1;
      return;
    }
    for (const cb of messageListeners) cb(message);
  };

  const lost = (reason: string): void => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    for (const cb of closeListeners) cb(reason);
  };

  const headersFor = async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (config.auth === 'bearer') {
      const token = await deps.token();
      if (token === null || token === '') throw new McpError('protocol', 'No key is saved for this server. Add its key, then reconnect.', true);
      headers['authorization'] = `Bearer ${token}`;
    } else if (config.auth === 'oauth') {
      // Used exactly like a key from here on. What arrives is a broker handle: the token itself stays in the main process.
      const token = await deps.token();
      if (token === null || token === '') throw new McpError('protocol', MCP_SIGN_IN_FIRST, true, true);
      headers['authorization'] = `Bearer ${token}`;
    }
    if (sessionId !== undefined) headers[SESSION_HEADER] = sessionId;
    if (protocolVersion !== '') headers[PROTOCOL_HEADER] = protocolVersion;
    return headers;
  };

  /** One POST, with redirects inside the saved origin followed by hand and every other redirect refused. */
  const post = async (body: string, signal: AbortSignal): Promise<Response> => {
    let target = current;
    for (let hop = 0; ; hop += 1) {
      let response: Response;
      try {
        response = await deps.fetch(target, { method: 'POST', headers: await headersFor(), body, redirect: 'manual', signal });
      } catch (err) {
        if (err instanceof McpError) throw err;
        if (signal.aborted) throw new McpError('cancelled', 'Stopped.');
        deps.log('add-on server: the request failed', err);
        throw new McpError('closed', 'The add-on server could not be reached.');
      }
      if (response.status < 300 || response.status >= 400) return response;
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      let next: URL | null;
      try {
        next = location === null ? null : new URL(location, target);
      } catch {
        next = null;
      }
      if (next === null || next.origin !== origin) {
        throw new McpError('protocol', 'The server tried to send the app on to a different address. That is not followed, so nothing (and no key) was sent there.', true);
      }
      if (hop >= MAX_REDIRECTS) throw new McpError('protocol', 'The server kept sending the app on to another address.', true);
      target = next.toString();
      // Where the server says it now lives, inside the same origin, is where later messages go too.
      current = target;
    }
  };

  const refuse = async (response: Response, isInitialize: boolean): Promise<never> => {
    const challenge = response.headers.get('www-authenticate') ?? '';
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) {
      // Signed in, and the server says no: the sign-in ended or was withdrawn there. The owner signs in again; nothing is retried.
      if (config.auth === 'oauth') throw new McpError('protocol', MCP_SIGN_IN_AGAIN, true, true);
      // A server that points at its sign-in service, or challenges a client that was given no key, wants OAuth.
      if (config.auth !== 'bearer' || /resource_metadata|authorization_uri/i.test(challenge)) throw new McpError('protocol', MCP_NEEDS_SIGN_IN, true, true);
      throw new McpError('protocol', 'The server did not accept the key saved for it. Check the key, then reconnect.', true);
    }
    if (response.status === 404 && sessionId !== undefined && !isInitialize) {
      // The server forgot the session (it restarted). The connection is over; a new one starts with a new handshake.
      lost('The add-on server ended the session.');
      throw new McpError('closed', 'The add-on server ended the session.');
    }
    throw new McpError('closed', `The add-on server answered with an error (HTTP ${response.status}).`);
  };

  return {
    start() {
      if (closed) return Promise.reject(new McpError('closed', 'The add-on server is not connected.'));
      // Nothing is opened until the first message: the handshake is the first POST.
      open = true;
      return Promise.resolve();
    },
    async send(message, signal) {
      if (!open || closed) throw new McpError('closed', 'The add-on server is not connected.');
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal]);
      const isInitialize = message['method'] === 'initialize';
      const response = await post(JSON.stringify(message), combined);
      if (!response.ok) await refuse(response, isInitialize);
      if (isInitialize) {
        const issued = response.headers.get(SESSION_HEADER);
        // Visible ASCII only, as the protocol asks; anything else is not echoed back in a header.
        if (issued !== null && /^[\x21-\x7e]{1,512}$/.test(issued)) sessionId = issued;
      }
      const expectsAnswer = message['id'] !== undefined && typeof message['method'] === 'string';
      if (response.status === 202 || !expectsAnswer) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (type === 'text/event-stream') {
        if (response.body === null) return;
        for await (const event of parseSse(response.body, combined)) {
          if (Buffer.byteLength(event.data, 'utf8') > MCP_MAX_BODY_BYTES) {
            malformed += 1;
            continue;
          }
          if (event.data.trim() !== '') deliver(event.data);
        }
        return;
      }
      deliver(await readCapped(response, MCP_MAX_BODY_BYTES));
    },
    onMessage: (cb) => {
      messageListeners.push(cb);
    },
    onClose: (cb) => {
      closeListeners.push(cb);
    },
    async close() {
      if (closed) return;
      closed = true;
      const session = sessionId;
      if (session !== undefined) {
        // Tells the server the session is over. Best effort: a server may answer 405, or not at all.
        try {
          const headers = await headersFor();
          const response = await deps.fetch(current, { method: 'DELETE', headers, redirect: 'manual', signal: AbortSignal.timeout(3000) });
          await response.body?.cancel().catch(() => undefined);
        } catch {
          /* the session ends on the server's side by itself */
        }
      }
      lifetime.abort();
    },
    setProtocolVersion(version) {
      protocolVersion = version;
    },
    malformed: () => malformed,
  };
}
