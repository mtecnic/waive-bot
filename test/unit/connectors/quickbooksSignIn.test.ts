/**
 * Signing in to QuickBooks with a pasted address, and keeping and renewing
 * that sign-in: the main process's part, with the real sign-in service, the
 * real vault store and a stand-in for Intuit. The one thing that is
 * different from every other sign-in of the app is that Intuit ends the old
 * refresh token when it gives a new one, so most of what is here is about
 * never losing the new one and never using the old one twice.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConnectorSecrets } from '../../../src/main/connectorSecrets';
import { pastedAnswer } from '../../../src/main/oauth/pasteReceiver';
import { createQuickbooksService, QUICKBOOKS_COPY, quickbooksSignInConfig } from '../../../src/main/quickbooksService';
import type { QuickbooksService, QuickbooksServiceDeps } from '../../../src/main/quickbooksService';
import { connectorOAuthClientBinding } from '../../../src/main/secretBinding';
import type { TestOAuthOverrides } from '../../../src/main/testOverrides';
import type { ConnectorCredential, QuickBooksConnector } from '../../../src/shared/connectors';
import type { OkMessage, SecretResolveRequest } from '../../../src/shared/ipc';
import { entryUrl, QUICKBOOKS_RETURN_TO } from '../../../src/shared/quickbooks';
import type { Settings } from '../../../src/shared/settings';
import type { MockQuickbooks } from '../../fixtures/mockQuickbooks';
import { madeUpCompany, MOCK_QB_CLIENT_ID, MOCK_QB_CLIENT_SECRET, startMockQuickbooks } from '../../fixtures/mockQuickbooks';
import { ask, makeBroker } from '../broker/helpers';
import { rig, settingsWith } from '../oauth/helpers';
import type { Rig } from '../oauth/helpers';

const COMPANY = '9130350000000001';
const HOUR = 3_600_000;

let intuit: MockQuickbooks;
let r: Rig;
let secrets: ConnectorSecrets;
let service: QuickbooksService;
let clock: number;

const withBooks = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): Settings =>
  settingsWith({
    connectors: [{ kind: 'quickbooks', id: 'quickbooks', name: 'QuickBooks', clientId: MOCK_QB_CLIENT_ID, ...over }],
    bots: [{ id: 'reader', name: 'Reader', tools: ['quickbooks__find_customers', 'quickbooks__open'] }, { id: 'other', name: 'Other', tools: [] }],
    ...rest,
  });
const connector = (): QuickBooksConnector => r.settings.connectors[0] as QuickBooksConnector;
const overrides = (): TestOAuthOverrides => ({ endpoints: { quickbooks: intuit.endpoints }, browser: 'fetch' });
const makeSecrets = (): ConnectorSecrets =>
  new ConnectorSecrets(r.vault, { settings: () => r.settings, audit: r.deps.audit, oauth: r.service, quickbooksConfig: (entry, secret) => quickbooksSignInConfig(entry, secret, overrides()), now: () => new Date(clock) });
const make = (over: Partial<QuickbooksServiceDeps> = {}): QuickbooksService =>
  createQuickbooksService({ store: { get: () => r.settings }, secrets, oauth: r.service, vault: r.vault, fetch: (input, init) => fetch(input, init), overrides: overrides(), apiBase: intuit.origin, audit: r.deps.audit, requestMs: 2000, ...over });
const saveSecret = async (value = MOCK_QB_CLIENT_SECRET): Promise<void> => r.vault.setScopedSecret('connectoroauth', 'quickbooks', value, connectorOAuthClientBinding(r.settings, 'quickbooks') ?? '');

beforeEach(async () => {
  intuit = await startMockQuickbooks({ [COMPANY]: madeUpCompany(), '9130350000000002': madeUpCompany('Somebody Else') });
  clock = Date.now();
  r = await rig(null, { settings: withBooks(), overrides: overrides(), timeouts: { callbackMs: 5000 }, now: () => new Date(clock) });
  secrets = makeSecrets();
  service = make();
  await saveSecret();
});
afterEach(async () => {
  await r.cleanup();
  await intuit.close();
});

/** Signs in the way the owner does: presses the button, waits for the browser to end somewhere, pastes that address. */
async function signIn(of = service, address = (landed: string): string => landed): Promise<OkMessage> {
  const before = intuit.landed.length;
  const done = of.signIn('quickbooks');
  await expect.poll(() => intuit.landed.length, { interval: 5 }).toBe(before + 1);
  expect(of.paste('quickbooks', address(intuit.landed.at(-1) ?? ''))).toEqual({ ok: true });
  return done;
}
const resolve = () => secrets.resolve('quickbooks', 'reader', r.settings);
const kept = async (): Promise<string> => (await Promise.all((await readdir(r.dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')))).join('\n');
/** What stands in the vault for the connection, read the way the app reads it. */
const inVault = async (): Promise<string> => JSON.stringify(await r.vault.scopedSecretKeys('connector'));
const renewals = (): string[] => intuit.requestsTo('/oauth2/v1/tokens/bearer').filter((request) => request.body.includes('grant_type=refresh_token')).map((request) => new URLSearchParams(request.body).get('refresh_token') ?? '');

describe('QuickBooks: signing in with a pasted address', () => {
  it('asks as Intuit documents it, exchanges the code once and knows the company', async () => {
    expect(await signIn()).toEqual({ ok: true });
    const asked = intuit.requestsTo('/connect/oauth2')[0]?.query ?? {};
    expect(asked).toEqual({ client_id: MOCK_QB_CLIENT_ID, response_type: 'code', scope: 'com.intuit.quickbooks.accounting', redirect_uri: QUICKBOOKS_RETURN_TO, state: expect.stringMatching(/^.{20,}$/) as string });
    const exchanges = intuit.requestsTo('/oauth2/v1/tokens/bearer');
    expect(exchanges).toHaveLength(1);
    expect([...new URLSearchParams(exchanges[0]?.body).keys()].sort()).toEqual(['code', 'grant_type', 'redirect_uri']);
    expect(exchanges[0]?.headers['authorization']).toMatch(/^Basic /);
    expect(await service.status('quickbooks')).toEqual({ signedIn: true, company: { id: COMPANY, name: 'Made-up Garden Shop' } });
    expect((await resolve()).value).toMatchObject({ oauth: { company: COMPANY } });
    expect(await inVault()).toBe('["quickbooks:quickbooks"]');
    expect(r.audit.filter((row) => row.action === 'quickbooks-sign-in')).toMatchObject([{ status: 'ok', detail: 'test company' }]);
  });

  it('neither a token nor the code nor the secret is written anywhere in the open', async () => {
    await signIn();
    const code = new URL(intuit.landed[0] ?? '').searchParams.get('code') ?? '';
    const token = (await resolve()).value?.oauth?.accessToken ?? '';
    const written = `${await kept()}${JSON.stringify(r.audit)}`;
    for (const secret of [code, token, MOCK_QB_CLIENT_SECRET, ...intuit.liveRefreshTokens()]) {
      expect(secret.length).toBeGreaterThan(10);
      expect(written).not.toContain(secret);
    }
    // Should the code ever turn up in something that is written down, it is masked.
    expect(r.vault.releasedValues()).toEqual(expect.arrayContaining([code, token]));
  });

  it('takes the address from any page of that site, with blanks around it, and says so when a text is something else', async () => {
    intuit.endsOn = (address) => address.replace('/v2/OAuth2Playground/RedirectUrl', '/app/developer/playground');
    const before = service.signIn('quickbooks');
    await expect.poll(() => intuit.landed.length).toBe(1);
    const landed = intuit.landed[0] ?? '';
    const notIt = ['', 'hello', 'https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl', landed.replace('https:', 'http:'), landed.replace('developer.intuit.com', 'developer.intuit.com.example.test'), landed.replace('https://', 'https://x@'), landed.replace(/code=[^&]*&/, ''), landed.replace(/&?state=[^&]*/, ''), `${landed}&state=other`, `${landed}&code=other`, `${landed}&realmId=1`, `${landed}${'x'.repeat(9000)}`];
    for (const text of notIt) expect(service.paste('quickbooks', text), text.slice(0, 200)).toEqual({ ok: false, message: QUICKBOOKS_COPY.notTheAddress });
    // None of them used up the one answer.
    expect(service.paste('another', landed)).toEqual({ ok: false, message: QUICKBOOKS_COPY.notWaiting });
    expect(service.paste('quickbooks', `  ${landed}\n`)).toEqual({ ok: true });
    expect(await before).toEqual({ ok: true });
    expect(service.paste('quickbooks', landed)).toEqual({ ok: false, message: QUICKBOOKS_COPY.notWaiting });
  });

  it('an address of another sign-in ends this one, and its code is never sent anywhere', async () => {
    await signIn();
    const old = intuit.landed[0] ?? '';
    const sent = intuit.requestsTo('/oauth2/v1/tokens/bearer').length;
    const again = await signIn(service, () => old);
    expect(again).toMatchObject({ ok: false, message: expect.stringContaining('another sign-in') as string });
    const forged = await signIn(service, (landed) => landed.replace(/state=[^&]*/, 'state=made-up'));
    expect(forged.ok).toBe(false);
    expect(intuit.requestsTo('/oauth2/v1/tokens/bearer')).toHaveLength(sent);
    // The sign-in there was is not touched by either.
    expect((await service.status('quickbooks')).signedIn).toBe(true);
  });

  it('a no on the page, a Cancel, and nothing pasted in time: nothing is kept, and each is said in its own words', async () => {
    intuit.mode = 'deny';
    expect(await signIn()).toMatchObject({ ok: false, message: expect.stringContaining('not allowed') as string });
    intuit.mode = 'approve';
    const waiting = service.signIn('quickbooks');
    await expect.poll(() => intuit.landed.length).toBe(2);
    expect(await service.signIn('quickbooks')).toMatchObject({ ok: false, message: expect.stringContaining('still waiting') as string });
    r.service.cancel();
    expect(await waiting).toMatchObject({ ok: false, message: expect.stringContaining('cancelled') as string });
    const quick = await rig(null, { settings: withBooks(), overrides: overrides(), timeouts: { callbackMs: 30 } });
    expect(await make({ oauth: quick.service }).signIn('quickbooks')).toMatchObject({ ok: false, message: expect.stringContaining('ten minutes') as string });
    await quick.cleanup();
    expect(await service.status('quickbooks')).toEqual({ signedIn: false });
    expect(await inVault()).toBe('[]');
  });

  it('without a client id or secret, or without a safe place for them, no browser opens', async () => {
    r.settings = withBooks({ clientId: undefined });
    expect(await service.signIn('quickbooks')).toEqual({ ok: false, message: QUICKBOOKS_COPY.noKeys });
    // A secret that was entered for another client id is not used for this one.
    r.settings = withBooks({ clientId: 'another-client-id' });
    expect(await service.signIn('quickbooks')).toEqual({ ok: false, message: QUICKBOOKS_COPY.noKeys });
    r.settings = withBooks();
    r.cipher.up = false;
    expect(await service.signIn('quickbooks')).toEqual({ ok: false, message: QUICKBOOKS_COPY.noVault });
    r.cipher.up = true;
    expect(await service.signIn('nothing')).toEqual({ ok: false, message: QUICKBOOKS_COPY.notSaved });
    expect(intuit.requests).toEqual([]);
  });

  it('a sign-in that is not kept is ended at Intuit: no lasting one, no company, the wrong company, the wrong keys, a changed connection', async () => {
    const revoked = (): number => intuit.requestsTo('/v2/oauth2/tokens/revoke').length;
    intuit.omitRefreshToken = true;
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notKept });
    intuit.omitRefreshToken = false;
    intuit.allowed = 'openid';
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notAllowed });
    delete intuit.allowed;
    expect(await signIn(service, (landed) => landed.replace(/&realmId=[^&]*/, ''))).toEqual({ ok: false, message: QUICKBOOKS_COPY.noCompany });
    expect(await signIn(service, (landed) => landed.replace(/realmId=[^&]*/, 'realmId=1/../2'))).toEqual({ ok: false, message: QUICKBOOKS_COPY.noCompany });
    // Whatever the address says, Intuit decides which company the sign-in may open.
    expect(await signIn(service, (landed) => landed.replace(/realmId=[^&]*/, 'realmId=9130350000000002'))).toEqual({ ok: false, message: QUICKBOOKS_COPY.wrongBooks.test });
    r.settings = withBooks({ books: 'real' });
    intuit.nextAnswer = { status: 403 };
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.wrongBooks.real });
    // Changed to other books while the browser was open.
    r.settings = withBooks();
    intuit.before = () => void (r.settings = withBooks({ books: 'real' }));
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.changedMeanwhile });
    expect(revoked()).toBe(7);
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')[1]).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' }, body: expect.stringMatching(/^\{"token":"refresh-[0-9a-f]+"\}$/) as string });
    expect(intuit.liveRefreshTokens()).toEqual([]);
    expect(await inVault()).toBe('[]');
  });

  it('when Intuit does not say what the company is called, the sign-in is kept without a name', async () => {
    intuit.nextAnswer = { status: 503 };
    expect(await signIn()).toEqual({ ok: true });
    expect(await service.status('quickbooks')).toEqual({ signedIn: true, company: { id: COMPANY } });
  });

  it('asking for the name follows no address the answer points to', async () => {
    const elsewhere = await startMockQuickbooks({ [COMPANY]: madeUpCompany('Not Intuit') });
    intuit.nextAnswer = { status: 302, headers: { location: `${elsewhere.origin}/v3/company/${COMPANY}/companyinfo/${COMPANY}?minorversion=75` } };
    expect(await signIn()).toEqual({ ok: true });
    expect(elsewhere.requests).toEqual([]);
    expect(await service.status('quickbooks')).toEqual({ signedIn: true, company: { id: COMPANY } });
    await elsewhere.close();
  });

  it('a second sign-in while one is waiting does not take its place: the first one can still be finished', async () => {
    r.settings = withBooks();
    r.settings = { ...r.settings, connectors: [...r.settings.connectors, { ...connector(), id: 'second', name: 'Second' }] };
    const first = service.signIn('quickbooks');
    await expect.poll(() => intuit.landed.length).toBe(1);
    for (const id of ['second', 'quickbooks']) expect(await service.signIn(id)).toMatchObject({ ok: false, message: expect.stringContaining('still waiting') as string });
    expect(service.paste('second', intuit.landed[0] ?? '')).toEqual({ ok: false, message: QUICKBOOKS_COPY.notWaiting });
    expect(service.paste('quickbooks', intuit.landed[0] ?? '')).toEqual({ ok: true });
    expect(await first).toEqual({ ok: true });
  });

  it('signing out forgets it here first and then ends it at Intuit, and says when that second part did not work', async () => {
    await signIn();
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, message: QUICKBOOKS_COPY.signedOut });
    expect(intuit.liveRefreshTokens()).toEqual([]);
    expect(await service.status('quickbooks')).toEqual({ signedIn: false });
    await signIn();
    intuit.clientSecret = 'changed at Intuit meanwhile';
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, message: QUICKBOOKS_COPY.signedOutHereOnly });
    expect(await inVault()).toBe('[]');
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
  });

  it('the answer in a pasted text is only ever an address of the site the browser was sent to', () => {
    const good = `${QUICKBOOKS_RETURN_TO}?code=a&state=b&realmId=1`;
    expect(pastedAnswer(good, QUICKBOOKS_RETURN_TO)?.get('code')).toBe('a');
    expect(pastedAnswer(`${QUICKBOOKS_RETURN_TO}?error=access_denied&state=b`, QUICKBOOKS_RETURN_TO)?.get('error')).toBe('access_denied');
    for (const text of ['javascript:alert(1)?code=a&state=b', 'file:///x?code=a&state=b', '//developer.intuit.com/?code=a&state=b', 'https://developer.intuit.com:444/?code=a&state=b', good.replace('?', '#')]) expect(pastedAnswer(text, QUICKBOOKS_RETURN_TO), text).toBeNull();
  });
});

