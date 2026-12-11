import { textOf } from '../../shared/events';
import type { ChatMessage, FinishReason, StreamEvent } from '../../shared/events';
import { estimateTextTokens } from '../../providers/tokens';
import type { ChatRequest } from '../../providers/types';
import type { CompactionRecord, Ledger, Log, StoredMessage, TrimRecord } from '../contracts';
import { NOTE_PREFIX } from '../loop/notes';
import type { LoopProfile } from '../profile';
import { trimNotice, trimOldest } from './budget';
import type { ContextBudget, ContextMeasure } from './budget';
import { parsedArgs } from './retention';

export interface CompactionDeps {
  /** One model call through the normal path (retry, failover, metering are the caller's). */
  complete(req: Pick<ChatRequest, 'messages' | 'maxOutputTokens'>, signal: AbortSignal): AsyncIterable<StreamEvent>;
  profile: LoopProfile['compaction'];
  newId(): string;
  now(): Date;
  log: Log;
  /**
   * Called with the messages about to be summarised, before the summary is
   * made, so that lasting facts in them can become memory proposals for the
   * user to review. Nothing is written to memory from here.
   */
  offerFacts?(messages: StoredMessage[]): Promise<void> | void;
  /** Receives the `compacting` status when a summary is about to be made. */
  emit?(event: StreamEvent): void;
  /** Context window of the model that writes the summary, when it differs from the conversation's. */
  summariserWindow?: number;
  /** What outlives a summary for this session; named to the model right after one. */
  survives?: { notes?: boolean; todo?: boolean; scratchDir?: string; workspaceRoot?: string };
  /**
   * A summary written ahead of time for the start of this very history (see context/presummary.ts). Asked
   * once, when a summary is about to be made; when it answers, and what it hides is still the start of the
   * history, it is used in place of a model call. It passes `validateSummary` like any other.
   */
  prepared?(history: StoredMessage[]): PreparedSummary | undefined;
}

/** A summary made before it was needed, and exactly what it stands for. */
export interface PreparedSummary {
  summary: string;
  /** The id of the last message the summary covers. */
  hidesThroughId: string;
  /** How many messages it covers, counted from the start of the history it was made for. */
  replacedCount: number;
  /** The characters of what it covers, for the size check a summary must pass. */
  replacedChars: number;
}

export interface CompactionState {
  sessionId: string;
  turnId: string;
  history: StoredMessage[];
  measure: ContextMeasure;
  budget: ContextBudget;
  ledger: Ledger;
  /** True when the server already refused the prompt as too large: fewer recent messages are kept. */
  afterOverflow: boolean;
  signal: AbortSignal;
}

export interface CompactionResult {
  compacted: boolean;
  /** The record to append; the transcript itself is not rewritten. */
  record?: CompactionRecord | TrimRecord;
  /** A status line for the page. */
  notice?: string;
  /** A summary was attempted and rejected or could not be made. */
  failed?: boolean;
}

/** The heading every acceptable summary opens with. */
export const SUMMARY_HEADING = '## Active Task';
/** How far into the reply the heading may sit, so "Here is the summary:" in front of a good summary does not fail it. */
const HEADING_WINDOW = 200;
/** A summary must be at least this share of what it replaces, up to the cap: one sentence for hundreds of messages is not a summary. */
const MIN_SHARE = 1 / 200;
const MIN_FLOOR_CAP = 600;
/** Reply room for a summary, and for the one retry after the model ran out of it. */
const SUMMARY_TOKENS = 2000;
const SUMMARY_RETRY_TOKENS = 4000;
/** Characters of the conversation's end kept by a summary written without the model. */
const MECHANICAL_TAIL_CHARS = 6000;
/** Room set aside in each piece for the running summary it is folded onto. */
const RUNNING_SUMMARY_TOKENS = 4000;
const CALL_ARGS_CHARS = 200;

export const SUMMARY_GUARD_OPEN = '[Reference only: a summary of the earlier conversation';
export const SUMMARY_END = '[End of summary. Continue from the messages below.]';
export const MECHANICAL_HEADING = '## Completed Actions (listed by the app: no summary could be written)';

