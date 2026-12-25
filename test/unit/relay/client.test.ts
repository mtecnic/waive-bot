import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuditInput } from '../../../src/shared/audit';
import { RELAY_COPY, createRelayClient } from '../../../src/main/relay/client';
import type { RelayClientDeps, RelayClientInternals } from '../../../src/main/relay/client';
import { b64u, generateDeviceKeys, signDetached } from '../../../src/main/relay/crypto';
import { sealEnvelope } from '../../../src/main/relay/protocol';
import { relayBinding } from '../../../src/main/secretBinding';
import { relayTestSwitches } from '../../../src/main/testOverrides';
import type { RelayedWebhook } from '../../../src/main/webhooks/server';
import { RELAY_URL } from '../../../src/shared/relay';
import type { RelayStatus } from '../../../src/shared/relay';
import { Settings } from '../../../src/shared/settings';
import { startMockRelay } from '../../fixtures/mockRelay';
import type { MockRelay } from '../../fixtures/mockRelay';
import { WAIT_MS, quiet } from '../../fixtures/waits';

const issuer = generateDeviceKeys();
const LICENCE_KEY = Buffer.from(issuer.signPublic).toString('hex');
function licence(tier: 'pro' | 'team' = 'pro', extra: Record<string, unknown> = {}): string {
  const body = b64u(Buffer.from(JSON.stringify({ v: 1, tier, licenceId: 'lic-test', issuedAt: '2026-11-01T00:00:00.000Z', ...extra }), 'utf8'));
  return `wbl1.${body}.${b64u(signDetached(issuer.signPrivate, Buffer.from(`wbl1.${body}`, 'utf8')))}`;
}

const ALL_BUILT = { push: true, mailPush: true, inboundWebhooks: true, remoteApprovals: true };
const ALL_ON = { enabled: true, features: { push: true, mailPush: true, inboundWebhooks: true, remoteApprovals: true } };

/** A vault that behaves like the real one where it matters here: a value comes back only for the binding it was saved with. */
function fakeVault(available = true) {
  const store = new Map<string, { value: string; binding: string }>();
  const writes: string[] = [];
  return {
    store,
    writes,
    available: () => Promise.resolve(available),
    setScopedSecret: (ns: string, key: string, value: string, binding: string) => {
      if (!available) return Promise.reject(new Error('no vault'));
      store.set(`${ns}:${key}`, { value, binding });
      writes.push(`${ns}:${key}`);
      return Promise.resolve();
    },
    getScopedSecret: (ns: string, key: string, binding: string) => {
      const entry = store.get(`${ns}:${key}`);
      return Promise.resolve(entry !== undefined && entry.binding === binding ? entry.value : null);
    },
    hasScopedSecret: (ns: string, key: string) => Promise.resolve(store.has(`${ns}:${key}`)),
    deleteScopedSecret: (ns: string, key: string) => {
      store.delete(`${ns}:${key}`);
      return Promise.resolve();
    },
    scopedSecretKeys: (ns: string) => Promise.resolve([...store.keys()].filter((key) => key.startsWith(`${ns}:`)).map((key) => key.slice(ns.length + 1))),
  };
}

interface Rig {
  client: RelayClientInternals;
  vault: ReturnType<typeof fakeVault>;
  statuses: RelayStatus[];
  audits: AuditInput[];
  hints: string[];
  webhooks: RelayedWebhook[];
  setSettings(relay: unknown): void;
  clock: { now: number };
}

let dir: string;
let relay: MockRelay;
const clients: RelayClientInternals[] = [];

