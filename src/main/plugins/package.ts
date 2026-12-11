import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PLUGIN_SIGNATURE_FILE } from '../../shared/plugins';
import type { TrustedPublisher } from '../../shared/plugins';

/**
 * What a plugin package is on disk, and how it is told that a package is
 * the one its publisher signed (C7, SEC10).
 *
 * The digest covers every file's path and content, so a changed, added,
 * removed or renamed file gives another digest. The signature file is left
 * out, because it is made from the digest. Links are refused outright: a
 * link is how a folder reaches outside itself, and a package has no need of
 * one.
 */
export const PACKAGE_LIMITS = {
  maxFiles: 2000,
  maxFileBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxDepth: 12,
  maxPathChars: 300,
} as const;

/** A problem with a package, in words the owner can be shown. */
export class PackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageError';
  }
}

export interface PackageFile {
  /** Relative to the package folder, with forward slashes on every system. */
  path: string;
  abs: string;
  bytes: number;
}

/** Every regular file of the package, sorted by path. Throws `PackageError` for a link, an odd file or a package that is too big. */
export async function listPackageFiles(folder: string): Promise<PackageFile[]> {
  const root = resolve(folder);
  const files: PackageFile[] = [];
  let total = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > PACKAGE_LIMITS.maxDepth) throw new PackageError('The package has folders nested too deeply.');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      throw new PackageError('The package folder could not be read.');
    }
    for (const name of names.sort()) {
      const abs = join(dir, name);
      const info = await lstat(abs).catch(() => null);
      if (info === null) throw new PackageError('The package folder changed while it was being read.');
      const rel = relative(root, abs).split(sep).join('/');
      if (info.isSymbolicLink()) throw new PackageError(`The package contains a link ("${rel.slice(0, 120)}"). Links are not allowed in a package, because a link can point outside it.`);
      if (info.isDirectory()) {
        await walk(abs, depth + 1);
        continue;
      }
      if (!info.isFile()) throw new PackageError(`The package contains something that is not an ordinary file ("${rel.slice(0, 120)}").`);
      if (rel === PLUGIN_SIGNATURE_FILE) continue;
      if (rel.length > PACKAGE_LIMITS.maxPathChars || /[\0\r\n]/.test(rel)) throw new PackageError('The package contains a file with a name that is too long or not usable.');
      if (info.size > PACKAGE_LIMITS.maxFileBytes) throw new PackageError(`The package contains a file that is too large ("${rel.slice(0, 120)}").`);
      total += info.size;
      if (total > PACKAGE_LIMITS.maxTotalBytes) throw new PackageError('The package is too large.');
      files.push({ path: rel, abs, bytes: info.size });
      if (files.length > PACKAGE_LIMITS.maxFiles) throw new PackageError('The package has too many files.');
    }
  };
  const top = await lstat(root).catch(() => null);
  if (top === null || !top.isDirectory() || top.isSymbolicLink()) throw new PackageError('That is not a folder.');
  await walk(root, 0);
  // Code-unit order, the same on every system and in every language setting.
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function hashFile(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', () => fail(new PackageError('A file of the package could not be read.')));
    stream.on('end', () => done(hash.digest('hex')));
  });
}

/**
 * The digest a package is signed over: SHA-256, in hex, over one line per
 * file (`<path>\0<SHA-256 of the file>\n`) in sorted order, the signature
 * file left out.
 */
export async function packageDigest(folder: string): Promise<string> {
  const files = await listPackageFiles(folder);
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file.path}\0${await hashFile(file.abs)}\n`, 'utf8');
  return hash.digest('hex');
}

/** What is signed: the digest with a fixed prefix, so a signature made for anything else can never pass for a package's. */
export function signedMessage(digest: string): Buffer {
  return Buffer.from(`waivebot-plugin-v1:${digest}`, 'utf8');
}

/**
 * Checks an Ed25519 signature (base64) over a package digest with a
 * publisher's public key (base64 of its SPKI form), using Node's own crypto.
 * Anything malformed is simply not valid.
 */
export function verifyPluginSignature(input: { digest: string; signature: string; publicKey: string }): boolean {
  if (!/^[0-9a-f]{64}$/.test(input.digest)) return false;
  try {
    const signature = Buffer.from(input.signature.trim(), 'base64');
    if (signature.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.from(input.publicKey, 'base64'), format: 'der', type: 'spki' });
    // Only this one kind of key: a publisher entry holding another kind is not quietly accepted.
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, signedMessage(input.digest), key, signature);
  } catch {
    return false;
  }
}

export type SignatureStatus = 'valid' | 'invalid' | 'unknown-publisher' | 'missing';

/**
 * Whether a package's signature is good, and by a publisher the owner
 * trusts. `signature` is the text of the signature file, or null when the
 * package has none. The key is looked up by the id the manifest names; a
 * manifest cannot bring its own key.
 */
export function signatureStatus(input: { digest: string; signature: string | null; keyId: string; trusted: readonly TrustedPublisher[] }): SignatureStatus {
  if (input.signature === null || input.signature.trim() === '') return 'missing';
  const publisher = input.trusted.find((entry) => entry.keyId === input.keyId);
  if (publisher === undefined) return 'unknown-publisher';
  return verifyPluginSignature({ digest: input.digest, signature: input.signature, publicKey: publisher.publicKey }) ? 'valid' : 'invalid';
}

/**
 * `<parent>/<name>` only if that really is a direct child of `parent`
 * (X-39). The name comes from a manifest or from a list kept on disk; in
 * another project a path taken from such a file once aimed a recursive
 * delete outside the folder it belonged to. Null means: do nothing.
 */
export function confineChild(parent: string, name: string): string | null {
  if (name === '' || name === '.' || name === '..' || /[\\/\0]/.test(name) || isAbsolute(name)) return null;
  const base = resolve(parent);
  const target = resolve(base, name);
  return dirname(target) === base && target !== base ? target : null;
}

/** Copies exactly the listed files into a new folder. Nothing is linked, and nothing outside the list comes along. */
export async function copyPackage(files: readonly PackageFile[], signatureFrom: string | null, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const target = resolve(destination, ...file.path.split('/'));
    const rel = relative(destination, target);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new PackageError('The package contains a file with a name that is not usable.');
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(file.abs, target);
  }
  if (signatureFrom !== null) await copyFile(signatureFrom, join(destination, PLUGIN_SIGNATURE_FILE));
}
