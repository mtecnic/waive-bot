import { createHash } from 'node:crypto';
import type { Hash } from 'node:crypto';
import { z } from 'zod';
import { BotId } from '../../shared/ids';
import { BackupError } from './format';

/**
 * What stands inside the locked part, in this order:
 *
 *   manifest | entry | entry | ... | end
 *
 * Each begins with a length (4 bytes) and that much JSON. An entry is
 * followed by its bytes, one byte that says whether it counts, and the
 * SHA-256 of the bytes. An entry that does not count is a file that changed
 * while it was read: what was written of it is passed over, and it comes
 * again. The end says how many entries there were.
 *
 * Everything read here has already passed the check of its chunk, so it was
 * written with the password. It is still checked like anything that comes
 * from outside: whoever knows the password can write a file by hand.
 */

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_HEAD_BYTES = 8 * 1024;
/** The end may list names, so it may be longer than the head of a file. */
const MAX_END_BYTES = 512 * 1024;
export const MAX_ENTRIES = 500_000;
export const MAX_SECRET_BYTES = 256 * 1024;
export const MAX_SECRETS = 5000;
/** One file of the app's own data, and one file of a bot's folder. */
export const MAX_DATA_FILE_BYTES = 8 * 1024 ** 3;
export const MAX_BOT_FILE_BYTES = 64 * 1024 ** 3;

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const Manifest = z
  .object({
    v: z.literal(1),
    madeAt: z.iso.datetime(),
    app: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(-[0-9A-Za-z.-]{1,40})?$/),
    system: z.enum(['win32', 'darwin', 'linux']),
    /** The home and Documents folders there: how a place on that PC is turned into one on this PC. */
    home: z.string().max(4096),
    documents: z.string().max(4096),
    /** The layout of the files whose layout has a number. A higher one than this app knows is refused. */
    layouts: z.object({ settings: Count, scheduler: Count, outbox: Count }).strict(),
    /** The folders of bots whose files are inside: `bots/<number>/...` are the files of the one at that place in the list. Absent: they were not asked for. */
    folders: z.array(z.object({ bots: z.array(BotId).min(1).max(64), was: z.string().min(1).max(4096) }).strict()).max(64).optional(),
    /** What was taken out on purpose, or cannot travel, so that the owner can be told on the other PC. Only codes count, and names for some of them (shown.ts). */
    again: z.array(z.object({ what: z.string().max(40), names: z.array(z.string().max(4200)).max(200).optional(), count: Count.optional() })).max(60),
  })
  .strict();
export type Manifest = z.infer<typeof Manifest>;

const EntryHead = z.discriminatedUnion('k', [
  z.object({ k: z.literal('file'), n: z.string().min(1).max(1200), s: Count }).strict(),
  z.object({ k: z.literal('secret'), s: z.number().int().min(2).max(MAX_SECRET_BYTES) }).strict(),
  z.object({ k: z.literal('end'), c: Count, x: z.array(z.string().max(400)).max(200) }).strict(),
]);

const frame = (value: unknown, max: number): Buffer => {
  const json = Buffer.from(JSON.stringify(value), 'utf8');
  if (json.length > max) throw new BackupError('too-large');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length, 0);
  return Buffer.concat([length, json]);
};

export interface Sink {
  write(data: Uint8Array): Promise<void>;
}

/** Puts a manifest and entries into `sink`. */
export class ContentWriter {
  private entries = 0;

  constructor(private readonly sink: Sink) {}

  manifest(manifest: Manifest): Promise<void> {
    return this.sink.write(frame(Manifest.parse(manifest), MAX_MANIFEST_BYTES));
  }

  secret(body: Buffer): Promise<void> {
    if (body.length > MAX_SECRET_BYTES) throw new BackupError('too-large');
    return this.whole({ k: 'secret', s: body.length }, body);
  }

  file(name: string, body: Uint8Array): Promise<void> {
    return this.whole({ k: 'file', n: name, s: body.length }, body);
  }

  /**
   * A file too large to hold at once. `pour` hands over its bytes and says at the end whether what was read is the
   * file as it was all along. Too few bytes are filled up and too many are left out, and in both cases the entry
   * does not count. True when it does.
   */
  async stream(name: string, size: number, pour: (put: (data: Uint8Array) => Promise<void>) => Promise<boolean>): Promise<boolean> {
    await this.head({ k: 'file', n: name, s: size });
    const hash = createHash('sha256');
    let left = size;
    let extra = false;
    const put = async (data: Uint8Array): Promise<void> => {
      const part = data.length > left ? data.subarray(0, left) : data;
      extra ||= part.length < data.length;
      left -= part.length;
      hash.update(part);
      await this.sink.write(part);
    };
    const steady = await pour(put);
    const whole = left === 0 && !extra;
    const blank = Buffer.alloc(Math.min(left, 64 * 1024));
    while (left > 0) await put(blank.subarray(0, Math.min(left, blank.length)));
    const counts = steady && whole;
    await this.tail(counts, hash);
    return counts;
  }

