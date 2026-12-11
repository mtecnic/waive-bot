import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app } from 'electron';
import { z } from 'zod';
import type { AuditInput } from '../../shared/audit';
import type { OkMessage, RelayPairingResult } from '../../shared/ipc';
import { RELAY_BUILD_FLAGS, RELAY_PROTOCOL_VERSION } from '../../shared/relay';
import type { RelayEnvelope, LicenceStatus, PairingOffer, PlanId, PlanLine, RelayFeatures, RelayPeer, RelayStatus } from '../../shared/relay';
import type { Settings } from '../../shared/settings';
import { relayBinding } from '../secretBinding';
import { writeFileAtomic } from '../settingsStore';
import type { Vault } from '../vault';
import type { RelayedWebhook, RelayedWebhookResult } from '../webhooks/server';
import { b64u, deviceId, fromB64u, generateDeviceKeys, parseDeviceKeys, serialiseDeviceKeys, signDetached } from './crypto';
import type { DeviceKeys } from './crypto';
import { NO_RELAY_FEATURES, relayFeatures } from './featureFlags';
import type { RelayFeatureKey } from './featureFlags';
import { createOfflineLicenceChecker } from './licence';
import { createPairingHost, pairingRefusalText } from './pairing';
import type { PairingHost } from './pairing';
import { createUsageMeter } from './planLimits';
import type { LimitKey } from './planLimits';
import { createEnvelopeOpener, sealEnvelope } from './protocol';
import type { DropReason, EnvelopeOpener, RelayPayloads } from './protocol';
import { NullTransport, TRANSPORT_MAX_FRAME_CHARS, createWsTransport, relayAddress } from './transport';
import type { RelayTransport, SocketFactory } from './transport';

/**
 * The client half of the optional hosted relay (Pro groundwork): pairing
 * with a second device, end-to-end encryption of every payload, the feature
 * flags, the offline licence check and the plan-limit mechanics (ledger row
 * P-383).
 *
 * NO RELAY EXISTS AND THIS BUILD CONTACTS NONE. `url` is null in a packaged
 * app, every build flag is false, and nothing here opens a connection
 * unless a test build names a mock on this computer. The protocol is here so
 * that it has been reviewed before there is anything to talk to. It has only
 * ever spoken to test/fixtures/mockRelay.ts.
 *
 * A relay message is untrusted input, including one that verified as coming
 * from a paired device. What each kind can do is fixed here and is small:
 *
 *   ping              nothing
 *   mail-hint         ask for a look at one mailbox the owner already set up
 *   webhook           be handed to the webhook listener's own checks, where
 *                     the routine's signature decides, exactly as on the port
 *   approval-answer   be written down as received. IT IS NOT APPLIED. This
 *                     file has no way to reach the approvals inbox, a tool
 *                     grant or a secret, and a test holds it to that.
 *   push, approval-request   outbound only; dropped when they arrive.
 */
export interface RelayClientDeps {
  /** Null: there is no relay. A test build may name a mock on loopback. */
  url: string | null;
  /** Public keys (Ed25519, hex) a licence may be signed with. Empty: no licence can be valid. */
  licenceKeys: readonly string[];
  settings(): Settings;
  /** `<userData>/relay`: state.json (paired devices, public parts only) and usage.json. */
  dir: string;
  vault: Pick<Vault, 'available' | 'setScopedSecret' | 'getScopedSecret' | 'hasScopedSecret' | 'deleteScopedSecret' | 'scopedSecretKeys'>;
  /** An inbound webhook that arrived through the relay goes through exactly the checks of the local listener. */
  acceptWebhook(input: RelayedWebhook): Promise<RelayedWebhookResult>;
  /** A hint that mail arrived: the mailbox is looked at now instead of at the next poll. It carries no mail. */
  mailHint(mailboxId: string): void;
  audit: { append(entry: AuditInput): Promise<unknown> };
  onStatus(status: RelayStatus): void;
  now(): Date;
  log(message: string, err?: unknown): void;
  /** Defaults to what Electron says. A packaged app has no relay address whatever `url` holds. */
  packaged?: boolean;
  /** TESTS ONLY. The shipped flags are all false and the app's own wiring never passes this. */
  buildFlags?: Readonly<Record<RelayFeatureKey, boolean>>;
  /** TESTS ONLY: the socket to use instead of the runtime's, and shorter waits. */
  socket?: SocketFactory;
  retryDelaysMs?: readonly number[];
  pairingTtlMs?: number;
}

