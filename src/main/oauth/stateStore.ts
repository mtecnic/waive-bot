import { randomBytes, timingSafeEqual } from 'node:crypto';

/** What a state value was issued for. A state that comes back anywhere else is refused. */
export interface StateBinding {
  /** Which sign-in server the browser was sent to. */
  provider: string;
  /** The loopback port that was opened for this one sign-in. */
  port: number;
}

export type StateVerdict = 'ok' | 'unknown' | 'expired' | 'foreign';

/** Long enough to type a password and a second factor, short enough that a leaked link is soon worthless. */
export const STATE_LIFETIME_MS = 10 * 60_000;

interface Issued extends StateBinding {
  state: string;
  expiresAt: number;
}

/**
 * The `state` values of sign-ins in progress, kept in memory in the main
 * process only. The earlier project kept its state in a browser cookie,
 * which ties it to whichever browser holds the cookie rather than to the
 * process that asked; here nothing outside this object can vouch for a state.
 *
 * Each value is 32 random bytes, good for one answer within ten minutes, and
 * only on the port and for the provider it was made for. Any attempt to use
 * a known value removes it, whether or not the attempt succeeds, so a value
 * that was seen once can never be tried again.
 */
export class OAuthStateStore {
  private readonly issued = new Map<string, Issued>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(binding: StateBinding): string {
    this.sweep();
    const state = randomBytes(32).toString('base64url');
    this.issued.set(state, { ...binding, state, expiresAt: this.now() + STATE_LIFETIME_MS });
    return state;
  }

  /** Checks a value that came back and uses it up. */
  consume(state: string | null | undefined, binding: StateBinding): StateVerdict {
    if (typeof state !== 'string' || state === '') return 'unknown';
    const entry = this.issued.get(state);
    if (entry === undefined) return 'unknown';
    this.issued.delete(state);
    // The map lookup already matched; the constant-time comparison keeps that true if the lookup ever changes.
    const a = Buffer.from(entry.state);
    const b = Buffer.from(state);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return 'unknown';
    if (this.now() >= entry.expiresAt) return 'expired';
    if (entry.provider !== binding.provider || entry.port !== binding.port) return 'foreign';
    return 'ok';
  }

  /** Withdraws a value that will not be needed: the sign-in was cancelled, timed out, or got an answer that was not its own. */
  discard(state: string): void {
    this.issued.delete(state);
  }

  /** How many sign-ins are still waiting. */
  get size(): number {
    this.sweep();
    return this.issued.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [state, entry] of this.issued) if (now >= entry.expiresAt) this.issued.delete(state);
  }
}
