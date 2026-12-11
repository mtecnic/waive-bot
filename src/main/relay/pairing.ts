import { createHash, randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import { b64u, deviceId, fingerprint, fromB64u, hkdf, hmac, pairSecret, sameBytes, signDetached, verifyDetached } from './crypto';
import type { DeviceKeys, DevicePublic } from './crypto';

/**
 * Pairing with a second device (Pro groundwork). Three safeguards, each of
 * which must hold before a peer is stored:
 *
 * 1. A one-time code the owner carries from this app to the other device.
 *    It expires in ten minutes, works once, and is burned after a few wrong
 *    tries. Both sides prove they know it with a MAC over everything said.
 * 2. Each side signs what it said with its device key, so the keys that
 *    were exchanged are keys the sender really holds.
 * 3. Six digits both devices show, derived from the secret the two keys
 *    agree on and a random value from each side. Someone in the middle who
 *    swapped a key (even knowing the code) gets different digits on each
 *    side. The owner must confirm them in the app; until then nothing is
 *    stored.
 *
 * Six digits are few enough to search, so neither side may choose its random
 * value after seeing the other's: whoever spoke last could try values until
 * the digits came out the same on both screens. The other device therefore
 * first sends only a fingerprint of its value (a commitment), this computer
 * answers with its own value in the clear, and only then is the first value
 * revealed and checked against the fingerprint. The digits exist only after
 * that, so each side's value was fixed before it knew the other's.
 *
 * NO RELAY EXISTS: this has only ever been run against the scripted peer in
 * test/fixtures/mockRelay.ts, which uses the guest half below.
 */

export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Wrong tries before the code is thrown away. */
export const PAIRING_MAX_BAD_TRIES = 5;
/** No 0/O, 1/I/L: the code is read off a screen and typed. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_CHARS = 12;

const Key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Room = z.string().regex(/^[0-9a-f]{32}$/);
const Name = z.string().min(1).max(60);
const Nonce = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const Mac = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Sig = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const Commit = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** `commit` stands in for the sender's random value, which stays hidden until the reply has arrived. */
export const PairHello = z.object({ t: z.literal('hello'), room: Room, name: Name, agree: Key, sign: Key, commit: Commit, mac: Mac, sig: Sig }).strict();
export type PairHello = z.infer<typeof PairHello>;
export const PairReply = z.object({ t: z.literal('reply'), room: Room, name: Name, agree: Key, sign: Key, nonce: Nonce, mac: Mac, sig: Sig }).strict();
export type PairReply = z.infer<typeof PairReply>;
export const PairReveal = z.object({ t: z.literal('reveal'), room: Room, nonce: Nonce, mac: Mac }).strict();
export type PairReveal = z.infer<typeof PairReveal>;
export const PairDone = z.object({ t: z.literal('done'), room: Room, mac: Mac }).strict();
export type PairDone = z.infer<typeof PairDone>;

export function newPairingCode(): string {
  let code = '';
  for (let i = 0; i < CODE_CHARS; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)] ?? 'A';
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}

/** As typed: any case, with or without the dashes or spaces. */
export function normaliseCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Where the two devices meet at the relay. Derived from the code, but the code cannot be read back from it cheaply by a bystander without guessing. */
export function pairingRoom(code: string): string {
  return createHash('sha256').update('waivebot-relay room v1|').update(normaliseCode(code)).digest('hex').slice(0, 32);
}

function codeKey(code: string): Buffer {
  return hkdf(Buffer.from(normaliseCode(code), 'utf8'), Buffer.from('waivebot-relay pairing v1', 'utf8'), 'transcript mac');
}

type HelloSaid = Pick<PairHello, 'room' | 'name' | 'agree' | 'sign' | 'commit'>;
type ReplySaid = Pick<PairReply, 'name' | 'agree' | 'sign' | 'nonce'>;

/** The fingerprint of a random value. Tied to the room so a value cannot be reused from another pairing. */
function commitTo(room: string, nonce: string): string {
  return b64u(createHash('sha256').update('waivebot-relay commit v2|').update(room).update('|').update(nonce).digest());
}

