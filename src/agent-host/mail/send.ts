import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ApprovalDecision, ApprovalRequestInput } from '../../shared/approvals';
import type { AuditInput } from '../../shared/audit';
import { formatForName, formatRow } from '../../shared/attachments';
import { attachmentLimits } from '../../shared/attachmentLimits';
import type { ApprovalResolved, MailRequestSendResult } from '../../shared/ipc';
import type { MailboxConfig, MailSendPayload } from '../../shared/mail';
import { grantFor } from '../../shared/mail';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../contracts';
import { PERMANENT_NOTE, REFUSAL_PREFIX, RefusedBeforeAsking, RETRY_NOTE } from '../tools/refusals';
import { createWorkspaceAccess } from '../workspace/paths';
import type { MailOutboxDeps, OutboxStore, StoredDraft } from './outbox';
import { MAX_MESSAGE_ATTACHMENT_BYTES, readOutgoingFile } from './outgoingAttachments';
import { buildSendPayload, hashPayload, UnsendableDraftError } from './payload';
import type { BuiltSend } from './payload';
import type { MailOutbox, OutgoingMime } from './types';
import { MailConnectorError } from './types';

/**
 * The send path (E7, E9).
 *
 * Nothing leaves a mailbox except through `deliver`, and `deliver` is given
 * the hash that was approved. It reads each attached file once, builds the
 * canonical payload from those very bytes, and hands the message to the
 * mailbox only if that payload hashes to what was approved: the bytes that
 * are hashed are the bytes that are sent (P-318), and a recipient, a letter
 * of the text or a byte of a file changed after the owner said yes is
 * another hash and is refused.
 *
 * Whether a message may be sent is never decided here and never by a model.
 * The approvals inbox in the main process decides: a person, or a standing
 * send rule the owner wrote that is evaluated there by code. There is no
 * tier at which mail "just goes" (the earlier project registered its
 * send tool as auto-approved, which was only safe because the recipient was
 * fixed to the account owner; X-30).
 */

export interface LoadedFile {
  name: string;
  sizeBytes: number;
  sha256: string;
  bytes: Uint8Array;
  mime: string;
  /** The file lies in the bot's own folder and did not arrive by mail (outgoingAttachments.ts). Absent means not known, which counts as no. */
  own?: boolean;
}

export type LoadedFiles = { ok: true; files: LoadedFile[] } | { ok: false; message: string };

export interface SendResult {
  ok: boolean;
  message: string;
  messageId?: string;
}

export interface AskResult {
  state: 'sent' | 'queued' | 'refused';
  message: string;
}

export interface SenderParts {
  deps: MailOutboxDeps;
  /** Throws a plain-language Error when the drafts file cannot be used. */
  store(): OutboxStore;
  mailboxOf(id: string): MailboxConfig | undefined;
  audit(entry: AuditInput): Promise<void>;
  changed(mailboxId: string): void;
}

export interface Sender {
  describe(id: string): Promise<BuiltSend>;
  describeForBot(id: string, by: { botId: string; unattended: boolean; locked: boolean }): Promise<Pick<BuiltSend, 'payload' | 'facts'>>;
  readFiles(draft: StoredDraft): Promise<LoadedFiles>;
  newMessageId(mailbox: Pick<MailboxConfig, 'address'>): string;
  deliver(id: string, payloadHash: string, signal: AbortSignal): Promise<SendResult>;
  askAndSend(id: string, options: { unattended: boolean; signal: AbortSignal }): Promise<AskResult>;
  requestAsOwner(id: string): Promise<MailRequestSendResult>;
  resumePending(): Promise<void>;
  onSent(hook: (draft: StoredDraft) => Promise<void>): void;
}

/**
 * What the outbox offers the send tool beyond the seam: the tool's call has
 * already been through the executor's approval, so it hands over the hash
 * that was approved and nothing is asked twice.
 */
