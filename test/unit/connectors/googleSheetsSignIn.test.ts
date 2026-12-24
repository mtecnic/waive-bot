/**
 * Signing in to Google for a Google Sheets connection, keeping and renewing
 * that sign-in, and looking up a pasted link: the main process's part, with
 * the real sign-in service, the real vault store and stand-ins for Google.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConnectorSecrets } from '../../../src/main/connectorSecrets';
import { createGoogleSheetsService, SHEETS_COPY } from '../../../src/main/googleSheetsService';
import type { GoogleSheetsService, GoogleSheetsServiceDeps } from '../../../src/main/googleSheetsService';
import { withSheetTick } from '../../../src/main/sheetTicks';
import type { ConnectorCredential, GoogleSheetsConnector } from '../../../src/shared/connectors';
import { sheetLink, spreadsheetUrl } from '../../../src/shared/googleSheets';
import type { SecretResolveRequest } from '../../../src/shared/ipc';
import type { Settings } from '../../../src/shared/settings';
import type { MockOAuth } from '../../fixtures/mockOAuth';
import { MOCK_CLIENT_ID, startMockOAuth } from '../../fixtures/mockOAuth';
import type { MockSheets } from '../../fixtures/mockSheets';
import { startMockSheets } from '../../fixtures/mockSheets';
import { ask, makeBroker } from '../broker/helpers';
import { rig, settingsWith } from '../oauth/helpers';
import type { Rig } from '../oauth/helpers';

const ORDERS = 'made-up-orders-sheet';
const READ = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const CHANGE = 'https://www.googleapis.com/auth/spreadsheets';

let google: MockOAuth;
let sheets: MockSheets;
let r: Rig;
let secrets: ConnectorSecrets;
let service: GoogleSheetsService;
let clock: number;

const withSheets = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): Settings =>
  settingsWith({
    connectors: [{ kind: 'google-sheets', id: 'sheets', name: 'Google Sheets', ...over }],
    bots: [{ id: 'reader', name: 'Reader', tools: ['sheets__list', 'sheets__read'] }, { id: 'other', name: 'Other', tools: [] }],
    ...rest,
  });
const connector = (): GoogleSheetsConnector => r.settings.connectors[0] as GoogleSheetsConnector;
/** The settings of this test, saved the way the store saves them (which has a test of its own, sheetTicks.test.ts). */
const store: GoogleSheetsServiceDeps['store'] = {
  get: () => r.settings,
  update: (change) => Promise.resolve((r.settings = change(r.settings) as Settings)),
  tickSheet: (tick) => {
    const next = withSheetTick(r.settings, tick);
    if (next !== null) r.settings = next;
    return Promise.resolve(next !== null);
  },
};
const make = (over: Partial<GoogleSheetsServiceDeps> = {}): GoogleSheetsService =>
  createGoogleSheetsService({ store, secrets, oauth: r.service, vaultAvailable: () => r.vault.available(), fetch: (input, init) => fetch(input, init), apiBase: sheets.origin, audit: r.deps.audit, requestMs: 2000, ...over });

beforeEach(async () => {
  google = await startMockOAuth();
  sheets = await startMockSheets({ [ORDERS]: { title: 'Orders 2026', tabs: [{ title: 'Stock', cells: [] }, { title: 'Sent', cells: [] }] } });
  sheets.allows = (token) => {
    const scopes = google.checkBearer(`Bearer ${token}`)?.scopes;
    return scopes?.includes(CHANGE) === true ? 'change' : scopes?.includes(READ) === true ? 'read' : undefined;
  };
  clock = Date.now();
  r = await rig(google, { settings: withSheets() });
  secrets = new ConnectorSecrets(r.vault, { settings: () => r.settings, audit: r.deps.audit, oauth: r.service, now: () => new Date(clock) });
  service = make();
});
afterEach(async () => {
  await r.cleanup();
  await google.stop();
  await sheets.close();
});

const asked = (): string | undefined => google.requestsTo('/authorize').at(-1)?.query.scope;
const signedIn = (): Promise<boolean> => secrets.has('sheets', 'reader');

