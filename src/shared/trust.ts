/**
 * Contract for folder trust: a workspace may bring its own instructions and
 * skills, and those are text a stranger may have written. They are used only
 * after the owner said so for exactly that content; the record is held by
 * the main process and a change to the files asks again.
 */
export interface TrustPrompt {
  botId: string;
  folder: string;
  /** SHA-256 over the files below, hex. */
  digest: string;
  /** Paths relative to the folder. */
  files: string[];
}

export interface TrustedFolder {
  folder: string;
  digest: string;
  /** ISO 8601. */
  trustedAt: string;
}

export type TrustAnswer = 'trusted' | 'untrusted' | 'changed';
export type TrustChoice = 'trust' | 'dont';