  /** `secretsLeftOut`: whose keys and passwords could not be read, by the name of the service or connection. */
  async end(secretsLeftOut: readonly string[]): Promise<void> {
    await this.sink.write(frame({ k: 'end', c: this.entries, x: secretsLeftOut.slice(0, 200).map((name) => name.slice(0, 400)) }, MAX_END_BYTES));
  }

  private async whole(head: z.infer<typeof EntryHead>, body: Uint8Array): Promise<void> {
    await this.head(head);
    await this.sink.write(body);
    await this.tail(true, createHash('sha256').update(body));
  }

  private async head(head: z.infer<typeof EntryHead>): Promise<void> {
    if (this.entries >= MAX_ENTRIES) throw new BackupError('too-large');
    this.entries += 1;
    await this.sink.write(frame(head, MAX_HEAD_BYTES));
  }

  private tail(counts: boolean, hash: Hash): Promise<void> {
    return this.sink.write(Buffer.concat([Buffer.from([counts ? 1 : 0]), hash.digest()]));
  }
}

/** Cuts the checked chunks into the pieces the content is made of. */
class Pieces {
  private current: Buffer = Buffer.alloc(0);
  private at = 0;

  constructor(private readonly chunks: AsyncGenerator<Buffer>) {}

  private async more(): Promise<boolean> {
    while (this.at === this.current.length) {
      const next = await this.chunks.next();
      if (next.done === true) return false;
      this.current = next.value;
      this.at = 0;
    }
    return true;
  }

  /** The next bytes, up to `max` of them, or null at the end. */
  async some(max: number): Promise<Buffer | null> {
    if (!(await this.more())) return null;
    const part = this.current.subarray(this.at, Math.min(this.at + max, this.current.length));
    this.at += part.length;
    return part;
  }

  async exact(length: number): Promise<Buffer> {
    const out = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const part = await this.some(length - done);
      if (part === null) throw new BackupError('contents');
      part.copy(out, done);
      done += part.length;
    }
    return out;
  }

  async json(max: number): Promise<unknown> {
    const length = (await this.exact(4)).readUInt32BE(0);
    if (length === 0 || length > max) throw new BackupError('contents');
    const text = (await this.exact(length)).toString('utf8');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new BackupError('contents');
    }
  }
}

/** Where an entry's bytes go while they are read. */
export interface EntryTarget {
  write(data: Buffer): Promise<void>;
  /** The whole entry was read, and `sha256` is the digest of what it holds. `counts` false: it is to be thrown away. */
  close(counts: boolean, sha256: string): Promise<void>;
  /** Reading stopped in the middle. */
  abort(): Promise<void>;
}

export interface ContentHandler {
  /** Called once, before any entry. Throws to refuse. */
  manifest(manifest: Manifest): Promise<void>;
  /** A place for this file. Throws a BackupError when the name or the size is not allowed. */
  file(name: string, size: number): Promise<EntryTarget>;
  secret(body: Buffer): void;
  end(secretsLeftOut: string[]): void;
}

/** Reads the whole content to its end. Resolves only when every chunk, every entry and the count at the end were right. */
export async function readContent(chunks: AsyncGenerator<Buffer>, handler: ContentHandler): Promise<void> {
  const pieces = new Pieces(chunks);
  const manifest = Manifest.safeParse(await pieces.json(MAX_MANIFEST_BYTES));
  if (!manifest.success) throw new BackupError('contents');
  await handler.manifest(manifest.data);
  let entries = 0;
  let secrets = 0;
  for (;;) {
    const head = EntryHead.safeParse(await pieces.json(MAX_END_BYTES));
    if (!head.success) throw new BackupError('contents');
    if (head.data.k === 'end') {
      if (head.data.c !== entries) throw new BackupError('contents');
      handler.end(head.data.x);
      break;
    }
    entries += 1;
    if (entries > MAX_ENTRIES) throw new BackupError('too-large');
    if (head.data.k === 'secret') {
      secrets += 1;
      if (secrets > MAX_SECRETS) throw new BackupError('too-large');
      const body = await pieces.exact(head.data.s);
      await tailOf(pieces, createHash('sha256').update(body));
      handler.secret(body);
      continue;
    }
    const target = await handler.file(head.data.n, head.data.s);
    try {
      const hash = createHash('sha256');
      let left = head.data.s;
      while (left > 0) {
        const part = await pieces.some(left);
        if (part === null) throw new BackupError('contents');
        hash.update(part);
        await target.write(part);
        left -= part.length;
      }
      const tail = await tailOf(pieces, hash);
      await target.close(tail.counts, tail.sha256);
    } catch (err) {
      await target.abort();
      throw err;
    }
  }
  // Nothing may follow the end, and the last chunk has to be seen as the last one.
  if ((await pieces.some(1)) !== null) throw new BackupError('contents');
}

async function tailOf(pieces: Pieces, hash: Hash): Promise<{ counts: boolean; sha256: string }> {
  const tail = await pieces.exact(33);
  const digest = hash.digest();
  if ((tail[0] !== 0 && tail[0] !== 1) || !digest.equals(tail.subarray(1))) throw new BackupError('contents');
  return { counts: tail[0] === 1, sha256: digest.toString('hex') };
}
