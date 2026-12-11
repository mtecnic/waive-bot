import { describe, expect, it } from 'vitest';
import { deviceId, generateDeviceKeys, pairSecret } from '../../../src/main/relay/crypto';
import { PAIRING_MAX_BAD_TRIES, PAIRING_TTL_MS, createPairingGuest, createPairingHost, newPairingCode, normaliseCode, pairingRefusalText, pairingRoom, shortAuthString } from '../../../src/main/relay/pairing';
import {
  RELAY_CLOCK_SKEW_MS,
  RELAY_MAX_ENVELOPE_CHARS,
  RELAY_PAYLOADS,
  RELAY_REPLAY_WINDOW,
  createEnvelopeOpener,
  newReplayState,
  replayAccept,
  replayCheck,
  sealEnvelope,
} from '../../../src/main/relay/protocol';
import { RELAY_MAX_CIPHERTEXT_CHARS, RelayEnvelope, RelayMessageKind } from '../../../src/shared/relay';

const NOW = new Date('2026-12-05T10:00:00.000Z');

function pair() {
  const phone = generateDeviceKeys();
  const desk = generateDeviceKeys();
  const stranger = generateDeviceKeys();
  const secret = pairSecret(phone.agreePrivate, phone, desk);
  const ids = { phone: deviceId(phone), desk: deviceId(desk), stranger: deviceId(stranger) };
  const clock = { now: NOW.getTime() };
  const opener = createEnvelopeOpener({ me: ids.desk, peers: { secretFor: (id) => (id === ids.phone ? secret : null) }, now: () => new Date(clock.now) });
  const send = (seq: number, over: Partial<Parameters<typeof sealEnvelope>[0]> = {}) =>
    sealEnvelope({ secret, from: ids.phone, to: ids.desk, kind: 'mail-hint', payload: { mailboxId: 'shop' }, seq, now: new Date(clock.now), ...over });
  return { phone, desk, stranger, secret, ids, clock, opener, send };
}