function helloTranscript(m: HelloSaid): Buffer {
  return Buffer.from(JSON.stringify(['waivebot-pair-hello', 2, m.room, m.name, m.agree, m.sign, m.commit]), 'utf8');
}

function replyTranscript(hello: HelloSaid, reply: ReplySaid): Buffer {
  return Buffer.from(JSON.stringify(['waivebot-pair-reply', 2, hello.room, hello.name, hello.agree, hello.sign, hello.commit, reply.name, reply.agree, reply.sign, reply.nonce]), 'utf8');
}

/** Everything said, including the value that was hidden at first. The digits and the last message are made from this. */
function fullTranscript(hello: HelloSaid, reply: ReplySaid, revealed: string): Buffer {
  return Buffer.from(JSON.stringify(['waivebot-pair-full', 2, hello.room, hello.name, hello.agree, hello.sign, hello.commit, reply.name, reply.agree, reply.sign, reply.nonce, revealed]), 'utf8');
}

/** Six digits from the secret both keys agree on and everything that was said. */
export function shortAuthString(secret: Uint8Array, transcript: Uint8Array): string {
  const digest = hmac(secret, Buffer.concat([Buffer.from('waivebot-relay sas v1|', 'utf8'), transcript]));
  // 48 bits reduced to six digits: the bias is far below anything a person could use.
  return String(digest.readUIntBE(0, 6) % 1_000_000).padStart(6, '0');
}

function doneMac(secret: Uint8Array, transcript: Uint8Array): string {
  return b64u(hmac(secret, Buffer.concat([Buffer.from('waivebot-relay done v1|', 'utf8'), transcript])));
}

function publicOf(m: { agree: string; sign: string }): DevicePublic | null {
  const agreePublic = fromB64u(m.agree);
  const signPublic = fromB64u(m.sign);
  if (agreePublic?.byteLength !== 32 || signPublic?.byteLength !== 32) return null;
  return { agreePublic, signPublic };
}

export interface PairedPeer {
  id: string;
  name: string;
  fingerprint: string;
  public: DevicePublic;
  /** The pair's secret: goes to the vault, never to disk in the clear, never to the page. */
  secret: Uint8Array;
}

export type PairingRefusal = 'expired' | 'malformed' | 'wrong-room' | 'wrong-code' | 'bad-signature' | 'bad-key' | 'used' | 'burned' | 'no-peer' | 'wrong-digits' | 'own-device' | 'bad-reveal';

export interface PairingHost {
  readonly code: string;
  readonly room: string;
  readonly expiresAt: Date;
  /** The six digits, once the other device has said hello and then revealed its random value. */
  sas(): string | undefined;
  /** False once it expired, was burned, or finished. */
  alive(): boolean;
  /** No digits yet: they must not exist before the other device is held to the value it committed to. */
  receiveHello(body: unknown): { ok: true; reply: PairReply } | { ok: false; reason: PairingRefusal };
  /** The other device opens its commitment. A value that does not fit ends the pairing: there is no second try at the digits. */
  receiveReveal(body: unknown): { ok: true; sas: string } | { ok: false; reason: PairingRefusal };
  /** The owner's confirmation. A wrong answer ends the pairing; nothing was stored and nothing will be. */
  confirm(sas: string): { ok: true; peer: PairedPeer; done: PairDone } | { ok: false; reason: PairingRefusal };
}

export interface PairingHostOptions {
  device: DeviceKeys;
  /** What this computer calls itself to the other device. */
  name: string;
  now(): Date;
  ttlMs?: number;
  /** Tests only. */
  code?: string;
}

