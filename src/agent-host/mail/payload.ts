import { createHash } from 'node:crypto';
import type { ApprovalRequestInput } from '../../shared/approvals';
import { canonicalJson } from '../../shared/canonical';
import type { MailDraft } from '../../shared/mail';
import { MailSendPayload } from '../../shared/mail';
import type { MailReadApi } from './types';

/**
 * The canonical form of a message about to be sent, and the facts a send
 * rule is judged on.
 *
 * The approval is bound to the hash of this payload and the send path builds
 * it again from what it is about to transmit, so both must come out of this
 * one function. Nothing here is taken from a model: the addresses and the
 * text come from the stored draft, the attachment hashes from the files as
 * they are on disk now, and the thread facts from the mail store.
 */

export interface AttachmentFact {
  name: string;
  sizeBytes: number;
  sha256: string;
  /** The file lies in the bot's own folder and did not arrive by mail. Not part of what is approved; absent counts as no. */
  own?: boolean;
}

export type SendFacts = NonNullable<ApprovalRequestInput['facts']>;

export interface BuiltSend {
  payload: MailSendPayload;
  facts: SendFacts;
  /** What goes into the References header and which provider thread the message joins. Not part of what is approved. */
  thread: { references: string[]; providerThreadId?: string };
}

/** The draft cannot be put in the canonical form (no recipient, a bad address, too long). The message is plain language. */
export class UnsendableDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsendableDraftError';
  }
}

export const sha256Hex = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

/** The hash an approval is bound to: the same function the approvals inbox uses in the main process. */
export function hashPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

/** Lower case, each address once, sorted: two drafts that differ only in the order or case of recipients are one message. */
export function canonicalAddresses(list: readonly string[]): string[] {
  return [...new Set(list.map((address) => address.trim().toLowerCase()).filter((address) => address !== ''))].sort();
}

export interface BuildSendInput {
  draft: Pick<MailDraft, 'mailboxId' | 'to' | 'cc' | 'bcc' | 'subject' | 'text' | 'inReplyTo'>;
  /** The sending mailbox's own address. */
  from: string;
  /** Each attached file as it is on disk at this moment, in the draft's order. */
  attachments: readonly AttachmentFact[];
  threadFacts: MailReadApi['threadFacts'];
}

export function buildSendPayload(input: BuildSendInput): BuiltSend {
  const { draft } = input;
  const to = canonicalAddresses(draft.to);
  const cc = canonicalAddresses(draft.cc);
  const bcc = canonicalAddresses(draft.bcc);
  const recipients = [...new Set([...to, ...cc, ...bcc])];
  if (recipients.length === 0) throw new UnsendableDraftError('This draft has nobody to send to yet.');
  const inReplyTo = draft.inReplyTo !== undefined && draft.inReplyTo.trim() !== '' ? draft.inReplyTo.trim() : undefined;

  const parsed = MailSendPayload.safeParse({
    mailboxId: draft.mailboxId,
    from: input.from.trim().toLowerCase(),
    to,
    cc,
    bcc,
    subject: draft.subject,
    text: draft.text,
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    attachments: input.attachments.map((file) => ({ name: file.name, sizeBytes: file.sizeBytes, sha256: file.sha256 })),
  });
  if (!parsed.success) throw new UnsendableDraftError('This draft cannot be sent as it is: an address, the subject or an attachment is not usable.');

  // Asked of the store, with the recipients as they will be sent. A store that cannot answer can only make a
  // standing rule not apply, so the owner is asked.
  let facts: { replyInThread: boolean; autoSubmittedThread: boolean; references: string[]; providerThreadId?: string | undefined; latestInboundFrom?: string | null | undefined };
  try {
    const found = input.threadFacts(draft.mailboxId, inReplyTo, recipients);
    facts = {
      replyInThread: found.replyInThread === true,
      autoSubmittedThread: found.autoSubmittedThread === true,
      references: [...found.references],
      providerThreadId: found.providerThreadId,
      latestInboundFrom: found.latestInboundFrom === null ? null : typeof found.latestInboundFrom === 'string' ? found.latestInboundFrom.trim().toLowerCase().slice(0, 320) : undefined,
    };
  } catch {
    // An automatic thread is the dangerous unknown, so that is what an unanswerable store is taken to be.
    facts = { replyInThread: false, autoSubmittedThread: true, references: [] };
  }
  return {
    payload: parsed.data,
    // A reply is only a reply when the draft names the message it answers.
    facts: {
      mail: {
        replyInThread: inReplyTo !== undefined && facts.replyInThread,
        autoSubmittedThread: facts.autoSubmittedThread,
        // Read by learned trust only (shared/learnedTrust.ts): who the thread's last incoming message is from,
        // and whether every attached file is the bot's own. Left out where it is not known or does not apply.
        ...(inReplyTo !== undefined && facts.latestInboundFrom !== undefined ? { latestInboundFrom: facts.latestInboundFrom } : {}),
        ...(input.attachments.length > 0 ? { attachmentsOwn: input.attachments.every((file) => file.own === true) } : {}),
      },
    },
    thread: { references: facts.references, ...(facts.providerThreadId !== undefined ? { providerThreadId: facts.providerThreadId } : {}) },
  };
}