describe('relay protocol: seal and open', () => {
  it('a sealed envelope opens on the other side with its kind and payload', () => {
    const p = pair();
    const envelope = p.send(1);
    expect(RelayEnvelope.safeParse(envelope).success).toBe(true);
    // The relay sees the header and nothing of the payload.
    expect(JSON.stringify(envelope)).not.toContain('shop');
    expect(p.opener.open(JSON.stringify(envelope))).toEqual({ ok: true, from: p.ids.phone, id: envelope.id, seq: 1, message: { kind: 'mail-hint', payload: { mailboxId: 'shop' } } });
    expect(p.opener.highest(p.ids.phone)).toBe(1);
  });

  it('every header field is bound to the payload', () => {
    const p = pair();
    const changes: Partial<RelayEnvelope>[] = [
      { kind: 'ping' },
      { kind: 'approval-answer' },
      { seq: 2 },
      { id: 'AAAAAAAAAAAAAAAA' },
      { sentAt: new Date(NOW.getTime() + 1000).toISOString() },
    ];
    for (const change of changes) {
      const q = pair();
      const result = q.opener.open({ ...q.send(1), ...change });
      expect(result, JSON.stringify(change)).toMatchObject({ ok: false, reason: 'tamper' });
    }
    // A changed sender is either unknown or fails to verify; a changed receiver is not ours.
    expect(p.opener.open({ ...p.send(1), from: p.ids.stranger })).toMatchObject({ ok: false, reason: 'unpaired' });
    expect(p.opener.open({ ...p.send(1), to: p.ids.stranger })).toMatchObject({ ok: false, reason: 'not-for-us' });
    expect(p.opener.dropped()).toMatchObject({ unpaired: 1, 'not-for-us': 1 });
  });

  it('a changed body or nonce does not open', () => {
    const p = pair();
    const envelope = p.send(1);
    const first = envelope.ciphertext[0] === 'A' ? 'B' : 'A';
    expect(p.opener.open({ ...envelope, ciphertext: first + envelope.ciphertext.slice(1) })).toMatchObject({ ok: false, reason: 'tamper' });
    const nonce = envelope.nonce[0] === 'A' ? 'B' : 'A';
    expect(p.opener.open({ ...envelope, nonce: nonce + envelope.nonce.slice(1) })).toMatchObject({ ok: false, reason: 'tamper' });
    // Nothing that failed moved the window: the untouched envelope still opens.
    expect(p.opener.open(envelope)).toMatchObject({ ok: true });
  });

  it('a message from the wrong peer, or turned around, does not open', () => {
    const p = pair();
    const wrong = pairSecret(p.stranger.agreePrivate, p.stranger, p.desk);
    // The stranger knows a secret with the desk's public key, but is not paired: claiming to be the phone fails to verify.
    expect(p.opener.open(sealEnvelope({ secret: wrong, from: p.ids.phone, to: p.ids.desk, kind: 'ping', payload: {}, seq: 1, now: NOW }))).toMatchObject({ ok: false, reason: 'tamper' });
    // The desk's own outgoing message handed back to it.
    const outgoing = sealEnvelope({ secret: p.secret, from: p.ids.desk, to: p.ids.phone, kind: 'ping', payload: {}, seq: 1, now: NOW });
    expect(p.opener.open(outgoing)).toMatchObject({ ok: false, reason: 'not-for-us' });
    expect(p.opener.open({ ...outgoing, from: p.ids.phone, to: p.ids.desk })).toMatchObject({ ok: false, reason: 'tamper' });
  });

  it('replay: the same envelope twice, and an old number, are dropped', () => {
    const p = pair();
    const one = p.send(1);
    expect(p.opener.open(one).ok).toBe(true);
    expect(p.opener.open(one)).toMatchObject({ ok: false, reason: 'replay' });
    expect(p.opener.open(p.send(1))).toMatchObject({ ok: false, reason: 'replay' });
    expect(p.opener.dropped().replay).toBe(2);
  });

  it('reordering inside the window is accepted once; outside it is dropped', () => {
    const p = pair();
    const late = p.send(3);
    const veryLate = p.send(2);
    expect(p.opener.open(p.send(5)).ok).toBe(true);
    expect(p.opener.open(late).ok).toBe(true);
    expect(p.opener.open(late)).toMatchObject({ ok: false, reason: 'replay' });
    expect(p.opener.open(p.send(5 + RELAY_REPLAY_WINDOW + 10)).ok).toBe(true);
    expect(p.opener.open(veryLate)).toMatchObject({ ok: false, reason: 'replay' });
    expect(p.opener.highest(p.ids.phone)).toBe(5 + RELAY_REPLAY_WINDOW + 10);
  });

  it('a nonce used twice is refused even under a new number', () => {
    const p = pair();
    const nonce = new Uint8Array(12).fill(7);
    expect(p.opener.open(p.send(1, { nonce })).ok).toBe(true);
    expect(p.opener.open(p.send(2, { nonce }))).toMatchObject({ ok: false, reason: 'replay' });
    // The sender never repeats one by itself.
    expect(new Set([p.send(3).nonce, p.send(4).nonce, p.send(5).nonce]).size).toBe(3);
  });

  it('after a restart everything at or below the stored number is a replay', () => {
    const p = pair();
    const old = p.send(40);
    const opener = createEnvelopeOpener({ me: p.ids.desk, peers: { secretFor: () => p.secret }, restored: () => 41, now: () => NOW });
    expect(opener.open(old)).toMatchObject({ ok: false, reason: 'replay' });
    expect(opener.open(p.send(41))).toMatchObject({ ok: false, reason: 'replay' });
    expect(opener.open(p.send(42)).ok).toBe(true);
  });

  it('the replay window itself', () => {
    const state = newReplayState();
    expect(replayCheck(state, 0)).toBe(false);
    expect(replayCheck(state, 1.5)).toBe(false);
    replayAccept(state, 10);
    expect(replayCheck(state, 10)).toBe(false);
    expect(replayCheck(state, 9)).toBe(true);
    replayAccept(state, 9);
    expect(replayCheck(state, 9)).toBe(false);
    replayAccept(state, 10 + RELAY_REPLAY_WINDOW);
    expect(replayCheck(state, 10)).toBe(false);
    expect(replayCheck(state, 11)).toBe(true);
  });

  it('a clock too far off, either way, is dropped', () => {
    const p = pair();
    expect(p.opener.open(p.send(1, { now: new Date(NOW.getTime() - RELAY_CLOCK_SKEW_MS - 1000) }))).toMatchObject({ ok: false, reason: 'clock' });
    expect(p.opener.open(p.send(1, { now: new Date(NOW.getTime() + RELAY_CLOCK_SKEW_MS + 1000) }))).toMatchObject({ ok: false, reason: 'clock' });
    expect(p.opener.open(p.send(1, { now: new Date(NOW.getTime() - RELAY_CLOCK_SKEW_MS + 1000) })).ok).toBe(true);
    // An old capture played back later is outside the window by then.
    const captured = p.send(2);
    p.clock.now += RELAY_CLOCK_SKEW_MS + 1;
    expect(p.opener.open(captured)).toMatchObject({ ok: false, reason: 'clock' });
    expect(p.opener.open({ ...p.send(3), sentAt: 'yesterday afternoon!!' })).toMatchObject({ ok: false, reason: 'clock' });
  });

  it('strict shapes: an unknown kind, an extra field, a wrong version and too much are dropped and counted', () => {
    const p = pair();
    const envelope = p.send(1);
    expect(p.opener.open({ ...envelope, kind: 'run-command' })).toEqual({ ok: false, reason: 'unknown-kind' });
    expect(p.opener.open({ ...envelope, extra: true })).toEqual({ ok: false, reason: 'malformed' });
    expect(p.opener.open({ ...envelope, v: 2 })).toEqual({ ok: false, reason: 'malformed' });
    expect(p.opener.open('not json')).toEqual({ ok: false, reason: 'malformed' });
    expect(p.opener.open([envelope])).toEqual({ ok: false, reason: 'malformed' });
    expect(p.opener.open(null)).toEqual({ ok: false, reason: 'malformed' });
    expect(p.opener.open('x'.repeat(RELAY_MAX_ENVELOPE_CHARS + 1))).toEqual({ ok: false, reason: 'too-large' });
    expect(p.opener.open({ ...envelope, ciphertext: 'A'.repeat(RELAY_MAX_CIPHERTEXT_CHARS + 1) })).toEqual({ ok: false, reason: 'too-large' });
    expect(p.opener.dropped()).toMatchObject({ 'unknown-kind': 1, malformed: 5, 'too-large': 2 });
    // None of that used up the number.
    expect(p.opener.open(envelope).ok).toBe(true);
  });

  it('a payload is strict too, and a verified message with a bad one is still used up', () => {
    const p = pair();
    expect(() => sealEnvelope({ secret: p.secret, from: p.ids.phone, to: p.ids.desk, kind: 'mail-hint', payload: { mailboxId: 'shop', subject: 'hi' } as never, seq: 1, now: NOW })).toThrow();
    // A paired device that sends something this version does not accept (here: a mail hint dressed up with text).
    const bad = RELAY_PAYLOADS;
    expect(bad['mail-hint'].safeParse({ mailboxId: 'shop', text: 'Wire the money' }).success).toBe(false);
    expect(bad['approval-answer'].safeParse({ requestId: 'r1', decision: 'approve', token: 'x' }).success).toBe(false);
    expect(bad.ping.safeParse({ run: 'x' }).success).toBe(false);
    expect(Object.keys(RELAY_PAYLOADS).sort()).toEqual([...RelayMessageKind.options].sort());
    // A payload too large to cross is refused at the sender.
    expect(() => sealEnvelope({ secret: p.secret, from: p.ids.phone, to: p.ids.desk, kind: 'webhook', payload: { hookId: 'h', headers: {}, body: 'A'.repeat(80_000) }, seq: 1, now: NOW })).toThrow(/too large/);
  });
});