describe('QuickBooks: other books or other keys are another connection', () => {
  it('neither the sign-in nor the secret counts for them, and the sign-in is out of the vault', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    const changed = (next: Settings): void => listeners.forEach((listener) => listener(next));
    for (const other of [{ books: 'real' }, { clientId: 'another-client-id' }, { clientId: undefined }]) {
      r.settings = withBooks();
      await signIn();
      expect((await resolve()).value).not.toBeNull();
      // Something else about the connection changes nothing.
      r.settings = withBooks({ name: 'Books' });
      changed(r.settings);
      expect((await resolve()).value, 'renamed').not.toBeNull();
      r.settings = withBooks(other);
      expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
      changed(r.settings);
      await expect.poll(inVault).toBe('[]');
      r.settings = withBooks();
      expect(await service.status('quickbooks')).toEqual({ signedIn: false });
    }
  });

  it('a bot that happens to be called like the place of the sign-in loses nothing and gets nothing', async () => {
    const api = { kind: 'http-api', id: 'shop', name: 'Shop', baseUrl: 'https://shop.example.test', auth: { type: 'bearer' }, operations: [{ name: 'list', description: 'Lists things.', access: 'read', method: 'GET', path: '/x' }] };
    const bots = [{ id: 'quickbooks', name: 'Bookkeeper', tools: ['shop__list'] }, { id: 'reader', name: 'Reader', tools: ['quickbooks__open'] }];
    r.settings = withBooks({}, { connectors: [connector(), api], bots });
    await secrets.set('shop', 'quickbooks', { bearer: 'made-up-shop-key-1' }, r.settings);
    await signIn();
    await secrets.prune(r.settings);
    expect(JSON.parse(await inVault())).toEqual(expect.arrayContaining(['shop:quickbooks', 'quickbooks:quickbooks']));
    expect((await secrets.resolve('shop', 'quickbooks', r.settings)).value).toMatchObject({ bearer: 'made-up-shop-key-1' });
    // It has no tool of the QuickBooks connection, so there is nothing for it there.
    expect((await secrets.resolve('quickbooks', 'quickbooks', r.settings)).value).toBeNull();
    // Bots neither bring nor take a sign-in for this kind.
    await expect(secrets.set('quickbooks', 'reader', { bearer: 'made-up-key' }, r.settings)).rejects.toThrow();
    await secrets.remove('quickbooks', 'reader');
    expect((await service.status('quickbooks')).signedIn).toBe(true);
  });
});

