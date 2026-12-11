import { createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/canonical';

/**
 * SHA-256 (hex) of the canonical form of a payload. An approval is bound to
 * this value: what is executed later must hash to the same thing, so a
 * payload changed by one byte after the user said yes is refused.
 */
export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}
