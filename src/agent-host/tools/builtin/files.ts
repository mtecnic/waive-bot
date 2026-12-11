import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import vm from 'node:vm';
import { z } from 'zod';
import type { ImageMediaType } from '../../../shared/events';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import { createRevisionStore, writeFileAtomic } from '../../workspace/revisions';
import { applyForm, captureForm, stripBom } from '../../workspace/textForm';
import { withFileLock } from '../../workspace/writeLock';
import { STANDARD_PROFILE } from '../../profile';
import { contentCapChars } from '../guardrails';
import { PERMANENT_NOTE, REFUSAL_PREFIX, RETRY_NOTE, RefusedBeforeAsking, refusalText } from '../refusals';
import { clampedInt } from '../schema';
import { looksBinary, nearbyReader } from './editApply';
import { checkSyntax, syntaxWarning } from './syntaxCheck';
import { createTrash, inspectPath, isTrashPath } from './trash';

/**
 * The file tools: read, list, search, write and delete, all inside the
 * folders the bot's policy allows. Every path goes through
 * `ctx.workspace.resolve`, and the resolved path it returns is the one used.
 *
 * What the model gets back is kept small on purpose. A read returns numbered
 * lines once (not raw text and numbered text together, which doubled the cost
 * of every read in the earlier project); a write returns one line and never
 * the content it was just sent.
 */

export const READ_DEFAULT_LINES = 500;
export const READ_MAX_LINES = 5000;
export const READ_LINE_CLIP = 2000;
/** Room left for the header, the footer and the status line inside the cap on one result. */
const READ_SLACK_CHARS = 400;
const READ_MAX_FILE_BYTES = 50 * 1024 * 1024;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Folders that hold tool state, not the user's work: never listed and never searched. */
const STATE_FOLDERS = new Set(['.git', '.hg', '.svn', '.trash', '.waivebot']);
/** Folders that are listed by name but not entered unless asked for directly: they are large and rarely the point. */
const BULKY_FOLDERS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.cache', 'dist', 'build', 'out', 'target']);

