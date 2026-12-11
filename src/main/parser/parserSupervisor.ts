import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { BlockedKind, DocFormat, PARSER_LIMITS, PREVIEW_CAPS, ParserJob } from '../../shared/attachments';
import type { ExtractionFailure, ParserLimits, ParserReply } from '../../shared/attachments';
import { renameWithRetry } from '../fsRetry';

/** The part of Electron's `utilityProcess.fork` the parser needs, so it can be driven by a fake in tests. */
export interface ParserChildLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'exit', listener: (code: number) => void): unknown;
  kill(): boolean;
}
export interface ParserForkOptions {
  serviceName: string;
  execArgv: string[];
  /**
   * One marker and nothing of the app's environment. It cannot be `{}`: Electron 45 treats an empty object
   * as "no environment given" and hands the child everything the app has (observed; a test holds this).
   */
  env: Record<string, string>;
  stdio: 'ignore';
}
export type ForkLike = (modulePath: string, args: string[], options: ParserForkOptions) => ParserChildLike;

export interface ParserSupervisorOptions {
  /** attachments/quarantine under the profile folder. Files are named by the SHA-256 of their content. */
  quarantineDir: string;
  /** Electron's utilityProcess.fork in the app. Absent means no parser can be started. */
  fork?: ForkLike;
  /** The built parser. Defaults to parserChild.js beside the main bundle. */
  childPath?: string;
  limits?: Partial<ParserLimits>;
  /**
   * The start-up arguments that cap the heap. The default is the form an Electron utility process obeys.
   * A plain Node child (the tests) takes `--max-old-space-size=N` directly and rejects `--js-flags`.
   */
  heapArgs?(heapMb: number): string[];
  log(message: string, err?: unknown): void;
}

/** How many parsers may run at once. More jobs wait their turn. */
export const MAX_PARSERS = 2;
/** Pictures of text-less pages one job may hand back, in number and in bytes. */
const MAX_PAGE_IMAGES = 20;
const MAX_PAGE_IMAGE_BYTES = 48 * 1024 * 1024;

const MESSAGES = {
  unavailable: 'Reading documents is not available on this computer right now.',
  gone: 'This file is no longer kept, so it could not be read.',
  request: 'The request to read this file was not understood.',
  timeout: 'This file took too long to read, so reading it was stopped.',
  memory: 'This file needed more memory than is allowed for reading one file, so reading it was stopped.',
  crash: 'The reader stopped unexpectedly while reading this file. The file may be damaged. Nothing else was affected.',
  oversized: 'This file produced more text than is accepted from one file, so the result was not used.',
  reply: 'The reader gave an answer that could not be understood, so it was not used.',
} as const;

const refuse = (reason: ExtractionFailure, message: string): ParserReply => ({ ok: false, reason, message });

// ---- What the child may say. The child reads hostile files, so its answer is checked like any other input:
// ---- only these fields, of these types and sizes, are passed on.

const Text = z.string().max(PARSER_LIMITS.maxOutputChars * 2);
const Line = z.string().max(2000);
const SniffShape = z.object({
  detected: z.union([DocFormat, BlockedKind, z.literal('unknown')]),
  declared: DocFormat.nullable(),
  mismatch: z.boolean(),
  macro: z.boolean(),
  encrypted: z.boolean(),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const Failure = z.enum(['blocked-type', 'macro', 'legacy-office', 'too-large', 'bomb', 'timeout', 'memory', 'crash', 'malformed', 'encrypted', 'unsupported', 'unavailable']);
const FailureShape = z.object({ ok: z.literal(false), reason: Failure, message: Line, sniff: SniffShape.optional() });
const PageNumber = z.number().int().min(1).max(1_000_000);
const ExtractShape = z.object({
  ok: z.literal(true),
  sniff: SniffShape,
  format: DocFormat,
  text: Text,
  approxTokens: z.number().min(0),
  pages: z.number().int().min(0).optional(),
  textlessPages: z.array(PageNumber).max(100_000).optional(),
  warnings: z.array(Line).max(50),
});
const ImageData = z.string().max(Math.ceil((PREVIEW_CAPS.imageBytes * 4) / 3) + 16);
const PreviewBlockShape = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('heading'), level: z.number().int().min(1).max(9), text: Text }),
  z.object({ kind: z.literal('paragraph'), text: Text }),
  z.object({ kind: z.literal('table'), name: Line.optional(), rows: z.array(z.array(Text).max(PREVIEW_CAPS.cols)).max(PREVIEW_CAPS.rows), moreRows: z.number().int().min(0), moreCols: z.number().int().min(0) }),
  z.object({ kind: z.literal('slide'), n: z.number().int().min(1), title: Text.optional(), lines: z.array(Text).max(10_000), notes: Text.optional() }),
  z.object({ kind: z.literal('image'), mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), dataBase64: ImageData }),
  z.object({ kind: z.literal('note'), text: Line }),
]);
const PreviewShape = z.object({
  ok: z.literal(true),
  doc: z.object({ title: Line, format: DocFormat, blocks: z.array(PreviewBlockShape).max(100_000), notes: z.array(Line).max(500) }),
});
const SniffReplyShape = z.object({ ok: z.literal(true), sniff: SniffShape });
const PageImageShape = z.object({ page: PageNumber, mediaType: z.literal('image/png'), bytes: z.instanceof(Uint8Array) });

