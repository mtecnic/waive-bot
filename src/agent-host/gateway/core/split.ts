/**
 * Cutting a long reply into messages. Platform-independent: the caller says
 * how long one message may be (2,000 on Discord, 4,096 on Telegram).
 */

const FENCE = '```';
const FENCE_CLOSE = `\n${FENCE}`;

interface FenceState {
  open: boolean;
  /** Text after the opening backticks, e.g. "ts". */
  lang: string;
}

/** Walks the lines of `text` and reports whether it ends inside a code block. */
function fenceAfter(text: string, start: FenceState): FenceState {
  let state = start;
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith(FENCE)) continue;
    if (state.open) state = { open: false, lang: '' };
    else {
      // "```code```" on one line opens and closes again.
      const rest = trimmed.slice(FENCE.length);
      if (rest.includes(FENCE)) continue;
      // Only a short plain word is a language tag; anything else is code that happens to follow the fence.
      state = { open: true, lang: /^[A-Za-z0-9_+#.-]{1,20}$/.test(rest.trim()) ? rest.trim() : '' };
    }
  }
  return state;
}

function lastIndexOfAny(text: string, needles: readonly string[]): number {
  let best = -1;
  for (const needle of needles) {
    const at = text.lastIndexOf(needle);
    if (at !== -1 && at + needle.length > best) best = at + needle.length;
  }
  return best;
}

/** Where to cut `window`: paragraph, then line, then sentence, then word; a hard cut only when nothing else exists. */
function breakPoint(window: string): number {
  // A break very near the start would produce a tiny message followed by a full one.
  const min = Math.floor(window.length * 0.3);
  const paragraph = window.lastIndexOf('\n\n');
  if (paragraph >= min) return paragraph;
  const line = window.lastIndexOf('\n');
  if (line >= min) return line;
  const sentence = lastIndexOfAny(window, ['. ', '! ', '? ']);
  if (sentence >= min) return sentence;
  const space = window.lastIndexOf(' ');
  if (space >= min) return space;
  let cut = window.length;
  // Never cut between the two halves of an emoji or other astral character.
  const before = window.charCodeAt(cut - 1);
  if (before >= 0xd800 && before <= 0xdbff) cut -= 1;
  return cut;
}

/**
 * Splits a reply into messages no longer than `limit`. A code block that
 * crosses a boundary is closed at the end of one message and reopened (with
 * its language) at the start of the next, so each message renders correctly.
 * Cutting is decided from the start of the text only, so while a reply is
 * still streaming the earlier messages never change.
 */
export function splitMessage(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  let fence: FenceState = { open: false, lang: '' };

  while (rest.length > 0) {
    const prefix = fence.open ? `${FENCE}${fence.lang}\n` : '';
    if (prefix.length + rest.length <= limit) {
      chunks.push(prefix + rest);
      break;
    }
    // Room is kept for closing a code block even if this piece turns out not to need it.
    const room = limit - prefix.length - FENCE_CLOSE.length;
    const window = rest.slice(0, room);
    const cut = Math.max(1, breakPoint(window));
    const body = rest.slice(0, cut).trimEnd();
    const after = fenceAfter(body, fence);
    if (body.length > 0) chunks.push(prefix + body + (after.open ? FENCE_CLOSE : ''));
    fence = after;
    rest = rest.slice(cut).replace(/^\s*\n/, '');
    if (!fence.open) rest = rest.trimStart();
  }
  return chunks;
}
