import { textOf } from '../../shared/events';
import type { ChatMessage, ContentPart, ImageMediaType, ToolCall } from '../../shared/events';
import { toolImageKey } from '../contracts';
import type { StoredMessage, StoredToolCall, ToolImageRef, TranscriptRecord } from '../contracts';
import { capArguments, parsedArgs, placeholderFor, shortenSearchResult } from './retention';
import type { ContextMarks, StoredToolMessage } from './retention';
import { isNoticeRecord, NOTE_PREFIX } from '../loop/notes';
import { STANDARD_PROFILE } from '../profile';

export interface RenderRequestInput {
  system: string;
  history: StoredMessage[];
  marks: ContextMarks;
  /** The app's note for this call; placed where it does not disturb the cached prefix. */
  note?: string;
  pinnedNotes?: string;
  /** The model's template rejects two messages of one role in a row: merge them. */
  strictAlternation: boolean;
  /** Keep the images of only this many newest image-bearing messages; older ones become a text note. */
  imagesNewest?: number;
  /**
   * Pictures that tool records point at by reference, already loaded and
   * scaled down by the loop for this one request. Keyed by
   * `toolImageKey(ref)` (contracts.ts). A reference with no entry here has
   * no picture to send.
   */
  toolImages?: ReadonlyMap<string, { mediaType: ImageMediaType; data: string }>;
  /**
   * How much of a clipped call argument is kept: the turn's own profile figure (`retention.argHeadChars`), the
   * same one retention used to choose what to clip. Unset means the standard profile's (P-248).
   */
  argHeadChars?: number;
}

/**
 * How many pictures one request carries at most, newest first. Pictures are
 * the most expensive thing in a prompt and a model looks at the recent ones.
 * Each is scaled down to 1,568 pixels on its long side before it gets here
 * (main's image worker, reached through the loop's `resolveToolImages` hook).
 */
export const IMAGES_NEWEST = 4;

export const IMAGE_LEFT_OUT = '[An earlier picture is no longer attached: only the newest pictures are sent.]';
/** Where a picture a tool pointed at could not be loaded or prepared. The turn goes on without it. */
export const TOOL_IMAGE_UNAVAILABLE = '[A picture from a tool call above could not be attached.]';
export const TOOL_IMAGES_LEAD = '[Pictures produced by the tool calls above.]';
export const PINNED_NOTES_LEAD = '[Your pinned notes]';
const EARLIER_LEFT_OUT = '[Earlier messages are not shown.]';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Arguments for the wire: always a plain JSON object. A stored call whose
 * arguments never parsed keeps its raw text in the transcript, but sending
 * that text again made every later request fail with the same 400 and the
 * session unrecoverable, so the wire gets `{}` instead. The model was
 * already told about the bad arguments by the call's error result.
 */
function wireArgs(call: StoredToolCall, clipHead: number | undefined): Record<string, unknown> {
  const args = parsedArgs(call);
  if (args === undefined) return {};
  let plain: unknown;
  try {
    // Through JSON and back: whatever was stored, what leaves is serialisable and carries nothing but data.
    plain = JSON.parse(JSON.stringify(args));
  } catch {
    return {};
  }
  if (!isPlainObject(plain)) return {};
  if (clipHead === undefined) return plain;
  return capArguments(plain, clipHead) ?? plain;
}

function copyParts(parts: ContentPart[]): ContentPart[] {
  return parts.map((part) =>
    part.type === 'image' ? { type: 'image', mediaType: part.mediaType, data: part.data } : { type: 'text', text: part.text },
  );
}

function copyContent(content: StoredMessage['content']): ChatMessage['content'] {
  // Content already in parts form is passed on as it is; wrapping it again nests a list inside a text part.
  return typeof content === 'string' ? content : copyParts(content);
}

function asParts(content: ChatMessage['content']): ContentPart[] {
  if (typeof content !== 'string') return content;
  return content === '' ? [] : [{ type: 'text', text: content }];
}

function joinContent(a: ChatMessage['content'], b: ChatMessage['content']): ChatMessage['content'] {
  if (typeof a === 'string' && typeof b === 'string') return a === '' ? b : b === '' ? a : `${a}\n\n${b}`;
  return [...asParts(a), ...asParts(b)];
}

function appendText(content: ChatMessage['content'], text: string): ChatMessage['content'] {
  if (typeof content === 'string') return content === '' ? text : `${content}\n\n${text}`;
  return [...content, { type: 'text', text }];
}