describe('QuickBooks: renewing', () => {
  it('the new sign-in is in the vault before the new token is handed out, and the next run of the app goes on with it', async () => {
    await signIn();
    const [first] = intuit.liveRefreshTokens();
    const before = (await resolve()).value?.oauth?.accessToken;
    clock += HOUR;
    const order: string[] = [];
    const set = r.vault.setScopedSecret.bind(r.vault);
    r.vault.setScopedSecret = async (...args) => {
      await set(...args);
      order.push(args[2].includes(intuit.liveRefreshTokens()[0] ?? '-') ? 'the new one is saved' : 'something else is saved');
    };
    const { value } = await resolve();
    order.push('handed out');
    expect(value?.oauth?.accessToken).not.toBe(before);
    expect(order).toEqual(['the new one is saved', 'handed out']);
    expect(renewals()).toEqual([first]);
    // A new start of the app: only what is in the vault is left.
    secrets = makeSecrets();
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
    expect(renewals()).toHaveLength(2);
    expect(new Set(renewals()).size).toBe(2);
  });

  it('everybody who asks at the same time waits for one renewal: a refresh token is never sent twice', async () => {
    await signIn();
    for (let day = 0; day < 3; day += 1) {
      clock += HOUR;
      const all = await Promise.all(Array.from({ length: 8 }, () => resolve()));
      expect(new Set(all.map((one) => one.value?.oauth?.accessToken)).size).toBe(1);
      expect(all[0]?.value).not.toBeNull();
      expect(renewals()).toHaveLength(day + 1);
    }
    expect(new Set(renewals()).size).toBe(3);
  });

  it('nor by one who read the old sign-in just before the new one was saved', async () => {
    await signIn();
    clock += HOUR;
    // The second to ask gets the old sign-in out of the vault only when the first is all done.
    let first: Promise<unknown> = Promise.resolve();
    let reads = 0;
    const read = r.vault.getScopedSecret.bind(r.vault);
    r.vault.getScopedSecret = async (...args) => {
      const value = await read(...args);
      if (args[0] === 'connector' && (reads += 1) === 2) await first;
      return value;
    };
    first = resolve();
    const second = resolve();
    expect([await first, await second]).toMatchObject([{ value: { oauth: { company: COMPANY } } }, { value: { oauth: { company: COMPANY } } }]);
    expect(renewals()).toHaveLength(1);
    expect((await service.status('quickbooks')).signedIn).toBe(true);
  });

  it('when the new one cannot be saved, nothing is handed out, the owner can see it, and the next try saves it first', async () => {
    await signIn();
    clock += HOUR;
    const set = r.vault.setScopedSecret.bind(r.vault);
    r.vault.setScopedSecret = () => Promise.reject(new Error('disk full'));
    expect(await resolve()).toMatchObject({ value: null, reason: 'vault' });
    expect(await resolve()).toMatchObject({ value: null, reason: 'vault' });
    // One renewal, not one for each try: the old refresh token is dead by now.
    expect(renewals()).toHaveLength(1);
    expect(r.audit.filter((row) => row.status === 'not-saved')).toMatchObject([{ detail: 'renewed-sign-in' }, { detail: 'renewed-sign-in' }]);
    expect(await service.status('quickbooks')).toMatchObject({ signedIn: true, unsaved: true });
    r.vault.setScopedSecret = set;
    expect((await resolve()).value).not.toBeNull();
    expect(renewals()).toHaveLength(1);
    expect(await service.status('quickbooks')).toEqual({ signedIn: true, company: { id: COMPANY, name: 'Made-up Garden Shop' } });
    secrets = makeSecrets();
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
  });

  it('signing out while a renewal is under way is not undone by it, also when the new one was not saved', async () => {
    await signIn();
    clock += HOUR;
    let ended: Promise<OkMessage> | undefined;
    intuit.duringRefresh = () => void (ended = service.signOut('quickbooks'));
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(await ended).toMatchObject({ ok: true });
    delete intuit.duringRefresh;
    expect(await inVault()).toBe('[]');
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
    // And with a renewed one that is held in memory only: that is the one Intuit is asked to end.
    await signIn();
    clock += HOUR;
    const set = r.vault.setScopedSecret.bind(r.vault);
    r.vault.setScopedSecret = () => Promise.reject(new Error('disk full'));
    await resolve();
    r.vault.setScopedSecret = set;
    const [newest] = intuit.liveRefreshTokens().slice(-1);
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, message: QUICKBOOKS_COPY.signedOut });
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke').at(-1)?.body).toContain(newest);
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(await inVault()).toBe('[]');
  });

  it('a new sign-in while an old one is being renewed is not overwritten by it', async () => {
    await signIn();
    clock += HOUR;
    let done: Promise<OkMessage> | undefined;
    intuit.duringRefresh = async () => {
      delete intuit.duringRefresh;
      done = signIn();
      await done;
    };
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(await done).toEqual({ ok: true });
    // The token of the new sign-in lasts from its own beginning: no renewal is needed, and none of the old one was kept.
    expect((await resolve()).value).not.toBeNull();
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
  });

  it('when Intuit gives no usable answer it is said to be out of reach; when it says the sign-in is over, a new one is asked for and the old one is not thrown away', async () => {
    await signIn();
    clock += HOUR;
    const { tokenUrl } = intuit.endpoints;
    intuit.endpoints.tokenUrl = 'http://127.0.0.1:9/nothing';
    expect(await resolve()).toMatchObject({ value: null, reason: 'not-answering' });
    intuit.endpoints.tokenUrl = tokenUrl;
    expect((await resolve()).value).not.toBeNull();
    // "invalid_grant" also comes when the service has a fault of its own, so it does not empty the vault.
    clock += HOUR;
    intuit.refusesRenewal = true;
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(await inVault()).toBe('["quickbooks:quickbooks"]');
    intuit.refusesRenewal = false;
    expect((await resolve()).value).not.toBeNull();
  });
});

