import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/main/audit/auditLog';
import { BotSecrets, botSecretBinding, botSecretKey } from '../../src/main/botSecrets';
import { integrationSecretKey, isIntegrationKey } from '../../src/main/secretBinding';
import { isBotSecretKey, Vault } from '../../src/main/vault';
import type { Cipher } from '../../src/main/vault';
import type { AuditInput } from '../../src/shared/audit';
import { defaultBot } from '../../src/shared/bots';
import type { BotDefinition } from '../../src/shared/bots';
import { ID_PATTERN } from '../../src/shared/ids';
import { Settings } from '../../src/shared/settings';

class FakeCipher implements Cipher {
  failDecrypt = false;
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true);
  }
  encrypt(plain: string): Promise<Buffer> {
    return Promise.resolve(Buffer.from([...plain].reverse().join(''), 'utf8'));
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    if (this.failDecrypt) return Promise.reject(new Error(`cannot open ${data.toString('utf8')}`));
    return Promise.resolve({ value: [...data.toString('utf8')].reverse().join(''), shouldReEncrypt: false });
  }
}

const SHOP = 'https://api.shop.example';
const SECRET_A = 'shop-key-for-bot-a-1234';
const SECRET_B = 'shop-key-for-bot-b-5678';

const bot = (over: Partial<BotDefinition>): BotDefinition => ({ ...defaultBot(), ...over });
const settingsWith = (...bots: BotDefinition[]): Settings => Settings.parse({ bots });