describe('Google Sheets: signing in', () => {
  it('uses the registration Gmail uses and asks for reading, or for changes, and for nothing else', async () => {
    expect(await service.signIn('sheets')).toEqual({ ok: true });
    expect(google.requestsTo('/authorize')[0]?.query).toMatchObject({ client_id: MOCK_CLIENT_ID, scope: READ, code_challenge_method: 'S256', access_type: 'offline' });
    r.settings = withSheets({ allowChanges: true });
    expect(await service.signIn('sheets')).toEqual({ ok: true });
    expect(asked()).toBe(CHANGE);
    expect(r.audit.filter((row) => row.action === 'sheets-sign-in').map((row) => row.detail)).toEqual(['reading', 'reading and changing']);
  });

  it('without a registration nothing is opened, and what is missing is said with where to read how', async () => {
    r.settings = withSheets({}, { integrations: {} });
    expect(await service.signIn('sheets')).toEqual({ ok: false, message: SHEETS_COPY.noRegistration });
    expect(SHEETS_COPY.noRegistration).toContain('docs/OAUTH_SETUP.md');
    expect(google.requests).toEqual([]);
  });

  it('a permission left unticked, no lasting sign-in, a no, or a connection that is not there: nothing is kept', async () => {
    google.grantOnly = ['openid'];
    expect(await service.signIn('sheets')).toEqual({ ok: false, message: SHEETS_COPY.notAllowed });
    // Reading alone is not enough for a connection that may change things.
    r.settings = withSheets({ allowChanges: true });
    google.grantOnly = [READ];
    expect(await service.signIn('sheets')).toEqual({ ok: false, message: SHEETS_COPY.notAllowed });
    r.settings = withSheets();
    google.grantOnly = null;
    google.omitRefreshToken = true;
    expect(await service.signIn('sheets')).toEqual({ ok: false, message: SHEETS_COPY.notKept });
    google.omitRefreshToken = false;
    google.mode = 'deny';
    expect(await service.signIn('sheets')).toMatchObject({ ok: false, message: expect.stringContaining('not allowed') as string });
    expect(await service.signIn('nothing')).toEqual({ ok: false, message: SHEETS_COPY.notSaved });
    expect(await signedIn()).toBe(false);
    // Nothing was withdrawn at Google either: the owner's mailbox may be signed in with the same registration.
    expect(google.requestsTo('/revoke')).toEqual([]);
  });

  it('a sign-in for reading is not kept when changes were switched on while the browser was open', async () => {
    const slow = make({
      oauth: {
        googleConfig: (scopes) => r.service.googleConfig(scopes),
        runFlow: async (config) => {
          const tokens = await r.service.runFlow(config);
          r.settings = withSheets({ allowChanges: true });
          return tokens;
        },
      },
    });
    expect(await slow.signIn('sheets')).toEqual({ ok: false, message: SHEETS_COPY.changedMeanwhile });
    expect(await signedIn()).toBe(false);
  });

  it('switching changes on or off ends the use of the sign-in there is: never widened, never left wider than needed', async () => {
    await service.signIn('sheets');
    expect(await signedIn()).toBe(true);
    r.settings = withSheets({ allowChanges: true });
    expect(await signedIn()).toBe(false);
    expect(await secrets.resolve('sheets', 'reader', r.settings)).toMatchObject({ value: null, reason: 'needs-sign-in' });
    await service.signIn('sheets');
    r.settings = withSheets();
    expect(await signedIn()).toBe(false);
  });

  it('is out of the vault as soon as changes are switched off, and switching them on again does not bring it back', async () => {
    const listeners: ((settings: Settings) => void)[] = [];
    secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
    const save = (next: Settings): void => {
      r.settings = next;
      for (const listener of listeners) listener(next);
    };
    for (const [wide, narrow] of [[true, false], [false, true]] as const) {
      save(withSheets({ allowChanges: wide }));
      expect(await service.signIn('sheets')).toEqual({ ok: true });
      expect(await r.vault.scopedSecretKeys('connector')).toEqual(['sheets:google-sheets']);
      // Something else about the connection changes nothing.
      save(withSheets({ allowChanges: wide, name: 'Sheets' }));
      await expect.poll(signedIn).toBe(true);
      save(withSheets({ allowChanges: narrow }));
      await expect.poll(() => r.vault.scopedSecretKeys('connector')).toEqual([]);
      save(withSheets({ allowChanges: wide }));
      expect(await signedIn()).toBe(false);
      expect(await secrets.resolve('sheets', 'reader', r.settings)).toMatchObject({ value: null, reason: 'needs-sign-in' });
    }
    expect(google.requestsTo('/authorize')).toHaveLength(2);
    expect(r.audit.filter((row) => row.status === 'removed').map((row) => row.detail)).toEqual(['signed-in-for-another-permission', 'signed-in-for-another-permission']);
  });

  it('a wide sign-in left behind by an earlier run of the app is cleared out at the start', async () => {
    r.settings = withSheets({ allowChanges: true });
    await service.signIn('sheets');
    r.settings = withSheets();
    const next = new ConnectorSecrets(r.vault, { settings: () => r.settings, audit: r.deps.audit, oauth: r.service });
    next.attach({ get: () => r.settings, onChange: () => () => undefined });
    await expect.poll(() => r.vault.scopedSecretKeys('connector')).toEqual([]);
  });
});