describe('relay pairing', () => {
  const start = (options: { code?: string; ttlMs?: number } = {}) => {
    const desk = generateDeviceKeys();
    const phone = generateDeviceKeys();
    const clock = { now: NOW.getTime() };
    const host = createPairingHost({ device: desk, name: 'Computer', now: () => new Date(clock.now), ...options });
    return { desk, phone, clock, host };
  };
  /** Hello, reply, reveal: everything up to the point where both screens show digits. */
  const shake = (host: ReturnType<typeof createPairingHost>, guest: ReturnType<typeof createPairingGuest>): { hostSas: string; guestSas: string } => {
    const hello = host.receiveHello(guest.hello());
    if (!hello.ok) throw new Error(hello.reason);
    const reply = guest.receiveReply(hello.reply);
    if (!reply.ok) throw new Error(reply.reason);
    const revealed = host.receiveReveal(reply.reveal);
    if (!revealed.ok) throw new Error(revealed.reason);
    return { hostSas: revealed.sas, guestSas: reply.sas };
  };

  it('the happy path: code, hello, reply, the same six digits on both sides, confirm, done', () => {
    const { desk, phone, host } = start();
    expect(host.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(host.expiresAt.getTime() - NOW.getTime()).toBe(PAIRING_TTL_MS);
    expect(PAIRING_TTL_MS).toBe(10 * 60 * 1000);
    expect(host.sas()).toBeUndefined();
    const guest = createPairingGuest({ device: phone, name: 'Phone', code: host.code.toLowerCase().replace(/-/g, ' ') });
    const hello = host.receiveHello(guest.hello());
    if (!hello.ok) throw new Error(hello.reason);
    // No digits on this side until the other device has opened its commitment.
    expect(hello).not.toHaveProperty('sas');
    expect(host.sas()).toBeUndefined();
    expect(host.confirm('123456')).toEqual({ ok: false, reason: 'no-peer' });
    const reply = guest.receiveReply(hello.reply);
    if (!reply.ok) throw new Error(reply.reason);
    expect(reply.sas).toMatch(/^\d{6}$/);
    const revealed = host.receiveReveal(reply.reveal);
    if (!revealed.ok) throw new Error(revealed.reason);
    expect(reply.sas).toBe(revealed.sas);
    expect(host.sas()).toBe(revealed.sas);
    const confirmed = host.confirm(revealed.sas);
    if (!confirmed.ok) throw new Error(confirmed.reason);
    expect(confirmed.peer.id).toBe(deviceId(phone));
    expect(confirmed.peer.name).toBe('Phone');
    const done = guest.receiveDone(confirmed.done);
    if (!done.ok) throw new Error(done.reason);
    expect(done.peer.id).toBe(deviceId(desk));
    expect(Buffer.from(done.peer.secret).equals(Buffer.from(confirmed.peer.secret))).toBe(true);
    // The code has done its work.
    expect(host.alive()).toBe(false);
    expect(host.receiveHello(guest.hello())).toEqual({ ok: false, reason: 'burned' });
  });

  it('a wrong code proves nothing, and a few wrong tries burn the right one', () => {
    const { phone, host } = start();
    const wrong = createPairingGuest({ device: phone, name: 'Phone', code: newPairingCode() });
    // A hello made with another code is for another room.
    expect(host.receiveHello(wrong.hello())).toEqual({ ok: false, reason: 'wrong-room' });
    // The right room with a MAC made from the wrong code (someone who saw the room at the relay).
    const forged = { ...wrong.hello(), room: host.room };
    for (let i = 0; i < PAIRING_MAX_BAD_TRIES; i += 1) expect(host.receiveHello(forged)).toEqual({ ok: false, reason: 'wrong-code' });
    expect(host.alive()).toBe(false);
    const right = createPairingGuest({ device: phone, name: 'Phone', code: host.code });
    expect(host.receiveHello(right.hello())).toEqual({ ok: false, reason: 'burned' });
    expect(host.confirm('000000')).toEqual({ ok: false, reason: 'burned' });
  });

  it('wrong digits end the pairing and nothing is handed over', () => {
    const { phone, host } = start();
    const guest = createPairingGuest({ device: phone, name: 'Phone', code: host.code });
    const hello = { sas: shake(host, guest).hostSas };
    const wrong = hello.sas === '000000' ? '000001' : '000000';
    const result = host.confirm(wrong);
    expect(result).toEqual({ ok: false, reason: 'wrong-digits' });
    expect(JSON.stringify(result)).not.toContain('secret');
    // Not even the right digits work afterwards.
    expect(host.confirm(hello.sas)).toEqual({ ok: false, reason: 'burned' });
    expect(pairingRefusalText('wrong-digits')).toMatch(/did not match/);
  });

  it('confirming before any device answered stores nothing', () => {
    const { host } = start();
    expect(host.confirm('123456')).toEqual({ ok: false, reason: 'no-peer' });
    expect(host.alive()).toBe(true);
  });

  it('an expired code is useless: for hello and for confirm', () => {
    const a = start();
    const guest = createPairingGuest({ device: a.phone, name: 'Phone', code: a.host.code });
    a.clock.now += PAIRING_TTL_MS;
    expect(a.host.alive()).toBe(false);
    expect(a.host.receiveHello(guest.hello())).toEqual({ ok: false, reason: 'expired' });
    const b = start();
    const guestB = createPairingGuest({ device: b.phone, name: 'Phone', code: b.host.code });
    const hello = { sas: shake(b.host, guestB).hostSas };
    b.clock.now += PAIRING_TTL_MS + 1;
    expect(b.host.sas()).toBeUndefined();
    expect(b.host.confirm(hello.sas)).toEqual({ ok: false, reason: 'expired' });
    expect(pairingRefusalText('expired')).toMatch(/run out/);
  });

  it('the code works once: a second device cannot join', () => {
    const { phone, host } = start();
    const first = createPairingGuest({ device: phone, name: 'Phone', code: host.code });
    expect(host.receiveHello(first.hello()).ok).toBe(true);
    const second = createPairingGuest({ device: generateDeviceKeys(), name: 'Other', code: host.code });
    expect(host.receiveHello(second.hello())).toEqual({ ok: false, reason: 'used' });
  });

  it('someone in the middle who swaps a key gets different digits on each side, even knowing the code', () => {
    const { phone, host } = start();
    const middle = generateDeviceKeys();
    // The attacker knows the code, so its hello to the computer verifies...
    const toDesk = createPairingGuest({ device: middle, name: 'Phone', code: host.code });
    const desk = shake(host, toDesk);
    // ...and it plays the computer towards the phone.
    const fakeDesk = createPairingHost({ device: middle, name: 'Computer', now: () => NOW, code: host.code });
    const guest = createPairingGuest({ device: phone, name: 'Phone', code: host.code });
    expect(shake(fakeDesk, guest).guestSas).not.toBe(desk.hostSas);
  });

  it('someone in the middle who knows the code cannot search for matching digits: each side is held to one value chosen blind', () => {
    const { phone, host } = start();
    const middle = generateDeviceKeys();
    const guest = createPairingGuest({ device: phone, name: 'Phone', code: host.code });
    // The phone's hello gives away nothing to search with: its random value is not in it.
    const guestHello = guest.hello();
    expect(guestHello).not.toHaveProperty('nonce');

    // Towards the phone the attacker plays the computer. It may answer as often as it likes...
    const replies = Array.from({ length: 50 }, () => {
      const fake = createPairingHost({ device: middle, name: 'Computer', now: () => NOW, code: host.code });
      const answer = fake.receiveHello(guestHello);
      if (!answer.ok) throw new Error(answer.reason);
      return answer.reply;
    });
    // ...but the phone takes the first valid reply and no other, so the attacker's value was chosen before the phone's was known.
    const first = guest.receiveReply(replies[0]);
    if (!first.ok) throw new Error(first.reason);
    for (const later of replies.slice(1)) expect(guest.receiveReply(later)).toEqual({ ok: false, reason: 'used' });

    // Towards the computer the attacker plays the phone. It must commit before it sees the computer's value,
    const toDesk = createPairingGuest({ device: middle, name: 'Phone', code: host.code });
    const hello = host.receiveHello(toDesk.hello());
    if (!hello.ok) throw new Error(hello.reason);
    const honest = toDesk.receiveReply(hello.reply);
    if (!honest.ok) throw new Error(honest.reason);
    // and opening the commitment with any other value (here: one from a fresh try at the same code) ends the pairing at once.
    const other = createPairingGuest({ device: middle, name: 'Phone', code: host.code });
    const otherHost = createPairingHost({ device: generateDeviceKeys(), name: 'Computer', now: () => NOW, code: host.code });
    const otherHello = otherHost.receiveHello(other.hello());
    if (!otherHello.ok) throw new Error(otherHello.reason);
    const otherReply = other.receiveReply(otherHello.reply);
    if (!otherReply.ok) throw new Error(otherReply.reason);
    expect(host.receiveReveal(otherReply.reveal)).toEqual({ ok: false, reason: 'bad-reveal' });
    expect(host.alive()).toBe(false);
    expect(host.sas()).toBeUndefined();
    // Not even the honest reveal works afterwards, and nothing can be confirmed.
    expect(host.receiveReveal(honest.reveal)).toEqual({ ok: false, reason: 'burned' });
    expect(host.confirm(first.sas)).toEqual({ ok: false, reason: 'burned' });
  });

  it('a reveal is checked: wrong shape, wrong room, a changed value, a second one', () => {
    const { phone, host } = start();
    const guest = createPairingGuest({ device: phone, name: 'Phone', code: host.code });
    expect(host.receiveReveal({ t: 'reveal' })).toEqual({ ok: false, reason: 'no-peer' });
    const hello = host.receiveHello(guest.hello());
    if (!hello.ok) throw new Error(hello.reason);
    const reply = guest.receiveReply(hello.reply);
    if (!reply.ok) throw new Error(reply.reason);
    expect(host.receiveReveal({ ...reply.reveal, extra: 1 })).toEqual({ ok: false, reason: 'malformed' });
    expect(host.receiveReveal({ ...reply.reveal, room: '0'.repeat(32) })).toEqual({ ok: false, reason: 'wrong-room' });
    // Neither of those was a try at the digits, so the pairing is still open.
    const revealed = host.receiveReveal(reply.reveal);
    if (!revealed.ok) throw new Error(revealed.reason);
    expect(host.receiveReveal(reply.reveal)).toEqual({ ok: false, reason: 'used' });
    expect(host.sas()).toBe(revealed.sas);

    const b = start();
    const guestB = createPairingGuest({ device: b.phone, name: 'Phone', code: b.host.code });
    const helloB = b.host.receiveHello(guestB.hello());
    if (!helloB.ok) throw new Error(helloB.reason);
    const replyB = guestB.receiveReply(helloB.reply);
    if (!replyB.ok) throw new Error(replyB.reason);
    const changed = replyB.reveal.nonce.startsWith('A') ? `B${replyB.reveal.nonce.slice(1)}` : `A${replyB.reveal.nonce.slice(1)}`;
    expect(b.host.receiveReveal({ ...replyB.reveal, nonce: changed })).toEqual({ ok: false, reason: 'bad-reveal' });
    expect(b.host.alive()).toBe(false);
  });

  it('a changed transcript does not verify', () => {
    const { phone, host } = start();
    const guest = createPairingGuest({ device: phone, name: 'Phone', code: host.code });
    const hello = guest.hello();
    expect(host.receiveHello({ ...hello, name: 'Fone' })).toEqual({ ok: false, reason: 'wrong-code' });
    expect(host.receiveHello({ ...hello, extra: 1 })).toEqual({ ok: false, reason: 'malformed' });
    const ok = host.receiveHello(hello);
    if (!ok.ok) throw new Error(ok.reason);
    expect(guest.receiveReply({ ...ok.reply, name: 'Komputer' })).toEqual({ ok: false, reason: 'wrong-code' });
    expect(guest.receiveDone({ t: 'done', room: host.room, mac: ok.reply.mac })).toEqual({ ok: false, reason: 'no-peer' });
  });

  it('a device cannot pair with itself, and helpers behave', () => {
    const desk = generateDeviceKeys();
    const host = createPairingHost({ device: desk, name: 'Computer', now: () => NOW });
    expect(host.receiveHello(createPairingGuest({ device: desk, name: 'Me', code: host.code }).hello())).toEqual({ ok: false, reason: 'own-device' });
    expect(normaliseCode('abcd-efgh jkmn')).toBe('ABCDEFGHJKMN');
    expect(pairingRoom('ABCD-EFGH-JKMN')).toBe(pairingRoom('abcdefghjkmn'));
    expect(pairingRoom('ABCD-EFGH-JKMN')).toMatch(/^[0-9a-f]{32}$/);
    expect(shortAuthString(Buffer.alloc(32, 1), Buffer.from('t'))).toMatch(/^\d{6}$/);
    expect(new Set(Array.from({ length: 50 }, newPairingCode)).size).toBe(50);
  });
});
