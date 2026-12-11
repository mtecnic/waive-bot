/** Pairing moved to the gateway core, where every platform uses it; kept here so older imports keep working. */
export { MAX_ACTIVE_PAIRINGS, PAIRING_TTL_MS, PairingStore, normalizePairingCode } from '../core/pairing';
export type { ApprovedPairing, PairingRequestResult } from '../core/pairing';