const IMAGE_TYPES: Record<string, ImageMediaType> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export function formatSize(bytes: number): string {
  const n = Math.max(0, bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

/** Calls on one file keep the order they were issued in, however the path was spelled. */
const fileKey = (path: string): string => `file:${path.replace(/\\/g, '/').replace(/^\.\//, '')}`;

const refused = (text: string, summary: string): ToolOutput => ({ ok: false, status: 'policy_refused', modelText: text, summary, meta: { spillExempt: true } });

const displayPath = (rel: string): string => (rel === '' ? '.' : rel);

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

const ReadArgs = z.object({
  path: z.string().min(1).max(4096).describe('The file to read, inside the workspace'),
  start_line: z.number().int().min(0).optional().describe('First line to return, counting from 1. Leave out to start at the top'),
  end_line: z.number().int().min(0).optional().describe('Last line to return. Leave out (or 0) to read to the end of the file'),
  limit: clampedInt(1, READ_MAX_LINES, `How many lines to return when end_line is not given; ${READ_DEFAULT_LINES} when left out`).optional(),
});
type ReadArgs = z.infer<typeof ReadArgs>;

/**
 * How much text one read may return. It is the executor's own cap on a file
 * read (a share of the model's window when that is small), so a read stops
 * at a whole line with a footer saying where to go on, instead of having its
 * middle cut out afterwards, which would leave the footer claiming lines the
 * model never saw.
 */
export function readBudgetChars(ctx: ToolRunContext): number {
  let window: number | undefined;
  try {
    window = ctx.services.meter.snapshot({ taskId: ctx.taskId, botId: ctx.botId }).context?.window;
  } catch {
    window = undefined;
  }
  return Math.max(1000, contentCapChars(STANDARD_PROFILE.results, window) - READ_SLACK_CHARS);
}

/** Each read gets its own id in the tracker. The loop does not tell a tool which message will hold its result. */
let readSeq = 0;

export const readFileTool: ToolSpec<ReadArgs> = {
  name: 'read_file',
  description:
    `Read a text file. Returns numbered lines: ${READ_DEFAULT_LINES} by default, at most ${READ_MAX_LINES} in one call, and fewer when the lines are long; the result says where to go on. Use start_line and end_line (or limit) for a part of a long file. ` +
    'The line numbers can be used with edit_file.',
  category: 'files',
  effect: 'read',
  schema: ReadArgs,
  timeoutMs: 30_000,
  maxInputBytes: 16_000,
  maxOutputBytes: 400_000,
  network: 'none',
  contentKind: 'own-file',
  sequenceKeys: (args) => [fileKey(args.path)],

  async run(args, ctx): Promise<ToolOutput> {
    const resolved = await ctx.workspace.resolve(args.path, 'read');
    if (!resolved.ok) return refused(resolved.refusal, 'Not read: that location cannot be used');
    const { abs, rel } = resolved;
    const stat = await lstat(abs).catch(() => null);
    if (stat === null) return { ok: false, modelText: refusalText('notFound'), summary: `Not read: ${rel} does not exist` };
    if (stat.isDirectory()) return { ok: false, modelText: refusalText('isDirectory'), summary: `Not read: ${displayPath(rel)} is a folder` };

    const imageType = IMAGE_TYPES[extname(abs).toLowerCase()];
    if (imageType !== undefined && stat.size <= IMAGE_MAX_BYTES) {
      return {
        ok: true,
        modelText: `${rel} is a picture (${formatSize(stat.size)}). It is attached for you to look at.`,
        summary: `Looked at ${rel}`,
        images: [{ path: abs, mediaType: imageType }],
        meta: { read: [abs], spillExempt: true },
      };
    }
    if (stat.size > READ_MAX_FILE_BYTES) {
      return {
        ok: false,
        modelText: `${refusalText('tooLarge')}\nThis one is ${formatSize(stat.size)}, which is more than even a range can be read from. Use search_files to find the part you need.`,
        summary: `Not read: ${rel} is too large`,
      };
    }

    // A line number that is not one (0, or left out) counts as not given: end_line 0 means "to the end",
    // never an empty read.
    const startArg = args.start_line !== undefined && args.start_line >= 1 ? args.start_line : undefined;
    const endArg = args.end_line !== undefined && args.end_line >= 1 ? args.end_line : undefined;

    const data = await readFile(abs);
    if (looksBinary(data)) return { ok: false, modelText: refusalText('binaryFile'), summary: `Not read: ${rel} is not text` };
    const hash = sha256(data);
    const lines = stripBom(data.toString('utf8')).split('\n');
    // A file that ends with a line break has no extra empty last line.
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;

    let first = startArg ?? 1;
    let last = endArg !== undefined ? Math.min(total, endArg) : Math.min(total, first + (args.limit ?? READ_DEFAULT_LINES) - 1);
    if (endArg !== undefined && first > last && last >= 1) [first, last] = [last, first];
    if (last - first + 1 > READ_MAX_LINES) last = first + READ_MAX_LINES - 1;

    // Asked of the tracker with the lines this call would really return, so "the top 500 lines again" is
    // recognised as a repeat even though no range was given.
    const wanted = first === 1 && last >= total ? {} : { startLine: first, endLine: Math.max(first, last) };
    const before = await ctx.readTracker.beforeRead(abs, wanted);
    if (before.skip) {
      return {
        ok: false,
        status: 'skipped',
        modelText: before.text ?? `${REFUSAL_PREFIX}This file has not changed since you read it. ${PERMANENT_NOTE} Use the copy of it above instead of reading it again.`,
        summary: `Not read again: ${rel} has not changed since it was read`,
        meta: { spillExempt: true },
      };
    }

    const budget = readBudgetChars(ctx);
    const out: string[] = [];
    let chars = 0;
    let shownLast = first - 1;
    for (let number = first; number <= last; number += 1) {
      const raw = (lines[number - 1] ?? '').replace(/\r$/, '');
      const clipped = raw.length > READ_LINE_CLIP ? `${raw.slice(0, READ_LINE_CLIP)} [… ${raw.length - READ_LINE_CLIP} more characters on this line]` : raw;
      const numbered = `${String(number).padStart(4)}| ${clipped}`;
      if (chars + numbered.length + 1 > budget && out.length > 0) break;
      out.push(numbered);
      chars += numbered.length + 1;
      shownLast = number;
    }

    const where = displayPath(rel);
    let header: string;
    if (total === 0) header = `Contents of ${where} (empty file):`;
    else if (first > total) header = `Contents of ${where}: the file has only ${total} line${total === 1 ? '' : 's'}, so there is nothing at line ${first}.`;
    else header = `Contents of ${where} (lines ${first}-${shownLast} of ${total}, ${formatSize(data.byteLength)}):`;
    const parts = [header, ...out];
    if (shownLast < total && first <= total) {
      parts.push(`[Lines ${shownLast + 1}-${total} are not shown. To go on, call read_file with start_line=${shownLast + 1}.]`);
    }

    const shownRange = { startLine: first, endLine: shownLast };
    const whole = first === 1 && shownLast >= total;
    if (out.length > 0 || total === 0) {
      readSeq += 1;
      ctx.readTracker.afterRead(abs, whole ? {} : shownRange, hash, `read:${ctx.turnId}:${readSeq}`);
    }
    return {
      ok: true,
      modelText: parts.join('\n'),
      summary: total === 0 ? `Read ${where} (empty)` : `Read ${where} (lines ${first}-${shownLast} of ${total})`,
      meta: {
        read: [abs],
        contentHash: hash,
        // The content can be read again from the file, so the copy in the conversation may later be replaced by a stub.
        durable: { path: where, ...(whole ? {} : shownRange), hash },
      },
    };
  },
};

// ---------------------------------------------------------------------------
// list_files
// ---------------------------------------------------------------------------

const LIST_MAX_ENTRIES = 400;

const ListArgs = z.object({
  path: z.string().max(4096).optional().describe('The folder to list. Leave out for the workspace folder'),
  depth: clampedInt(1, 5, 'How many levels of folders to show; 2 when left out').optional(),
});
type ListArgs = z.infer<typeof ListArgs>;

export const listFilesTool: ToolSpec<ListArgs> = {
  name: 'list_files',
  description: 'List the files and folders in a folder, with sizes. Shows two levels by default and stops at a few hundred entries; list a subfolder to see more of it.',
  category: 'files',
  effect: 'read',
  schema: ListArgs,
  timeoutMs: 30_000,
  maxInputBytes: 16_000,
  maxOutputBytes: 100_000,
  network: 'none',
  contentKind: 'own-file',

  async run(args, ctx): Promise<ToolOutput> {
    const resolved = await ctx.workspace.resolve(args.path ?? '.', 'list');
    if (!resolved.ok) return refused(resolved.refusal, 'Not listed: that location cannot be used');
    const stat = await lstat(resolved.abs).catch(() => null);
    const where = displayPath(resolved.rel);
    if (stat === null) return { ok: false, modelText: refusalText('notFound'), summary: `Not listed: ${where} does not exist` };
    if (!stat.isDirectory()) {
      return { ok: true, modelText: `${where} is a file (${formatSize(stat.size)}), not a folder. Use read_file to read it.`, summary: `${where} is a file` };
    }
    const maxDepth = args.depth ?? 2;
    const lines: string[] = [];
    let more = 0;
    const prefix = resolved.rel === '' ? '' : `${resolved.rel}/`;

    const walk = async (dir: string, shown: string, depth: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (ctx.signal.aborted) return;
        if (entry.isDirectory() && STATE_FOLDERS.has(entry.name)) continue;
        if (lines.length >= LIST_MAX_ENTRIES) {
          more += 1;
          continue;
        }
        const full = join(dir, entry.name);
        const name = `${shown}${entry.name}`;
        if (entry.isSymbolicLink()) {
          // A link is named, never followed: what it points to may be outside the folders this bot may use.
          lines.push(`${name}  (link)`);
        } else if (entry.isDirectory()) {
          if (BULKY_FOLDERS.has(entry.name) || depth >= maxDepth) {
            lines.push(`${name}/`);
          } else {
            lines.push(`${name}/`);
            // Each folder is checked before it is entered, so a protected folder inside a readable one stays closed.
            const inner = await ctx.workspace.resolve(full, 'list');
            if (inner.ok) await walk(inner.abs, `${name}/`, depth + 1);
          }
        } else {
          const size = await lstat(full).then(
            (s) => s.size,
            () => 0,
          );
          lines.push(`${name}  ${formatSize(size)}`);
        }
      }
    };
    await walk(resolved.abs, prefix, 1);

    if (lines.length === 0) return { ok: true, modelText: `Files in ${where}: the folder is empty.`, summary: `Listed ${where} (empty)` };
    const head = `Files in ${where} (${lines.length}${more > 0 ? '+' : ''} entries, ${maxDepth} level${maxDepth === 1 ? '' : 's'} deep):`;
    if (more > 0) lines.push(`[${more} more entries are not listed. List a subfolder, or use search_files to find a file by name.]`);
    return { ok: true, modelText: `${head}\n${lines.join('\n')}`, summary: `Listed ${where} (${lines.length}${more > 0 ? '+' : ''} entries)` };
  },
};

// ---------------------------------------------------------------------------
// search_files
// ---------------------------------------------------------------------------

export const SEARCH_MAX_CONTEXT = 5;
export const SEARCH_LINE_CLIP = 300;
const SEARCH_MAX_RESULTS = 200;
const SEARCH_DEFAULT_RESULTS = 50;
const SEARCH_MAX_FILES = 5000;
const SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Under the executor's cap on one result, so the list of matches is cut here, at a whole line, with a note. */
const SEARCH_MAX_OUTPUT_CHARS = 18_000;
const SEARCH_TIME_BUDGET_MS = 20_000;
/** One file's worth of matching may take this long. A pattern that needs more is refused as too slow. */
const REGEX_FILE_TIMEOUT_MS = 400;

const SearchArgs = z.object({
  pattern: z.string().min(1).max(500).describe('The text to look for'),
  path: z.string().max(4096).optional().describe('The folder (or one file) to search. Leave out for the whole workspace'),
  regex: z.boolean().optional().describe('Treat pattern as a regular expression. Plain text when left out'),
  case_sensitive: z.boolean().optional(),
  file_glob: z.string().max(200).optional().describe('Only search files whose path matches, e.g. "*.md" or "notes/**/*.txt"'),
  context: clampedInt(0, SEARCH_MAX_CONTEXT, 'Lines to show before and after each match').optional(),
  max_results: clampedInt(1, SEARCH_MAX_RESULTS, `Matches to return; ${SEARCH_DEFAULT_RESULTS} when left out`).optional(),
});
type SearchArgs = z.infer<typeof SearchArgs>;

/** A glob as an anchored pattern. Built character by character; only `*`, `**` and `?` mean anything. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i] ?? '';
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          out += '(?:[^/]*/)*';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

