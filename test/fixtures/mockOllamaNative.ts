import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Ollama's own API as far as the direct connection talks to it:
 * `/api/version`, `/api/tags`, `/api/ps`, `/api/show` and `/api/chat`
 * (newline-delimited JSON). Built from Ollama's published API pages, not
 * recorded from a server. Every request is recorded.
 *
 * Usable two ways: `fetch` is an injected `fetch` for unit tests (bytes are
 * handed over in small chunks, as a network would), and `listen()` serves
 * the same answers over a real loopback port.
 */

export interface MockOllamaModel {
  name: string;
  /** The most the model can hold; reported by /api/show. */
  maxContext?: number;
  /** In memory now; reported by /api/ps. */
  loaded?: boolean;
  capabilities?: string[];
}

export interface MockOllamaReply {
  thinking?: string;
  text?: string;
  toolCalls?: { name: string; arguments: Record<string, unknown> | string }[];
  doneReason?: string;
  promptTokens?: number;
  outputTokens?: number;
  /** Answer with this HTTP status and `{ "error": ... }` instead of a stream. */
  status?: number;
  error?: string;
  /** An `{ "error": ... }` line in the middle of a 200 stream, after the text. */
  streamError?: string;
  /** Leave the closing `done` line out, as a dropped connection would. */
  noDone?: boolean;
  /** These exact lines instead of anything above. */
  rawLines?: string[];
}

export interface MockOllamaNativeOptions {
  /** Absent: the server does not answer /api/version (a very old one). */
  version?: string;
  models?: MockOllamaModel[];
  /** Consumed one per /api/chat call; after the last, a plain "Hello" reply. */
  replies?: MockOllamaReply[];
  /** Refuse a `think` that is not a boolean, as servers before 0.11 do. */
  thinkBooleanOnly?: boolean;
  /** Models that refuse `think` altogether. */
  noThinkModels?: string[];
  /** How many characters of the answer go into one line of the stream. Default 4. */
  pieceChars?: number;
  /** Bytes per chunk handed to the reader. Default 17, so lines are cut mid-way. */
  chunkBytes?: number;
}

export interface MockOllamaRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface MockOllamaNative {
  fetch: typeof fetch;
  requests: MockOllamaRequest[];
  /** The bodies of the /api/chat calls, in order. */
  chats(): Record<string, unknown>[];
  listen(): Promise<{ rootUrl: string; close(): Promise<void> }>;
}

interface Answer {
  status: number;
  contentType: string;
  body: string;
}

const json = (status: number, body: unknown): Answer => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

