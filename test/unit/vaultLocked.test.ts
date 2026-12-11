import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vault, VaultUnavailableError } from '../../src/main/vault';
import type { Cipher } from '../../src/main/vault';

const electron = vi.hoisted(() => ({ isPackaged: false }));
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electron.isPackaged;
    },
    isReady: () => true,
  },
  safeStorage: {
    isAsyncEncryptionAvailable: () => Promise.resolve(false),
    getSelectedStorageBackend: () => 'basic_text',
    encryptStringAsync: () => Promise.reject(new Error('unavailable')),
    decryptStringAsync: () => Promise.reject(new Error('unavailable')),
  },
}));

/**
 * Stands in for operating-system encryption that can be locked, missing, or
 * unable to open some entries (a keyring that is not unlocked yet, a profile
 * copied from another PC).
 */
class LockableCipher implements Cipher {
  available = true;
  /** Plain values whose ciphertext can no longer be opened. */
  readonly undecryptable = new Set<string>();
  encryptCalls = 0;

  isAvailable(): Promise<boolean> {
    return Promise.resolve(this.available);
  }
  encrypt(plain: string): Promise<Buffer> {
    this.encryptCalls += 1;
    return Promise.resolve(Buffer.from(`enc:${plain}`, 'utf8'));
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    const value = data.toString('utf8').replace(/^enc:/, '');
    if (!this.available || this.undecryptable.has(value)) return Promise.reject(new Error('The key is locked.'));
    return Promise.resolve({ value, shouldReEncrypt: false });
  }
}

/**
 * In the earlier project, a save made while the keyring was not available
 * wrote the blank it had read in place of every secret it could not decrypt.
 * Here a save touches only its own entry, and writes nothing at all while
 * encryption is unavailable.
 */
describe('Vault while encryption is locked or unavailable (P-048, X-03)', () => {
  let dir: string;
  let cipher: LockableCipher;
  const raw = async (): Promise<Record<string, { data: string; boundTo?: string }>> => JSON.parse(await readFile(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string; boundTo?: string }>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-vault-locked-'));
    cipher = new LockableCipher();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('decrypt fails for entry A, save entry B: entry A\'s ciphertext is unchanged', async () => {
    const first = new Vault(dir, cipher);
    await first.setSecret('entry-a', 'secret-a', 'openai-chat|bearer|https://a.example');
    const before = (await raw())['entry-a'];

    // A new start of the app, and A can no longer be opened.
    cipher.undecryptable.add('secret-a');
    const vault = new Vault(dir, cipher);
    await expect(vault.getSecret('entry-a')).rejects.toThrow();
    await vault.setSecret('entry-b', 'secret-b', 'openai-chat|bearer|https://b.example');

    const after = await raw();
    expect(after['entry-a']).toEqual(before);
    expect(after['entry-b']?.data).toBe(Buffer.from('enc:secret-b').toString('base64'));
    expect(Object.keys(after).sort()).toEqual(['entry-a', 'entry-b']);

    // Removing B, saving a bot secret and saving an integration secret leave A alone too.
    await vault.deleteSecret('entry-b');
    await vault.setBotSecret('botsecret:assistant:api', 'secret-c', 'bot|assistant|https://c.example');
    await vault.setIntegrationSecret('discord', 'secret-d');
    expect((await raw())['entry-a']).toEqual(before);

    // When the key comes back, A is still there.
    cipher.undecryptable.clear();
    expect(await new Vault(dir, cipher).getSecret('entry-a', 'openai-chat|bearer|https://a.example')).toBe('secret-a');
  });

  it('a failed read never rewrites the file', async () => {
    const first = new Vault(dir, cipher);
    await first.setSecret('entry-a', 'secret-a');
    const before = await readFile(join(dir, 'vault.json'), 'utf8');
    cipher.undecryptable.add('secret-a');
    const vault = new Vault(dir, cipher);
    await expect(vault.getSecret('entry-a')).rejects.toThrow();
    expect(await vault.hasSecret('entry-a')).toBe(true);
    expect(await readFile(join(dir, 'vault.json'), 'utf8')).toBe(before);
  });

  it('a save with encryption unavailable writes nothing, for every kind of secret', async () => {
    cipher.available = false;
    const vault = new Vault(dir, cipher);
    await expect(vault.setSecret('openai', 'sk-1')).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(vault.setBotSecret('botsecret:assistant:api', 'sk-2', 'bot|assistant|https://c.example')).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(vault.setIntegrationSecret('discord', 'sk-3')).rejects.toBeInstanceOf(VaultUnavailableError);
    expect(await readdir(dir)).toEqual([]);
    expect(cipher.encryptCalls).toBe(0);
    expect(vault.releasedValues()).toEqual([]);
  });

  it('a save while encryption is unavailable leaves every stored entry byte for byte as it was', async () => {
    const first = new Vault(dir, cipher);
    await first.setSecret('entry-a', 'secret-a');
    await first.setSecret('entry-b', 'secret-b');
    const before = await readFile(join(dir, 'vault.json'), 'utf8');

    cipher.available = false;
    const vault = new Vault(dir, cipher);
    await expect(vault.setSecret('entry-a', '')).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(vault.setSecret('entry-c', 'secret-c')).rejects.toBeInstanceOf(VaultUnavailableError);
    expect(await readFile(join(dir, 'vault.json'), 'utf8')).toBe(before);
    expect(await readdir(dir)).toEqual(['vault.json']);
    // Nothing is stored in a readable form either: no base64 of the plain value.
    expect(before).not.toContain(Buffer.from('secret-a').toString('base64'));
  });
});

describe('cipher selection (X-03)', () => {
  afterEach(() => {
    electron.isPackaged = false;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('a packaged build ignores WAIVEBOT_TEST_INSECURE_VAULT', async () => {
    const { InsecureTestCipher, selectCipher } = await import('../../src/main/safeStorageCipher');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('WAIVEBOT_TEST_INSECURE_VAULT', '1');

    electron.isPackaged = false;
    expect(selectCipher()).toBeInstanceOf(InsecureTestCipher);

    electron.isPackaged = true;
    const packaged = selectCipher();
    expect(packaged).not.toBeInstanceOf(InsecureTestCipher);
    // With no keyring the real cipher reports unavailable, so the vault refuses to store rather than fall back.
    expect(await packaged.isAvailable()).toBe(false);
    const dir = await mkdtemp(join(tmpdir(), 'waivebot-vault-packaged-'));
    try {
      await expect(new Vault(dir, packaged).setSecret('openai', 'sk-1')).rejects.toBeInstanceOf(VaultUnavailableError);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('without the variable, an unpackaged build uses the real cipher too', async () => {
    const { InsecureTestCipher, selectCipher } = await import('../../src/main/safeStorageCipher');
    vi.stubEnv('WAIVEBOT_TEST_INSECURE_VAULT', '');
    expect(selectCipher()).not.toBeInstanceOf(InsecureTestCipher);
  });
});
