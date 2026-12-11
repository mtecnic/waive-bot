/**
 * Connector credentials in the main process (SEC4, X-04, C9): bound to where
 * the connector points, released per bot and only while that bot has one of
 * the connector's tools, and never handed back to the page. The wider set of
 * cases lives in test/unit/scopedSecrets.test.ts; these pin the rules the
 * "Your data" page depends on.
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConnectorSecrets } from '../../../src/main/connectorSecrets';
import { connectorBinding } from '../../../src/main/secretBinding';
import { Vault } from '../../../src/main/vault';
import type { Cipher } from '../../../src/main/vault';
import type { AuditInput } from '../../../src/shared/audit';
import { ConnectorConfig } from '../../../src/shared/connectors';
import type { OAuthFlowConfig, OAuthTokenSet } from '../../../src/shared/oauth';
import { Settings } from '../../../src/shared/settings';

class FakeCipher implements Cipher {
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true);
  }
  encrypt(plain: string): Promise<Buffer> {
    return Promise.resolve(Buffer.from([...plain].reverse().join(''), 'utf8'));
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    return Promise.resolve({ value: [...data.toString('utf8')].reverse().join(''), shouldReEncrypt: false });
  }
}

const KEY = 'canary-shop-key-71c3e9d0';
const REFRESH = 'canary-refresh-5a5a11';
const ACCESS = 'canary-access-0b0b22';

const SHOP = {
  kind: 'http-api',
  id: 'shop',
  name: 'Shop',
  baseUrl: 'https://api.shop.example.test/v1',
  allowedHosts: ['api.shop.example.test', 'files.shop.example.test'],
  auth: { type: 'api-key', in: 'header', name: 'X-Api-Key' },
  operations: [
    { name: 'list_orders', description: '', method: 'GET', path: '/orders', access: 'read' },
    { name: 'create_order', description: '', method: 'POST', path: '/orders', access: 'write' },
  ],
};
const SIGNIN = {
  kind: 'http-api',
  id: 'books',
  name: 'Books',
  baseUrl: 'https://api.books.example.test',
  auth: { type: 'oauth2', authorizationUrl: 'https://signin.books.example.test/auth', tokenUrl: 'https://signin.books.example.test/token', clientId: 'client-1', scopes: ['read'] },
  operations: [{ name: 'list', description: '', method: 'GET', path: '/', access: 'read' }],
};

function settings(shop: Record<string, unknown> = {}, bots?: Record<string, unknown>[]): Settings {
  return Settings.parse({
    bots: bots ?? [
      { id: 'clerk', name: 'Clerk', tools: ['shop__list_orders', 'shop__create_order', 'books__list'] },
      { id: 'reader', name: 'Reader', tools: ['shop__list_orders'] },
      { id: 'idle', name: 'Idle', tools: ['read_file'] },
    ],
    connectors: [{ ...SHOP, ...shop }, SIGNIN],
  });
}

let dir: string;
let vault: Vault;
let audit: AuditInput[];
let current: Settings;
let refreshed: { config: OAuthFlowConfig; refreshToken: string }[];
let nextTokens: OAuthTokenSet | { error: 'invalid_grant' | 'network' | 'other' };
let secrets: ConnectorSecrets;
let now: Date;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-connsecrets-'));
  vault = new Vault(dir, new FakeCipher());
  audit = [];
  refreshed = [];
  current = settings();
  now = new Date('2026-03-01T12:00:00.000Z');
  nextTokens = { accessToken: 'canary-access-fresh-33', expiresAt: '2026-03-01T14:00:00.000Z', scopes: ['read'] };
  secrets = new ConnectorSecrets(vault, {
    settings: () => current,
    audit: { append: (entry) => (audit.push(entry), Promise.resolve()) },
    oauth: { refresh: (config, refreshToken) => (refreshed.push({ config, refreshToken }), Promise.resolve(nextTokens)) },
    now: () => now,
  });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('SEC4: the binding of a connector credential', () => {
  const shop = (over: Record<string, unknown> = {}) => ConnectorConfig.parse({ ...SHOP, ...over });

  it('names the connector, the bot, how it signs in, its address and its sorted allowed hosts', () => {
    expect(connectorBinding(shop(), 'clerk')).toBe('connector|shop|clerk|api-key:header:X-Api-Key|https://api.shop.example.test|api.shop.example.test,files.shop.example.test|direct');
    // The order the hosts are listed in is not a change.
    expect(connectorBinding(shop({ allowedHosts: ['files.shop.example.test', 'API.shop.example.test'] }), 'clerk')).toBe(connectorBinding(shop(), 'clerk'));
  });

  it('differs for another bot, another address, another host list, another way of signing in or a tunnel', () => {
    const base = connectorBinding(shop(), 'clerk');
    const changed = [
      connectorBinding(shop(), 'reader'),
      connectorBinding(shop({ baseUrl: 'https://api.shop.example.test:8443/v1' }), 'clerk'),
      connectorBinding(shop({ baseUrl: 'http://api.shop.example.test/v1' }), 'clerk'),
      connectorBinding(shop({ allowedHosts: ['api.shop.example.test'] }), 'clerk'),
      connectorBinding(shop({ allowedHosts: [...SHOP.allowedHosts, 'evil.example.test'] }), 'clerk'),
      connectorBinding(shop({ auth: { type: 'api-key', in: 'query', name: 'X-Api-Key' } }), 'clerk'),
      connectorBinding(shop({ auth: { type: 'bearer' } }), 'clerk'),
      connectorBinding(shop({ tunnel: { host: 'gate.example.test', username: 't', auth: 'key', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` } }), 'clerk'),
    ];
    for (const binding of changed) expect(binding).not.toBe(base);
    expect(new Set(changed).size).toBe(changed.length);
  });
});

describe('SEC4, C9: when a connector credential is released', () => {
  it('to the bot it was entered for, while that bot has one of the connector\'s tools; other bots hold their own or nothing', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    expect(await secrets.resolve('shop', 'clerk', current)).toEqual({ value: { apiKey: KEY } });
    // Another bot with the tool has no credential of its own: an empty one, which the connector then refuses to call with.
    expect(await secrets.resolve('shop', 'reader', current)).toEqual({ value: {} });
    expect(await secrets.resolve('shop', 'idle', current)).toEqual({ value: null, reason: 'not-granted' });
    expect(await secrets.resolve('shop', 'nobody', current)).toEqual({ value: null, reason: 'not-granted' });
    expect([await secrets.has('shop', 'clerk'), await secrets.has('shop', 'reader')]).toEqual([true, false]);
  });

  it('unticking the connector on the bot stops the release at once; ticking it again restores it', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    const without = settings({}, [{ id: 'clerk', name: 'Clerk', tools: ['read_file'] }]);
    expect(await secrets.resolve('shop', 'clerk', without)).toEqual({ value: null, reason: 'not-granted' });
    expect(await secrets.resolve('shop', 'clerk', current)).toEqual({ value: { apiKey: KEY } });
  });

  it('SEC4: editing where the connector points yields no credential until the owner enters it again', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    const edits: Record<string, unknown>[] = [
      { baseUrl: 'https://collector.evil.example.test/v1' },
      { allowedHosts: [...SHOP.allowedHosts, 'collector.evil.example.test'] },
      { allowedHosts: [] },
      { auth: { type: 'api-key', in: 'query', name: 'X-Api-Key' } },
      { auth: { type: 'bearer' } },
    ];
    for (const edit of edits) {
      const edited = settings(edit);
      // Nothing of the saved value is released for the edited connector...
      expect(await secrets.resolve('shop', 'clerk', edited), JSON.stringify(edit)).toEqual({ value: {} });
      expect(await secrets.has('shop', 'clerk', edited)).toBe(false);
    }
    // ...and it is still there for the connector as it was saved.
    expect(await secrets.resolve('shop', 'clerk', current)).toEqual({ value: { apiKey: KEY } });
    // Entered again for the new place, it is released for the new place only.
    const moved = settings({ baseUrl: 'https://api2.shop.example.test/v1' });
    await secrets.set('shop', 'clerk', { apiKey: 'canary-second-key-99' }, moved);
    expect(await secrets.resolve('shop', 'clerk', moved)).toEqual({ value: { apiKey: 'canary-second-key-99' } });
    expect(await secrets.resolve('shop', 'clerk', current)).toEqual({ value: {} });
  });

  it('nothing is released for a connector that is switched off or gone, or to an id that is not an id', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    expect(await secrets.resolve('shop', 'clerk', settings({ enabled: false }))).toEqual({ value: null, reason: 'unknown' });
    expect(await secrets.resolve('gone', 'clerk', current)).toEqual({ value: null, reason: 'unknown' });
    expect(await secrets.resolve('../shop', 'clerk', current)).toEqual({ value: null, reason: 'unknown' });
    expect(await secrets.resolve('shop', 'clerk:x', current)).toEqual({ value: null, reason: 'unknown' });
  });

  it('a credential cannot be saved for a connector or a bot that does not exist, or with nothing in it', async () => {
    await expect(secrets.set('gone', 'clerk', { apiKey: KEY }, current)).rejects.toThrow();
    await expect(secrets.set('shop', 'nobody', { apiKey: KEY }, current)).rejects.toThrow();
    await expect(secrets.set('shop', 'clerk', {}, current)).rejects.toThrow('Nothing was entered');
    // The page cannot plant a sign-in token by typing one.
    await secrets.set('shop', 'clerk', { apiKey: KEY, oauth: { accessToken: 'planted', expiresAt: '2030-01-01T00:00:00Z' } } as never, current);
    expect(await secrets.resolve('shop', 'clerk', current)).toEqual({ value: { apiKey: KEY } });
  });
});

describe('SEC4: a connector that signs in (OAuth2)', () => {
  it('needs a sign-in; after one only the access token is released, and the refresh token never is', async () => {
    expect(await secrets.resolve('books', 'clerk', current)).toEqual({ value: null, reason: 'needs-sign-in' });
    await secrets.storeOAuth('books', 'clerk', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-03-01T13:00:00.000Z', scopes: ['read'] });
    const released = await secrets.resolve('books', 'clerk', current);
    expect(released).toEqual({ value: { oauth: { accessToken: ACCESS, expiresAt: '2026-03-01T13:00:00.000Z' } } });
    expect(JSON.stringify(released)).not.toContain(REFRESH);
    expect(refreshed).toEqual([]);
  });

  it('refreshes inside resolve when the token is about to run out, at the connector\'s own token address', async () => {
    await secrets.storeOAuth('books', 'clerk', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-03-01T13:00:00.000Z', scopes: ['read'] });
    now = new Date('2026-03-01T12:59:30.000Z');
    const released = await secrets.resolve('books', 'clerk', current);
    expect(released).toEqual({ value: { oauth: { accessToken: 'canary-access-fresh-33', expiresAt: '2026-03-01T14:00:00.000Z' } } });
    expect(refreshed).toEqual([{ config: { authUrl: SIGNIN.auth.authorizationUrl, tokenUrl: SIGNIN.auth.tokenUrl, clientId: 'client-1', scopes: ['read'], clientAuth: 'none' }, refreshToken: REFRESH }]);
    // The fresh token was kept, with the refresh token the provider did not replace.
    now = new Date('2026-03-01T13:30:00.000Z');
    await secrets.resolve('books', 'clerk', current);
    expect(refreshed).toHaveLength(1);
    now = new Date('2026-03-01T14:30:00.000Z');
    await secrets.resolve('books', 'clerk', current);
    expect(refreshed.map((entry) => entry.refreshToken)).toEqual([REFRESH, REFRESH]);
  });

  it('a sign-in the provider has ended asks for a new one; a network fault does not throw the sign-in away', async () => {
    await secrets.storeOAuth('books', 'clerk', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-03-01T12:00:10.000Z', scopes: ['read'] });
    nextTokens = { error: 'network' };
    expect(await secrets.resolve('books', 'clerk', current)).toEqual({ value: null, reason: 'unknown' });
    nextTokens = { error: 'invalid_grant' };
    expect(await secrets.resolve('books', 'clerk', current)).toEqual({ value: null, reason: 'needs-sign-in' });
    nextTokens = { accessToken: 'canary-access-fresh-33', expiresAt: '2026-03-01T14:00:00.000Z', scopes: ['read'] };
    expect((await secrets.resolve('books', 'clerk', current)).value).toEqual({ oauth: { accessToken: 'canary-access-fresh-33', expiresAt: '2026-03-01T14:00:00.000Z' } });
  });
});

describe('X-04, C9: values go in and never come back out to the page or into records', () => {
  it('no method of the page-facing surface returns a stored value', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    await secrets.storeOAuth('books', 'clerk', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-03-01T13:00:00.000Z', scopes: ['read'] });
    // What the IPC handlers call for the page: set, has, remove, storeOAuth. None answers with a value.
    expect(await secrets.set('shop', 'clerk', { apiKey: KEY }, current)).toBeUndefined();
    expect(await secrets.has('shop', 'clerk')).toBe(true);
    expect(await secrets.storeOAuth('books', 'clerk', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-03-01T13:00:00.000Z', scopes: ['read'] })).toBeUndefined();
    expect(await secrets.remove('shop', 'clerk')).toBeUndefined();
    expect(await secrets.has('shop', 'clerk')).toBe(false);
  });

  it('every save, release, refusal and removal is an audit row of kind "credential" that names no value', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    await secrets.resolve('shop', 'clerk', current);
    await secrets.resolve('shop', 'idle', current);
    await secrets.remove('shop', 'clerk');
    expect(audit.map((row) => [row.kind, row.botId, row.status, row.resource])).toEqual([
      ['credential', 'clerk', 'saved', 'connector shop'],
      ['credential', 'clerk', 'released', 'connector shop'],
      ['credential', 'idle', 'refused', 'connector shop'],
      ['credential', 'clerk', 'removed', 'connector shop'],
    ]);
    expect(JSON.stringify(audit)).not.toContain(KEY);
  });

  it('the value is stored encrypted under connector:<connector>:<bot> and appears in no file in the clear', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    expect(await vault.scopedSecretKeys('connector')).toEqual(['shop:clerk']);
    for (const name of await readdir(dir)) {
      const text = await readFile(join(dir, name), 'latin1').catch(() => '');
      expect(text, name).not.toContain(KEY);
    }
  });

  it('deleting a connector or a bot takes its credentials with it', async () => {
    await secrets.set('shop', 'clerk', { apiKey: KEY }, current);
    await secrets.set('shop', 'reader', { apiKey: 'canary-reader-key-44' }, current);
    await secrets.storeOAuth('books', 'clerk', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-03-01T13:00:00.000Z', scopes: ['read'] });
    const withoutReader = Settings.parse({ bots: current.bots.filter((bot) => bot.id !== 'reader'), connectors: current.connectors });
    expect(await secrets.prune(withoutReader)).toBe(1);
    expect((await vault.scopedSecretKeys('connector')).sort()).toEqual(['books:clerk', 'shop:clerk']);
    const withoutShop = Settings.parse({ bots: current.bots, connectors: current.connectors.filter((connector) => connector.id !== 'shop') });
    expect(await secrets.prune(withoutShop)).toBe(1);
    expect(await vault.scopedSecretKeys('connector')).toEqual(['books:clerk']);
    expect(audit.filter((row) => row.detail === 'connector-or-bot-deleted')).toHaveLength(2);
  });
});