/**
 * A tool result as `toStoredMessages` builds it: besides the contract's
 * fields it carries the references to the pictures the tool vouched for.
 * References only, never picture data: the conversation that is kept holds
 * no pictures, and a request gets them from `toolImages` at the moment it
 * is built.
 */
type WithImageRefs = StoredMessage & { imageRefs?: ToolImageRef[] };

/**
 * The picture references of a tool result, read defensively. Only this
 * structured field counts: it is set from the tool's own `images` output by
 * the loop. Nothing in a result's text can add to it, so a file whose
 * content imitates a reference attaches nothing.
 */
function imageRefsOf(message: StoredMessage): ToolImageRef[] {
  const refs = (message as WithImageRefs).imageRefs;
  if (message.role !== 'tool' || !Array.isArray(refs)) return [];
  return refs.filter((ref) => {
    if (typeof ref !== 'object' || ref === null || typeof ref.mediaType !== 'string') return false;
    return (typeof ref.path === 'string') !== (typeof ref.sha256 === 'string');
  });
}

interface Draft {
  message: ChatMessage;
  /** A user message this renderer composed to carry tool pictures; a note is never folded into it. */
  carrier?: true;
}

/**
 * Which calls of which assistant message have a result, and which results
 * have a call. Eviction, compaction and trimming all cut the history, and a
 * result without its call (or a call without its result) makes a server
 * reject the whole request. Pairing is by position as well as id: a result
 * answers the nearest earlier call with its id, because some local servers
 * hand out the same ids again in every turn.
 */
function pairUp(history: StoredMessage[]): { answered: Map<number, Set<string>>; kept: Set<number> } {
  const answered = new Map<number, Set<string>>();
  const kept = new Set<number>();
  let open = new Map<string, number>();
  history.forEach((message, index) => {
    if (message.role === 'assistant') {
      open = new Map();
      for (const call of message.toolCalls ?? []) open.set(call.id, index);
    } else if (message.role === 'tool' && message.toolCallId !== undefined) {
      const owner = open.get(message.toolCallId);
      if (owner === undefined) return;
      // One result per call: a second one with the same id has nothing to answer.
      open.delete(message.toolCallId);
      kept.add(index);
      let ids = answered.get(owner);
      if (ids === undefined) answered.set(owner, (ids = new Set()));
      ids.add(message.toolCallId);
    }
  });
  return { answered, kept };
}

/**
 * The messages of one request: system prompt, history with marks applied,
 * and the note. A fresh copy every time: the stored conversation is never
 * changed for a request, and every message here is built field by field
 * from the wire fields alone (role, content, toolCalls, toolCallId,
 * reasoning), so ids, marks and other bookkeeping cannot leak into a request
 * whichever path sends it.
 */
