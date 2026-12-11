/**
 * The isolated parser. Runs as its own utility process, started by the main
 * process, one fresh process per file. It is handed the bytes over the
 * message channel, opens no file, makes no network connection (the lint
 * rules for this folder forbid every module that could), answers once and
 * exits. What it reads is hostile by assumption; what it returns is
 * untrusted text.
 *
 * Messages: the parent posts `{ type: 'job', job: ParserJob, bytes: Uint8Array, limits }`
 * and gets back `{ type: 'result', reply: ParserReply, pageImages?: [{ page, mediaType, bytes }] }`.
 * Pictures of text-less PDF pages travel as bytes beside the reply; the
 * supervisor stores them and puts their hashes into the reply.
 *
 * Under Electron the channel is `process.parentPort`; when the built file
 * is forked by plain Node (the tests do this) it is `process.on('message')`.
 */
import './boot';
import { PARSER_LIMITS, ParserJob } from '../shared/attachments';
import type { ParserLimits } from '../shared/attachments';
import { runJob } from './run';

interface ParentPortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  postMessage(message: unknown): void;
}

function limitsFrom(raw: unknown): ParserLimits {
  const out: Record<string, number> = { ...PARSER_LIMITS };
  if (typeof raw === 'object' && raw !== null) {
    for (const key of Object.keys(PARSER_LIMITS)) {
      const value = (raw as Record<string, unknown>)[key];
      // The parent may only tighten or restate a limit with a sane number; anything else keeps the default.
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = value;
    }
  }
  return out as unknown as ParserLimits;
}

function bytesFrom(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

let taken = false;

async function handle(message: unknown, send: (reply: unknown) => void): Promise<void> {
  // One job per process: a second message is ignored, so one file's state can never meet another's.
  if (taken) return;
  if (typeof message !== 'object' || message === null || (message as { type?: unknown }).type !== 'job') return;
  taken = true;
  const raw = message as { job?: unknown; bytes?: unknown; limits?: unknown };
  const job = ParserJob.safeParse(raw.job);
  const bytes = bytesFrom(raw.bytes);
  let code = 0;
  try {
    if (!job.success || bytes === null) {
      send({ type: 'result', reply: { ok: false, reason: 'malformed', message: 'The request to read this file was not understood.' } });
    } else {
      const outcome = await runJob(job.data, bytes, limitsFrom(raw.limits));
      send({ type: 'result', reply: outcome.reply, ...(outcome.pageImages !== undefined ? { pageImages: outcome.pageImages } : {}) });
    }
  } catch {
    code = 1;
  }
  // A moment for the reply to leave before the process ends itself.
  setTimeout(() => process.exit(code), 50);
}

// Only present inside an Electron utilityProcess.
const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (parentPort !== undefined) {
  parentPort.on('message', (event) => {
    void handle(event.data, (reply) => parentPort.postMessage(reply));
  });
} else if (typeof process.send === 'function') {
  process.on('message', (message) => {
    void handle(message, (reply) => process.send?.(reply));
  });
}