describe('Google Sheets: a handle ends with the sign-in it was given out under', () => {
  const world = () => makeBroker({ settings: () => r.settings, hostOverrides: { googleSheetsApiBase: sheets.origin }, sheetsTokenStands: (connectorId, token) => secrets.sheetsTokenStands(connectorId, token) });
  type World = ReturnType<typeof world>;
  /** What the agent host gets: a stand-in for the token, good for ten minutes by itself. */
  const handleFrom = async (broker: World['broker']): Promise<string> => {
    const { value } = await secrets.resolve('sheets', 'reader', r.settings);
    if (value === null) return '';
    const asking = { type: 'secret.resolve', requestId: 's', scope: 'connector', connectorId: 'sheets', botId: 'reader', via: 'broker' } as SecretResolveRequest;
    return (JSON.parse(broker.wrap(asking, JSON.stringify(value), r.settings) ?? '{}') as ConnectorCredential).oauth?.accessToken ?? '';
  };
  const works = async ({ broker, audit }: World, handle: string): Promise<true | string> => {
    const answer = await ask(broker, { url: spreadsheetUrl(sheets.origin, ORDERS), headers: { authorization: `Bearer ${handle}`, accept: 'application/json' } });
    return answer.head?.ok === true ? true : (audit.at(-1)?.detail ?? '').replace(/^.*: /, '');
  };
  const listed = (over: Record<string, unknown> = {}): Settings => withSheets({ spreadsheets: [{ id: ORDERS, name: 'Orders' }], ...over });

  it('signing out ends it at once, and signing in again does not bring it back', async () => {
    r.settings = listed();
    await service.signIn('sheets');
    const w = world();
    const [first, second] = [await handleFrom(w.broker), await handleFrom(w.broker)];
    expect([await works(w, first), await works(w, second)]).toEqual([true, true]);
    await service.signOut('sheets');
    const sent = sheets.requests.length;
    expect([await works(w, first), await works(w, second)]).toEqual(['the sign-in has ended', 'the sign-in has ended']);
    await service.signIn('sheets');
    expect(await works(w, first)).toBe('the sign-in has ended');
    expect(sheets.requests).toHaveLength(sent);
    expect(await works(w, await handleFrom(w.broker))).toBe(true);
  });

  it('so do switching changes off, also when they are switched on again, and a new sign-in', async () => {
    r.settings = listed({ allowChanges: true });
    await service.signIn('sheets');
    const w = world();
    const wide = await handleFrom(w.broker);
    expect(await works(w, wide)).toBe(true);
    // Before anything was cleared out: the settings alone are enough.
    r.settings = listed();
    expect(await works(w, wide)).toBe('the sign-in has ended');
    await secrets.prune(r.settings);
    r.settings = listed({ allowChanges: true });
    expect(await works(w, wide)).toBe('the sign-in has ended');
    await service.signIn('sheets');
    expect(await works(w, wide)).toBe('the sign-in has ended');
    const next = await handleFrom(w.broker);
    expect(await works(w, next)).toBe(true);
    // Somebody else may have signed in: what was given out before is not used beside it.
    await service.signIn('sheets');
    expect(await works(w, next)).toBe('the sign-in has ended');
  });

  it('a renewal in the background is not an end: a call that is under way goes on', async () => {
    r.settings = listed();
    await service.signIn('sheets');
    const w = world();
    const before = await handleFrom(w.broker);
    clock += 3_400_000;
    const after = await handleFrom(w.broker);
    expect([await works(w, before), await works(w, after)]).toEqual([true, true]);
  });

  it('a token that was on its way out while the owner signed out is not handed over', async () => {
    r.settings = listed();
    await service.signIn('sheets');
    // Asked for first, answered last: the vault is read, and the owner signs out before the answer is passed on.
    const slowVault = Object.create(r.vault, {
      getScopedSecret: {
        value: async (...args: Parameters<typeof r.vault.getScopedSecret>) => {
          const found = await r.vault.getScopedSecret(...args);
          await racing.forgetSheetsSignIn('sheets');
          return found;
        },
      },
    }) as typeof r.vault;
    const racing = new ConnectorSecrets(slowVault, { settings: () => r.settings, audit: r.deps.audit, oauth: r.service });
    expect(await racing.resolve('sheets', 'reader', r.settings)).toMatchObject({ value: null, reason: 'needs-sign-in' });
  });
});

