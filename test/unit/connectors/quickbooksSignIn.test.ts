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
import { DEFAULT_CONTROL_TIMEOUT_MS } from '../../../src/agent-host/mainLink';
import { ConnectorSecrets, TOKEN_ANSWER_MS } from '../../../src/main/connectorSecrets';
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
const OTHER = '9130350000000002';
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
const makeSecrets = (answerMs?: number): ConnectorSecrets =>
  new ConnectorSecrets(r.vault, { ...(answerMs !== undefined ? { answerMs } : {}), settings: () => r.settings, audit: r.deps.audit, oauth: r.service, quickbooksConfig: (entry, secret) => quickbooksSignInConfig(entry, secret, overrides()), quickbooksRevoke: (config, token) => r.service.revokeAt(intuit.endpoints.revokeUrl, config, token), now: () => new Date(clock) });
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
async function signIn(of = service, address = (landed: string): string => landed, id = 'quickbooks'): Promise<OkMessage> {
  const before = intuit.landed.length;
  const done = of.signIn(id);
  await expect.poll(() => intuit.landed.length, { interval: 5 }).toBe(before + 1);
  expect(of.paste(id, address(intuit.landed.at(-1) ?? ''))).toEqual({ ok: true });
  return done;
}
/** A second connection with the same keys. */
const withSecond = (over: Record<string, unknown> = {}): Settings => {
  const settings = withBooks(over);
  return { ...settings, connectors: [...settings.connectors, { ...(settings.connectors[0] as QuickBooksConnector), books: 'test', id: 'second', name: 'Second' }] };
};
const saveSecondSecret = (): Promise<void> => r.vault.setScopedSecret('connectoroauth', 'second', MOCK_QB_CLIENT_SECRET, connectorOAuthClientBinding(r.settings, 'second') ?? '');
/** Until the returned function is called, nothing can be written to the vault. */
const vaultIsFull = (): (() => void) => {
  const set = r.vault.setScopedSecret.bind(r.vault);
  r.vault.setScopedSecret = () => Promise.reject(new Error('disk full'));
  return () => void (r.vault.setScopedSecret = set);
};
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
    service.cancel('quickbooks');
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

  it('a sign-in that is not kept is ended at Intuit: no lasting one, no permission, the wrong company, the wrong keys, a changed connection', async () => {
    const revoked = (): number => intuit.requestsTo('/v2/oauth2/tokens/revoke').length;
    intuit.omitRefreshToken = true;
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notKept });
    intuit.omitRefreshToken = false;
    intuit.allowed = 'openid';
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notAllowed });
    delete intuit.allowed;
    // Whatever the address says, Intuit decides which company the sign-in may open.
    expect(await signIn(service, (landed) => landed.replace(/realmId=[^&]*/, 'realmId=9130350000000002'))).toEqual({ ok: false, message: QUICKBOOKS_COPY.wrongBooks.test });
    r.settings = withBooks({ books: 'real' });
    intuit.nextAnswer = { status: 403 };
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.wrongBooks.real });
    // Changed to other books while the browser was open.
    r.settings = withBooks();
    intuit.before = () => void (r.settings = withBooks({ books: 'real' }));
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.changedMeanwhile });
    expect(revoked()).toBe(5);
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')[1]).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' }, body: expect.stringMatching(/^\{"token":"refresh-[0-9a-f]+"\}$/) as string });
    expect(intuit.liveRefreshTokens()).toEqual([]);
    expect(await inVault()).toBe('[]');
  });

  it('an address that was cut off is not taken, and the whole one still is: the code in it was not used up', async () => {
    const done = service.signIn('quickbooks');
    await expect.poll(() => intuit.landed.length).toBe(1);
    const landed = intuit.landed[0] ?? '';
    for (const cut of [landed.replace(/&realmId=[^&]*/, ''), landed.replace(/realmId=[^&]*/, 'realmId='), landed.replace(/realmId=[^&]*/, 'realmId=1/../2')]) expect(service.paste('quickbooks', cut), cut).toEqual({ ok: false, message: QUICKBOOKS_COPY.noCompany });
    expect(intuit.requestsTo('/oauth2/v1/tokens/bearer')).toEqual([]);
    expect(service.paste('quickbooks', landed)).toEqual({ ok: true });
    expect(await done).toEqual({ ok: true });
  });

  it('a page that was left finds the sign-in that waits, and hears how it ends; for another connection, or with none waiting, there is nothing to hear and nothing starts', async () => {
    r.settings = withSecond();
    expect(await service.signInEnds('quickbooks')).toBeNull();
    const first = service.signIn('quickbooks');
    await expect.poll(() => intuit.landed.length).toBe(1);
    expect(await service.status('quickbooks')).toEqual({ signedIn: false, waiting: true });
    expect(await service.status('second')).toEqual({ signedIn: false });
    expect(await service.signInEnds('second')).toBeNull();
    const heard = service.signInEnds('quickbooks');
    expect(service.paste('quickbooks', intuit.landed[0] ?? '')).toEqual({ ok: true });
    expect([await first, await heard]).toEqual([{ ok: true }, { ok: true }]);
    expect(await service.status('quickbooks')).toEqual({ signedIn: true, company: { id: COMPANY, name: 'Made-up Garden Shop' } });
    expect(await service.signInEnds('quickbooks')).toBeNull();
    expect(intuit.landed).toHaveLength(1);
  });

  it('a Cancel while the code is being exchanged waits for the answer, and ends the sign-in it brings', async () => {
    const real = r.deps.fetch;
    let left: AbortSignal | null | undefined;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (!String(init?.body ?? '').includes('authorization_code')) return real(input, init);
      const answer = real(input, init);
      service.cancel('quickbooks');
      left = init?.signal;
      return answer;
    }) as typeof fetch;
    expect(await signIn()).toMatchObject({ ok: false, message: expect.stringContaining('cancelled') as string });
    expect(left?.aborted).toBe(false);
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')).toHaveLength(1);
    expect(intuit.liveRefreshTokens()).toEqual([]);
    expect(await inVault()).toBe('[]');
  });

  it('a Cancel counts until the sign-in is saved: also while Intuit is asked what the company is called, and while the code waits for its turn', async () => {
    intuit.before = (request) => {
      if (!request.path.includes('/companyinfo/')) return;
      delete intuit.before;
      service.cancel('quickbooks');
    };
    expect(await signIn()).toMatchObject({ ok: false, message: expect.stringContaining('cancelled') as string });
    expect(await inVault()).toBe('[]');
    expect(intuit.liveRefreshTokens()).toEqual([]);
    // Somebody else has the turn: the code is not used at all, and nobody waits for that turn.
    const exchanges = intuit.requestsTo('/oauth2/v1/tokens/bearer').length;
    const turn = await secrets.quickbooksTurn();
    const done = signIn();
    await expect.poll(() => intuit.landed.length).toBe(2);
    service.cancel('quickbooks');
    expect(await done).toMatchObject({ ok: false, message: expect.stringContaining('cancelled') as string });
    turn.release();
    expect(intuit.requestsTo('/oauth2/v1/tokens/bearer')).toHaveLength(exchanges);
    // And the turn was given back each time.
    expect(await signIn()).toEqual({ ok: true });
    expect((await resolve()).value).not.toBeNull();
  });

  it('a cancelled sign-in is ended at Intuit although another connection is signed in to another company with the same keys; and what is left there is in the log', async () => {
    r.settings = withSecond();
    await saveSecondSecret();
    intuit.chosen = OTHER;
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    intuit.chosen = COMPANY;
    intuit.before = (request) => {
      if (!request.path.includes('/companyinfo/')) return;
      delete intuit.before;
      service.cancel('quickbooks');
    };
    expect(await signIn()).toMatchObject({ ok: false });
    expect(intuit.liveRefreshTokens()).toHaveLength(1);
    const why = (): string | undefined => r.audit.filter((row) => row.action === 'quickbooks-sign-in').at(-1)?.detail;
    expect(why()).toBe('cancelled');
    // Cancelled before the company is known for sure: it may be the one the other connection needs.
    const real = r.deps.fetch;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (String(init?.body ?? '').includes('authorization_code')) service.cancel('quickbooks');
      return real(input, init);
    }) as typeof fetch;
    expect(await signIn()).toMatchObject({ ok: false });
    expect(why()).toBe('cancelled; left at Intuit, where another sign-in may need it');
    r.deps.fetch = real;
    intuit.nextAnswer = { status: 403 };
    expect(await signIn()).toMatchObject({ ok: false });
    expect(why()).toBe('company-refused; left at Intuit, where another sign-in may need it');
    clock += HOUR;
    expect((await secrets.resolve('second', 'reader', { ...r.settings, bots: r.settings.bots.map((bot) => ({ ...bot, tools: ['second__open'] })) })).value).not.toBeNull();
  });

  it('Cancel is for the sign-in of this connection only: neither for a mailbox nor from one', async () => {
    const mail = { authUrl: intuit.endpoints.authUrl, tokenUrl: intuit.endpoints.tokenUrl, clientId: 'mail', scopes: [] };
    // Intuit takes a while to say what the company is called. Meanwhile the owner connects a mailbox, and thinks better of it.
    let open = (): void => undefined;
    const asked = new Promise<void>((reached) => {
      intuit.before = (request) => {
        if (!request.path.includes('/companyinfo/')) return undefined;
        reached();
        return new Promise((done) => (open = done));
      };
    });
    const done = signIn();
    await asked;
    const other = r.service.runFlow({ ...mail, authUrl: `${intuit.origin}/nobody-answers` });
    service.cancel('quickbooks-2');
    r.service.cancel();
    expect(await other).toEqual({ error: 'cancelled' });
    delete intuit.before;
    open();
    expect(await done).toEqual({ ok: true });
    // While the address is waited for, too.
    const again = service.signIn('quickbooks');
    await expect.poll(() => intuit.landed.length).toBe(2);
    r.service.cancel();
    expect(service.paste('quickbooks', intuit.landed[1] ?? '')).toEqual({ ok: true });
    expect(await again).toEqual({ ok: true });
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
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, atIntuit: 'ended', message: QUICKBOOKS_COPY.signedOut });
    expect(intuit.liveRefreshTokens()).toEqual([]);
    expect(await service.status('quickbooks')).toEqual({ signedIn: false });
    await signIn();
    intuit.clientSecret = 'changed at Intuit meanwhile';
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, atIntuit: 'not-confirmed', message: QUICKBOOKS_COPY.signedOutHereOnly });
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