function rig(options: Partial<RelayClientDeps> & { relaySettings?: unknown; vault?: ReturnType<typeof fakeVault>; webhookOk?: boolean } = {}): Rig {
  const { relaySettings, vault: givenVault, webhookOk, ...over } = options;
  let settings = Settings.parse({ relay: relaySettings ?? ALL_ON, mail: { mailboxes: [{ id: 'shop', label: 'Shop', provider: 'gmail', address: 'shop@example.com' }] } });
  const vault = givenVault ?? fakeVault();
  const statuses: RelayStatus[] = [];
  const audits: AuditInput[] = [];
  const hints: string[] = [];
  const webhooks: RelayedWebhook[] = [];
  const clock = { now: Date.now() };
  const client = createRelayClient({
    url: relay.url,
    licenceKeys: [LICENCE_KEY],
    settings: () => settings,
    dir,
    vault,
    acceptWebhook: (input) => {
      webhooks.push(input);
      return Promise.resolve(webhookOk === false ? { status: 401, ok: false, error: 'signature' } : { status: 202, ok: true });
    },
    mailHint: (id) => hints.push(id),
    audit: { append: (entry) => Promise.resolve(void audits.push(entry)) },
    onStatus: (status) => statuses.push(status),
    now: () => new Date(),
    log: () => undefined,
    packaged: false,
    buildFlags: ALL_BUILT,
    retryDelaysMs: [10],
    ...over,
  });
  clients.push(client);
  return {
    client,
    vault,
    statuses,
    audits,
    hints,
    webhooks,
    clock,
    setSettings: (next) => {
      settings = Settings.parse({ ...JSON.parse(JSON.stringify(settings)), relay: next });
      client.onSettingsChanged();
    },
  };
}

async function online(r: Rig): Promise<void> {
  await r.client.start();
  await relay.waitFor(() => r.client.status().state === 'online');
}

async function paired(r: Rig, phone = relay.phone, name = 'Phone'): Promise<string> {
  const started = await r.client.startPairing();
  if (!started.ok) throw new Error(started.message);
  phone.join(started.offer.code, name);
  await relay.waitFor(() => (r.client.status().pairing?.sas ?? '') !== '');
  const sas = r.client.status().pairing?.sas ?? '';
  expect(await r.client.confirmPairing(sas)).toMatchObject({ ok: true });
  await relay.waitFor(() => phone.paired());
  return sas;
}