export interface RelayClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  onSettingsChanged(): void;
  status(): RelayStatus;
  startPairing(): Promise<RelayPairingResult>;
  confirmPairing(sas: string): Promise<OkMessage>;
  cancelPairing(): void;
  unpair(peerId: string): Promise<void>;
  /** Checked on this computer against the keys above; nothing is contacted. Empty text removes the licence. */
  setLicence(text: string): Promise<LicenceStatus>;
  planLines(): Promise<PlanLine[]>;
}

/** What tests and diagnostics may also look at. Nothing here widens what a relay message can do. */
export interface RelayClientInternals extends RelayClient {
  diagnostics(): { dropped: Record<string, number>; handled: Record<string, number> };
  /** Sends to a paired device. `push` needs the feature and room in the plan; `ping` needs neither. */
  send<K extends 'ping' | 'push' | 'approval-request'>(peerId: string, kind: K, payload: RelayPayloads[K]): Promise<OkMessage>;
  /** Resolves when everything that has arrived so far has been dealt with. */
  idle(): Promise<void>;
}

export const RELAY_COPY = {
  none: 'There is no relay service yet, so nothing is connected and nothing is sent.',
  off: 'The relay is switched off.',
  connecting: 'Connecting to the relay.',
  online: 'Connected to the relay.',
  noVault: 'Secure storage is not available on this computer, so a device cannot be paired.',
  notConnected: 'The relay is not connected, so a device cannot be paired right now.',
  alreadyPairing: 'A pairing is already under way. Finish or cancel it first.',
  noPairing: 'No pairing is under way.',
  noSuchPeer: 'That device is not paired with this computer.',
  featureOff: 'That is not switched on.',
  notSent: 'The relay is not connected, so nothing was sent.',
} as const;

/** What this computer calls itself. Fixed: pairing messages are readable by a relay, and a computer's own name is nobody's business. */
const OWN_NAME = 'Computer';

const StoredPeer = z
  .object({
    id: z.string().regex(/^[0-9a-f]{32}$/),
    name: z.string().min(1).max(60),
    pairedAt: z.string().min(20).max(40),
    fingerprint: z.string().min(1).max(64),
    sendSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    recvHighest: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  })
  .strict();
type StoredPeer = z.infer<typeof StoredPeer>;
const StateFile = z.object({ v: z.literal(1), peers: z.array(StoredPeer).max(64).default([]) }).strict();

/** What a relay may hand us. Strict and small; everything else is dropped. */
const Room = z.string().regex(/^[0-9a-f]{32}$/);
const InboundFrame = z.discriminatedUnion('t', [
  z.object({ t: z.literal('env'), envelope: z.unknown() }).strict(),
  z.object({ t: z.literal('pair'), room: Room, body: z.unknown() }).strict(),
]);

type DropCount = DropReason | 'bad-frame' | 'feature-off' | 'unexpected-kind' | 'over-limit' | 'unknown-mailbox' | 'pairing';

function peerKeyName(id: string): string {
  return `peer-${id}`;
}

/** A name from another device is shown to the owner: no control characters, no markup tricks, bounded. */
function cleanName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 60);
  return cleaned === '' ? 'Device' : cleaned;
}

