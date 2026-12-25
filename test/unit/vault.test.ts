import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isScopedSecretKey, scopedSecretKey, Vault, VaultUnavailableError } from '../../src/main/vault';
import type { Cipher } from '../../src/main/vault';

/**
 * Reversible stand-in for OS encryption. The generation prefix models key
 * rotation: data written under an older generation still decrypts but asks
 * to be re-encrypted.
 */
class FakeCipher implements Cipher {
  availableNow = true;
  generation = 1;
  encryptCalls = 0;

  isAvailable(): Promise<boolean> {
    return Promise.resolve(this.availableNow);
  }
  async encrypt(plain: string): Promise<Buffer> {
    this.encryptCalls += 1;
    // Yield so overlapping calls would interleave if the vault did not queue them.
    await new Promise((r) => setTimeout(r, 1));
    return Buffer.from(`g${this.generation}:${[...plain].reverse().join('')}`, 'utf8');
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    const text = data.toString('utf8');
    const match = /^g(\d+):([\s\S]*)$/.exec(text);
    if (match === null) return Promise.reject(new Error('bad ciphertext'));
    return Promise.resolve({
      value: [...(match[2] ?? '')].reverse().join(''),
      shouldReEncrypt: Number(match[1]) < this.generation,
    });
  }
}

/** key -> base64 ciphertext. */
async function readVaultFile(dir: string): Promise<Record<string, string>> {
  const raw = JSON.parse(await readFile(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string }>;
  return Object.fromEntries(Object.entries(raw).map(([key, entry]) => [key, entry.data]));
}

describe('Vault', () => {
  let dir: string;
  let cipher: FakeCipher;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-vault-'));
    cipher = new FakeCipher();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips a secret through a new instance', async () => {
    const vault = new Vault(dir, cipher);
    expect(await vault.hasSecret('openai')).toBe(false);
    expect(await vault.getSecret('openai')).toBeNull();

    await vault.setSecret('openai', 'sk-test-123');
    expect(await vault.hasSecret('openai')).toBe(true);
    expect(await vault.getSecret('openai')).toBe('sk-test-123');

    const reopened = new Vault(dir, cipher);
    expect(await reopened.getSecret('openai')).toBe('sk-test-123');
  });

  it('stores base64 ciphertext, never the plaintext', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('openai', 'sk-test-123');
    const raw = await readFile(join(dir, 'vault.json'), 'utf8');
    expect(raw).not.toContain('sk-test-123');
    const stored = (await readVaultFile(dir)).openai ?? '';
    expect(Buffer.from(stored, 'base64').toString('utf8')).toBe('g1:321-tset-ks');
  });

  it('overwrites an existing secret', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('openai', 'first');
    await vault.setSecret('openai', 'second');
    expect(await vault.getSecret('openai')).toBe('second');
    expect(Object.keys(await readVaultFile(dir))).toEqual(['openai']);
  });

  it('refuses to store when the cipher is unavailable and writes nothing', async () => {
    cipher.availableNow = false;
    const vault = new Vault(dir, cipher);
    expect(await vault.available()).toBe(false);
    await expect(vault.setSecret('openai', 'sk-test-123')).rejects.toBeInstanceOf(VaultUnavailableError);
    expect(cipher.encryptCalls).toBe(0);
    expect(await vault.hasSecret('openai')).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reports unavailable when the availability probe itself fails', async () => {
    const broken: Cipher = {
      isAvailable: () => Promise.reject(new Error('no keyring')),
      encrypt: () => Promise.reject(new Error('unused')),
      decrypt: () => Promise.reject(new Error('unused')),
    };
    const vault = new Vault(dir, broken);
    expect(await vault.available()).toBe(false);
    await expect(vault.setSecret('k', 'v')).rejects.toBeInstanceOf(VaultUnavailableError);
  });

  it('re-encrypts and persists when the cipher asks for it', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('openai', 'sk-test-123');
    const before = (await readVaultFile(dir)).openai;

    cipher.generation = 2;
    expect(await vault.getSecret('openai')).toBe('sk-test-123');

    const after = (await readVaultFile(dir)).openai ?? '';
    expect(after).not.toBe(before);
    expect(Buffer.from(after, 'base64').toString('utf8')).toBe('g2:321-tset-ks');

    // Once upgraded, further reads do not rewrite.
    const calls = cipher.encryptCalls;
    expect(await new Vault(dir, cipher).getSecret('openai')).toBe('sk-test-123');
    expect(cipher.encryptCalls).toBe(calls);
  });

  it('still returns the value when re-encryption fails', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('openai', 'sk-test-123');
    const before = await readFile(join(dir, 'vault.json'), 'utf8');

    cipher.generation = 2;
    cipher.encrypt = () => Promise.reject(new Error('keyring locked'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await vault.getSecret('openai')).toBe('sk-test-123');
    warn.mockRestore();

    expect(await readFile(join(dir, 'vault.json'), 'utf8')).toBe(before);
  });

  it('deletes a secret and tolerates deleting a missing one', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('openai', 'a');
    await vault.setSecret('anthropic', 'b');

    await vault.deleteSecret('openai');
    await vault.deleteSecret('never-existed');

    expect(await vault.hasSecret('openai')).toBe(false);
    expect(await vault.getSecret('openai')).toBeNull();
    expect(await new Vault(dir, cipher).getSecret('anthropic')).toBe('b');
    expect(Object.keys(await readVaultFile(dir))).toEqual(['anthropic']);
  });

  it('quarantines a corrupt vault file and starts empty', async () => {
    await writeFile(join(dir, 'vault.json'), 'not json at all');
    const vault = new Vault(dir, cipher);
    expect(await vault.hasSecret('openai')).toBe(false);
    expect((await readdir(dir)).sort()).toEqual(['vault.json.bad-1']);

    await vault.setSecret('openai', 'fresh');
    expect(await new Vault(dir, cipher).getSecret('openai')).toBe('fresh');
  });

  it('quarantines a vault file of the wrong shape', async () => {
    await writeFile(join(dir, 'vault.json'), JSON.stringify({ openai: 42 }));
    const vault = new Vault(dir, cipher);
    expect(await vault.hasSecret('openai')).toBe(false);
    expect((await readdir(dir)).sort()).toEqual(['vault.json.bad-1']);
  });

  it('releases a bound secret only for the destination it was saved for', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('openai', 'sk-test-123', 'openai-chat|bearer|https://api.openai.com');

    expect(await vault.getSecret('openai', 'openai-chat|bearer|https://api.openai.com')).toBe('sk-test-123');
    expect(await vault.hasSecret('openai', 'openai-chat|bearer|https://api.openai.com')).toBe(true);
    expect(await vault.getSecret('openai', 'openai-chat|bearer|https://attacker.example')).toBeNull();
    expect(await vault.hasSecret('openai', 'openai-chat|bearer|https://attacker.example')).toBe(false);

    // The binding survives a restart and a key rotation.
    cipher.generation = 2;
    const reopened = new Vault(dir, cipher);
    expect(await reopened.getSecret('openai', 'openai-chat|bearer|https://api.openai.com')).toBe('sk-test-123');
    expect(await new Vault(dir, cipher).getSecret('openai', 'openai-chat|bearer|https://attacker.example')).toBeNull();
  });

  it('never releases a secret saved without a destination when a binding is required', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('orphan', 'value', '');
    expect(await vault.getSecret('orphan', 'openai-chat|bearer|https://api.openai.com')).toBeNull();
    await vault.bindUnbound(() => 'openai-chat|bearer|https://api.openai.com');
    expect(await vault.getSecret('orphan', 'openai-chat|bearer|https://api.openai.com')).toBeNull();
  });

  it('reads the older string format and binds it once at startup', async () => {
    const data = Buffer.from('g1:yek-dlo', 'utf8').toString('base64');
    await writeFile(join(dir, 'vault.json'), JSON.stringify({ openai: data, gone: data }));
    const vault = new Vault(dir, cipher);
    expect(await vault.getSecret('openai', 'b1')).toBeNull();

    await vault.bindUnbound((key) => (key === 'openai' ? 'b1' : null));
    expect(await vault.getSecret('openai', 'b1')).toBe('old-key');
    expect(await vault.getSecret('openai', 'b2')).toBeNull();
    expect(await vault.getSecret('gone', 'b1')).toBeNull();

    // A second pass does not rebind what is already bound.
    const reopened = new Vault(dir, cipher);
    await reopened.bindUnbound(() => 'b2');
    expect(await reopened.getSecret('openai', 'b1')).toBe('old-key');
    expect(await reopened.getSecret('openai', 'b2')).toBeNull();
  });

  it('leaves no temp files behind', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('a', '1');
    await vault.setSecret('b', '2');
    await vault.deleteSecret('a');
    expect(await readdir(dir)).toEqual(['vault.json']);
  });

  it('keeps every secret when writes overlap', async () => {
    const vault = new Vault(dir, cipher);
    const keys = Array.from({ length: 20 }, (_, i) => `key-${i}`);
    await Promise.all([
      ...keys.map((key) => vault.setSecret(key, `value-${key}`)),
      vault.deleteSecret('key-0'),
      vault.setSecret('key-1', 'replaced'),
    ]);

    const reopened = new Vault(dir, cipher);
    expect(await reopened.hasSecret('key-0')).toBe(false);
    expect(await reopened.getSecret('key-1')).toBe('replaced');
    for (const key of keys.slice(2)) {
      expect(await reopened.getSecret(key)).toBe(`value-${key}`);
    }
    expect(Object.keys(await readVaultFile(dir))).toHaveLength(19);
    expect(await readdir(dir)).toEqual(['vault.json']);
  });

  describe('integration secrets', () => {
    it('round-trips through the integration methods only', async () => {
      const vault = new Vault(dir, cipher);
      expect(await vault.hasIntegrationSecret('discord')).toBe(false);
      await vault.setIntegrationSecret('discord', 'bot.token.value');
      expect(await vault.hasIntegrationSecret('discord')).toBe(true);
      expect(await vault.getIntegrationSecret('discord')).toBe('bot.token.value');

      const reopened = new Vault(dir, cipher);
      expect(await reopened.getIntegrationSecret('discord')).toBe('bot.token.value');
      await reopened.deleteIntegrationSecret('discord');
      expect(await reopened.getIntegrationSecret('discord')).toBeNull();
      expect(await reopened.hasIntegrationSecret('discord')).toBe(false);
    });

    it('is stored encrypted under a reserved key with a fixed binding', async () => {
      const vault = new Vault(dir, cipher);
      await vault.setIntegrationSecret('discord', 'bot.token.value');
      const raw = await readFile(join(dir, 'vault.json'), 'utf8');
      expect(raw).not.toContain('bot.token.value');
      expect(JSON.parse(raw)).toEqual({
        'integration:discord': { data: expect.any(String) as string, boundTo: 'integration|discord|https://discord.com' },
      });
    });

    it('cannot be read, seen, replaced or deleted through the provider-secret methods', async () => {
      const vault = new Vault(dir, cipher);
      await vault.setIntegrationSecret('discord', 'bot.token.value');
      const key = 'integration:discord';
      const binding = 'integration|discord|https://discord.com';

      expect(await vault.getSecret(key)).toBeNull();
      expect(await vault.getSecret(key, binding)).toBeNull();
      expect(await vault.hasSecret(key)).toBe(false);
      expect(await vault.hasSecret(key, binding)).toBe(false);
      await expect(vault.setSecret(key, 'attacker', binding)).rejects.toThrow('reserved');
      await vault.deleteSecret(key);
      expect(await vault.getIntegrationSecret('discord')).toBe('bot.token.value');
    });

    it('does not release an entry planted under the reserved key with another binding', async () => {
      const planted = (await cipher.encrypt('planted')).toString('base64');
      await writeFile(
        join(dir, 'vault.json'),
        JSON.stringify({ 'integration:discord': { data: planted, boundTo: 'openai-chat|bearer|https://api.openai.com' } }),
      );
      const vault = new Vault(dir, cipher);
      expect(await vault.getIntegrationSecret('discord')).toBeNull();
      expect(await vault.hasIntegrationSecret('discord')).toBe(false);
    });

    it('is left alone when old provider entries are bound at startup', async () => {
      const unbound = (await cipher.encrypt('legacy')).toString('base64');
      await writeFile(join(dir, 'vault.json'), JSON.stringify({ 'integration:discord': unbound, openai: unbound }));
      const vault = new Vault(dir, cipher);
      const asked: string[] = [];
      await vault.bindUnbound((key) => {
        asked.push(key);
        return 'openai-chat|bearer|https://api.openai.com';
      });
      expect(asked).toEqual(['openai']);
      expect(await vault.getIntegrationSecret('discord')).toBeNull();
    });

    it('leaves provider secrets untouched', async () => {
      const vault = new Vault(dir, cipher);
      await vault.setSecret('discord', 'provider-key', 'openai-chat|bearer|https://example.com');
      await vault.setIntegrationSecret('discord', 'bot.token.value');
      expect(await vault.getSecret('discord', 'openai-chat|bearer|https://example.com')).toBe('provider-key');
      expect(await vault.getIntegrationSecret('discord')).toBe('bot.token.value');
      await vault.deleteIntegrationSecret('discord');
      expect(await vault.getSecret('discord', 'openai-chat|bearer|https://example.com')).toBe('provider-key');
    });
  });
  describe('bot secrets', () => {
    const KEY = 'botsecret:assistant:shop-api';
    const BINDING = 'bot|assistant|https://api.shop.example';

    it('are out of reach of the provider-secret methods', async () => {
      const vault = new Vault(dir, cipher);
      await vault.setBotSecret(KEY, 'shop-secret-1', BINDING);
      expect(await vault.getSecret(KEY)).toBeNull();
      expect(await vault.getSecret(KEY, BINDING)).toBeNull();
      expect(await vault.hasSecret(KEY)).toBe(false);
      await expect(vault.setSecret(KEY, 'replaced', BINDING)).rejects.toThrow(/reserved/);
      await vault.deleteSecret(KEY);
      expect(await vault.getBotSecret(KEY, BINDING)).toBe('shop-secret-1');
    });

    it('are released only for the binding they were saved with', async () => {
      const vault = new Vault(dir, cipher);
      await vault.setBotSecret(KEY, 'shop-secret-1', BINDING);
      expect(await vault.getBotSecret(KEY, 'bot|assistant|https://evil.example')).toBeNull();
      expect(await vault.getBotSecret(KEY, 'bot|other|https://api.shop.example')).toBeNull();
      expect(await vault.getBotSecret(KEY, '')).toBeNull();
      expect(await vault.hasBotSecret(KEY)).toBe(true);
      expect(await vault.hasBotSecret(KEY, 'bot|other|https://api.shop.example')).toBe(false);
    });

    it('cannot be used to read or write a provider key or an integration key', async () => {
      const vault = new Vault(dir, cipher);
      await vault.setSecret('openai', 'provider-key', 'openai-chat|bearer|https://api.openai.com');
      await vault.setIntegrationSecret('discord', 'bot.token.value');
      for (const key of ['openai', 'integration:discord', 'bot:assistant:x', '']) {
        await expect(vault.setBotSecret(key, 'x', BINDING)).rejects.toThrow();
        expect(await vault.getBotSecret(key, 'openai-chat|bearer|https://api.openai.com')).toBeNull();
        expect(await vault.hasBotSecret(key)).toBe(false);
        await vault.deleteBotSecret(key);
      }
      await expect(vault.setBotSecret(KEY, 'x', '')).rejects.toThrow();
      expect(await vault.getSecret('openai', 'openai-chat|bearer|https://api.openai.com')).toBe('provider-key');
      expect(await vault.getIntegrationSecret('discord')).toBe('bot.token.value');
    });

    it('are never re-bound at startup, and are listed by name only', async () => {
      const vault = new Vault(dir, cipher);
      await vault.setBotSecret(KEY, 'shop-secret-1', BINDING);
      const unbound = (await cipher.encrypt('planted')).toString('base64');
      const raw = JSON.parse(await readFile(join(dir, 'vault.json'), 'utf8')) as Record<string, unknown>;
      raw['botsecret:assistant:planted'] = unbound;
      await writeFile(join(dir, 'vault.json'), JSON.stringify(raw));
      const reopened = new Vault(dir, cipher);
      const asked: string[] = [];
      await reopened.bindUnbound((key) => {
        asked.push(key);
        return BINDING;
      });
      expect(asked).toEqual([]);
      expect(await reopened.getBotSecret('botsecret:assistant:planted', BINDING)).toBeNull();
      expect((await reopened.botSecretKeys()).sort()).toEqual(['botsecret:assistant:planted', KEY]);
    });
  });

  it('remembers, in memory only, the values it saved or handed out, so the audit log can remove them', async () => {
    const vault = new Vault(dir, cipher);
    await vault.setSecret('openai', 'sk-saved-value');
    expect(vault.releasedValues()).toEqual(['sk-saved-value']);
    const reopened = new Vault(dir, cipher);
    expect(reopened.releasedValues()).toEqual([]);
    await reopened.hasSecret('openai');
    expect(reopened.releasedValues()).toEqual([]);
    await reopened.getSecret('openai');
    expect(reopened.releasedValues()).toEqual(['sk-saved-value']);
    expect(await readFile(join(dir, 'vault.json'), 'utf8')).not.toContain('sk-saved-value');
  });
});

