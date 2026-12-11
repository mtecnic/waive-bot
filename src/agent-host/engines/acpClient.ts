import type { EngineRunResult } from '../../shared/engines';
import type { Log } from '../contracts';
import type { LongProcess } from '../sandbox/longProcess';
import { plainText } from './adapters';

/**
 * The client side of the Agent Client Protocol, for engines whose own
 * program can be driven over it (ledger row P-385). JSON-RPC 2.0, one
 * message per line, over the program's standard streams. An earlier
 * project was the agent side of this protocol; the mapping here
 * is that project's, read from the other end:
 *
 *   initialize              -> protocol version 1 or nothing
 *   session/new {cwd}       -> one session in the one folder the run was approved for
 *   session/prompt          -> one turn; its `stopReason` is how the turn ended
 *   session/update          <- text as it is written (`agent_message_chunk`)
 *   session/cancel          -> Stop; the prompt then answers `cancelled`
 *   session/request_permission <- the agent asks before it does something
 *
 * The agent is another vendor's program and everything it sends is untrusted:
 *
 * - No file-system and no terminal capability is offered, so the agent has
 *   nothing of this app's to ask for. Any request other than a permission
 *   question is answered "method not found".
 * - A permission question is NEVER answered yes by code. It is handed to
 *   `onPermission`, which asks the owner; only a plain `true` from there
 *   selects the agent's allow-once option, and never an "always" option.
 *   With nobody watching (`unattended`) the answer is reject, at once.
 *   Anything that goes wrong while asking is a reject: in the earlier
 *   project a failed question was a "no", and that is kept.
 * - What it writes is collected up to a cap and returned as text. Nothing in
 *   it is read for meaning here.
 *
 * NOT RUN AGAINST A REAL PROGRAM: tested only against the stand-in agent in
 * test/fixtures/engines/fakeAcpAgent.mjs.
 */
