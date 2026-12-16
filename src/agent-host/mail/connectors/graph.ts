import type { MailboxConfig, MailUse } from '../../../shared/mail';
import { apiBaseOf, arrayField, createRestClient, field, retryAfterMs, stringField } from '../../calendar/restClient';
import type { RestClient } from '../../calendar/restClient';
import { MailConnectorError } from '../types';
import type { MailboxConnector, MailConnectorDeps, MailConnectorFactory, MailModification, MailSyncResult, OutgoingMime, RawMailRef } from '../types';
import { withBccForProvider } from './gmail';

/**
 * A Microsoft 365 or Outlook.com mailbox over Microsoft Graph.
 *
 * NOT TESTED AGAINST MICROSOFT: every request shape here follows Microsoft's
 * published Graph reference and is exercised against a stand-in server in
 * the tests. No real Microsoft account has been contacted from this code.
 *
 * Only the inbox is followed. The connector moves bytes and decides
 * nothing, and keeps no token: one is asked for per request and dropped.
 */

export const GRAPH_API_BASE = 'https://graph.microsoft.com/v1.0';
const SERVICE = 'Microsoft 365';

/**
 * Sending. Graph takes a whole message in one request only while the request
 * stays under 4 MB; as base64 that is 3 MB of message. Anything larger goes
 * the way Microsoft documents for large attachments:
 *   1. the message without its files is saved as a draft;
 *   2. each file is added to the draft: a small one in one request, one of
 *      3 MB or more through an "upload session", piece by piece;
 *   3. the draft is sent.
 * An upload session is an address Graph hands out for one file. Pieces are
 * PUT there WITHOUT the sign-in token (the address carries its own
 * permission, and Microsoft says a token must not be sent). When a piece
 * fails, the session is asked how far it got and the upload goes on from
 * there, a bounded number of times.
 *
 * NOT TESTED AGAINST MICROSOFT, like the rest of this file: the request
 * shapes follow Microsoft's reference and run against the stand-in server.
 */
export const GRAPH_SIMPLE_SEND_MAX_BYTES = 3 * 1024 * 1024;
/** A file under this size is attached in one request; one of this size or more through an upload session. */
export const GRAPH_INLINE_ATTACHMENT_MAX_BYTES = 3 * 1024 * 1024;
/** One piece of an upload: ten times the 320 KiB unit Microsoft asks for, and under its 4 MB limit for a request. */
export const GRAPH_UPLOAD_CHUNK_BYTES = 10 * 320 * 1024;
/** Graph's own limit for one file sent through an upload session. */
export const GRAPH_MAX_ATTACHMENT_BYTES = 150 * 1024 * 1024;
/**
 * All files of one message together. Exchange Online refuses a message over 35 MB as it travels, and files grow
 * by a third on the way; this is what fits. It is also the app's own limit for any mailbox.
 */
export const GRAPH_MAX_MESSAGE_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** How often an upload that broke off is picked up again, for one file. */
export const GRAPH_UPLOAD_MAX_RETRIES = 5;
const UPLOAD_RETRY_BASE_MS = 500;
const UPLOAD_RETRY_MAX_MS = 8000;
const UPLOAD_REQUEST_TIMEOUT_MS = 120_000;
/** Where Microsoft hosts upload sessions. An address anywhere else is not followed. */
const UPLOAD_HOST_SUFFIXES: readonly string[] = ['office.com', 'office365.com', 'outlook.com', 'microsoft.com'];
const MAX_DELTA_PAGES = 50;
/**
 * Without this, moving a message gives it a new id and the local copy would
 * point at nothing. With it Graph keeps one id for the life of the message.
 */
const IMMUTABLE_IDS = { prefer: 'IdType="ImmutableId"' };
/** The folders Graph knows by name in every mailbox, whatever language it is in. */
const WELL_KNOWN: Readonly<Record<string, string>> = { archive: 'archive', trash: 'deleteditems', junk: 'junkemail', inbox: 'inbox' };

const toBase64 = (raw: Uint8Array): string => Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64');

class GraphConnector implements MailboxConnector {
  readonly mailboxId: string;
  readonly provider = 'microsoft' as const;