/** One output line, never longer than the clip: a long line is shown around its match. */
export function clipAround(line: string, matchAt: number, clip = SEARCH_LINE_CLIP): string {
  if (line.length <= clip) return line;
  const from = Math.max(0, Math.min(matchAt - Math.floor(clip / 3), line.length - clip));
  return `${from > 0 ? '…' : ''}${line.slice(from, from + clip)}${from + clip < line.length ? `… [${line.length} characters on this line]` : ''}`;
}

class SlowPatternError extends Error {}

/** Finds the matching lines of one file: [index, where in the line]. */
type LineMatcher = (lines: readonly string[], cap: number) => [number, number][];

function literalMatcher(pattern: string, caseSensitive: boolean): LineMatcher {
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  return (lines, cap) => {
    const out: [number, number][] = [];
    for (let i = 0; i < lines.length && out.length < cap; i += 1) {
      const line = lines[i] ?? '';
      const at = (caseSensitive ? line : line.toLowerCase()).indexOf(needle);
      if (at !== -1) out.push([i, at]);
    }
    return out;
  };
}

/**
 * A pattern from a model can take longer than the age of the universe on the
 * wrong line. The matching runs where it can be interrupted: a script with a
 * time limit, which stops a runaway pattern instead of freezing the app.
 */
function regexMatcher(pattern: string, caseSensitive: boolean): LineMatcher {
  const re = new RegExp(pattern, caseSensitive ? '' : 'i');
  const sandbox: { re: RegExp; lines: readonly string[]; cap: number; out: [number, number][] } = { re, lines: [], cap: 0, out: [] };
  const context = vm.createContext(sandbox);
  const script = new vm.Script('out = []; for (let i = 0; i < lines.length && out.length < cap; i++) { const m = re.exec(lines[i]); if (m) out.push([i, m.index]); }');
  return (lines, cap) => {
    sandbox.lines = lines;
    sandbox.cap = cap;
    try {
      script.runInContext(context, { timeout: REGEX_FILE_TIMEOUT_MS });
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new SlowPatternError();
      throw err;
    }
    return sandbox.out;
  };
}

