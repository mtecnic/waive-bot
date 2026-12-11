import { generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { packageDigest, signedMessage } from '../../../src/main/plugins/package';
import { PLUGIN_MANIFEST_FILE, PLUGIN_SIGNATURE_FILE } from '../../../src/shared/plugins';
import type { TrustedPublisher } from '../../../src/shared/plugins';

/**
 * Builds stand-in add-on packages for tests. Keys are made fresh for every
 * test run and exist only in memory: no publisher key is kept in this
 * repository, because the app ships with none.
 */
export interface TestPublisher {
  trusted: TrustedPublisher;
  privateKey: KeyObject;
}

export function makePublisher(keyId: string, name = 'Example Tools Ltd'): TestPublisher {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { trusted: { keyId, name, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }, privateKey };
}

export const PACKAGE_SERVER = join(__dirname, 'server', 'index.mjs');

export function manifestFor(name: string, publisher: TestPublisher, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    version: '1.2.3',
    publisher: { name: publisher.trusted.name, keyId: publisher.trusted.keyId },
    description: 'Says hello. A stand-in package for tests.',
    permissions: { network: [] },
    server: { kind: 'stdio', command: 'node', args: ['server/index.mjs'] },
    tools: [{ name: 'hello', description: 'Says hello.', effect: 'read' }],
    ...over,
  };
}

export async function signFolder(folder: string, publisher: TestPublisher): Promise<string> {
  const digest = await packageDigest(folder);
  writeFileSync(join(folder, PLUGIN_SIGNATURE_FILE), sign(null, signedMessage(digest), publisher.privateKey).toString('base64'));
  return digest;
}

/** Writes a package folder and, unless `publisher` is null, signs it. Returns its digest. */
export async function makePlugin(folder: string, manifest: Record<string, unknown>, publisher: TestPublisher | null, extraFiles: Record<string, string> = {}): Promise<string> {
  mkdirSync(join(folder, 'server'), { recursive: true });
  writeFileSync(join(folder, PLUGIN_MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  copyFileSync(PACKAGE_SERVER, join(folder, 'server', 'index.mjs'));
  for (const [path, text] of Object.entries(extraFiles)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return publisher === null ? packageDigest(folder) : signFolder(folder, publisher);
}