describe('QuickBooks: a handle ends with the sign-in it was given out under', () => {
  const world = () => makeBroker({ settings: () => r.settings, hostOverrides: { quickbooksApiBase: intuit.origin }, quickbooksCompany: (id, token) => secrets.quickbooksCompany(id, token) });
  type World = ReturnType<typeof world>;
  const handleFrom = async (broker: World['broker']): Promise<string> => {
    const { value } = await resolve();
    if (value === null) return '';
    const asking: SecretResolveRequest = { type: 'secret.resolve', requestId: 's', scope: 'connector', connectorId: 'quickbooks', botId: 'reader', via: 'broker' };
    return (JSON.parse(broker.wrap(asking, JSON.stringify(value), r.settings) ?? '{}') as ConnectorCredential).oauth?.accessToken ?? '';
  };
  const works = async ({ broker, audit }: World, handle: string, company = COMPANY): Promise<true | string> => {
    const answer = await ask(broker, { url: entryUrl(intuit.origin, company, 'Customer', '1'), headers: { authorization: `Bearer ${handle}`, accept: 'application/json' } });
    return answer.head?.ok === true ? true : (audit.at(-1)?.detail ?? '').replace(/^.*: /, '');
  };

  it('signing out, signing in again and switching the books end it at once; a renewal does not', async () => {
    await signIn();
    const w = world();
    const first = await handleFrom(w.broker);
    expect(await works(w, first)).toBe(true);
    clock += HOUR - 60_000;
    const second = await handleFrom(w.broker);
    expect([await works(w, first), await works(w, second)]).toEqual([true, true]);
    await service.signOut('quickbooks');
    const sent = intuit.requests.length;
    expect([await works(w, first), await works(w, second)]).toEqual(['the sign-in has ended', 'the sign-in has ended']);
    expect(intuit.requests).toHaveLength(sent);
    await signIn();
    expect(await works(w, first)).toBe('the sign-in has ended');
    const third = await handleFrom(w.broker);
    // Also now that there is a sign-in with tokens of its own: the old ones are not among them.
    expect([await works(w, first), await works(w, second), await works(w, third)]).toEqual(['the sign-in has ended', 'the sign-in has ended', true]);
    r.settings = withBooks({ books: 'real' });
    expect(await works(w, third)).toBe('the sign-in has ended');
  });

  it('it opens the company of its own sign-in, also after the owner signed in to another one', async () => {
    await signIn();
    const w = world();
    const first = await handleFrom(w.broker);
    expect(await works(w, first, '9130350000000002')).toBe('another company than the one signed in to');
    intuit.chosen = '9130350000000002';
    await signIn();
    expect(await works(w, first)).toBe('the sign-in has ended');
    const next = await handleFrom(w.broker);
    expect(await works(w, next)).toBe('another company than the one signed in to');
    expect(await works(w, next, '9130350000000002')).toBe(true);
  });
});
