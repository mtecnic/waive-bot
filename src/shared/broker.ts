/**
 * Contract for the credential broker. Where a request can be made by the
 * main process on the agent host's behalf, the host is given a handle
 * instead of the secret: a string that means nothing anywhere else and that
 * main swaps for the real value only on a request to the one destination the
 * secret belongs to.
 */
export const BROKER_HANDLE_PREFIX = 'wbh_';

/** A handle is the prefix and 32 to 64 url-safe characters. Nothing else is one. */
const HANDLE_PATTERN = /^wbh_[A-Za-z0-9_-]{32,64}$/;

export function isBrokerHandle(value: unknown): value is string {
  return typeof value === 'string' && HANDLE_PATTERN.test(value);
}

/** Why a brokered request was not made or did not finish. Never carries anything about the secret. */
export type BrokerErrorKind = 'refused-destination' | 'no-handle' | 'network' | 'timeout' | 'aborted' | 'too-large' | 'unavailable';

export const BROKER_ERROR_KINDS: readonly BrokerErrorKind[] = ['refused-destination', 'no-handle', 'network', 'timeout', 'aborted', 'too-large', 'unavailable'];

export const BROKER_MAX_URL_CHARS = 8192;
export const BROKER_MAX_HEADERS = 64;
export const BROKER_MAX_BODY_BYTES = 32 * 1024 * 1024;