export const searchFilesTool: ToolSpec<SearchArgs> = {
  name: 'search_files',
  description:
    'Search the text of files for a word or phrase (or a regular expression). Returns matching lines as path:line: text. ' +
    'Long lines are shortened around the match. Finding nothing is a normal result, not an error.',
  category: 'files',
  effect: 'read',
  schema: SearchArgs,
  timeoutMs: 40_000,
  maxInputBytes: 16_000,
  maxOutputBytes: 120_000,
  network: 'none',
  contentKind: 'own-file',

  async run(args, ctx): Promise<ToolOutput> {
    const resolved = await ctx.workspace.resolve(args.path ?? '.', 'list');
    if (!resolved.ok) return refused(resolved.refusal, 'Not searched: that location cannot be used');
    const rootStat = await lstat(resolved.abs).catch(() => null);
    if (rootStat === null) return { ok: false, modelText: refusalText('notFound'), summary: `Not searched: ${displayPath(resolved.rel)} does not exist` };

    const caseSensitive = args.case_sensitive === true;
    let matcher: LineMatcher;
    try {
      matcher = args.regex === true ? regexMatcher(args.pattern, caseSensitive) : literalMatcher(args.pattern, caseSensitive);
    } catch {
      return {
        ok: false,
        modelText: `FAILED: The pattern is not a valid regular expression. ${RETRY_NOTE} Correct it, or search for plain text by leaving regex out.`,
        summary: 'Not searched: the pattern is not a valid regular expression',
      };
    }
    const glob = args.file_glob !== undefined && args.file_glob.trim() !== '' ? globToRegExp(args.file_glob.trim()) : null;
    const globOnName = glob !== null && !(args.file_glob ?? '').includes('/');
    const context = args.context ?? 0;
    const maxResults = args.max_results ?? SEARCH_DEFAULT_RESULTS;
    const deadline = Date.now() + SEARCH_TIME_BUDGET_MS;

    const out: string[] = [];
    let outChars = 0;
    let matches = 0;
    let filesSearched = 0;
    let filesWithMatches = 0;
    // Set from inside the helpers below; the cast keeps the compiler from assuming it stays null.
    let stopped = null as 'results' | 'files' | 'time' | 'size' | null;
    const push = (line: string): void => {
      out.push(line);
      outChars += line.length + 1;
    };

    const searchFile = async (abs: string, rel: string, size: number): Promise<void> => {
      if (size > SEARCH_MAX_FILE_BYTES) return;
      if (glob !== null && !glob.test(globOnName ? basename(rel) : rel)) return;
      let data: Buffer;
      try {
        // The first stretch decides whether it is text, before the whole file is read.
        const handle = await open(abs, 'r');
        try {
          const head = Buffer.alloc(Math.min(size, 8192));
          await handle.read(head, 0, head.length, 0);
          if (looksBinary(head)) return;
          data = await handle.readFile();
        } finally {
          await handle.close();
        }
      } catch {
        return;
      }
      filesSearched += 1;
      const lines = stripBom(data.toString('utf8')).split('\n');
      const found = matcher(lines, maxResults - matches);
      if (found.length === 0) return;
      filesWithMatches += 1;
      let lastShown = -1;
      for (const [index, at] of found) {
        // Clipped here, in the tool: one 600,000-character line once went out whole, six times over, because
        // the clipping had been left to the search backend.
        const from = Math.max(lastShown + 1, index - context);
        if (context > 0 && lastShown !== -1 && from > lastShown + 1) push('--');
        for (let i = from; i < index; i += 1) push(`${rel}-${i + 1}- ${clipAround((lines[i] ?? '').replace(/\r$/, ''), 0)}`);
        push(`${rel}:${index + 1}: ${clipAround((lines[index] ?? '').replace(/\r$/, ''), at)}`);
        const to = Math.min(lines.length - 1, index + context);
        for (let i = index + 1; i <= to; i += 1) {
          // A line that is itself the next match is printed as a match, not as context.
          if (found.some(([other]) => other === i)) break;
          push(`${rel}-${i + 1}- ${clipAround((lines[i] ?? '').replace(/\r$/, ''), 0)}`);
          lastShown = i;
        }
        lastShown = Math.max(lastShown, index);
        matches += 1;
        if (matches >= maxResults) {
          stopped = 'results';
          return;
        }
        if (outChars > SEARCH_MAX_OUTPUT_CHARS) {
          stopped = 'size';
          return;
        }
      }
    };

    try {
      if (!rootStat.isDirectory()) {
        await searchFile(resolved.abs, displayPath(resolved.rel), rootStat.size);
      } else {
        const prefix = resolved.rel === '' ? '' : `${resolved.rel}/`;
        // Breadth-bounded walk with an explicit queue. Links are not followed and state folders are not entered.
        const queue: { dir: string; shown: string }[] = [{ dir: resolved.abs, shown: prefix }];
        let visited = 0;
        while (queue.length > 0 && stopped === null) {
          const next = queue.shift();
          if (next === undefined) break;
          let entries;
          try {
            entries = await readdir(next.dir, { withFileTypes: true });
          } catch {
            continue;
          }
          entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          for (const entry of entries) {
            if (stopped !== null) break;
            if (ctx.signal.aborted) {
              stopped = 'time';
              break;
            }
            if (Date.now() > deadline) {
              stopped = 'time';
              break;
            }
            const full = join(next.dir, entry.name);
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
              if (STATE_FOLDERS.has(entry.name) || BULKY_FOLDERS.has(entry.name)) continue;
              const inner = await ctx.workspace.resolve(full, 'list');
              if (inner.ok) queue.push({ dir: inner.abs, shown: `${next.shown}${entry.name}/` });
              continue;
            }
            if (!entry.isFile()) continue;
            visited += 1;
            if (visited > SEARCH_MAX_FILES) {
              stopped = 'files';
              break;
            }
            const size = await lstat(full).then(
              (s) => s.size,
              () => -1,
            );
            if (size >= 0) await searchFile(full, `${next.shown}${entry.name}`, size);
          }
        }
      }
    } catch (err) {
      if (err instanceof SlowPatternError) {
        return {
          ok: false,
          modelText: `FAILED: The pattern took too long to match and the search was stopped. ${RETRY_NOTE} Use a simpler pattern, or plain text by leaving regex out.`,
          summary: 'Search stopped: the pattern was too slow',
        };
      }
      throw err;
    }

    const where = displayPath(resolved.rel);
    const partial =
      stopped === 'results'
        ? `[Stopped at ${matches} matches. Narrow the search with path or file_glob to see others.]`
        : stopped === 'size'
          ? '[Stopped: the results were getting long. Narrow the search with path or file_glob.]'
          : stopped === 'files'
            ? `[Stopped after ${SEARCH_MAX_FILES} files. Search a subfolder to cover the rest.]`
            : stopped === 'time'
              ? '[Stopped early: the search was taking long. Search a subfolder to cover the rest.]'
              : '';
    if (matches === 0) {
      // Nothing found is an answer. Reported as a failure it was retried with ever stranger patterns.
      return {
        ok: true,
        modelText: `No matches in ${where} (${filesSearched} file${filesSearched === 1 ? '' : 's'} searched).${partial !== '' ? `\n${partial}` : ''}`,
        summary: `Searched ${where}: no matches`,
        meta: { spillExempt: true },
      };
    }
    const head = `${matches} match${matches === 1 ? '' : 'es'} in ${filesWithMatches} file${filesWithMatches === 1 ? '' : 's'} under ${where}:`;
    return {
      ok: true,
      modelText: [head, ...out, ...(partial !== '' ? [partial] : [])].join('\n'),
      summary: `Searched ${where}: ${matches} match${matches === 1 ? '' : 'es'}`,
    };
  },
};

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

