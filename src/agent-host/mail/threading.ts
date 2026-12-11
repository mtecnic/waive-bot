/**
 * Which conversation a message belongs to.
 *
 * A provider that groups mail itself (Gmail, Microsoft) is believed. For
 * plain IMAP the message's own References and In-Reply-To headers are used:
 * the conversation is named after its first message, so a reply that
 * arrives before the message it answers still lands in the same thread.
 */

/** A Message-ID as written in a header, without its angle brackets. */
export function normaliseMessageId(value: string | undefined): string {
  if (value === undefined) return '';
  const inner = /<([^<>\s]+)>/.exec(value)?.[1] ?? value;
  return inner.replace(/[<>\s]/g, '').slice(0, 512);
}

export interface ThreadingInput {
  /** The provider's own thread id, when it has one. */
  providerThreadId?: string;
  /** The provider's id for this message: the fallback name when the message has no Message-ID. */
  providerId: string;
  messageId: string;
  inReplyTo?: string;
  references: string[];
}

/**
 * The thread key. `known` answers "which thread is the message with this
 * Message-ID already in", so a reply joins the thread of anything it refers
 * to that is already stored, even when the chain of references is broken.
 */
export function threadKeyFor(input: ThreadingInput, known: (rfcMessageId: string) => string | undefined): string {
  if (input.providerThreadId !== undefined && input.providerThreadId !== '') return `t:${input.providerThreadId}`.slice(0, 600);
  const refs = input.references.map(normaliseMessageId).filter((id) => id !== '');
  const replyTo = normaliseMessageId(input.inReplyTo);
  // Newest reference first: the nearest stored relative decides.
  for (const id of [replyTo, ...[...refs].reverse()]) {
    if (id === '') continue;
    const key = known(id);
    if (key !== undefined) return key;
  }
  const own = normaliseMessageId(input.messageId);
  const root = refs[0] ?? (replyTo !== '' ? replyTo : own !== '' ? own : `id:${input.providerId}`);
  return `m:${root}`.slice(0, 600);
}

/** The References list a reply to this message carries: its own references and then itself, bounded. */
export function referencesForReply(message: { rfcMessageId: string; references: string[] }): string[] {
  const all = [...message.references.map(normaliseMessageId), normaliseMessageId(message.rfcMessageId)].filter((id) => id !== '');
  return [...new Set(all)].slice(-30).map((id) => `<${id}>`);
}
