/**
 * QuickBooks sign-ins, in whatever order things happen. The owner signs in,
 * signs out and changes the books, one after another or all at once;
 * bots ask for a token at any moment; Intuit takes a while to answer and
 * gives a new refresh token or the same one; the vault now and then takes
 * nothing. Whatever comes of it, the page and the bots have to agree on who
 * is signed in, and Intuit has to know it too.
 *
 * The orders come from a number, so a round that goes wrong can be repeated.
 */
import { expect, it } from 'vitest';
import { ConnectorSecrets } from '../../../src/main/connectorSecrets';
import { createQuickbooksService, quickbooksSignInConfig } from '../../../src/main/quickbooksService';
import { connectorOAuthClientBinding } from '../../../src/main/secretBinding';
import type { Settings } from '../../../src/shared/settings';
import { madeUpCompany, MOCK_QB_CLIENT_ID, MOCK_QB_CLIENT_SECRET, startMockQuickbooks } from '../../fixtures/mockQuickbooks';
import { rig, settingsWith } from '../oauth/helpers';

const COMPANIES = ['9130350000000001', '9130350000000002'] as const;
const IDS = ['quickbooks', 'second'] as const;
type Id = (typeof IDS)[number];
const HOUR = 3_600_000;
const STEPS = 7;

const settings = (books = 'test', ids: readonly Id[] = IDS): Settings =>
  settingsWith({
    connectors: ids.map((id) => ({ kind: 'quickbooks', id, name: id, clientId: MOCK_QB_CLIENT_ID, books })),
    bots: [{ id: 'reader', name: 'Reader', tools: IDS.map((id) => `${id}__open`) }],
  });
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function round(seed: number, faults: boolean, impatient: boolean): Promise<string[]> {
  let state = seed * 7919 + 13;
  const pick = (n: number): number => {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (state >> 8) % n;
  };
  let clock = Date.now();
  let full = false;
  const wrong: string[] = [];
  const log: string[] = [];

  const intuit = await startMockQuickbooks({ [COMPANIES[0]]: madeUpCompany(), [COMPANIES[1]]: madeUpCompany('Somebody Else') });
  const overrides = { endpoints: { quickbooks: intuit.endpoints }, browser: 'fetch' as const };
  const r = await rig(null, { settings: settings(), overrides, timeouts: { callbackMs: 5000 }, now: () => new Date(clock) });
  const secrets = new ConnectorSecrets(r.vault, {
    settings: () => r.settings,
    oauth: r.service,
    quickbooksConfig: (entry, secret) => quickbooksSignInConfig(entry, secret, overrides),
    quickbooksRevoke: (config, token) => r.service.revokeAt(intuit.endpoints.revokeUrl, config, token),
    now: () => new Date(clock),
  });
  const service = createQuickbooksService({ store: { get: () => r.settings }, secrets, oauth: r.service, vault: r.vault, fetch: (input, init) => fetch(input, init), overrides, apiBase: intuit.origin, audit: r.deps.audit, requestMs: 2000 });
  for (const id of IDS) await r.vault.setScopedSecret('connectoroauth', id, MOCK_QB_CLIENT_SECRET, connectorOAuthClientBinding(r.settings, id) ?? '');
  const listeners: ((next: Settings) => void)[] = [];
  secrets.attach({ get: () => r.settings, onChange: (cb) => (listeners.push(cb), () => undefined) });
  const change = (next: Settings): void => {
    r.settings = next;
    listeners.forEach((listener) => listener(next));
  };
  const write = r.vault.setScopedSecret.bind(r.vault);
  r.vault.setScopedSecret = async (...args) => {
    if (full && args[0] === 'connector') throw new Error('disk full');
    const written = write(...args);
    if (pick(3) === 0) await wait(pick(8));
    return written;
  };
  intuit.duringRefresh = () => wait(pick(40));

  const asked: Promise<unknown>[] = [];
  const bots = (): void => {
    for (let n = pick(3); n > 0; n -= 1) asked.push(secrets.resolve(IDS[pick(2)] ?? 'second', 'reader', r.settings));
  };
  const companyOf = async (id: Id): Promise<string | null> => {
    const status = await service.status(id);
    return status.signedIn ? status.company.id : null;
  };

  /** What an impatient owner does while a sign-in or a sign-out is still under way. */
  const meanwhile = async (id: Id): Promise<void> => {
    if (!impatient) return;
    await wait(pick(25));
    const what = pick(3);
    if (what === 0) {
      service.cancel(id);
      log.push(`cancel ${id}`);
    } else if (what === 1) {
      change(settings('test', IDS.filter((entry) => entry !== IDS[pick(2)])));
      await wait(pick(25));
      change(settings());
      log.push('changed and changed back meanwhile');
    }
  };

  for (let step = 0; step < STEPS; step += 1) {
    intuit.rotates = pick(2) === 0;
    full = faults && pick(4) === 0;
    if (pick(2) === 0) clock += HOUR;
    bots();
    if (pick(2) === 0) await wait(pick(15));
    const id = IDS[pick(2)] ?? 'second';
    const what = pick(10);
    if (what < 5) {
      const company = COMPANIES[pick(2)] ?? COMPANIES[0];
      intuit.chosen = company;
      const before = intuit.landed.length;
      const done = service.signIn(id);
      await expect.poll(() => intuit.landed.length, { interval: 2 }).toBe(before + 1);
      service.paste(id, intuit.landed.at(-1) ?? '');
      const also = meanwhile(id);
      const { ok } = await done;
      log.push(`sign in ${id} to ${company.slice(-1)}: ${String(ok)}`);
      await also;
      if (!impatient && ok && (await companyOf(id)) !== company) wrong.push('it says signed in, and the page says otherwise');
    } else if (what < 8) {
      const was = await companyOf(id);
      const also = meanwhile(id);
      const out = await service.signOut(id);
      log.push(`sign out ${id}: ${out.atIntuit ?? 'failed'}`);
      await also;
      if (impatient) continue;
      if (out.ok && (await companyOf(id)) !== null) wrong.push('signed out, and still signed in');
      if (out.atIntuit === 'still-used' && was !== null && (await companyOf(id === 'second' ? 'quickbooks' : 'second')) !== was) wrong.push('it says another connection needs it, and none does');
      if (out.ok && (await secrets.resolve(id, 'reader', r.settings)).value !== null) wrong.push('a token after signing out');
    } else if (what === 8) {
      change(pick(2) === 0 ? settings('real') : settings('test', IDS.filter((entry) => entry !== id)));
      if (pick(2) === 0) await wait(pick(10));
      change(settings());
      log.push('changed and changed back');
    } else {
      await wait(pick(20));
    }
    bots();
  }
  full = false;
  await Promise.all(asked);
  // Whoever still has something to do has had a turn when this one comes. After a change the vault is looked through first.
  await wait(20);
  (await secrets.quickbooksTurn()).release();

  const kept = new Set<string>();
  for (const id of IDS) {
    const says = await companyOf(id);
    clock += HOUR + 31_000;
    const got = (await secrets.resolve(id, 'reader', r.settings)).value?.oauth?.company ?? null;
    if (says !== null) kept.add(says);
    if (says !== got) wrong.push(`${id}: the page says ${says ?? 'signed out'}, a bot gets ${got ?? 'nothing'}`);
  }
  if (kept.size === 0 && intuit.liveRefreshTokens().length > 0) wrong.push('nobody is signed in here, and Intuit still has a sign-in');
  await r.cleanup();
  await intuit.close();
  return wrong.length === 0 ? [] : [`${String(seed)}: ${wrong.join('; ')} (${log.join(', ')})`];
}

it.each([
  ['nothing fails', false, false],
  ['the vault takes nothing now and then', true, false],
  ['the owner does not wait for one thing to end before the next', false, true],
])('in whatever order it happens, the page, the bots and Intuit agree on who is signed in: %s', { timeout: 60_000 }, async (_name, faults, impatient) => {
  const wrong: string[] = [];
  for (let first = 1; first <= 64; first += 8) wrong.push(...(await Promise.all(Array.from({ length: 8 }, (_, i) => round(first + i, faults, impatient)))).flat());
  expect(wrong).toEqual([]);
});