/** Characters of text in a reply, pictures aside (they have their own cap in bytes). */
function replyChars(reply: ParserReply): number {
  if (!reply.ok) return reply.message.length;
  if ('text' in reply) return reply.text.length + reply.warnings.reduce((sum, line) => sum + line.length, 0);
  if (!('doc' in reply)) return 0;
  let chars = reply.doc.title.length + reply.doc.notes.reduce((sum, line) => sum + line.length, 0);
  let imageChars = 0;
  for (const block of reply.doc.blocks) {
    if (block.kind === 'heading' || block.kind === 'paragraph' || block.kind === 'note') chars += block.text.length;
    else if (block.kind === 'table') for (const row of block.rows) for (const cell of row) chars += cell.length;
    else if (block.kind === 'slide') chars += (block.title?.length ?? 0) + (block.notes?.length ?? 0) + block.lines.reduce((sum, line) => sum + line.length, 0);
    else imageChars += block.dataBase64.length;
  }
  // Pictures over their own cap count as too much text, so one check covers both.
  return imageChars > Math.ceil((PREVIEW_CAPS.imageBytes * 4) / 3) + 16 ? Number.POSITIVE_INFINITY : chars;
}

/**
 * How a utility process is told its heap cap. Observed with Electron 45.6 on Linux: `--max-old-space-size`
 * given directly is silently ignored there (the child reported the default limit of about 4 GB), while the
 * same flag inside `--js-flags` is applied.
 */
export const electronHeapArgs = (heapMb: number): string[] => [`--js-flags=--max-old-space-size=${heapMb}`];

/** The one variable the child is started with (see ParserForkOptions.env). It carries no information. */
export const PARSER_ENV: Readonly<Record<string, string>> = { DOCUMENT_READER: '1' };

/**
 * Exit codes of a process whose heap ran out. 5 is what an Electron utility
 * process ends with on a fatal V8 error (observed on Linux with a child that
 * allocates until it dies); 134 is the abort a plain Node process ends with
 * on Linux and macOS; the others are how Windows reports an abort. Only the
 * Linux values were observed. Where the code differs, a heap exhaustion is
 * reported as 'crash' instead of 'memory'; either way the file fails and
 * nothing else does.
 */
const OUT_OF_MEMORY_EXITS: ReadonlySet<number> = new Set([5, 134, 0xc0000409, 0xc0000409 | 0, 0x80000003, 0x80000003 | 0]);

interface Waiting {
  start(): void;
}