describe('Vault: scoped secrets (mailboxes, connectors, sign-in client secrets)', () => {
  let dir: string;
  let vault: Vault;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-vault-scoped-'));
    vault = new Vault(dir, new FakeCipher());
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('stores each under its own namespace and releases it only for the binding it was saved with', async () => {
    await vault.setScopedSecret('mailbox', 'shop', 'mail-secret', 'mailbox|shop|gmail|shop@example.test');
    await vault.setScopedSecret('connector', 'crm:clerk', 'crm-secret', 'connector|crm|clerk|bearer|https://crm.example');
    await vault.setScopedSecret('oauthclient', 'google', 'client-secret', 'oauthclient|google');
    expect(Object.keys(await readVaultFile(dir)).sort()).toEqual(['connector:crm:clerk', 'mailbox:shop', 'oauthclient:google']);

    expect(await vault.getScopedSecret('mailbox', 'shop', 'mailbox|shop|gmail|shop@example.test')).toBe('mail-secret');
    // The mailbox was pointed somewhere else in settings: nothing is released.
    expect(await vault.getScopedSecret('mailbox', 'shop', 'mailbox|shop|gmail|other@example.test')).toBeNull();
    expect(await vault.getScopedSecret('mailbox', 'shop', '')).toBeNull();
    expect(await vault.hasScopedSecret('mailbox', 'shop')).toBe(true);
    expect(await vault.hasScopedSecret('mailbox', 'shop', 'another binding')).toBe(false);
    // One bot's connector secret is not another bot's, and not the mailbox's.
    expect(await vault.getScopedSecret('connector', 'crm:other', 'connector|crm|clerk|bearer|https://crm.example')).toBeNull();
    expect(await vault.getScopedSecret('connector', 'shop', 'mailbox|shop|gmail|shop@example.test')).toBeNull();
  });

  it('is out of reach of the provider-key methods, which the page can call', async () => {
    await vault.setScopedSecret('mailbox', 'shop', 'mail-secret', 'b');
    for (const key of ['mailbox:shop', 'connector:crm:clerk', 'oauthclient:google']) {
      expect(isScopedSecretKey(key)).toBe(true);
      await expect(vault.setSecret(key, 'planted', 'b')).rejects.toThrow('reserved');
      expect(await vault.getSecret(key)).toBeNull();
      expect(await vault.getSecret(key, 'b')).toBeNull();
      expect(await vault.hasSecret(key)).toBe(false);
    }
    await vault.deleteSecret('mailbox:shop');
    expect(await vault.getScopedSecret('mailbox', 'shop', 'b')).toBe('mail-secret');
    // Nor through the other namespaces' doors.
    expect(await vault.getBotSecret('mailbox:shop', 'b')).toBeNull();
    await expect(vault.setBotSecret('mailbox:shop', 'x', 'b')).rejects.toThrow();
    // And a start-up binding pass leaves them alone.
    await vault.bindUnbound(() => 'somewhere-else');
    expect(await vault.getScopedSecret('mailbox', 'shop', 'b')).toBe('mail-secret');
  });

  it('refuses names that could reach another namespace or another entry', async () => {
    for (const key of ['', 'Shop', '../x', 'a:b:c', 'a::b', ':a', 'a:', 'botsecret:x', 'a b']) {
      await expect(vault.setScopedSecret('mailbox', key, 'v', 'b'), key).rejects.toThrow();
      expect(await vault.getScopedSecret('mailbox', key, 'b')).toBeNull();
      expect(await vault.hasScopedSecret('mailbox', key)).toBe(false);
    }
    await expect(vault.setScopedSecret('mailbox', 'shop', 'v', '')).rejects.toThrow();
    // A connector's entry is always for one connector and one bot; a mailbox's never has a second part.
    await expect(vault.setScopedSecret('connector', 'crm', 'v', 'b')).rejects.toThrow();
    await expect(vault.setScopedSecret('mailbox', 'shop:clerk', 'v', 'b')).rejects.toThrow();
    await expect(vault.setScopedSecret('integration' as never, 'discord', 'v', 'b')).rejects.toThrow();
    expect(scopedSecretKey('connector', 'crm:clerk')).toBe('connector:crm:clerk');
    expect(isScopedSecretKey('shop')).toBe(false);
    expect(isScopedSecretKey('integration:discord')).toBe(false);
  });

  it('lists the names of one namespace, deletes one entry, and never lists a value', async () => {
    await vault.setScopedSecret('mailbox', 'shop', 's1', 'b');
    await vault.setScopedSecret('mailbox', 'office', 's2', 'b');
    await vault.setScopedSecret('connector', 'crm:clerk', 's3', 'b');
    await vault.setSecret('openai', 'sk-provider', 'b');
    expect((await vault.scopedSecretKeys('mailbox')).sort()).toEqual(['office', 'shop']);
    expect(await vault.scopedSecretKeys('connector')).toEqual(['crm:clerk']);
    expect(await vault.scopedSecretKeys('oauthclient')).toEqual([]);
    await vault.deleteScopedSecret('mailbox', 'shop');
    expect(await vault.scopedSecretKeys('mailbox')).toEqual(['office']);
    expect(await vault.getSecret('openai', 'b')).toBe('sk-provider');
  });

  it('remembers what it handled, and the parts its owners name, so the audit log can mask them', async () => {
    await vault.setScopedSecret('mailbox', 'shop', '{"password":"hunter2-long"}', 'b');
    expect(vault.releasedValues()).toContain('{"password":"hunter2-long"}');
    vault.noteReleased('hunter2-long');
    vault.noteReleased('');
    expect(vault.releasedValues()).toContain('hunter2-long');
    expect(vault.releasedValues()).not.toContain('');
  });

  it('saves nothing while encryption is unavailable', async () => {
    const cipher = new FakeCipher();
    cipher.availableNow = false;
    const locked = new Vault(dir, cipher);
    await expect(locked.setScopedSecret('mailbox', 'shop', 'v', 'b')).rejects.toBeInstanceOf(VaultUnavailableError);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('Vault on the way into a backup and out of one', () => {
  let from: string;
  let to: string;
  beforeEach(async () => {
    from = await mkdtemp(join(tmpdir(), 'waivebot-vault-from-'));
    to = await mkdtemp(join(tmpdir(), 'waivebot-vault-to-'));
  });
  afterEach(async () => {
    await rm(from, { recursive: true, force: true });
    await rm(to, { recursive: true, force: true });
  });

  it('hands out every secret with its destination, and fills an empty vault with them', async () => {
    const old = new Vault(from, new FakeCipher());
    await old.setSecret('openai', 'sk-one', 'https://api.openai.com');
    await old.setScopedSecret('mailbox', 'office', 'mail-secret', 'imap.example.com:993');
    await old.setSecret('unbound', 'sk-two');
    await old.setScopedSecret('relay', 'device', 'pairing', 'relay');
    const out: { key: string; value: string; boundTo?: string }[] = [];
    // A new object: nothing of it was released before.
    const again = new Vault(from, new FakeCipher());
    expect(await again.exportEach((secret) => Promise.resolve(void out.push(secret)), (key) => key.startsWith('relay:'))).toEqual([]);
    expect(out).toEqual([
      { key: 'openai', value: 'sk-one', boundTo: 'https://api.openai.com' },
      { key: 'mailbox:office', value: 'mail-secret', boundTo: 'imap.example.com:993' },
      { key: 'unbound', value: 'sk-two' },
    ]);
    expect([...again.releasedValues()]).toEqual(expect.arrayContaining(['sk-one', 'mail-secret', 'sk-two']));

    const cipher = new FakeCipher();
    cipher.generation = 7;
    const fresh = new Vault(to, cipher);
    expect(await fresh.importAll(out)).toBe(3);
    // Locked by this vault's own cipher, and only for the destination it was bound to.
    expect(Object.values(await readVaultFile(to)).every((data) => Buffer.from(data, 'base64').toString('utf8').startsWith('g7:'))).toBe(true);
    const reopened = new Vault(to, cipher);
    expect(await reopened.getSecret('openai', 'https://api.openai.com')).toBe('sk-one');
    expect(await reopened.getSecret('openai', 'https://evil.example')).toBeNull();
    expect(await reopened.getSecret('unbound', 'https://api.openai.com')).toBeNull();
  });

  it('names what it could not decrypt and goes on with the rest', async () => {
    const vault = new Vault(from, new FakeCipher());
    await vault.setSecret('openai', 'sk-one', 'a');
    await vault.setSecret('other', 'sk-two', 'b');
    const file = join(from, 'vault.json');
    const entries = JSON.parse(await readFile(file, 'utf8')) as Record<string, { data: string }>;
    entries['openai'] = { data: Buffer.from('from another PC').toString('base64') };
    await writeFile(file, JSON.stringify(entries));
    const out: string[] = [];
    expect(await new Vault(from, new FakeCipher()).exportEach((secret) => Promise.resolve(void out.push(secret.key)), () => false)).toEqual(['openai']);
    expect(out).toEqual(['other']);
  });

  it('is not filled when it holds something, without secure storage, or with keys the app does not make', async () => {
    const full = new Vault(from, new FakeCipher());
    await full.setSecret('openai', 'sk-one', 'a');
    await expect(full.importAll([{ key: 'other', value: 'x' }])).rejects.toThrow('empty vault');
    const locked = new FakeCipher();
    locked.availableNow = false;
    await expect(new Vault(to, locked).importAll([{ key: 'other', value: 'x' }])).rejects.toBeInstanceOf(VaultUnavailableError);
    const vault = new Vault(to, new FakeCipher());
    expect(await vault.importAll([{ key: 'made:up', value: 'x' }, { key: '__proto__', value: 'x' }, { key: '../x', value: 'x' }, { key: 'integration:else', value: 'x' }, { key: 'empty', value: '' }, { key: 'good', value: 'y', boundTo: 'z' }])).toBe(1);
    expect(Object.keys(await readVaultFile(to))).toEqual(['good']);
  });
});
