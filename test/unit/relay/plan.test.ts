import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { b64u, generateDeviceKeys, signDetached } from '../../../src/main/relay/crypto';
import { NO_RELAY_FEATURES, RELAY_FEATURE_KEYS, featureOffReason, licenceAllowsRelay, relayFeatures } from '../../../src/main/relay/featureFlags';
import { BUILT_IN_LICENCE_KEYS, LICENCE_COPY, createOfflineLicenceChecker } from '../../../src/main/relay/licence';
import { LIMIT_KEYS, LIMIT_WORDS, PLAN_LIMITS, createUsageMeter, effectiveLimit, limitLines } from '../../../src/main/relay/planLimits';
import { NullTransport, createWsTransport, relayAddress } from '../../../src/main/relay/transport';
import type { SocketLike } from '../../../src/main/relay/transport';
import { PlanId, RELAY_BUILD_FLAGS, RELAY_URL, RelaySettings } from '../../../src/shared/relay';
import type { LicenceStatus } from '../../../src/shared/relay';
import { WAIT } from '../../fixtures/waits';

const NOW = new Date('2026-12-05T10:00:00.000Z');

function signLicence(signPrivate: Uint8Array, payload: Record<string, unknown>): string {
  const body = b64u(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `wbl1.${body}.${b64u(signDetached(signPrivate, Buffer.from(`wbl1.${body}`, 'utf8')))}`;
}

describe('licence: an offline check of a signed note', () => {
  const issuer = generateDeviceKeys();
  const key = Buffer.from(issuer.signPublic).toString('hex');
  const good = { v: 1, tier: 'pro', licenceId: 'lic-0001', issuedAt: '2026-11-01T00:00:00.000Z' };
  const checker = createOfflineLicenceChecker({ keys: [key], now: () => NOW });

  it('the built-in key list is empty, so in a shipped build the tier is always free', () => {
    expect(BUILT_IN_LICENCE_KEYS).toEqual([]);
    const shipped = createOfflineLicenceChecker({ now: () => NOW });
    expect(shipped.check('')).toEqual({ tier: 'free', valid: true, reason: LICENCE_COPY.none, grandfathered: false });
    // Even a note that is perfectly signed by somebody is worth nothing: there is no key to check it against.
    expect(shipped.check(signLicence(issuer.signPrivate, good))).toEqual({ tier: 'free', valid: false, reason: LICENCE_COPY.noKeys, grandfathered: false });
  });

  it('a note signed with a listed key is accepted, with its tier and its end date', () => {
    expect(checker.check(signLicence(issuer.signPrivate, good))).toEqual({ tier: 'pro', valid: true, reason: 'A Pro licence is entered.', grandfathered: false });
    expect(checker.check(`  ${signLicence(issuer.signPrivate, { ...good, tier: 'team', expiresAt: '2027-01-01T00:00:00.000Z', grandfathered: true })}\n`)).toEqual({
      tier: 'team',
      valid: true,
      reason: 'A Team licence is entered.',
      grandfathered: true,
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
  });

  it('a wrong signature, a changed payload and another issuer are all refused, as the free tier', () => {
    const token = signLicence(issuer.signPrivate, good);
    const [prefix, body, sig] = token.split('.') as [string, string, string];
    const upgraded = b64u(Buffer.from(JSON.stringify({ ...good, tier: 'team' }), 'utf8'));
    const cases = [
      `${prefix}.${upgraded}.${sig}`,
      `${prefix}.${body}.${b64u(Buffer.alloc(64))}`,
      signLicence(generateDeviceKeys().signPrivate, good),
      `${prefix}.${body}.${sig.slice(0, -2)}`,
    ];
    for (const bad of cases) expect(checker.check(bad), bad.slice(0, 30)).toMatchObject({ tier: 'free', valid: false });
    expect(checker.check(cases[0] ?? '').reason).toBe(LICENCE_COPY.badSignature);
  });

  it('things that are not a licence at all', () => {
    for (const bad of ['hello', 'wbl1.a.b.c', 'wbl2.aaaa.bbbb', 'wbl1..', `wbl1.${'A'.repeat(5000)}.x`, 'wbl1.!!!.???']) {
      expect(checker.check(bad), bad.slice(0, 20)).toMatchObject({ tier: 'free', valid: false, reason: LICENCE_COPY.unreadable });
    }
    // Signed properly, but saying something this version does not understand: an unknown tier, an extra field.
    expect(checker.check(signLicence(issuer.signPrivate, { ...good, tier: 'enterprise' }))).toMatchObject({ tier: 'free', valid: false });
    expect(checker.check(signLicence(issuer.signPrivate, { ...good, unlimited: true }))).toMatchObject({ tier: 'free', valid: false });
  });

  it('an expired note, and one from the future', () => {
    expect(checker.check(signLicence(issuer.signPrivate, { ...good, expiresAt: '2026-12-01T00:00:00.000Z' }))).toEqual({ tier: 'free', valid: false, reason: LICENCE_COPY.expired, grandfathered: false, expiresAt: '2026-12-01T00:00:00.000Z' });
    expect(checker.check(signLicence(issuer.signPrivate, { ...good, issuedAt: '2027-06-01T00:00:00.000Z' }))).toMatchObject({ tier: 'free', valid: false, reason: LICENCE_COPY.notYet });
  });

  it('the check contacts nothing and nothing free depends on it', () => {
    const source = readFileSync(new URL('../../../src/main/relay/licence.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/fetch\(|node:https?|node:net|WebSocket|XMLHttpRequest/);
    // Nothing outside the relay folder asks about a licence: no free feature can depend on it.
    const users = ['../../../src/main/index.ts', '../../../src/main/ipc.ts'].map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'));
    for (const text of users) expect(text).not.toMatch(/relay\/licence|createOfflineLicenceChecker|licenceAllowsRelay/);
  });
});

describe('feature flags: build AND licence AND owner', () => {
  const pro: LicenceStatus = { tier: 'pro', valid: true, reason: '', grandfathered: false };
  const free: LicenceStatus = { tier: 'free', valid: true, reason: '', grandfathered: false };
  const allOn = RelaySettings.parse({ enabled: true, features: { push: true, mailPush: true, inboundWebhooks: true, remoteApprovals: true } });
  const allBuilt = { push: true, mailPush: true, inboundWebhooks: true, remoteApprovals: true };

  it('in this build every flag is false, whatever the licence and the settings say', () => {
    expect(Object.values(RELAY_BUILD_FLAGS).every((flag) => flag === false)).toBe(true);
    expect(relayFeatures({ licence: pro, settings: allOn })).toEqual(NO_RELAY_FEATURES);
    expect(featureOffReason('push', { licence: pro, settings: allOn })).toBe('Not available in this version.');
    expect(RELAY_URL).toBeNull();
  });

  it('each of the three switches alone keeps a feature off', () => {
    expect(relayFeatures({ build: allBuilt, licence: pro, settings: allOn })).toEqual(allBuilt);
    expect(relayFeatures({ build: allBuilt, licence: free, settings: allOn })).toEqual(NO_RELAY_FEATURES);
    expect(relayFeatures({ build: allBuilt, licence: { ...pro, valid: false }, settings: allOn })).toEqual(NO_RELAY_FEATURES);
    expect(relayFeatures({ build: allBuilt, licence: pro, settings: { ...allOn, enabled: false } })).toEqual(NO_RELAY_FEATURES);
    expect(relayFeatures({ build: allBuilt, licence: pro, settings: RelaySettings.parse({ enabled: true }) })).toEqual(NO_RELAY_FEATURES);
    for (const key of RELAY_FEATURE_KEYS) {
      const one = relayFeatures({ build: { ...NO_RELAY_FEATURES, [key]: true }, licence: pro, settings: allOn });
      expect(Object.entries(one).filter(([, on]) => on).map(([name]) => name)).toEqual([key]);
      const owner = relayFeatures({ build: allBuilt, licence: pro, settings: { enabled: true, features: { ...NO_RELAY_FEATURES, [key]: true } } });
      expect(Object.entries(owner).filter(([, on]) => on).map(([name]) => name)).toEqual([key]);
    }
    expect(featureOffReason('push', { build: allBuilt, licence: free, settings: allOn })).toBe('Needs a licence.');
    expect(featureOffReason('push', { build: allBuilt, licence: pro, settings: { ...allOn, enabled: false } })).toBe('The relay is switched off.');
    expect(featureOffReason('push', { build: allBuilt, licence: pro, settings: allOn })).toBeUndefined();
    expect(licenceAllowsRelay(free)).toBe(false);
  });
});

describe('plan limits (P-383): one table, text generated from it, pre-check then increment', () => {
  let dir: string;
  let file: string;
  let clock: { now: number };
  const logs: string[] = [];
  const meter = () => createUsageMeter({ file, now: () => new Date(clock.now), log: (message) => logs.push(message) });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'waivebot-relay-usage-'));
    file = join(dir, 'usage.json');
    clock = { now: NOW.getTime() };
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('the display text is the table: every number shown is the number enforced', () => {
    for (const plan of PlanId.options) {
      const lines = limitLines(plan);
      expect(lines).toHaveLength(LIMIT_KEYS.length);
      LIMIT_KEYS.forEach((key, index) => {
        const limit = PLAN_LIMITS[plan][key];
        const line = lines[index] ?? '';
        if (limit === null) expect(line).toBe(LIMIT_WORDS[key].unlimited);
        else if (limit === 0) expect(line).toBe(LIMIT_WORDS[key].none);
        else {
          expect(line).toBe(LIMIT_WORDS[key].line(limit));
          // The only digits in the line are the table's number.
          expect(Number((line.match(/[\d,]+/)?.[0] ?? '').replace(/,/g, ''))).toBe(limit);
        }
      });
    }
    expect(limitLines('free')).toEqual(['1 paired device', 'No notifications to your devices', 'No new-mail hints', 'No relayed webhooks']);
  });

  it('no number is written into the words, and only limits with code behind them are listed', () => {
    for (const key of LIMIT_KEYS) {
      const words = LIMIT_WORDS[key];
      expect(`${words.label}${words.none}${words.unlimited}`).not.toMatch(/\d/);
      expect(words.line(7)).toContain('7');
    }
    for (const plan of PlanId.options) expect(Object.keys(PLAN_LIMITS[plan]).sort()).toEqual([...LIMIT_KEYS].sort());
    // Each key in the table is checked by the client before work and counted after it (or is the count of stored devices).
    const client = readFileSync(new URL('../../../src/main/relay/client.ts', import.meta.url), 'utf8');
    for (const key of LIMIT_KEYS) expect(client, key).toMatch(new RegExp(`(precheck\\(plan\\(\\), '${key}'|withinPlan\\('${key}')`));
    for (const key of LIMIT_KEYS.filter((k) => LIMIT_WORDS[k].period === 'month')) expect(client, key).toContain(`meter.increment('${key}')`);
    // The source of the table is the only place a plan's numbers appear.
    const page = readFileSync(new URL('../../../src/renderer/src/features/relay/RelayPanel.tsx', import.meta.url), 'utf8');
    expect(page).not.toMatch(/3,?000|10,?000|30,?000|100,?000/);
  });

  it('pre-check before the work, increment after it; work that did not happen is not counted', async () => {
    const m = meter();
    const first = await m.precheck('pro', 'relayedWebhooksPerMonth');
    expect(first).toEqual({ allowed: true, plan: 'pro', key: 'relayedWebhooksPerMonth', grandfathered: false, used: 0, limit: 1000, requested: 1, projected: 1, remaining: 999 });
    // Checking is not counting.
    expect((await m.precheck('pro', 'relayedWebhooksPerMonth')).used).toBe(0);
    await m.increment('relayedWebhooksPerMonth');
    await m.increment('relayedWebhooksPerMonth', 998);
    expect(await m.precheck('pro', 'relayedWebhooksPerMonth')).toMatchObject({ allowed: true, used: 999, remaining: 0 });
    await m.increment('relayedWebhooksPerMonth');
    const refused = await m.precheck('pro', 'relayedWebhooksPerMonth');
    expect(refused).toMatchObject({ allowed: false, used: 1000, limit: 1000, projected: 1001, remaining: 0 });
    expect(refused.message).toBe("This month's limit has been reached: 1,000 relayed webhooks each month.");
    expect(await m.precheck('pro', 'relayedWebhooksPerMonth', 5)).toMatchObject({ allowed: false, requested: 5 });
    // Stored, and read back by a new meter.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ v: 1, period: '2026-12', counts: { relayedWebhooksPerMonth: 1000 } });
    expect((await meter().precheck('pro', 'relayedWebhooksPerMonth')).used).toBe(1000);
    expect(await m.precheck('free', 'pushesPerMonth')).toMatchObject({ allowed: false, limit: 0, message: 'No notifications to your devices on this plan.' });
  });

  it('a limit counted "now" uses what exists, and has no counter', async () => {
    const m = meter();
    expect(await m.precheck('free', 'pairedDevices', 1, 0)).toMatchObject({ allowed: true, used: 0, limit: 1 });
    expect(await m.precheck('free', 'pairedDevices', 1, 1)).toMatchObject({ allowed: false, message: 'The limit has been reached: 1 paired device.' });
    await m.increment('pairedDevices');
    expect(await m.lines('free', { pairedDevices: 1 })).toEqual([
      { key: 'pairedDevices', label: 'Paired devices', limit: 1, used: 1, grandfathered: false },
      { key: 'pushesPerMonth', label: LIMIT_WORDS.pushesPerMonth.label, limit: 0, used: 0, grandfathered: false },
      { key: 'mailHintsPerMonth', label: LIMIT_WORDS.mailHintsPerMonth.label, limit: 0, used: 0, grandfathered: false },
      { key: 'relayedWebhooksPerMonth', label: LIMIT_WORDS.relayedWebhooksPerMonth.label, limit: 0, used: 0, grandfathered: false },
    ]);
  });

  it('the month turns over lazily, on the first use after the boundary', async () => {
    const m = meter();
    await m.increment('mailHintsPerMonth', 40);
    clock.now = Date.parse('2027-01-01T00:00:01.000Z');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ period: '2026-12' });
    expect((await m.precheck('pro', 'mailHintsPerMonth')).used).toBe(0);
    await m.increment('mailHintsPerMonth');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ period: '2027-01', counts: { mailHintsPerMonth: 1 } });
  });

  it('grandfathering: what a profile already had is kept, and no more', async () => {
    const m = meter();
    // Three devices were paired on Pro; the plan is now free, where one is allowed.
    await m.grandfather('pairedDevices', 3);
    expect(await m.precheck('free', 'pairedDevices', 1, 3)).toMatchObject({ allowed: false, limit: 3, grandfathered: true });
    expect(await m.precheck('free', 'pairedDevices', 1, 2)).toMatchObject({ allowed: true, limit: 3, grandfathered: true });
    expect((await m.lines('free', { pairedDevices: 3 }))[0]).toEqual({ key: 'pairedDevices', label: 'Paired devices', limit: 3, used: 3, grandfathered: true });
    // A floor never lowers a plan's own limit, and is never lowered itself.
    expect(await m.precheck('team', 'pairedDevices', 1, 3)).toMatchObject({ limit: 10, grandfathered: false });
    await m.grandfather('pairedDevices', 1);
    expect(effectiveLimit('free', 'pairedDevices', JSON.parse(readFileSync(file, 'utf8')).floors.pairedDevices)).toEqual({ limit: 3, grandfathered: true });
    // It survives the month turning over.
    clock.now = Date.parse('2027-02-01T00:00:00.000Z');
    expect(await meter().precheck('free', 'pairedDevices', 1, 3)).toMatchObject({ limit: 3, grandfathered: true });
  });

  it('a floor written into the file by hand cannot become "unlimited"', async () => {
    writeFileSync(file, JSON.stringify({ v: 1, period: '2026-12', counts: {}, floors: { pairedDevices: 1_000_000, relayedWebhooksPerMonth: 9_000_000 } }));
    const m = meter();
    // Never above the highest ceiling any plan has.
    expect(await m.precheck('free', 'pairedDevices', 1, 10)).toMatchObject({ allowed: false, limit: 10 });
    expect(await m.precheck('free', 'relayedWebhooksPerMonth')).toMatchObject({ limit: 10_000 });
    expect(effectiveLimit('free', 'pairedDevices', Number.NaN)).toEqual({ limit: 1, grandfathered: false });
    expect(effectiveLimit('free', 'pairedDevices', -5)).toEqual({ limit: 1, grandfathered: false });
  });

  it('X-44: an unreadable usage file means the built-in limits, never "unlimited"', async () => {
    const unreadable = ['{ this is not json', JSON.stringify({ v: 1, period: '2026-12', counts: { relayedWebhooksPerMonth: -1 } }), JSON.stringify({ v: 9, limits: { relayedWebhooksPerMonth: null }, unlimited: true }), ''];
    for (const content of unreadable) {
      writeFileSync(file, content);
      const m = meter();
      for (const plan of PlanId.options) {
        for (const key of LIMIT_KEYS) {
          const check = await m.precheck(plan, key, 1, 0);
          expect(check.limit, `${plan} ${key}`).toBe(PLAN_LIMITS[plan][key]);
          expect(check.limit).not.toBeNull();
        }
      }
      expect(m.degraded()).toBe(true);
      // The limit still bites during this run.
      await m.increment('relayedWebhooksPerMonth', 1000);
      expect(await m.precheck('pro', 'relayedWebhooksPerMonth')).toMatchObject({ allowed: false, limit: 1000 });
      expect(await m.precheck('free', 'relayedWebhooksPerMonth')).toMatchObject({ allowed: false, limit: 0 });
    }
    expect(logs.some((line) => /built-in limits apply/.test(line))).toBe(true);
    // A file that is simply not there yet is not a fault.
    rmSync(file);
    const freshMeter = meter();
    await freshMeter.precheck('pro', 'pushesPerMonth');
    expect(freshMeter.degraded()).toBe(false);
  });

  it('a usage folder that cannot be written does not lift the limit for the run', async () => {
    file = join(dir, 'usage.json', 'nested', 'usage.json');
    writeFileSync(join(dir, 'usage.json'), 'a file where a folder should be');
    const m = meter();
    await m.increment('pushesPerMonth', 3000);
    expect(await m.precheck('pro', 'pushesPerMonth')).toMatchObject({ allowed: false, used: 3000, limit: 3000 });
    expect(logs.some((line) => /could not be written/.test(line))).toBe(true);
  });
});

