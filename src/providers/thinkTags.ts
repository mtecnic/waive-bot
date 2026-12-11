export interface ThinkTagPiece {
  /**
   * 'reclaim': text already emitted as content turned out to be reasoning (a
   * closing tag arrived with no opener); the caller retracts it and relabels it.
   */
  kind: 'text' | 'reasoning' | 'reclaim';
  text: string;
}

export interface ThinkTagSplitter {
  push(text: string): ThinkTagPiece[];
  /** Whatever was held back as a possible partial tag. */
  flush(): ThinkTagPiece[];
}

/**
 * How much text a reply may have produced and still be turned into reasoning
 * by a late closing tag. Past this the reply is settled as an answer: a
 * closing tag that arrives later is ordinary text. It bounds what the
 * splitter remembers, and it is the size of the adapter's hold-back buffer
 * for model families whose template opens the thinking block in the prompt.
 */
export const THINK_RECLAIM_CHARS = 6_000;

/** Length of the longest tail of `text` that could be the start of one of `tags`. */
function partialTagSuffix(text: string, tags: readonly string[]): number {
  let longest = 0;
  for (const tag of tags) longest = Math.max(longest, tag.length - 1);
  for (let size = Math.min(longest, text.length); size > 0; size--) {
    const tail = text.slice(text.length - size);
    if (tags.some((tag) => tag.startsWith(tail))) return size;
  }
  return 0;
}

/**
 * Routes inline thinking tags in content to reasoning across chunk
 * boundaries. One splitter per attempt; never reused for a retry.
 * Defaults: `<think>` and `</think>`.
 *
 * A tag may be cut anywhere between two chunks, so a tail that could be the
 * start of a tag is held back until the next chunk settles it.
 *
 * Some chat templates open the thinking block in the prompt, so the server
 * sends only "reasoning…</think>answer". A closing tag before any opener
 * therefore means everything so far was reasoning: the splitter returns one
 * `reclaim` piece holding the text it had already handed out as `text`,
 * followed by the rest as `reasoning`. Once an opener was seen, a reclaim
 * happened or THINK_RECLAIM_CHARS of text went out, a bare closing tag is
 * just text.
 */
export function createThinkTagSplitter(tags: { open?: string; close?: string } = {}): ThinkTagSplitter {
  const open = tags.open ?? '<think>';
  const close = tags.close ?? '</think>';
  let buffer = '';
  let inside = false;
  /** An opener or a reclaim was seen, or too much text went out: no reclaim from here on. */
  let settled = false;
  /** Text handed out while a reclaim was still possible. */
  let emitted = '';

  const add = (pieces: ThinkTagPiece[], kind: ThinkTagPiece['kind'], text: string): void => {
    if (text === '') return;
    if (kind === 'text' && !settled) {
      emitted += text;
      if (emitted.length > THINK_RECLAIM_CHARS) {
        settled = true;
        emitted = '';
      }
    }
    const last = pieces[pieces.length - 1];
    if (last && last.kind === kind && kind !== 'reclaim') last.text += text;
    else pieces.push({ kind, text });
  };

  return {
    push(text) {
      buffer += text;
      const pieces: ThinkTagPiece[] = [];
      for (;;) {
        if (inside) {
          const at = buffer.indexOf(close);
          if (at !== -1) {
            add(pieces, 'reasoning', buffer.slice(0, at));
            buffer = buffer.slice(at + close.length);
            inside = false;
            continue;
          }
        } else {
          const openAt = buffer.indexOf(open);
          const closeAt = settled ? -1 : buffer.indexOf(close);
          if (closeAt !== -1 && (openAt === -1 || closeAt < openAt)) {
            const before = emitted;
            settled = true;
            emitted = '';
            if (before !== '') pieces.push({ kind: 'reclaim', text: before });
            add(pieces, 'reasoning', buffer.slice(0, closeAt));
            buffer = buffer.slice(closeAt + close.length);
            continue;
          }
          if (openAt !== -1) {
            add(pieces, 'text', buffer.slice(0, openAt));
            buffer = buffer.slice(openAt + open.length);
            inside = true;
            settled = true;
            emitted = '';
            continue;
          }
        }
        const watched = inside ? [close] : settled ? [open] : [open, close];
        const hold = partialTagSuffix(buffer, watched);
        const out = hold > 0 ? buffer.slice(0, buffer.length - hold) : buffer;
        buffer = hold > 0 ? buffer.slice(buffer.length - hold) : '';
        add(pieces, inside ? 'reasoning' : 'text', out);
        return pieces;
      }
    },
    flush() {
      const rest = buffer;
      buffer = '';
      if (rest === '') return [];
      return [{ kind: inside ? 'reasoning' : 'text', text: rest }];
    },
  };
}
