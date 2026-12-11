import { z } from 'zod';
import type { LicenceStatus } from '../../shared/relay';
import { fromB64u, verifyDetached } from './crypto';

/**
 * The licence check (Pro groundwork). A licence is a small signed note:
 *
 *   wbl1.<payload, base64url JSON>.<Ed25519 signature over "wbl1.<payload>", base64url>
 *
 * It is checked on this computer against a list of public keys. Nothing is
 * contacted, ever: there is no licence server and this file makes no
 * request. The built-in key list is EMPTY, so in a shipped build no licence
 * can be valid and the tier is always "free".
 *
 * No free feature depends on this. Everything the app does today works
 * with no licence, an invalid licence, or this file deleted; the only thing
 * a licence could ever switch on is a relay feature, and there is no relay.
 */

/** The public keys (Ed25519, hex) a licence may be signed with. Empty on purpose: nothing is sold, so nothing can be unlocked. */
export const BUILT_IN_LICENCE_KEYS: readonly string[] = [];

export const LICENCE_PREFIX = 'wbl1';
export const LICENCE_MAX_CHARS = 4096;

export const LicencePayload = z
  .object({
    v: z.literal(1),
    tier: z.enum(['pro', 'team']),
    licenceId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
    /** ISO 8601. */
    issuedAt: z.string().min(20).max(40),
    /** ISO 8601. Absent: does not run out. */
    expiresAt: z.string().min(20).max(40).optional(),
    /** Limits introduced after this licence was issued do not reduce what its holder already had. */
    grandfathered: z.boolean().default(false),
  })
  .strict();
export type LicencePayload = z.infer<typeof LicencePayload>;

export interface LicenceChecker {
  /** Never throws and never contacts anything. Empty text: no licence, the free tier. */
  check(text: string): LicenceStatus;
}

export const LICENCE_COPY = {
  none: 'No licence is entered. Everything in this app works without one.',
  noKeys: 'This version of the app cannot accept a licence yet: there is nothing to buy. Everything in this app works without one.',
  unreadable: 'That does not look like a licence. Nothing changed; everything in this app keeps working without one.',
  badSignature: 'That licence could not be verified, so it was not accepted. Everything in this app keeps working without one.',
  expired: 'That licence has run out. Everything in this app keeps working without one.',
  notYet: 'That licence is dated in the future, so it was not accepted. Check the date and time on this computer.',
} as const;

const free = (reason: string, valid: boolean): LicenceStatus => ({ tier: 'free', valid, reason, grandfathered: false });

/** An issue date this far ahead of our clock is refused. */
const ISSUED_AHEAD_MS = 24 * 60 * 60 * 1000;

export function createOfflineLicenceChecker(options: { keys?: readonly string[]; now(): Date }): LicenceChecker {
  const keys = (options.keys ?? BUILT_IN_LICENCE_KEYS)
    .filter((key) => /^[0-9a-f]{64}$/.test(key))
    .map((key) => Buffer.from(key, 'hex'));

  return {
    check(text) {
      try {
        const trimmed = typeof text === 'string' ? text.trim() : '';
        if (trimmed === '') return free(LICENCE_COPY.none, true);
        if (keys.length === 0) return free(LICENCE_COPY.noKeys, false);
        if (trimmed.length > LICENCE_MAX_CHARS) return free(LICENCE_COPY.unreadable, false);
        const parts = trimmed.split('.');
        if (parts.length !== 3 || parts[0] !== LICENCE_PREFIX) return free(LICENCE_COPY.unreadable, false);
        const [, body = '', sig = ''] = parts;
        const signature = fromB64u(sig);
        const payloadBytes = fromB64u(body);
        if (signature === null || payloadBytes === null || payloadBytes.byteLength === 0) return free(LICENCE_COPY.unreadable, false);
        // The signature is checked before a single field of the payload is believed.
        const signed = Buffer.from(`${LICENCE_PREFIX}.${body}`, 'utf8');
        if (!keys.some((key) => verifyDetached(key, signed, signature))) return free(LICENCE_COPY.badSignature, false);
        let json: unknown;
        try {
          json = JSON.parse(payloadBytes.toString('utf8'));
        } catch {
          return free(LICENCE_COPY.unreadable, false);
        }
        const parsed = LicencePayload.safeParse(json);
        if (!parsed.success) return free(LICENCE_COPY.unreadable, false);
        const payload = parsed.data;
        const now = options.now().getTime();
        const issued = Date.parse(payload.issuedAt);
        if (!Number.isFinite(issued)) return free(LICENCE_COPY.unreadable, false);
        if (issued - now > ISSUED_AHEAD_MS) return free(LICENCE_COPY.notYet, false);
        if (payload.expiresAt !== undefined) {
          const expires = Date.parse(payload.expiresAt);
          if (!Number.isFinite(expires)) return free(LICENCE_COPY.unreadable, false);
          if (now >= expires) return { ...free(LICENCE_COPY.expired, false), expiresAt: payload.expiresAt };
        }
        return {
          tier: payload.tier,
          valid: true,
          reason: payload.tier === 'team' ? 'A Team licence is entered.' : 'A Pro licence is entered.',
          grandfathered: payload.grandfathered,
          ...(payload.expiresAt !== undefined ? { expiresAt: payload.expiresAt } : {}),
        };
      } catch {
        // Whatever went wrong, the answer is the free tier, never an error that could stop the app.
        return free(LICENCE_COPY.unreadable, false);
      }
    },
  };
}
