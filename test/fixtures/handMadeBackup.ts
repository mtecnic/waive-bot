import { ContentWriter } from '../../src/main/backup/content';
import type { Manifest } from '../../src/main/backup/content';
import { deriveKey, newHeader, SealingWriter } from '../../src/main/backup/format';

/**
 * A backup file nobody's app made: whoever knows the password can write anything into the locked part. For tests of
 * what a restore takes from such a file.
 */
export interface HandMade {
  manifest: Manifest;
  /** Name in the file (`data/settings.json`) and what is in it. */
  files: Readonly<Record<string, string | Buffer>>;
  secrets?: readonly { key: string; value: string; boundTo?: string }[];
}

export async function handMadeBackup(password: string, made: HandMade): Promise<Buffer> {
  const { header, bytes } = newHeader();
  const out: Buffer[] = [bytes];
  const sealed = new SealingWriter(await deriveKey(password, header), header, bytes, (part) => Promise.resolve(void out.push(part)));
  const content = new ContentWriter(sealed);
  await content.manifest(made.manifest);
  for (const [name, text] of Object.entries(made.files)) await content.file(name, typeof text === 'string' ? Buffer.from(text, 'utf8') : text);
  for (const secret of made.secrets ?? []) await content.secret(Buffer.from(JSON.stringify(secret), 'utf8'));
  await content.end([]);
  await sealed.end();
  return Buffer.concat(out);
}