/**
 * Starts the isolated parser: one fresh utility process per file, handed the
 * bytes over the message channel, ended by this class when the wall clock is
 * passed. Only the main process can do this in a shipped app (the run-as-Node
 * fuse is off, so the agent host cannot start a child).
 *
 * What is enforced by the process boundary, and what only by the parser's
 * own checks, is spelled out because it matters when judging the design:
 *
 * - Wall clock: enforced here, by killing the process. CPU time is not
 *   measured anywhere; a busy parser and a stuck one look the same and both
 *   end at the wall clock.
 * - Heap: enforced by V8 through its old-space cap, passed in the form the
 *   kind of child obeys (see `electronHeapArgs`); the process dies when it is
 *   passed. Memory outside the heap (buffers) is bounded only by the parser's
 *   own size caps and checks.
 * - Output size: enforced here, by refusing a reply that is too large or of
 *   the wrong shape.
 * - Environment: the child is started with one marker variable and nothing
 *   of the app's, and clears what it finds at start-up.
 * - No files, no network: NOT enforced by the operating system in this
 *   version. The child is handed bytes, imports nothing that reaches a file
 *   or a socket (a lint rule) and disables those modules at start-up, but it
 *   is an ordinary process with the user's rights. Node's permission flags
 *   (`--permission`) were tried: an Electron 45.6 utility process accepts
 *   them without error and does not apply them (`process.permission` is
 *   undefined there and files stay readable), so they are not passed; they
 *   would only look like protection.
 */
export class ParserSupervisor {
  readonly limits: ParserLimits;
  private running = 0;
  private readonly queue: Waiting[] = [];
  private readonly children = new Set<ParserChildLike>();
  private disposed = false;

  constructor(private readonly options: ParserSupervisorOptions) {
    this.limits = { ...PARSER_LIMITS, ...options.limits };
  }