export interface ApprovedSender {
  /** The payload of a draft for a bot's send request. Remembers the hash that is being asked about. */
  describeSend(id: string, by: { botId: string; unattended: boolean; locked: boolean }): Promise<Pick<BuiltSend, 'payload' | 'facts'>>;
  /** Sends a draft whose approval the caller has already redeemed, and only if it still hashes to `payloadHash`. */
  sendApproved(id: string, payloadHash: string, signal: AbortSignal): Promise<SendResult>;
}

export function isApprovedSender(outbox: MailOutbox): outbox is MailOutbox & ApprovedSender {
  const candidate = outbox as Partial<ApprovedSender>;
  return typeof candidate.describeSend === 'function' && typeof candidate.sendApproved === 'function';
}

export const WAITING_NOTE = 'Waiting for your yes in Approvals. Nothing has been sent.';
const DENIED_NOTE = 'You said no to sending this, so it was not sent.';
const NO_ANSWER_NOTE = 'Nobody answered the request to send this, so it was not sent.';
/** How long the Mail page's "Ask to send" waits for an answer that comes at once (a rule, a saved yes) before it says "asked". */
const OWNER_WAIT_MS = 400;

/** Failures after which the message provably did not leave, so the day's count is given back. */
const NOT_SENT_KINDS = new Set(['auth', 'needs-sign-in', 'rate-limit', 'unavailable', 'tls', 'plaintext-refused', 'not-found']);
/** The mail service itself did not answer. Told apart from every other failure (P-321). */
const NOT_ANSWERING_KINDS = new Set(['rate-limit', 'unavailable', 'timeout']);

export const MAIL_NOT_ANSWERING = 'The mail service is not answering right now.';