export function createRelayClient(deps: RelayClientDeps): RelayClientInternals {
  const packaged = deps.packaged ?? ((app as { isPackaged?: boolean } | undefined)?.isPackaged === true);
  const address = relayAddress(deps.url, { packaged });
  const build = deps.buildFlags ?? RELAY_BUILD_FLAGS;
  const checker = createOfflineLicenceChecker({ keys: deps.licenceKeys, now: deps.now });
  const meter = createUsageMeter({ file: join(deps.dir, 'usage.json'), now: deps.now, log: deps.log });
  const stateFile = join(deps.dir, 'state.json');

  let started = false;
  let stopped = false;
  let licenceText = '';
  let peers: StoredPeer[] = [];
  const secrets = new Map<string, Uint8Array>();
  let device: DeviceKeys | null = null;
  let me = '';
  let opener: EnvelopeOpener | null = null;
  let transport: RelayTransport = new NullTransport();
  let problem: string | undefined;
  let pairing: { host: PairingHost; timer: ReturnType<typeof setTimeout> } | null = null;
  let anyFloor = false;
  const dropped: Record<string, number> = {};
  const handled: Record<string, number> = {};
  let work: Promise<unknown> = Promise.resolve();

  const count = (bag: Record<string, number>, key: string): void => {
    bag[key] = (bag[key] ?? 0) + 1;
  };
  const drop = (reason: DropCount): void => count(dropped, reason);

  const audit = (entry: Omit<AuditInput, 'kind'>): void => {
    void deps.audit.append({ kind: 'relay', ...entry }).catch((err: unknown) => deps.log('relay: could not write to the activity log', err));
  };

  const licence = (): LicenceStatus => {
    const status = checker.check(licenceText);
    return anyFloor && !status.grandfathered ? { ...status, grandfathered: true } : status;
  };
  const plan = (): PlanId => {
    const status = checker.check(licenceText);
    return status.valid ? status.tier : 'free';
  };
  const relaySettings = (): Settings['relay'] => deps.settings().relay;
  const features = (): RelayFeatures => {
    try {
      return address === null ? { ...NO_RELAY_FEATURES } : relayFeatures({ build, licence: checker.check(licenceText), settings: relaySettings() });
    } catch {
      return { ...NO_RELAY_FEATURES };
    }
  };

  const publicPeers = (): RelayPeer[] => peers.map((peer) => ({ id: peer.id, name: peer.name, pairedAt: peer.pairedAt, fingerprint: peer.fingerprint }));

  const offer = (): PairingOffer | undefined => {
    if (pairing === null || !pairing.host.alive()) return undefined;
    return { code: pairing.host.code, sas: pairing.host.sas() ?? '', expiresAt: pairing.host.expiresAt.toISOString() };
  };

  const status = (): RelayStatus => {
    if (address === null) return { available: false, state: 'unavailable', message: RELAY_COPY.none, peers: [], licence: licence(), features: { ...NO_RELAY_FEATURES } };
    const base = { available: true, peers: publicPeers(), licence: licence(), features: features() };
    const pending = offer();
    const extra = pending !== undefined ? { pairing: pending } : {};
    if (!relaySettings().enabled) return { ...base, state: 'off', message: RELAY_COPY.off };
    if (problem !== undefined) return { ...base, state: 'error', message: problem };
    if (transport.state() === 'open') return { ...base, ...extra, state: 'online', message: RELAY_COPY.online };
    return { ...base, ...extra, state: 'connecting', message: RELAY_COPY.connecting };
  };

  const emit = (): void => {
    if (stopped) return;
    try {
      deps.onStatus(status());
    } catch (err) {
      deps.log('relay: the status could not be announced', err);
    }
  };

  const saveState = async (): Promise<void> => {
    try {
      await writeFileAtomic(stateFile, `${JSON.stringify({ v: 1, peers }, null, 2)}\n`);
    } catch (err) {
      deps.log('relay: the list of paired devices could not be saved', err);
    }
  };

  const sendFrame = (frame: unknown): boolean => {
    const text = JSON.stringify(frame);
    return text.length <= TRANSPORT_MAX_FRAME_CHARS && transport.send(text);
  };

  const endPairing = (): void => {
    if (pairing === null) return;
    clearTimeout(pairing.timer);
    sendFrame({ t: 'leave', room: pairing.host.room });
    pairing = null;
  };

  /** The device key: read from the vault, or made on the first real use. Never made while there is no relay. */
  const ensureDevice = async (): Promise<boolean> => {
    if (device !== null) return true;
    if (!(await deps.vault.available())) return false;
    const binding = relayBinding('device');
    let keys = parseDeviceKeys(await deps.vault.getScopedSecret('relay', 'device', binding));
    if (keys === null) {
      keys = generateDeviceKeys();
      await deps.vault.setScopedSecret('relay', 'device', serialiseDeviceKeys(keys), binding);
      // A new device key means every stored pairing belongs to a device that no longer exists.
      for (const peer of peers) await deps.vault.deleteScopedSecret('relay', peerKeyName(peer.id));
      peers = [];
      secrets.clear();
      await saveState();
    }
    device = keys;
    me = deviceId(keys);
    opener = createEnvelopeOpener({
      me,
      peers: { secretFor: (id) => secrets.get(id) ?? null },
      restored: (id) => peers.find((peer) => peer.id === id)?.recvHighest ?? 0,
      now: deps.now,
    });
    return true;
  };

  const loadPeers = async (): Promise<void> => {
    let listed: StoredPeer[] = [];
    try {
      listed = StateFile.parse(JSON.parse(await readFile(stateFile, 'utf8'))).peers;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'ENOENT') deps.log('relay: the list of paired devices could not be read; starting with none');
    }
    peers = [];
    secrets.clear();
    for (const peer of listed) {
      const secret = fromB64u((await deps.vault.getScopedSecret('relay', peerKeyName(peer.id), relayBinding(peerKeyName(peer.id)))) ?? '');
      // A device whose key is gone cannot be spoken to, so it is not listed as paired.
      if (secret?.byteLength !== 32) continue;
      peers.push(peer);
      secrets.set(peer.id, secret);
    }
  };

  const hello = (): void => {
    if (device === null) return;
    const at = deps.now().toISOString();
    const sig = b64u(signDetached(device.signPrivate, Buffer.from(`waivebot-relay hello v1|${me}|${at}`, 'utf8')));
    sendFrame({ t: 'hello', v: RELAY_PROTOCOL_VERSION, device: me, agree: b64u(device.agreePublic), sign: b64u(device.signPublic), at, sig });
    if (pairing !== null && pairing.host.alive()) sendFrame({ t: 'join', room: pairing.host.room });
  };

  const withinPlan = async (key: LimitKey, current?: number): Promise<boolean> => (await meter.precheck(plan(), key, 1, current)).allowed;

  const onEnvelope = async (raw: unknown): Promise<void> => {
    if (opener === null) return;
    const opened = opener.open(raw);
    if (!opened.ok) {
      drop(opened.reason);
      return;
    }
    const peer = peers.find((entry) => entry.id === opened.from);
    if (peer === undefined) {
      drop('unpaired');
      return;
    }
    // Stored before anything is done with the message, so a restart cannot be made to accept it twice.
    if (opened.seq > peer.recvHighest) {
      peer.recvHighest = opened.seq;
      await saveState();
    }
    const on = features();
    const message = opened.message;
    switch (message.kind) {
      case 'ping':
        count(handled, 'ping');
        return;
      case 'mail-hint': {
        if (!on.mailPush) return drop('feature-off');
        // Only a mailbox the owner already set up. The hint names it and says nothing else.
        const known = deps.settings().mail.mailboxes.some((mailbox) => mailbox.id === message.payload.mailboxId);
        if (!known) return drop('unknown-mailbox');
        if (!(await withinPlan('mailHintsPerMonth'))) return drop('over-limit');
        try {
          deps.mailHint(message.payload.mailboxId);
        } catch (err) {
          deps.log('relay: a mail hint could not be passed on', err);
          return;
        }
        await meter.increment('mailHintsPerMonth');
        count(handled, 'mail-hint');
        return;
      }
      case 'webhook': {
        if (!on.inboundWebhooks) return drop('feature-off');
        if (!(await withinPlan('relayedWebhooksPerMonth'))) return drop('over-limit');
        const body = fromB64u(message.payload.body);
        if (body === null) return drop('bad-payload');
        // The relay vouches for nothing: the listener's own checks, and the routine's own signature, decide.
        const result = await deps.acceptWebhook({ hookId: message.payload.hookId, headers: { ...message.payload.headers }, body: new Uint8Array(body) }).catch((): RelayedWebhookResult => ({ status: 500, ok: false }));
        if (result.ok) await meter.increment('relayedWebhooksPerMonth');
        count(handled, result.ok ? 'webhook' : 'webhook-refused');
        return;
      }
      case 'approval-answer':
        // Written down and nothing else. An answer given on another device decides nothing in this version.
        count(handled, 'approval-answer-not-applied');
        audit({ action: 'approval-answer', status: 'received-not-applied', resource: message.payload.requestId, detail: `From the paired device "${peer.name}". Answers from another device are not acted on in this version; answer in the app.` });
        return;
      case 'push':
      case 'approval-request':
        // These go out, never in.
        return drop('unexpected-kind');
    }
  };

  const onPairFrame = (room: string, body: unknown): void => {
    if (pairing === null || room !== pairing.host.room) return drop('pairing');
    // Two messages come in during a pairing: the hello, and later the value the hello kept hidden.
    const reveal = (body as { t?: unknown } | null)?.t === 'reveal';
    const result = reveal ? pairing.host.receiveReveal(body) : pairing.host.receiveHello(body);
    if (!result.ok) {
      drop('pairing');
      if (!pairing.host.alive()) {
        audit({ action: 'pair', status: 'refused', detail: reveal ? `The other device did not keep to what it first sent (${result.reason}).` : `The pairing code was given up after wrong tries (${result.reason}).` });
        endPairing();
        emit();
      }
      return;
    }
    if ('reply' in result) sendFrame({ t: 'pair', room, body: result.reply });
    emit();
  };

  const onFrame = (text: string): void => {
    let frame: z.infer<typeof InboundFrame>;
    try {
      frame = InboundFrame.parse(JSON.parse(text));
    } catch {
      drop('bad-frame');
      return;
    }
    if (frame.t === 'pair') {
      onPairFrame(frame.room, frame.body);
      return;
    }
    const envelope = frame.envelope;
    // One at a time, in the order they arrived.
    work = work.then(() => onEnvelope(envelope)).catch((err: unknown) => deps.log('relay: a message could not be handled', err instanceof Error ? err.name : undefined));
  };

  const apply = async (): Promise<void> => {
    if (address === null || stopped) return;
    const wanted = relaySettings().enabled;
    if (!wanted) {
      problem = undefined;
      endPairing();
      if (transport.real) {
        await transport.close();
        transport = new NullTransport();
      }
      return;
    }
    if (!(await ensureDevice())) {
      problem = RELAY_COPY.noVault;
      return;
    }
    problem = undefined;
    if (transport.real) return;
    const next = createWsTransport({ url: address, log: deps.log, ...(deps.socket !== undefined ? { socket: deps.socket } : {}), ...(deps.retryDelaysMs !== undefined ? { retryDelaysMs: deps.retryDelaysMs } : {}) });
    next.onMessage(onFrame);
    next.onState((state) => {
      if (transport !== next) return;
      if (state === 'open') hello();
      emit();
    });
    transport = next;
    next.connect();
  };

  let applying: Promise<void> = Promise.resolve();
  const reapply = (): Promise<void> => {
    applying = applying
      .then(apply)
      .catch((err: unknown) => {
        deps.log('relay: could not follow the settings', err);
        problem = RELAY_COPY.noVault;
      })
      .then(emit);
    return applying;
  };

  const refreshFloors = async (): Promise<void> => {
    anyFloor = (await meter.lines(plan(), { pairedDevices: peers.length })).some((line) => line.grandfathered);
  };

  return {
    async start() {
      if (started) return;
      started = true;
      try {
        // The licence is read whether or not a relay exists: entering one must work, and say what it is worth.
        const stored = await deps.vault.getScopedSecret('relay', 'licence', relayBinding('licence'));
        if (stored !== null) licenceText = stored;
      } catch (err) {
        deps.log('relay: the stored licence could not be read', err);
      }
      if (address === null) {
        emit();
        return;
      }
      try {
        await loadPeers();
        await refreshFloors();
      } catch (err) {
        deps.log('relay: the paired devices could not be loaded', err);
      }
      await reapply();
    },
    async stop() {
      endPairing();
      stopped = true;
      await applying.catch(() => undefined);
      await transport.close();
      transport = new NullTransport();
      await work.catch(() => undefined);
    },
    onSettingsChanged() {
      if (!started || stopped) return;
      if (address === null) {
        emit();
        return;
      }
      void reapply();
    },
    status,
    async startPairing() {
      if (address === null) return { ok: false, message: RELAY_COPY.none };
      if (!relaySettings().enabled) return { ok: false, message: RELAY_COPY.off };
      if (pairing !== null && pairing.host.alive()) return { ok: false, message: RELAY_COPY.alreadyPairing };
      endPairing();
      if (device === null && !(await ensureDevice().catch(() => false))) return { ok: false, message: RELAY_COPY.noVault };
      if (device === null) return { ok: false, message: RELAY_COPY.noVault };
      if (transport.state() !== 'open') return { ok: false, message: RELAY_COPY.notConnected };
      // The pre-check comes before the work: no code is shown for a device there is no room for.
      const room = await meter.precheck(plan(), 'pairedDevices', 1, peers.length);
      if (!room.allowed) return { ok: false, message: room.message ?? 'No more devices can be paired on this plan.' };
      const host = createPairingHost({ device, name: OWN_NAME, now: deps.now, ...(deps.pairingTtlMs !== undefined ? { ttlMs: deps.pairingTtlMs } : {}) });
      const timer = setTimeout(() => {
        if (pairing?.host !== host) return;
        audit({ action: 'pair', status: 'expired' });
        endPairing();
        emit();
      }, Math.max(0, host.expiresAt.getTime() - deps.now().getTime()));
      (timer as { unref?: () => void }).unref?.();
      pairing = { host, timer };
      sendFrame({ t: 'join', room: host.room });
      audit({ action: 'pair', status: 'started' });
      emit();
      return { ok: true, offer: { code: host.code, sas: '', expiresAt: host.expiresAt.toISOString() } };
    },
    async confirmPairing(sas) {
      if (address === null) return { ok: false, message: RELAY_COPY.none };
      if (pairing === null) return { ok: false, message: RELAY_COPY.noPairing };
      const current = pairing;
      const result = current.host.confirm(sas);
      if (!result.ok) {
        // 'no-peer' leaves the pairing open: nobody has answered yet, so nothing was confirmed or refused.
        if (result.reason === 'no-peer') return { ok: false, message: pairingRefusalText(result.reason) };
        audit({ action: 'pair', status: 'refused', detail: result.reason });
        endPairing();
        emit();
        return { ok: false, message: pairingRefusalText(result.reason) };
      }
      const { peer, done } = result;
      const again = peers.some((entry) => entry.id === peer.id);
      const room = await meter.precheck(plan(), 'pairedDevices', 1, again ? peers.length - 1 : peers.length);
      if (!room.allowed) {
        endPairing();
        emit();
        return { ok: false, message: room.message ?? 'No more devices can be paired on this plan.' };
      }
      try {
        await deps.vault.setScopedSecret('relay', peerKeyName(peer.id), b64u(peer.secret), relayBinding(peerKeyName(peer.id)));
      } catch (err) {
        deps.log('relay: the key of the new device could not be stored', err instanceof Error ? err.name : undefined);
        endPairing();
        emit();
        return { ok: false, message: RELAY_COPY.noVault };
      }
      peers = [...peers.filter((entry) => entry.id !== peer.id), { id: peer.id, name: cleanName(peer.name), pairedAt: deps.now().toISOString(), fingerprint: peer.fingerprint, sendSeq: 0, recvHighest: 0 }];
      secrets.set(peer.id, peer.secret);
      opener?.forget(peer.id);
      await saveState();
      sendFrame({ t: 'pair', room: current.host.room, body: done });
      endPairing();
      audit({ action: 'pair', status: 'paired', resource: peer.id, detail: `Paired with "${cleanName(peer.name)}" (${peer.fingerprint}).` });
      emit();
      return { ok: true, message: `Paired with ${cleanName(peer.name)}.` };
    },
    cancelPairing() {
      if (pairing === null) return;
      audit({ action: 'pair', status: 'cancelled' });
      endPairing();
      emit();
    },
    async unpair(peerId) {
      if (!/^[0-9a-f]{32}$/.test(peerId)) return;
      const known = peers.find((peer) => peer.id === peerId);
      // The key goes first, and goes even when the list does not know the device: a key with no owner must not linger.
      await deps.vault.deleteScopedSecret('relay', peerKeyName(peerId));
      secrets.delete(peerId);
      opener?.forget(peerId);
      if (known === undefined) return;
      peers = peers.filter((peer) => peer.id !== peerId);
      await saveState();
      await refreshFloors();
      audit({ action: 'unpair', status: 'ok', resource: peerId, detail: `"${known.name}" is no longer paired.` });
      emit();
    },
    async setLicence(text) {
      const entered = typeof text === 'string' ? text.trim() : '';
      const before = plan();
      if (entered === '') {
        licenceText = '';
        await deps.vault.deleteScopedSecret('relay', 'licence').catch((err: unknown) => deps.log('relay: the licence could not be removed', err));
      } else {
        const checked = checker.check(entered);
        // An entry that does not verify changes nothing: what was there before stays.
        if (!checked.valid) return checked;
        licenceText = entered;
        try {
          await deps.vault.setScopedSecret('relay', 'licence', entered, relayBinding('licence'));
        } catch (err) {
          deps.log('relay: the licence could not be stored and will be asked for again next time', err instanceof Error ? err.name : undefined);
        }
      }
      const after = plan();
      if (after !== before) {
        // Moving to a smaller plan does not take away devices that are already paired; it stops new ones.
        await meter.grandfather('pairedDevices', peers.length);
        await refreshFloors();
        audit({ action: 'licence', status: after, detail: `The plan changed from ${before} to ${after}.` });
      }
      emit();
      return licence();
    },
    async planLines() {
      return meter.lines(plan(), { pairedDevices: peers.length });
    },
    diagnostics: () => ({ dropped: { ...dropped }, handled: { ...handled } }),
    async send(peerId, kind, payload) {
      const peer = peers.find((entry) => entry.id === peerId);
      const secret = secrets.get(peerId);
      if (peer === undefined || secret === undefined || device === null) return { ok: false, message: RELAY_COPY.noSuchPeer };
      const on = features();
      if ((kind === 'push' && !on.push) || (kind === 'approval-request' && !on.remoteApprovals)) return { ok: false, message: RELAY_COPY.featureOff };
      if (kind === 'push') {
        const room = await meter.precheck(plan(), 'pushesPerMonth');
        if (!room.allowed) return { ok: false, message: room.message ?? RELAY_COPY.featureOff };
      }
      if (transport.state() !== 'open') return { ok: false, message: RELAY_COPY.notSent };
      // The number is used up before the message leaves: a number is never given to two messages.
      peer.sendSeq += 1;
      await saveState();
      let envelope: RelayEnvelope;
      try {
        envelope = sealEnvelope({ secret, from: me, to: peerId, kind, payload, seq: peer.sendSeq, now: deps.now() });
      } catch {
        return { ok: false, message: 'That is too large to send through a relay.' };
      }
      if (!sendFrame({ t: 'env', envelope })) return { ok: false, message: RELAY_COPY.notSent };
      if (kind === 'push') await meter.increment('pushesPerMonth');
      return { ok: true };
    },
    idle: async () => {
      await applying.catch(() => undefined);
      await work.catch(() => undefined);
    },
  };
}