  /** Stores bytes in quarantine under their hash. Storing the same bytes twice keeps one file. */
  async putBytes(bytes: Uint8Array): Promise<{ sha256: string; sizeBytes: number }> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const dir = this.options.quarantineDir;
    const target = join(dir, sha256);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const exists = await stat(target).then((s) => s.isFile(), () => false);
    if (!exists) {
      // Written beside the target and moved into place, so a reader never sees half a file under a full hash.
      const temp = `${target}.${process.pid}.${Date.now().toString(36)}.part`;
      await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
      await renameWithRetry(temp, target);
    }
    return { sha256, sizeBytes: bytes.byteLength };
  }

  /** Runs one job in its own process. Never rejects: every failure is that file's failure, with a reason. */
  async run(job: ParserJob): Promise<ParserReply> {
    const parsed = ParserJob.safeParse(job);
    if (!parsed.success) return refuse('malformed', MESSAGES.request);
    const fork = this.options.fork;
    if (fork === undefined || this.disposed) return refuse('unavailable', MESSAGES.unavailable);

    let bytes: Uint8Array;
    try {
      bytes = await readFile(join(this.options.quarantineDir, parsed.data.sha256));
    } catch {
      return refuse('unavailable', MESSAGES.gone);
    }
    // The name is the hash of the content; a file that no longer matches its name is not the file that was asked for.
    if (createHash('sha256').update(bytes).digest('hex') !== parsed.data.sha256) return refuse('unavailable', MESSAGES.gone);

    await this.turn();
    try {
      return await this.runChild(fork, parsed.data, bytes);
    } catch (err) {
      this.options.log('the parser could not be run', err);
      return refuse('crash', MESSAGES.crash);
    } finally {
      this.running -= 1;
      this.queue.shift()?.start();
    }
  }

  /** Waits until fewer than MAX_PARSERS are running. */
  private turn(): Promise<void> {
    if (this.running < MAX_PARSERS) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push({
        start: () => {
          this.running += 1;
          resolve();
        },
      });
    });
  }

  private runChild(fork: ForkLike, job: ParserJob, bytes: Uint8Array): Promise<ParserReply> {
    return new Promise<ParserReply>((resolve) => {
      const limits = this.limits;
      let settled = false;
      let child: ParserChildLike | null = null;
      let timer: NodeJS.Timeout | null = null;
      const finish = (reply: ParserReply): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (child !== null) {
          this.children.delete(child);
          // The process is single-use. It ends itself after answering; this makes sure of it.
          try {
            child.kill();
          } catch {
            /* already gone */
          }
        }
        resolve(reply);
      };

      try {
        child = fork(this.options.childPath ?? join(__dirname, 'parserChild.js'), [], {
          serviceName: 'waivebot document reader',
          execArgv: (this.options.heapArgs ?? electronHeapArgs)(Math.max(16, Math.floor(limits.heapMb))),
          env: { ...PARSER_ENV },
          stdio: 'ignore',
        });
      } catch (err) {
        this.options.log('the parser could not be started', err);
        finish(refuse('unavailable', MESSAGES.unavailable));
        return;
      }
      this.children.add(child);

      timer = setTimeout(() => finish(refuse('timeout', MESSAGES.timeout)), limits.wallMs);
      // Set as soon as the answer arrives. Checking it (and storing the page pictures of a scan) takes a few
      // file operations, and the process ends itself a moment after answering: where files are slow (Windows
      // with a virus scanner) the exit is seen first, and must not turn an answer in hand into a crash.
      let answered = false;
      child.once('exit', (code) => {
        // An exit after the answer is the normal end. Before it, the process died over this file.
        if (answered) return;
        finish(OUT_OF_MEMORY_EXITS.has(code) ? refuse('memory', MESSAGES.memory) : refuse('crash', MESSAGES.crash));
      });
      child.on('message', (message) => {
        // One answer per process: a second message is not looked at.
        if (settled || answered) return;
        answered = true;
        void this.accept(message, job).then(finish, () => finish(refuse('crash', MESSAGES.reply)));
      });
      try {
        child.postMessage({ type: 'job', job, bytes, limits });
      } catch (err) {
        this.options.log('the parser could not be handed its file', err);
        finish(refuse('crash', MESSAGES.crash));
      }
    });
  }

  /** Checks the child's answer and stores the page pictures it sent along. */
  private async accept(message: unknown, job: ParserJob): Promise<ParserReply> {
    if (typeof message !== 'object' || message === null || (message as { type?: unknown }).type !== 'result') return refuse('crash', MESSAGES.reply);
    const raw = message as { reply?: unknown; pageImages?: unknown };
    const failure = FailureShape.safeParse(raw.reply);
    if (failure.success) {
      const { ok, reason, message: text, sniff } = failure.data;
      return { ok, reason, message: text, ...(sniff !== undefined ? { sniff } : {}) };
    }
    const shape = job.mode === 'sniff' ? SniffReplyShape : job.mode === 'extract' ? ExtractShape : PreviewShape;
    const parsed = shape.safeParse(raw.reply);
    if (!parsed.success) {
      // A reply that breaks a size bound fails the shape too; say which it was when it is plainly that.
      const oversized = parsed.error.issues.some((issue) => issue.code === 'too_big');
      return oversized ? refuse('too-large', MESSAGES.oversized) : refuse('crash', MESSAGES.reply);
    }
    const reply = parsed.data as ParserReply;
    if (replyChars(reply) > this.limits.maxOutputChars) return refuse('too-large', MESSAGES.oversized);
    if (!(reply.ok && 'text' in reply) || raw.pageImages === undefined) return reply;

    const images = z.array(PageImageShape).max(MAX_PAGE_IMAGES).safeParse(raw.pageImages);
    if (!images.success) return reply;
    const textless = new Set(reply.textlessPages ?? []);
    const stored: { page: number; sha256: string; mediaType: 'image/png' }[] = [];
    let total = 0;
    for (const image of images.data) {
      total += image.bytes.byteLength;
      // A picture is kept only for a page the reply itself calls text-less, and only if it starts like a PNG.
      const png = image.bytes.length > 8 && image.bytes[0] === 0x89 && image.bytes[1] === 0x50 && image.bytes[2] === 0x4e && image.bytes[3] === 0x47;
      if (total > MAX_PAGE_IMAGE_BYTES || !textless.has(image.page) || !png) continue;
      try {
        const { sha256 } = await this.putBytes(image.bytes);
        stored.push({ page: image.page, sha256, mediaType: 'image/png' });
      } catch (err) {
        this.options.log('a page picture could not be stored', err);
      }
    }
    return stored.length > 0 ? { ...reply, pageImages: stored } : reply;
  }

  /** Ends every parser that is still running. Their jobs are answered 'crash' by the exit. */
  dispose(): void {
    this.disposed = true;
    for (const child of this.children) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    this.children.clear();
  }
}
