import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { z } from 'zod';

/**
 * The locked file, version 1.
 *
 *   magic (12 bytes) | version (2) | length of the header (2) | header (JSON) | chunks
 *
 * The header names how the key is made from the password (scrypt) and holds
 * the salt and the random part of the nonces. Everything before the first
 * chunk is bound to every chunk as associated data, so not one bit of it can
 * be changed unnoticed.
 *
 * The body is cut into chunks of 64 KiB, each closed with AES-256-GCM. The
 * nonce of a chunk is the random prefix, its number, and one byte that is 1
 * for the last chunk only (the STREAM construction). A file that was cut
 * short, a chunk that was moved, repeated, left out or taken from another
 * file, and anything added at the end all fail the check of some chunk.
 *
 * Nothing that was opened is handed on before its own check passed; whoever
 * uses the content waits until the last chunk has passed as well
 * (open.ts).
 */

export const MAGIC = Buffer.from('waivebackup\n', 'latin1');
export const FORMAT_VERSION = 1;
export const CHUNK_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const PREFIX_BYTES = 7;
const FIXED_BYTES = MAGIC.length + 4;
const MAX_HEADER_BYTES = 1024;
/** The largest file that is read or written: 256 GB. The chunk number would last far longer. */
export const MAX_FILE_BYTES = 256 * 1024 ** 3;

/** What a new file's key is made with: about 128 MB of memory and a third of a second. */
export const SCRYPT = { n: 2 ** 17, r: 8, p: 1 } as const;

export type BackupErrorCode = 'not-a-backup' | 'newer-format' | 'password' | 'damaged' | 'contents' | 'too-large' | 'newer-app' | 'cancelled' | 'no-space';

/** Why a file cannot be used. The code picks the sentence the owner reads; no byte and no position is ever named. */
export class BackupError extends Error {
  constructor(readonly code: BackupErrorCode) {
    super(`backup: ${code}`);
    this.name = 'BackupError';
  }
}

/**
 * Read strictly. The cost is one of exactly two values, and memory and
 * rounds are fixed: a made-up file must not be able to make this app take
 * all memory, or work for minutes, before anything can be checked.
 */
const Header = z
  .object({
    kdf: z.literal('scrypt'),
    n: z.union([z.literal(2 ** 17), z.literal(2 ** 18)]),
    r: z.literal(8),
    p: z.literal(1),
    salt: z.string().regex(/^[0-9a-f]{32}$/),
    nonce: z.string().regex(/^[0-9a-f]{14}$/),
    chunk: z.literal(CHUNK_BYTES),
  })
  .strict();
export type Header = z.infer<typeof Header>;

/** The key, in 32 bytes. Asynchronous: the work is done beside the main process, so the window stays alive. */
export function deriveKey(password: string, header: Pick<Header, 'n' | 'r' | 'p' | 'salt'>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // The same letters typed on two systems may arrive as different characters; in this form they are the same.
    const bytes = Buffer.from(password.normalize('NFC'), 'utf8');
    scrypt(bytes, Buffer.from(header.salt, 'hex'), 32, { N: header.n, r: header.r, p: header.p, maxmem: 256 * header.n * header.r }, (err, key) => {
      bytes.fill(0);
      if (err === null) resolve(key);
      else reject(err);
    });
  });
}

export function newHeader(): { header: Header; bytes: Buffer } {
  const header: Header = { kdf: 'scrypt', ...SCRYPT, salt: randomBytes(16).toString('hex'), nonce: randomBytes(PREFIX_BYTES).toString('hex'), chunk: CHUNK_BYTES };
  return { header, bytes: headerBytes(header) };
}

export function headerBytes(header: Header, version = FORMAT_VERSION): Buffer {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const fixed = Buffer.alloc(4);
  fixed.writeUInt16BE(version, 0);
  fixed.writeUInt16BE(json.length, 2);
  return Buffer.concat([MAGIC, fixed, json]);
}

function nonceFor(prefix: Buffer, index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(PREFIX_BYTES + 5);
  prefix.copy(nonce);
  nonce.writeUInt32BE(index, PREFIX_BYTES);
  nonce[PREFIX_BYTES + 4] = last ? 1 : 0;
  return nonce;
}

