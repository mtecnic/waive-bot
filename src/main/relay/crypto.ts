import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, timingSafeEqual, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * The cryptography of the relay client (Pro groundwork). Node's own
 * primitives only, no package:
 *
 *   X25519 (RFC 7748)            the device key two paired devices agree a secret with
 *   HKDF-SHA256 (RFC 5869)       one sending key per direction, per peer
 *   AES-256-GCM (NIST SP 800-38D) every payload, with the envelope header as associated data;
 *                                chosen because the runtime the app ships in (Electron) offers it,
 *                                which it does not for ChaCha20-Poly1305
 *   Ed25519 (RFC 8032)           the device's signature in pairing, and licence tokens
 *
 * NO RELAY EXISTS. This has been tested against the RFCs' own vectors and
 * against itself; it has not been reviewed by a cryptographer and has never
 * spoken to another implementation.
 */

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;

// The fixed DER wrappers around a raw 32-byte key (RFC 8410), so raw keys can be stored and compared.
const X25519_PRIVATE_DER = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_PUBLIC_DER = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_PRIVATE_DER = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_PUBLIC_DER = Buffer.from('302a300506032b6570032100', 'hex');

export class RelayCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayCryptoError';
  }
}

function raw32(value: Uint8Array, what: string): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength !== KEY_BYTES) throw new RelayCryptoError(`${what} must be 32 bytes.`);
  return Buffer.from(value);
}

function privateKey(prefix: Buffer, raw: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([prefix, raw32(raw, 'A private key')]), format: 'der', type: 'pkcs8' });
}

function publicKey(prefix: Buffer, raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([prefix, raw32(raw, 'A public key')]), format: 'der', type: 'spki' });
}

function rawOf(key: KeyObject, kind: 'private' | 'public'): Buffer {
  const der = kind === 'private' ? key.export({ format: 'der', type: 'pkcs8' }) : key.export({ format: 'der', type: 'spki' });
  return Buffer.from(der.subarray(der.byteLength - KEY_BYTES));
}

export function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** Null for anything that is not canonical base64url: a second spelling of the same bytes is refused. */
export function fromB64u(text: string): Buffer | null {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

/** The two private halves of a device, as they are kept in the vault, and the public halves that may be shown. */
export interface DeviceKeys {
  /** X25519 private key, raw. */
  agreePrivate: Uint8Array;
  /** X25519 public key, raw. */
  agreePublic: Uint8Array;
  /** Ed25519 private key (seed), raw. */
  signPrivate: Uint8Array;
  /** Ed25519 public key, raw. */
  signPublic: Uint8Array;
}

export interface DevicePublic {
  agreePublic: Uint8Array;
  signPublic: Uint8Array;
}

export function generateDeviceKeys(): DeviceKeys {
  const agree = generateKeyPairSync('x25519');
  const signing = generateKeyPairSync('ed25519');
  return {
    agreePrivate: rawOf(agree.privateKey, 'private'),
    agreePublic: rawOf(agree.publicKey, 'public'),
    signPrivate: rawOf(signing.privateKey, 'private'),
    signPublic: rawOf(signing.publicKey, 'public'),
  };
}

export function x25519PublicFromPrivate(privateRaw: Uint8Array): Buffer {
  return rawOf(createPublicKey(privateKey(X25519_PRIVATE_DER, privateRaw)), 'public');
}

export function ed25519PublicFromPrivate(privateRaw: Uint8Array): Buffer {
  return rawOf(createPublicKey(privateKey(ED25519_PRIVATE_DER, privateRaw)), 'public');
}

/** The vault's form of a device: one JSON string. Null for anything else, or for halves that do not belong together. */
export function serialiseDeviceKeys(keys: DeviceKeys): string {
  return JSON.stringify({ v: 1, agree: b64u(keys.agreePrivate), sign: b64u(keys.signPrivate) });
}

export function parseDeviceKeys(text: string | null): DeviceKeys | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { v, agree, sign: signing } = parsed as { v?: unknown; agree?: unknown; sign?: unknown };
    if (v !== 1 || typeof agree !== 'string' || typeof signing !== 'string') return null;
    const agreePrivate = fromB64u(agree);
    const signPrivate = fromB64u(signing);
    if (agreePrivate?.byteLength !== KEY_BYTES || signPrivate?.byteLength !== KEY_BYTES) return null;
    return { agreePrivate, agreePublic: x25519PublicFromPrivate(agreePrivate), signPrivate, signPublic: ed25519PublicFromPrivate(signPrivate) };
  } catch {
    return null;
  }
}

