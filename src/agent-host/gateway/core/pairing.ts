import { randomInt } from 'node:crypto';

/** No I, L, O, 0 or 1: a code read aloud or retyped cannot be confused. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 60 * 60 * 1000;
export const MAX_ACTIVE_PAIRINGS = 3;
/** After the owner says no, the same person is not offered a new code for this long. */
export const DENIED_FOR_MS = 60 * 60 * 1000;
const MAX_DENIED_REMEMBERED = 500;

/** Someone waiting, as the app shows them. */
export interface WaitingPerson {
  code: string;
  userId: string;
  userName: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

interface Entry<W> extends WaitingPerson {
  /** Where the person wrote from, so they can be told once they are approved. */
  where: W;
}

export type PairingRequestResult =
  | { kind: 'issued' | 'existing'; code: string; expiresAt: number }
  /** Too many people are already waiting. */
  | { kind: 'full' }
  /** The owner recently said no to this person. */
  | { kind: 'blocked' };

export interface ApprovedPairing<W> {
  userId: string;
  userName: string;
  where: W;
}

function newCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)] ?? 'A';
  return code;
}

export function normalizePairingCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * People who messaged a bot directly and wait for the owner's approval. One
 * store per platform, so a code issued on one service can never let someone
 * in on another. A code is single-use, runs out after an hour, and at most
 * three people wait at a time. The store itself holds them in memory; the
 * platform runner writes `snapshot` to a file and hands it back to `restore`
 * at the next start, so somebody who was given a code and told to wait is
 * still waiting, and still shown to the owner, after the app was closed and
 * opened again.
 */
export class PairingStore<W> {
  private readonly byCode = new Map<string, Entry<W>>();
  private readonly deniedUntil = new Map<string, number>();

  private prune(now: number): void {
    for (const [code, entry] of this.byCode) if (entry.expiresAt <= now) this.byCode.delete(code);
    for (const [userId, until] of this.deniedUntil) if (until <= now) this.deniedUntil.delete(userId);
  }

  request(user: { id: string; name: string }, where: W, now: number): PairingRequestResult {
    this.prune(now);
    if (this.deniedUntil.has(user.id)) return { kind: 'blocked' };
    for (const entry of this.byCode.values()) {
      if (entry.userId === user.id) return { kind: 'existing', code: entry.code, expiresAt: entry.expiresAt };
    }
    if (this.byCode.size >= MAX_ACTIVE_PAIRINGS) return { kind: 'full' };
    let code = newCode();
    while (this.byCode.has(code)) code = newCode();
    const expiresAt = now + PAIRING_TTL_MS;
    this.byCode.set(code, { code, userId: user.id, userName: user.name, expiresAt, where });
    return { kind: 'issued', code, expiresAt };
  }

  /** The code is used up by this call, whatever happens next. */
  approve(code: string, now: number): ApprovedPairing<W> | null {
    this.prune(now);
    const key = normalizePairingCode(code);
    const entry = this.byCode.get(key);
    if (entry === undefined) return null;
    this.byCode.delete(key);
    return { userId: entry.userId, userName: entry.userName, where: entry.where };
  }

  deny(code: string, now: number): boolean {
    this.prune(now);
    const key = normalizePairingCode(code);
    const entry = this.byCode.get(key);
    if (entry === undefined) return false;
    this.byCode.delete(key);
    if (this.deniedUntil.size >= MAX_DENIED_REMEMBERED) {
      const oldest = this.deniedUntil.keys().next();
      if (oldest.done !== true) this.deniedUntil.delete(oldest.value);
    }
    this.deniedUntil.set(entry.userId, now + DENIED_FOR_MS);
    return true;
  }

  /** Waiting people, oldest first, without internal fields. */
  list(now: number): WaitingPerson[] {
    this.prune(now);
    return [...this.byCode.values()].map((e) => ({ code: e.code, userId: e.userId, userName: e.userName, expiresAt: e.expiresAt }));
  }

  /** When the next waiting code runs out, or null when nobody waits. */
  nextExpiry(): number | null {
    let next: number | null = null;
    for (const entry of this.byCode.values()) if (next === null || entry.expiresAt < next) next = entry.expiresAt;
    return next;
  }

  /** Everyone waiting, with where they wrote from, for the file that outlives the app. */
  snapshot(now: number): { code: string; userId: string; userName: string; expiresAt: number; where: W }[] {
    this.prune(now);
    return [...this.byCode.values()].map((e) => ({ code: e.code, userId: e.userId, userName: e.userName, expiresAt: e.expiresAt, where: e.where }));
  }

  /**
   * Takes back what `snapshot` wrote. The file is read as something anyone
   * could have edited: an entry is kept only when it has the shape of one,
   * its code is made of the code alphabet, it has not run out, its time is
   * no later than a code issued now could have, and there is room. An entry
   * already held is left as it is. Returns how many were taken.
   */
  restore(raw: unknown, now: number, whereOf: (value: unknown) => W | null): number {
    this.prune(now);
    if (!Array.isArray(raw)) return 0;
    let taken = 0;
    for (const item of raw) {
      if (this.byCode.size >= MAX_ACTIVE_PAIRINGS) break;
      if (typeof item !== 'object' || item === null) continue;
      const { code, userId, userName, expiresAt, where } = item as Record<string, unknown>;
      if (typeof code !== 'string' || code.length !== CODE_LENGTH || [...code].some((ch) => !ALPHABET.includes(ch))) continue;
      if (typeof userId !== 'string' || userId === '' || userId.length > 64 || typeof userName !== 'string') continue;
      if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + PAIRING_TTL_MS) continue;
      const place = whereOf(where);
      if (place === null || this.byCode.has(code) || [...this.byCode.values()].some((entry) => entry.userId === userId)) continue;
      this.byCode.set(code, { code, userId, userName: userName.slice(0, 100), expiresAt, where: place });
      taken += 1;
    }
    return taken;
  }

  clear(): void {
    this.byCode.clear();
    this.deniedUntil.clear();
  }
}
