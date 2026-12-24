/**
 * Which reply is being read aloud, across all messages of the page: one at a
 * time. What the owner asks for comes at once; replies that are read by
 * themselves wait for the one before, so two bots in a group chat are both
 * heard to the end.
 */
interface Reader {
  stop(): void;
}

let current: Reader | null = null;
let waiting: { reader: Reader; start(): void }[] = [];

/** The owner asked for this one: it takes the place of whatever is read or waits. */
export function readNow(reader: Reader, start: () => void): void {
  stopReading();
  current = reader;
  start();
}

/** A reply that is read by itself: now, or after the one before it. */
export function readInTurn(reader: Reader, start: () => void): void {
  if (current === null) {
    current = reader;
    start();
  } else waiting.push({ reader, start });
}

/** To be called when a reader is done, was stopped or could not begin. */
export function readingEnded(reader: Reader): void {
  if (current !== reader) return;
  current = null;
  // A moment later: when a whole conversation is closed, the ones that wait are taken away first.
  queueMicrotask(() => {
    if (current !== null) return;
    const next = waiting.shift();
    if (next !== undefined) readInTurn(next.reader, next.start);
  });
}

/** Its message is gone from the page. */
export function forgetReader(reader: Reader): void {
  waiting = waiting.filter((entry) => entry.reader !== reader);
  reader.stop();
  readingEnded(reader);
}

/** The owner pressed Stop, talks or writes: silence, and the microphone does not hear a reply. */
export function stopReading(): void {
  waiting = [];
  const reader = current;
  current = null;
  reader?.stop();
}
