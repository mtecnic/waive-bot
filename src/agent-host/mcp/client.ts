import { REAL_TIMERS } from '../../providers/types';
import type { JsonRpcMessage, McpClient, McpClientOptions, McpClientStats, McpToolInfo, McpToolResult, McpTransport } from './types';

/**
 * A Model Context Protocol client (M7, SEC13), written against the
 * protocol's public description with Node's own JSON and no SDK
 * (docs/DEPENDENCIES.md says why).
 *
 * One reader per connection matches answers to requests by id (P-356). The
 * earlier project started with "write a request, read one
 * line": that stops dead the moment a server sends a notice between a
 * request and its answer, and it lets a server's own question, which carries
 * an id too, be taken for the answer to ours. So every incoming message is
 * first sorted into request, notice or answer, and only an answer may
 * settle a waiting call.
 *
 * Revisions. The client offers the newest entry of `MCP_PROTOCOL_VERSIONS`
 * and accepts any entry of the list the server answers with; any other
 * answer ends the connection. Of the protocol it uses only what all three
 * listed revisions share: `initialize`, `notifications/initialized`,
 * `ping`, `tools/list` with cursors, `tools/call`, and
 * `notifications/tools/list_changed`. What differs between them is handled
 * as follows:
 *
 * - 2024-11-05: the first revision with this lifecycle.
 * - 2025-03-26: adds Streamable HTTP (mcp/transport.ts), tool annotations
 *   (ignored: a server's word about its own tool is not trusted) and
 *   request batching (never sent; a batch received is dropped).
 * - 2025-06-18: removes batching, asks for the `MCP-Protocol-Version` header
 *   on HTTP, and adds `structuredContent` and resource links to results
 *   (resource links are named, not followed) and elicitation (not offered).
 *
 * NOT claimed: 2025-11-25 and 2026-07-28. This file was written without a
 * recorded exchange for either, so the list stops where that knowledge
 * does. A server that only speaks a newer revision is refused with a plain
 * message, not guessed at.
 *
 * The fixtures (test/fixtures/mcp) exercise 2025-06-18 and, with
 * `--old-revision`, the fallback to 2024-11-05. No server on the internet
 * was contacted to build or test this.
 *
 * No client capability is offered: no sampling (a server may not use the
 * owner's model), no roots (a server is not told about folders) and no
 * elicitation (a server may not put questions to the owner). A server's
 * request for any of them is answered "method not found".
 */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** A healthy server on this computer answers in about a second; a dead one must not hold anything for long. */
export const MCP_CONNECT_TIMEOUT_MS = 15_000;
export const MCP_CALL_TIMEOUT_MS = 120_000;
/** The most tools one server may bring; the rest of its list is not read. */
export const MCP_MAX_TOOLS = 200;
const MAX_PAGES = 50;

const METHOD_NOT_FOUND = -32601;

/** An error whose message is already plain language for the owner or the model. `permanent` means trying again will not help. */
export class McpError extends Error {
  readonly kind: 'timeout' | 'closed' | 'cancelled' | 'server' | 'protocol';
  readonly permanent: boolean;
  /** The server wants the owner to sign in (again) in the browser. Nothing a retry or a key can put right. */
  readonly needsSignIn: boolean;
  constructor(kind: McpError['kind'], message: string, permanent = false, needsSignIn = false) {
    super(message);
    this.name = 'McpError';
    this.kind = kind;
    this.permanent = permanent;
    this.needsSignIn = needsSignIn;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type MessageKind = 'request' | 'notification' | 'response' | 'invalid';

/**
 * What an incoming message is. A message with a method is the server's own
 * request or notice, whatever id it carries: treating everything with an id
 * as an answer once resolved a waiting call with the server's question.
 */
export function classifyMessage(message: unknown): MessageKind {
  if (!isObject(message)) return 'invalid';
  if (typeof message['method'] === 'string') return message['id'] !== undefined && message['id'] !== null ? 'request' : 'notification';
  if ('id' in message && ('result' in message || 'error' in message)) return 'response';
  return 'invalid';
}

/** One line a person can read out of whatever a server put in an error. */
function plain(text: unknown, max = 300): string {
  const raw = typeof text === 'string' ? text : '';
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * The text of a tool result. Text parts are joined; anything else (a
 * picture, sound, an embedded file, a link to a resource) is named in one
 * short line and not embedded, so the model knows something came back that
 * it was not given. Nothing is fetched.
 */
export function flattenToolResult(result: Record<string, unknown>, maxBytes: number): McpToolResult {
  const isError = result['isError'] === true;
  const content = result['content'];
  const parts: string[] = [];
  let omitted = 0;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!isObject(item)) continue;
      const type = item['type'];
      if (type === 'text' && typeof item['text'] === 'string') {
        parts.push(item['text']);
        continue;
      }
      omitted += 1;
      if (type === 'image' || type === 'audio') {
        parts.push(`[${type === 'image' ? 'a picture' : 'a sound recording'} was returned and left out]`);
      } else if (type === 'resource_link') {
        parts.push(`[a link to a resource was returned and not followed: ${plain(item['uri'], 200) || 'unnamed'}]`);
      } else if (type === 'resource') {
        const resource = isObject(item['resource']) ? item['resource'] : {};
        // An embedded text file is still the server's text; it is passed on as text. Binary content is only named.
        if (typeof resource['text'] === 'string') {
          omitted -= 1;
          parts.push(resource['text']);
        } else {
          parts.push(`[a file was returned and left out: ${plain(resource['uri'], 200) || 'unnamed'}]`);
        }
      } else {
        parts.push('[something that is not text was returned and left out]');
      }
    }
  } else if (isObject(result['structuredContent'])) {
    // 2025-06-18: a result may be structured only. It is still data, shown as JSON text.
    parts.push(JSON.stringify(result['structuredContent']));
  }
  let text = parts.length > 0 ? parts.join('\n') : '[the tool returned nothing]';
  let truncated = false;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxBytes) {
    // Cut on a character, never inside one.
    text = Buffer.from(text, 'utf8').subarray(0, Math.max(0, maxBytes)).toString('utf8').replace(/\ufffd+$/, '');
    truncated = true;
  }
  return { isError, content: text, ...(omitted > 0 ? { omitted } : {}), ...(truncated ? { truncated } : {}) };
}