function mimeOf(name: string): string {
  const format = formatForName(name);
  return (format === null ? undefined : formatRow(format).mimeTypes[0]) ?? 'application/octet-stream';
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export function createSender(parts: SenderParts): Sender {
  const { deps, store, mailboxOf, audit, changed } = parts;
  /** Drafts being handed to a mailbox right now: a draft is never sent twice by two paths that both hold a yes. */
  const inFlight = new Set<string>();
  /** Requests to send that are waiting for an answer, by draft. */
  const asking = new Map<string, Promise<AskResult>>();
  const sentHooks: ((draft: StoredDraft) => Promise<void>)[] = [];
  /** Lives as long as the host: requests raised from the Mail page or from the inbox are not tied to any chat turn. */
  const background = new AbortController();

  const readFiles = async (draft: StoredDraft): Promise<LoadedFiles> => {
    if (draft.attachments.length === 0) return { ok: true, files: [] };
    // A file gets onto a draft only through a bot's attach tool, so there is always a bot whose folders it must still be in.
    if (draft.botId === undefined) return { ok: false, message: 'The files on this draft belong to no bot, so they cannot be checked. Take them off to send it.' };
    const policy = await deps.policy.sandbox(draft.botId);
    if (policy === null) return { ok: false, message: 'The bot that attached the files no longer exists. Take the files off to send this.' };
    const workspace = createWorkspaceAccess(policy);
    const db = store();
    const maxFileBytes = attachmentLimits(deps.settings()).maxFileBytes;
    const files: LoadedFile[] = [];
    let total = 0;
    for (const entry of draft.attachments) {
      // Everything that was checked when the file was attached is checked again now: the folder may have been
      // taken away from the bot, the name may point somewhere else, the content may have become a quarantined file.
      const file = await readOutgoingFile({
        path: entry.path,
        botId: draft.botId,
        workspace,
        maxFileBytes,
        isQuarantinedMail: (sha256) => deps.attachments.isQuarantinedMail(sha256),
        isReleased: (sha256, botId) => Promise.resolve(db.isReleased(sha256, botId)),
        wasHandedOver: (abs, botId) => db.isReleasedPath(abs, botId),
      });
      if (!file.ok) return { ok: false, message: `The attached file "${entry.name}" cannot be sent. ${file.message}` };
      total += file.sizeBytes;
      if (total > MAX_MESSAGE_ATTACHMENT_BYTES) return { ok: false, message: 'Together the files on this message are larger than 25 MB, which most mail servers refuse.' };
      files.push({ name: entry.name, sizeBytes: file.sizeBytes, sha256: file.sha256, bytes: file.bytes, mime: mimeOf(entry.name), own: file.own });
    }
    return { ok: true, files };
  };

  const usableDraft = (id: string): StoredDraft => {
    const draft = store().get(id);
    if (draft === null || draft.state === 'discarded') throw new Error('This draft no longer exists.');
    if (draft.state === 'sent') throw new Error('This message has already been sent.');
    return draft;
  };

  const sendingMailbox = (draft: StoredDraft): MailboxConfig => {
    const mailbox = mailboxOf(draft.mailboxId);
    if (mailbox === undefined || !mailbox.enabled) throw new Error('The mailbox this draft was written for is not connected.');
    if (!mailbox.features.send) throw new Error('This mailbox was connected for reading only, so nothing can be sent from it.');
    // The bot's permission is looked at again at the moment of sending: taking it away stops what was already written.
    if (draft.botId !== undefined && !grantFor(deps.settings(), draft.botId, mailbox.id).send) throw new Error('This bot may not send from that mailbox.');
    return mailbox;
  };

  const prepare = async (draft: StoredDraft, mailbox: MailboxConfig): Promise<{ built: BuiltSend; files: LoadedFile[] }> => {
    const loaded = await readFiles(draft);
    if (!loaded.ok) throw new Error(loaded.message);
    try {
      const built = buildSendPayload({ draft, from: mailbox.address, attachments: loaded.files, threadFacts: (mailboxId, inReplyTo, recipients) => deps.mail.threadFacts(mailboxId, inReplyTo, recipients) });
      return { built, files: loaded.files };
    } catch (err) {
      if (err instanceof UnsendableDraftError) throw new Error(err.message, { cause: err });
      throw err;
    }
  };

  const describe = async (id: string): Promise<BuiltSend> => {
    const draft = usableDraft(id);
    return (await prepare(draft, sendingMailbox(draft))).built;
  };

  const update = (draft: StoredDraft, patch: Partial<StoredDraft> & { note?: string | undefined }): StoredDraft => {
    const next: StoredDraft = { ...draft, ...patch, updatedAt: deps.now().toISOString() };
    if ('note' in patch && patch.note === undefined) delete next.note;
    store().put(next, next.updatedAt);
    changed(next.mailboxId);
    return next;
  };

  /** The bot a request is made in the name of. The owner's own draft borrows a bot that may send from that mailbox. */
  const actingBot = (draft: StoredDraft): string | null => {
    if (draft.botId !== undefined) return draft.botId;
    const settings = deps.settings();
    const usable = settings.bots.filter((bot) => bot.preset !== 'locked');
    return (usable.find((bot) => grantFor(settings, bot.id, draft.mailboxId).send) ?? usable[0])?.id ?? null;
  };

  const newMessageId = (mailbox: Pick<MailboxConfig, 'address'>): string => {
    const domain = mailbox.address.slice(mailbox.address.lastIndexOf('@') + 1).toLowerCase() || 'localhost';
    return `${randomUUID()}@${domain}`;
  };

  const deliver = async (id: string, payloadHash: string, signal: AbortSignal): Promise<SendResult> => {
    const fail = (message: string): SendResult => ({ ok: false, message });
    if (inFlight.has(id)) return fail('This message is already being sent.');
    inFlight.add(id);
    try {
      let draft: StoredDraft;
      let mailbox: MailboxConfig;
      let prepared: { built: BuiltSend; files: LoadedFile[] };
      try {
        draft = usableDraft(id);
        mailbox = sendingMailbox(draft);
        prepared = await prepare(draft, mailbox);
      } catch (err) {
        return fail(err instanceof Error ? err.message : 'This draft could not be read.');
      }
      const resource = `mailbox:${mailbox.id}/draft:${draft.id}`;
      const base = { kind: 'mail' as const, ...(draft.botId !== undefined ? { botId: draft.botId } : {}), action: 'send', resource };
      const payload: MailSendPayload = prepared.built.payload;
      const hash = hashPayload(payload);
      if (payloadHash === '' || hash !== payloadHash) {
        await audit({ ...base, status: 'send-refused', detail: 'changed-after-approval', payloadHash: hash });
        return fail('The message changed after it was approved, so it was not sent. It has to be asked for again as it is now.');
      }

      const db = store();
      const slot = db.takeSendSlot(mailbox.id, mailbox.maxSendsPerDay, deps.now());
      if (!slot.ok) {
        update(draft, { state: 'failed', note: `Not sent: this mailbox has reached its limit of ${mailbox.maxSendsPerDay} messages for today.` });
        await audit({ ...base, status: 'send-refused', detail: `daily-limit ${mailbox.maxSendsPerDay}`, payloadHash: hash });
        return fail(`This mailbox has reached its limit of ${mailbox.maxSendsPerDay} messages for today, so the message was not sent. It can be sent tomorrow. (The limit for a whole mailbox is fixed in this version; no page of the app changes it.)`);
      }

      const messageId = newMessageId(mailbox);
      const recipients = [...new Set([...payload.to, ...payload.cc, ...payload.bcc])];
      let serverId: string | undefined;
      let serverFolder: string | undefined;
      try {
        // Composed from the payload that was hashed and the bytes that were hashed: nothing is read again after this point.
        const source: OutgoingMime = {
          from: { address: payload.from },
          to: payload.to.map((address) => ({ address })),
          cc: payload.cc.map((address) => ({ address })),
          bcc: payload.bcc.map((address) => ({ address })),
          subject: payload.subject,
          text: payload.text,
          // The header names the answered message by its own Message-ID (the last of the references the store gave),
          // not by the id the app knows it under, which means nothing to the recipient's mail program.
          ...(payload.inReplyTo !== undefined ? { inReplyTo: prepared.built.thread.references.at(-1) ?? payload.inReplyTo } : {}),
          ...(prepared.built.thread.references.length > 0 ? { references: prepared.built.thread.references } : {}),
          attachments: prepared.files.map((file) => ({ filename: file.name, mime: file.mime, content: file.bytes })),
          messageId,
          date: deps.now().toISOString(),
        };
        const raw = deps.mime.compose(source);
        const connector = deps.mail.connector(mailbox.id);
        // The same content twice: as the whole message, and as what it was made from, for a service that takes a
        // large message only in pieces. Both come from the payload and the bytes that were hashed.
        const sent = await connector.send(
          raw,
          { from: payload.from, to: recipients },
          { ...(prepared.built.thread.providerThreadId !== undefined ? { threadId: prepared.built.thread.providerThreadId } : {}), source },
          signal,
        );
        serverId = sent.id;
        serverFolder = sent.folder;
      } catch (err) {
        const kind = err instanceof MailConnectorError ? err.kind : 'error';
        if (NOT_SENT_KINDS.has(kind)) db.refundSendSlot(mailbox.id, deps.now());
        const notAnswering = NOT_ANSWERING_KINDS.has(kind);
        const why = notAnswering
          ? `${MAIL_NOT_ANSWERING} The message was not confirmed as sent and is kept as a draft.`
          : kind === 'needs-sign-in' || kind === 'auth'
            ? 'The mailbox needs to be signed in again before anything can be sent. The message is kept as a draft.'
            : 'The mailbox did not accept the message. It is kept as a draft.';
        deps.log(`sending from ${mailbox.id} failed (${kind})`, err instanceof MailConnectorError ? undefined : err);
        update(draft, { state: 'failed', note: `Not sent. ${why}` });
        await audit({ ...base, status: 'send-failed', detail: `reason ${kind}`, payloadHash: hash });
        return fail(why);
      }

      const sentAt = deps.now().toISOString();
      const done = update(draft, { state: 'sent', note: undefined, sentMessageId: messageId });
      db.logSend({
        draftId: draft.id,
        mailboxId: mailbox.id,
        ...(draft.botId !== undefined ? { botId: draft.botId } : {}),
        payloadHash: hash,
        messageId,
        sentAt,
        // What later tells this very message from one that only carries its Message-ID (mail/service.ts).
        ...(serverId !== undefined && serverId !== '' ? { serverId: serverId.slice(0, 512) } : {}),
        ...(serverFolder !== undefined && serverFolder !== '' ? { serverFolder: serverFolder.slice(0, 255) } : {}),
      });
      await audit({
        ...base,
        status: 'sent',
        detail: `message ${messageId}${serverId !== undefined ? `; server id ${serverId.slice(0, 200)}` : ''}; recipients ${recipients.length}; attachments ${prepared.files.length}; today ${slot.count} of ${mailbox.maxSendsPerDay}`,
        payloadHash: hash,
      });
      for (const hook of sentHooks) await hook(done).catch((err: unknown) => deps.log('a step after sending failed', err));
      return { ok: true, message: `Sent to ${plural(recipients.length, 'recipient')}.`, messageId };
    } catch (err) {
      deps.log('a send failed unexpectedly', err);
      return fail('The message could not be sent because of a fault in the app. It is kept as a draft.');
    } finally {
      inFlight.delete(id);
    }
  };

  const askOnce = async (id: string, options: { unattended: boolean; signal: AbortSignal }): Promise<AskResult> => {
    const refused = (message: string): AskResult => ({ state: 'refused', message });
    let draft: StoredDraft;
    let built: BuiltSend;
    let mailbox: MailboxConfig;
    try {
      draft = usableDraft(id);
      mailbox = sendingMailbox(draft);
      built = (await prepare(draft, mailbox)).built;
    } catch (err) {
      return refused(err instanceof Error ? err.message : 'This draft could not be read.');
    }
    const botId = actingBot(draft);
    if (botId === null) return refused('There is no bot that may send mail. Give a bot permission to send from this mailbox first.');
    const hash = hashPayload(built.payload);
    const recipients = built.payload.to.length + built.payload.cc.length + built.payload.bcc.length;
    const ref = `mail-send:${draft.id}`.slice(0, 96);
    const input: ApprovalRequestInput = {
      runId: ref,
      taskId: ref,
      botId,
      kind: 'mail-send',
      action: 'send',
      ruleKey: `mail:send:${mailbox.id}`,
      summary: `Send "${built.payload.subject.slice(0, 120)}" to ${plural(recipients, 'recipient')} from ${built.payload.from}`,
      payload: built.payload,
      reason: '',
      unattended: options.unattended,
      alwaysAllowOffered: false,
      facts: built.facts,
    };
    update(draft, { state: 'awaiting-approval', note: WAITING_NOTE, askedHash: hash });

    let decision: ApprovalDecision;
    try {
      decision = await deps.approvals.request(input, options.signal);
    } catch (err) {
      deps.log('the request to send could not be made', err);
      const current = store().get(id);
      if (current !== null && current.state === 'awaiting-approval') update(current, { state: 'draft', note: 'The request to send could not be made. Try again.' });
      return refused('The request to send could not be made.');
    }
    // The draft as it is now: it may have been edited, discarded or sent while the request waited.
    const current = store().get(id);
    if (current === null || current.state === 'discarded' || current.state === 'sent') return refused('This draft no longer exists.');
    const settle = (note: string): void => {
      if (current.state === 'awaiting-approval' && current.askedHash === hash) update(current, { state: 'draft', note });
    };
    switch (decision.outcome) {
      case 'queued':
        return { state: 'queued', message: WAITING_NOTE };
      case 'denied':
        settle(decision.by === 'user' ? DENIED_NOTE : 'The settings for this bot do not allow sending, so this was not sent.');
        return refused(decision.by === 'user' ? DENIED_NOTE : 'The settings for this bot do not allow sending.');
      case 'expired':
      case 'cancelled':
        settle(NO_ANSWER_NOTE);
        return refused(NO_ANSWER_NOTE);
      case 'approved': {
        const token = decision.token;
        const expired = token.expiresAt !== undefined && Date.parse(token.expiresAt) <= deps.now().getTime();
        if (token.payloadHash !== hash || token.botId !== botId || expired) {
          settle('The approval did not match this message, so it was not sent.');
          return refused('The approval did not match this message.');
        }
        // Handed back to the process that gave it, with exactly what is about to be sent. Once, and only for this payload.
        const accepted = await deps.approvals.redeem(token, built.payload).then(
          (answer) => answer === true,
          () => false,
        );
        if (!accepted) {
          settle('The approval could not be used, so this was not sent.');
          return refused('The approval could not be used.');
        }
        const sent = await deliver(id, hash, options.signal);
        if (!sent.ok) {
          // deliver marks failures it knows about; a changed draft is simply a draft again.
          const after = store().get(id);
          if (after !== null && after.state === 'awaiting-approval') update(after, { state: 'draft', note: sent.message });
        }
        return sent.ok ? { state: 'sent', message: sent.message } : refused(sent.message);
      }
      default:
        // An outcome this build does not know is not a yes.
        settle(NO_ANSWER_NOTE);
        return refused(NO_ANSWER_NOTE);
    }
  };

  const askAndSend = (id: string, options: { unattended: boolean; signal: AbortSignal }): Promise<AskResult> => {
    const waiting = asking.get(id);
    if (waiting !== undefined) return waiting;
    const run = askOnce(id, options)
      .catch((err: unknown): AskResult => {
        deps.log('a request to send failed unexpectedly', err);
        return { state: 'refused', message: 'The request to send could not be made.' };
      })
      .finally(() => asking.delete(id));
    asking.set(id, run);
    return run;
  };

  // The owner answered a request that was queued while nobody was watching. Approving it is what sends it: the
  // host asks again for the same payload, and the single-use permission the inbox just saved lets exactly it through.
  const onResolved = async (event: ApprovalResolved): Promise<void> => {
    if (event.kind !== 'mail-send') return;
    let hits: StoredDraft[];
    try {
      hits = store()
        .byAskedHash(event.payloadHash)
        .filter((draft) => draft.state !== 'sent' && draft.state !== 'discarded' && actingBot(draft) === event.botId);
    } catch (err) {
      deps.log('an answered send request could not be matched to a draft', err);
      return;
    }
    for (const draft of hits) {
      if (event.outcome === 'approved') {
        // If the draft was edited meanwhile it hashes to something else, the saved permission does not cover it,
        // and this becomes a new request for the owner instead of a send.
        await askAndSend(draft.id, { unattended: true, signal: background.signal });
      } else {
        update(draft, { state: 'draft', note: DENIED_NOTE });
        await audit({ kind: 'mail', ...(draft.botId !== undefined ? { botId: draft.botId } : {}), action: 'send', status: 'send-not-approved', resource: `mailbox:${draft.mailboxId}/draft:${draft.id}`, payloadHash: event.payloadHash });
      }
    }
  };
  deps.deferred.on('mail-send', onResolved);

  return {
    describe,
    async describeForBot(id, by) {
      const draft = usableDraft(id);
      if (draft.botId !== by.botId) throw new Error('This draft no longer exists.');
      const built = (await prepare(draft, sendingMailbox(draft))).built;
      const hash = hashPayload(built.payload);
      // An unattended run will be told "queued" and never comes back, so the draft itself has to say it is waiting.
      // A read-only bot is refused outright and nothing waits.
      const waits = by.unattended && !by.locked;
      const state = waits ? 'awaiting-approval' : draft.state;
      if (draft.askedHash !== hash || draft.state !== state) update(draft, { askedHash: hash, state, ...(waits ? { note: WAITING_NOTE } : {}) });
      return { payload: built.payload, facts: built.facts };
    },
    readFiles,
    newMessageId,
    deliver,
    askAndSend,
    async requestAsOwner(id) {
      if (asking.has(id)) return { state: 'asked', message: WAITING_NOTE };
      const flow = askAndSend(id, { unattended: false, signal: background.signal });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const quick = await Promise.race([
        flow,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), OWNER_WAIT_MS);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (quick === null || quick.state === 'queued') return { state: 'asked', message: WAITING_NOTE };
      return { state: quick.state, message: quick.message };
    },
    async resumePending() {
      let waiting: StoredDraft[];
      try {
        waiting = store().byState('awaiting-approval');
      } catch {
        return;
      }
      for (const draft of waiting) {
        if (!asking.has(draft.id)) await askAndSend(draft.id, { unattended: true, signal: background.signal });
      }
    },
    onSent: (hook) => void sentHooks.push(hook),
  };
}

// ---------------------------------------------------------------------------
// mail_send
// ---------------------------------------------------------------------------

const SendArgs = z.object({
  draft_id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/).describe('The id of the draft to send, as mail_draft returned it.'),
});
type SendArgs = z.infer<typeof SendArgs>;