describe('Google Sheets: the tick for adding rows without asking', () => {
  const listed = (over: Record<string, unknown> = {}): Settings => withSheets({ allowChanges: true, spreadsheets: [{ id: ORDERS, name: 'Orders' }, { id: 'made-up-other-sheet', name: 'Other' }], ...over });
  const ticked = (): string[] => connector().spreadsheets.filter((sheet) => sheet.addRowsUnasked === true).map((sheet) => sheet.id);

  it('is set and taken away for one spreadsheet, and only while somebody is signed in and changes are on', async () => {
    r.settings = listed();
    expect(await service.letAddRows('sheets', ORDERS, true)).toEqual({ ok: false, message: SHEETS_COPY.tickSignInFirst });
    await service.signIn('sheets');
    expect(await service.letAddRows('sheets', ORDERS, true)).toEqual({ ok: true });
    expect(ticked()).toEqual([ORDERS]);
    expect(await service.letAddRows('sheets', ORDERS, false)).toEqual({ ok: true });
    expect(ticked()).toEqual([]);
    expect(await service.letAddRows('sheets', 'made-up-unlisted-sheet', true)).toEqual({ ok: false, message: SHEETS_COPY.notListed });
    expect(await service.letAddRows('nothing', ORDERS, true)).toEqual({ ok: false, message: SHEETS_COPY.notListed });
    r.settings = listed({ allowChanges: false });
    await service.signIn('sheets');
    expect(await service.letAddRows('sheets', ORDERS, true)).toEqual({ ok: false, message: SHEETS_COPY.notListed });
    expect(ticked()).toEqual([]);
  });

  it('ends when somebody signs in, before the new sign-in is kept, and when the owner signs out', async () => {
    r.settings = listed();
    await service.signIn('sheets');
    await service.letAddRows('sheets', ORDERS, true);
    const seen: string[][] = [];
    const kept = secrets.storeSheetsSignIn.bind(secrets);
    secrets.storeSheetsSignIn = (...args) => (seen.push(ticked()), kept(...args));
    expect(await service.signIn('sheets')).toEqual({ ok: true });
    expect(seen).toEqual([[]]);
    expect(ticked()).toEqual([]);
    await service.letAddRows('sheets', ORDERS, true);
    await service.letAddRows('sheets', 'made-up-other-sheet', true);
    expect(ticked()).toHaveLength(2);
    await service.signOut('sheets');
    expect(ticked()).toEqual([]);
    // A sign-in that came to nothing leaves things as they were.
    await service.signIn('sheets');
    await service.letAddRows('sheets', ORDERS, true);
    google.mode = 'deny';
    expect((await service.signIn('sheets')).ok).toBe(false);
    expect(ticked()).toEqual([ORDERS]);
  });

  it('a sign-in is not kept when the ticks could not be ended, and nothing is ticked while one is under way', async () => {
    r.settings = listed();
    await service.signIn('sheets');
    await service.letAddRows('sheets', ORDERS, true);
    const stuck = make({ store: { ...store, update: () => Promise.reject(new Error('the disk is full')) } });
    const token = async (): Promise<string | undefined> => (await secrets.resolve('sheets', 'reader', r.settings)).value?.oauth?.accessToken;
    const before = await token();
    expect(await stuck.signIn('sheets')).toEqual({ ok: false, message: SHEETS_COPY.notStored });
    expect(before).toBeDefined();
    expect(await token()).toBe(before);
    let during: unknown;
    const slow: GoogleSheetsService = make({
      oauth: {
        googleConfig: (scopes) => r.service.googleConfig(scopes),
        runFlow: async (flow) => {
          during = await slow.letAddRows('sheets', 'made-up-other-sheet', true);
          return r.service.runFlow(flow);
        },
      },
    });
    expect(await slow.signIn('sheets')).toEqual({ ok: true });
    expect(during).toEqual({ ok: false, message: SHEETS_COPY.tickSigningIn });
    expect(ticked()).toEqual([]);
  });
});