/** A device's id: the first 32 hex digits of the SHA-256 of its two public keys. Changing either key changes the id. */
export function deviceId(device: DevicePublic): string {
  return createHash('sha256').update('waivebot-relay device v1').update(raw32(device.agreePublic, 'A public key')).update(raw32(device.signPublic, 'A public key')).digest('hex').slice(0, 32);
}

/** A short form of the public keys for the owner to compare by eye: five groups of four. */
export function fingerprint(device: DevicePublic): string {
  const hex = createHash('sha256').update('waivebot-relay fingerprint v1').update(raw32(device.agreePublic, 'A public key')).update(raw32(device.signPublic, 'A public key')).digest('hex');
  return (hex.slice(0, 20).match(/.{4}/g) ?? []).join(' ');
}

/**
 * The X25519 shared secret. An all-zero result (the other side sent a
 * low-order point, so the "secret" is known to everyone) is refused.
 */
export function agree(myPrivate: Uint8Array, theirPublic: Uint8Array): Buffer {
  let secret: Buffer;
  try {
    secret = diffieHellman({ privateKey: privateKey(X25519_PRIVATE_DER, myPrivate), publicKey: publicKey(X25519_PUBLIC_DER, theirPublic) });
  } catch {
    throw new RelayCryptoError('The two keys could not be combined.');
  }
  if (secret.every((byte) => byte === 0)) throw new RelayCryptoError('The other device sent a key that cannot be used.');
  return secret;
}

export function hkdf(secret: Uint8Array, salt: Uint8Array, info: string | Uint8Array, length = KEY_BYTES): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, salt, typeof info === 'string' ? Buffer.from(info, 'utf8') : info, length));
}

/**
 * The secret two paired devices share, bound to both identities: stored in
 * the vault per peer, and deleted on unpair. The salt is the two device ids
 * in a fixed order, so both sides compute the same value.
 */
export function pairSecret(myPrivate: Uint8Array, mine: DevicePublic, theirs: DevicePublic): Buffer {
  const ids = [deviceId(mine), deviceId(theirs)].sort();
  return hkdf(agree(myPrivate, theirs.agreePublic), Buffer.from(ids.join('|'), 'utf8'), 'waivebot-relay pair v1');
}

/**
 * The key for messages from one device to the other. Each direction has its
 * own, so a message cannot be turned around and handed back to its sender.
 */
export function directionKey(secret: Uint8Array, fromId: string, toId: string): Buffer {
  return hkdf(secret, Buffer.alloc(0), `waivebot-relay msg v1|${fromId}>${toId}`);
}

/** AES-256-GCM with a 12-byte nonce. Returns the ciphertext with its 16-byte tag at the end. */
export function aeadSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Buffer {
  if (key.byteLength !== KEY_BYTES || nonce.byteLength !== NONCE_BYTES) throw new RelayCryptoError('Wrong key or nonce size.');
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

/** Null when anything does not verify: the key, the nonce, the associated data or a single bit of the message. */
export function aeadOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Buffer | null {
  if (key.byteLength !== KEY_BYTES || nonce.byteLength !== NONCE_BYTES || sealed.byteLength < TAG_BYTES) return null;
  try {
    const body = sealed.subarray(0, sealed.byteLength - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.byteLength - TAG_BYTES));
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  }
}

export function freshNonce(): Buffer {
  return randomBytes(NONCE_BYTES);
}

export function signDetached(signPrivate: Uint8Array, message: Uint8Array): Buffer {
  return sign(null, message, privateKey(ED25519_PRIVATE_DER, signPrivate));
}

/** False for a wrong signature, a wrong key, or a key or signature of the wrong size. Never throws. */
export function verifyDetached(signPublic: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (signPublic.byteLength !== KEY_BYTES || signature.byteLength !== 64) return false;
  try {
    return verify(null, message, publicKey(ED25519_PUBLIC_DER, signPublic), signature);
  } catch {
    return false;
  }
}

export function hmac(key: Uint8Array, message: Uint8Array | string): Buffer {
  return createHmac('sha256', key).update(message).digest();
}

/** Constant-time comparison; false for different lengths. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}
