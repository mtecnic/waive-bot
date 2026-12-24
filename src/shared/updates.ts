import { z } from 'zod';

/** Where this app's own versions are published. The only address the look for a newer version ever goes to. */
export const RELEASES_ORIGIN = 'https://github.com';
export const RELEASES_PATH = '/mtecnic/waive-bot/releases';

/** Whether the owner wants to be told about a newer version. Off until they say so: nothing is asked before that. */
export const UpdateSettings = z.object({
  check: z.boolean().default(false),
  /** The version the owner said "Not now" to. A later one is announced again. */
  notNow: z.string().max(20).optional(),
});
export type UpdateSettings = z.infer<typeof UpdateSettings>;

/** What came of the last look. `none`: nothing has been published yet. `failed`: no usable answer. */
export const UPDATE_OUTCOMES = ['newer', 'current', 'none', 'failed'] as const;
export type UpdateOutcome = (typeof UPDATE_OUTCOMES)[number];

export interface UpdateStatus {
  /** The version that is running. */
  current: string;
  /** A look is under way right now. */
  looking: boolean;
  /** The last look since the app was started, if there was one. ISO 8601. */
  at?: string;
  outcome?: UpdateOutcome;
  /** The newer version, as three numbers. Only with `newer`. */
  newest?: string;
}

const VERSION = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/;

/** Three numbers, or null. A version with a word behind it ("0.2.0-beta.1") is not one the owner is told about. */
export function parseVersion(text: string): [number, number, number] | null {
  const found = VERSION.exec(text);
  return found === null ? null : [Number(found[1]), Number(found[2]), Number(found[3])];
}

/** True when `candidate` is a later version than `current`. A version either side cannot read is never "newer". */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  // A build that carries a word behind its numbers comes before the plain version of the same numbers.
  const b = parseVersion(current.split(/[-+]/)[0] ?? '');
  if (a === null || b === null) return false;
  for (let i = 0; i < 3; i += 1) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return x > y;
  }
  return current.includes('-');
}

/** The page of one version. Made from numbers this app has checked, never from an address somebody else sent. */
export function releasePageUrl(version: string): string | null {
  const parts = parseVersion(version);
  return parts === null ? null : `${RELEASES_ORIGIN}${RELEASES_PATH}/tag/v${parts.join('.')}`;
}