// "This both revokes the access token and removes permissions", says Intuit's documentation of ending a sign-in. The
// stand-in takes it at its word: every sign-in to that company with those keys ends.
describe('QuickBooks: ending one sign-in at Intuit never ends another that is kept', () => {
  it('"Sign in again" that comes to nothing leaves the sign-in there was working, whatever went wrong', async () => {
    await signIn();
    const works = async (): Promise<boolean> => {
      clock += HOUR;
      return (await resolve()).value !== null;
    };
    intuit.allowed = 'openid';
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notAllowed });
    delete intuit.allowed;
    expect(await works(), 'without the permission').toBe(true);
    expect(await signIn(service, (landed) => landed.replace(/realmId=[^&]*/, `realmId=${OTHER}`))).toEqual({ ok: false, message: QUICKBOOKS_COPY.wrongBooks.test });
    expect(await works(), 'for a company it may not open').toBe(true);
    const roomAgain = vaultIsFull();
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notStored });
    roomAgain();
    expect(await works(), 'not saved').toBe(true);
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')).toEqual([]);
  });

  it('signing out of one of two connections to the same company leaves the other, and says so; the last one is ended there', async () => {
    r.settings = withSecond();
    await saveSecondSecret();
    await signIn();
    await signIn(service, undefined, 'second');
    expect(await service.signOut('second')).toEqual({ ok: true, atIntuit: 'still-used', message: QUICKBOOKS_COPY.signedOutOtherStays });
    expect(await service.status('second')).toEqual({ signedIn: false });
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
    expect(await service.signOut('quickbooks')).toMatchObject({ atIntuit: 'ended' });
    expect(intuit.liveRefreshTokens()).toEqual([]);
  });

  it('nor one that is only just being made: the other connection is signed out while Intuit is asked for the name', async () => {
    r.settings = withSecond();
    await saveSecondSecret();
    await signIn(service, undefined, 'second');
    let out: Promise<OkMessage> | undefined;
    intuit.before = async (request) => {
      if (!request.path.includes('/companyinfo/')) return;
      delete intuit.before;
      out = service.signOut('second');
      await new Promise((done) => setTimeout(done, 60));
    };
    expect(await signIn()).toEqual({ ok: true });
    expect(await out).toMatchObject({ ok: true, atIntuit: 'still-used' });
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
  });

  it('when another connection cannot be looked at, nothing is ended, and nobody is told that it is signed in', async () => {
    r.settings = withSecond();
    await saveSecondSecret();
    await signIn();
    const read = r.vault.getScopedSecret.bind(r.vault);
    r.vault.getScopedSecret = (...args) => (args[1].startsWith('second:') ? Promise.reject(new Error('unreadable')) : read(...args));
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, atIntuit: 'not-confirmed', message: QUICKBOOKS_COPY.signedOutHereOnly });
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')).toEqual([]);
  });

  it('two connections to different companies have nothing to do with each other', async () => {
    r.settings = withSecond();
    await saveSecondSecret();
    await signIn();
    intuit.chosen = OTHER;
    await signIn(service, undefined, 'second');
    expect(await service.signOut('second')).toMatchObject({ atIntuit: 'ended' });
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
  });
});