const WriteArgs = z.object({
  path: z.string().min(1).max(4096).describe('The file to create or replace, inside the workspace'),
  content: z.string().describe('The whole new content of the file'),
});
type WriteArgs = z.infer<typeof WriteArgs>;

export const EMPTY_OVERWRITE_REFUSAL =
  `${REFUSAL_PREFIX}The content was empty and the file is not, so it was left as it is. ${RETRY_NOTE} ` +
  'Send the whole new content with write_file. If the file should go, use delete_file instead.';
const UNDO_COPY_REFUSAL =
  `${REFUSAL_PREFIX}The file that is there now could not be kept for undo, so it was not replaced. ${PERMANENT_NOTE} ` +
  'Write to a new file name instead, and say in your reply that the old file was left as it is.';

export const writeFileTool: ToolSpec<WriteArgs> = {
  name: 'write_file',
  description:
    'Create a file, or replace the whole content of an existing one. To change part of a file use edit_file instead. ' +
    'The earlier version is kept, so a write can be undone. The result is one line; the content is not sent back.',
  category: 'files',
  effect: 'write',
  schema: WriteArgs,
  timeoutMs: 30_000,
  maxInputBytes: 4_000_000,
  maxOutputBytes: 8_000,
  network: 'none',
  contentKind: 'other',
  sequenceKeys: (args) => [fileKey(args.path)],

  async approval(args, ctx): Promise<ApprovalDescriptor | null> {
    const resolved = await ctx.workspace.resolve(args.path, 'write');
    if (!resolved.ok) throw new RefusedBeforeAsking(refused(resolved.refusal, 'Not written: that location cannot be used'));
    const text = args.content;
    const bytes = Buffer.byteLength(text, 'utf8');
    return {
      kind: 'tool-call',
      action: 'write',
      ruleKey: 'tool:write_file',
      summary: `Write ${resolved.rel} (${formatSize(bytes)})`,
      // The complete content: the approval is for exactly this text in exactly this file.
      payload: { tool: 'write_file', path: resolved.abs, bytes, content: text },
      reason: 'The bot wants to create or replace this file. If a file is already there, its current version is kept so the write can be undone.',
      alwaysAllowOffered: true,
    };
  },

  async run(args, ctx): Promise<ToolOutput> {
    const resolved = await ctx.workspace.resolve(args.path, 'write');
    if (!resolved.ok) return refused(resolved.refusal, 'Not written: that location cannot be used');
    const { abs, rel } = resolved;
    const sent = args.content;

    // The lock covers the whole operation: reading what is there, keeping it for undo, and the write.
    return withFileLock(abs, async (): Promise<ToolOutput> => {
      const stat = await lstat(abs).catch(() => null);
      if (stat !== null && stat.isDirectory()) return { ok: false, modelText: refusalText('isDirectory'), summary: `Not written: ${displayPath(rel)} is a folder` };

      let text = sent;
      let existing: Buffer | null = null;
      if (stat !== null) {
        if (sent === '' && stat.size > 0) {
          // A second net behind the cut-off rule: a reply cut short can arrive as a write of nothing.
          return { ok: false, modelText: EMPTY_OVERWRITE_REFUSAL, summary: `Not written: empty content would have replaced ${rel}` };
        }
        if (stat.size <= READ_MAX_FILE_BYTES) {
          existing = await readFile(abs);
          // A Windows file keeps its line endings and its byte-order mark when a bot rewrites it.
          if (!looksBinary(existing)) text = applyForm(sent, captureForm(existing.toString('utf8')));
        }
      }
      const data = Buffer.from(text, 'utf8');
      const lineCount = text === '' ? 0 : stripBom(text).split('\n').length - (text.endsWith('\n') ? 1 : 0);
      const size = `${lineCount} line${lineCount === 1 ? '' : 's'}, ${formatSize(data.byteLength)}`;
      if (existing !== null && existing.equals(data)) {
        return { ok: true, modelText: `Unchanged ${rel}: it already held exactly this content (${size}).`, summary: `${rel} already held this content`, meta: { spillExempt: true } };
      }

      const revisions = createRevisionStore(ctx.policy.stateDir, { workspaceRoot: ctx.policy.workspaceRoot });
      try {
        await revisions.checkpoint(abs, ctx.taskId);
      } catch {
        return { ok: false, modelText: UNDO_COPY_REFUSAL, summary: `Not written: no undo copy could be kept for ${rel}` };
      }
      await mkdir(dirname(abs), { recursive: true });
      await writeFileAtomic(abs, data, stat !== null ? stat.mode & 0o777 : undefined);

      let message = stat === null ? `Created ${rel}: ${size}.` : `Replaced ${rel}: the whole file is now the content you sent (${size}).`;
      // Ledger row P-197. A warning, never a refusal: the file is the bot's to write, and it may be mid-way
      // through a change. JSON is parsed; JavaScript is compiled and never run, a module as a module. A file
      // type the app cannot check itself gets no check: running a checker is the command runner's job.
      const finding = await checkSyntax({ path: abs, content: text, readNearby: nearbyReader(ctx) });
      if (finding !== null) message += `\n${syntaxWarning(abs, finding, false)}`;
      return {
        ok: true,
        modelText: message,
        summary: stat === null ? `Created ${rel} (${formatSize(data.byteLength)})` : `Replaced ${rel} (${formatSize(data.byteLength)})`,
        ui: { kind: 'file', path: rel, change: stat === null ? 'created' : 'modified', bytes: data.byteLength },
        meta: { written: [abs], contentHash: sha256(data), spillExempt: true },
      };
    });
  },
};