export function renderRequest(input: RenderRequestInput): ChatMessage[] {
  const { history, marks } = input;
  const { answered, kept } = pairUp(history);
  const drafts: Draft[] = [];
  const limit = Math.max(0, input.imagesNewest ?? IMAGES_NEWEST);
  // The newest references are the ones the loop loaded. An older one has no picture by design; a newer one without a picture failed to load.
  const expected = new Set<string>();
  for (let i = history.length - 1; i >= 0 && expected.size < limit; i -= 1) {
    const stored = history[i];
    if (stored === undefined || !kept.has(i) || marks.stubbed[stored.id] !== undefined) continue;
    const refs = imageRefsOf(stored);
    for (let j = refs.length - 1; j >= 0 && expected.size < limit; j -= 1) {
      const ref = refs[j];
      if (ref !== undefined) expected.add(toolImageKey(ref));
    }
  }
  /** Pictures vouched for by the results of the step being walked; sent as one user message once its results end. */
  let pending: ContentPart[] = [];
  const pendNote = (text: string): void => {
    const last = pending[pending.length - 1];
    if (last?.type !== 'text' || last.text !== text) pending.push({ type: 'text', text });
  };
  const flushImages = (): void => {
    if (pending.length === 0) return;
    // Most servers reject a picture inside a tool message, so they travel in a user message right after the results.
    drafts.push({ message: { role: 'user', content: [{ type: 'text', text: TOOL_IMAGES_LEAD }, ...pending] }, carrier: true });
    pending = [];
  };

  history.forEach((stored, index) => {
    if (stored.role === 'tool') {
      if (!kept.has(index) || stored.toolCallId === undefined) return;
      const mark = marks.stubbed[stored.id];
      let content = textOf(stored.content);
      if (mark !== undefined) content = placeholderFor(stored, mark);
      else if (marks.shortened?.[stored.id] !== undefined) content = shortenSearchResult(content);
      drafts.push({ message: { role: 'tool', content, toolCallId: stored.toolCallId } });
      // Only the structured field counts. A line in a file that looks like an image marker is file content.
      if (mark === undefined) {
        for (const ref of imageRefsOf(stored)) {
          const key = toolImageKey(ref);
          const image = input.toolImages?.get(key);
          if (image !== undefined) pending.push({ type: 'image', mediaType: image.mediaType, data: image.data });
          else pendNote(expected.has(key) ? TOOL_IMAGE_UNAVAILABLE : IMAGE_LEFT_OUT);
        }
      }
      return;
    }
    flushImages();
    if (stored.role === 'user') {
      drafts.push({ message: { role: 'user', content: copyContent(stored.content) } });
      return;
    }
    const ids = answered.get(index);
    const clip = marks.argsClipped[stored.id] !== undefined ? (input.argHeadChars ?? STANDARD_PROFILE.retention.argHeadChars) : undefined;
    const calls: ToolCall[] = [];
    for (const call of stored.toolCalls ?? []) {
      if (ids?.has(call.id) !== true) continue;
      calls.push({ id: call.id, name: call.name, args: wireArgs(call, clip) });
    }
    const text = textOf(stored.content);
    // Calls whose results are gone are dropped; what the model said with them stays.
    if (calls.length === 0 && text.trim() === '') return;
    const message: ChatMessage = { role: 'assistant', content: text };
    if (calls.length > 0) message.toolCalls = calls;
    if (stored.reasoning !== undefined) message.reasoning = stored.reasoning;
    drafts.push({ message });
  });
  flushImages();

  limitImages(drafts, limit);
  const merged = mergeSameRole(drafts);
  if (input.strictAlternation) {
    // Strict templates also want the conversation to open with the user; a trim can leave the model's own message first.
    const first = merged[0];
    if (first !== undefined && first.message.role !== 'user') merged.unshift({ message: { role: 'user', content: EARLIER_LEFT_OUT } });
  }
  foldNote(merged, input);

  const out: ChatMessage[] = [];
  if (input.system !== '') out.push({ role: 'system', content: input.system });
  for (const draft of merged) out.push(draft.message);
  return out;
}

/** Keeps the newest `limit` pictures and puts a line of text where each older one was. */
function limitImages(drafts: Draft[], limit: number): void {
  let left = Math.max(0, limit);
  for (let i = drafts.length - 1; i >= 0; i -= 1) {
    const draft = drafts[i];
    if (draft === undefined || typeof draft.message.content === 'string') continue;
    const parts = draft.message.content;
    const next: ContentPart[] = [];
    for (let p = parts.length - 1; p >= 0; p -= 1) {
      const part = parts[p];
      if (part === undefined) continue;
      if (part.type !== 'image') next.unshift(part);
      else if (left > 0) {
        left -= 1;
        next.unshift(part);
      } else if (next[0]?.type !== 'text' || next[0].text !== IMAGE_LEFT_OUT) next.unshift({ type: 'text', text: IMAGE_LEFT_OUT });
    }
    draft.message = { ...draft.message, content: next };
  }
}

/**
 * Never two messages of one role in a row. A strict chat template answers
 * that with a 400, and it happens in ordinary use: a turn that failed leaves
 * a user message unanswered and the next one follows it. The second user
 * message is appended to the first; back-to-back assistant messages become
 * one. Tool results are left alone: several in a row are the normal answer
 * to several calls.
 */
function mergeSameRole(drafts: Draft[]): Draft[] {
  const out: Draft[] = [];
  for (const draft of drafts) {
    const last = out[out.length - 1];
    const a = last?.message;
    const b = draft.message;
    if (last === undefined || a === undefined || a.role !== b.role || b.role === 'tool' || b.role === 'system') {
      out.push(draft);
      continue;
    }
    if (b.role === 'user') {
      last.message = { role: 'user', content: joinContent(a.content, b.content) };
      if (draft.carrier !== true) delete last.carrier;
      continue;
    }
    // Two assistant messages meet only when the first has no calls left (its results would sit between them).
    const message: ChatMessage = { role: 'assistant', content: joinContent(a.content, b.content) };
    const calls = [...(a.toolCalls ?? []), ...(b.toolCalls ?? [])];
    if (calls.length > 0) message.toolCalls = calls;
    // Signed reasoning belongs to one exact message and cannot be replayed on a joined one.
    last.message = message;
  }
  return out;
}

