import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { SpillOwner, SpillRef, SpillStore } from '../contracts';
import type { LoopProfile } from '../profile';

/**
 * How the note inside a preview begins. Kept word for word: the executor,
 * the read tool and later code recognise a preview by it.
 */
export const SPILL_MARKER_PREFIX = '[Output shortened: lines ';

const SPILL_FILE = /^spill-\d{13}-\d{4}-[a-z0-9-]{1,40}\.txt$/;
const SESSION_DIR = /^[a-zA-Z0-9_-]{1,64}$/;
const BOT_DIR = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The command runner keeps a bot's private home and temp folder beside its sessions; a session may not take their names. */
const RESERVED_DIRS = new Set(['home', 'tmp']);
const MARKER = /\[Output shortened: lines (\d+)-(\d+) of (\d+) are not shown\. The full output \((\d+) bytes\) is saved: read_file '([^'\n]+)' with start_line and end_line\.\]/;

/** The note that stands where lines were left out of a preview. */
export function spillMarker(ref: SpillRef, fromLine: number, toLine: number): string {
  return `${SPILL_MARKER_PREFIX}${fromLine}-${toLine} of ${ref.lines} are not shown. The full output (${ref.bytes} bytes) is saved: read_file '${ref.path}' with start_line and end_line.]`;
}

/** What a preview's note says, or null when the text holds none. */
export function parseSpillMarker(text: string): { fromLine: number; toLine: number; lines: number; bytes: number; path: string } | null {
  const match = MARKER.exec(text);
  if (match === null) return null;
  return { fromLine: Number(match[1]), toLine: Number(match[2]), lines: Number(match[3]), bytes: Number(match[4]), path: match[5] ?? '' };
}

function countLines(text: string): number {
  if (text === '') return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
  // A final newline ends the last line; it does not start another.
  return text.endsWith('\n') ? lines - 1 : lines;
}

function label(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return clean === '' ? 'output' : clean;
}

export interface SpillQuestion {
  /** The result text as captured (bounded only by the hard byte cap). */
  text: string;
  /** Absolute path the content was read from, for results that are a file read. */
  readPath?: string;
  /** The result has a durable copy already (a file in the workspace): its record names path and range. */
  durable?: boolean;
  /** The tool said the result must reach the model whole. */
  spillExempt?: boolean;
}

/**
 * Whether a result goes to a spill file. Two cases never do, however long:
 * - a read of a spill file: spilling it again gives a preview of a preview,
 *   and the model can then never reach the content;
 * - content that already has a durable copy (a file that was read): a
 *   second copy started a chain of recalls in the earlier project. Its stub
 *   points at the original path and lines instead.
 */
export function shouldSpill(question: SpillQuestion, store: Pick<SpillStore, 'isSpillPath'>, limits: Pick<LoopProfile['results'], 'spillAtChars'>): boolean {
  if (question.spillExempt === true || question.durable === true) return false;
  if (question.readPath !== undefined && store.isSpillPath(question.readPath)) return false;
  return question.text.length > limits.spillAtChars;
}

/**
 * Large tool output goes to a file under `<scratchRoot>/<botId>/<sessionId>/`
 * and the model gets a preview plus the path, which the read tool accepts.
 *
 * The bot id is part of the path because the sandbox policy lets a bot read
 * only `<scratchRoot>/<its own id>`: one shared folder let any bot read
 * what another bot's tools had returned.
 *
 * The order is capture, spill, preview: `spill` is given the whole captured
 * output and writes all of it, and only then is the preview cut from it. An
 * output cut first and spilled afterwards saves a file that is missing
 * exactly the part the model will ask for.
 */
export function createSpillStore(scratchRoot: string, limits: LoopProfile['results']): SpillStore {
  const root = resolve(scratchRoot);
  let sequence = 0;

  const dirFor = (owner: SpillOwner): string => {
    // Both ids become folder names; anything that could step outside the bot's own scratch folder is refused.
    if (!BOT_DIR.test(owner.botId)) throw new Error('Invalid bot id for a spill file.');
    if (!SESSION_DIR.test(owner.sessionId) || RESERVED_DIRS.has(owner.sessionId)) throw new Error('Invalid session id for a spill file.');
    return join(root, owner.botId, owner.sessionId);
  };

  const prune = async (owner: SpillOwner): Promise<void> => {
    const dir = dirFor(owner);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => SPILL_FILE.test(name));
    } catch {
      return;
    }
    // Names start with the time written and a counter, so name order is age order.
    names.sort();
    const extra = names.length - limits.maxSpills;
    for (const name of names.slice(0, Math.max(0, extra))) await rm(join(dir, name), { force: true }).catch(() => undefined);
  };

  return {
    async spill(owner, what, text) {
      const dir = dirFor(owner);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      sequence = (sequence + 1) % 10_000;
      const name = `spill-${String(Date.now()).padStart(13, '0')}-${String(sequence).padStart(4, '0')}-${label(what)}.txt`;
      const path = join(dir, name);
      await writeFile(path, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      const info = await stat(path);
      await prune(owner);
      return { path, lines: countLines(text), bytes: info.size };
    },

    preview(text, ref) {
      const lines = text.split('\n');
      if (lines.length > 0 && lines[lines.length - 1] === '' && text.endsWith('\n')) lines.pop();
      const clipLine = (line: string): string =>
        line.length > limits.lineClip ? `${line.slice(0, limits.lineClip)} [... ${line.length - limits.lineClip} more characters on this line]` : line;

      // Whole lines only: half a line of a table or a JSON document reads as a different, wrong value.
      let head = 0;
      let used = 0;
      while (head < lines.length) {
        const cost = Math.min(lines[head]?.length ?? 0, limits.lineClip) + 1;
        if (head > 0 && used + cost > limits.head) break;
        used += cost;
        head += 1;
      }
      let tail = 0;
      used = 0;
      while (head + tail < lines.length) {
        const cost = Math.min(lines[lines.length - 1 - tail]?.length ?? 0, limits.lineClip) + 1;
        if (used + cost > limits.tail) break;
        used += cost;
        tail += 1;
      }
      const omitted = lines.length - head - tail;
      const shown = lines.map(clipLine);
      if (omitted <= 0) {
        // Every line fits; only over-long lines were clipped, and the file still has them whole.
        const whole = shown.join('\n');
        return whole === text || `${whole}\n` === text
          ? text
          : `${whole}\n[Long lines were shortened. The full output (${ref.bytes} bytes) is saved: read_file '${ref.path}'.]`;
      }
      return [...shown.slice(0, head), spillMarker(ref, head + 1, head + omitted), ...shown.slice(lines.length - tail)].join('\n');
    },

    isSpillPath(abs) {
      const full = resolve(abs);
      if (!full.startsWith(root + sep) || !SPILL_FILE.test(basename(full))) return false;
      // Exactly <root>/<bot>/<session>/<file>: nothing deeper or shallower counts.
      return dirname(dirname(dirname(full))) === root;
    },

    prune,
  };
}
