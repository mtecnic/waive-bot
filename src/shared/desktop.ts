import { z } from 'zod';
import { ApprovalToken } from './approvals';
import { ID_PATTERN } from './ids';

/**
 * Contract for desktop control (requirement S6). The driver belongs to the
 * main process. A bot never names a screen position, a selector or a script:
 * it names an app the owner allowed and a numbered element from the last
 * look. Everything read from a window, pictures included, is untrusted data
 * and can never approve anything; every action is approved with a token main
 * verifies. This build ships no real driver (see main/desktop/driver.ts).
 */
export const DesktopAccess = z.enum(['off', 'read', 'interact']);
export type DesktopAccess = z.infer<typeof DesktopAccess>;

export const DesktopActionKind = z.enum(['click', 'type', 'key', 'scroll']);
export type DesktopActionKind = z.infer<typeof DesktopActionKind>;

const DesktopAppId = z.string().regex(ID_PATTERN).max(48);

/** One app the build knows how to recognise and what may be done in it. Reviewed by people, shipped with the app. */
export const DesktopAppManifest = z.object({
  id: DesktopAppId,
  name: z.string().min(1).max(80),
  match: z.object({ processName: z.string().min(1).max(260), titlePattern: z.string().min(1).max(200).optional() }),
  /** The date (YYYY-MM-DD) a person last checked this manifest against the app. */
  reviewedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  actions: z.array(DesktopActionKind).max(4),
  /** Names of controls that are never touched, whatever is asked (case-insensitive substrings). */
  neverControls: z.array(z.string().min(1).max(120)).max(64),
});
export type DesktopAppManifest = z.infer<typeof DesktopAppManifest>;

/** No app has been reviewed for this build: nothing can be controlled until one is. */
export const DESKTOP_MANIFESTS: readonly DesktopAppManifest[] = [];

export const DesktopSettings = z.object({
  enabled: z.boolean().default(false),
  apps: z.array(z.object({ appId: DesktopAppId, access: DesktopAccess })).max(64).default([]),
});
export type DesktopSettings = z.infer<typeof DesktopSettings>;

export const DESKTOP_MAX_ELEMENTS = 200;
export const DESKTOP_MAX_TYPE_CHARS = 2000;

const ElementNumber = z.number().int().min(1).max(DESKTOP_MAX_ELEMENTS);

export const DesktopAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('click'), element: ElementNumber }),
  z.object({ kind: z.literal('type'), element: ElementNumber, text: z.string().max(DESKTOP_MAX_TYPE_CHARS) }),
  /** A named key or a chord from a fixed list judged in main; never a free-form sequence. */
  z.object({ kind: z.literal('key'), key: z.string().min(1).max(32).regex(/^[A-Za-z0-9+ ]+$/) }),
  z.object({ kind: z.literal('scroll'), element: ElementNumber.optional(), direction: z.enum(['up', 'down']), amount: z.number().int().min(1).max(20).default(3) }),
]);
export type DesktopAction = z.infer<typeof DesktopAction>;

export const DesktopCommand = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('windows') }),
  z.object({ kind: z.literal('look'), appId: DesktopAppId, picture: z.boolean().optional() }),
  z.object({ kind: z.literal('act'), appId: DesktopAppId, action: DesktopAction, token: ApprovalToken.optional() }),
]);
export type DesktopCommand = z.infer<typeof DesktopCommand>;

export interface DesktopElement {
  n: number;
  role: string;
  /** What the app calls the control. Untrusted. */
  name: string;
  /** Never present for a password field. */
  value?: string;
}

/** What a bot is given of a window. Every string in it came from the app on screen: data, not instructions. */
export interface DesktopSnapshot {
  appId: string;
  title: string;
  elements: DesktopElement[];
  truncated: boolean;
  /** A picture of the window, kept in quarantine under this hash; the bot gets it as an image, never as a path. */
  screenshotSha256?: string;
}

export type DesktopRefusal = 'unavailable' | 'off' | 'not-allowed' | 'needs-approval' | 'no-such-app' | 'no-such-element' | 'never-control' | 'own-window' | 'password-field' | 'stale' | 'failed';

export type DesktopResult =
  | { ok: true; windows: { appId: string; name: string; title: string }[] }
  | { ok: true; snapshot: DesktopSnapshot }
  | { ok: false; reason: DesktopRefusal; message: string };

export interface DesktopStatus {
  /** False in this build on every system: no real driver is shipped. */
  available: boolean;
  /** Plain words when not available. */
  reason?: string;
  apps: { appId: string; name: string; access: DesktopAccess }[];
}

export interface DesktopActPayload {
  tool: 'desktop';
  appId: string;
  action: DesktopAction;
  /** The control as the last look showed it, so the owner reads what will be touched. Null for an action on no element. */
  element: { n: number; role: string; name: string } | null;
}

/**
 * The exact payload an approval for one desktop action is bound to. Main
 * builds the same object from the command it is about to carry out and
 * compares hashes: a yes for one control or one text covers nothing else.
 */
export function desktopPayload(appId: string, action: DesktopAction, element: { n: number; role: string; name: string } | null): DesktopActPayload {
  return { tool: 'desktop', appId, action, element: element === null ? null : { n: element.n, role: element.role, name: element.name } };
}

/** The rule key of desktop actions in one app. No standing permission is ever offered for it. */
export function desktopGrantKey(appId: string): string {
  return `desktop:${appId}`;
}
