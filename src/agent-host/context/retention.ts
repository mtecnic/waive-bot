import { canonicalJson } from '../../shared/canonical';
import { textOf } from '../../shared/events';
import type { ImageMediaType } from '../../shared/events';
import type { ReadTracker, StoredMessage, StoredToolCall, ToolRecord } from '../contracts';

/**
 * The side table of what the model no longer sees in full. Marks point at
 * transcript record ids; the stored content itself is never rewritten and
 * nothing here is ever sent in a request.
 */
export interface ContextMarks {
  /**
   * Tool results replaced by a stub, by message id. `text` is the stub once
   * the read tracker has worded it (whether the file changed since); without
   * it the request renderer words the stub from the message itself.
   */
  stubbed: Record<string, { reason: 'pressure' | 'superseded'; chars: number; text?: string }>;
  /** Assistant messages whose tool-call arguments are shown only by their head. */
  argsClipped: Record<string, true>;
  /** Search results shown with every line shortened: the tier before a stub. */
  shortened?: Record<string, true>;
}

export interface RetentionThresholds {
  high: number;
  low: number;
  minEvictChars: number;
  protectIterations: number;
  argHeadChars: number;
}

export interface Retention {
  /**
   * Stubs the oldest large tool output until pressure is under `low`, once
   * it has passed `high`. `measureOf` prices a candidate set of marks.
   */
  apply(
    view: StoredMessage[],
    measureOf: (marks: ContextMarks) => number,
    iteration: number,
  ): { changed: boolean; marks: ContextMarks };
  /** JSON for sessions/<id>.marks.json. */
  serialize(): string;
  load(json: string): void;
  /**
   * Tells the read tracker which reads left the model's view and takes its
   * wording for their stubs (whether the file changed since). Optional to
   * call: without it the stubs name where the content can be read again and
   * make no claim about the file's state.
   */
  settle?(view: StoredMessage[], tracker: Pick<ReadTracker, 'markEvicted' | 'placeholder'>): Promise<{ changed: boolean; marks: ContextMarks }>;
}

/**
 * What a tool result carries beyond the contract's `StoredMessage`, taken
 * from its transcript record by `toStoredMessages`. The request renderer
 * builds wire messages field by field, so none of this can reach a request.
 */
export interface ToolResultDetail {
  ok?: boolean;
  /** Where the same content can be read again. */
  durable?: ToolRecord['durable'];
  /** The spill file holding the whole output. */
  spill?: string;
  /** Pictures the tool itself vouched for, already loaded. Never taken from the result's text. */
  images?: { mediaType: ImageMediaType; data: string }[];
}

export type StoredToolMessage = StoredMessage & ToolResultDetail;