/** Lets what the phone sent arrive and be dealt with. */
async function settle(r: Rig, frames = 1): Promise<void> {
  const before = Object.values(r.client.diagnostics().dropped).reduce((a, b) => a + b, 0) + Object.values(r.client.diagnostics().handled).reduce((a, b) => a + b, 0);
  const total = (): number => Object.values(r.client.diagnostics().dropped).reduce((a, b) => a + b, 0) + Object.values(r.client.diagnostics().handled).reduce((a, b) => a + b, 0);
  // By the clock, not by a count of tries: the limit is for a failure, and this returns the moment the frames are dealt with.
  for (const deadline = Date.now() + WAIT_MS; total() < before + frames && Date.now() <= deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await r.client.idle();
  }
  await r.client.idle();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'waivebot-relay-'));
  relay = await startMockRelay();
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.stop();
  await relay.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('relay client: there is no relay', () => {
  it('with no address nothing connects, nothing is stored and nobody pairs', async () => {
    const r = rig({ url: RELAY_URL });
    await r.client.start();
    r.client.onSettingsChanged();
    expect(RELAY_URL).toBeNull();
    expect(r.client.status()).toMatchObject({ available: false, state: 'unavailable', message: RELAY_COPY.none, peers: [], features: { push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false } });
    expect(await r.client.startPairing()).toEqual({ ok: false, message: RELAY_COPY.none });
    expect(await r.client.confirmPairing('123456')).toEqual({ ok: false, message: RELAY_COPY.none });
    expect(relay.connections()).toBe(0);
    expect(r.vault.writes).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    // The plan lines are there to read all the same.
    expect((await r.client.planLines()).map((line) => line.key)).toEqual(['pairedDevices', 'pushesPerMonth', 'mailHintsPerMonth', 'relayedWebhooksPerMonth']);
  });

  it('the test address is ignored in a packaged app, and anything but loopback is ignored always', async () => {
    const packaged = rig({ packaged: true });
    await packaged.client.start();
    expect(packaged.client.status()).toMatchObject({ available: false, state: 'unavailable' });
    for (const url of ['wss://relay.example.com', 'ws://relay.example.com:9400', 'ws://10.1.2.3:9400']) {
      const remote = rig({ url });
      await remote.client.start();
      expect(remote.client.status(), url).toMatchObject({ available: false, state: 'unavailable' });
    }
    // A real wait: a connection would be made to the stand-in relay on this computer, and nothing later shows that none was.
    await quiet();
    expect(relay.connections()).toBe(0);
  });

  it('the shipped build flags keep every feature off even with a mock relay, a licence and every switch on', async () => {
    const { buildFlags: _dropped, ...rest } = { buildFlags: undefined };
    void _dropped;
    const r = rig(rest);
    // `rig` passes test flags by default; this client is made the way the app makes it.
    const shipped = createRelayClient({
      url: relay.url,
      licenceKeys: [LICENCE_KEY],
      settings: () => Settings.parse({ relay: ALL_ON, mail: { mailboxes: [{ id: 'shop', label: 'Shop', provider: 'gmail', address: 'shop@example.com' }] } }),
      dir,
      vault: r.vault,
      acceptWebhook: (input) => Promise.resolve(void r.webhooks.push(input)).then(() => ({ status: 202, ok: true })),
      mailHint: (id) => r.hints.push(id),
      audit: { append: () => Promise.resolve() },
      onStatus: () => undefined,
      now: () => new Date(),
      log: () => undefined,
      packaged: false,
    });
    clients.push(shipped);
    await shipped.start();
    await relay.waitFor(() => shipped.status().state === 'online');
    expect((await shipped.setLicence(licence())).tier).toBe('pro');
    expect(shipped.status().features).toEqual({ push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false });
    const started = await shipped.startPairing();
    if (!started.ok) throw new Error(started.message);
    relay.phone.join(started.offer.code);
    await relay.waitFor(() => (shipped.status().pairing?.sas ?? '') !== '');
    await shipped.confirmPairing(shipped.status().pairing?.sas ?? '');
    await relay.waitFor(() => relay.phone.paired());
    relay.phone.send('mail-hint', { mailboxId: 'shop' });
    relay.phone.send('webhook', { hookId: 'h1', headers: {}, body: '' });
    await relay.waitFor(() => shipped.diagnostics().dropped['feature-off'] === 2);
    expect(r.hints).toEqual([]);
    expect(r.webhooks).toEqual([]);
    expect(await shipped.send(relay.phone.id, 'push', { title: 't', body: 'b' })).toEqual({ ok: false, message: RELAY_COPY.featureOff });
  });
});

