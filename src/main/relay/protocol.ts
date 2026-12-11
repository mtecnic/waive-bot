import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ID_PATTERN } from '../../shared/ids';
import { RELAY_MAX_CIPHERTEXT_CHARS, RELAY_PROTOCOL_VERSION, RelayEnvelope, RelayMessageKind } from '../../shared/relay';
import { NONCE_BYTES, aeadOpen, aeadSeal, b64u, directionKey, freshNonce, fromB64u } from './crypto';

/**
 * Sealing and opening of what crosses the relay. Everything the relay can
 * read is the envelope's header; the payload is encrypted between the two
 * paired devices with the header as associated data, so the relay cannot
 * move a payload to another kind, sender, receiver, number or time.
 *
 * Whatever arrives is untrusted until it has passed every check here, and
 * still untrusted input afterwards: opening an envelope proves which paired
 * device sent it, not that what it says may be acted on.
 */

/** The whole envelope as text. Anything longer is dropped before it is even parsed. */
export const RELAY_MAX_ENVELOPE_CHARS = RELAY_MAX_CIPHERTEXT_CHARS + 600;
/** How far a sender's clock may be from ours, either way. */
export const RELAY_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** How many numbers below the highest one seen may still arrive (once each). Older ones are dropped. */
export const RELAY_REPLAY_WINDOW = 64;
/** Nonces remembered per sender, so a repeated one is refused even under a new number. */
const NONCES_REMEMBERED = 256;

const Id = z.string().regex(ID_PATTERN).max(64);
const HeaderName = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

/** What each kind of message may carry. Strict: a field that is not listed makes the whole message malformed. */
export const RELAY_PAYLOADS = {
  ping: z.object({}).strict(),
  /** A notification for the other device. Words only. */
  push: z.object({ title: z.string().min(1).max(120), body: z.string().max(500) }).strict(),
  /** "Mail may have arrived." A mailbox id and nothing else: no sender, no subject, no text. */
  'mail-hint': z.object({ mailboxId: Id }).strict(),
  /** A webhook request as its sender made it. The routine's own signature over the body still decides. */
  webhook: z
    .object({
      hookId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/),
      headers: z.record(HeaderName, z.string().max(1024)).refine((h) => Object.keys(h).length <= 32, 'Too many headers.'),
      body: z.string().max(RELAY_MAX_CIPHERTEXT_CHARS).regex(/^[A-Za-z0-9_-]*$/),
    })
    .strict(),
  'approval-request': z.object({ requestId: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/), summary: z.string().max(500) }).strict(),
  'approval-answer': z.object({ requestId: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/), decision: z.enum(['approve', 'deny']) }).strict(),
} as const satisfies Record<RelayMessageKind, z.ZodType>;

export type RelayPayloads = { [K in RelayMessageKind]: z.infer<(typeof RELAY_PAYLOADS)[K]> };
export type RelayMessage = { [K in RelayMessageKind]: { kind: K; payload: RelayPayloads[K] } }[RelayMessageKind];

export type DropReason = 'too-large' | 'malformed' | 'unknown-kind' | 'not-for-us' | 'unpaired' | 'clock' | 'replay' | 'tamper' | 'bad-payload';
export const DROP_REASONS: readonly DropReason[] = ['too-large', 'malformed', 'unknown-kind', 'not-for-us', 'unpaired', 'clock', 'replay', 'tamper', 'bad-payload'];

/** The bytes the payload is bound to: every header field, in a fixed order and spelling. */
export function envelopeAad(header: Pick<RelayEnvelope, 'v' | 'id' | 'from' | 'to' | 'kind' | 'seq' | 'sentAt'>): Buffer {
  return Buffer.from(JSON.stringify(['waivebot-relay', header.v, header.id, header.from, header.to, header.kind, header.seq, header.sentAt]), 'utf8');
}

/**
 * Which numbers from one sender have been seen. The highest one and a
 * window below it: a message may arrive out of order inside the window, once.
 */
export interface ReplayState {
  highest: number;
  /** Bit i set: number `highest - i` has been seen. */
  seen: bigint;
}

export function newReplayState(highest = 0): ReplayState {
  // Restored from disk only the highest number is known, so everything at or below it counts as seen.
  return { highest, seen: highest > 0 ? (1n << BigInt(RELAY_REPLAY_WINDOW)) - 1n : 0n };
}

export function replayCheck(state: ReplayState, seq: number): boolean {
  if (!Number.isSafeInteger(seq) || seq < 1) return false;
  if (seq > state.highest) return true;
  const behind = state.highest - seq;
  if (behind >= RELAY_REPLAY_WINDOW) return false;
  return (state.seen & (1n << BigInt(behind))) === 0n;
}

/** Call only after the message has verified: an attacker's number must not move the window. */
export function replayAccept(state: ReplayState, seq: number): void {
  const mask = (1n << BigInt(RELAY_REPLAY_WINDOW)) - 1n;
  if (seq > state.highest) {
    const shift = seq - state.highest;
    state.seen = shift >= RELAY_REPLAY_WINDOW ? 1n : ((state.seen << BigInt(shift)) | 1n) & mask;
    state.highest = seq;
  } else {
    state.seen |= 1n << BigInt(state.highest - seq);
  }
}

export interface SealInput<K extends RelayMessageKind = RelayMessageKind> {
  /** The pair's secret (from the vault). */
  secret: Uint8Array;
  from: string;
  to: string;
  kind: K;
  payload: RelayPayloads[K];
  /** The next number for this receiver; the caller stores it before sending. */
  seq: number;
  now: Date;
  /** Tests only. A real message always gets a fresh random nonce. */
  nonce?: Uint8Array;
}

