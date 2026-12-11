/**
 * What one turn has read, so that a repeated read is answered by the copy
 * the model can still see instead of filling its context with a second one,
 * and so that an edit against a file that has since changed is noticed.
 *
 * "Unchanged" is always checked, never assumed: the file is hashed again
 * before a read is skipped, and before an edit is allowed to rely on an
 * earlier read. What is "in view" is the loop's to say: it reports each read
 * with the id of the message that holds it, and reports when that message
 * has been stubbed out of context.
 */
import type { ReadRange, ReadTracker, ReadTrackerIo } from '../contracts';

interface View {
  messageId: string;
  /** Inclusive line range; `last` is Infinity for "to the end". */
  first: number;
  last: number;
  /** Hash of the file when this copy was read. */
  hash: string;
  evicted: boolean;
}

interface FileEntry {
  /** Hash at the most recent read; undefined once a write made that read out of date. */
  hash: string | undefined;
  views: View[];
  /** A skip was just given for this content: the next identical request runs. */
  skippedFor: string | undefined;
  /** Set while the file is being hashed again after the bot's own write. */
  settling: Promise<void> | undefined;
}

/** Lines a request asks for, as [first, last]; a line number that is not one counts as not given. */
function bounds(range: ReadRange): { first: number; last: number } {
  const line = (n: number | undefined): number | undefined => (typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined);
  let first = line(range.startLine) ?? 1;
  let last = line(range.endLine) ?? Number.POSITIVE_INFINITY;
  if (first > last) [first, last] = [last, first];
  return { first, last };
}

/** Overlapping and adjacent intervals joined, so two partial reads that together cover a range count as covering it. */
function merge(views: readonly View[]): { first: number; last: number }[] {
  const sorted = views.map((v) => ({ first: v.first, last: v.last })).sort((a, b) => a.first - b.first);
  const out: { first: number; last: number }[] = [];
  for (const span of sorted) {
    const previous = out[out.length - 1];
    if (previous !== undefined && span.first <= previous.last + 1) previous.last = Math.max(previous.last, span.last);
    else out.push(span);
  }
  return out;
}

function describeRange(view: Pick<View, 'first' | 'last'>): string {
  if (view.first === 1 && view.last === Number.POSITIVE_INFINITY) return '';
  return view.last === Number.POSITIVE_INFINITY ? ` from line ${view.first}` : ` lines ${view.first} to ${view.last}`;
}

export function createReadTracker(io: ReadTrackerIo): ReadTracker {
  const files = new Map<string, FileEntry>();
  /** messageId -> the file it showed, for placeholders. */
  const byMessage = new Map<string, { abs: string; view: View }>();

  const entryFor = (abs: string): FileEntry => {
    let entry = files.get(abs);
    if (entry === undefined) {
      entry = { hash: undefined, views: [], skippedFor: undefined, settling: undefined };
      files.set(abs, entry);
    }
    return entry;
  };

  const currentHash = async (abs: string): Promise<string | null> => {
    try {
      return await io.hashFile(abs);
    } catch {
      return null;
    }
  };

  return {
    async beforeRead(abs, range) {
      const entry = files.get(abs);
      if (entry?.settling !== undefined) await entry.settling;
      if (entry === undefined || entry.hash === undefined) return { skip: false };
      const hash = entry.hash;
      const live = entry.views.filter((view) => !view.evicted && view.hash === hash);
      if (live.length === 0) return { skip: false };
      const want = bounds(range);
      // Overlapping ranges of one file are the same content read again: an exact-match check would miss them.
      const covered = merge(live).some((span) => span.first <= want.first && span.last >= want.last);
      if (!covered) return { skip: false };
      const now = await currentHash(abs);
      if (now === null || now !== hash) {
        // It changed (or cannot be checked): the copy in view is out of date and the read must run.
        entry.hash = undefined;
        entry.skippedFor = undefined;
        return { skip: false };
      }
      const token = `${hash}:${want.first}:${want.last}`;
      // Skipped once only. Asked again, the model wants it for a reason this tracker cannot see, so it runs.
      if (entry.skippedFor === token) {
        entry.skippedFor = undefined;
        return { skip: false };
      }
      entry.skippedFor = token;
      return {
        skip: true,
        text:
          `NOT DONE: this file has not changed since you read it${describeRange(want)}, and that copy is still in your context above. ` +
          'Use it. To see a few lines again, ask for just those lines. Asking for exactly this again will read the file once more.',
      };
    },

    afterRead(abs, range, hash, messageId) {
      const entry = entryFor(abs);
      const { first, last } = bounds(range);
      // Copies of older content can no longer answer anything.
      if (entry.hash !== hash) entry.views = entry.views.filter((view) => view.hash === hash);
      entry.hash = hash;
      entry.skippedFor = undefined;
      entry.settling = undefined;
      const view: View = { messageId, first, last, hash, evicted: false };
      entry.views.push(view);
      byMessage.set(messageId, { abs, view });
    },

    onWrite(abs, contentHash) {
      const entry = entryFor(abs);
      // The bot changed it: no earlier copy shows what it holds now, so a read of it runs again.
      entry.hash = undefined;
      entry.skippedFor = undefined;
      for (const view of entry.views) view.evicted = true;
      // What the bot just wrote is what it knows the file to hold. Its hash becomes the state a later edit is
      // checked against, so a bot is not made to re-read its own write, while a change by anyone else is noticed.
      if (contentHash !== undefined) {
        // The tool said what it wrote. Nothing is read back from the disk: a change by somebody else that lands
        // right after the write would otherwise be hashed here and taken for the bot's own.
        entry.settling = undefined;
        entry.hash = contentHash;
        return;
      }
      // The tool did not say (a deletion, several files): the file is hashed as it is now. A change by somebody
      // else in the instant between the write and this hash cannot be told from the bot's own.
      const settling: Promise<void> = currentHash(abs).then((hash) => {
        if (entry.settling !== settling) return;
        entry.settling = undefined;
        // A read that finished meanwhile is newer knowledge than this hash.
        if (entry.hash === undefined && hash !== null) entry.hash = hash;
      });
      entry.settling = settling;
    },

    async staleSince(abs) {
      const entry = files.get(abs);
      if (entry?.settling !== undefined) await entry.settling;
      // Never read and never written by the bot: there is no known state to rely on.
      if (entry === undefined || entry.hash === undefined) return true;
      const now = await currentHash(abs);
      return now === null || now !== entry.hash;
    },

    hashAtRead: (abs) => files.get(abs)?.hash,

    markEvicted(messageId) {
      const found = byMessage.get(messageId);
      if (found !== undefined) found.view.evicted = true;
    },

    async placeholder(messageId) {
      const found = byMessage.get(messageId);
      // A read this tracker never saw (it was made in an earlier turn, before this tracker existed): it has
      // nothing to say. The caller keeps the wording it already has, which names the file and the lines; a
      // generic line here used to overwrite that at the start of every later turn.
      if (found === undefined) return '';
      const { abs, view } = found;
      const where = `${abs}${describeRange(view)}`;
      const now = await currentHash(abs);
      if (now === null) return `A read of ${where} was here and was removed to save room. The file can no longer be read: it may have been moved or deleted.`;
      if (now !== view.hash) return `A read of ${where} was here and was removed to save room. The file has CHANGED since then: read it again before relying on anything you remember from it.`;
      // Unchanged: never tell the model to read it again. That advice once sent models re-reading files for nothing.
      return `A read of ${where} was here and was removed to save room. The file has not changed since. Work from your notes; read it again only if you need its exact text.`;
    },
  };
}
