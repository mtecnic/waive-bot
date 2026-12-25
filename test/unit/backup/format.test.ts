import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BackupError, CHUNK_BYTES, deriveKey, FORMAT_VERSION, headerBytes, MAGIC, newHeader, openChunks, readHeader, SealingWriter } from '../../../src/main/backup/format';
import type { Header } from '../../../src/main/backup/format';

/** A file in memory, read the way the app reads one. */
const fileOf = (bytes: Buffer) => ({
  read: (buffer: Buffer, offset: number, length: number, position: number) => {
    const part = bytes.subarray(position, position + length);
    part.copy(buffer, offset);
    return Promise.resolve({ bytesRead: part.length, buffer });
  },
});

const KEY = randomBytes(32);

async function seal(plain: Buffer, key = KEY, made = newHeader()): Promise<Buffer> {
  const out: Buffer[] = [made.bytes];
  const writer = new SealingWriter(key, made.header, made.bytes, (part) => {
    out.push(part);
    return Promise.resolve();
  });
  // In uneven pieces: how it is written must not matter.
  for (let at = 0; at < plain.length; at += 40_001) await writer.write(plain.subarray(at, at + 40_001));
  await writer.end();
  return Buffer.concat(out);
}

async function unseal(bytes: Buffer, key = KEY): Promise<Buffer> {
  const file = fileOf(bytes) as unknown as Parameters<typeof readHeader>[0];
  const head = await readHeader(file, bytes.length);
  const out: Buffer[] = [];
  for await (const chunk of openChunks(file, bytes.length, head, key)) out.push(chunk);
  return Buffer.concat(out);
}

const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return 'worked';
  } catch (err) {
    return err instanceof BackupError ? err.code : String(err);
  }
};

const HEAD = newHeader().bytes.length;
const SEALED = CHUNK_BYTES + 16;

describe('the locked file', () => {
  it.each([0, 1, CHUNK_BYTES - 1, CHUNK_BYTES, CHUNK_BYTES + 1, 3 * CHUNK_BYTES, 3 * CHUNK_BYTES + 17])('gives back exactly what was put in (%i bytes)', async (size) => {
    const plain = randomBytes(size);
    const sealed = await seal(plain);
    expect(sealed.length).toBe(HEAD + size + 16 * Math.max(1, Math.ceil(size / CHUNK_BYTES)));
    expect((await unseal(sealed)).equals(plain)).toBe(true);
  });

  it('holds nothing of its content in the open', async () => {
    const sealed = await seal(Buffer.from(`${'x'.repeat(70_000)}sk-planted-secret`));
    expect(sealed.includes('sk-planted-secret')).toBe(false);
    expect(sealed.includes('xxxxxxxx')).toBe(false);
  });

  it('never makes the same file twice', async () => {
    const plain = Buffer.from('the same');
    expect((await seal(plain)).equals(await seal(plain))).toBe(false);
  });

  it('says that the password is wrong when the first chunk does not open', async () => {
    expect(await codeOf(unseal(await seal(randomBytes(10)), randomBytes(32)))).toBe('password');
  });

  it('notices every kind of change to the chunks', async () => {
    const sealed = await seal(randomBytes(3 * CHUNK_BYTES + 100));
    const chunk = (n: number): Buffer => sealed.subarray(HEAD + n * SEALED, HEAD + (n + 1) * SEALED);
    const head = sealed.subarray(0, HEAD);
    const flipped = Buffer.from(sealed);
    flipped[HEAD + SEALED + 5] = (flipped[HEAD + SEALED + 5] ?? 0) ^ 1;
    const other = await seal(randomBytes(3 * CHUNK_BYTES + 100));
    const changed: Record<string, Buffer> = {
      'one bit': flipped,
      'cut in the middle of a chunk': sealed.subarray(0, HEAD + SEALED + 1000),
      'cut after a whole chunk': sealed.subarray(0, HEAD + 2 * SEALED),
      'the last chunk left out': sealed.subarray(0, HEAD + 3 * SEALED),
      'two chunks swapped': Buffer.concat([head, chunk(0), chunk(2), chunk(1), chunk(3)]),
      'a chunk repeated': Buffer.concat([head, chunk(0), chunk(1), chunk(1), chunk(2), chunk(3)]),
      'a chunk left out': Buffer.concat([head, chunk(0), chunk(2), chunk(3)]),
      'a chunk of another file made with the same key': Buffer.concat([head, chunk(0), other.subarray(HEAD + SEALED, HEAD + 2 * SEALED), chunk(2), chunk(3)]),
      'something added': Buffer.concat([sealed, Buffer.from('more')]),
      'a chunk added': Buffer.concat([sealed, chunk(1)]),
    };
    for (const [what, bytes] of Object.entries(changed)) expect([what, await codeOf(unseal(bytes))]).toEqual([what, 'damaged']);
  });

  it('binds the header to the content', async () => {
    const made = newHeader();
    const sealed = await seal(randomBytes(100), KEY, made);
    const salted = Buffer.concat([headerBytes({ ...made.header, salt: '00'.repeat(16) }), sealed.subarray(HEAD)]);
    expect(await codeOf(unseal(salted))).toBe('password');
  });

  it('refuses a made-up header before any work is done for it', async () => {
    const { header } = newHeader();
    const body = randomBytes(200);
    const withHeader = (change: Record<string, unknown>): Buffer => Buffer.concat([headerBytes({ ...header, ...change } as Header), body]);
    for (const change of [{ n: 2 ** 30 }, { n: 2 ** 10 }, { n: 131073 }, { n: '131072' }, { r: 1024 }, { p: 64 }, { kdf: 'none' }, { chunk: 2 ** 30 }, { salt: '' }, { nonce: 'ab' }, { more: 1 }]) expect([change, await codeOf(unseal(withHeader(change)))]).toEqual([change, 'not-a-backup']);
    expect(await codeOf(unseal(Buffer.concat([headerBytes(header, FORMAT_VERSION + 1), body])))).toBe('newer-format');
    expect(await codeOf(unseal(Buffer.concat([headerBytes(header, 0), body])))).toBe('not-a-backup');
    expect(await codeOf(unseal(Buffer.from('waive')))).toBe('not-a-backup');
    expect(await codeOf(unseal(randomBytes(5000)))).toBe('not-a-backup');
    // A header said to be longer than any header is.
    expect(await codeOf(unseal(Buffer.concat([MAGIC, Buffer.from([0, 1, 0xff, 0xff]), randomBytes(70_000)])))).toBe('not-a-backup');
  });

  it('makes the key from the letters, however they were typed', async () => {
    const { header } = newHeader();
    const composed = await deriveKey('pässwörter sind gut', header);
    const decomposed = await deriveKey('pässwörter sind gut'.normalize('NFD'), header);
    expect(composed.equals(decomposed)).toBe(true);
    expect(composed.length).toBe(32);
    expect((await deriveKey('passworter sind gut', header)).equals(composed)).toBe(false);
  });
});
