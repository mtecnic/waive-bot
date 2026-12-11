import { randomUUID } from 'node:crypto';
import type { PendingCall } from '../contracts';

/**
 * Recovers tool calls that a model wrote as text. Local servers do this when
 * their tool parser does not match the model's chat template: the call then
 * arrives in the reply's content instead of as a call. Everything here is a
 * function of its input; the only state is the diagnostic counters at the end.
 */

/** More than this in one reply is treated as a model gone wrong, and the rest is not run. */
const MAX_PROMOTED_CALLS = 5;

const TOOL_CALL_TAG_RE = /<tool_call>\s*(\{[\s\S]*?\})\s*(?:<\/tool_call>|$)/g;
const FUNCTION_TAG_RE = /<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/g;
const PARAMETER_RE = /<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/g;
const JSON_FENCE_RE = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
/** The marker some templates put before their calls, and the end-of-message token one family puts after them. */
const CALL_PREFIX_RE = /^\s*(?:\[TOOL_CALLS\]|<\|python_tag\|>)\s*/;
const CALL_SUFFIX_RE = /\s*<\|eo[mt]_id\|>\s*$/;
/** Keys a call written as JSON may have. Any other key means the object is data, not a call. */
const CALL_KEYS = new Set(['name', 'arguments', 'parameters', 'id', 'type']);
/** How a call written as JSON starts, also inside a fence or as the first of an array. */
const JSON_CALL_START_RE = /^(?:```(?:json)?\s*)?\[?\s*\{\s*"name"\s*:\s*"([^"]*)"/;
const OPEN_FUNCTION_RE = /<function=([\w.-]+)>(?![\s\S]*<\/function>)/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Fixes the mistakes local models make most in tool arguments, without
 * guessing at missing content: a Markdown fence around the object, a missing
 * comma between members, a trailing comma, and raw newlines or tabs inside a
 * string. It never adds a closing quote or bracket: that repair once turned a
 * cut-off file write into a runnable call that emptied the file.
 */
function repairText(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('```')) {
    const newline = text.indexOf('\n');
    text = newline === -1 ? '' : text.slice(newline + 1).trimEnd();
    if (text.endsWith('```')) text = text.slice(0, -3);
  }
  let out = '';
  let inString = false;
  let escaped = false;
  /** Last character written outside a string that was not white space. */
  let lastSignificant = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        lastSignificant = '"';
      } else if (ch === '\n' || ch === '\r' || ch === '\t') {
        out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : '\\t';
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      // A string that starts right after a finished value has lost its comma.
      if (/["\d}\]el]/.test(lastSignificant)) out += ',';
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      const rest = text.slice(i + 1).trimStart();
      if (rest.startsWith('}') || rest.startsWith(']')) continue;
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
    out += ch;
  }
  return out;
}

/**
 * Light repair of almost-JSON arguments. Never closes quotes or brackets, and
 * never touches a truncated call: `{ ok: false }` is the answer there, always.
 * When repair does not produce valid JSON the answer is `{ ok: false }` and
 * the caller keeps the original parse error for the model.
 */
export function repairJsonArgs(raw: string, context: { truncated: boolean }): { ok: true; value: unknown } | { ok: false } {
  if (context.truncated) return { ok: false };
  if (raw.trim() === '') return { ok: false };
  const unwrap = (value: unknown): unknown => {
    // Arguments encoded twice: a JSON string that itself holds the object.
    if (typeof value === 'string') {
      try {
        const inner: unknown = JSON.parse(value);
        if (isPlainObject(inner)) return inner;
      } catch {
        // Not doubly encoded; it is just a string.
      }
    }
    return value;
  };
  try {
    return { ok: true, value: unwrap(JSON.parse(raw)) };
  } catch {
    // Repair below.
  }
  const repaired = repairText(raw);
  if (repaired === raw) return { ok: false };
  try {
    const value = unwrap(JSON.parse(repaired));
    counters.repaired += 1;
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function stripCallPrefix(text: string): string {
  return text.replace(CALL_PREFIX_RE, '');
}

type Extracted = { name: string; args: Record<string, unknown> } | null;

/** A call object: an offered name plus `arguments` or `parameters`, as an object or a JSON string. */
function extractCall(value: unknown, offered: ReadonlySet<string>): Extracted {
  if (!isPlainObject(value)) return null;
  const name = value.name;
  if (typeof name !== 'string' || !offered.has(name)) return null;
  let args: unknown = 'arguments' in value ? value.arguments : value.parameters !== undefined ? value.parameters : {};
  if (typeof args === 'string') {
    const parsed = repairJsonArgs(args, { truncated: false });
    if (!parsed.ok) return null;
    args = parsed.value;
  }
  if (!isPlainObject(args)) return null;
  return { name, args };
}

function hasOnlyCallKeys(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => CALL_KEYS.has(key));
}

function toPending(found: { name: string; args: Record<string, unknown> }[]): PendingCall[] {
  return found.slice(0, MAX_PROMOTED_CALLS).map((call, index) => ({
    // Random, not positional: an id that repeats in a later turn would pair a result with the wrong call.
    id: `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    name: call.name,
    args: call.args,
    argsText: JSON.stringify(call.args),
    index,
  }));
}

/**
 * Finds tool calls a model wrote as text and turns them into calls. Formats
 * are tried in a fixed order and the first that matches decides:
 * `<tool_call>{…}</tool_call>`; `<function=name><parameter=…>`; fenced JSON
 * holding only call keys; a whole reply that is one call or an array of
 * calls, optionally after `[TOOL_CALLS]` or `<|python_tag|>`.
 *
 * All or nothing: when any item of the matching format is malformed or names
 * a tool that was not offered, the text is left untouched and null is
 * returned, so half of a batch never runs. The caller must only use this when
 * the server returned no native call.
 */
export function promoteTextCalls(text: string, offeredNames: string[]): { calls: PendingCall[]; cleanedText: string } | null {
  if (text === '' || offeredNames.length === 0) return null;
  const offered = new Set(offeredNames);
  const content = stripCallPrefix(text);
  const jsonStart = /^\s*[[{]/.test(content);
  if (!content.includes('<') && !content.includes('```') && !jsonStart) return null;

  const done = (found: { name: string; args: Record<string, unknown> }[], cleaned: string): { calls: PendingCall[]; cleanedText: string } => {
    counters.promoted += Math.min(found.length, MAX_PROMOTED_CALLS);
    return { calls: toPending(found), cleanedText: cleaned.trim() };
  };

  // 1. <tool_call>{...}</tool_call>
  const tagged = [...content.matchAll(TOOL_CALL_TAG_RE)];
  if (tagged.length > 0) {
    const found: { name: string; args: Record<string, unknown> }[] = [];
    for (const match of tagged) {
      const parsed = repairJsonArgs(match[1] ?? '', { truncated: false });
      const call = parsed.ok ? extractCall(parsed.value, offered) : null;
      if (call === null) return null;
      found.push(call);
    }
    return done(found, content.replace(TOOL_CALL_TAG_RE, ''));
  }

  // 2. <function=name><parameter=key>value</parameter></function>
  const functions = [...content.matchAll(FUNCTION_TAG_RE)];
  if (functions.length > 0) {
    const found: { name: string; args: Record<string, unknown> }[] = [];
    for (const match of functions) {
      const name = match[1] ?? '';
      const body = match[2] ?? '';
      if (!offered.has(name)) return null;
      let args: Record<string, unknown> = {};
      for (const parameter of body.matchAll(PARAMETER_RE)) args[parameter[1] ?? ''] = (parameter[2] ?? '').trim();
      if (Object.keys(args).length === 0 && body.trim() !== '') {
        const parsed = repairJsonArgs(body, { truncated: false });
        if (!parsed.ok || !isPlainObject(parsed.value)) return null;
        args = parsed.value;
      }
      found.push({ name, args });
    }
    return done(found, content.replace(FUNCTION_TAG_RE, ''));
  }

  // 3. Fenced JSON shaped exactly like a call. A fence holding anything else is an example or data and is left alone.
  {
    const found: { name: string; args: Record<string, unknown> }[] = [];
    let cleaned = content;
    for (const match of content.matchAll(JSON_FENCE_RE)) {
      const parsed = repairJsonArgs(match[1] ?? '', { truncated: false });
      if (!parsed.ok || !isPlainObject(parsed.value)) continue;
      if (!('name' in parsed.value) || !hasOnlyCallKeys(parsed.value)) continue;
      const call = extractCall(parsed.value, offered);
      if (call === null) return null;
      found.push(call);
      cleaned = cleaned.replace(match[0], '');
    }
    if (found.length > 0) return done(found, cleaned);
  }

  // 4. The whole reply is one call written as JSON, or an array of them.
  if (jsonStart) {
    const parsed = repairJsonArgs(content.replace(CALL_SUFFIX_RE, '').trim(), { truncated: false });
    if (!parsed.ok) return null;
    const items: unknown[] = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
    if (items.length === 0) return null;
    const found: { name: string; args: Record<string, unknown> }[] = [];
    for (const item of items) {
      if (!isPlainObject(item) || !hasOnlyCallKeys(item)) return null;
      if (!('arguments' in item) && !('parameters' in item)) return null;
      const call = extractCall(item, offered);
      if (call === null) return null;
      found.push(call);
    }
    return done(found, '');
  }
  return null;
}

/**
 * Splits text at the start of a tool call that was cut off mid-way, so the
 * half call is not shown as prose and is never continued as text (the joined
 * call would be saved as the answer). `cut` is false when the reply is not
 * cut inside a call, or when the call's JSON is whole after all: promotion
 * then takes it.
 *
 * With `offeredNames`, a reply that merely starts like JSON with a "name"
 * key counts only when that name is a tool that was offered.
 */
export function splitCutToolCall(text: string, offeredNames?: string[]): { before: string; cut: boolean; name?: string } {
  const none = { before: text, cut: false };
  const offered = offeredNames === undefined ? null : new Set(offeredNames);
  const knows = (name: string): boolean => offered === null || offered.has(name);
  const body = stripCallPrefix(text).trim();
  if (body === '') return none;

  let at: number;
  const open = text.lastIndexOf('<tool_call>');
  const fn = OPEN_FUNCTION_RE.exec(text);
  if (open !== -1 && text.indexOf('</tool_call>', open) === -1) at = open;
  else if (fn !== null && knows(fn[1] ?? '')) at = fn.index;
  else {
    const start = JSON_CALL_START_RE.exec(body);
    if (start === null || !knows(start[1] ?? '')) return none;
    at = 0;
  }

  const tail = text.slice(at);
  if (!tail.startsWith('<function=')) {
    const json = stripCallPrefix(tail.replace(/^<tool_call>/, ''))
      .replace(CALL_SUFFIX_RE, '')
      .trim()
      .replace(/^```(?:json)?\s*/, '')
      .replace(/\s*```$/, '');
    try {
      JSON.parse(json);
      return none;
    } catch {
      // Cut in the middle.
    }
  }
  const named = /"name"\s*:\s*"([^"]+)"/.exec(tail) ?? /^<function=([\w.-]+)>/.exec(tail);
  counters.cutCalls += 1;
  const result: { before: string; cut: boolean; name?: string } = { before: text.slice(0, at), cut: true };
  if (named?.[1] !== undefined) result.name = named[1];
  return result;
}

export interface CallTagFilter {
  /** Returns the part of `text` that is safe to show now; call-tag text is held back. */
  push(text: string): string;
  /** What is still held. The caller shows it only when it turned out not to be a call. */
  flush(): string;
}

const OPENERS = ['<tool_call>', '<function=', '[TOOL_CALLS]', '<|python_tag|>'] as const;
const CLOSERS: Record<string, string | null> = {
  '<tool_call>': '</tool_call>',
  '<function=': '</function>',
  // These two mark the rest of the reply as calls; there is nothing that closes them.
  '[TOOL_CALLS]': null,
  '<|python_tag|>': null,
};

/** Length of the longest tail of `text` that is the beginning of an opener. */
function partialOpenerLength(text: string): number {
  let longest = 0;
  for (const opener of OPENERS) {
    const max = Math.min(opener.length - 1, text.length);
    for (let n = max; n > longest; n -= 1) {
      if (text.endsWith(opener.slice(0, n))) {
        longest = n;
        break;
      }
    }
  }
  return longest;
}

/**
 * Keeps call tags off the page while a reply streams. Text that could be the
 * start of a tag is held until it is clear what it is; a complete tag block
 * is never passed on. What was held is available from `flush`, so a block
 * that turns out not to be a call can still be shown. The stored reply is
 * built from the model's text, not from this filter's output.
 */
export function createCallTagFilter(): CallTagFilter {
  let buffer = '';
  /** The closer being waited for, null for "to the end of the reply", undefined when not inside a block. */
  let waitingFor: string | null | undefined;
  let held = '';

  const drain = (): string => {
    let out = '';
    for (;;) {
      if (waitingFor !== undefined) {
        if (waitingFor === null) {
          held += buffer;
          buffer = '';
          return out;
        }
        const end = buffer.indexOf(waitingFor);
        if (end === -1) {
          // The closer itself may arrive in pieces: keep a tail that could be its beginning.
          let keep = Math.min(waitingFor.length - 1, buffer.length);
          while (keep > 0 && !buffer.endsWith(waitingFor.slice(0, keep))) keep -= 1;
          held += buffer.slice(0, buffer.length - keep);
          buffer = buffer.slice(buffer.length - keep);
          return out;
        }
        held += buffer.slice(0, end + waitingFor.length);
        buffer = buffer.slice(end + waitingFor.length);
        waitingFor = undefined;
        continue;
      }
      let first = -1;
      let opener = '';
      for (const candidate of OPENERS) {
        const at = buffer.indexOf(candidate);
        if (at !== -1 && (first === -1 || at < first)) {
          first = at;
          opener = candidate;
        }
      }
      if (first === -1) {
        const keep = partialOpenerLength(buffer);
        out += buffer.slice(0, buffer.length - keep);
        buffer = buffer.slice(buffer.length - keep);
        return out;
      }
      out += buffer.slice(0, first);
      buffer = buffer.slice(first);
      waitingFor = CLOSERS[opener] ?? null;
    }
  };

  return {
    push(text) {
      buffer += text;
      return drain();
    },
    flush() {
      const rest = held + buffer;
      held = '';
      buffer = '';
      waitingFor = undefined;
      return rest;
    },
  };
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

const counters = { promoted: 0, repaired: 0, cutCalls: 0 };
const perModel = new Map<string, number>();

export type RepairKind = 'promoted' | 'repaired' | 'cut-call';

/**
 * Adds to the count kept for one model. The loop calls this, since only it
 * knows which model answered. This is the evidence for which models need the
 * text-call fallback, so it must be visible and not only logged.
 */
export function countRepair(model: string, kind: RepairKind, n = 1): void {
  if (n <= 0) return;
  const key = `${model} ${kind}`;
  perModel.set(key, (perModel.get(key) ?? 0) + n);
}

/**
 * How often each kind of repair was applied since start-up, for the
 * self-check and diagnostics. Keys are "<providerId/modelId> <kind>" for
 * per-model counts, plus the totals `promoted`, `repaired` and `cutCalls`.
 */
export function repairCounts(): Record<string, number> {
  return { ...counters, ...Object.fromEntries(perModel) };
}

/** Tests only. */
export function resetRepairCounts(): void {
  counters.promoted = 0;
  counters.repaired = 0;
  counters.cutCalls = 0;
  perModel.clear();
}