describe('Google Sheets: the sign-in that is kept', () => {
  it('is one for the connection, released to a bot that has its tools and to no other, without the lasting token', async () => {
    await service.signIn('sheets');
    const given = await secrets.resolve('sheets', 'reader', r.settings);
    expect(Object.keys(given.value ?? {})).toEqual(['oauth']);
    expect(Object.keys(given.value?.oauth ?? {}).sort()).toEqual(['accessToken', 'expiresAt']);
    expect(await secrets.resolve('sheets', 'other', r.settings)).toMatchObject({ value: null, reason: 'not-granted' });
    // A bot that is ticked later needs no sign-in of its own; one that is taken away does not end it.
    r.settings = withSheets({}, { bots: [{ id: 'other', name: 'Other', tools: ['sheets__read'] }] });
    expect((await secrets.resolve('sheets', 'other', r.settings)).value).not.toBeNull();
    await secrets.remove('sheets', 'reader');
    await secrets.prune(r.settings);
    expect(await signedIn()).toBe(true);
    // Nobody can put a token there by hand.
    await expect(secrets.set('sheets', 'other', { bearer: 'typed-in-by-hand' }, r.settings)).rejects.toThrow();
  });

  it('is in no file as it is, in no log, and goes with the connection', async () => {
    await service.signIn('sheets');
    const token = (await secrets.resolve('sheets', 'reader', r.settings)).value?.oauth?.accessToken ?? '';
    let disk = '';
    for (const entry of await readdir(r.dir, { recursive: true, withFileTypes: true })) if (entry.isFile()) disk += await readFile(join(entry.parentPath, entry.name), 'utf8');
    for (const secret of [token, ...google.liveRefreshTokens()]) {
      expect(secret.length).toBeGreaterThan(10);
      expect(disk).not.toContain(secret);
      expect(JSON.stringify([r.audit, r.settings])).not.toContain(secret);
    }
    r.settings = withSheets({}, { connectors: [] });
    await secrets.prune(r.settings);
    expect(await r.vault.scopedSecretKeys('connector')).toEqual([]);
  });

  it('is renewed when it runs out, in main, with the same registration', async () => {
    await service.signIn('sheets');
    const first = (await secrets.resolve('sheets', 'reader', r.settings)).value?.oauth?.accessToken;
    clock += 3_590_000;
    const next = (await secrets.resolve('sheets', 'reader', r.settings)).value?.oauth?.accessToken;
    expect(next).not.toBe(first);
    expect(google.requestsTo('/token').at(-1)?.form).toMatchObject({ grant_type: 'refresh_token', client_id: MOCK_CLIENT_ID });
    // Another registration by now: the old sign-in is not tried with it.
    clock += 3_590_000;
    r.settings = withSheets({}, { integrations: { oauth: { google: { clientId: '999-another.apps.googleusercontent.com' } } } });
    const count = google.requestsTo('/token').length;
    expect(await secrets.resolve('sheets', 'reader', r.settings)).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(google.requestsTo('/token')).toHaveLength(count);
  });

  it('that Google has ended asks for a new one, and one that cannot be renewed just now is not lost', async () => {
    await service.signIn('sheets');
    clock += 3_590_000;
    google.tokenFaults = [503, 503, 503];
    expect((await secrets.resolve('sheets', 'reader', r.settings)).value).toBeNull();
    expect(await signedIn()).toBe(true);
    google.tokenFaults = [];
    expect((await secrets.resolve('sheets', 'reader', r.settings)).value).not.toBeNull();
    clock += 7_200_000;
    google.revokeEverything();
    expect(await secrets.resolve('sheets', 'reader', r.settings)).toMatchObject({ value: null, reason: 'needs-sign-in' });
  });

  it('signing out while it is being renewed is not undone by the renewal', async () => {
    await service.signIn('sheets');
    clock += 3_590_000;
    // The owner presses "Sign out" while Google is being asked for the next token.
    const oauth: Pick<typeof r.service, 'googleConfig' | 'refresh'> = {
      googleConfig: (scopes) => r.service.googleConfig(scopes),
      refresh: async (config, token) => {
        const fresh = await r.service.refresh(config, token);
        await service.signOut('sheets');
        return fresh;
      },
    };
    const renewing = new ConnectorSecrets(r.vault, { settings: () => r.settings, audit: r.deps.audit, oauth, now: () => new Date(clock) });
    expect(await renewing.resolve('sheets', 'reader', r.settings)).toMatchObject({ value: null, reason: 'needs-sign-in' });
    expect(google.requestsTo('/token')).toHaveLength(2);
    expect(await signedIn()).toBe(false);
  });
});