const SECTIONS =
  `${SUMMARY_HEADING}\n` +
  "The user's most recent request that is NOT yet fulfilled, quoted as closely as possible. If everything asked for was done, write: None - all requests completed.\n\n" +
  '## Completed Actions\n' +
  "Numbered list in the PAST tense, with file paths: '1. Created report.md with the March figures'. " +
  "Anything that sounds pending but was finished is rewritten in the past tense ('email John' becomes 'Sent the email to John'), so finished work is never done twice.\n\n" +
  '## In Progress\nWork started but not finished, and exactly where it stopped.\n\n' +
  '## Blocked\nExact error messages and what was already tried.\n\n' +
  '## Decisions\nDecisions made and why, and any preference or constraint the user stated.\n\n' +
  '## Files\nFiles created, changed or deleted, with their paths, and every scratch-folder path, copied exactly: a path that is paraphrased cannot be opened.';

const SUMMARY_PROMPT =
  'You are writing a handoff summary of the OLDER part of a conversation between a user and an assistant that works with tools. ' +
  'The work will continue from your summary without the original messages.\n\n' +
  `Your reply MUST begin with the heading \`${SUMMARY_HEADING}\`. A reply that does not begin with it is discarded.\n\n` +
  `Use exactly these sections, in this order, leaving out any that would be empty:\n\n${SECTIONS}\n\n` +
  'Rules: copy names, numbers, paths and error messages exactly. Replace any password, key or token with [REDACTED]. ' +
  'No code. Invent nothing that is not in the transcript. Do not address the user and do not continue the work.';

const UPDATE_PROMPT =
  'Below is the summary of a conversation so far, followed by newer messages. Write ONE updated summary that covers both: ' +
  'fold the new material into the old summary, keep everything still relevant and drop what was superseded.\n\n' +
  `Your reply MUST begin with the heading \`${SUMMARY_HEADING}\`. A reply that does not begin with it is discarded.\n\n` +
  `Use exactly these sections, in this order, leaving out any that would be empty:\n\n${SECTIONS}`;

/**
 * Said again after the transcript. Summaries in the earlier project came
 * back as first-person continuations ("Let me verify the final state...")
 * because the model read hundreds of messages and simply carried on; the
 * instruction has to sit where recency is.
 */
export const TRANSCRIPT_TRAILER = `\n\n[End of transcript. Write the summary now, beginning with ${SUMMARY_HEADING}]`;
/** Appended for the one retry: at temperature 0 an identical request gets the identical bad answer. */
export const RETRY_NUDGE = `\n\n[Your previous reply was not a usable summary. Reply ONLY with the summary, beginning with ${SUMMARY_HEADING}]`;

/**
 * Whether this is an acceptable summary of `replacedChars` characters of
 * conversation. The test used to be "not empty" in the earlier project, and
 * five compactions replaced 237 to 388 messages with one sentence each. The
 * two checks here are the smallest pair that rejects those: the heading the
 * prompt demands, and a length that bears some relation to what is replaced.
 */
export function validateSummary(summary: string, replacedChars: number): { ok: true } | { ok: false; why: string } {
  const text = summary.trim();
  if (text === '') return { ok: false, why: 'empty' };
  if (!text.slice(0, HEADING_WINDOW).includes(SUMMARY_HEADING)) return { ok: false, why: `does not open with the ${SUMMARY_HEADING} heading` };
  const floor = Math.min(MIN_FLOOR_CAP, Math.ceil(Math.max(0, replacedChars) * MIN_SHARE));
  if (text.length < floor) return { ok: false, why: `${text.length} characters for ${replacedChars} replaced (at least ${floor} expected)` };
  if (replacedChars > 0 && text.length > replacedChars) return { ok: false, why: 'longer than what it replaces' };
  return { ok: true };
}

const LISTED_CALLS = 40;

