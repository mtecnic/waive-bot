import { request, type IncomingMessage } from 'node:http';
import { MAX_SAID_LENGTH, type ModelDownloadFailure } from '../../shared/modelOffers';
import { clip, withoutHidden } from '../../shared/plainText';
import { isLoopbackUrl } from '../../shared/url';
import { getJson, isObject, str } from './generic';

/**
 * Asking Ollama to download a model (`POST /api/pull`).
 *
 * Ollama does the downloading, from its own library, and checks every file against its SHA-256 fingerprint
 * before it uses it. The app sends one name and reads the progress lines, one JSON object per line:
 *
 *     {"status":"pulling manifest"}
 *     {"status":"pulling 8f3a…","digest":"sha256:8f3a…","total":6594474711,"completed":1048576}
 *     {"status":"verifying sha256 digest"}
 *     {"status":"writing manifest"}
 *     {"status":"success"}
 *
 * or, when it cannot go on, `{"error":"..."}`. Closing the connection stops the download; asked again for the
 * same name, Ollama goes on with the parts it kept.
 *
 * What comes back is not trusted: a line, the number of parts and every figure have a limit, only the fields
 * named here are read, and a line that is not a JSON object ends the download.
 *
 * node:http rather than fetch: checking a large file can take many minutes in which Ollama sends nothing, and
 * the built-in fetch gives up on a silent answer after five. It also follows no redirect and uses no proxy, so
 * the request can only go to this computer.
 *
 * NOT RUN AGAINST A REAL OLLAMA. Built from its published interface and tried against
 * test/fixtures/mockRuntimes.ts only. The status texts, the error texts and the progress per part are not on
 * the interface's page; they are what Ollama is known to send.
 */

/** Nothing new for this long while files are being fetched: it is stuck. Ollama tries again by itself for a while first. */
export const PULL_STALL_MS = 5 * 60_000;
/** The same while the files are being checked: a large file on a slow disk is read for minutes without a word. */
export const PULL_CHECK_STALL_MS = 30 * 60_000;
/** Longest line read. Real ones are a few hundred characters. */
export const MAX_PULL_LINE = 64 * 1024;
/** Most parts one model may have. Real ones have fewer than ten. */
export const MAX_PULL_PARTS = 64;
const MAX_PART_BYTES = 4_000_000_000_000;
const STILL_THERE_TIMEOUT_MS = 3000;

export type PullPhase = 'starting' | 'downloading' | 'checking';
const PHASE_ORDER: Readonly<Record<PullPhase, number>> = { starting: 0, downloading: 1, checking: 2 };

export interface PullProgress {
  phase: PullPhase;
  doneBytes: number;
  totalBytes: number;
}

export type PullOutcome = { state: 'done' } | { state: 'cancelled' } | { state: 'failed'; reason: ModelDownloadFailure; said?: string };

export interface PullInput {
  /** Root of an Ollama on this computer, without `/v1`. Any other address is refused before anything is sent. */
  rootUrl: string;
  /** A name from the app's own list. */
  tag: string;
  /** Size of the download as the list states it. The total starts there, because Ollama names the parts one after the other. */
  expectedBytes: number;
  signal: AbortSignal;
  /** Called when something changed, never with less than before. */
  onProgress(progress: PullProgress): void;
  stallMs?: number;
  checkStallMs?: number;
}

/** Which of the known reasons a text of Ollama's stands for. */
export function pullFailureOf(text: string): ModelDownloadFailure {
  if (/newer version of ollama|\b412\b/i.test(text)) return 'too-old';
  if (/no space left|not enough space|disk (?:is )?full|disk quota/i.test(text)) return 'disk-full';
  if (/digest mismatch/i.test(text)) return 'damaged';
  if (/pull model manifest: file does not exist|manifest unknown|model .*not found/i.test(text)) return 'not-in-library';
  if (/no such host|\blookup\b|dial tcp|unreachable|no route to host|connection (?:refused|reset|timed out)|handshake|timeout|deadline exceeded|max retries exceeded|\bEOF\b|server misbehaving/i.test(text)) return 'no-internet';
  return 'other';
}

function failureFrom(error: unknown): PullOutcome {
  const text = str(error);
  if (text === undefined) return { state: 'failed', reason: 'bad-answer' };
  const reason = pullFailureOf(text.slice(0, MAX_PULL_LINE));
  if (reason !== 'other') return { state: 'failed', reason };
  const said = clip(withoutHidden(text.slice(0, MAX_SAID_LENGTH * 4)).replace(/\s+/g, ' ').trim(), MAX_SAID_LENGTH);
  return { state: 'failed', reason, ...(said !== '' ? { said } : {}) };
}

function byteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_PART_BYTES ? value : undefined;
}

/**
 * Adds up the parts. The total is the larger of the size in the list and what the parts named so far add up to,
 * so a bar drawn from the two figures does not start at "100% of the first small part". A part that is fetched
 * again (Ollama does that when a piece of it got stuck) does not take back what was counted: its share then
 * stands still until it has caught up, while the other parts go on counting.
 */
class Parts {
  private readonly parts = new Map<string, { total: number; done: number; last: number }>();
  constructor(private readonly expected: number) {}

  /** Whether this part got further than its last line said, or 'too-many' when there are more parts than any model has. */
  take(digest: string, total: number, completed: number): boolean | 'too-many' {
    const known = this.parts.get(digest);
    if (known === undefined && this.parts.size >= MAX_PULL_PARTS) return 'too-many';
    const whole = Math.max(known?.total ?? 0, total);
    const now = Math.min(completed, whole);
    this.parts.set(digest, { total: whole, done: Math.max(known?.done ?? 0, now), last: now });
    return now > (known?.last ?? 0);
  }

