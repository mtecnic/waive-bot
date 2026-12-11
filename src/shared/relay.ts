import { z } from 'zod';

/**
 * Contract for the client half of the optional hosted relay (Pro
 * groundwork). No relay server exists and this build contacts none:
 * `RELAY_URL` is null and every build flag is false. What is here is the
 * protocol, so that the day a relay exists the client side has already been
 * reviewed: every payload is encrypted end to end between two paired
 * devices, the relay sees envelopes only, and a relay message is untrusted
 * input that can never decide an approval in this build.
 */
export const RELAY_PROTOCOL_VERSION = 1;

/** Where the relay lives. Null: there is none, and nothing is contacted. */
export const RELAY_URL: string | null = null;

export const RelayMessageKind = z.enum(['ping', 'push', 'mail-hint', 'webhook', 'approval-request', 'approval-answer']);
export type RelayMessageKind = z.infer<typeof RelayMessageKind>;

/** A device id: the first 32 hex digits of the SHA-256 of its public key. */
const DeviceId = z.string().regex(/^[0-9a-f]{32}$/);
const Base64Url = (max: number): z.ZodString => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);

/** 64 KiB of ciphertext once encoded: a relay message is a hint or a small form, never a file. */
export const RELAY_MAX_CIPHERTEXT_CHARS = 87_400;

/**
 * What crosses the relay. Everything the relay can read is here; the
 * payload is `ciphertext` (AES-256-GCM under a key only the two devices
 * hold, with the other fields as additional data, so the relay cannot move
 * a payload to another kind, sender or position).
 */
export const RelayEnvelope = z
  .object({
    v: z.literal(RELAY_PROTOCOL_VERSION),
    id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    from: DeviceId,
    to: DeviceId,
    kind: RelayMessageKind,
    /** Strictly increasing per sender; a repeated or older number is dropped. */
    seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    /** ISO 8601. Outside the accepted clock window the envelope is dropped. */
    sentAt: z.string().min(20).max(40),
    /** 96 bits, base64url. */
    nonce: Base64Url(24),
    ciphertext: Base64Url(RELAY_MAX_CIPHERTEXT_CHARS),
  })
  .strict();
export type RelayEnvelope = z.infer<typeof RelayEnvelope>;

export const RelayFeatures = z.object({
  push: z.boolean().default(false),
  mailPush: z.boolean().default(false),
  inboundWebhooks: z.boolean().default(false),
  remoteApprovals: z.boolean().default(false),
});
export type RelayFeatures = z.infer<typeof RelayFeatures>;

export const RelaySettings = z.object({
  enabled: z.boolean().default(false),
  features: RelayFeatures.prefault({}),
});
export type RelaySettings = z.infer<typeof RelaySettings>;

/**
 * What this build can do at all, whatever the settings say. All false: a
 * feature works only when its build flag AND the owner's setting AND the
 * licence allow it. `remoteApprovals` stays false until answering from a
 * second device has had its own security review.
 */
export const RELAY_BUILD_FLAGS: Readonly<Record<keyof RelayFeatures, boolean>> = {
  push: false,
  mailPush: false,
  inboundWebhooks: false,
  remoteApprovals: false,
};

export const PlanId = z.enum(['free', 'pro', 'team']);
export type PlanId = z.infer<typeof PlanId>;

export interface LicenceStatus {
  tier: PlanId;
  valid: boolean;
  /** Plain words: why this tier, or what is wrong with the licence that was entered. */
  reason: string;
  /** True when a limit introduced later does not apply to what this profile already had. */
  grandfathered: boolean;
  /** ISO 8601. */
  expiresAt?: string;
}

export interface RelayPeer {
  id: string;
  name: string;
  /** ISO 8601. */
  pairedAt: string;
  /** A short form of the peer's public key for the owner to compare. */
  fingerprint: string;
}

export interface PairingOffer {
  /** Typed or scanned on the other device. Useless after `expiresAt`, and usable once. */
  code: string;
  /** Six digits both devices show; the owner confirms they match. */
  sas: string;
  /** ISO 8601. */
  expiresAt: string;
}

export interface RelayStatus {
  /** False in this build: there is no relay to use. */
  available: boolean;
  state: 'off' | 'unavailable' | 'connecting' | 'online' | 'error';
  /** Plain words. */
  message?: string;
  peers: RelayPeer[];
  pairing?: PairingOffer;
  licence: LicenceStatus;
  /** Each feature: on only when build, setting and licence all allow it. */
  features: RelayFeatures;
}

/** One line of the plan table: what a limit is and where this profile stands. */
export interface PlanLine {
  key: string;
  label: string;
  /** Null means no limit on this plan. */
  limit: number | null;
  used: number;
  grandfathered: boolean;
}

export const RelaySasReq = z.object({ sas: z.string().regex(/^\d{6}$/) });
export const RelayPeerReq = z.object({ peerId: DeviceId });
export const RelayLicenceReq = z.object({ text: z.string().max(4096) });