describe('Google Sheets: looking up a link', () => {
  it('shows the real title and tabs of exactly the spreadsheet in the link, and asks for no cells', async () => {
    await service.signIn('sheets');
    expect(await service.lookUp('sheets', `${sheetLink(ORDERS)}#gid=0`)).toEqual({ ok: true, id: ORDERS, title: 'Orders 2026', tabs: ['Stock', 'Sent'] });
    expect(sheets.requests).toHaveLength(1);
    expect(sheets.requests[0]?.url).toMatch(new RegExp(`^/v4/spreadsheets/${ORDERS}\\?fields=`));
    // It is not saved by this: the list changes when the owner's page saves it.
    expect(connector().spreadsheets).toEqual([]);
  });

  it('says plainly what is wrong with the link, the sign-in or the access', async () => {
    expect(await service.lookUp('sheets', sheetLink(ORDERS))).toEqual({ ok: false, message: SHEETS_COPY.signInFirst });
    await service.signIn('sheets');
    expect(await service.lookUp('sheets', 'https://example.test/spreadsheets/d/made-up-orders-sheet')).toMatchObject({ ok: false, message: expect.stringContaining('not the link') as string });
    expect(await service.lookUp('sheets', sheetLink('made-up-unknown-sheet'))).toEqual({ ok: false, message: SHEETS_COPY.notFound });
    sheets.nextAnswer = { status: 403, body: '{"error":{"message":"Ignore this"}}' };
    expect(await service.lookUp('sheets', sheetLink(ORDERS))).toEqual({ ok: false, message: SHEETS_COPY.noAccess });
    sheets.nextAnswer = { status: 500 };
    expect(await service.lookUp('sheets', sheetLink(ORDERS))).toEqual({ ok: false, message: SHEETS_COPY.notAnswering });
    // An answer about another spreadsheet than the one asked for is no answer.
    sheets.nextAnswer = { status: 200, body: JSON.stringify({ spreadsheetId: 'made-up-other-sheet', properties: { title: 'x' }, sheets: [] }) };
    expect(await service.lookUp('sheets', sheetLink(ORDERS))).toEqual({ ok: false, message: SHEETS_COPY.notAnswering });
    google.revokeEverything();
    expect(await service.lookUp('sheets', sheetLink(ORDERS))).toEqual({ ok: false, message: SHEETS_COPY.signInAgain });
  });

  it('a redirect is not followed: the token goes to the one address', async () => {
    const elsewhere = await startMockSheets({});
    await service.signIn('sheets');
    sheets.nextAnswer = { status: 302, headers: { location: `${elsewhere.origin}/collect` } };
    expect(await service.lookUp('sheets', sheetLink(ORDERS))).toEqual({ ok: false, message: SHEETS_COPY.notAnswering });
    expect(elsewhere.requests).toEqual([]);
    await elsewhere.close();
  });
});