function toolFromPayload(entry: unknown): McpToolInfo | null {
  if (!isObject(entry)) return null;
  const name = entry['name'];
  if (typeof name !== 'string' || name === '' || name.length > 128) return null;
  const schema = entry['inputSchema'];
  return {
    name,
    description: typeof entry['description'] === 'string' ? entry['description'] : '',
    inputSchema: isObject(schema) ? schema : {},
  };
}

interface Waiting {
  method: string;
  resolve(result: Record<string, unknown>): void;
  reject(err: McpError): void;
}

export function createMcpClient(transport: McpTransport, options: McpClientOptions): McpClient {
  const timers = options.timers ?? REAL_TIMERS;
  const connectTimeoutMs = options.connectTimeoutMs ?? options.requestTimeoutMs;
  const waiting = new Map<number, Waiting>();
  const stats: McpClientStats = { unknownIds: 0, malformed: 0 };
  const closeListeners: ((reason: string) => void)[] = [];
  const toolsChangedListeners: (() => void)[] = [];
  let nextId = 0;
  let version: string | undefined;
  let state: 'new' | 'open' | 'closed' = 'new';

  const failAll = (reason: string): void => {
    for (const [id, entry] of [...waiting]) {
      waiting.delete(id);
      entry.reject(new McpError('closed', reason));
    }
  };

  const post = (message: JsonRpcMessage): void => {
    // A reply or a notice that cannot be sent changes nothing a caller waits for.
    transport.send(message).catch((err: unknown) => options.log('add-on server: a message could not be sent', err));
  };

  /** The server's own requests. Nothing was offered, so only `ping` has an answer. */
  const answer = (message: JsonRpcMessage): void => {
    const id = message['id'];
    if (typeof id !== 'string' && typeof id !== 'number') return;
    if (message['method'] === 'ping') post({ jsonrpc: '2.0', id, result: {} });
    else post({ jsonrpc: '2.0', id, error: { code: METHOD_NOT_FOUND, message: 'This client does not offer that.' } });
  };

  // The one reader. Every incoming message passes through here, in order.
  transport.onMessage((message) => {
    switch (classifyMessage(message)) {
      case 'request':
        answer(message);
        return;
      case 'notification':
        if (message['method'] === 'notifications/tools/list_changed') {
          for (const cb of toolsChangedListeners) {
            try {
              cb();
            } catch (err) {
              options.log('add-on server: a tool-list listener failed', err);
            }
          }
        }
        // Progress, log lines and the rest are neither shown nor acted on.
        return;
      case 'response': {
        const id = message['id'];
        const entry = typeof id === 'number' ? waiting.get(id) : undefined;
        if (entry === undefined || typeof id !== 'number') {
          // Late (after a time limit), repeated, or made up. It settles nothing.
          stats.unknownIds += 1;
          return;
        }
        waiting.delete(id);
        const error = message['error'];
        if (error !== undefined && error !== null) {
          const text = isObject(error) ? plain(error['message']) : '';
          entry.reject(new McpError('server', `The add-on server reported a fault${text === '' ? '.' : `: ${text}`}`));
        } else {
          entry.resolve(isObject(message['result']) ? message['result'] : {});
        }
        return;
      }
      default:
        stats.malformed += 1;
    }
  });

  transport.onClose((reason) => {
    if (state === 'closed') return;
    state = 'closed';
    failAll(reason);
    for (const cb of closeListeners) {
      try {
        cb(reason);
      } catch (err) {
        options.log('add-on server: a close listener failed', err);
      }
    }
  });

  const request = (method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    if (state === 'closed') return Promise.reject(new McpError('closed', 'The add-on server is not connected.'));
    if (signal?.aborted === true) return Promise.reject(new McpError('cancelled', 'Stopped.'));
    nextId += 1;
    const id = nextId;
    const abort = new AbortController();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer: { handle?: unknown } = {};
      const finish = (): void => {
        timers.clearTimeout(timer.handle);
        signal?.removeEventListener('abort', onAbort);
      };
      /** Gives up on this call only: the connection and every other call carry on. */
      const giveUp = (err: McpError): void => {
        if (!waiting.delete(id)) return;
        finish();
        abort.abort();
        // The handshake itself is never cancelled this way; the protocol forbids it.
        if (method !== 'initialize' && state !== 'closed') post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: err.kind } });
        reject(err);
      };
      const onAbort = (): void => giveUp(new McpError('cancelled', 'Stopped.'));
      waiting.set(id, {
        method,
        resolve: (result) => {
          finish();
          resolve(result);
        },
        reject: (err) => {
          finish();
          reject(err);
        },
      });
      timer.handle = timers.setTimeout(() => giveUp(new McpError('timeout', `The add-on server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      transport.send({ jsonrpc: '2.0', id, method, params }, abort.signal).catch((err: unknown) => {
        const entry = waiting.get(id);
        if (entry === undefined) return;
        waiting.delete(id);
        entry.reject(err instanceof McpError ? err : new McpError('closed', 'The request could not be sent to the add-on server.'));
      });
    });
  };

  const listTools = async (signal: AbortSignal | undefined, timeoutMs: number): Promise<McpToolInfo[]> => {
    const tools: McpToolInfo[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    // The earlier project ignored `nextCursor`, so a server with more than one page showed only its first.
    for (let page = 0; page < MAX_PAGES && tools.length < MCP_MAX_TOOLS; page += 1) {
      const result = await request('tools/list', cursor === undefined ? {} : { cursor }, timeoutMs, signal);
      const entries = Array.isArray(result['tools']) ? result['tools'] : [];
      for (const entry of entries) {
        const tool = toolFromPayload(entry);
        if (tool === null || seen.has(tool.name)) continue;
        seen.add(tool.name);
        tools.push(tool);
        if (tools.length >= MCP_MAX_TOOLS) break;
      }
      const next = result['nextCursor'];
      // A cursor that repeats would page for ever.
      if (typeof next !== 'string' || next === '' || next === cursor) break;
      cursor = next;
    }
    return tools;
  };

  return {
    async connect(signal) {
      if (state !== 'new') throw new McpError('closed', 'The add-on server is not connected.');
      const offered = MCP_PROTOCOL_VERSIONS[0] ?? '';
      try {
        await transport.start(signal);
        state = 'open';
        const result = await request(
          'initialize',
          { protocolVersion: offered, capabilities: {}, clientInfo: { name: options.clientName, version: options.clientVersion } },
          connectTimeoutMs,
          signal,
        );
        const agreed = result['protocolVersion'];
        if (typeof agreed !== 'string' || !MCP_PROTOCOL_VERSIONS.includes(agreed)) {
          throw new McpError('protocol', `This add-on server speaks a version of its protocol (${plain(agreed, 40) || 'unnamed'}) that this version of the app does not know.`, true);
        }
        version = agreed;
        transport.setProtocolVersion?.(agreed);
        await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal);
      } catch (err) {
        // The transport may have started a program nothing else knows about yet: it is stopped here, whatever went wrong.
        state = 'closed';
        failAll('The add-on server is not connected.');
        await transport.close().catch(() => undefined);
        throw err;
      }
    },
    protocolVersion: () => version,
    // Listing is part of connecting (and of a later refresh): it gets the short limit, not a call's long one.
    listTools: (signal) => listTools(signal, connectTimeoutMs),
    async callTool(name, args, signal) {
      const result = await request('tools/call', { name, arguments: isObject(args) ? args : {} }, options.requestTimeoutMs, signal);
      return flattenToolResult(result, options.maxResultBytes);
    },
    async ping(signal) {
      await request('ping', {}, Math.min(options.requestTimeoutMs, connectTimeoutMs), signal);
    },
    onToolsChanged: (cb) => {
      toolsChangedListeners.push(cb);
    },
    onClose: (cb) => {
      closeListeners.push(cb);
    },
    stats: () => ({ unknownIds: stats.unknownIds, malformed: stats.malformed + (transport.malformed?.() ?? 0) }),
    async close() {
      if (state === 'closed') return;
      state = 'closed';
      failAll('The add-on server was disconnected.');
      await transport.close().catch((err: unknown) => options.log('add-on server: closing failed', err));
    },
  };
}