// ---------------------------------------------------------------------------
// delete_file
// ---------------------------------------------------------------------------

/** Past these a delete always needs the user's yes; the walk stops counting just beyond them. */
const DELETE_COUNT_CAP = 201;
/** Entries in Recently deleted are kept this long. */
export const TRASH_RETENTION_MS = 30 * 24 * 3600 * 1000;

const DeleteArgs = z.object({
  path: z.string().min(1).max(4096).describe('The file or folder to delete, inside the workspace'),
});
type DeleteArgs = z.infer<typeof DeleteArgs>;

export const deleteFileTool: ToolSpec<DeleteArgs> = {
  name: 'delete_file',
  description: 'Delete a file or a folder. It is moved to "Recently deleted", where the user can put it back; nothing is destroyed.',
  category: 'files',
  effect: 'write',
  schema: DeleteArgs,
  timeoutMs: 60_000,
  maxInputBytes: 16_000,
  maxOutputBytes: 8_000,
  network: 'none',
  contentKind: 'other',
  sequenceKeys: (args) => [fileKey(args.path)],

  async approval(args, ctx): Promise<ApprovalDescriptor | null> {
    const resolved = await ctx.workspace.resolve(args.path, 'delete');
    if (!resolved.ok) throw new RefusedBeforeAsking(refused(resolved.refusal, 'Not deleted: that location cannot be used'));
    const found = await inspectPath(resolved.abs, DELETE_COUNT_CAP);
    // Whether the trash can take it at all is found out now, so the rules in the main process can insist on asking.
    const trashFailed = await mkdir(join(ctx.policy.stateDir, 'trash'), { recursive: true }).then(
      () => false,
      () => true,
    );
    const what = found.kind === 'directory' ? `the folder ${displayPath(resolved.rel)} (${found.fileCount}${found.capped ? '+' : ''} files)` : found.kind === 'link' ? `the link ${resolved.rel}` : resolved.rel;
    return {
      kind: 'delete',
      action: 'delete',
      ruleKey: 'tool:delete_file',
      summary: `Delete ${what}`,
      payload: { tool: 'delete_file', path: resolved.abs, kind: found.kind ?? 'missing', fileCount: found.fileCount, totalBytes: found.totalBytes },
      reason: 'The bot wants to delete this. It is moved to Recently deleted and can be put back.',
      alwaysAllowOffered: true,
      // Facts about the resolved target, for the rules that always ask: a whole workspace, the trash itself,
      // a great many files, or a trash that cannot take the item.
      facts: {
        fileCount: found.fileCount,
        totalBytes: found.totalBytes,
        isWorkspaceRoot: resolved.rel === '',
        isTrash: isTrashPath(ctx.policy.stateDir, resolved.abs),
        trashFailed,
      },
    };
  },

  async run(args, ctx: ToolRunContext): Promise<ToolOutput> {
    const resolved = await ctx.workspace.resolve(args.path, 'delete');
    if (!resolved.ok) return refused(resolved.refusal, 'Not deleted: that location cannot be used');
    const { abs, rel } = resolved;
    const where = displayPath(rel);

    return withFileLock(abs, async (): Promise<ToolOutput> => {
      const found = await inspectPath(abs, DELETE_COUNT_CAP);
      if (!found.exists) return { ok: false, modelText: refusalText('notFound'), summary: `Not deleted: ${where} does not exist` };
      const stores = { workspaceRoot: ctx.policy.workspaceRoot };
      const trash = createTrash(ctx.policy.stateDir, stores);
      let entry;
      try {
        entry = await trash.moveToTrash(abs, ctx.taskId);
      } catch {
        // Never deleted for good from here. A delete that cannot be undone is the user's to do, by hand.
        return {
          ok: false,
          modelText:
            `FAILED: ${where} could not be moved to Recently deleted, so it was not deleted. ${PERMANENT_NOTE} ` +
            'Leave it where it is and say in your reply that it could not be deleted; the user can remove it by hand.',
          summary: `Not deleted: ${where} could not be moved to Recently deleted`,
        };
      }
      await createRevisionStore(ctx.policy.stateDir, stores)
        .noteDeleted(abs, ctx.taskId, entry.id)
        .catch(() => undefined);
      // Old entries go when a new one arrives; nothing younger than the retention is touched.
      void trash.purge(TRASH_RETENTION_MS).catch(() => undefined);

      const message =
        found.kind === 'link'
          ? `Removed the link ${where} (moved to Recently deleted). What it points to was not touched.`
          : found.kind === 'directory'
            ? `Deleted the folder ${where} with ${found.fileCount}${found.capped ? '+' : ''} file${found.fileCount === 1 ? '' : 's'} (moved to Recently deleted; the user can put it back).`
            : `Deleted ${where} (moved to Recently deleted; the user can put it back).`;
      return {
        ok: true,
        modelText: message,
        summary: `Deleted ${where}`,
        ui: { kind: 'file', path: where, change: 'deleted', bytes: entry.bytes },
        meta: { deleted: [abs], spillExempt: true },
      };
    });
  },
};