/** Closes what is written to it, chunk by chunk, and hands the result to `sink`. */
export class SealingWriter {
  private readonly buffer = Buffer.alloc(CHUNK_BYTES);
  private filled = 0;
  private index = 0;
  private ended = false;
  private readonly prefix: Buffer;

  constructor(
    private readonly key: Buffer,
    header: Header,
    private readonly head: Buffer,
    private readonly sink: (sealed: Buffer) => Promise<void>,
  ) {
    this.prefix = Buffer.from(header.nonce, 'hex');
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.ended) throw new Error('This backup was already closed.');
    let at = 0;
    while (at < data.length) {
      // A full chunk is only closed once there is more to come: the last one is closed as the last one.
      if (this.filled === CHUNK_BYTES) await this.seal(false);
      const take = Math.min(CHUNK_BYTES - this.filled, data.length - at);
      this.buffer.set(data.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
    }
  }

  async end(): Promise<void> {
    if (this.ended) return;
    await this.seal(true);
    this.ended = true;
    this.buffer.fill(0);
  }

  private async seal(last: boolean): Promise<void> {
    if (this.index > 0xffff_fffe) throw new BackupError('too-large');
    const cipher = createCipheriv('aes-256-gcm', this.key, nonceFor(this.prefix, this.index, last), { authTagLength: TAG_BYTES });
    cipher.setAAD(this.head);
    const sealed = Buffer.concat([cipher.update(this.buffer.subarray(0, this.filled)), cipher.final(), cipher.getAuthTag()]);
    this.index += 1;
    this.filled = 0;
    await this.sink(sealed);
  }
}

/** Reads exactly `length` bytes at `position`, or throws: a file that got shorter while it was read is damaged. */
async function readExact(file: Pick<FileHandle, 'read'>, length: number, position: number): Promise<Buffer> {
  const out = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(out, done, length - done, position + done);
    if (bytesRead === 0) throw new BackupError('damaged');
    done += bytesRead;
  }
  return out;
}

export interface OpenHeader {
  header: Header;
  /** The bytes every chunk is bound to. */
  head: Buffer;
}

/** The header, checked for its form and its limits. No password is needed, and nothing in it is trusted yet: the first chunk proves it. */
export async function readHeader(file: Pick<FileHandle, 'read'>, size: number): Promise<OpenHeader> {
  if (size > MAX_FILE_BYTES) throw new BackupError('too-large');
  if (size < FIXED_BYTES) throw new BackupError('not-a-backup');
  const fixed = await readExact(file, FIXED_BYTES, 0);
  if (!fixed.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError('not-a-backup');
  const version = fixed.readUInt16BE(MAGIC.length);
  if (version > FORMAT_VERSION) throw new BackupError('newer-format');
  const length = fixed.readUInt16BE(MAGIC.length + 2);
  if (version !== FORMAT_VERSION || length === 0 || length > MAX_HEADER_BYTES || size < FIXED_BYTES + length + TAG_BYTES) throw new BackupError('not-a-backup');
  const json = await readExact(file, length, FIXED_BYTES);
  let header: Header;
  try {
    header = Header.parse(JSON.parse(json.toString('utf8')));
  } catch {
    throw new BackupError('not-a-backup');
  }
  return { header, head: Buffer.concat([fixed, json]) };
}

/**
 * The content, one checked chunk after the other. The first chunk failing
 * means the password (or the very start of the file) is wrong; a later one,
 * that the file is damaged.
 */
export async function* openChunks(file: Pick<FileHandle, 'read'>, size: number, open: OpenHeader, key: Buffer): AsyncGenerator<Buffer> {
  const prefix = Buffer.from(open.header.nonce, 'hex');
  const sealedChunk = CHUNK_BYTES + TAG_BYTES;
  let position = open.head.length;
  for (let index = 0; ; index += 1) {
    const left = size - position;
    if (left < TAG_BYTES) throw new BackupError('damaged');
    const last = left <= sealedChunk;
    const sealed = await readExact(file, last ? left : sealedChunk, position);
    position += sealed.length;
    let plain: Buffer;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonceFor(prefix, index, last), { authTagLength: TAG_BYTES });
      decipher.setAAD(open.head);
      decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
      plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()]);
    } catch {
      throw new BackupError(index === 0 ? 'password' : 'damaged');
    }
    yield plain;
    if (last) return;
  }
}