  constructor(
    private readonly mailbox: MailboxConfig,
    private readonly deps: MailConnectorDeps,
  ) {
    this.mailboxId = mailbox.id;
  }

  capabilities() {
    // Categories are Outlook's labels. Saving a draft needs the wider permission that comes with "organise".
    return { labels: true, folders: true, threads: true, serverDrafts: this.mailbox.features.organise, savesSentCopy: true };
  }

  private client(use: MailUse): RestClient {
    return createRestClient({
      base: apiBaseOf(GRAPH_API_BASE, this.deps.apiBase),
      service: SERVICE,
      credential: (opts) => this.deps.credentials.get(use, opts),
      ...(this.deps.fetch !== undefined ? { fetch: this.deps.fetch } : {}),
    });
  }

  async check(signal: AbortSignal): Promise<{ address: string }> {
    const me = (await this.client('sync').request({ path: '/me', query: { $select: 'mail,userPrincipalName' } }, signal)).json();
    const mail = stringField(me, 'mail');
    const address = mail !== undefined && mail !== '' ? mail : stringField(me, 'userPrincipalName');
    if (address === undefined || address === '') throw new MailConnectorError('protocol', 'Microsoft did not say whose mailbox this is.');
    return { address: address.toLowerCase() };
  }

  /**
   * Graph's change feed does not say whether a message is new or was only
   * changed (read, categorised), so every message it names is reported as
   * `added`; whoever keeps the local copy treats a known id as an update.
   */
  async sync(cursor: string | null, opts: { sinceIso: string; max: number }, signal: AbortSignal): Promise<MailSyncResult> {
    const client = this.client('sync');
    if (cursor !== null && cursor !== '') {
      try {
        // The saved link is still checked like any other address before a token goes with it.
        return await this.followDelta(client, cursor, undefined, opts.max, signal);
      } catch (err) {
        // Graph forgets a position after a while (410). Not an error and not an empty mailbox: start over from the window.
        if (!(err instanceof MailConnectorError) || err.kind !== 'not-found') throw err;
        this.deps.log(`graph ${this.mailboxId}: the saved position is no longer valid; reading the inbox again from the start of its window`);
      }
    }
    const since = Date.parse(opts.sinceIso);
    const sinceIso = new Date(Number.isFinite(since) ? since : this.deps.now().getTime() - 30 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return this.followDelta(
      client,
      '/me/mailFolders/inbox/messages/delta',
      { $select: 'id,conversationId', $filter: `receivedDateTime ge ${sinceIso}`, $orderby: 'receivedDateTime desc' },
      opts.max,
      signal,
    );
  }

  private async followDelta(client: RestClient, start: string, query: Record<string, string> | undefined, max: number, signal: AbortSignal): Promise<MailSyncResult> {
    const added = new Map<string, RawMailRef>();
    const removed = new Set<string>();
    let next: string | undefined = start;
    let firstQuery = query;
    let cursor: string | undefined;
    let pages = 0;
    while (next !== undefined) {
      const page = (await client.request({ path: next, ...(firstQuery !== undefined ? { query: firstQuery } : {}), headers: IMMUTABLE_IDS }, signal)).json();
      firstQuery = undefined;
      for (const item of arrayField(page, 'value')) {
        const id = stringField(item, 'id');
        if (id === undefined) continue;
        if (field(item, '@removed') !== undefined) {
          added.delete(id);
          removed.add(id);
          continue;
        }
        const threadId = stringField(item, 'conversationId');
        if (added.size < max || added.has(id)) added.set(id, { id, folder: 'inbox', ...(threadId !== undefined ? { threadId } : {}) });
      }
      pages += 1;
      const deltaLink = stringField(page, '@odata.deltaLink');
      const nextLink = stringField(page, '@odata.nextLink');
      if (deltaLink !== undefined) {
        cursor = deltaLink;
        next = undefined;
      } else if (nextLink !== undefined && pages < MAX_DELTA_PAGES) {
        next = nextLink;
      } else {
        // Cut off, or the feed ended without a position: the next sync continues from this page.
        cursor = nextLink;
        next = undefined;
      }
    }
    if (cursor === undefined) throw new MailConnectorError('protocol', 'Microsoft did not give a position to continue from.');
    // A link that leads outside the API is refused now, not on the next sync.
    client.resolve(cursor);
    return { added: [...added.values()], changed: [], removed: [...removed], cursor };
  }

  async fetchRaw(ref: RawMailRef, signal: AbortSignal): Promise<{ raw: Uint8Array; labels: string[]; receivedAt: string; unread: boolean }> {
    const client = this.client('sync');
    const path = `/me/messages/${encodeURIComponent(ref.id)}`;
    const meta = (await client.request({ path, query: { $select: 'isRead,categories,receivedDateTime' }, headers: IMMUTABLE_IDS }, signal)).json();
    const raw = (await client.request({ path: `${path}/$value`, headers: { ...IMMUTABLE_IDS, accept: 'text/plain, */*' } }, signal)).bytes;
    const received = Date.parse(stringField(meta, 'receivedDateTime') ?? '');
    return {
      raw,
      labels: arrayField(meta, 'categories').filter((name): name is string => typeof name === 'string'),
      receivedAt: new Date(Number.isFinite(received) ? received : this.deps.now().getTime()).toISOString(),
      unread: field(meta, 'isRead') === false,
    };
  }

  async modify(ref: RawMailRef, change: MailModification, signal: AbortSignal): Promise<void> {
    const client = this.client('organise');
    const path = `/me/messages/${encodeURIComponent(ref.id)}`;
    let destination: string | undefined;
    if (change.moveTo !== undefined) {
      destination = WELL_KNOWN[change.moveTo];
      // Refused before anything is changed, so a message is never left half organised.
      if (destination === undefined) throw new MailConnectorError('not-found', 'In a Microsoft mailbox a message can be moved to the archive, the inbox, junk or the bin only.');
    }
    const patch: Record<string, unknown> = {};
    if (change.markRead !== undefined) patch.isRead = change.markRead;
    const adds = (change.addLabels ?? []).map((name) => name.trim()).filter((name) => name !== '');
    const removes = new Set((change.removeLabels ?? []).map((name) => name.trim().toLowerCase()));
    if (adds.length > 0 || removes.size > 0) {
      // Categories are replaced as a whole list, so the current list is read first.
      const current = (await client.request({ path, query: { $select: 'categories' }, headers: IMMUTABLE_IDS }, signal)).json();
      const next = arrayField(current, 'categories').filter((name): name is string => typeof name === 'string' && !removes.has(name.toLowerCase()));
      for (const name of adds) if (!next.some((have) => have.toLowerCase() === name.toLowerCase())) next.push(name);
      patch.categories = next;
    }
    if (Object.keys(patch).length > 0) await client.request({ method: 'PATCH', path, json: patch, headers: IMMUTABLE_IDS }, signal);
    // The bin is "Deleted Items", which the owner can empty or restore from. Nothing here deletes a message for good.
    if (destination !== undefined) await client.request({ method: 'POST', path: `${path}/move`, json: { destinationId: destination }, headers: IMMUTABLE_IDS }, signal);
  }

  async saveDraft(raw: Uint8Array, existing: string | undefined, signal: AbortSignal, source?: OutgoingMime): Promise<{ draftId: string }> {
    const client = this.client('draft');
    // Graph cannot replace the content of a draft made from a whole message, so the new one is written first and
    // the old one removed after: a failure in between leaves two drafts, never none.
    let draftId: string | undefined;
    if (raw.byteLength > GRAPH_SIMPLE_SEND_MAX_BYTES) {
      // Too large for one request, exactly as when sending: the text first, then each file added to it.
      if (source === undefined) throw new MailConnectorError('protocol', 'The draft is larger than Microsoft accepts in one piece (3 MB with its attachments), and it could not be taken apart.');
      this.checkFiles(source.attachments);
      draftId = await this.messageInPieces(client, this.deps.mime.compose({ ...source, attachments: [] }), source.attachments, 'draft', signal);
    } else {
      const made = (await client.request({ method: 'POST', path: '/me/messages', body: toBase64(raw), contentType: 'text/plain', headers: IMMUTABLE_IDS }, signal)).json();
      draftId = stringField(made, 'id');
      if (draftId === undefined) throw new MailConnectorError('protocol', 'Microsoft did not confirm that the draft was saved.');
    }
    if (existing !== undefined && existing !== draftId) await this.deleteDraft(existing, signal).catch((err: unknown) => this.deps.log(`graph ${this.mailboxId}: an older copy of a draft could not be removed`, err));
    return { draftId };
  }

  async deleteDraft(draftId: string, signal: AbortSignal): Promise<void> {
    const client = this.client('draft');
    const path = `/me/messages/${encodeURIComponent(draftId)}`;
    try {
      // Only ever a draft: this call is never allowed to remove a message that was received or sent.
      const meta = (await client.request({ path, query: { $select: 'isDraft' }, headers: IMMUTABLE_IDS }, signal)).json();
      if (field(meta, 'isDraft') !== true) throw new MailConnectorError('protocol', 'That is not a draft, so it was left alone.');
      await client.request({ method: 'DELETE', path, headers: IMMUTABLE_IDS }, signal);
    } catch (err) {
      // Already gone is what was wanted.
      if (!(err instanceof MailConnectorError) || err.kind !== 'not-found') throw err;
    }
  }

  async send(raw: Uint8Array, envelope: { from: string; to: string[] }, opts: { threadId?: string; source?: OutgoingMime }, signal: AbortSignal): Promise<{ id?: string }> {
    // A reply is put in its conversation by its In-Reply-To and References headers; Graph takes no thread id here.
    const complete = withBccForProvider(raw, envelope.to, this.deps.mime);
    if (complete.byteLength > GRAPH_SIMPLE_SEND_MAX_BYTES) return this.sendInPieces(envelope, opts.source, signal);
    await this.client('send').request({ method: 'POST', path: '/me/sendMail', body: toBase64(complete), contentType: 'text/plain' }, signal);
    // Graph answers "accepted" with no id for the sent message.
    return {};
  }

  /** A message too large for one request: the text as a draft, each file added to it, then the draft sent. */
  private async sendInPieces(envelope: { from: string; to: string[] }, source: OutgoingMime | undefined, signal: AbortSignal): Promise<{ id?: string }> {
    if (source === undefined) throw new MailConnectorError('protocol', 'The message is larger than Microsoft accepts in one piece (3 MB with its attachments), and it could not be taken apart.');
    // Checked before anything is created, so a message that cannot go is never left half-made in the mailbox.
    this.checkFiles(source.attachments);
    const text = withBccForProvider(this.deps.mime.compose({ ...source, attachments: [] }), envelope.to, this.deps.mime);
    const client = this.client('send');
    const draftId = await this.messageInPieces(client, text, source.attachments, 'message', signal);
    await client.request({ method: 'POST', path: `/me/messages/${encodeURIComponent(draftId)}/send`, headers: IMMUTABLE_IDS }, signal);
    return {};
  }

  /** Refuses files that Microsoft would refuse, before anything is created in the mailbox. */
  private checkFiles(files: OutgoingMime['attachments']): void {
    const total = files.reduce((sum, file) => sum + file.content.byteLength, 0);
    if (files.some((file) => file.content.byteLength > GRAPH_MAX_ATTACHMENT_BYTES) || total > GRAPH_MAX_MESSAGE_ATTACHMENT_BYTES) {
      throw new MailConnectorError('protocol', `The files of this message are larger than Microsoft accepts (${megabytes(GRAPH_MAX_MESSAGE_ATTACHMENT_BYTES)} MB for all files of one message together).`);
    }
  }

  /**
   * Makes a message in the Drafts folder out of its text and its files: the text in one request, then each file
   * (a small one in one request, a large one through an upload session). Returns the id of what was made. When a
   * file cannot be added, what was made so far is taken out again, so nothing half-made is left behind.
   */
  private async messageInPieces(client: RestClient, text: Uint8Array, files: OutgoingMime['attachments'], what: 'message' | 'draft', signal: AbortSignal): Promise<string> {
    if (text.byteLength > GRAPH_SIMPLE_SEND_MAX_BYTES) throw new MailConnectorError('protocol', `The text of this ${what} is larger than Microsoft accepts (3 MB without its attachments).`);
    const made = (await client.request({ method: 'POST', path: '/me/messages', body: toBase64(text), contentType: 'text/plain', headers: IMMUTABLE_IDS }, signal)).json();
    const draftId = stringField(made, 'id');
    if (draftId === undefined) throw new MailConnectorError('protocol', what === 'draft' ? 'Microsoft did not confirm that the draft was saved.' : 'Microsoft did not confirm that the message was prepared.');
    const path = `/me/messages/${encodeURIComponent(draftId)}`;
    try {
      for (const file of files) {
        if (file.content.byteLength < GRAPH_INLINE_ATTACHMENT_MAX_BYTES) {
          await client.request(
            {
              method: 'POST',
              path: `${path}/attachments`,
              json: { '@odata.type': '#microsoft.graph.fileAttachment', name: attachmentName(file.filename), contentType: file.mime, contentBytes: toBase64(file.content) },
              headers: IMMUTABLE_IDS,
            },
            signal,
          );
        } else {
          await this.uploadAttachment(client, path, file, signal);
        }
      }
    } catch (err) {
      // Nothing was sent. The half-made message is taken out of the Drafts folder again; if that fails too it stays
      // there as a draft the owner can see, which is not a message that went out.
      await client
        .request({ method: 'DELETE', path, headers: IMMUTABLE_IDS }, AbortSignal.timeout(20_000))
        .catch((cleanup: unknown) => this.deps.log(`graph ${this.mailboxId}: a ${what} that could not be completed was left in the Drafts folder`, cleanup));
      throw err;
    }
    return draftId;
  }

  /** The address of an upload session, or a refusal when it is not one of Microsoft's (or, in a test build, the stand-in's). */
  private uploadAddress(raw: string | undefined): URL {
    const refused = new MailConnectorError('protocol', 'Microsoft pointed the app at another address for a large file. It was not followed.');
    let url: URL;
    try {
      url = new URL(raw ?? '');
    } catch {
      throw refused;
    }
    if (url.username !== '' || url.password !== '') throw refused;
    const testBase = this.deps.apiBase;
    if (testBase !== undefined && testBase !== '') {
      // A test build's stand-in: plain http on this computer, and the same server the API itself is on.
      if (url.origin !== new URL(apiBaseOf(GRAPH_API_BASE, testBase)).origin) throw refused;
      return url;
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !UPLOAD_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) throw refused;
    return url;
  }

  /** One request to an upload session. No sign-in token goes with it: the address is the permission. */
  private async uploadRequest(url: URL, init: { method: 'GET' | 'PUT' | 'DELETE'; body?: Uint8Array; headers?: Record<string, string> }, signal: AbortSignal): Promise<{ status: number; headers: Headers; json: unknown }> {
    const timeout = AbortSignal.timeout(UPLOAD_REQUEST_TIMEOUT_MS);
    const res = await (this.deps.fetch ?? fetch)(url, {
      method: init.method,
      headers: { accept: 'application/json', ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: 'error',
      signal: AbortSignal.any([signal, timeout]),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text === '' ? undefined : (JSON.parse(text.slice(0, 64 * 1024)) as unknown);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, json };
  }

  private async uploadAttachment(client: RestClient, messagePath: string, file: OutgoingMime['attachments'][number], signal: AbortSignal): Promise<void> {
    const size = file.content.byteLength;
    const session = (
      await client.request(
        { method: 'POST', path: `${messagePath}/attachments/createUploadSession`, json: { AttachmentItem: { attachmentType: 'file', name: attachmentName(file.filename), size, contentType: file.mime } }, headers: IMMUTABLE_IDS },
        signal,
      )
    ).json();
    const url = this.uploadAddress(stringField(session, 'uploadUrl'));
    const lost = (): MailConnectorError => new MailConnectorError('unavailable', 'A large file could not be handed to Microsoft: the upload kept breaking off. Nothing was sent; it can be tried again.');
    /** How far the session says it got: the start of the first range it still expects. */
    const expected = (json: unknown): number | undefined => {
      const first = arrayField(json, 'nextExpectedRanges')[0];
      const start = typeof first === 'string' ? Number(first.split('-')[0]) : Number.NaN;
      return Number.isInteger(start) && start >= 0 && start <= size ? start : undefined;
    };
    let offset = 0;
    let failures = 0;
    let complete = false;
    const name = attachmentName(file.filename);
    const ended = (): MailConnectorError => new MailConnectorError('unavailable', 'Microsoft ended the upload of a large file before it was finished. Nothing was sent; it can be tried again.');
    /**
     * A session that is gone has either been ended or has finished: Graph closes it when the last piece arrives,
     * and if only the answer to that piece was lost the file is there. The draft is asked which it was.
     */
    const goneOrDone = async (): Promise<void> => {
      const listed = (await client.request({ path: `${messagePath}/attachments`, query: { $select: 'name,size' }, headers: IMMUTABLE_IDS }, signal)).json();
      const there = arrayField(listed, 'value').some((item) => stringField(item, 'name') === name && Number(field(item, 'size')) >= size);
      if (!there) throw ended();
      complete = true;
    };
    const base = this.deps.uploadRetryBaseMs ?? UPLOAD_RETRY_BASE_MS;
    /** After a piece went wrong: wait, then ask the session where to go on. A session that is gone ends the upload. */
    const recover = async (waitMs?: number): Promise<void> => {
      failures += 1;
      if (failures > GRAPH_UPLOAD_MAX_RETRIES) throw lost();
      await pause(Math.min(waitMs ?? base * 2 ** (failures - 1), UPLOAD_RETRY_MAX_MS), signal);
      try {
        const state = await this.uploadRequest(url, { method: 'GET' }, signal);
        if (state.status === 404 || state.status === 410) return await goneOrDone();
        const next = state.status === 200 ? expected(state.json) : undefined;
        if (next !== undefined) offset = next;
      } catch (err) {
        if (err instanceof MailConnectorError) throw err;
        if (signal.aborted) throw new MailConnectorError('timeout', 'The upload of a large file was stopped.');
        // The question itself did not get through: the next round tries the same piece again, and counts.
      }
    };
    while (offset < size && !complete) {
      const end = Math.min(size, offset + GRAPH_UPLOAD_CHUNK_BYTES);
      let reply: { status: number; headers: Headers; json: unknown };
      try {
        reply = await this.uploadRequest(
          url,
          { method: 'PUT', body: file.content.subarray(offset, end), headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes ${offset}-${end - 1}/${size}` } },
          signal,
        );
      } catch {
        if (signal.aborted) throw new MailConnectorError('timeout', 'The upload of a large file was stopped.');
        await recover();
        continue;
      }
      // 201: the file is complete and attached.
      if (reply.status === 201) return;
      if (reply.status === 200 || reply.status === 202) {
        const next = expected(reply.json);
        // A session that takes a piece and then names the same place again would go round for ever.
        if (next !== undefined && next <= offset) {
          await recover();
          continue;
        }
        offset = next ?? end;
        failures = 0;
        continue;
      }
      if (reply.status === 404 || reply.status === 410) {
        await goneOrDone();
        continue;
      }
      // 416: the session is somewhere else than the app thought (an earlier piece did arrive after all). Ask it.
      if (reply.status === 416 || reply.status === 429 || reply.status >= 500) {
        await recover(reply.status === 429 || reply.status >= 500 ? retryAfterMs(reply.headers) : undefined);
        continue;
      }
      throw new MailConnectorError('protocol', `Microsoft did not accept a large file (answer ${reply.status}). Nothing was sent.`);
    }
    if (complete) return;
    // Every byte was taken but the session never said "complete".
    throw lost();
  }

  // Folders beyond the inbox are kept for password mailboxes only; for Microsoft 365 the app keeps the inbox, so there is nothing to choose from.
  listFolders(): Promise<[]> {
    return Promise.resolve([]);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

const megabytes = (bytes: number): number => Math.floor(bytes / (1024 * 1024));

/** A file name as Graph takes one: one line, no path, not empty, bounded. */
function attachmentName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\\/]/g, '_').trim().slice(0, 200);
  return flat === '' ? 'attachment' : flat;
}

/** Waits, unless the operation is stopped first. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new MailConnectorError('timeout', 'The upload of a large file was stopped.'));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new MailConnectorError('timeout', 'The upload of a large file was stopped.'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const createGraphConnector: MailConnectorFactory = (mailbox, deps): MailboxConnector => new GraphConnector(mailbox, deps);