  get done(): number {
    return [...this.parts.values()].reduce((sum, part) => sum + part.done, 0);
  }

  get total(): number {
    return Math.max(this.expected, [...this.parts.values()].reduce((sum, part) => sum + part.total, 0));
  }
}

/** Whether Ollama still answers, to tell "it was closed" from "the connection was cut". */
async function stillThere(rootUrl: string): Promise<boolean> {
  const tags = await getJson({ fetch: (input, init) => fetch(input, init), signal: AbortSignal.timeout(STILL_THERE_TIMEOUT_MS) }, `${rootUrl}/api/tags`);
  return isObject(tags) && Array.isArray(tags.models);
}

/**
 * Downloads one model and settles when it is there, was cancelled or failed. Rejects only for an address that is
 * not on this computer, before anything is sent.
 */
export async function pullOllamaModel(input: PullInput): Promise<PullOutcome> {
  const { rootUrl, signal } = input;
  if (!isLoopbackUrl(rootUrl) || !rootUrl.startsWith('http://')) throw new Error('Only an Ollama on this computer can be asked to download a model.');
  if (signal.aborted) return { state: 'cancelled' };
  const outcome = await stream(input);
  if (outcome !== 'cut') return outcome;
  if (signal.aborted) return { state: 'cancelled' };
  const there = await stillThere(rootUrl);
  return signal.aborted ? { state: 'cancelled' } : { state: 'failed', reason: there ? 'cut-off' : 'not-running' };
}

/** The request itself. 'cut': the connection failed or ended before Ollama's last word. */
function stream(input: PullInput): Promise<PullOutcome | 'cut'> {
  const { signal } = input;
  return new Promise((resolve) => {
    const parts = new Parts(input.expectedBytes);
    let phase: PullPhase = 'starting';
    let shown = -1;
    let settled = false;
    let watchdog: NodeJS.Timeout | undefined;

    const finish = (outcome: PullOutcome | 'cut'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal.removeEventListener('abort', onAbort);
      // Closing the connection is also what tells Ollama to stop.
      req.destroy();
      resolve(outcome);
    };
    const onAbort = (): void => finish({ state: 'cancelled' });
    /** Only bytes that arrive wind the clock, and a new phase: Ollama goes on sending the same line while it is stuck. */
    const wind = (): void => {
      clearTimeout(watchdog);
      const limit = phase === 'checking' ? (input.checkStallMs ?? PULL_CHECK_STALL_MS) : (input.stallMs ?? PULL_STALL_MS);
      watchdog = setTimeout(() => finish({ state: 'failed', reason: 'stalled' }), limit);
    };
    const report = (next: PullPhase): void => {
      const further = PHASE_ORDER[next] > PHASE_ORDER[phase];
      if (further) phase = next;
      const done = parts.done;
      if (!further && done <= shown) return;
      shown = done;
      wind();
      input.onProgress({ phase, doneBytes: done, totalBytes: parts.total });
    };

    /** One line of the answer. True when it was the last word. */
    const take = (line: string): boolean => {
      if (line.trim() === '') return false;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        entry = undefined;
      }
      if (!isObject(entry)) {
        finish({ state: 'failed', reason: 'bad-answer' });
        return true;
      }
      if (entry.error !== undefined && entry.error !== null) {
        finish(failureFrom(entry.error));
        return true;
      }
      const status = str(entry.status);
      if (status === 'success') {
        finish({ state: 'done' });
        return true;
      }
      const digest = str(entry.digest);
      const total = byteCount(entry.total);
      if (digest !== undefined && /^sha256:[0-9a-f]{64}$/.test(digest) && total !== undefined && total > 0) {
        const moved = parts.take(digest, total, byteCount(entry.completed) ?? 0);
        if (moved === 'too-many') {
          finish({ state: 'failed', reason: 'bad-answer' });
          return true;
        }
        // Bytes that arrive a second time do not show in the sum, but nothing is stuck while they do.
        if (moved) wind();
        report('downloading');
      } else if (status !== undefined && /^(?:verifying|writing|removing)\b/.test(status)) {
        report('checking');
      }
      return false;
    };

    const read = (res: IncomingMessage): void => {
      const refused = (res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300;
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        buffer += decoder.decode(chunk, { stream: true });
        // A refusal is one small JSON document, read whole at the end.
        while (!refused) {
          const end = buffer.indexOf('\n');
          if (end === -1 || end > MAX_PULL_LINE) break;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (take(line)) return;
        }
        if (buffer.length > MAX_PULL_LINE) finish({ state: 'failed', reason: 'bad-answer' });
      });
      res.on('end', () => {
        if (settled) return;
        if (refused) {
          let body: unknown;
          try {
            body = JSON.parse(buffer);
          } catch {
            body = undefined;
          }
          finish(isObject(body) ? failureFrom(body.error) : { state: 'failed', reason: 'bad-answer' });
          return;
        }
        // The last line may come without its line break.
        if (!take(buffer)) finish('cut');
      });
      // 'close' without 'end': the connection was cut in the middle.
      res.on('error', () => finish('cut'));
      res.on('close', () => finish('cut'));
    };

    const body = JSON.stringify({ model: input.tag, stream: true });
    const req = request(
      `${input.rootUrl}/api/pull`,
      { method: 'POST', agent: false, headers: { 'content-type': 'application/json', accept: 'application/x-ndjson', 'content-length': String(Buffer.byteLength(body)) } },
      read,
    );
    req.on('error', () => finish('cut'));
    signal.addEventListener('abort', onAbort, { once: true });
    wind();
    req.end(body);
  });
}