export function createMockOllamaNative(options: MockOllamaNativeOptions = {}): MockOllamaNative {
  const requests: MockOllamaRequest[] = [];
  const replies = [...(options.replies ?? [])];
  const models = options.models ?? [{ name: 'qwen3:8b', maxContext: 40_960, loaded: true, capabilities: ['completion', 'tools', 'thinking'] }];
  const pieceChars = Math.max(1, options.pieceChars ?? 4);

  const chat = (body: Record<string, unknown>): Answer => {
    const model = typeof body['model'] === 'string' ? body['model'] : '';
    const think = body['think'];
    if (think !== undefined && (options.noThinkModels ?? []).includes(model)) return json(400, { error: `registry.ollama.ai/library/${model} does not support thinking` });
    if (think !== undefined && typeof think !== 'boolean' && options.thinkBooleanOnly === true) {
      return json(400, { error: 'json: cannot unmarshal string into Go struct field ChatRequest.think of type bool' });
    }
    if (!models.some((entry) => entry.name === model)) return json(404, { error: `model '${model}' not found` });
    const reply = replies.shift() ?? { text: 'Hello' };
    if (reply.status !== undefined) return json(reply.status, { error: reply.error ?? 'refused' });
    const at = '2026-06-01T09:00:00.000Z';
    const lines: string[] = [];
    if (reply.rawLines !== undefined) lines.push(...reply.rawLines);
    else {
      const pieces = (text: string): string[] => text.match(new RegExp(`[\\s\\S]{1,${pieceChars}}`, 'g')) ?? [];
      for (const piece of pieces(reply.thinking ?? '')) lines.push(JSON.stringify({ model, created_at: at, message: { role: 'assistant', content: '', thinking: piece }, done: false }));
      for (const piece of pieces(reply.text ?? '')) lines.push(JSON.stringify({ model, created_at: at, message: { role: 'assistant', content: piece }, done: false }));
      if (reply.toolCalls !== undefined && reply.toolCalls.length > 0) {
        lines.push(JSON.stringify({ model, created_at: at, message: { role: 'assistant', content: '', tool_calls: reply.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.arguments } })) }, done: false }));
      }
      if (reply.streamError !== undefined) lines.push(JSON.stringify({ error: reply.streamError }));
      else if (reply.noDone !== true) {
        lines.push(
          JSON.stringify({
            model,
            created_at: at,
            message: { role: 'assistant', content: '' },
            done: true,
            done_reason: reply.doneReason ?? 'stop',
            total_duration: 1_000_000,
            prompt_eval_count: reply.promptTokens ?? 11,
            eval_count: reply.outputTokens ?? 7,
          }),
        );
      }
    }
    return { status: 200, contentType: 'application/x-ndjson', body: lines.map((line) => `${line}\n`).join('') };
  };

  const answer = (method: string, path: string, body: unknown): Answer => {
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    if (method === 'GET' && path === '/api/version') return options.version === undefined ? json(404, { error: 'not found' }) : json(200, { version: options.version });
    if (method === 'GET' && path === '/api/tags') return json(200, { models: models.map((entry) => ({ name: entry.name, model: entry.name, size: 5_000_000_000, details: { family: 'test' } })) });
    if (method === 'GET' && path === '/api/ps') return json(200, { models: models.filter((entry) => entry.loaded === true).map((entry) => ({ name: entry.name, model: entry.name, context_length: 4096 })) });
    if (method === 'POST' && path === '/api/show') {
      const found = models.find((entry) => entry.name === record['model']);
      if (found === undefined) return json(404, { error: `model '${String(record['model'])}' not found` });
      return json(200, {
        parameters: 'temperature 0.7',
        model_info: { 'general.architecture': 'test', ...(found.maxContext !== undefined ? { 'test.context_length': found.maxContext } : {}) },
        ...(found.capabilities !== undefined ? { capabilities: found.capabilities } : {}),
      });
    }
    if (method === 'POST' && path === '/api/chat') return chat(record);
    return json(404, { error: 'not found' });
  };

  const handle = (method: string, url: string, headers: Record<string, string>, bodyText: string): Answer => {
    let body: unknown;
    try {
      body = bodyText === '' ? undefined : JSON.parse(bodyText);
    } catch {
      body = bodyText;
    }
    const path = new URL(url, 'http://mock.invalid').pathname;
    requests.push({ method, path, headers, body });
    return answer(method, path, body);
  };

  const fetchStub = ((input: string | URL | Request, init?: RequestInit) => {
    if (init?.signal?.aborted === true) return Promise.reject(new DOMException('The request was stopped.', 'AbortError'));
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const result = handle(init?.method ?? 'GET', url, headers, typeof init?.body === 'string' ? init.body : '');
    const bytes = new TextEncoder().encode(result.body);
    const size = Math.max(1, options.chunkBytes ?? 17);
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(at, at + size));
        at += size;
      },
    });
    return Promise.resolve(new Response(stream, { status: result.status, headers: { 'content-type': result.contentType } }));
  }) as typeof fetch;

  return {
    fetch: fetchStub,
    requests,
    chats: () => requests.filter((request) => request.path === '/api/chat').map((request) => request.body as Record<string, unknown>),
    async listen() {
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[name] = value;
          const result = handle(req.method ?? 'GET', req.url ?? '/', headers, Buffer.concat(chunks).toString('utf8'));
          res.writeHead(result.status, { 'content-type': result.contentType });
          res.end(result.body);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      return {
        rootUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      };
    },
  };
}