/**
 * What was done in the part of the conversation that is no longer shown. It
 * stands in for those messages when no summary could be written; the newest
 * `kept` messages stay in full after it.
 *
 * It is built from the replaced messages themselves (every tool call in
 * them and whether its result was a failure), and only then from the turn's
 * ledger. The ledger alone is not enough: it is new with every turn and a
 * summary is made at a turn's first step, when it is still empty, so a note
 * from the ledger alone told the model "no tool call has completed yet"
 * above forty messages of finished work (P-263).
 */
export function progressNote(ledger: Ledger, kept: number, replaced: readonly StoredMessage[] = []): string {
  const stats = ledger.stats();
  const shown = kept === 1 ? 'The last message is' : `The last ${kept} messages are`;
  const lines = [`${NOTE_PREFIX} Older messages of this conversation are no longer shown. ${shown} shown in full below.`];

  const failed = new Set<string>();
  const answered = new Set<string>();
  for (const message of replaced) {
    if (message.role !== 'tool' || message.toolCallId === undefined) continue;
    answered.add(message.toolCallId);
    if (/^(FAILED|NOT DONE)\b/.test(textOf(message.content))) failed.add(message.toolCallId);
  }
  const calls: string[] = [];
  for (const message of replaced) {
    for (const call of message.toolCalls ?? []) {
      if (!answered.has(call.id)) continue;
      const args = parsedArgs(call);
      const path = isRecord(args) && typeof args['path'] === 'string' ? ` ${args['path'].slice(0, 160)}` : '';
      calls.push(`${call.name}${path}${failed.has(call.id) ? ' (failed)' : ''}`);
    }
  }
  if (calls.length > 0) {
    lines.push(`Tool calls in the part that is no longer shown, in order, as recorded by the app (${calls.length} in all):`);
    if (calls.length > LISTED_CALLS) lines.push(`[... ${calls.length - LISTED_CALLS} earlier calls not listed ...]`);
    for (const call of calls.slice(-LISTED_CALLS)) lines.push(`- ${call}`);
  }
  if (stats.toolCalls > 0) {
    const report = ledger.report('Progress so far in this task, as recorded by the app:');
    lines.push(report);
    const written = ledger.filesWritten();
    if (written.length > 0 && !written.every((path) => report.includes(path))) lines.push(`Files written: ${written.join(', ')}`);
  }
  if (calls.length === 0 && stats.toolCalls === 0) lines.push('No tool call has completed yet.');
  lines.push('The files on disk hold everything that was written. Do not redo finished steps: continue from where the messages below leave off.');
  return lines.join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters ...]` : text;
}

function renderOne(message: StoredMessage, toolClip: number): string {
  const lines: string[] = [];
  const body = textOf(message.content);
  if (message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0) {
    const calls = (message.toolCalls ?? []).map((call) => {
      const args = parsedArgs(call);
      const shown = args === undefined ? (call.argsText ?? '') : JSON.stringify(args);
      return `${call.name}(${shown.length > CALL_ARGS_CHARS ? `${shown.slice(0, CALL_ARGS_CHARS)}...` : shown})`;
    });
    lines.push(`assistant [called ${calls.join(', ')}]`);
  }
  if (body.trim() !== '') {
    // Tool output is most of a transcript and the least useful part of it word for word.
    if (message.role === 'tool') lines.push(`${message.toolName === undefined ? 'tool' : `tool ${message.toolName}`}: ${clip(body, toolClip)}`);
    else lines.push(`${message.role}: ${body}`);
  }
  return lines.join('\n\n');
}

/** The older messages as text for the summariser. Pictures are left out; an earlier summary is passed on whole. */
export function renderTranscript(messages: StoredMessage[], toolClip: number): string {
  return messages
    .map((message) => renderOne(message, toolClip))
    .filter((text) => text !== '')
    .join('\n\n');
}

/**
 * `messages` in runs that each fit the summariser alongside a running
 * summary. The conversation's model can have a far larger window than the
 * model that writes summaries; one request of the whole history would then
 * simply not fit. Nothing is cut: a single message larger than the room is a
 * run of its own.
 */
function pieces(messages: StoredMessage[], limitTokens: number | undefined, toolClip: number): StoredMessage[][] {
  if (limitTokens === undefined || messages.length === 0) return [messages];
  const room = Math.max(1, limitTokens);
  const out: StoredMessage[][] = [[]];
  let used = 0;
  for (const message of messages) {
    const cost = estimateTextTokens(renderOne(message, toolClip));
    const current = out[out.length - 1];
    if (current !== undefined && current.length > 0 && used + cost > room) {
      out.push([message]);
      used = cost;
    } else {
      current?.push(message);
      used += cost;
    }
  }
  return out;
}

interface Reply {
  text: string;
  finish: FinishReason | undefined;
  reasoned: boolean;
  failed: boolean;
}

async function ask(deps: Pick<CompactionDeps, 'complete'>, messages: ChatMessage[], maxOutputTokens: number, signal: AbortSignal): Promise<Reply> {
  const reply: Reply = { text: '', finish: undefined, reasoned: false, failed: false };
  for await (const event of deps.complete({ messages, maxOutputTokens }, signal)) {
    if (event.type === 'text-delta') reply.text += event.text;
    else if (event.type === 'text-retract') reply.text = event.chars === undefined ? '' : reply.text.slice(0, Math.max(0, reply.text.length - event.chars));
    else if (event.type === 'reasoning-delta') reply.reasoned = true;
    else if (event.type === 'finish') reply.finish = event.reason;
    else if (event.type === 'error') reply.failed = true;
  }
  return reply;
}

/** The reply limit cut the summary off, or reasoning used the reply up and left nothing. */
function ranOut(reply: Reply): boolean {
  return reply.finish === 'length' || (reply.text.trim() === '' && reply.reasoned);
}

class SummaryFailed extends Error {}

type Attempt = { kind: 'ok'; summary: string } | { kind: 'cut-off' } | { kind: 'rejected'; why: string };

/**
 * One validated summary: at most two calls. The second differs from the
 * first (a nudge after the transcript, and more room when the first ran
 * out), because an unchanged retry of a deterministic call cannot do better.
 */
async function checkedSummary(deps: Pick<CompactionDeps, 'complete' | 'log'>, instructions: string, payload: string, replacedChars: number, signal: AbortSignal): Promise<Attempt> {
  const send = (extra: string, room: number): Promise<Reply> =>
    ask(
      deps,
      [
        { role: 'system', content: instructions },
        { role: 'user', content: `${payload}${TRANSCRIPT_TRAILER}${extra}` },
      ],
      room,
      signal,
    );
  const judge = (reply: Reply): Attempt => {
    if (reply.failed || reply.finish === 'error' || reply.finish === 'aborted') throw new SummaryFailed('the model call failed');
    if (ranOut(reply)) return { kind: 'cut-off' };
    const verdict = validateSummary(reply.text, replacedChars);
    return verdict.ok ? { kind: 'ok', summary: reply.text.trim() } : { kind: 'rejected', why: verdict.why };
  };

  const first = judge(await send('', SUMMARY_TOKENS));
  if (first.kind === 'ok') return first;
  if (signal.aborted) throw new SummaryFailed('stopped');
  deps.log(`summary not usable (${first.kind === 'rejected' ? first.why : 'cut off'}); asking once more`);
  return judge(await send(first.kind === 'rejected' ? RETRY_NUDGE : '', first.kind === 'cut-off' ? SUMMARY_RETRY_TOKENS : SUMMARY_TOKENS));
}

function latestUserText(history: StoredMessage[]): string {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (message === undefined || message.role !== 'user' || message.kind !== undefined) continue;
    const text = textOf(message.content).trim();
    if (text !== '') return text.slice(0, 1500);
  }
  return '';
}

/**
 * The summary when the model could not finish one: the end of the
 * conversation itself, from a line's start, under the same headings. Poorer
 * than a real summary, but the reduction still happens and nothing in it is
 * invented.
 */
function mechanicalSummary(transcript: string, latestUser: string, ledger: Ledger, kept: number, replaced: readonly StoredMessage[]): string {
  let tail = transcript.trim();
  if (tail.length > MECHANICAL_TAIL_CHARS) {
    tail = tail.slice(-MECHANICAL_TAIL_CHARS);
    const newline = tail.indexOf('\n');
    if (newline >= 0 && newline < tail.length - 1) tail = tail.slice(newline + 1);
    tail = `[... earlier lines left out]\n${tail}`;
  }
  return [
    SUMMARY_HEADING,
    latestUser === '' ? 'See the newest messages below.' : latestUser,
    '',
    MECHANICAL_HEADING,
    progressNote(ledger, kept, replaced),
    '',
    'The end of the earlier conversation, word for word:',
    tail === '' ? '(nothing to list)' : tail,
  ].join('\n');
}

/**
 * Said right after a summary, where the loss happens. In the earlier
 * project 98 of 103 re-reads of a file followed a summary that had dropped
 * the earlier read; a line in the system prompt did not prevent them, a
 * line at this spot is the one that is read when it matters.
 */
function survivalNote(survives: CompactionDeps['survives']): string {
  const kept: string[] = [];
  if (survives?.notes !== false) kept.push('your pinned notes');
  if (survives?.todo !== false) kept.push('your task list');
  const lines = [
    `${NOTE_PREFIX} File contents and tool output from before this point are no longer shown, and reading them again costs a step each time.`,
  ];
  if (kept.length > 0) lines.push(`Still kept and shown to you as before: ${kept.join(' and ')}.`);
  if (survives?.workspaceRoot !== undefined) lines.push(`Files you wrote are still in the workspace (${survives.workspaceRoot}).`);
  else lines.push('Files you wrote are still on disk.');
  if (survives?.scratchDir !== undefined) lines.push(`Saved tool output is still in the scratch folder (${survives.scratchDir}).`);
  lines.push('Use those instead of repeating finished work.');
  return lines.join(' ');
}

function wrapSummary(summary: string, day: string, survives: CompactionDeps['survives']): string {
  return (
    `${SUMMARY_GUARD_OPEN}, written ${day}. Older messages were condensed into it. ` +
    "The user's LATEST message always takes precedence over anything here: if the user changed direction, stopped something or asked for something new, follow that, not this summary. " +
    'Everything under "Completed Actions" is finished and must not be done again.]\n\n' +
    `${summary}\n\n${survivalNote(survives)}\n\n${SUMMARY_END}`
  );
}

function charsOf(messages: StoredMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += textOf(message.content).length;
    for (const call of message.toolCalls ?? []) total += (call.argsText ?? JSON.stringify(call.args ?? {})).length;
  }
  return total;
}

/** The conversation's size in characters, as the size check of a summary counts it. */
export function conversationChars(messages: StoredMessage[]): number {
  return charsOf(messages);
}

/** The newest thing the user asked, for the summary's first section. */
export function latestUserRequest(history: StoredMessage[]): string {
  return latestUserText(history);
}

export interface SummaryJob {
  /** The messages to summarise, oldest first. */
  messages: StoredMessage[];
  /** A validated summary of what comes right before `messages`, to fold them onto. */
  start?: { summary: string; coveredCount: number };
  /** Characters of everything the finished summary will stand for (what `start` covers included). */
  replacedChars: number;
  latestUser: string;
  /** The summarising model's window, when known. */
  window: number | undefined;
}

export type SummaryOutcome = { kind: 'ok'; summary: string } | { kind: 'cut-off' } | { kind: 'rejected'; why: string } | { kind: 'failed'; error: unknown };

/**
 * One validated summary of `job.messages`, in as many pieces as the
 * summarising model's window needs, each folded onto the one before. Used
 * when a summary is needed now and when one is prepared ahead of time, so
 * both are made and checked the same way. Never throws.
 */
export async function summariseMessages(deps: Pick<CompactionDeps, 'complete' | 'profile' | 'log'>, job: SummaryJob, signal: AbortSignal): Promise<SummaryOutcome> {
  const { latestUser } = job;
  // Room for the instructions, the running summary and the reply comes off the summariser's window.
  const limit =
    job.window === undefined ? undefined : Math.max(1, job.window - RUNNING_SUMMARY_TOKENS - SUMMARY_RETRY_TOKENS - estimateTextTokens(SUMMARY_PROMPT) - estimateTextTokens(latestUser));
  const runs = pieces(job.messages, limit, deps.profile.toolClipChars);
  const total = (job.start?.coveredCount ?? 0) + job.messages.length;
  let summary = job.start?.summary ?? '';
  let done = job.start?.coveredCount ?? 0;
  try {
    for (const run of runs) {
      if (run.length === 0) continue;
      done += run.length;
      // A piece answers for its share of what is replaced, the last one for all of it.
      const share = done === total ? job.replacedChars : Math.floor((job.replacedChars * done) / Math.max(1, total));
      const text = renderTranscript(run, deps.profile.toolClipChars);
      const lead = `LATEST USER MESSAGE (for the ${SUMMARY_HEADING} section):\n${latestUser === '' ? '(none)' : latestUser}\n\n`;
      const attempt =
        summary === ''
          ? await checkedSummary(deps, SUMMARY_PROMPT, `${lead}CONVERSATION TO SUMMARISE:\n${text}`, share, signal)
          : await checkedSummary(deps, UPDATE_PROMPT, `${lead}SUMMARY SO FAR:\n${summary}\n\nNEWER MESSAGES TO FOLD IN:\n${text}`, share, signal);
      if (attempt.kind !== 'ok') return attempt;
      summary = attempt.summary;
    }
  } catch (error) {
    return { kind: 'failed', error };
  }
  return summary === '' ? { kind: 'rejected', why: 'empty' } : { kind: 'ok', summary };
}

/**
 * A summary made ahead of time, when it can still be used: what it covers
 * must be exactly the start of this history (same last message, same size),
 * it must not reach into the messages that are being kept, and it must pass
 * the same check as a summary made now. A fault in whoever supplies it means
 * there is none.
 */
function usablePrepared(deps: CompactionDeps, history: StoredMessage[], older: StoredMessage[]): PreparedSummary | undefined {
  if (deps.prepared === undefined) return undefined;
  let found: PreparedSummary | undefined;
  try {
    found = deps.prepared(history);
  } catch (err) {
    deps.log('a summary prepared ahead of time could not be read', err);
    return undefined;
  }
  if (found === undefined) return undefined;
  const count = found.replacedCount;
  if (!Number.isInteger(count) || count < 1 || count > older.length) return undefined;
  if (history[count - 1]?.id !== found.hidesThroughId) return undefined;
  if (charsOf(history.slice(0, count)) !== found.replacedChars) return undefined;
  const verdict = validateSummary(found.summary, found.replacedChars);
  if (!verdict.ok) {
    deps.log(`a summary prepared ahead of time was not usable: ${verdict.why}`);
    return undefined;
  }
  return { ...found, summary: found.summary.trim() };
}

/**
 * Summarises the older part of a conversation when pressure passes the
 * profile's threshold. The caller runs this where a turn starts and after
 * retention has had its pass (stubbed output can be read back, earlier turns
 * cannot, and a summary is a slow call), never after a reply: the answer
 * would look as if it were still running while a local model summarises.
 *
 * A summary is accepted only when it passes `validateSummary`. The result is
 * one record that names what it hides, so storing the summary and hiding
 * the originals is a single append and cannot be half done.
 */
export async function compactIfNeeded(deps: CompactionDeps, state: CompactionState): Promise<CompactionResult> {
  const { history, budget, signal } = state;
  const overflowing = state.afterOverflow || budget.wouldOverflow(state.measure);
  if (!overflowing && budget.pressure(state.measure) < deps.profile.at) return { compacted: false };
  if (signal.aborted) return { compacted: false };

  const trim = (failed: boolean): CompactionResult => {
    // Trimming loses content for good, so it happens only when the request cannot be sent as it is.
    if (!overflowing) return failed ? { compacted: false, failed: true } : { compacted: false };
    const cut = trimOldest(history, deps.profile.keepOnOverflow);
    if (cut.droppedThroughId === undefined) return failed ? { compacted: false, failed: true } : { compacted: false };
    const notice = trimNotice(cut.dropped);
    return {
      compacted: true,
      record: { id: deps.newId(), turnId: state.turnId, at: deps.now().toISOString(), kind: 'trim', droppedThroughId: cut.droppedThroughId, notice },
      notice,
      ...(failed ? { failed: true } : {}),
    };
  };

  // Continuity is worth nothing in a request that cannot be sent: a confirmed overflow keeps fewer recent messages.
  const keep = overflowing ? deps.profile.keepOnOverflow : deps.profile.keepRecent;
  const split = trimOldest(history, keep);
  const older = history.slice(0, split.dropped);
  const through = older[older.length - 1];
  if (through === undefined) return { compacted: false };
  const transcript = renderTranscript(older, deps.profile.toolClipChars);
  // A summary call for a handful of tokens rewrites the prompt and buys nothing.
  if (!overflowing && estimateTextTokens(transcript) < deps.profile.minReclaimTokens) return { compacted: false };

  deps.emit?.({ type: 'status', kind: 'compacting', text: 'Making room: summarising the earlier part of this conversation.' });

  if (deps.offerFacts !== undefined) {
    try {
      await deps.offerFacts(older);
    } catch (err) {
      deps.log('offering facts to memory before a summary failed', err);
    }
  }
  if (signal.aborted) return { compacted: false };

  const replacedChars = charsOf(older);
  const latestUser = latestUserText(history);
  const window = deps.summariserWindow ?? budget.window;
  const failedNotice = 'The earlier conversation could not be summarised this time. Nothing was removed.';

  // A summary written ahead of time (ledger row P-262) is taken in place of a model call. It covers the start
  // of what would be summarised now. With room to spare, it alone is used and the rest stays in full: the wait
  // is what it was written to avoid. When the request does not fit, the rest is folded onto it.
  const ready = usablePrepared(deps, history, older);
  let hidden = older;
  let summary = '';
  let mechanical = false;
  if (ready !== undefined && (ready.replacedCount === older.length || !overflowing)) {
    summary = ready.summary;
    hidden = older.slice(0, ready.replacedCount);
  } else {
    const outcome = await summariseMessages(
      deps,
      {
        messages: ready === undefined ? older : older.slice(ready.replacedCount),
        ...(ready !== undefined ? { start: { summary: ready.summary, coveredCount: ready.replacedCount } } : {}),
        replacedChars,
        latestUser,
        window,
      },
      signal,
    );
    if (outcome.kind === 'ok') summary = outcome.summary;
    else if (outcome.kind === 'cut-off') {
      deps.log('the summary was cut off twice; using the end of the conversation itself');
      mechanical = true;
    } else {
      if (outcome.kind === 'failed') {
        if (signal.aborted) return { compacted: false };
        deps.log('summarising the conversation failed', outcome.error);
      } else deps.log(`summary rejected twice: ${outcome.why}`);
      const fallback = trim(true);
      return { ...fallback, notice: fallback.notice ?? failedNotice };
    }
  }
  const last = hidden[hidden.length - 1] ?? through;

  if (mechanical) summary = mechanicalSummary(transcript, latestUser, state.ledger, history.length - hidden.length, hidden);
  const now = deps.now();
  return {
    compacted: true,
    record: {
      id: deps.newId(),
      turnId: state.turnId,
      at: now.toISOString(),
      kind: 'compaction',
      summary: wrapSummary(summary, now.toISOString().slice(0, 10), deps.survives),
      hidesThroughId: last.id,
      replacedCount: hidden.length,
    },
    notice: mechanical
      ? 'Earlier messages were shortened to save space. A full summary could not be written, so the most recent part was kept word for word.'
      : 'Earlier messages were summarised to save space.',
  };
}