export function emptyMarks(): ContextMarks {
  return { stubbed: {}, argsClipped: {} };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The detail of a tool result, read defensively: a history built elsewhere simply has none. */
export function toolDetail(message: StoredMessage): ToolResultDetail {
  if (message.role !== 'tool') return {};
  const m = message as StoredToolMessage;
  const out: ToolResultDetail = {};
  if (typeof m.ok === 'boolean') out.ok = m.ok;
  if (isPlainObject(m.durable) && typeof m.durable.path === 'string') out.durable = m.durable;
  if (typeof m.spill === 'string' && m.spill !== '') out.spill = m.spill;
  if (Array.isArray(m.images)) out.images = m.images;
  return out;
}

/** A call's arguments as an object, or undefined when what was stored is not one. */
export function parsedArgs(call: StoredToolCall): Record<string, unknown> | undefined {
  if (isPlainObject(call.args)) return call.args;
  if (call.argsError !== undefined || call.truncated === true || call.argsText === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(call.argsText);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const fmt = (n: number): string => n.toLocaleString('en-US');

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/**
 * Old call arguments with their long string values cut to a head. Only
 * strings long enough to matter are cut, so a path survives whole and a file
 * body does not. The result is built from the parsed object, which is what
 * keeps it valid JSON: a server rejects a call it cannot parse on every
 * request until the call leaves the window. Undefined when nothing was cut.
 */
export function capArguments(args: Record<string, unknown>, head: number): Record<string, unknown> | undefined {
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && value.length > head * 2) {
      out[key] = `${value.slice(0, head)}… [${fmt(value.length - head)} more characters not shown]`;
      changed = true;
    } else {
      out[key] = value;
    }
  }
  return changed ? out : undefined;
}

/** Longest line of a shortened search result. */
const SHORT_LINE_CHARS = 140;
export const SHORTENED_HEADER = '[Older search result: long lines shortened]';

/** The middle tier for search results: every hit stays, each line loses its long tail. */
export function shortenSearchResult(text: string): string {
  const out = [SHORTENED_HEADER];
  for (const line of text.split('\n')) out.push(line.length > SHORT_LINE_CHARS ? `${line.slice(0, SHORT_LINE_CHARS - 3)}...` : line);
  return out.join('\n');
}

function isSearchTool(name: string | undefined): boolean {
  return name !== undefined && name.includes('search');
}

function rangeWords(durable: NonNullable<ToolResultDetail['durable']>): string {
  if (durable.startLine === undefined) return '';
  return durable.endLine !== undefined && durable.endLine >= durable.startLine
    ? ` lines ${durable.startLine}-${durable.endLine}`
    : ` from line ${durable.startLine}`;
}

/**
 * What stands in for a result the model no longer sees. It says what the
 * result was and how to get the content back (the file and lines it came
 * from, or the saved copy). It never tells the model to read a file again
 * as a matter of course: that advice, given for unchanged files, made a
 * model re-read one file until its steps ran out. Whether the file changed
 * since is the read tracker's knowledge and arrives through `mark.text`.
 */
export function placeholderFor(message: StoredMessage, mark: ContextMarks['stubbed'][string]): string {
  if (mark.text !== undefined && mark.text !== '') return mark.text;
  const name = message.toolName ?? 'tool';
  const detail = toolDetail(message);
  const size = `${fmt(mark.chars)} characters`;
  if (mark.reason === 'superseded') {
    const what = detail.durable !== undefined ? `${name} '${detail.durable.path}'${rangeWords(detail.durable)}` : `${name} result`;
    return `[${what} (${size}): not shown. The same call was made again later; its newer result is further down.]`;
  }
  if (detail.durable !== undefined) {
    return (
      `[${name} '${detail.durable.path}'${rangeWords(detail.durable)} (${size}): no longer shown, to save room. ` +
      'The file still holds this content. If you need its exact text, read only the lines you need.]'
    );
  }
  const body = textOf(message.content);
  const saved = detail.spill !== undefined ? ` The full output is saved: read_file '${detail.spill}'.` : '';
  if (detail.ok === false) {
    return `[${name} error (${size}): no longer shown, to save room.${saved} It began: "${oneLine(body, 120)}"]`;
  }
  const hint = detail.spill !== undefined ? ' Do not repeat the call for facts you already have.' : ` It began: "${oneLine(body, 120)}"`;
  return `[${name} result (${size}): no longer shown, to save room.${saved}${hint}]`;
}

type Act = 'shorten' | 'stub' | 'args';

interface Candidate {
  id: string;
  index: number;
  /** 0 replaced by a newer identical call, 1 failed calls, 2 the rest, 3 files the model keeps coming back to. */
  cls: number;
  act: Act;
  reason: 'pressure' | 'superseded';
  chars: number;
}

const PHASE: Record<Act, number> = { shorten: 0, stub: 1, args: 1 };
const KIND: Record<Act, number> = { shorten: 0, stub: 0, args: 1 };

/**
 * Where the protected tail starts: the newest `protect` steps that produced
 * tool results, and everything after them. Counted from steps with results,
 * so a retry that added none (a cut-off call, an empty reply) does not push
 * the last real results out of protection.
 */
function protectedFrom(view: StoredMessage[], protect: number): number {
  let from = view.length;
  let left = protect;
  for (let i = view.length - 1; i >= 0 && left > 0; i -= 1) {
    const message = view[i];
    if (message === undefined || message.role !== 'assistant' || (message.toolCalls?.length ?? 0) === 0) continue;
    const ids = new Set(message.toolCalls?.map((call) => call.id));
    let answered = false;
    for (let j = i + 1; j < view.length; j += 1) {
      const next = view[j];
      if (next === undefined || next.role === 'assistant') break;
      if (next.role === 'tool' && next.toolCallId !== undefined && ids.has(next.toolCallId)) {
        answered = true;
        break;
      }
    }
    if (!answered) continue;
    from = i;
    left -= 1;
  }
  return from;
}

function candidates(view: StoredMessage[], marks: ContextMarks, t: RetentionThresholds): Candidate[] {
  const from = protectedFrom(view, t.protectIterations);
  /** The call behind each result. Ids can repeat across turns, so a result belongs to the nearest earlier call with its id. */
  const callOf = new Map<number, StoredToolCall>();
  const open = new Map<string, StoredToolCall>();
  view.forEach((message, index) => {
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) open.set(call.id, call);
    else if (message.role === 'tool' && message.toolCallId !== undefined) {
      const call = open.get(message.toolCallId);
      if (call !== undefined) callOf.set(index, call);
    }
  });

  const keyOf = (index: number, message: StoredMessage): string | undefined => {
    const call = callOf.get(index);
    const args = call === undefined ? undefined : parsedArgs(call);
    if (call === undefined || args === undefined) return undefined;
    try {
      return `${message.toolName ?? call.name}\n${canonicalJson(args)}`;
    } catch {
      return undefined;
    }
  };
  const pathOf = (index: number): string | undefined => {
    const call = callOf.get(index);
    const args = call === undefined ? undefined : parsedArgs(call);
    return typeof args?.path === 'string' ? args.path : undefined;
  };

  /** Index of the newest successful result of each distinct call; how often each path was read. */
  const newest = new Map<string, number>();
  const reads = new Map<string, number>();
  view.forEach((message, index) => {
    if (message.role !== 'tool') return;
    const key = keyOf(index, message);
    if (key !== undefined && toolDetail(message).ok !== false) newest.set(key, index);
    const path = pathOf(index);
    if (path !== undefined && message.toolName?.startsWith('read') === true) reads.set(path, (reads.get(path) ?? 0) + 1);
  });

  const out: Candidate[] = [];
  for (let index = 0; index < from; index += 1) {
    const message = view[index];
    if (message === undefined) continue;
    if (message.role === 'tool') {
      if (marks.stubbed[message.id] !== undefined) continue;
      const chars = textOf(message.content).length;
      // A stub of a short result would save next to nothing and cost the content.
      if (chars <= t.minEvictChars) continue;
      const key = keyOf(index, message);
      const later = key === undefined ? undefined : newest.get(key);
      const path = pathOf(index);
      let cls = 2;
      let reason: Candidate['reason'] = 'pressure';
      if (later !== undefined && later > index) {
        cls = 0;
        reason = 'superseded';
      } else if (toolDetail(message).ok === false) cls = 1;
      else if (path !== undefined && (reads.get(path) ?? 0) >= 2) cls = 3;
      if (cls !== 0 && isSearchTool(message.toolName) && marks.shortened?.[message.id] === undefined) {
        out.push({ id: message.id, index, cls, act: 'shorten', reason, chars });
      }
      out.push({ id: message.id, index, cls, act: 'stub', reason, chars });
    } else if (message.role === 'assistant' && marks.argsClipped[message.id] === undefined) {
      const long = (message.toolCalls ?? []).some((call) => {
        const args = parsedArgs(call);
        return args !== undefined && capArguments(args, t.argHeadChars) !== undefined;
      });
      if (long) out.push({ id: message.id, index, cls: 2, act: 'args', reason: 'pressure', chars: 0 });
    }
  }
  // Least recently used first inside a class: position is use order, since nothing here is touched after it is written.
  return out.sort((a, b) => a.cls - b.cls || PHASE[a.act] - PHASE[b.act] || a.index - b.index || KIND[a.act] - KIND[b.act]);
}

