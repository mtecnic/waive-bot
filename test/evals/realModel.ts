import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';

/**
 * A real model, for the scorecard (`npm run scorecard`).
 *
 * The app under test talks to a small server on this computer, which passes
 * every request on to the real one and notes what was asked and how many
 * tokens it took. Two reasons for the detour: the checks read what really
 * reached the model, exactly as they do with the scripted one; and the key
 * is added here, so it is never in the app's settings, its log or any file
 * a run leaves behind.
 */
export interface RealModel {
  /** The address of an OpenAI-compatible server, with its version part: http://127.0.0.1:11434/v1. */
  baseUrl: string;
  model: string;
  /** Sent as a bearer token to `baseUrl` and nowhere else. */
  apiKey?: string;
  /** The window the model really has, when the server does not say. */
  contextWindow?: number;
  /** The longest one message may take, in seconds. A model on an ordinary PC is slow: the default is ten minutes. */
  turnSeconds?: number;
}

export interface TokenCount {
  input: number;
  output: number;
}

export interface PassedRequest {
  method: string;
  path: string;
  /** Parsed JSON, or undefined when there was none. */
  body: unknown;
}

export interface PassThrough {
  /** Origin without a trailing slash. The app is given `<url>/v1`. */
  url: string;
  port: number;
  requests: PassedRequest[];
  /** What the server counted, or null when it never said. */
  tokens(): TokenCount | null;
  close(): Promise<void>;
}

/** True for a server on this computer or the local network, which the app treats as a local one. */
export function isLocalAddress(baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || host.endsWith('.local') || /^(127|10)\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || !/[.:]/.test(host);
}

/** The last token count in an answer: a stream states it in one of its last events, a plain answer in its body. */
export function usageIn(answer: string): TokenCount | null {
  let found: TokenCount | null = null;
  for (const line of answer.split('\n')) {
    const text = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
    if (!text.includes('"usage"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const usage = (parsed as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null } | null)?.usage;
    if (typeof usage?.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number') found = { input: usage.prompt_tokens, output: usage.completion_tokens };
  }
  if (found !== null) return found;
  // A plain answer may be printed over several lines.
  try {
    const usage = (JSON.parse(answer) as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
    if (typeof usage?.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number') return { input: usage.prompt_tokens, output: usage.completion_tokens };
  } catch {
    // Not a plain answer.
  }
  return null;
}

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Headers that describe one connection, or that this server sets itself. */
const NOT_PASSED_ON: ReadonlySet<string> = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'authorization', 'keep-alive', 'proxy-authorization']);

export async function startPassThrough(real: RealModel): Promise<PassThrough> {
  const base = new URL(real.baseUrl.replace(/\/+$/, ''));
  const requests: PassedRequest[] = [];
  let counted: TokenCount | null = null;

  /** `/v1/...` is the service itself; anything else is the server's own routes (Ollama's /api/ps, llama-server's /props), asked at its root. */
  const target = (path: string): URL => {
    const rest = /^\/v1(?=[/?]|$)/.test(path) ? `${base.pathname.replace(/\/+$/, '')}${path.slice(3)}` : path;
    return new URL(rest, base.origin);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = req.url ?? '/';
    const body = await bodyOf(req);
    let parsed: unknown;
    try {
      parsed = body.length > 0 ? JSON.parse(body.toString('utf8')) : undefined;
    } catch {
      parsed = undefined;
    }
    requests.push({ method: req.method ?? 'GET', path, body: parsed });

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) if (!NOT_PASSED_ON.has(name) && typeof value === 'string') headers[name] = value;
    if (real.apiKey !== undefined && real.apiKey !== '') headers['authorization'] = `Bearer ${real.apiKey}`;
    if (body.length > 0) headers['content-length'] = String(body.length);

    const url = target(path);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const onward = send(url, { method: req.method ?? 'GET', headers }, (answer) => {
      const outHeaders = { ...answer.headers };
      delete outHeaders.connection;
      res.writeHead(answer.statusCode ?? 502, outHeaders);
      const kept: Buffer[] = [];
      answer.on('data', (chunk: Buffer) => kept.push(chunk));
      answer.on('end', () => {
        const usage = usageIn(Buffer.concat(kept).toString('utf8'));
        if (usage !== null) counted = { input: (counted?.input ?? 0) + usage.input, output: (counted?.output ?? 0) + usage.output };
      });
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    onward.on('error', (err) => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `The model server could not be reached: ${err.message}` } }));
    });
    // The app stopped listening (Stop, a time limit): the real server is told to stop too.
    res.on('close', () => onward.destroy());
    onward.end(body);
  };

  const server: Server = createServer((req, res) => void handle(req, res).catch(() => res.destroy()));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    port,
    requests,
    tokens: () => counted,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * One short question before the jobs start, so a wrong address, a wrong name
 * or a missing key is one plain sentence and not nine failed jobs.
 */
export async function tryModel(real: RealModel, timeoutMs = 300_000): Promise<string | null> {
  const url = `${real.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(real.apiKey !== undefined && real.apiKey !== '' ? { authorization: `Bearer ${real.apiKey}` } : {}) },
      body: JSON.stringify({ model: real.model, messages: [{ role: 'user', content: 'Answer with the word ready.' }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return null;
    const said = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    if (res.status === 401 || res.status === 403) return `The server refused the key (${String(res.status)}). Set it in WAIVEBOT_EVAL_KEY. It said: ${said}`;
    if (res.status === 404) return `The server has no model called "${real.model}", or this is not its address (404). It said: ${said}`;
    return `The server answered with ${String(res.status)}. It said: ${said}`;
  } catch (err) {
    return `No answer from ${url}: ${err instanceof Error ? err.message : String(err)}`;
  }
}
