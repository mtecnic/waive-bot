import { MailSendPayload } from '../../../../shared/mail';
import type { ApprovalDescription } from '../approvals/describers';

/**
 * The words for mail requests in the approvals inbox. Everything shown is
 * copied from the payload the approval is bound to: nothing is shortened,
 * summarised or left out, because what the owner reads here is what the
 * hash covers and what will be sent.
 */

export function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A message about to be sent, in reading order: the mailbox it leaves from,
 * every recipient (To, Cc and Bcc, each address in full), the subject, each
 * attached file with its name, size and fingerprint, then the whole text.
 * Null when the payload is not a message, so the inbox lists it field by
 * field instead of guessing.
 */
export function describeMailSend(payload: unknown): ApprovalDescription | null {
  const parsed = MailSendPayload.safeParse(payload);
  if (!parsed.success) return null;
  const message = parsed.data;
  const recipients = message.to.length + message.cc.length + message.bcc.length;
  const lines: ApprovalDescription['lines'] = [
    { label: 'Sent from', value: message.from },
    // An empty list is said, not skipped: "nobody in Bcc" is something the owner is entitled to see.
    { label: 'To', value: message.to.length > 0 ? message.to.join(', ') : 'Nobody' },
    { label: 'Cc (copy)', value: message.cc.length > 0 ? message.cc.join(', ') : 'Nobody' },
    { label: 'Bcc (hidden copy)', value: message.bcc.length > 0 ? message.bcc.join(', ') : 'Nobody' },
    { label: 'Subject', value: message.subject === '' ? '(no subject)' : message.subject },
  ];
  // The reference alone means nothing to the owner, so it is said what it is: the app's own name for a message already in the mailbox.
  if (message.inReplyTo !== undefined) lines.push({ label: 'This is a reply to', value: `An earlier message in this mailbox (its reference: ${message.inReplyTo})` });
  if (message.attachments.length === 0) lines.push({ label: 'Attached files', value: 'None' });
  message.attachments.forEach((file, index) => {
    lines.push({
      label: message.attachments.length === 1 ? 'Attached file' : `Attached file ${index + 1} of ${message.attachments.length}`,
      value: `${file.name} (${sizeWords(file.sizeBytes)}; fingerprint SHA-256 ${file.sha256})`,
    });
  });
  return {
    title: `Send a message to ${recipients} ${recipients === 1 ? 'person' : 'people'}`,
    lines,
    body: message.text,
  };
}

const MOVE_WORDS: Record<string, string> = { archive: 'the archive', trash: 'the bin', junk: 'junk mail', inbox: 'the inbox' };

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item): item is string => typeof item === 'string') ? value : null;
}

/** A change to messages: labels, read state, a move. Nothing is deleted for good and nothing is sent. */
export function describeMailChange(payload: unknown): ApprovalDescription | null {
  if (!isRecord(payload) || payload['tool'] !== 'mail_organise') return null;
  const ids = stringList(payload['messageIds']);
  const change = payload['change'];
  if (ids === null || !isRecord(change) || typeof payload['mailboxId'] !== 'string') return null;
  const lines: ApprovalDescription['lines'] = [
    { label: 'Mailbox', value: typeof payload['mailbox'] === 'string' ? payload['mailbox'] : payload['mailboxId'] },
    { label: ids.length === 1 ? 'Message' : `Messages (${ids.length})`, value: ids.join('\n') },
  ];
  const add = stringList(change['addLabels']);
  const remove = stringList(change['removeLabels']);
  if (add !== null && add.length > 0) lines.push({ label: 'Add the labels', value: add.join(', ') });
  if (remove !== null && remove.length > 0) lines.push({ label: 'Remove the labels', value: remove.join(', ') });
  if (typeof change['moveTo'] === 'string') lines.push({ label: 'Move to', value: MOVE_WORDS[change['moveTo']] ?? `the folder "${change['moveTo']}"` });
  if (typeof change['markRead'] === 'boolean') lines.push({ label: 'Mark as', value: change['markRead'] ? 'read' : 'unread' });
  // A change this page has no words for is left to the complete listing rather than shown as "nothing".
  if (lines.length === 2) return null;
  return { title: `Tidy ${ids.length} ${ids.length === 1 ? 'message' : 'messages'} in a mailbox`, lines };
}
