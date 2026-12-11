import { z } from 'zod';
import { ApprovalToken } from './approvals';

/**
 * Contract for the browser tool. The window belongs to the main process: it
 * is hidden, has its own storage apart from the app's, and the agent host can
 * only send it the commands below. Main decides whether an address may be
 * opened; a page's text comes back as data and can never approve anything.
 */
const BrowserHost = z.string().min(1).max(253).regex(/^[a-z0-9.-]+(:\d{1,5})?$/);

export const BrowserSettings = z.object({
  /** Sites a bot may open without asking. Exact host names; anything else asks first. */
  allowedHosts: z.array(BrowserHost).max(200).default([]),
  /** Keep cookies between runs of the app. Off: the browser forgets everything when it is closed. */
  keepSignIns: z.boolean().default(false),
  /**
   * Driving the owner's own, signed-in browser (requirement S5, second half). An interface only in this
   * build: nothing can attach to a real browser yet, and switching this on changes nothing but what is shown.
   */
  ownBrowser: z.object({ enabled: z.boolean().default(false) }).prefault({}),
});
export type BrowserSettings = z.infer<typeof BrowserSettings>;

export const BROWSER_TEXT_MAX_CHARS = 8000;
export const BROWSER_MAX_LINKS = 50;
export const BROWSER_MAX_FIELDS = 20;

export const BrowserCommand = z.discriminatedUnion('op', [
  z.object({ op: z.literal('open'), url: z.string().min(1).max(2048), approval: ApprovalToken.optional() }),
  z.object({ op: z.literal('read') }),
  /** `link` is a number from the last snapshot, never a selector or a script. */
  z.object({ op: z.literal('click'), link: z.number().int().min(1).max(BROWSER_MAX_LINKS) }),
  z.object({
    op: z.literal('type'),
    field: z.number().int().min(1).max(BROWSER_MAX_FIELDS),
    text: z.string().max(2000),
    submit: z.boolean(),
    approval: ApprovalToken.optional(),
  }),
  z.object({ op: z.literal('back') }),
  z.object({ op: z.literal('close') }),
]);
export type BrowserCommand = z.infer<typeof BrowserCommand>;

/** What a bot is given of a page. Every string in it came from the page: data, not instructions. */
export interface BrowserSnapshot {
  url: string;
  title: string;
  status: number;
  /** At most BROWSER_TEXT_MAX_CHARS characters of visible text. */
  text: string;
  truncated: boolean;
  links: { n: number; text: string; host: string }[];
  fields: { n: number; label: string; kind: string }[];
  /** The page looks like a sign-in form. A bot is told so instead of being handed a password field. */
  loginWall: boolean;
}

export type BrowserRefusal = 'not-allowed' | 'needs-approval' | 'blocked-address' | 'load-failed' | 'http-error' | 'unavailable' | 'no-page';

export type BrowserResult =
  | { ok: true; page: BrowserSnapshot }
  | { ok: false; reason: BrowserRefusal; host?: string; status?: number; message: string };

export interface BrowserStatus {
  botId: string;
  url: string;
  title: string;
  /** Whether the owner has the window on screen. */
  visible: boolean;
}

/** What a bot wants to type, whole: which box, what it is called on the page, every character, and whether the form is sent. */
export interface BrowserTyped {
  field: number;
  label: string;
  text: string;
  submit: boolean;
}

export type BrowserOpenPayload = { tool: 'browser'; op: 'open'; host: string };
export type BrowserTypePayload = { tool: 'browser'; op: 'type'; host: string; field: number; label: string; text: string; submit: boolean };

/**
 * The exact payload an approval for the browser is bound to. Main builds the
 * same object from the command it is about to carry out and compares hashes,
 * so an approval for one site or one kind of action covers nothing else.
 *
 * Typing is the one browser action that hands words to somebody else's
 * site, so its payload carries all of them: the box, the complete text and
 * whether the form is sent. A yes for one text is then not a yes for another,
 * and the owner's card is drawn from this object, uncut, rather than from a
 * summary line that had to be shortened.
 */
export function browserPayload(op: 'open', host: string): BrowserOpenPayload;
export function browserPayload(op: 'type', host: string, typed: BrowserTyped): BrowserTypePayload;
export function browserPayload(op: 'open' | 'type', host: string, typed?: BrowserTyped): BrowserOpenPayload | BrowserTypePayload {
  if (op === 'open' || typed === undefined) return { tool: 'browser', op: 'open', host: host.toLowerCase() };
  return { tool: 'browser', op: 'type', host: host.toLowerCase(), field: typed.field, label: typed.label, text: typed.text, submit: typed.submit };
}

/** What a standing permission for one site is keyed by. Compared whole, never by prefix. */
export function browserGrantKey(host: string): string {
  return `browser:${host.toLowerCase()}`;
}

/** Whether a host is on the owner's list. Exact match only: no wildcards, no suffix match. */
export function browserHostAllowed(settings: BrowserSettings, host: string): boolean {
  return settings.allowedHosts.includes(host.toLowerCase());
}