describe('QuickBooks: no sign-in that is given up here stays behind at Intuit', () => {
  /** Cancelled while its code is exchanged: nobody knows for sure which company it is for. */
  const cancelledUnknown = async (): Promise<void> => {
    const real = r.deps.fetch;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (String(init?.body ?? '').includes('authorization_code')) service.cancel('quickbooks');
      return real(input, init);
    }) as typeof fetch;
    expect(await signIn()).toMatchObject({ ok: false });
    r.deps.fetch = real;
  };

  it.each(['signed out', 'deleted', 'deleted, with nobody signed in to it any more'])('a cancelled one that was left there because another connection may have needed it is ended when that one is %s', async (how) => {
    r.settings = withSecond();
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    await saveSecondSecret();
    intuit.chosen = OTHER;
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    intuit.chosen = COMPANY;
    await cancelledUnknown();
    // Two companies: ending the one at Intuit does not take the other with it.
    expect(intuit.liveRefreshTokens()).toHaveLength(2);
    if (how === 'signed out') expect(await service.signOut('second')).toMatchObject({ ok: true, atIntuit: 'ended' });
    else {
      if (how !== 'deleted') await r.vault.deleteScopedSecret('connector', 'second:quickbooks');
      r.settings = { ...r.settings, connectors: r.settings.connectors.filter((entry) => entry.id !== 'second') };
      listeners.forEach((listener) => listener(r.settings));
    }
    await expect.poll(() => r.audit.filter((row) => row.resource === 'connector quickbooks' && row.detail === 'old sign-in ended at Intuit')).toHaveLength(1);
    // The one that was taken out of the vault behind the app's back is known to nobody.
    expect(intuit.liveRefreshTokens()).toHaveLength(how.includes('nobody') ? 1 : 0);
  });

  it('and as long as the other one is signed in, it is left alone, however often something else ends', async () => {
    r.settings = withSecond();
    await saveSecondSecret();
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    await cancelledUnknown();
    await cancelledUnknown();
    await service.signOut('quickbooks');
    expect(intuit.liveRefreshTokens()).toHaveLength(3);
    clock += HOUR;
    expect((await secrets.resolve('second', 'reader', { ...r.settings, bots: r.settings.bots.map((bot) => ({ ...bot, tools: ['second__open'] })) })).value).not.toBeNull();
  });

  const aboutTheOld = (): string[] => r.audit.flatMap((row) => (row.detail?.startsWith('old sign-in') === true ? [row.detail] : []));
  /** What Intuit is asked to end, one entry per request. `fails` says which of them get no answer. */
  const watchEnds = (fails: (nth: number) => boolean): string[] => {
    const asked: string[] = [];
    const real = r.deps.fetch;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (input !== intuit.endpoints.revokeUrl) return real(input, init);
      asked.push(String(init?.body));
      if (fails(asked.length)) throw new Error('unreachable');
      return real(input, init);
    }) as typeof fetch;
    return asked;
  };
  /** Signed in to OTHER on "second"; and one for COMPANY, cancelled on "quickbooks", that was left at Intuit for it. */
  const oneLeft = async (): Promise<void> => {
    r.settings = withSecond();
    await saveSecondSecret();
    intuit.chosen = OTHER;
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    intuit.chosen = COMPANY;
    await cancelledUnknown();
    intuit.chosen = OTHER;
  };

  it('Intuit did not confirm the end of the one left there: the page says so, and it is tried again with the next one that ends', async () => {
    await oneLeft();
    watchEnds((nth) => nth === 2);
    expect(await service.signOut('second')).toEqual({ ok: true, atIntuit: 'not-confirmed', message: QUICKBOOKS_COPY.signedOutHereOnly });
    // Its own sign-in did end, and the log is about that one.
    expect(r.audit.find((row) => row.action === 'quickbooks-sign-out')).toMatchObject({ detail: 'ended at Intuit' });
    expect(intuit.liveRefreshTokens()).toHaveLength(1);
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    expect(await service.signOut('second')).toMatchObject({ ok: true, atIntuit: 'ended' });
    expect(intuit.liveRefreshTokens()).toHaveLength(0);
    expect(aboutTheOld()).toEqual(['old sign-in: Intuit did not confirm its end', 'old sign-in ended at Intuit']);
  });

  it('it is asked for three times, and then no more', async () => {
    await oneLeft();
    const asked = watchEnds((nth) => nth % 2 === 0);
    for (let i = 0; i < 4; i += 1) {
      if (i > 0) expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
      expect(await service.signOut('second')).toMatchObject({ atIntuit: i < 3 ? 'not-confirmed' : 'ended' });
    }
    expect(asked).toHaveLength(7);
    expect(aboutTheOld()).toEqual(Array(3).fill('old sign-in: Intuit did not confirm its end'));
  });

  it('with Intuit out of reach nobody waits a second time for the one left there, and it is not forgotten', async () => {
    await oneLeft();
    let away = true;
    const asked = watchEnds(() => away);
    expect(await service.signOut('second')).toMatchObject({ ok: true, atIntuit: 'not-confirmed' });
    expect(asked).toHaveLength(1);
    away = false;
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    expect(await service.signOut('second')).toMatchObject({ ok: true });
    expect(intuit.liveRefreshTokens()).toHaveLength(0);
    expect(aboutTheOld()).toEqual(['old sign-in ended at Intuit']);
  });

  it('a sign-in that cannot be looked at may need the one left there: Intuit is not asked, and that is not a try', async () => {
    await oneLeft();
    const read = r.vault.getScopedSecret.bind(r.vault);
    const asked = watchEnds(() => false);
    for (let i = 0; i < 4; i += 1) {
      r.vault.getScopedSecret = ((...args: Parameters<typeof read>) => (args[1].startsWith('quickbooks:') ? Promise.reject(new Error('unreadable')) : read(...args))) as typeof read;
      expect(await service.signOut('second')).toMatchObject({ atIntuit: 'not-confirmed' });
      expect(asked).toHaveLength(0);
      r.vault.getScopedSecret = read;
      expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    }
    expect(await service.signOut('second')).toMatchObject({ atIntuit: 'ended' });
    expect(intuit.liveRefreshTokens()).toHaveLength(0);
  });

  it('signed in again to the same company, cancelled, then signed out: both ended with one request, and nothing says otherwise', async () => {
    await signIn();
    await cancelledUnknown();
    expect(intuit.liveRefreshTokens()).toHaveLength(2);
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, atIntuit: 'ended', message: QUICKBOOKS_COPY.signedOut });
    expect(intuit.liveRefreshTokens()).toHaveLength(0);
    expect(aboutTheOld()).toEqual(['old sign-in: Intuit no longer knows it']);
  });

  it('the client secret was changed in between: the one left there is ended with the new one', async () => {
    await oneLeft();
    intuit.clientSecret = 'another-made-up-secret';
    await saveSecret(intuit.clientSecret);
    await r.vault.setScopedSecret('connectoroauth', 'second', intuit.clientSecret, connectorOAuthClientBinding(r.settings, 'second') ?? '');
    expect(await service.signOut('second')).toMatchObject({ ok: true, atIntuit: 'ended' });
    expect(intuit.liveRefreshTokens()).toHaveLength(0);
  });

  it('more than twenty left there: the oldest is given up, and the log says so', async () => {
    await oneLeft();
    for (let i = 0; i < 20; i += 1) await cancelledUnknown();
    expect(aboutTheOld()).toEqual(['old sign-in: Intuit did not confirm its end']);
  });

  it('signing in to another company in its place ends the one before; to the same company again, it does not end the new one', async () => {
    await signIn();
    const [first] = intuit.liveRefreshTokens();
    await signIn();
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')).toEqual([]);
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
    intuit.chosen = OTHER;
    expect(await signIn()).toEqual({ ok: true });
    expect(intuit.liveRefreshTokens()).toHaveLength(1);
    expect(intuit.liveRefreshTokens()).not.toContain(first);
    clock += HOUR;
    expect((await resolve()).value).toMatchObject({ oauth: { company: OTHER } });
    expect(r.audit.filter((row) => row.detail?.startsWith('old sign-in'))).toMatchObject([{ detail: 'old sign-in ended at Intuit' }]);
  });

  it('choosing other books, another client id, or deleting the connection ends it there, with the keys it was made with', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    const change = (next: Settings): void => {
      r.settings = next;
      listeners.forEach((listener) => listener(next));
    };
    for (const next of [withBooks({ books: 'real' }), withBooks({ clientId: 'another-client-id' }), settingsWith({ connectors: [], bots: [] })]) {
      change(withBooks());
      expect(await signIn()).toEqual({ ok: true });
      expect(intuit.liveRefreshTokens()).toHaveLength(1);
      // Something else about the connection has nothing to do with the sign-in, there or in the log.
      change({ ...r.settings, connectors: [{ ...connector(), name: 'Books' }] });
      change(next);
      // The secret goes along with a connection that is deleted, at the same moment.
      if (next.connectors.length === 0) void r.vault.deleteScopedSecret('connectoroauth', 'quickbooks');
      await expect.poll(() => intuit.liveRefreshTokens()).toEqual([]);
      expect(await inVault()).toBe('[]');
    }
    await expect.poll(() => r.audit.filter((row) => row.detail?.startsWith('old sign-in')).map((row) => row.detail)).toEqual(Array.from({ length: 3 }, () => 'old sign-in ended at Intuit'));
  });

  it('changed and changed back while a sign-in is being made or renewed: nothing is lost, and nothing is ended', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    const thereAndBack = (): void => {
      for (const next of [withBooks({ books: 'real' }), withBooks()]) {
        r.settings = next;
        listeners.forEach((listener) => listener(next));
      }
    };
    intuit.before = (request) => {
      if (request.path.includes('/companyinfo/')) thereAndBack();
    };
    expect(await signIn()).toEqual({ ok: true });
    delete intuit.before;
    clock += HOUR;
    intuit.duringRefresh = thereAndBack;
    await resolve();
    delete intuit.duringRefresh;
    expect((await resolve()).value).not.toBeNull();
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')).toEqual([]);
    expect(r.audit.filter((row) => row.detail?.startsWith('old sign-in'))).toEqual([]);
  });

  it('a renewal that comes back after the books were changed is ended too, although it was never written down', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    await signIn();
    clock += HOUR;
    intuit.duringRefresh = () => {
      r.settings = withBooks({ books: 'real' });
      listeners.forEach((listener) => listener(r.settings));
    };
    expect(await resolve()).toMatchObject({ value: null });
    await expect.poll(() => intuit.liveRefreshTokens()).toEqual([]);
    await expect.poll(inVault).toBe('[]');
  });

  it('a renewed one held in memory only is the one that is ended then', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    await signIn();
    clock += HOUR;
    const roomAgain = vaultIsFull();
    await resolve();
    roomAgain();
    const [renewed] = intuit.liveRefreshTokens();
    r.settings = withBooks({ books: 'real' });
    listeners.forEach((listener) => listener(r.settings));
    await expect.poll(() => intuit.liveRefreshTokens()).toEqual([]);
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke').at(-1)?.body).toContain(renewed);
    // Back at the old books it does not turn up again.
    r.settings = withBooks();
    listeners.forEach((listener) => listener(r.settings));
    expect(await service.status('quickbooks')).toEqual({ signedIn: false });
  });

  it('a connection that is changed and changed back while another one is signed out keeps its sign-in, and Intuit does too', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    const change = (over: Record<string, unknown>): void => {
      r.settings = withSecond(over);
      listeners.forEach((listener) => listener(r.settings));
    };
    change({});
    await saveSecondSecret();
    await signIn();
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    // Something takes long, so that "Sign out" for the second one has its turn while the first is set to other books.
    const turn = await secrets.quickbooksTurn();
    const out = service.signOut('second');
    await new Promise((done) => setTimeout(done, 30));
    change({ books: 'real' });
    // And set back while it is being looked at who still needs the sign-in at Intuit, or while that is being ended.
    const get = r.vault.getScopedSecret.bind(r.vault);
    r.vault.getScopedSecret = (...args) => {
      if (args[1] === 'quickbooks:quickbooks') change({});
      return get(...args);
    };
    const send = r.deps.fetch;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (input.includes('/revoke')) change({});
      return send(input, init);
    }) as typeof fetch;
    turn.release();
    expect(await out).toEqual({ ok: true, atIntuit: 'still-used', message: QUICKBOOKS_COPY.signedOutOtherStays });
    r.vault.getScopedSecret = get;
    (await secrets.quickbooksTurn()).release();
    expect((await service.status('quickbooks')).signedIn).toBe(true);
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
  });

  it('changed while the new sign-in was being saved and changed back at once: the new one does not turn up again, and the one it took the place of is ended too', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    const change = (next: Settings): void => {
      r.settings = next;
      listeners.forEach((listener) => listener(next));
    };
    await signIn();
    const set = r.vault.setScopedSecret.bind(r.vault);
    r.vault.setScopedSecret = async (...args) => {
      await set(...args);
      if (args[0] === 'connector') change(withBooks({ books: 'real' }));
    };
    const real = r.deps.fetch;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (input.includes('/revoke')) change(withBooks());
      return real(input, init);
    }) as typeof fetch;
    intuit.chosen = OTHER;
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.changedMeanwhile });
    (await secrets.quickbooksTurn()).release();
    expect(await service.status('quickbooks')).toEqual({ signedIn: false });
    expect(intuit.liveRefreshTokens()).toEqual([]);
    expect(r.audit.filter((row) => row.detail?.startsWith('old sign-in'))).toMatchObject([{ detail: 'old sign-in ended at Intuit' }]);
  });

  it('the connection was changed while the new sign-in was being saved: it is not said to be kept, and is ended', async () => {
    const listeners: ((next: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    const set = r.vault.setScopedSecret.bind(r.vault);
    r.vault.setScopedSecret = (...args) => {
      const written = set(...args);
      if (args[0] === 'connector') {
        r.settings = withBooks({ books: 'real' });
        listeners.forEach((listener) => listener(r.settings));
      }
      return written;
    };
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.changedMeanwhile });
    await expect.poll(inVault).toBe('[]');
    expect(intuit.liveRefreshTokens()).toEqual([]);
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
    // The renewal brings the one refresh token that works. It is that one that is ended, and the owner hears that it was.
    expect(await ended).toEqual({ ok: true, atIntuit: 'ended', message: QUICKBOOKS_COPY.signedOut });
    expect(intuit.liveRefreshTokens()).toEqual([]);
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
    expect(await service.signOut('quickbooks')).toMatchObject({ ok: true, atIntuit: 'ended' });
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke').at(-1)?.body).toContain(newest);
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(await inVault()).toBe('[]');
  });

  it('a bot that would wait too long hears that there was no answer, not that nobody is signed in; the renewal goes on without it', async () => {
    // The agent host takes silence for "nobody is signed in".
    expect(TOKEN_ANSWER_MS).toBeLessThan(DEFAULT_CONTROL_TIMEOUT_MS);
    secrets = makeSecrets(60);
    service = make();
    r.settings = { ...withSecond(), bots: r.settings.bots.map((bot) => ({ ...bot, tools: ['quickbooks__open', 'second__open'] })) };
    await saveSecondSecret();
    const second = () => secrets.resolve('second', 'reader', r.settings);
    await signIn();
    clock += HOUR;
    expect(await signIn(service, (landed) => landed, 'second')).toEqual({ ok: true });
    let open = (): void => undefined;
    intuit.duringRefresh = () => new Promise((done) => (open = done));
    // The first one's token has run out; the second one's is good for an hour, but has to wait for its turn.
    expect(await Promise.all([resolve(), second()])).toEqual([{ value: null, reason: 'not-answering' }, { value: null, reason: 'not-answering' }]);
    open();
    (await secrets.quickbooksTurn()).release();
    expect((await resolve()).value).not.toBeNull();
    expect((await second()).value).not.toBeNull();
    expect(renewals()).toHaveLength(1);
  });

  it('a bot that asks while the owner signs in again gets the token of the new sign-in', async () => {
    await signIn();
    const asked: ReturnType<typeof resolve>[] = [];
    intuit.before = (request) => {
      if (request.path.includes('/companyinfo/')) asked.push(resolve());
    };
    intuit.chosen = OTHER;
    expect(await signIn()).toEqual({ ok: true });
    expect(asked).toHaveLength(1);
    expect(await asked[0]).toMatchObject({ value: { oauth: { company: OTHER } } });
  });

  it('nothing is renewed for a bot that waits for its turn while the owner signs out', async () => {
    await signIn();
    clock += HOUR;
    const turn = await secrets.quickbooksTurn();
    const asked = resolve();
    const out = service.signOut('quickbooks');
    // "Sign out" reads the keys first.
    await new Promise((done) => setTimeout(done, 30));
    turn.release();
    expect(await asked).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(await out).toMatchObject({ ok: true, atIntuit: 'ended' });
    expect(renewals()).toEqual([]);
  });

  it('signing out ends the sign-in there is, and not only the one before it whose renewal took so long', async () => {
    await signIn();
    clock += HOUR;
    intuit.duringRefresh = () => new Promise((done) => setTimeout(done, 100));
    const asked = resolve();
    intuit.chosen = OTHER;
    expect(await signIn()).toEqual({ ok: true });
    expect(await service.signOut('quickbooks')).toEqual({ ok: true, atIntuit: 'ended', message: QUICKBOOKS_COPY.signedOut });
    await asked;
    expect(intuit.liveRefreshTokens()).toEqual([]);
  });

  it('"Sign in again" that cannot be saved while the old one is being renewed: the old one goes on working', async () => {
    for (const rotates of [false, true]) {
      for (const company of [COMPANY, OTHER]) {
        intuit.rotates = rotates;
        intuit.chosen = COMPANY;
        await signIn();
        clock += HOUR;
        intuit.duringRefresh = () => new Promise((done) => setTimeout(done, 60));
        const asked = resolve();
        intuit.chosen = company;
        const roomAgain = vaultIsFull();
        expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notStored });
        roomAgain();
        await asked;
        delete intuit.duringRefresh;
        clock += HOUR;
        expect((await resolve()).value, `${String(rotates)} ${company}`).toMatchObject({ oauth: { company: COMPANY } });
      }
    }
  });

  it('a new sign-in while an old one is being renewed waits for that, and is the one that is kept', async () => {
    await signIn();
    clock += HOUR;
    let done: Promise<OkMessage> | undefined;
    intuit.duringRefresh = async () => {
      delete intuit.duringRefresh;
      done = signIn();
      await expect.poll(() => intuit.landed.length).toBe(2);
    };
    expect((await resolve()).value).not.toBeNull();
    expect(await done).toEqual({ ok: true });
    // What the renewal brought is not ended at Intuit: the new sign-in is for the same company.
    expect(intuit.requestsTo('/v2/oauth2/tokens/revoke')).toEqual([]);
    const newest = intuit.liveRefreshTokens().at(-1);
    expect((await resolve()).value).not.toBeNull();
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
    expect(renewals().at(-1)).toBe(newest);
  });

  it('a renewed one that waits to be saved is not lost to a new sign-in that cannot be saved either, and does not take the place of one that was', async () => {
    await signIn();
    clock += HOUR;
    const roomAgain = vaultIsFull();
    await resolve();
    const [renewed] = intuit.liveRefreshTokens();
    expect(await signIn()).toEqual({ ok: false, message: QUICKBOOKS_COPY.notStored });
    expect(await service.status('quickbooks')).toMatchObject({ signedIn: true, unsaved: true });
    roomAgain();
    expect((await resolve()).value).not.toBeNull();
    clock += HOUR;
    await resolve();
    expect(renewals().at(-1)).toBe(renewed);
    // Again in memory only, and this time the new sign-in is saved. A bot asks while it is being written.
    clock += HOUR;
    const room = vaultIsFull();
    await resolve();
    room();
    const set = r.vault.setScopedSecret.bind(r.vault);
    const asked: Promise<unknown>[] = [];
    r.vault.setScopedSecret = (...args) => {
      const written = set(...args);
      if (asked.length === 0) asked.push(resolve());
      return written;
    };
    expect(await signIn()).toEqual({ ok: true });
    await Promise.all(asked);
    const newest = intuit.liveRefreshTokens().at(-1);
    secrets = makeSecrets();
    clock += HOUR;
    expect((await resolve()).value).not.toBeNull();
    expect(renewals().at(-1)).toBe(newest);
  });

  it('when Intuit gives no usable answer it is said to be out of reach; when it says the sign-in is over, a new one is asked for, the page shows it, and the old one is not thrown away', async () => {
    const pause = (): number => (clock += 30_000);
    await signIn();
    clock += HOUR;
    const { tokenUrl } = intuit.endpoints;
    intuit.endpoints.tokenUrl = 'http://127.0.0.1:9/nothing';
    expect(await resolve()).toMatchObject({ value: null, reason: 'not-answering' });
    expect(await service.status('quickbooks')).not.toHaveProperty('lapsed');
    intuit.endpoints.tokenUrl = tokenUrl;
    pause();
    expect((await resolve()).value).not.toBeNull();
    // "invalid_grant" also comes when the service has a fault of its own, so it does not empty the vault.
    clock += HOUR;
    intuit.refusesRenewal = true;
    expect(await resolve()).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(await inVault()).toBe('["quickbooks:quickbooks"]');
    expect(await service.status('quickbooks')).toEqual({ signedIn: true, company: { id: COMPANY, name: 'Made-up Garden Shop' }, lapsed: true });
    intuit.refusesRenewal = false;
    pause();
    expect((await resolve()).value).not.toBeNull();
    expect(await service.status('quickbooks')).not.toHaveProperty('lapsed');
    // A new sign-in puts an end to it as well.
    clock += HOUR;
    intuit.refusesRenewal = true;
    await resolve();
    expect(await service.status('quickbooks')).toHaveProperty('lapsed');
    expect(await signIn()).toEqual({ ok: true });
    expect(await service.status('quickbooks')).not.toHaveProperty('lapsed');
    expect((await resolve()).value).not.toBeNull();
  });

  it('a wrong client secret that is put right counts at once', async () => {
    await signIn();
    clock += HOUR;
    await saveSecret('made-up-wrong-secret');
    expect((await resolve()).value).toBeNull();
    expect((await resolve()).value).toBeNull();
    expect(intuit.requestsTo('/oauth2/v1/tokens/bearer')).toHaveLength(2);
    await saveSecret();
    expect((await resolve()).value).not.toBeNull();
  });

  it('after a renewal without an answer nobody sends the same refresh token again for half a minute', async () => {
    await signIn();
    clock += HOUR;
    const real = r.deps.fetch;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      const answer = await real(input, init);
      if (String(init?.body ?? '').includes('refresh_token')) throw new TypeError('connection lost');
      return answer;
    }) as typeof fetch;
    for (let i = 0; i < 5; i += 1) expect(await resolve()).toMatchObject({ value: null, reason: 'not-answering' });
    expect(renewals()).toHaveLength(1);
    clock += 29_000;
    await resolve();
    expect(renewals()).toHaveLength(1);
    clock += 1000;
    await resolve();
    expect(renewals()).toHaveLength(2);
    // With a new sign-in there is nothing to wait for.
    r.deps.fetch = real;
    intuit.tokenLife = 30;
    expect(await signIn()).toEqual({ ok: true });
    expect((await resolve()).value).not.toBeNull();
    expect(renewals()).toHaveLength(3);
  });

  it('a new sign-in is not held up by what the one before met, not even if Intuit gives it the same refresh token', async () => {
    await signIn();
    const [same] = intuit.liveRefreshTokens();
    clock += HOUR;
    intuit.refusesRenewal = true;
    await resolve();
    intuit.refusesRenewal = false;
    const real = r.deps.fetch;
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      const answer = await real(input, init);
      return String(init?.body ?? '').includes('authorization_code') ? Response.json({ ...((await answer.json()) as object), refresh_token: same }) : answer;
    }) as typeof fetch;
    intuit.tokenLife = 30;
    expect(await signIn()).toEqual({ ok: true });
    expect(await service.status('quickbooks')).not.toHaveProperty('lapsed');
    expect((await resolve()).value).not.toBeNull();
  });

  it('that half minute counts from the end of the attempt, and an answer nobody can read is such an attempt too', async () => {
    await signIn();
    clock += HOUR;
    const real = r.deps.fetch;
    let sent = 0;
    let fails = (): Response => {
      clock += 20_000;
      throw new DOMException('timed out', 'TimeoutError');
    };
    r.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (!String(init?.body ?? '').includes('refresh_token')) return real(input, init);
      sent += 1;
      return fails();
    }) as typeof fetch;
    await resolve();
    clock += 29_000;
    await resolve();
    expect(sent).toBe(1);
    clock += 1000;
    fails = () => new Response('<html>busy</html>', { status: 200 });
    for (let i = 0; i < 5; i += 1) expect(await resolve()).toMatchObject({ value: null, reason: 'unknown' });
    expect(sent).toBe(2);
    expect(await service.status('quickbooks')).not.toHaveProperty('lapsed');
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
