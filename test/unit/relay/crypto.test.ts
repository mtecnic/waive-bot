import { describe, expect, it } from 'vitest';
import {
  RelayCryptoError,
  aeadOpen,
  aeadSeal,
  agree,
  b64u,
  deviceId,
  directionKey,
  ed25519PublicFromPrivate,
  fingerprint,
  freshNonce,
  fromB64u,
  generateDeviceKeys,
  hkdf,
  pairSecret,
  parseDeviceKeys,
  sameBytes,
  serialiseDeviceKeys,
  signDetached,
  verifyDetached,
  x25519PublicFromPrivate,
} from '../../../src/main/relay/crypto';

const hex = (text: string): Buffer => Buffer.from(text.replace(/\s+/g, ''), 'hex');

describe('relay crypto: the RFCs\' own vectors', () => {
  it('X25519 (RFC 7748, section 6.1)', () => {
    const alicePrivate = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    const alicePublic = hex('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
    const bobPrivate = hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
    const bobPublic = hex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
    const shared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';
    expect(x25519PublicFromPrivate(alicePrivate).toString('hex')).toBe(alicePublic.toString('hex'));
    expect(x25519PublicFromPrivate(bobPrivate).toString('hex')).toBe(bobPublic.toString('hex'));
    expect(agree(alicePrivate, bobPublic).toString('hex')).toBe(shared);
    expect(agree(bobPrivate, alicePublic).toString('hex')).toBe(shared);
  });

  it('HKDF-SHA256 (RFC 5869, test case 1)', () => {
    const okm = hkdf(hex('0b'.repeat(22)), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42);
    expect(okm.toString('hex')).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
  });

  it('AES-256-GCM (the GCM specification\'s test case 16: 256-bit key, 96-bit nonce, associated data)', () => {
    const key = hex('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308');
    const nonce = hex('cafebabefacedbaddecaf888');
    const aad = hex('feedfacedeadbeeffeedfacedeadbeefabaddad2');
    const plain = hex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39');
    const sealed = aeadSeal(key, nonce, aad, plain);
    expect(sealed.subarray(0, sealed.length - 16).toString('hex')).toBe('522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662');
    expect(sealed.subarray(sealed.length - 16).toString('hex')).toBe('76fc6ece0f4e1768cddf8853bb2d551b');
    expect(aeadOpen(key, nonce, aad, sealed)?.equals(plain)).toBe(true);
  });

  it('Ed25519 (RFC 8032, section 7.1, test 1)', () => {
    const secret = hex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    const pub = hex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const signature = 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';
    expect(ed25519PublicFromPrivate(secret).toString('hex')).toBe(pub.toString('hex'));
    expect(signDetached(secret, Buffer.alloc(0)).toString('hex')).toBe(signature);
    expect(verifyDetached(pub, Buffer.alloc(0), hex(signature))).toBe(true);
    expect(verifyDetached(pub, Buffer.from('x'), hex(signature))).toBe(false);
  });
});

describe('relay crypto: round trips and tampering', () => {
  const key = hkdf(Buffer.from('k'), Buffer.alloc(0), 'test');
  const aad = Buffer.from('header');
  const plain = Buffer.from('the payload');

  it('opens what it sealed, and nothing else', () => {
    const nonce = freshNonce();
    const sealed = aeadSeal(key, nonce, aad, plain);
    expect(aeadOpen(key, nonce, aad, sealed)?.equals(plain)).toBe(true);
    // The associated data (the envelope header).
    expect(aeadOpen(key, nonce, Buffer.from('headeR'), sealed)).toBeNull();
    // The body, one bit.
    const flipped = Buffer.from(sealed);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(aeadOpen(key, nonce, aad, flipped)).toBeNull();
    // The tag.
    const badTag = Buffer.from(sealed);
    badTag[badTag.length - 1] = (badTag[badTag.length - 1] ?? 0) ^ 1;
    expect(aeadOpen(key, nonce, aad, badTag)).toBeNull();
    // The nonce.
    expect(aeadOpen(key, freshNonce(), aad, sealed)).toBeNull();
    // The key.
    expect(aeadOpen(hkdf(Buffer.from('other'), Buffer.alloc(0), 'test'), nonce, aad, sealed)).toBeNull();
    // Cut short.
    expect(aeadOpen(key, nonce, aad, sealed.subarray(0, 10))).toBeNull();
    expect(() => aeadSeal(key, Buffer.alloc(8), aad, plain)).toThrow(RelayCryptoError);
  });

  it('a nonce is fresh every time', () => {
    const seen = new Set(Array.from({ length: 500 }, () => freshNonce().toString('hex')));
    expect(seen.size).toBe(500);
    expect(freshNonce()).toHaveLength(12);
  });

  it('two devices agree on one secret, and each direction has its own key', () => {
    const a = generateDeviceKeys();
    const b = generateDeviceKeys();
    const c = generateDeviceKeys();
    const ab = pairSecret(a.agreePrivate, a, b);
    const ba = pairSecret(b.agreePrivate, b, a);
    expect(ab.equals(ba)).toBe(true);
    expect(pairSecret(c.agreePrivate, c, b).equals(ab)).toBe(false);
    const idA = deviceId(a);
    const idB = deviceId(b);
    const there = directionKey(ab, idA, idB);
    const back = directionKey(ab, idB, idA);
    expect(there.equals(back)).toBe(false);
    // A message cannot be turned around and handed back to its sender.
    const nonce = freshNonce();
    expect(aeadOpen(back, nonce, aad, aeadSeal(there, nonce, aad, plain))).toBeNull();
  });

  it('a key that gives everyone the same secret is refused', () => {
    const a = generateDeviceKeys();
    expect(() => agree(a.agreePrivate, Buffer.alloc(32))).toThrow(RelayCryptoError);
    expect(() => agree(a.agreePrivate, Buffer.alloc(31))).toThrow(RelayCryptoError);
  });

  it('ids and fingerprints follow the public keys', () => {
    const a = generateDeviceKeys();
    const b = generateDeviceKeys();
    expect(deviceId(a)).toMatch(/^[0-9a-f]{32}$/);
    expect(deviceId(a)).not.toBe(deviceId(b));
    expect(deviceId({ agreePublic: a.agreePublic, signPublic: b.signPublic })).not.toBe(deviceId(a));
    expect(fingerprint(a)).toMatch(/^([0-9a-f]{4} ){4}[0-9a-f]{4}$/);
  });

  it('a device survives the trip through the vault, and damage does not', () => {
    const keys = generateDeviceKeys();
    const back = parseDeviceKeys(serialiseDeviceKeys(keys));
    expect(back !== null && deviceId(back)).toBe(deviceId(keys));
    expect(Buffer.from(back?.signPrivate ?? []).equals(Buffer.from(keys.signPrivate))).toBe(true);
    // Only the private halves are stored; the public ones are worked out again.
    expect(Object.keys(JSON.parse(serialiseDeviceKeys(keys)) as object).sort()).toEqual(['agree', 'sign', 'v']);
    for (const bad of [null, '', 'not json', '{}', '{"v":1,"agree":"AAAA","sign":"AAAA"}', '{"v":2}']) expect(parseDeviceKeys(bad)).toBeNull();
  });

  it('signatures: wrong key, wrong size and garbage are all just "no"', () => {
    const a = generateDeviceKeys();
    const b = generateDeviceKeys();
    const message = Buffer.from('hello');
    const sig = signDetached(a.signPrivate, message);
    expect(verifyDetached(a.signPublic, message, sig)).toBe(true);
    expect(verifyDetached(b.signPublic, message, sig)).toBe(false);
    expect(verifyDetached(a.signPublic, message, sig.subarray(0, 63))).toBe(false);
    expect(verifyDetached(Buffer.alloc(5), message, sig)).toBe(false);
    expect(sameBytes(Buffer.from('ab'), Buffer.from('ab'))).toBe(true);
    expect(sameBytes(Buffer.from('ab'), Buffer.from('abc'))).toBe(false);
  });

  it('base64url has one spelling', () => {
    expect(fromB64u(b64u(Buffer.from([1, 2, 3])))?.toString('hex')).toBe('010203');
    expect(fromB64u('AQID=')).toBeNull();
    expect(fromB64u('AQI+')).toBeNull();
    // The same bytes with stray low bits set.
    expect(fromB64u('AQJ')).toBeNull();
  });
});