export interface AcpTransport {
  /** One JSON-RPC message, already framed by the transport. */
  send(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  onClose(listener: (reason: string) => void): void;
  close(): Promise<void>;
}

/** The agent's own words about what it wants to do. Untrusted; every field is cut to a fixed length. */
export interface AcpPermissionAsk {
  title: string;
  kind: string;
  detail: string;
}

export interface AcpClientDeps {
  transport: AcpTransport;
  /** The only folder the agent is told about. */
  cwd: string;
  /** Text as it arrives, for progress. Untrusted. */
  onProgress?(text: string): void;
  /** How long the whole exchange may take. */
  timeoutMs: number;
  maxOutputChars: number;
  log: Log;
  /** Nobody is watching: every permission question is rejected without being asked. */
  unattended?: boolean;
  /** Asks the owner. True only when the owner said yes to exactly this question. Absent means every question is rejected. */
  onPermission?(ask: AcpPermissionAsk, signal: AbortSignal): Promise<boolean>;
  /** How long after Stop the agent has to say that it stopped. Default 3 s. */
  cancelGraceMs?: number;
}

export interface AcpClient {
  /** Handshake, new session, one prompt; resolves when the agent says the turn is over. Never rejects. */
  prompt(task: string, signal: AbortSignal): Promise<EngineRunResult>;
  close(): Promise<void>;
}

export const ACP_PROTOCOL_VERSION = 1;
/** One message from the agent, as one line. A longer one is dropped whole. */
export const ACP_MAX_MESSAGE_CHARS = 1024 * 1024;
/** Questions one run may put to the owner; beyond it every further one is rejected. */
export const ACP_MAX_PERMISSION_ASKS = 20;
const MAX_TITLE_CHARS = 500;
const MAX_DETAIL_CHARS = 4000;
const MAX_ID_CHARS = 200;
const MAX_OPTIONS = 16;
const METHOD_NOT_FOUND = -32601;

export const ACP_TEXTS = {
  version: 'The program did not answer in the way this version of waivebot understands, so the task was not handed over.',
  noSession: 'The program did not open a session for this folder, so the task was not handed over.',
  signIn: 'The program says it is not signed in. Sign in with the program itself first, then try again.',
  closed: 'The program ended before it finished the task.',
  timeout: 'The program was stopped because it ran out of time.',
  cancelled: 'The program was stopped.',
  usedOnce: 'This connection was already used for a task.',
} as const;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const cut = (value: unknown, max: number): string => (typeof value === 'string' ? plainText(value).slice(0, max) : '');

class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

class Fixed extends Error {}

function detailOf(toolCall: Json): string {
  const raw = toolCall['rawInput'];
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return cut(raw, MAX_DETAIL_CHARS);
  try {
    return cut(JSON.stringify(raw, null, 2), MAX_DETAIL_CHARS);
  } catch {
    return '';
  }
}

export function createAcpClient(deps: AcpClientDeps): AcpClient {
  const { transport } = deps;
  const pending = new Map<number, { resolve(result: unknown): void; reject(err: Error): void }>();
  const stopAsking = new AbortController();
  let nextId = 1;
  let closed = false;
  let used = false;
  let sessionId: string | null = null;
  let stopping = false;
  let text = '';
  let truncated = false;
  let asks = 0;
  /** One question at a time: the owner answers them in the order the agent asked. */
  let askQueue: Promise<void> = Promise.resolve();

  const send = (message: Json): void => {
    if (closed) return;
    try {
      transport.send({ jsonrpc: '2.0', ...message });
    } catch (err) {
      deps.log('A message to the coding program could not be sent.', err);
    }
  };

  const request = (method: string, params: Json): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Fixed(ACP_TEXTS.closed));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });

  const append = (chunk: string): void => {
    const clean = plainText(chunk);
    if (clean === '') return;
    const room = deps.maxOutputChars - text.length;
    if (room <= 0) {
      truncated = true;
    } else if (clean.length > room) {
      text += clean.slice(0, room);
      truncated = true;
    } else {
      text += clean;
    }
    try {
      deps.onProgress?.(clean.slice(0, 300));
    } catch {
      // Progress is a courtesy; a listener's fault is not the run's.
    }
  };

  const onUpdate = (params: unknown): void => {
    if (!isObject(params) || sessionId === null || params['sessionId'] !== sessionId) return;
    const update = params['update'];
    if (!isObject(update)) return;
    // Only what the agent says as its answer is kept. Its thinking, its plan and its tool calls are not the result.
    if (update['sessionUpdate'] !== 'agent_message_chunk') return;
    const content = update['content'];
    if (isObject(content) && content['type'] === 'text' && typeof content['text'] === 'string') append(content['text']);
  };

  const answerPermission = (id: string | number, params: unknown): void => {
    const options: { optionId: string; kind: string }[] = [];
    if (isObject(params) && Array.isArray(params['options'])) {
      for (const option of params['options'].slice(0, MAX_OPTIONS)) {
        if (!isObject(option)) continue;
        const optionId = option['optionId'];
        const kind = option['kind'];
        if (typeof optionId === 'string' && optionId !== '' && optionId.length <= MAX_ID_CHARS && typeof kind === 'string') options.push({ optionId, kind });
      }
    }
    const reject = (): void => {
      const no = options.find((option) => option.kind === 'reject_once') ?? options.find((option) => option.kind === 'reject_always');
      send({ id, result: { outcome: no !== undefined ? { outcome: 'selected', optionId: no.optionId } : { outcome: 'cancelled' } } });
    };
    // Only "this once" can ever be chosen. An agent that offers nothing but "always" gets a no.
    const once = options.find((option) => option.kind === 'allow_once');
    const toolCall = isObject(params) && isObject(params['toolCall']) ? params['toolCall'] : undefined;
    const onPermission = deps.onPermission;
    asks += 1;
    if (
      !isObject(params) ||
      sessionId === null ||
      params['sessionId'] !== sessionId ||
      once === undefined ||
      toolCall === undefined ||
      onPermission === undefined ||
      deps.unattended === true ||
      stopping ||
      asks > ACP_MAX_PERMISSION_ASKS
    ) {
      reject();
      return;
    }
    const ask: AcpPermissionAsk = { title: cut(toolCall['title'], MAX_TITLE_CHARS), kind: cut(toolCall['kind'], 40), detail: detailOf(toolCall) };
    askQueue = askQueue.then(async () => {
      if (stopping || closed) {
        reject();
        return;
      }
      let yes = false;
      try {
        // Compared with `true` itself: a truthy mistake in a caller must not become a yes.
        yes = (await onPermission(ask, stopAsking.signal)) === true;
      } catch (err) {
        deps.log('Asking about a coding program\'s question failed; it was answered no.', err);
      }
      if (yes && !stopping && !closed) send({ id, result: { outcome: { outcome: 'selected', optionId: once.optionId } } });
      else reject();
    });
  };

  transport.onMessage((message) => {
    if (!isObject(message) || message['jsonrpc'] !== '2.0') return;
    const id = message['id'];
    const method = message['method'];
    if (typeof method === 'string') {
      if (id === undefined) {
        if (method === 'session/update') onUpdate(message['params']);
        return;
      }
      // A request: it has to be answerable, so its id has to be something that can be sent back.
      if (!(typeof id === 'number' && Number.isFinite(id)) && !(typeof id === 'string' && id.length <= MAX_ID_CHARS)) return;
      if (method === 'session/request_permission') answerPermission(id, message['params']);
      else send({ id, error: { code: METHOD_NOT_FOUND, message: 'Method not found' } });
      return;
    }
    if (typeof id !== 'number') return;
    const waiting = pending.get(id);
    if (waiting === undefined) return;
    pending.delete(id);
    const error = message['error'];
    if (isObject(error)) waiting.reject(new RpcFailure(typeof error['code'] === 'number' ? error['code'] : 0, cut(error['message'], MAX_TITLE_CHARS)));
    else if ('result' in message) waiting.resolve(message['result']);
    else waiting.reject(new Fixed(ACP_TEXTS.closed));
  });

  transport.onClose(() => {
    closed = true;
    stopAsking.abort();
    for (const waiting of pending.values()) waiting.reject(new Fixed(ACP_TEXTS.closed));
    pending.clear();
  });

  const exchange = async (task: string): Promise<string> => {
    const hello = await request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      // Nothing is offered: the agent works in its folder with its own means and under its own rules.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'waivebot', title: 'waivebot', version: '1' },
    });
    if (!isObject(hello) || hello['protocolVersion'] !== ACP_PROTOCOL_VERSION) throw new Fixed(ACP_TEXTS.version);
    const made = await request('session/new', { cwd: deps.cwd, mcpServers: [] });
    const id = isObject(made) ? made['sessionId'] : undefined;
    if (typeof id !== 'string' || id === '' || id.length > MAX_ID_CHARS) throw new Fixed(ACP_TEXTS.noSession);
    sessionId = id;
    const done = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: task }] });
    const reason = isObject(done) ? done['stopReason'] : undefined;
    return typeof reason === 'string' ? reason.slice(0, 40) : '';
  };

  const result = (over: Partial<EngineRunResult> & { note?: string }): EngineRunResult => {
    const { note, ...rest } = over;
    const body = note === undefined || note === '' ? text : text === '' ? note : `${text}\n\n${note}`;
    return { ok: false, exitCode: null, text: body, truncated, timedOut: false, cancelled: false, ...rest };
  };

  return {
    async prompt(task, signal) {
      if (used) return result({ note: ACP_TEXTS.usedOnce });
      used = true;
      if (signal.aborted) return result({ cancelled: true, note: ACP_TEXTS.cancelled });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const stopped = new Promise<'cancelled' | 'timeout'>((resolve) => {
        onAbort = () => resolve('cancelled');
        if (signal.aborted) resolve('cancelled');
        else signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => resolve('timeout'), Math.max(0, deps.timeoutMs));
      });
      type Ended = { kind: 'done'; reason: string } | { kind: 'error'; err: unknown };
      const main: Promise<Ended> = exchange(task).then(
        (reason): Ended => ({ kind: 'done', reason }),
        (err: unknown): Ended => ({ kind: 'error', err }),
      );
      try {
        const first = await Promise.race([main, stopped.then((why) => ({ kind: 'stop' as const, why }))]);
        if (first.kind === 'stop') {
          stopping = true;
          stopAsking.abort();
          if (sessionId !== null && !closed) {
            send({ method: 'session/cancel', params: { sessionId } });
            const grace = deps.cancelGraceMs ?? 3000;
            await Promise.race([main, new Promise((resolve) => setTimeout(resolve, Math.max(0, grace)))]);
          }
          return first.why === 'timeout' ? result({ timedOut: true, note: ACP_TEXTS.timeout }) : result({ cancelled: true, note: ACP_TEXTS.cancelled });
        }
        if (first.kind === 'done') {
          if (first.reason === 'end_turn') return result({ ok: true });
          if (first.reason === 'cancelled') return result({ cancelled: true, note: ACP_TEXTS.cancelled });
          // max_tokens, max_turn_requests, refusal, or a word this version does not know: the turn did not finish.
          return result({ note: `The program stopped before it finished${first.reason !== '' ? ` (${plainText(first.reason)})` : ''}.` });
        }
        const err = first.err;
        if (err instanceof Fixed) return result({ note: err.message });
        if (err instanceof RpcFailure) {
          // -32000 is the protocol's "sign in first".
          if (err.code === -32000 && /auth/i.test(err.message)) return result({ note: ACP_TEXTS.signIn });
          return result({ note: `The program reported a problem: ${err.message === '' ? 'no details' : err.message}` });
        }
        deps.log('A coding program run over ACP failed.', err);
        return result({ note: ACP_TEXTS.closed });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
      }
    },
    async close() {
      stopping = true;
      stopAsking.abort();
      await transport.close().catch(() => undefined);
    },
  };
}