export class RelayProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayProtocolError';
  }
}

export function sealEnvelope<K extends RelayMessageKind>(input: SealInput<K>): RelayEnvelope {
  const payload = RELAY_PAYLOADS[input.kind].parse(input.payload);
  const header = {
    v: RELAY_PROTOCOL_VERSION,
    id: randomBytes(12).toString('base64url'),
    from: input.from,
    to: input.to,
    kind: input.kind,
    seq: input.seq,
    sentAt: input.now.toISOString(),
  } as const;
  const nonce = input.nonce ?? freshNonce();
  const sealed = aeadSeal(directionKey(input.secret, input.from, input.to), nonce, envelopeAad(header), Buffer.from(JSON.stringify(payload), 'utf8'));
  const ciphertext = b64u(sealed);
  if (ciphertext.length > RELAY_MAX_CIPHERTEXT_CHARS) throw new RelayProtocolError('This is too large to send through a relay.');
  return RelayEnvelope.parse({ ...header, nonce: b64u(nonce), ciphertext });
}

export interface PeerKeys {
  /** The pair's secret, or null when this sender is not a paired device. */
  secretFor(deviceId: string): Uint8Array | null;
}

export type OpenResult = { ok: true; from: string; id: string; seq: number; message: RelayMessage } | { ok: false; reason: DropReason; from?: string };

export interface EnvelopeOpener {
  /** Takes the text as it arrived (or an already parsed value). Never throws. */
  open(raw: unknown): OpenResult;
  /** How many were dropped, by reason. */
  dropped(): Record<DropReason, number>;
  /** The highest number accepted from a sender, for storing. */
  highest(deviceId: string): number;
  /** Forget a sender (unpair). */
  forget(deviceId: string): void;
}

export interface OpenerDeps {
  /** This device's id. */
  me: string;
  peers: PeerKeys;
  /** The highest number already accepted from a sender before this start. */
  restored?(deviceId: string): number;
  now(): Date;
}

export function createEnvelopeOpener(deps: OpenerDeps): EnvelopeOpener {
  const windows = new Map<string, ReplayState>();
  const nonces = new Map<string, string[]>();
  const counts = Object.fromEntries(DROP_REASONS.map((reason) => [reason, 0])) as Record<DropReason, number>;

  const drop = (reason: DropReason, from?: string): OpenResult => {
    counts[reason] += 1;
    return { ok: false, reason, ...(from !== undefined ? { from } : {}) };
  };

  const windowOf = (id: string): ReplayState => {
    let state = windows.get(id);
    if (state === undefined) {
      state = newReplayState(deps.restored?.(id) ?? 0);
      windows.set(id, state);
    }
    return state;
  };

  return {
    open(raw) {
      let value: unknown = raw;
      if (typeof raw === 'string') {
        if (raw.length > RELAY_MAX_ENVELOPE_CHARS) return drop('too-large');
        try {
          value = JSON.parse(raw);
        } catch {
          return drop('malformed');
        }
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return drop('malformed');
      const loose = value as { kind?: unknown; ciphertext?: unknown };
      if (typeof loose.ciphertext === 'string' && loose.ciphertext.length > RELAY_MAX_CIPHERTEXT_CHARS) return drop('too-large');
      // A kind this version does not know is told apart from damage: a newer sender is not an attack, but it is still dropped.
      if (typeof loose.kind === 'string' && !RelayMessageKind.safeParse(loose.kind).success) return drop('unknown-kind');
      const parsed = RelayEnvelope.safeParse(value);
      if (!parsed.success) return drop('malformed');
      const envelope = parsed.data;
      if (envelope.to !== deps.me || envelope.from === deps.me) return drop('not-for-us');
      const secret = deps.peers.secretFor(envelope.from);
      if (secret === null) return drop('unpaired');
      const from = envelope.from;
      const sent = Date.parse(envelope.sentAt);
      if (!Number.isFinite(sent) || new Date(sent).toISOString() !== envelope.sentAt || Math.abs(sent - deps.now().getTime()) > RELAY_CLOCK_SKEW_MS) return drop('clock', from);
      const window = windowOf(from);
      if (!replayCheck(window, envelope.seq)) return drop('replay', from);
      const nonce = fromB64u(envelope.nonce);
      const sealed = fromB64u(envelope.ciphertext);
      if (nonce?.byteLength !== NONCE_BYTES || sealed === null) return drop('malformed', from);
      const usedNonces = nonces.get(from) ?? [];
      if (usedNonces.includes(envelope.nonce)) return drop('replay', from);
      const plain = aeadOpen(directionKey(secret, envelope.from, envelope.to), nonce, envelopeAad(envelope), sealed);
      if (plain === null) return drop('tamper', from);
      // Verified: only now may it move the window. A valid message with a bad payload is still used up.
      replayAccept(window, envelope.seq);
      usedNonces.push(envelope.nonce);
      if (usedNonces.length > NONCES_REMEMBERED) usedNonces.shift();
      nonces.set(from, usedNonces);
      let json: unknown;
      try {
        json = JSON.parse(plain.toString('utf8'));
      } catch {
        return drop('bad-payload', from);
      }
      const payload = RELAY_PAYLOADS[envelope.kind].safeParse(json);
      if (!payload.success) return drop('bad-payload', from);
      return { ok: true, from, id: envelope.id, seq: envelope.seq, message: { kind: envelope.kind, payload: payload.data } as RelayMessage };
    },
    dropped: () => ({ ...counts }),
    highest: (id) => windows.get(id)?.highest ?? deps.restored?.(id) ?? 0,
    forget: (id) => {
      windows.delete(id);
      nonces.delete(id);
    },
  };
}
