import type { MailboxConfig, MailUse } from '../../../shared/mail';
import { apiBaseOf, arrayField, createRestClient, field, stringField } from '../../calendar/restClient';
import type { RestClient, RestReply } from '../../calendar/restClient';
import { MailConnectorError } from '../types';
import type { MailboxConnector, MailConnectorDeps, MailConnectorFactory, MailModification, MailSyncResult, MimeCodec, RawMailRef } from '../types';

/**
 * A Gmail mailbox over Gmail's REST API.
 *
 * NOT TESTED AGAINST GOOGLE: every request shape here follows Google's
 * published API reference and is exercised against a stand-in server in the
 * tests. No real Gmail account has been contacted from this code.
 *
 * The connector moves bytes and labels and decides nothing. It keeps no
 * token: one is asked for per request and dropped.
 */

export const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1';
const SERVICE = 'Gmail';
/** The largest draft kept as one message in Gmail's Drafts. */
const MAX_RAW_BYTES = 25 * 1024 * 1024;

/**
 * Sending. A message up to a few megabytes goes in one request, as text
 * inside JSON. A larger one goes to Gmail's upload address as the message
 * itself, in pieces ("resumable upload"): one request opens a session and
 * names the size, the pieces follow, and when one fails the session is
 * asked how far it got and the upload goes on from there, a bounded number
 * of times. Google documents 35 MB as the most a message sent this way may
 * be, files and their encoding included.
 *
 * NOT TESTED AGAINST GOOGLE, like the rest of this file.
 */
export const GMAIL_SIMPLE_SEND_MAX_BYTES = 3 * 1024 * 1024;
export const GMAIL_UPLOAD_MAX_BYTES = 35 * 1024 * 1024;
/** One piece: a multiple of the 256 KiB unit Google asks for. */
export const GMAIL_UPLOAD_CHUNK_BYTES = 32 * 256 * 1024;
export const GMAIL_UPLOAD_MAX_RETRIES = 5;
const UPLOAD_RETRY_BASE_MS = 500;
const UPLOAD_RETRY_MAX_MS = 8000;
const UPLOAD_PATH = '/users/me/messages/send';
/** A resync after a long absence is cut off here and picked up by the next sync from where it stopped. */
const MAX_HISTORY_PAGES = 25;
const HISTORY_CURSOR = 'h:';
/** Kept out of the local copy: drafts are the owner's unfinished thoughts, and spam and bin are what they threw away. */
const SKIPPED_LABELS = new Set(['DRAFT', 'SPAM', 'TRASH']);

const toBase64Url = (raw: Uint8Array): string => Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64url');

/**
 * Gmail and Graph take the recipients from the message itself, and the
 * composer deliberately writes no Bcc header. So the blind-copy recipients
 * (those in the envelope that no To or Cc header names) are put in a Bcc
 * header for the provider, which delivers to them and removes the header
 * from every copy. Without this they would silently receive nothing.
 */