const refusal = (text: string, permanent: boolean, summary: string): ToolOutput => ({
  ok: false,
  status: 'policy_refused',
  modelText: `${REFUSAL_PREFIX}${text} ${permanent ? PERMANENT_NOTE : RETRY_NOTE}`,
  summary,
  meta: { spillExempt: true },
});

const NO_DRAFT = 'There is no draft with that id that this bot wrote. Write one with mail_draft first and use the id it returns.';
const MAX_REMEMBERED = 500;

/**
 * Sends a draft. The argument is a draft id and nothing else: what goes out
 * is what the outbox holds, never text passed in the call, so the owner is
 * asked about the stored message and the stored message is what is sent.
 *
 * "Always allow" is never offered. In a run nobody is watching the executor
 * answers "queued" and this tool's `run` is never called: the draft waits in
 * Approvals and is sent from there if the owner says yes.
 */
export function createMailSendTool(deps: { outbox: MailOutbox }): ToolSpec<SendArgs> {
  const { outbox } = deps;
  /** The hash of the payload last described for a run's draft: what the executor compared and the inbox approved. */
  const described = new Map<string, string>();
  const keyOf = (ctx: ToolRunContext, id: string): string => `${ctx.runId}\u0000${id}`;

  return {
    name: 'mail_send',
    description:
      'Asks to send a draft written with mail_draft. The owner is shown the whole message and decides; nothing is sent without that, ' +
      'unless the owner has written a sending rule that covers it. In a scheduled run the draft waits in the approvals list and is not sent yet.',
    category: 'mail',
    effect: 'write',
    schema: SendArgs,
    timeoutMs: 120_000,
    maxInputBytes: 2048,
    maxOutputBytes: 8000,
    network: 'egress',
    rateLimit: { max: 20, perMs: 60_000 },
    contentKind: 'external',
    available: (ctx) => ctx.configured.mail.send,

    async approval(args, ctx): Promise<ApprovalDescriptor | null> {
      const draft = await outbox.get(args.draft_id);
      if (draft === null || draft.botId !== ctx.botId) throw new RefusedBeforeAsking(refusal(NO_DRAFT, false, 'Not sent: no such draft'));
      if (draft.state === 'sent') throw new RefusedBeforeAsking(refusal('That message has already been sent. It will not be sent a second time.', true, 'Not sent: it was already sent'));
      // Asked again for this mailbox on every call: being offered the tool is not permission for every mailbox.
      if (!grantFor(ctx.services.settings(), ctx.botId, draft.mailboxId).send) {
        throw new RefusedBeforeAsking(refusal('This bot may not send from that mailbox.', true, 'Not sent: this bot may not send from that mailbox'));
      }
      let built: Pick<BuiltSend, 'payload' | 'facts'>;
      try {
        built = isApprovedSender(outbox)
          ? await outbox.describeSend(args.draft_id, { botId: ctx.botId, unattended: ctx.unattended, locked: ctx.policy.preset === 'locked' })
          : await outbox.payloadFor(args.draft_id);
      } catch (err) {
        const why = err instanceof Error ? err.message : 'The draft could not be read.';
        throw new RefusedBeforeAsking(refusal(why, false, 'Not sent: the draft cannot be sent as it is'));
      }
      if (described.size >= MAX_REMEMBERED) described.delete(described.keys().next().value as string);
      described.set(keyOf(ctx, args.draft_id), hashPayload(built.payload));
      const recipients = built.payload.to.length + built.payload.cc.length + built.payload.bcc.length;
      return {
        kind: 'mail-send',
        action: 'send',
        ruleKey: `mail:send:${draft.mailboxId}`,
        summary: `Send "${built.payload.subject.slice(0, 120)}" to ${plural(recipients, 'recipient')} from ${built.payload.from}`,
        // The whole message in its canonical form. The approval is for exactly this.
        payload: built.payload,
        reason: 'The bot wants to send this message from your mailbox.',
        alwaysAllowOffered: false,
        facts: built.facts,
      };
    },

    async run(args, ctx): Promise<ToolOutput> {
      const key = keyOf(ctx, args.draft_id);
      const approvedHash = described.get(key);
      described.delete(key);
      const draft = await outbox.get(args.draft_id);
      if (draft === null || draft.botId !== ctx.botId) return refusal(NO_DRAFT, false, 'Not sent: no such draft');
      if (!grantFor(ctx.services.settings(), ctx.botId, draft.mailboxId).send) return refusal('This bot may not send from that mailbox.', true, 'Not sent: this bot may not send from that mailbox');

      let result: SendResult;
      if (isApprovedSender(outbox)) {
        // No hash means nobody was asked about this call. That is never a send.
        if (approvedHash === undefined) return refusal('This message has not been approved.', false, 'Not sent: not approved');
        result = await outbox.sendApproved(args.draft_id, approvedHash, ctx.signal);
      } else {
        // An outbox that only knows the plain seam asks for its own approval of what it is about to send.
        result = await outbox.send(args.draft_id, ctx.signal);
      }
      if (!result.ok) {
        const notAnswering = result.message.startsWith(MAIL_NOT_ANSWERING);
        return {
          ok: false,
          status: 'error',
          modelText: `NOT SENT. ${result.message}${notAnswering ? ' This is a problem with the mail service, not with the message: do not rewrite it. Try again later or tell the user.' : ''}`,
          summary: notAnswering ? 'Not sent: the mail service is not answering' : 'Not sent',
          ui: { kind: 'mail', mailboxId: draft.mailboxId, draftId: draft.id, change: 'drafted' },
          meta: { spillExempt: true },
        };
      }
      return {
        ok: true,
        modelText: `Sent from mailbox ${draft.mailboxId}. ${result.message}${result.messageId !== undefined ? ` Message id: ${result.messageId}` : ''}`,
        summary: `Sent "${draft.subject.slice(0, 80)}"`,
        ui: { kind: 'mail', mailboxId: draft.mailboxId, draftId: draft.id, change: 'sent' },
        // That the bot's own message went out: nothing anybody else wrote.
        meta: { spillExempt: true, outside: 'none' },
      };
    },
  };
}
