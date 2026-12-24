import type { MailboxConfig, MailNeed } from '../../../shared/mail';
import { grantFor, mailboxesFor } from '../../../shared/mail';
import type { ToolOutput, ToolRunContext } from '../../contracts';
import { PERMANENT_NOTE, REFUSAL_PREFIX, RETRY_NOTE } from '../../tools/refusals';
import type { MailAccess } from '../types';
import { MailConnectorError } from '../types';

/**
 * What the mail tools share: who is asking, which mailbox is meant, and the
 * fixed words for the things that can go wrong. Nothing from a message is
 * ever echoed into a refusal.
 */

export const TOOL_LIMITS = { timeoutMs: 60_000, maxInputBytes: 16_384, maxOutputBytes: 200_000 } as const;

export const accessOf = (ctx: ToolRunContext): MailAccess => ({ botId: ctx.botId, scope: { runId: ctx.runId, taskId: ctx.taskId, botId: ctx.botId }, signal: ctx.signal });

export function refusal(text: string, permanent: boolean, summary: string): ToolOutput {
  return { ok: false, status: 'policy_refused', modelText: `${REFUSAL_PREFIX}${text} ${permanent ? PERMANENT_NOTE : RETRY_NOTE}`, summary, meta: { spillExempt: true } };
}

const NEED_WORDS: Record<MailNeed, string> = {
  read: 'read mail in',
  draft: 'write drafts for',
  organise: 'label, move or mark mail in',
  send: 'send from',
  'calendar-read': 'look at the calendar of',
  'calendar-write': 'add to the calendar of',
  'contacts-read': 'look people up in the address book of',
};

export type ChosenMailbox = { ok: true; mailbox: MailboxConfig } | { ok: false; output: ToolOutput };

/**
 * The mailbox a call is about. Being offered a tool means the bot was
 * granted it for some mailbox, not for every one, so the grant is looked up
 * again here for the mailbox named, on every call (P-325, E4). A mailbox
 * that does not exist and one this bot was not given are answered alike.
 */
export function chooseMailbox(ctx: ToolRunContext, need: MailNeed, named: string | undefined): ChosenMailbox {
  const settings = ctx.services.settings();
  const allowed = mailboxesFor(settings, ctx.botId, need);
  if (named !== undefined && named !== '') {
    const mailbox = allowed.find((entry) => entry.id === named);
    // Looked up directly as well, so the answer never depends on a list being built right.
    if (mailbox === undefined || !mailboxAllows(ctx, named, need)) {
      return { ok: false, output: refusal(`This bot may not ${NEED_WORDS[need]} that mailbox, or there is no such mailbox.`, true, 'Not done: this bot was not given that mailbox') };
    }
    return { ok: true, mailbox };
  }
  if (allowed.length === 1) return { ok: true, mailbox: allowed[0] as MailboxConfig };
  if (allowed.length === 0) return { ok: false, output: refusal(`This bot may not ${NEED_WORDS[need]} any mailbox.`, true, 'Not done: this bot was given no mailbox for this') };
  return {
    ok: false,
    output: refusal(`This bot has more than one mailbox, so the call has to say which. Set "mailbox" to one of: ${allowed.map((entry) => entry.id).join(', ')}.`, false, 'Not done: the call did not say which mailbox'),
  };
}

export function mailboxAllows(ctx: ToolRunContext, mailboxId: string, need: MailNeed): boolean {
  const access = grantFor(ctx.services.settings(), ctx.botId, mailboxId);
  switch (need) {
    case 'read':
      return access.read;
    case 'draft':
      return access.draft;
    case 'organise':
      return access.organise;
    case 'send':
      return access.send;
    case 'contacts-read':
      return access.contacts === 'read';
    default:
      return false;
  }
}

/** The mail service itself did not answer (P-321). Said in words that cannot be mistaken for "nothing was found". */
export const NOT_ANSWERING_TEXT =
  'ERROR: the mail service is not answering right now, so this could not be done. This is NOT the same as "nothing found": ' +
  'the mailbox may well hold what you asked for. Do not conclude it is empty and do not report that there is no such mail. ' +
  'Try again later in this task, or tell the user that the mailbox could not be reached.';

/**
 * Turns whatever a mail call threw into a result. A rate limit or an outage
 * gets its own words; the earlier project returned an empty list for
 * both and its model concluded there was nothing to find.
 */
export function failure(err: unknown, doing: string): ToolOutput {
  if (err instanceof MailConnectorError) {
    if (err.kind === 'rate-limit' || err.kind === 'unavailable' || err.kind === 'timeout') {
      const wait = err.retryAfterMs !== undefined ? ` It asked to be left alone for about ${Math.max(1, Math.ceil(err.retryAfterMs / 1000))} seconds.` : '';
      return { ok: false, status: 'error', modelText: `${NOT_ANSWERING_TEXT}${wait}`, summary: 'The mail service is not answering', meta: { spillExempt: true } };
    }
    if (err.kind === 'needs-sign-in' || err.kind === 'auth') {
      return {
        ok: false,
        status: 'error',
        modelText: 'ERROR: this mailbox needs the owner to sign in again before it can be used. Nothing was done. Tell the user; trying again will not help until they have signed in.',
        summary: 'The mailbox needs to be signed in again',
        meta: { spillExempt: true },
      };
    }
    if (err.kind === 'not-found') {
      return { ok: false, status: 'error', modelText: 'ERROR: that message is no longer in the mailbox. Search again with mail_search to get current ids.', summary: 'That message is no longer there', meta: { spillExempt: true } };
    }
  }
  // The plain-language message of an app error is the app's own text; it holds no message content.
  const said = err instanceof Error && !(err instanceof MailConnectorError) ? err.message.replace(/\s+/g, ' ').slice(0, 300) : '';
  return {
    ok: false,
    status: 'error',
    modelText: `ERROR: ${doing} did not work.${said !== '' ? ` ${said}` : ''} Nothing was changed.`,
    summary: `${doing} did not work`,
    meta: { spillExempt: true },
  };
}

/** One line of text from somebody else's mail: no line breaks, bounded. The address in it is left exactly as it is (X-05). */
export function oneLine(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function formatAddress(address: { name?: string | undefined; address: string }): string {
  const name = address.name === undefined ? '' : oneLine(address.name, 100);
  return name === '' ? address.address : `${name} <${address.address}>`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