export interface StdioAcpTransport extends AcpTransport {
  /** Lines from the program that were not passed on: not JSON, or longer than a message may be. */
  dropped(): number;
}

/**
 * Frames JSON-RPC as one message per line on a started program's standard
 * streams. A line that is not JSON is dropped (programs print banners), and
 * so is one longer than `maxMessageChars`: it is skipped up to its end
 * without being kept, so a program cannot make the host hold an endless line.
 */
export function createStdioAcpTransport(child: LongProcess, options: { maxMessageChars?: number; stopGraceMs?: number; log: Log }): StdioAcpTransport {
  const max = options.maxMessageChars ?? ACP_MAX_MESSAGE_CHARS;
  const listeners: ((message: unknown) => void)[] = [];
  let buffer = '';
  let skipping = false;
  let dropped = 0;

  const deliver = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      dropped += 1;
      return;
    }
    for (const listener of listeners) {
      try {
        listener(message);
      } catch (err) {
        options.log('A message from the coding program could not be handled.', err);
      }
    }
  };

  child.onStdout((chunk) => {
    let rest = chunk;
    for (;;) {
      const end = rest.indexOf('\n');
      if (end === -1) break;
      const head = rest.slice(0, end);
      rest = rest.slice(end + 1);
      if (skipping) {
        // The end of the over-long line: it was counted when the skipping began.
        skipping = false;
        buffer = '';
        continue;
      }
      const line = buffer + head;
      buffer = '';
      if (line.length > max) dropped += 1;
      else deliver(line);
    }
    if (skipping) return;
    buffer += rest;
    if (buffer.length > max) {
      buffer = '';
      skipping = true;
      dropped += 1;
    }
  });

  return {
    send(message) {
      const line = JSON.stringify(message);
      if (line.length > max) {
        options.log('A message to the coding program was too long and was not sent.');
        return;
      }
      child.write(`${line}\n`);
    },
    onMessage(listener) {
      listeners.push(listener);
    },
    onClose(listener) {
      void child.exited.then(({ code, signal }) => listener(code !== null ? `exit ${code}` : signal !== null ? `signal ${signal}` : 'not started'));
    },
    close: () => child.stop(options.stopGraceMs ?? 1500),
    dropped: () => dropped,
  };
}