/**
 * The per-request note is never stored and never sent as a user message of
 * its own after tool results: a request that ends on a user turn invites a
 * reply to it, and mid-task a reply is a turn that ends (in the earlier
 * project 4 of 8 runs kept working with a trailing note, 8 of 8 with the
 * note inside the last tool result). So it goes into the last tool result,
 * or onto the user's message when that is what the request ends with.
 *
 * The one exception: a request that would end on the model's own message.
 * A note written into the model's mouth is worse than a user turn there,
 * and a request cannot end on an assistant message for most servers, so
 * only then does the note travel as a message of its own.
 *
 * Pinned notes ride along from the second step of a turn on, which is when
 * the request ends in tool results rather than in what the user just typed.
 */
function foldNote(drafts: Draft[], input: RenderRequestInput): void {
  let index = drafts.length - 1;
  // A carrier of tool pictures sits after the results it belongs to; the note still goes into the result.
  if (drafts[index]?.carrier === true && drafts[index - 1]?.message.role === 'tool') index -= 1;
  const target = drafts[index];
  const laterStep = target !== undefined && target.message.role !== 'user';
  const pieces: string[] = [];
  const pinned = input.pinnedNotes?.trim() ?? '';
  if (pinned !== '' && laterStep) pieces.push(`${PINNED_NOTES_LEAD}\n${pinned}`);
  const note = input.note?.trim() ?? '';
  if (note !== '') pieces.push(note);
  if (pieces.length === 0) return;
  const text = pieces.join('\n\n');
  if (target !== undefined && (target.message.role === 'tool' || target.message.role === 'user')) {
    target.message = { ...target.message, content: appendText(target.message.content, text) };
    return;
  }
  drafts.push({ message: { role: 'user', content: text } });
}

/**
 * The model's view of a transcript: user, assistant and tool records as
 * messages, with everything a compaction or trim record hides left out and
 * the summary in its place. A summary is a user-role message: a second
 * system message in the middle of a conversation confuses some local models.
 */
export function toStoredMessages(records: TranscriptRecord[]): StoredMessage[] {
  let out: StoredMessage[] = [];
  const hide = (throughId: string, standIn: StoredMessage): void => {
    const at = out.findIndex((message) => message.id === throughId);
    // An id that is not there hides nothing; the stand-in still tells the model something is missing.
    out = [standIn, ...(at === -1 ? out : out.slice(at + 1))];
  };
  for (const record of records) {
    const base = { id: record.id, turnId: record.turnId, at: record.at };
    switch (record.kind) {
      case 'user':
        out.push({ ...base, role: 'user', content: record.content, ...(record.steered === true ? { kind: 'steer' as const } : {}) });
        break;
      case 'assistant': {
        const calls = record.toolCalls ?? [];
        // A call that failed before producing anything left a record for the page, not something to send back.
        if (record.content === '' && calls.length === 0) break;
        const message: StoredMessage = { ...base, role: 'assistant', content: record.content };
        if (calls.length > 0) message.toolCalls = calls;
        if (record.opaque !== undefined) message.reasoning = record.opaque;
        out.push(message);
        break;
      }
      case 'tool': {
        const message: StoredToolMessage & WithImageRefs = { ...base, role: 'tool', content: record.modelText, toolCallId: record.callId, toolName: record.name, ok: record.ok };
        if (record.durable !== undefined) message.durable = record.durable;
        if (record.spill !== undefined) message.spill = record.spill;
        // References only (a path inside the workspace, or a quarantine hash): the picture is loaded when a request is built.
        if (record.images !== undefined && record.images.length > 0) message.imageRefs = record.images.map((ref) => ({ ...ref }));
        out.push(message);
        break;
      }
      case 'compaction':
        hide(record.hidesThroughId, { ...base, role: 'user', content: record.summary, kind: 'summary' });
        break;
      case 'trim':
        // The same line the user sees, marked so the model does not take it for something the user typed.
        hide(record.droppedThroughId, { ...base, role: 'user', content: `${NOTE_PREFIX} ${record.notice}`, kind: 'notice' });
        break;
      case 'status':
        // Only a notice written for the model (a delivery from the task inbox) is part of its view; every other status line is for the page.
        if (isNoticeRecord(record)) out.push({ ...base, role: 'user', content: record.modelText, kind: 'notice' });
        break;
      case 'turn-end':
      case 'title':
        break;
    }
  }
  return out;
}
