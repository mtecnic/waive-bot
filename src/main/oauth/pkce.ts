import { createHash, randomBytes } from 'node:crypto';

/**
 * Proof Key for Code Exchange (RFC 7636). The app is a public client: it has
 * no secret worth the name, so the proof that the party redeeming the code is
 * the party that asked for it is this pair. The verifier stays in the main
 * process; only its hash travels through the browser.
 */
export interface PkcePair {
  verifier: string;
  challenge: string;
  method: 'S256';
}

/** RFC 7636 allows 43 to 128 characters of the unreserved set. */
export const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

export function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** `bytes` of randomness become that many * 4/3 characters: 32 gives the minimum 43, 96 the maximum 128. */
export function createPkcePair(bytes = 48): PkcePair {
  if (!Number.isInteger(bytes) || bytes < 32 || bytes > 96) throw new RangeError('A PKCE verifier is made from 32 to 96 random bytes.');
  const verifier = randomBytes(bytes).toString('base64url');
  return { verifier, challenge: challengeFor(verifier), method: 'S256' };
}