export function createPairingHost(options: PairingHostOptions): PairingHost {
  const code = options.code ?? newPairingCode();
  const room = pairingRoom(code);
  const expiresAt = new Date(options.now().getTime() + (options.ttlMs ?? PAIRING_TTL_MS));
  const mine: DevicePublic = { agreePublic: options.device.agreePublic, signPublic: options.device.signPublic };
  let badTries = 0;
  let dead = false;
  let awaiting: { peer: PairedPeer; hello: HelloSaid; said: ReplySaid } | null = null;
  let pending: { peer: PairedPeer; sas: string; transcript: Buffer } | null = null;

  const expired = (): boolean => options.now().getTime() >= expiresAt.getTime();

  return {
    code,
    room,
    expiresAt,
    sas: () => (dead || expired() ? undefined : pending?.sas),
    alive: () => !dead && !expired(),
    receiveHello(body) {
      if (dead) return { ok: false, reason: 'burned' };
      if (expired()) return { ok: false, reason: 'expired' };
      // One hello per code: a second device cannot join a pairing the owner is already looking at.
      if (pending !== null || awaiting !== null) return { ok: false, reason: 'used' };
      const parsed = PairHello.safeParse(body);
      if (!parsed.success) return { ok: false, reason: 'malformed' };
      const hello = parsed.data;
      if (hello.room !== room) return { ok: false, reason: 'wrong-room' };
      const transcript1 = helloTranscript(hello);
      const mac = fromB64u(hello.mac);
      if (mac === null || !sameBytes(mac, hmac(codeKey(code), transcript1))) {
        badTries += 1;
        if (badTries >= PAIRING_MAX_BAD_TRIES) dead = true;
        return { ok: false, reason: 'wrong-code' };
      }
      const theirs = publicOf(hello);
      const sig = fromB64u(hello.sig);
      if (theirs === null || sig === null || !verifyDetached(theirs.signPublic, transcript1, sig)) return { ok: false, reason: 'bad-signature' };
      if (deviceId(theirs) === deviceId(mine)) return { ok: false, reason: 'own-device' };
      let secret: Buffer;
      try {
        secret = pairSecret(options.device.agreePrivate, mine, theirs);
      } catch {
        return { ok: false, reason: 'bad-key' };
      }
      const said = { name: options.name.slice(0, 60), agree: b64u(mine.agreePublic), sign: b64u(mine.signPublic), nonce: b64u(randomBytes(16)) };
      const transcript2 = replyTranscript(hello, said);
      const reply: PairReply = { t: 'reply', room, ...said, mac: b64u(hmac(codeKey(code), transcript2)), sig: b64u(signDetached(options.device.signPrivate, transcript2)) };
      awaiting = { peer: { id: deviceId(theirs), name: hello.name, fingerprint: fingerprint(theirs), public: theirs, secret }, hello, said };
      return { ok: true, reply };
    },
    receiveReveal(body) {
      if (dead) return { ok: false, reason: 'burned' };
      if (expired()) return { ok: false, reason: 'expired' };
      if (pending !== null) return { ok: false, reason: 'used' };
      if (awaiting === null) return { ok: false, reason: 'no-peer' };
      const parsed = PairReveal.safeParse(body);
      if (!parsed.success) return { ok: false, reason: 'malformed' };
      if (parsed.data.room !== room) return { ok: false, reason: 'wrong-room' };
      const { peer, hello, said } = awaiting;
      const transcript = fullTranscript(hello, said, parsed.data.nonce);
      const mac = fromB64u(parsed.data.mac);
      const fits = sameBytes(Buffer.from(commitTo(room, parsed.data.nonce), 'utf8'), Buffer.from(hello.commit, 'utf8'));
      if (!fits || mac === null || !sameBytes(mac, hmac(codeKey(code), transcript))) {
        // One reveal per pairing. A second try would let the sender look for a value whose digits suit it.
        dead = true;
        awaiting = null;
        return { ok: false, reason: 'bad-reveal' };
      }
      const sas = shortAuthString(peer.secret, transcript);
      awaiting = null;
      pending = { peer, sas, transcript };
      return { ok: true, sas };
    },
    confirm(sas) {
      if (dead) return { ok: false, reason: 'burned' };
      if (expired()) return { ok: false, reason: 'expired' };
      if (pending === null) return { ok: false, reason: 'no-peer' };
      const { peer, transcript } = pending;
      const right = typeof sas === 'string' && /^\d{6}$/.test(sas) && sameBytes(Buffer.from(sas, 'utf8'), Buffer.from(pending.sas, 'utf8'));
      // Either way this code has done its work.
      dead = true;
      pending = null;
      if (!right) return { ok: false, reason: 'wrong-digits' };
      return { ok: true, peer, done: { t: 'done', room, mac: doneMac(peer.secret, transcript) } };
    },
  };
}