function withCandidates(marks: ContextMarks, list: Candidate[], count: number): ContextMarks {
  const next: ContextMarks = { stubbed: { ...marks.stubbed }, argsClipped: { ...marks.argsClipped }, shortened: { ...(marks.shortened ?? {}) } };
  for (const c of list.slice(0, count)) {
    if (c.act === 'stub') next.stubbed[c.id] = { reason: c.reason, chars: c.chars };
    else if (c.act === 'shorten') (next.shortened ??= {})[c.id] = true;
    else next.argsClipped[c.id] = true;
  }
  return next;
}

function sanitiseMarks(value: unknown): ContextMarks {
  const marks = emptyMarks();
  if (!isPlainObject(value)) return marks;
  if (isPlainObject(value.stubbed)) {
    for (const [id, entry] of Object.entries(value.stubbed)) {
      if (!isPlainObject(entry) || typeof entry.chars !== 'number') continue;
      const reason = entry.reason === 'superseded' ? 'superseded' : 'pressure';
      marks.stubbed[id] = { reason, chars: entry.chars, ...(typeof entry.text === 'string' ? { text: entry.text } : {}) };
    }
  }
  if (isPlainObject(value.argsClipped)) for (const id of Object.keys(value.argsClipped)) marks.argsClipped[id] = true;
  if (isPlainObject(value.shortened)) {
    marks.shortened = {};
    for (const id of Object.keys(value.shortened)) marks.shortened[id] = true;
  }
  return marks;
}