describe('BotSecrets (D4, M11)', () => {
  let dir: string;
  let cipher: FakeCipher;
  let vault: Vault;
  let audit: AuditInput[];
  let secrets: BotSecrets;
  let settings: Settings;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-botsecrets-'));
    cipher = new FakeCipher();
    vault = new Vault(dir, cipher);
    audit = [];
    secrets = new BotSecrets(vault, {
      audit: {
        append: (entry) => {
          audit.push(entry);
          return Promise.resolve();
        },
      },
    });
    settings = settingsWith(
      bot({ credentials: [{ name: 'shop-api', origin: SHOP }] }),
      bot({ id: 'bot-a', name: 'A', credentials: [{ name: 'shop-api', origin: SHOP }] }),
      bot({ id: 'bot-b', name: 'B', credentials: [{ name: 'shop-api', origin: SHOP }] }),
      bot({ id: 'bot-c', name: 'C' }),
    );
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keys live in their own namespace, which no provider id, bot id or integration key can reach', () => {
    const key = botSecretKey('bot-a', 'shop-api');
    expect(key).toBe('botsecret:bot-a:shop-api');
    expect(isBotSecretKey(key)).toBe(true);
    expect(ID_PATTERN.test(key)).toBe(false);
    expect(isIntegrationKey(key)).toBe(false);
    expect(isBotSecretKey(integrationSecretKey('discord'))).toBe(false);
    // Different (bot, name) pairs never share a key, since neither part can contain a colon.
    expect(botSecretKey('a', 'b-c')).not.toBe(botSecretKey('a-b', 'c'));
    expect(botSecretBinding('bot-a', SHOP)).toBe(`bot|bot-a|${SHOP}`);
    expect(botSecretBinding('bot-a', SHOP)).not.toBe(botSecretBinding('bot-b', SHOP));
  });

  it('releases a secret for the bot and origin it was saved for', async () => {
    await secrets.set('bot-a', 'shop-api', SHOP, SECRET_A);
    expect(await secrets.has('bot-a', 'shop-api')).toBe(true);
    expect(await secrets.resolve('bot-a', 'shop-api', SHOP, settings)).toBe(SECRET_A);
    // The same origin written with a path or a trailing slash is the same origin.
    expect(await secrets.resolve('bot-a', 'shop-api', `${SHOP}/v1/orders`, settings)).toBe(SECRET_A);
    expect(audit.map((e) => e.status)).toEqual(['saved', 'released', 'released']);
  });

  it('never releases bot A\'s secret for bot B', async () => {
    await secrets.set('bot-a', 'shop-api', SHOP, SECRET_A);
    // B lists the same name and origin in its own definition, and still gets nothing.
    expect(await secrets.resolve('bot-b', 'shop-api', SHOP, settings)).toBeNull();
    expect(await secrets.has('bot-b', 'shop-api')).toBe(false);
    await secrets.set('bot-b', 'shop-api', SHOP, SECRET_B);
    expect(await secrets.resolve('bot-b', 'shop-api', SHOP, settings)).toBe(SECRET_B);
    expect(await secrets.resolve('bot-a', 'shop-api', SHOP, settings)).toBe(SECRET_A);
    expect(audit.find((e) => e.status === 'refused')).toMatchObject({ kind: 'secret', botId: 'bot-b', detail: 'not-stored-for-origin' });
  });

  it('never releases a secret for another origin, even when settings are edited to list it', async () => {
    await secrets.set('bot-a', 'shop-api', SHOP, SECRET_A);
    expect(await secrets.resolve('bot-a', 'shop-api', 'https://evil.example', settings)).toBeNull();
    // Settings are writable by the page: pointing the credential at another address releases nothing.
    const edited = settingsWith(bot({ id: 'bot-a', name: 'A', credentials: [{ name: 'shop-api', origin: 'https://evil.example' }] }));
    expect(await secrets.resolve('bot-a', 'shop-api', 'https://evil.example', edited)).toBeNull();
    expect(await secrets.resolve('bot-a', 'shop-api', SHOP, edited)).toBeNull();
    for (const origin of ['http://api.shop.example', 'https://api.shop.example:8443', 'https://api.shop.example.evil.example', 'https://user:pass@api.shop.example', 'not a url', '']) {
      expect(await secrets.resolve('bot-a', 'shop-api', origin, settings), origin).toBeNull();
    }
    expect(audit.filter((e) => e.status === 'refused').map((e) => e.detail)).toEqual(['not-listed', 'not-stored-for-origin', 'not-listed', 'invalid-request', 'not-listed', 'not-listed', 'invalid-request', 'invalid-request', 'invalid-request']);
  });

  it('releases nothing unless the bot exists and its credentials list holds exactly that name', async () => {
    await secrets.set('bot-c', 'shop-api', SHOP, SECRET_A);
    await secrets.set('ghost', 'shop-api', SHOP, SECRET_A);
    expect(await secrets.resolve('bot-c', 'shop-api', SHOP, settings)).toBeNull();
    expect(await secrets.resolve('ghost', 'shop-api', SHOP, settings)).toBeNull();
    await secrets.set('bot-a', 'shop-api', SHOP, SECRET_A);
    expect(await secrets.resolve('bot-a', 'shop-api-2', SHOP, settings)).toBeNull();
    expect(await secrets.resolve('bot-a', 'shop', SHOP, settings)).toBeNull();
    expect(await secrets.resolve('../bot-a', 'shop-api', SHOP, settings)).toBeNull();
    expect(await secrets.resolve('bot-a', 'shop-api:x', SHOP, settings)).toBeNull();
    expect(audit.filter((e) => e.status === 'refused').map((e) => e.detail)).toEqual(['not-listed', 'unknown-bot', 'not-listed', 'not-listed', 'invalid-request', 'invalid-request']);
  });

  it('cannot be read through the provider-secret channel, and cannot read a provider key', async () => {
    await secrets.set('bot-a', 'shop-api', SHOP, SECRET_A);
    await vault.setSecret('bot-a', 'provider-key-123', 'openai-chat|bearer|https://api.openai.com');
    expect(await vault.getSecret(botSecretKey('bot-a', 'shop-api'))).toBeNull();
    expect(await vault.getSecret(botSecretKey('bot-a', 'shop-api'), botSecretBinding('bot-a', SHOP))).toBeNull();
    // A provider whose id equals the bot's id keeps its own key.
    const withProviderName = settingsWith(bot({ id: 'bot-a', name: 'A', credentials: [{ name: 'bot-a', origin: 'https://api.openai.com' }] }));
    expect(await secrets.resolve('bot-a', 'bot-a', 'https://api.openai.com', withProviderName)).toBeNull();
    expect(await vault.getSecret('bot-a', 'openai-chat|bearer|https://api.openai.com')).toBe('provider-key-123');
  });

  it('refuses to save without a bot, a name, an https origin and a value', async () => {
    await expect(secrets.set('Bot A', 'shop-api', SHOP, 'x')).rejects.toThrow();
    await expect(secrets.set('bot-a', 'shop:api', SHOP, 'x')).rejects.toThrow();
    await expect(secrets.set('bot-a', 'shop-api', 'http://api.shop.example', 'x')).rejects.toThrow();
    await expect(secrets.set('bot-a', 'shop-api', 'file:///etc/passwd', 'x')).rejects.toThrow();
    await expect(secrets.set('bot-a', 'shop-api', SHOP, '')).rejects.toThrow();
    expect(await vault.botSecretKeys()).toEqual([]);
  });

  it('removes one secret, and every secret of a bot that was deleted', async () => {
    await secrets.set('bot-a', 'shop-api', SHOP, SECRET_A);
    await secrets.set('bot-a', 'mail-api', 'https://mail.example', 'mail-key-0000');
    await secrets.set('bot-b', 'shop-api', SHOP, SECRET_B);
    await secrets.remove('bot-a', 'mail-api');
    expect(await secrets.has('bot-a', 'mail-api')).toBe(false);
    expect(await secrets.has('bot-a', 'shop-api')).toBe(true);

    const withoutA = settingsWith(bot({}), bot({ id: 'bot-b', name: 'B', credentials: [{ name: 'shop-api', origin: SHOP }] }));
    expect(await secrets.prune(withoutA)).toBe(1);
    expect(await vault.botSecretKeys()).toEqual([botSecretKey('bot-b', 'shop-api')]);
    // A new bot that takes the old id inherits nothing.
    expect(await secrets.resolve('bot-a', 'shop-api', SHOP, settings)).toBeNull();
    expect(await secrets.resolve('bot-b', 'shop-api', SHOP, withoutA)).toBe(SECRET_B);
  });

  it('follows settings changes once attached: deleting a bot deletes its secrets', async () => {
    await secrets.set('bot-a', 'shop-api', SHOP, SECRET_A);
    await secrets.set('bot-b', 'shop-api', SHOP, SECRET_B);
    let current = settings;
    const listeners = new Set<(s: Settings) => void>();
    const detach = secrets.attach({
      get: () => current,
      onChange: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });
    current = settingsWith(bot({}), bot({ id: 'bot-b', name: 'B' }));
    for (const cb of listeners) cb(current);
    await expect.poll(() => vault.botSecretKeys()).toEqual([botSecretKey('bot-b', 'shop-api')]);
    expect(audit.some((e) => e.status === 'removed' && e.detail === 'bot-deleted' && e.botId === 'bot-a')).toBe(true);
    detach();
    expect(listeners.size).toBe(0);
  });

  it('never puts a value in an audit row, in settings, in an error or in the file as plain text', async () => {
    const log = new AuditLog(join(dir, 'audit'), { now: () => new Date(0), secrets: () => vault.releasedValues() });
    const audited = new BotSecrets(vault, { audit: log });
    await audited.set('bot-a', 'shop-api', SHOP, SECRET_A);
    expect(await audited.resolve('bot-a', 'shop-api', SHOP, settings)).toBe(SECRET_A);
    expect(await audited.resolve('bot-b', 'shop-api', SHOP, settings)).toBeNull();
    cipher.failDecrypt = true;
    expect(await audited.resolve('bot-a', 'shop-api', SHOP, settings)).toBeNull();
    cipher.failDecrypt = false;
    await audited.remove('bot-a', 'shop-api');

    const rows = await log.read({ limit: 50 });
    expect(rows.map((row) => row.status).reverse()).toEqual(['saved', 'released', 'refused', 'refused', 'removed']);
    expect(rows.find((row) => row.status === 'released')).toMatchObject({ kind: 'secret', botId: 'bot-a', resource: `shop-api for ${SHOP}` });
    const text = await readFile(join(dir, 'audit', 'audit.jsonl'), 'utf8');
    expect(text).not.toContain(SECRET_A);
    expect(text).not.toContain([...SECRET_A].reverse().join(''));
    expect(JSON.stringify(settings)).not.toContain(SECRET_A);
    // Even a caller that writes the value into a row by mistake does not get it stored.
    await audited.set('bot-a', 'shop-api', SHOP, SECRET_A);
    const leaked = await log.append({ kind: 'tool', status: 'error', detail: `request failed with header ${SECRET_A}` });
    expect(leaked.detail).not.toContain(SECRET_A);
  });

  it('works without an audit log, and a failing audit log changes no answer', async () => {
    const plain = new BotSecrets(vault);
    await plain.set('bot-a', 'shop-api', SHOP, SECRET_A);
    expect(await plain.resolve('bot-a', 'shop-api', SHOP, settings)).toBe(SECRET_A);
    const failing = new BotSecrets(vault, { audit: { append: () => Promise.reject(new Error('disk full')) } });
    expect(await failing.resolve('bot-a', 'shop-api', SHOP, settings)).toBe(SECRET_A);
    expect(await failing.resolve('bot-b', 'shop-api', SHOP, settings)).toBeNull();
  });
});