/** The other device's half. In this repository only the scripted peer of the mock relay uses it. */
export interface PairingGuest {
  hello(): PairHello;
  /** Checks the host's reply. On success: the six digits to show, and the reveal to send back so the host can show them too. Answers once: a second reply could be a search for digits. */
  receiveReply(body: unknown): { ok: true; sas: string; reveal: PairReveal } | { ok: false; reason: PairingRefusal };
  receiveDone(body: unknown): { ok: true; peer: PairedPeer } | { ok: false; reason: PairingRefusal };
}

export function createPairingGuest(options: { device: DeviceKeys; name: string; code: string }): PairingGuest {
  const room = pairingRoom(options.code);
  const mine: DevicePublic = { agreePublic: options.device.agreePublic, signPublic: options.device.signPublic };
  const nonce = b64u(randomBytes(16));
  const said: HelloSaid = { room, name: options.name, agree: b64u(mine.agreePublic), sign: b64u(mine.signPublic), commit: commitTo(room, nonce) };
  const transcript1 = helloTranscript(said);
  let pending: { peer: PairedPeer; transcript: Buffer } | null = null;
  let answered = false;
  return {
    hello: () => ({ t: 'hello', ...said, mac: b64u(hmac(codeKey(options.code), transcript1)), sig: b64u(signDetached(options.device.signPrivate, transcript1)) }),
    receiveReply(body) {
      // The hidden value is given away with the first good reply; after that any other reply was chosen knowing it.
      if (answered) return { ok: false, reason: 'used' };
      const parsed = PairReply.safeParse(body);
      if (!parsed.success) return { ok: false, reason: 'malformed' };
      const reply = parsed.data;
      if (reply.room !== room) return { ok: false, reason: 'wrong-room' };
      const transcript2 = replyTranscript(said, reply);
      const mac = fromB64u(reply.mac);
      if (mac === null || !sameBytes(mac, hmac(codeKey(options.code), transcript2))) return { ok: false, reason: 'wrong-code' };
      const theirs = publicOf(reply);
      const sig = fromB64u(reply.sig);
      if (theirs === null || sig === null || !verifyDetached(theirs.signPublic, transcript2, sig)) return { ok: false, reason: 'bad-signature' };
      let secret: Buffer;
      try {
        secret = pairSecret(options.device.agreePrivate, mine, theirs);
      } catch {
        return { ok: false, reason: 'bad-key' };
      }
      const transcript = fullTranscript(said, reply, nonce);
      answered = true;
      pending = { peer: { id: deviceId(theirs), name: reply.name, fingerprint: fingerprint(theirs), public: theirs, secret }, transcript };
      return { ok: true, sas: shortAuthString(secret, transcript), reveal: { t: 'reveal', room, nonce, mac: b64u(hmac(codeKey(options.code), transcript)) } };
    },
    receiveDone(body) {
      const parsed = PairDone.safeParse(body);
      if (!parsed.success || pending === null) return { ok: false, reason: parsed.success ? 'no-peer' : 'malformed' };
      const mac = fromB64u(parsed.data.mac);
      if (parsed.data.room !== room || mac === null || !sameBytes(mac, fromB64u(doneMac(pending.peer.secret, pending.transcript)) ?? Buffer.alloc(0))) return { ok: false, reason: 'wrong-code' };
      return { ok: true, peer: pending.peer };
    },
  };
}

/** Plain words for the owner. */
export function pairingRefusalText(reason: PairingRefusal): string {
  switch (reason) {
    case 'expired':
      return 'That pairing code has run out. Start again to get a new one.';
    case 'wrong-digits':
      return 'The six digits did not match, so the device was not paired. Start again, and only confirm when both screens show the same digits.';
    case 'no-peer':
      return 'No device has answered yet. Enter the pairing code on the other device first.';
    case 'burned':
    case 'used':
      return 'That pairing code can no longer be used. Start again to get a new one.';
    case 'own-device':
      return 'This computer cannot be paired with itself.';
    default:
      return 'The other device could not be paired. Start again to get a new code.';
  }
}