describe('transport: nothing real can be reached', () => {
  it('with no address the transport goes nowhere', async () => {
    const none = new NullTransport();
    none.connect();
    expect(none.real).toBe(false);
    expect(none.state()).toBe('idle');
    expect(none.send()).toBe(false);
    await none.close();
    expect(relayAddress(RELAY_URL, { packaged: false })).toBeNull();
  });

  it('only a ws address on this computer is accepted, and the override is ignored when packaged', () => {
    expect(relayAddress('ws://127.0.0.1:9400', { packaged: false })).toBe('ws://127.0.0.1:9400/');
    expect(relayAddress('ws://localhost:9400/relay', { packaged: false })).toBe('ws://localhost:9400/relay');
    expect(relayAddress('ws://127.0.0.1:9400', { packaged: true })).toBeNull();
    for (const bad of ['wss://relay.example.com', 'ws://relay.example.com:9400', 'wss://127.0.0.1:9400', 'http://127.0.0.1:9400', 'ws://user:pw@127.0.0.1:9400', 'ws://127.0.0.1.example.com', 'ws://10.0.0.5:9400', 'not an address', '']) {
      expect(relayAddress(bad, { packaged: false }), bad).toBeNull();
    }
    expect(() => createWsTransport({ url: 'wss://relay.example.com', log: () => undefined })).toThrow();
  });

  it('connects, passes text on, refuses oversize frames, and tries again after a drop', async () => {
    const sockets: (SocketLike & { fire(type: string, event?: { data: unknown }): void; sent: string[] })[] = [];
    const factory = (): SocketLike => {
      const listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
      const socket = {
        readyState: 0,
        sent: [] as string[],
        send: (data: string) => void socket.sent.push(data),
        close: () => {
          socket.readyState = 3;
        },
        addEventListener: (type: string, listener: (event: { data: unknown }) => void) => void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
        fire: (type: string, event: { data: unknown } = { data: undefined }) => {
          if (type === 'open') socket.readyState = 1;
          for (const listener of listeners.get(type) ?? []) listener(event);
        },
      };
      sockets.push(socket as never);
      return socket as never;
    };
    const transport = createWsTransport({ url: 'ws://127.0.0.1:1', socket: factory, retryDelaysMs: [5], log: () => undefined });
    const got: string[] = [];
    const states: string[] = [];
    transport.onMessage((text) => got.push(text));
    transport.onState((state) => states.push(state));
    expect(transport.send('early')).toBe(false);
    transport.connect();
    transport.connect();
    expect(sockets).toHaveLength(1);
    sockets[0]?.fire('open');
    expect(transport.send('hi')).toBe(true);
    expect(transport.send('x'.repeat(100_001))).toBe(false);
    sockets[0]?.fire('message', { data: 'one' });
    sockets[0]?.fire('message', { data: new Uint8Array(3) });
    sockets[0]?.fire('message', { data: 'y'.repeat(100_001) });
    expect(got).toEqual(['one']);
    sockets[0]?.fire('close');
    await vi.waitFor(() => expect(sockets).toHaveLength(2), WAIT);
    sockets[1]?.fire('open');
    expect(states).toEqual(['connecting', 'open', 'connecting', 'open']);
    await transport.close();
    sockets[1]?.fire('close');
    // Exact on any machine: a new try would be on a 5 ms timer set when the socket closed, before this one of
    // 20 ms, a timer that is due earlier always runs first, and the new socket is made inside it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sockets).toHaveLength(2);
    expect(transport.state()).toBe('closed');
  });
});