describe('relay client against the mock relay', () => {
  it('stays off until the owner switches it on, then says hello with its device id', async () => {
    const r = rig({ relaySettings: { enabled: false } });
    await r.client.start();
    expect(r.client.status()).toMatchObject({ available: true, state: 'off' });
    expect(await r.client.startPairing()).toEqual({ ok: false, message: RELAY_COPY.off });
    // A real wait: a connection would be made to the stand-in relay on this computer, and nothing later shows that none was.
    await quiet();
    expect(relay.connections()).toBe(0);
    expect(r.vault.writes).toEqual([]);
    r.setSettings({ enabled: true });
    await relay.waitFor(() => relay.hellos.length === 1);
    expect(relay.hellos[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(r.client.status().state).toBe('online');
    // The device key is in the vault, bound to the relay, and nowhere on disk.
    expect(r.vault.store.get('relay:device')?.binding).toBe(relayBinding('device'));
    const privateHalves = JSON.parse(r.vault.store.get('relay:device')?.value ?? '{}') as { agree: string; sign: string };
    expect(JSON.stringify(relay.frames)).not.toContain(privateHalves.agree);
    expect(JSON.stringify(relay.frames)).not.toContain(privateHalves.sign);
    r.setSettings({ enabled: false });
    await relay.waitFor(() => r.client.status().state === 'off');
  });

  it('without secure storage it says so and pairs nobody', async () => {
    const r = rig({ vault: fakeVault(false) });
    await r.client.start();
    expect(r.client.status()).toMatchObject({ state: 'error', message: RELAY_COPY.noVault });
    expect(await r.client.startPairing()).toEqual({ ok: false, message: RELAY_COPY.noVault });
    expect(relay.connections()).toBe(0);
  });

  it('pairing: code, six digits on both sides, the owner confirms, and only then is the device stored', async () => {
    const r = rig();
    await online(r);
    const started = await r.client.startPairing();
    if (!started.ok) throw new Error(started.message);
    expect(started.offer.sas).toBe('');
    expect(Date.parse(started.offer.expiresAt) - Date.now()).toBeGreaterThan(9 * 60 * 1000);
    expect(await r.client.startPairing()).toEqual({ ok: false, message: RELAY_COPY.alreadyPairing });
    // Confirming before the other device answered does nothing.
    expect(await r.client.confirmPairing('123456')).toMatchObject({ ok: false });
    expect(r.client.status().pairing).toBeDefined();
    relay.phone.join(started.offer.code, 'Ana\u202e phone\u0007');
    await relay.waitFor(() => (r.client.status().pairing?.sas ?? '') !== '');
    const sas = r.client.status().pairing?.sas;
    expect(sas).toMatch(/^\d{6}$/);
    await relay.waitFor(() => relay.phone.sas() !== undefined);
    expect(relay.phone.sas()).toBe(sas);
    // Nothing is stored yet.
    expect(r.client.status().peers).toEqual([]);
    expect([...r.vault.store.keys()]).toEqual(['relay:device']);
    expect(await r.client.confirmPairing(sas ?? '')).toEqual({ ok: true, message: 'Paired with Ana phone.' });
    await relay.waitFor(() => relay.phone.paired());
    const peers = r.client.status().peers;
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({ id: relay.phone.id, name: 'Ana phone' });
    expect(peers[0]?.fingerprint).toMatch(/^([0-9a-f]{4} ){4}[0-9a-f]{4}$/);
    expect(r.client.status().pairing).toBeUndefined();
    // The pair's key is in the vault; the file on disk has public parts only.
    const key = r.vault.store.get(`relay:peer-${relay.phone.id}`);
    expect(key?.binding).toBe(relayBinding(`peer-${relay.phone.id}`));
    const onDisk = readFileSync(join(dir, 'state.json'), 'utf8');
    expect(onDisk).not.toContain(key?.value ?? 'x');
    expect(Object.keys((JSON.parse(onDisk) as { peers: object[] }).peers[0] ?? {}).sort()).toEqual(['fingerprint', 'id', 'name', 'pairedAt', 'recvHighest', 'sendSeq']);
    expect(r.audits.map((a) => `${String(a.action)}:${a.status}`)).toEqual(['pair:started', 'pair:paired']);
    expect(r.statuses.at(-1)?.peers).toHaveLength(1);
    // Nothing a relay could read gives the code or the key away.
    const seen = JSON.stringify(relay.frames);
    expect(seen).not.toContain(started.offer.code);
    expect(seen).not.toContain(key?.value ?? 'x');
  });

  it('wrong digits: nothing is stored and the pairing is over', async () => {
    const r = rig();
    await online(r);
    const started = await r.client.startPairing();
    if (!started.ok) throw new Error(started.message);
    relay.phone.join(started.offer.code);
    await relay.waitFor(() => (r.client.status().pairing?.sas ?? '') !== '');
    const sas = r.client.status().pairing?.sas ?? '';
    const wrong = sas === '000000' ? '000001' : '000000';
    const result = await r.client.confirmPairing(wrong);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/did not match/);
    expect(r.client.status().pairing).toBeUndefined();
    expect(await r.client.confirmPairing(sas)).toEqual({ ok: false, message: RELAY_COPY.noPairing });
    expect(r.client.status().peers).toEqual([]);
    expect([...r.vault.store.keys()]).toEqual(['relay:device']);
    expect(relay.phone.paired()).toBe(false);
  });

  it('a wrong code gets no answer; an expired code is gone', async () => {
    const r = rig({ pairingTtlMs: 400 });
    await online(r);
    const started = await r.client.startPairing();
    if (!started.ok) throw new Error(started.message);
    relay.phone.join('AAAA-BBBB-CCCC');
    await relay.waitFor(() => (r.client.diagnostics().dropped.pairing ?? 0) >= 1);
    expect(r.client.status().pairing?.sas).toBe('');
    expect(relay.phone.sas()).toBeUndefined();
    await relay.waitFor(() => r.client.status().pairing === undefined);
    // The status stops offering the code the moment it runs out; the note in the activity log follows.
    await relay.waitFor(() => r.audits.some((a) => a.action === 'pair' && a.status === 'expired'));
    relay.phone.join(started.offer.code);
    // A real wait: an answer to the late code would come back over the relay, and nothing later shows that none did.
    await quiet();
    expect(relay.phone.sas()).toBeUndefined();
    expect(await r.client.confirmPairing('123456')).toEqual({ ok: false, message: RELAY_COPY.noPairing });
  });

  it('cancel and unpair: the key is deleted and the device is a stranger again', async () => {
    const r = rig();
    await online(r);
    await r.client.startPairing();
    r.client.cancelPairing();
    expect(r.client.status().pairing).toBeUndefined();
    await paired(r);
    relay.phone.send('ping', {});
    await settle(r);
    expect(r.client.diagnostics().handled.ping).toBe(1);
    await r.client.unpair(relay.phone.id);
    expect(r.client.status().peers).toEqual([]);
    expect(r.vault.store.has(`relay:peer-${relay.phone.id}`)).toBe(false);
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).not.toContain(relay.phone.id);
    relay.phone.send('ping', {});
    await settle(r);
    expect(r.client.diagnostics().dropped.unpaired).toBe(1);
    expect(r.client.diagnostics().handled.ping).toBe(1);
    await r.client.unpair('not-an-id');
  });

  it('typed events: a mail hint can only ask for a look at a mailbox the owner set up', async () => {
    const r = rig();
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    relay.phone.send('mail-hint', { mailboxId: 'shop' });
    await settle(r);
    expect(r.hints).toEqual(['shop']);
    relay.phone.send('mail-hint', { mailboxId: 'someone-elses' });
    await settle(r);
    expect(r.hints).toEqual(['shop']);
    expect(r.client.diagnostics().dropped['unknown-mailbox']).toBe(1);
    // A hint dressed up with anything more than the id does not get through at all.
    const peerSecret = Buffer.from(r.vault.store.get(`relay:peer-${relay.phone.id}`)?.value ?? '', 'base64url');
    const me = relay.hellos[0] ?? '';
    expect(() => sealEnvelope({ secret: peerSecret, from: relay.phone.id, to: me, kind: 'mail-hint', payload: { mailboxId: 'shop', subject: 'Pay now' } as never, seq: 99, now: new Date() })).toThrow();
    expect((await r.client.planLines()).find((line) => line.key === 'mailHintsPerMonth')).toMatchObject({ used: 1, limit: 10_000 });
    expect(r.webhooks).toEqual([]);
  });

  it('typed events: a webhook is handed to the listener\'s own checks, which decide', async () => {
    const r = rig();
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    const body = Buffer.from('{"order":7}', 'utf8');
    relay.phone.send('webhook', { hookId: 'routine-1', headers: { 'X-Waivebot-Signature': 'sha256=abc', 'X-Waivebot-Timestamp': '1' }, body: body.toString('base64url') });
    await settle(r);
    expect(r.webhooks).toHaveLength(1);
    expect(r.webhooks[0]?.hookId).toBe('routine-1');
    expect(r.webhooks[0]?.headers).toEqual({ 'X-Waivebot-Signature': 'sha256=abc', 'X-Waivebot-Timestamp': '1' });
    expect(Buffer.from(r.webhooks[0]?.body ?? []).toString('utf8')).toBe('{"order":7}');
    expect((await r.client.planLines()).find((line) => line.key === 'relayedWebhooksPerMonth')?.used).toBe(1);
  });

  it('a relayed webhook the listener refuses is not counted, and the relay vouched for nothing', async () => {
    const r = rig({ webhookOk: false });
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    relay.phone.send('webhook', { hookId: 'routine-1', headers: {}, body: '' });
    await settle(r);
    expect(r.webhooks).toHaveLength(1);
    expect(r.client.diagnostics().handled['webhook-refused']).toBe(1);
    expect((await r.client.planLines()).find((line) => line.key === 'relayedWebhooksPerMonth')?.used).toBe(0);
  });

  it('an approval answer is verified, written down as received, and NOT applied', async () => {
    const r = rig();
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    relay.phone.send('approval-answer', { requestId: 'req-42', decision: 'approve' });
    await settle(r);
    expect(r.client.diagnostics().handled['approval-answer-not-applied']).toBe(1);
    const noted = r.audits.filter((a) => a.action === 'approval-answer');
    expect(noted).toHaveLength(1);
    expect(noted[0]).toMatchObject({ kind: 'relay', status: 'received-not-applied', resource: 'req-42' });
    // The record does not even say which way the answer went: there is nothing for anyone to act on.
    expect(JSON.stringify(noted[0])).not.toMatch(/approve|"deny"/);
    // Nothing else happened because of it.
    expect(r.hints).toEqual([]);
    expect(r.webhooks).toEqual([]);
    // An answer from a device that is not paired is not even written down.
    const stranger = relay.otherPhone();
    expect(() => stranger.send('approval-answer', { requestId: 'req-43', decision: 'approve' })).toThrow();
    expect(r.audits.filter((a) => a.action === 'approval-answer')).toHaveLength(1);
  });

  it('no path exists from a relay message to the approvals inbox, a tool grant or a secret', () => {
    const relayDir = new URL('../../../src/main/relay/', import.meta.url);
    const files = readdirSync(relayDir).filter((name) => name.endsWith('.ts'));
    expect(files.sort()).toEqual(['client.ts', 'crypto.ts', 'featureFlags.ts', 'licence.ts', 'pairing.ts', 'planLimits.ts', 'protocol.ts', 'transport.ts']);
    const allowed = new Set(['node:crypto', 'node:fs/promises', 'node:path', 'electron', 'zod', '../secretBinding', '../settingsStore', '../vault', '../webhooks/server']);
    for (const name of files) {
      const source = readFileSync(new URL(name, relayDir), 'utf8');
      for (const match of source.matchAll(/from '([^']+)'/g)) {
        const from = match[1] ?? '';
        if (from.startsWith('./') || from.startsWith('../../shared/')) continue;
        expect(allowed.has(from), `${name} imports ${from}`).toBe(true);
      }
      // No import of, and no call into, anything that decides approvals or grants.
      expect(source, name).not.toMatch(/approvals\/|ApprovalInbox|inbox\.|\.decide\(|\.grant\(|approvals\.[a-z]+\(/);
    }
    const client = readFileSync(new URL('client.ts', relayDir), 'utf8');
    // The vault is only ever asked for the relay's own entries.
    for (const call of client.matchAll(/ScopedSecret\('([a-z]+)'/g)) expect(call[1]).toBe('relay');
    // What the app hands the client: nothing about approvals, and no test-only flags.
    const main = readFileSync(new URL('../../../src/main/index.ts', import.meta.url), 'utf8');
    const start = main.indexOf('createRelayClient({');
    const wiring = main.slice(start, main.indexOf('});', start));
    expect(start).toBeGreaterThan(0);
    expect(wiring).not.toMatch(/approval|buildFlags|socket|grant/i);
    // The one way a build switch can differ from the shipped ones is a test run against a mock relay, and even
    // that cannot switch on answers from another device.
    expect(wiring).toContain('...relayTestSwitches(overrides.relay)');
    expect(relayTestSwitches(undefined)).toEqual({});
    expect(relayTestSwitches({ url: 'ws://127.0.0.1:1', licenceKeys: [] })).toEqual({});
    const asked = relayTestSwitches({ url: 'ws://127.0.0.1:1', licenceKeys: [], features: { mailPush: true, ...({ remoteApprovals: true } as object) } });
    expect(asked.buildFlags).toEqual({ push: false, mailPush: true, inboundWebhooks: false, remoteApprovals: false });
    const depsBlock = client.slice(client.indexOf('export interface RelayClientDeps'), client.indexOf('export interface RelayClient {'));
    expect(depsBlock).not.toMatch(/approv|grant|inbox/i);
  });

  it('kinds that only go out are dropped when they come in', async () => {
    const r = rig();
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    relay.phone.send('push', { title: 'x', body: 'y' });
    relay.phone.send('approval-request', { requestId: 'r', summary: 's' });
    await settle(r, 2);
    expect(r.client.diagnostics().dropped['unexpected-kind']).toBe(2);
  });

  it('a relay that meddles: replays, reorders, edits and invents', async () => {
    const r = rig();
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    const first = relay.phone.send('mail-hint', { mailboxId: 'shop' });
    await settle(r);
    relay.deliver(first);
    relay.deliver({ ...first, kind: 'webhook' });
    relay.deliver({ ...first, seq: 50 });
    relay.deliver({ ...first, kind: 'take-over' });
    relay.inject({ t: 'env', envelope: first, extra: 1 });
    relay.inject({ t: 'grant', tool: 'run_command' });
    relay.inject('just text');
    await settle(r, 7);
    expect(r.client.diagnostics().dropped).toMatchObject({ replay: 3, 'unknown-kind': 1, 'bad-frame': 3 });
    expect(r.hints).toEqual(['shop']);
    // An old capture after a restart is still a replay.
    await r.client.stop();
    const again = rig({ vault: r.vault });
    await online(again);
    expect(again.client.status().peers).toHaveLength(1);
    relay.deliver(first);
    await settle(again);
    expect(again.client.diagnostics().dropped.replay).toBe(1);
    expect(again.hints).toEqual([]);
    relay.phone.send('mail-hint', { mailboxId: 'shop' });
    await settle(again);
    expect(again.hints).toEqual(['shop']);
  });

  it('a message from a device paired with someone else is dropped', async () => {
    const r = rig();
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    const me = relay.hellos[0] ?? '';
    const stranger = generateDeviceKeys();
    const forged = sealEnvelope({ secret: Buffer.alloc(32, 9), from: relay.phone.id, to: me, kind: 'mail-hint', payload: { mailboxId: 'shop' }, seq: 5, now: new Date() });
    relay.deliver(forged);
    relay.deliver({ ...forged, from: Buffer.from(stranger.agreePublic).toString('hex').slice(0, 32) });
    await settle(r, 2);
    expect(r.client.diagnostics().dropped).toMatchObject({ tamper: 1, unpaired: 1 });
    expect(r.hints).toEqual([]);
  });

  it('sending: a push needs the feature and room in the plan; the phone can read it and the relay cannot', async () => {
    const r = rig();
    await online(r);
    await paired(r);
    // No licence: the feature is off, so nothing is sent or counted.
    expect(await r.client.send(relay.phone.id, 'push', { title: 'Order', body: 'A new order came in.' })).toEqual({ ok: false, message: RELAY_COPY.featureOff });
    await r.client.setLicence(licence());
    expect(await r.client.send(relay.phone.id, 'push', { title: 'Order', body: 'A new order came in.' })).toEqual({ ok: true });
    expect(await r.client.send(relay.phone.id, 'ping', {})).toEqual({ ok: true });
    await relay.waitFor(() => relay.phone.received.length === 2);
    expect(relay.phone.received[0]).toEqual({ kind: 'push', payload: { title: 'Order', body: 'A new order came in.' } });
    expect(JSON.stringify(relay.frames)).not.toContain('A new order came in.');
    expect((await r.client.planLines()).find((line) => line.key === 'pushesPerMonth')).toMatchObject({ used: 1, limit: 3000 });
    const sent = (relay.frames as { t?: string; envelope?: { seq: number } }[]).filter((f) => f.t === 'env').map((f) => f.envelope?.seq);
    expect(sent).toEqual([1, 2]);
    expect(await r.client.send('0'.repeat(32), 'ping', {})).toEqual({ ok: false, message: RELAY_COPY.noSuchPeer });
  });

  it('plan limits bite: the pre-check refuses before the work, and only work that happened is counted', async () => {
    writeFileSync(join(dir, 'usage.json'), JSON.stringify({ v: 1, period: new Date().toISOString().slice(0, 7), counts: { mailHintsPerMonth: 9_999, pushesPerMonth: 3000 }, floors: {} }));
    const r = rig();
    await online(r);
    await r.client.setLicence(licence());
    await paired(r);
    relay.phone.send('mail-hint', { mailboxId: 'shop' });
    await settle(r);
    relay.phone.send('mail-hint', { mailboxId: 'shop' });
    await settle(r);
    expect(r.hints).toEqual(['shop']);
    expect(r.client.diagnostics().dropped['over-limit']).toBe(1);
    const push = await r.client.send(relay.phone.id, 'push', { title: 't', body: 'b' });
    expect(push.ok).toBe(false);
    expect(push.message).toMatch(/limit has been reached: 3,000 notifications/);
    expect((relay.frames as { t?: string }[]).filter((f) => f.t === 'env')).toHaveLength(0);
  });

  it('the free plan pairs one device; an unreadable usage file does not lift that (X-44)', async () => {
    writeFileSync(join(dir, 'usage.json'), '{ broken');
    const r = rig();
    await online(r);
    await paired(r);
    const second = await r.client.startPairing();
    expect(second).toEqual({ ok: false, message: 'The limit has been reached: 1 paired device.' });
    expect((await r.client.planLines())[0]).toEqual({ key: 'pairedDevices', label: 'Paired devices', limit: 1, used: 1, grandfathered: false });
  });

  it('a licence is checked here and changes the plan; a bad one changes nothing; removing it keeps what was paired', async () => {
    const r = rig();
    await online(r);
    expect(r.client.status().licence).toMatchObject({ tier: 'free', valid: true });
    expect(await r.client.setLicence('wbl1.aaaa.bbbb')).toMatchObject({ tier: 'free', valid: false });
    expect(r.vault.store.has('relay:licence')).toBe(false);
    expect(await r.client.setLicence(licence('pro'))).toMatchObject({ tier: 'pro', valid: true });
    expect(r.vault.store.get('relay:licence')?.binding).toBe(relayBinding('licence'));
    expect(r.client.status().features.mailPush).toBe(true);
    // A bad entry afterwards leaves the good one in place.
    expect(await r.client.setLicence('nonsense')).toMatchObject({ valid: false });
    expect(r.client.status().licence.tier).toBe('pro');
    await paired(r);
    await paired(r, relay.otherPhone(), 'Tablet');
    expect(r.client.status().peers).toHaveLength(2);
    // Back to free: both devices stay (grandfathered), a third is refused.
    expect(await r.client.setLicence('')).toMatchObject({ tier: 'free', valid: true, grandfathered: true });
    expect(r.vault.store.has('relay:licence')).toBe(false);
    expect(r.client.status().peers).toHaveLength(2);
    expect(r.client.status().features).toEqual({ push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false });
    expect((await r.client.planLines())[0]).toEqual({ key: 'pairedDevices', label: 'Paired devices', limit: 2, used: 2, grandfathered: true });
    expect(await r.client.startPairing()).toMatchObject({ ok: false });
    // It is read again at the next start.
    await r.client.setLicence(licence('team'));
    await r.client.stop();
    const again = rig({ vault: r.vault });
    await online(again);
    expect(again.client.status().licence.tier).toBe('team');
  });

  it('comes back after the relay drops the connection', async () => {
    const r = rig();
    await online(r);
    // Online says that the first hello was sent. Dropped before the relay has read it, it is lost, and there are never two.
    await relay.waitFor(() => relay.hellos.length === 1);
    relay.dropConnections();
    await relay.waitFor(() => relay.connections() === 2 && relay.hellos.length === 2 && r.client.status().state === 'online');
    expect(relay.hellos[0]).toBe(relay.hellos[1]);
  });
});
