export interface SseMessage {
  event?: string;
  data: string;
}

/**
 * Incremental server-sent-events parser over a fetch body.
 *
 * Deviates from the WHATWG algorithm in one deliberate way: an event that is
 * still pending when the stream ends is delivered instead of discarded,
 * because several local model servers close the socket right after the last
 * `data:` line without the terminating blank line.
 *
 * When `signal` aborts, the iteration ends quietly; callers decide what an
 * abort means by looking at the signal themselves.
 */
export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseMessage, void, undefined> {
  const reader = body.getReader();
  // Streaming decode keeps a multi-byte character that straddles two chunks intact.
  const decoder = new TextDecoder('utf-8');
  // Every read is raced against the signal. Cancelling the reader usually
  // settles a pending read, but a server that never sends another byte must
  // not be able to keep Stop waiting, so the race does not depend on it.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    if (!signal) return;
    onAbort = () => {
      resolve('aborted');
      reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });

  let buffer = '';
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const takeEvent = (): SseMessage | undefined => {
    const name = eventName;
    const lines = dataLines;
    eventName = undefined;
    dataLines = [];
    if (lines.length === 0) return undefined;
    const data = lines.join('\n');
    return name ? { event: name, data } : { data };
  };

  /** Returns a completed event when `line` is the blank separator. */
  const feedLine = (line: string): SseMessage | undefined => {
    if (line === '') return takeEvent();
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventName = value;
    return undefined;
  };

  /** Splits complete lines off the buffer. `flush` treats the remainder as a final line. */
  function* drain(flush: boolean): Generator<SseMessage, void, undefined> {
    let start = 0;
    for (;;) {
      let end = -1;
      let next = -1;
      for (let i = start; i < buffer.length; i++) {
        const ch = buffer.charCodeAt(i);
        if (ch === 10) {
          end = i;
          next = i + 1;
          break;
        }
        if (ch === 13) {
          // A CR at the very end may be the first half of a CRLF split across chunks.
          if (i + 1 === buffer.length && !flush) break;
          end = i;
          next = buffer.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
          break;
        }
      }
      if (end === -1) break;
      const message = feedLine(buffer.slice(start, end));
      start = next;
      if (message) yield message;
    }
    buffer = buffer.slice(start);
    if (flush) {
      if (buffer !== '') feedLine(buffer);
      buffer = '';
      const message = takeEvent();
      if (message) yield message;
    }
  }

  try {
    for (;;) {
      if (signal?.aborted) return;
      const read = await Promise.race([reader.read(), aborted]);
      if (read === 'aborted' || signal?.aborted) return;
      const { done, value } = read;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      yield* drain(false);
    }
    buffer += decoder.decode();
    yield* drain(true);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    // Also runs when the consumer stops early, so the connection is released.
    reader.cancel().catch(() => undefined);
  }
}