export function withBccForProvider(raw: Uint8Array, envelopeTo: readonly string[], mime: MimeCodec): Uint8Array {
  const parsed = mime.parse(raw);
  const visible = new Set([...parsed.to, ...parsed.cc, ...parsed.bcc].map((entry) => entry.address.trim().toLowerCase()));
  const hidden = [...new Set(envelopeTo.map((address) => address.trim().toLowerCase()))].filter((address) => address !== '' && !visible.has(address));
  if (hidden.length === 0) return raw;
  // An address is checked before it is written into a header: nothing in it may start a new line.
  if (hidden.some((address) => /[\r\n\s<>,;"]/.test(address) || !address.includes('@'))) {
    throw new MailConnectorError('protocol', 'One of the blind-copy addresses is not a plain email address, so the message was not sent.');
  }
  const header = Buffer.from(`Bcc: ${hidden.join(',\r\n ')}\r\n`, 'ascii');
  const out = new Uint8Array(header.byteLength + raw.byteLength);
  out.set(header, 0);
  out.set(raw, header.byteLength);
  return out;
}

class GmailConnector implements MailboxConnector {
  readonly mailboxId: string;
  readonly provider = 'gmail' as const;
  /** Label names and ids, both ways. Names are the owner's; ids are Gmail's. Refreshed when a name or id is not found. */
  private labelIds: Map<string, string> | null = null;
  private labelNames = new Map<string, string>();

  constructor(
    private readonly mailbox: MailboxConfig,
    private readonly deps: MailConnectorDeps,
  ) {
    this.mailboxId = mailbox.id;
  }

  capabilities() {
    // Saving a draft in Gmail needs the wider permission that comes with "organise"; without it drafts stay in the app.
    return { labels: true, folders: false, threads: true, serverDrafts: this.mailbox.features.organise, savesSentCopy: true };
  }

  private client(use: MailUse): RestClient {
    return createRestClient({
      base: apiBaseOf(GMAIL_API_BASE, this.deps.apiBase),
      service: SERVICE,
      credential: (opts) => this.deps.credentials.get(use, opts),
      ...(this.deps.fetch !== undefined ? { fetch: this.deps.fetch } : {}),
    });
  }

  async check(signal: AbortSignal): Promise<{ address: string }> {
    const profile = (await this.client('sync').request({ path: '/users/me/profile' }, signal)).json();
    const address = stringField(profile, 'emailAddress');
    if (address === undefined || address === '') throw new MailConnectorError('protocol', 'Gmail did not say whose mailbox this is.');
    return { address: address.toLowerCase() };
  }

  async sync(cursor: string | null, opts: { sinceIso: string; max: number }, signal: AbortSignal): Promise<MailSyncResult> {
    const client = this.client('sync');
    if (cursor !== null && cursor.startsWith(HISTORY_CURSOR)) {
      try {
        return await this.syncHistory(client, cursor.slice(HISTORY_CURSOR.length), signal);
      } catch (err) {
        // Gmail forgets history after about a week. That is not an error and not an empty mailbox: start over from the window.
        if (!(err instanceof MailConnectorError) || err.kind !== 'not-found') throw err;
        this.deps.log(`gmail ${this.mailboxId}: the saved position is too old; reading the mailbox again from the start of its window`);
      }
    }
    return this.syncFull(client, opts, signal);
  }

  private async syncFull(client: RestClient, opts: { sinceIso: string; max: number }, signal: AbortSignal): Promise<MailSyncResult> {
    // The position is taken before the list is read, so a message that arrives in between shows up in the next sync, not never.
    const profile = (await client.request({ path: '/users/me/profile' }, signal)).json();
    const historyId = stringField(profile, 'historyId') ?? String(field(profile, 'historyId') ?? '');
    if (!/^\d+$/.test(historyId)) throw new MailConnectorError('protocol', 'Gmail did not give a position to continue from.');
    const since = Date.parse(opts.sinceIso);
    const after = Number.isFinite(since) ? Math.floor(since / 1000) : Math.floor(this.deps.now().getTime() / 1000) - 30 * 86_400;
    const added: RawMailRef[] = [];
    let pageToken: string | undefined;
    do {
      const page = (
        await client.request(
          {
            path: '/users/me/messages',
            // Spam and bin are left out by Gmail unless asked for; drafts and chats are left out here.
            query: { q: `after:${after} -in:draft -in:chats`, maxResults: String(Math.min(500, Math.max(1, opts.max - added.length))), pageToken },
          },
          signal,
        )
      ).json();
      for (const item of arrayField(page, 'messages')) {
        const id = stringField(item, 'id');
        if (id === undefined) continue;
        const threadId = stringField(item, 'threadId');
        added.push({ id, ...(threadId !== undefined ? { threadId } : {}) });
        if (added.length >= opts.max) break;
      }
      pageToken = stringField(page, 'nextPageToken');
    } while (pageToken !== undefined && added.length < opts.max);
    return { added, changed: [], removed: [], cursor: `${HISTORY_CURSOR}${historyId}` };
  }

  private async syncHistory(client: RestClient, startHistoryId: string, signal: AbortSignal): Promise<MailSyncResult> {
    const added = new Map<string, RawMailRef>();
    const changed = new Map<string, RawMailRef>();
    const removed = new Set<string>();
    const refOf = (entry: unknown): RawMailRef | null => {
      const message = field(entry, 'message');
      const id = stringField(message, 'id');
      if (id === undefined) return null;
      const threadId = stringField(message, 'threadId');
      return { id, ...(threadId !== undefined ? { threadId } : {}) };
    };
    const skipped = (entry: unknown): boolean => arrayField(field(entry, 'message'), 'labelIds').some((label) => typeof label === 'string' && SKIPPED_LABELS.has(label));

    let position = startHistoryId;
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const page = (await client.request({ path: '/users/me/history', query: { startHistoryId, maxResults: '500', pageToken } }, signal)).json();
      for (const record of arrayField(page, 'history')) {
        for (const entry of arrayField(record, 'messagesAdded')) {
          const ref = refOf(entry);
          if (ref !== null && !skipped(entry)) added.set(ref.id, ref);
        }
        for (const entry of [...arrayField(record, 'labelsAdded'), ...arrayField(record, 'labelsRemoved')]) {
          const ref = refOf(entry);
          if (ref !== null && !added.has(ref.id)) changed.set(ref.id, ref);
        }
        for (const entry of arrayField(record, 'messagesDeleted')) {
          const ref = refOf(entry);
          if (ref === null) continue;
          added.delete(ref.id);
          changed.delete(ref.id);
          removed.add(ref.id);
        }
      }
      pageToken = stringField(page, 'nextPageToken');
      pages += 1;
      const latest = stringField(page, 'historyId') ?? String(field(page, 'historyId') ?? '');
      if (pageToken === undefined) {
        if (/^\d+$/.test(latest)) position = latest;
      } else if (pages >= MAX_HISTORY_PAGES) {
        // Cut off: continue next time from the last record read, which Gmail numbers in order.
        const records = arrayField(page, 'history');
        const last = stringField(records[records.length - 1], 'id');
        if (last !== undefined && /^\d+$/.test(last)) position = last;
        break;
      }
    } while (pageToken !== undefined);
    return { added: [...added.values()], changed: [...changed.values()], removed: [...removed], cursor: `${HISTORY_CURSOR}${position}` };
  }

  async fetchRaw(ref: RawMailRef, signal: AbortSignal): Promise<{ raw: Uint8Array; labels: string[]; receivedAt: string; unread: boolean }> {
    const client = this.client('sync');
    const message = (await client.request({ path: `/users/me/messages/${encodeURIComponent(ref.id)}`, query: { format: 'raw' } }, signal)).json();
    const encoded = stringField(message, 'raw');
    if (encoded === undefined) throw new MailConnectorError('protocol', 'Gmail sent the message without its content.');
    const ids = arrayField(message, 'labelIds').filter((label): label is string => typeof label === 'string');
    const received = Number(stringField(message, 'internalDate') ?? field(message, 'internalDate'));
    const names = await this.namesFor(client, ids.filter((id) => id !== 'UNREAD'), signal);
    return {
      raw: new Uint8Array(Buffer.from(encoded, 'base64url')),
      labels: names,
      receivedAt: new Date(Number.isFinite(received) && received > 0 ? received : this.deps.now().getTime()).toISOString(),
      unread: ids.includes('UNREAD'),
    };
  }

  async modify(ref: RawMailRef, change: MailModification, signal: AbortSignal): Promise<void> {
    const client = this.client('organise');
    const add = new Set<string>();
    const remove = new Set<string>();
    for (const name of change.addLabels ?? []) add.add(await this.idFor(client, name, true, signal));
    for (const name of change.removeLabels ?? []) {
      const id = await this.idFor(client, name, false, signal).catch(() => null);
      // A label that does not exist is not on the message either.
      if (id !== null) remove.add(id);
    }
    if (change.markRead === true) remove.add('UNREAD');
    if (change.markRead === false) add.add('UNREAD');
    let trash = false;
    switch (change.moveTo) {
      case undefined:
        break;
      case 'archive':
        remove.add('INBOX');
        break;
      case 'junk':
        add.add('SPAM');
        remove.add('INBOX');
        break;
      case 'inbox':
        add.add('INBOX');
        remove.add('SPAM');
        break;
      case 'trash':
        trash = true;
        break;
      default:
        // Gmail has no folders: "move to X" is "label X and take out of the inbox".
        add.add(await this.idFor(client, change.moveTo, true, signal));
        remove.add('INBOX');
    }
    for (const id of add) remove.delete(id);
    const path = `/users/me/messages/${encodeURIComponent(ref.id)}`;
    if (add.size > 0 || remove.size > 0) {
      await client.request({ method: 'POST', path: `${path}/modify`, json: { addLabelIds: [...add], removeLabelIds: [...remove] } }, signal);
    }
    // The bin, which Gmail empties after thirty days. Nothing here deletes a message for good.
    if (trash) await client.request({ method: 'POST', path: `${path}/trash` }, signal);
  }

  async saveDraft(raw: Uint8Array, existing: string | undefined, signal: AbortSignal): Promise<{ draftId: string }> {
    const client = this.client('draft');
    const json = { message: { raw: this.encode(raw) } };
    // null: not saved yet.
    let reply: unknown = null;
    if (existing !== undefined) {
      try {
        reply = (await client.request({ method: 'PUT', path: `/users/me/drafts/${encodeURIComponent(existing)}`, json }, signal)).json();
      } catch (err) {
        // The owner may have deleted or sent the draft in their own mail program: write it as a new one.
        if (!(err instanceof MailConnectorError) || err.kind !== 'not-found') throw err;
      }
    }
    if (reply === null) reply = (await client.request({ method: 'POST', path: '/users/me/drafts', json }, signal)).json();
    const draftId = stringField(reply, 'id');
    if (draftId === undefined) throw new MailConnectorError('protocol', 'Gmail did not confirm that the draft was saved.');
    return { draftId };
  }

  async deleteDraft(draftId: string, signal: AbortSignal): Promise<void> {
    try {
      await this.client('draft').request({ method: 'DELETE', path: `/users/me/drafts/${encodeURIComponent(draftId)}` }, signal);
    } catch (err) {
      // Already gone is what was wanted.
      if (!(err instanceof MailConnectorError) || err.kind !== 'not-found') throw err;
    }
  }

  async send(raw: Uint8Array, envelope: { from: string; to: string[] }, opts: { threadId?: string }, signal: AbortSignal): Promise<{ id?: string }> {
    const complete = withBccForProvider(raw, envelope.to, this.deps.mime);
    if (complete.byteLength > GMAIL_SIMPLE_SEND_MAX_BYTES) return this.sendInPieces(complete, opts.threadId, signal);
    const reply = (
      await this.client('send').request(
        { method: 'POST', path: '/users/me/messages/send', json: { raw: this.encode(complete), ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}) } },
        signal,
      )
    ).json();
    const id = stringField(reply, 'id');
    return id !== undefined ? { id } : {};
  }

  /** The address uploads go to: the API's own, with "/upload" in front of its path. */
  private uploadClient(): RestClient {
    const api = new URL(apiBaseOf(GMAIL_API_BASE, this.deps.apiBase));
    return createRestClient({
      base: `${api.origin}/upload${api.pathname.replace(/\/+$/, '')}`,
      service: SERVICE,
      credential: (opts) => this.deps.credentials.get('send', opts),
      ...(this.deps.fetch !== undefined ? { fetch: this.deps.fetch } : {}),
      timeoutMs: 120_000,
    });
  }

  /** A message too large for one request: handed over as the message itself, in pieces, through an upload session. */
  private async sendInPieces(message: Uint8Array, threadId: string | undefined, signal: AbortSignal): Promise<{ id?: string }> {
    const size = message.byteLength;
    if (size > GMAIL_UPLOAD_MAX_BYTES) throw new MailConnectorError('protocol', 'The message is larger than Gmail accepts (35 MB with its attachments, which grow by a third on the way).');
    const client = this.uploadClient();
    const opened = await client.request(
      {
        method: 'POST',
        path: UPLOAD_PATH,
        query: { uploadType: 'resumable' },
        json: threadId !== undefined ? { threadId } : {},
        headers: { 'x-upload-content-type': 'message/rfc822', 'x-upload-content-length': String(size) },
      },
      signal,
    );
    const location = opened.headers.get('location');
    if (location === null || location === '') throw new MailConnectorError('protocol', 'Gmail did not say where to send a large message.');
    // The session's address is checked like any other: it has to stay under Gmail's upload address, or no token goes with it.
    const session = client.resolve(location).toString();
    const lost = (): MailConnectorError => new MailConnectorError('unavailable', 'A large message could not be handed to Gmail: the upload kept breaking off. It was not sent; it can be tried again.');
    const idOf = (reply: RestReply): { id?: string } => {
      const id = stringField(reply.json(), 'id');
      return id !== undefined ? { id } : {};
    };
    /** "bytes=0-1048575" in a 308 answer: everything up to and including that byte has arrived. */
    const received = (reply: RestReply): number => {
      const match = /bytes=0-(\d+)/.exec(reply.headers.get('range') ?? '');
      const last = match === null ? -1 : Number(match[1]);
      return Number.isInteger(last) && last >= 0 && last < size ? last + 1 : 0;
    };
    let offset = 0;
    let failures = 0;
    const base = this.deps.uploadRetryBaseMs ?? UPLOAD_RETRY_BASE_MS;
    while (offset < size) {
      const end = Math.min(size, offset + GMAIL_UPLOAD_CHUNK_BYTES);
      try {
        const reply = await client.request(
          { method: 'PUT', path: session, body: message.subarray(offset, end), contentType: 'message/rfc822', headers: { 'content-range': `bytes ${offset}-${end - 1}/${size}` }, alsoAccept: [308] },
          signal,
        );
        // 200 or 201: Gmail has the whole message and has sent it.
        if (reply.status !== 308) return idOf(reply);
        const next = received(reply);
        if (next <= offset) throw new MailConnectorError('unavailable', 'no progress');
        offset = next;
        failures = 0;
        continue;
      } catch (err) {
        const kind = err instanceof MailConnectorError ? err.kind : 'unavailable';
        // Not something another try can mend: the sign-in, a refusal of the message itself, the owner stopping it.
        if (signal.aborted || kind === 'needs-sign-in' || kind === 'auth' || kind === 'protocol') throw err;
        // A session Gmail no longer knows cannot be picked up again.
        if (kind === 'not-found') throw new MailConnectorError('unavailable', 'Gmail ended the upload of a large message before it was finished. It was not sent; it can be tried again.');
        failures += 1;
        if (failures > GMAIL_UPLOAD_MAX_RETRIES) throw lost();
        const wait = err instanceof MailConnectorError && err.retryAfterMs !== undefined ? err.retryAfterMs : base * 2 ** (failures - 1);
        await pause(Math.min(wait, UPLOAD_RETRY_MAX_MS), signal);
      }
      // Ask the session how far it got. An answer that is not "go on" means the message is complete and was sent.
      try {
        const state = await client.request({ method: 'PUT', path: session, headers: { 'content-range': `bytes */${size}` }, alsoAccept: [308] }, signal);
        if (state.status !== 308) return idOf(state);
        offset = received(state);
      } catch (err) {
        const kind = err instanceof MailConnectorError ? err.kind : 'unavailable';
        if (signal.aborted || kind === 'needs-sign-in' || kind === 'auth' || kind === 'protocol') throw err;
        if (kind === 'not-found') throw new MailConnectorError('unavailable', 'Gmail ended the upload of a large message before it was finished. It was not sent; it can be tried again.');
        // The question did not get through either: the next round sends the same piece again, and counts.
      }
    }
    throw lost();
  }

  // Gmail files mail under labels, not folders, and the app keeps the inbox: there is nothing to choose from.
  listFolders(): Promise<[]> {
    return Promise.resolve([]);
  }

  close(): Promise<void> {
    this.labelIds = null;
    this.labelNames.clear();
    return Promise.resolve();
  }

  private encode(raw: Uint8Array): string {
    if (raw.byteLength > MAX_RAW_BYTES) throw new MailConnectorError('protocol', 'The message is larger than Gmail accepts (25 MB with its attachments).');
    return toBase64Url(raw);
  }

  private async loadLabels(client: RestClient, signal: AbortSignal): Promise<Map<string, string>> {
    const list = (await client.request({ path: '/users/me/labels' }, signal)).json();
    const ids = new Map<string, string>();
    this.labelNames = new Map();
    for (const label of arrayField(list, 'labels')) {
      const id = stringField(label, 'id');
      const name = stringField(label, 'name');
      if (id === undefined || name === undefined) continue;
      ids.set(name.toLowerCase(), id);
      this.labelNames.set(id, name);
    }
    this.labelIds = ids;
    return ids;
  }

  /** The id of the label with this name; with `create`, made when there is none. */
  private async idFor(client: RestClient, name: string, create: boolean, signal: AbortSignal): Promise<string> {
    const wanted = name.trim();
    if (wanted === '' || wanted.length > 225) throw new MailConnectorError('protocol', 'That is not a usable label name.');
    const cached = this.labelIds?.get(wanted.toLowerCase());
    if (cached !== undefined) return cached;
    const fresh = (await this.loadLabels(client, signal)).get(wanted.toLowerCase());
    if (fresh !== undefined) return fresh;
    if (!create) throw new MailConnectorError('not-found', `There is no label called "${wanted.slice(0, 80)}" in this mailbox.`);
    const made = (await client.request({ method: 'POST', path: '/users/me/labels', json: { name: wanted, labelListVisibility: 'labelShow', messageListVisibility: 'show' } }, signal)).json();
    const id = stringField(made, 'id');
    if (id === undefined) throw new MailConnectorError('protocol', 'Gmail did not confirm the new label.');
    this.labelIds?.set(wanted.toLowerCase(), id);
    this.labelNames.set(id, wanted);
    return id;
  }

  private async namesFor(client: RestClient, ids: string[], signal: AbortSignal): Promise<string[]> {
    if (ids.some((id) => !this.labelNames.has(id))) await this.loadLabels(client, signal);
    // An id Gmail no longer lists is shown as it is rather than dropped.
    return ids.map((id) => this.labelNames.get(id) ?? id);
  }
}

export const createGmailConnector: MailConnectorFactory = (mailbox, deps): MailboxConnector => new GmailConnector(mailbox, deps);

/** Waits, unless the operation is stopped first. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stopped = (): MailConnectorError => new MailConnectorError('timeout', 'The upload of a large message was stopped.');
    if (signal.aborted) return reject(stopped());
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(stopped());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