/**
 * Retention by pressure, never by age: a conversation that fits is sent as
 * it is. Past `high` the older tool output is marked in one batch until the
 * request is under `low`, and the marks stay, so between batches each
 * request starts with the same bytes as the one before and a local server
 * keeps its cache. (Pruning by age made a model re-read one file until it
 * ran out of steps.)
 *
 * This depends on nothing optional: no memory, no notes tool, no read
 * tracker and no spill store has to exist for a conversation to shed weight.
 */
export function createRetention(thresholds: RetentionThresholds): Retention {
  let marks = emptyMarks();
  const told = new Set<string>();
  /**
   * The least a pass must reclaim, as a share of the budget: a quarter of
   * the band between the two thresholds. A pass that rewrites the prompt for
   * less costs the server its cache for nothing; the first version of this
   * idea in the earlier project made five one-message passes in a row.
   *
   * Together with the band this is the hysteresis: a pass that reached the
   * low mark is not followed by another until the transcript has regrown to
   * the high mark, and one that could not reach it is not followed by
   * another until enough new output has left the protected tail to be worth
   * a rewrite.
   */
  const minGain = Math.max(0, (thresholds.high - thresholds.low) / 4);

  return {
    apply(view, measureOf) {
      const before = measureOf(marks);
      if (!(before >= thresholds.high)) return { changed: false, marks };

      const list = candidates(view, marks, thresholds);
      if (list.length === 0) return { changed: false, marks };
      const all = measureOf(withCandidates(marks, list, list.length));
      // Not worth a rewrite. Summarising or trimming is the caller's next step.
      if (before - all < minGain) return { changed: false, marks };
      // The fewest candidates, in order, that bring the request under the low mark. More marks never cost more.
      let count = list.length;
      if (all <= thresholds.low) {
        let lo = 1;
        let hi = list.length;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (measureOf(withCandidates(marks, list, mid)) <= thresholds.low) hi = mid;
          else lo = mid + 1;
        }
        count = lo;
      }
      marks = withCandidates(marks, list, count);
      return { changed: true, marks };
    },

    serialize() {
      return JSON.stringify({ version: 1, marks });
    },

    load(json) {
      try {
        const parsed: unknown = JSON.parse(json);
        if (!isPlainObject(parsed) || parsed.version !== 1) return;
        marks = sanitiseMarks(parsed.marks);
      } catch {
        // Marks are decisions that can be made again; a damaged file only costs one cache miss.
      }
    },

    async settle(view, tracker) {
      let changed = false;
      const next: ContextMarks = { ...marks, stubbed: { ...marks.stubbed } };
      for (const message of view) {
        const mark = next.stubbed[message.id];
        // Only reads have a file whose state can be checked; a superseded copy points at its newer one instead.
        if (mark === undefined || mark.reason !== 'pressure' || toolDetail(message).durable === undefined) continue;
        try {
          if (!told.has(message.id)) {
            told.add(message.id);
            tracker.markEvicted(message.id);
          }
          const text = await tracker.placeholder(message.id);
          // Empty means the tracker never saw this read (it comes from an earlier turn): the saved wording,
          // which names the path and the range, stays as it is and the request prefix stays the same bytes.
          if (text !== '' && text !== mark.text) {
            next.stubbed[message.id] = { ...mark, text };
            changed = true;
          }
        } catch {
          // The stub the renderer words on its own stays in place.
        }
      }
      if (changed) marks = next;
      return { changed, marks };
    },
  };
}
