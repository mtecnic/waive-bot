import { z } from 'zod';

/**
 * Contract for inbound webhooks: another program on this computer starts a
 * routine by posting to a loopback address. Every request must be signed
 * with the routine's own secret, which lives in the vault; the body is
 * untrusted input to the run it starts.
 */
export const WebhookSettings = z.object({
  enabled: z.boolean().default(false),
  /** 0 means any free port. */
  port: z.number().int().min(0).max(65535).default(47_811),
});
export type WebhookSettings = z.infer<typeof WebhookSettings>;

export interface WebhookStatus {
  enabled: boolean;
  listening: boolean;
  port?: number;
  /** Plain-language reason when it should be listening and is not. */
  error?: string;
}

/** Seconds since 1970, as decimal digits. */
export const WEBHOOK_TIMESTAMP_HEADER = 'X-Waivebot-Timestamp';
/** `sha256=<hex of HMAC-SHA256(secret, timestamp + '.' + rawBody)>`. */
export const WEBHOOK_SIGNATURE_HEADER = 'X-Waivebot-Signature';
export const WEBHOOK_SIGNATURE_PREFIX = 'sha256=';
export const WEBHOOK_MAX_BODY_BYTES = 262_144;
/** A request older or newer than this many seconds is refused, so a captured one cannot be replayed later. */
export const WEBHOOK_TOLERANCE_S = 300;

/** The path a routine's hook is posted to. */
export function webhookPath(hookId: string): string {
  return `/hooks/${hookId}`;
}
