import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Fault, RecordedRequest } from './mockGoogle';
import type { MockOAuth } from './mockOAuth';

/**
 * In-process stand-in for the parts of Microsoft Graph the app uses: the
 * signed-in account, the inbox change feed, messages as MIME, drafts,
 * sending and the calendar. Node built-ins only. The shapes follow
 * Microsoft's published reference; this is not Microsoft.
 */

export interface GraphMessageSeed {
  id: string;
  conversationId?: string;
  raw: string;
  isRead?: boolean;
  categories?: string[];
  receivedDateTime?: string;
  folder?: string;
  isDraft?: boolean;
}

export interface GraphEventSeed {
  id: string;
  subject?: string;
  /** UTC, without an offset, as Graph writes it. */
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  isAllDay?: boolean;
  location?: { displayName: string };
  attendees?: { emailAddress: { address: string } }[];
  organizer?: { emailAddress: { address: string } };
  bodyPreview?: string;
  isCancelled?: boolean;
}

interface StoredMessage {
  id: string;
  conversationId: string;
  raw: string;
  isRead: boolean;
  categories: string[];
  receivedDateTime: string;
  folder: string;
  isDraft: boolean;
}

export interface MockGraphOptions {
  oauth?: MockOAuth;
  tokens?: string[];
  mail?: string | null;
  userPrincipalName?: string;
  pageSize?: number;
}

export interface MockGraphAttachment {
  name: string;
  contentType: string;
  bytes: Buffer;
  /** How the file arrived: in one request, or through an upload session. */
  via: 'inline' | 'session';
}

export interface MockUploadSession {
  draftId: string;
  name: string;
  contentType: string;
  size: number;
  received: Buffer;
  done: boolean;
}

export class MockGraph {
  url = '';
  mail: string | null;
  userPrincipalName: string;
  pageSize: number;
  readonly messages = new Map<string, StoredMessage>();
  readonly sent: { raw: string; attachments?: MockGraphAttachment[] }[] = [];
  /** Files added to drafts, by draft id. */
  readonly draftAttachments = new Map<string, MockGraphAttachment[]>();
  /** Upload sessions for large files, by session id. */
  readonly uploads = new Map<string, MockUploadSession>();
  /** Every request to an upload session: what it asked for and whether it carried a sign-in token (it must not). */
  readonly uploadRequests: { method: string; session: string; range: string | null; bytes: number; authorised: boolean; status: number }[] = [];
  /**
   * What goes wrong with the next pieces of an upload, in order:
   * 'lost-request' the piece never arrives; 'lost-answer' it arrives and is kept but the answer is dropped;
   * a number: that status is answered and the piece is not kept; 'expire': the session is gone.
   */
  readonly uploadFaults: ('lost-request' | 'lost-answer' | 'expire' | number)[] = [];
  /** The address handed out for upload sessions; a test can point it elsewhere to see it refused. */
  uploadBase: string | null = null;
  readonly events: GraphEventSeed[] = [];
  readonly createdEvents: Record<string, unknown>[] = [];
  /** Every change, removal and cancellation of an entry that was carried out, in order. Refused ones are not here. */
  readonly calendarChanges: { op: 'update' | 'delete' | 'cancel'; id: string; body?: Record<string, unknown>; ifMatch: string | null }[] = [];
  private readonly eventVersions = new Map<string, number>();
  readonly requests: RecordedRequest[] = [];
  /** Positions below this are forgotten: asking from one answers 410. */
  oldestDeltaToken = 0;

  /** Every change to the inbox, in order; a position is an index into it. */
  private readonly changes: { id: string; removed: boolean }[] = [];
  private readonly faults: (Fault & { left: number })[] = [];
  private readonly oauth: MockOAuth | undefined;
  private readonly tokens: Set<string>;
  private server: Server | null = null;
  private counter = 0;

  constructor(options: MockGraphOptions = {}) {
    this.oauth = options.oauth;
    this.tokens = new Set(options.tokens ?? []);
    this.mail = options.mail === undefined ? 'owner@shop.example' : options.mail;
    this.userPrincipalName = options.userPrincipalName ?? 'owner@shop.example';
    this.pageSize = options.pageSize ?? 100;
  }

  get base(): string {
    return `${this.url}/v1.0`;
  }

  addMessage(seed: GraphMessageSeed): void {
    const message: StoredMessage = {
      id: seed.id,
      conversationId: seed.conversationId ?? `conv-${seed.id}`,
      raw: seed.raw,
      isRead: seed.isRead ?? false,
      categories: seed.categories ?? [],
      receivedDateTime: seed.receivedDateTime ?? new Date().toISOString(),
      folder: seed.folder ?? 'inbox',
      isDraft: seed.isDraft ?? false,
    };
    this.messages.set(message.id, message);
    if (message.folder === 'inbox') this.changes.push({ id: message.id, removed: false });
  }

  removeMessage(id: string): void {
    if (this.messages.delete(id)) this.changes.push({ id, removed: true });
  }

  /** The version tag of an entry, in the form Graph writes one. */
  etagOf(id: string): string {
    return `W/"v${this.eventVersions.get(id) ?? 1}"`;
  }

  /** Someone else changes an entry (in another program): the fields given are set and the version moves on. */
  touchEvent(id: string, changes: Partial<Omit<GraphEventSeed, 'id'>> = {}): void {
    const event = this.events.find((entry) => entry.id === id);
    if (event === undefined) return;
    Object.assign(event, changes);
    this.eventVersions.set(id, (this.eventVersions.get(id) ?? 1) + 1);
  }

  private finishUpload(session: MockUploadSession): void {
    session.done = true;
    const list = this.draftAttachments.get(session.draftId) ?? [];
    list.push({ name: session.name, contentType: session.contentType, bytes: session.received, via: 'session' });
    this.draftAttachments.set(session.draftId, list);
  }

  failNext(fault: Fault, times = 1): void {
    this.faults.push({ ...fault, left: times });
  }

  requestsTo(pattern: RegExp, method?: string): RecordedRequest[] {
    return this.requests.filter((request) => pattern.test(request.path) && (method === undefined || request.method === method));
  }

  drafts(): StoredMessage[] {
    return [...this.messages.values()].filter((message) => message.isDraft);
  }

  async start(): Promise<this> {
    const server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private authorised(header: string | undefined): boolean {
    if (this.oauth !== undefined && this.oauth.checkBearer(header) !== null) return true;
    return header !== undefined && /^Bearer /i.test(header) && this.tokens.has(header.slice(7).trim());
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks);
    const body = rawBody.toString('utf8');
    const record: RecordedRequest = {
      method: req.method ?? 'GET',
      path: decodeURIComponent(url.pathname),
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : (value ?? '')])),
      body,
      status: 0,
    };
    this.requests.push(record);
    const send = (status: number, payload?: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      const text = payload === undefined ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload);
      res.writeHead(status, { 'content-type': typeof payload === 'string' ? 'text/plain' : 'application/json', ...headers });
      res.end(text);
    };

    const fault = this.faults.find((entry) => entry.left > 0 && (entry.match === undefined || entry.match.test(record.path)));
    if (fault !== undefined) {
      fault.left -= 1;
      const code = fault.status === 429 ? 'TooManyRequests' : fault.status === 401 ? 'InvalidAuthenticationToken' : 'serviceNotAvailable';
      return send(fault.status, fault.body ?? { error: { code, message: 'mock fault' } }, {
        ...(fault.retryAfter !== undefined ? { 'retry-after': fault.retryAfter } : {}),
        ...(fault.location !== undefined ? { location: fault.location } : {}),
      });
    }
    const method = record.method;
    const path = record.path;
    let uploadMatch: RegExpExecArray | null;
    if ((uploadMatch = /^\/upload\/([^/]+)$/.exec(path)) !== null) {
      // An upload session: its address is its permission. A sign-in token sent here is a mistake, and is recorded.
      const id = uploadMatch[1] ?? '';
      const session = this.uploads.get(id);
      const range = typeof req.headers['content-range'] === 'string' ? req.headers['content-range'] : null;
      const note = { method, session: id, range, bytes: rawBody.length, authorised: req.headers.authorization !== undefined, status: 0 };
      this.uploadRequests.push(note);
      const answer = (status: number, payload?: unknown): void => {
        note.status = status;
        send(status, payload);
      };
      if (session === undefined || session.done) return answer(404, { error: { code: 'ItemNotFound' } });
      const expects = { expirationDateTime: '2099-01-01T00:00:00Z', nextExpectedRanges: [`${session.received.length}-`] };
      if (method === 'GET') return answer(200, expects);
      if (method === 'DELETE') {
        this.uploads.delete(id);
        return answer(204);
      }
      if (method !== 'PUT') return answer(405, { error: { code: 'MethodNotAllowed' } });
      const fault = this.uploadFaults.shift();
      if (fault === 'expire') {
        this.uploads.delete(id);
        return answer(404, { error: { code: 'ItemNotFound' } });
      }
      if (fault === 'lost-request') {
        note.status = -1;
        req.socket.destroy();
        return;
      }
      if (typeof fault === 'number') return answer(fault, { error: { code: 'serviceNotAvailable' } });
      const parsed = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range ?? '');
      if (parsed === null) return answer(400, { error: { code: 'BadRequest' } });
      const [from, to, total] = [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])];
      if (total !== session.size || to - from + 1 !== rawBody.length || to >= total) return answer(400, { error: { code: 'BadRequest' } });
      // Like Graph: a piece is taken only where the last one ended, and never more than 4 MB at once.
      if (from !== session.received.length) return answer(416, { error: { code: 'InvalidRange' }, ...expects });
      if (rawBody.length > 4 * 1024 * 1024) return answer(413, { error: { code: 'RequestEntityTooLarge' } });
      session.received = Buffer.concat([session.received, rawBody]);
      if (fault === 'lost-answer') {
        note.status = -2;
        if (session.received.length === session.size) this.finishUpload(session);
        req.socket.destroy();
        return;
      }
      if (session.received.length === session.size) {
        this.finishUpload(session);
        return answer(201);
      }
      return answer(200, { expirationDateTime: '2099-01-01T00:00:00Z', nextExpectedRanges: [`${session.received.length}-`] });
    }
    if (!this.authorised(req.headers.authorization)) return send(401, { error: { code: 'InvalidAuthenticationToken' } });

    const q = url.searchParams;
    if (!path.startsWith('/v1.0/me')) return send(404, { error: { code: 'ResourceNotFound' } });
    const rest = path.slice('/v1.0/me'.length);
    const isJson = (req.headers['content-type'] ?? '').includes('application/json');
    let json: Record<string, unknown> = {};
    if (isJson && body !== '') {
      try {
        json = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return send(400, { error: { code: 'BadRequest' } });
      }
    }
    let match: RegExpExecArray | null;

    if (rest === '' && method === 'GET') return send(200, { id: 'user-1', mail: this.mail, userPrincipalName: this.userPrincipalName });

    if (rest === '/mailFolders/inbox/messages/delta' && method === 'GET') {
      const token = q.get('$deltatoken');
      const skip = Number(q.get('$skiptoken') ?? '0');
      let items: Record<string, unknown>[];
      if (token !== null) {
        const from = Number(token);
        if (!Number.isFinite(from) || from < this.oldestDeltaToken) return send(410, { error: { code: 'SyncStateNotFound' } });
        const latest = new Map<string, boolean>();
        for (const change of this.changes.slice(from)) latest.set(change.id, change.removed);
        items = [...latest.entries()].map(([id, removed]) =>
          removed ? { id, '@removed': { reason: 'deleted' } } : { id, conversationId: this.messages.get(id)?.conversationId ?? '' },
        );
      } else {
        const since = Date.parse(/receivedDateTime ge (\S+)/.exec(q.get('$filter') ?? '')?.[1] ?? '1970-01-01T00:00:00Z');
        items = [...this.messages.values()]
          .filter((message) => message.folder === 'inbox' && !message.isDraft && Date.parse(message.receivedDateTime) >= since)
          .sort((a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime))
          .map((message) => ({ id: message.id, conversationId: message.conversationId }));
      }
      const page = items.slice(skip, skip + this.pageSize);
      const link = `${this.base}/me/mailFolders/inbox/messages/delta`;
      if (skip + this.pageSize < items.length) {
        const params = new URLSearchParams({ $skiptoken: String(skip + this.pageSize), ...(token !== null ? { $deltatoken: token } : {}), ...(q.get('$filter') !== null ? { $filter: q.get('$filter') ?? '' } : {}) });
        return send(200, { value: page, '@odata.nextLink': `${link}?${params.toString()}` });
      }
      return send(200, { value: page, '@odata.deltaLink': `${link}?$deltatoken=${this.changes.length}` });
    }

    if (rest === '/messages' && method === 'POST') {
      // A whole message, base64, sent as text: Graph files it as a draft.
      if (!(req.headers['content-type'] ?? '').includes('text/plain')) return send(400, { error: { code: 'BadRequest' } });
      this.counter += 1;
      const id = `draft-${this.counter}`;
      this.messages.set(id, { id, conversationId: `conv-${id}`, raw: Buffer.from(body, 'base64').toString('utf8'), isRead: true, categories: [], receivedDateTime: new Date().toISOString(), folder: 'drafts', isDraft: true });
      return send(201, { id, isDraft: true });
    }
    if ((match = /^\/messages\/([^/]+)\/attachments(\/createUploadSession)?$/.exec(rest)) !== null && method === 'POST') {
      const draft = this.messages.get(match[1] ?? '');
      if (draft === undefined || !draft.isDraft) return send(404, { error: { code: 'ErrorItemNotFound' } });
      if (match[2] === undefined) {
        // Like Graph: a file in one request has to be under 3 MB.
        const bytes = Buffer.from(String(json.contentBytes ?? ''), 'base64');
        if (json['@odata.type'] !== '#microsoft.graph.fileAttachment' || typeof json.name !== 'string') return send(400, { error: { code: 'BadRequest' } });
        if (bytes.length >= 3 * 1024 * 1024) return send(413, { error: { code: 'RequestEntityTooLarge' } });
        const list = this.draftAttachments.get(draft.id) ?? [];
        list.push({ name: json.name, contentType: String(json.contentType ?? ''), bytes, via: 'inline' });
        this.draftAttachments.set(draft.id, list);
        return send(201, { id: `att-${list.length}` });
      }
      const item = json.AttachmentItem as { attachmentType?: unknown; name?: unknown; size?: unknown; contentType?: unknown } | undefined;
      if (item === undefined || item.attachmentType !== 'file' || typeof item.name !== 'string' || typeof item.size !== 'number') return send(400, { error: { code: 'BadRequest' } });
      this.counter += 1;
      const id = `session-${this.counter}`;
      this.uploads.set(id, { draftId: draft.id, name: item.name, contentType: String(item.contentType ?? ''), size: item.size, received: Buffer.alloc(0), done: false });
      return send(201, { uploadUrl: `${this.uploadBase ?? this.url}/upload/${id}`, expirationDateTime: '2099-01-01T00:00:00Z', nextExpectedRanges: ['0-'] });
    }
    if ((match = /^\/messages\/([^/]+)\/attachments$/.exec(rest)) !== null && method === 'GET') {
      const draft = this.messages.get(match[1] ?? '');
      if (draft === undefined) return send(404, { error: { code: 'ErrorItemNotFound' } });
      return send(200, { value: (this.draftAttachments.get(draft.id) ?? []).map((file, index) => ({ id: `att-${index + 1}`, name: file.name, size: file.bytes.length })) });
    }
    if ((match = /^\/messages\/([^/]+)\/send$/.exec(rest)) !== null && method === 'POST') {
      const draft = this.messages.get(match[1] ?? '');
      if (draft === undefined || !draft.isDraft) return send(404, { error: { code: 'ErrorItemNotFound' } });
      this.messages.delete(draft.id);
      this.sent.push({ raw: draft.raw, attachments: this.draftAttachments.get(draft.id) ?? [] });
      this.draftAttachments.delete(draft.id);
      return send(202);
    }
    if (rest === '/sendMail' && method === 'POST') {
      // Like Graph: one request stays under 4 MB.
      if (rawBody.length > 4 * 1024 * 1024) return send(413, { error: { code: 'RequestEntityTooLarge' } });
      if (!(req.headers['content-type'] ?? '').includes('text/plain')) return send(400, { error: { code: 'BadRequest' } });
      this.sent.push({ raw: Buffer.from(body, 'base64').toString('utf8') });
      return send(202);
    }
    if ((match = /^\/messages\/([^/]+)\/\$value$/.exec(rest)) !== null && method === 'GET') {
      const message = this.messages.get(match[1] ?? '');
      return message === undefined ? send(404, { error: { code: 'ErrorItemNotFound' } }) : send(200, message.raw);
    }
    if ((match = /^\/messages\/([^/]+)\/move$/.exec(rest)) !== null && method === 'POST') {
      const message = this.messages.get(match[1] ?? '');
      if (message === undefined) return send(404, { error: { code: 'ErrorItemNotFound' } });
      const destination = String(json.destinationId ?? '');
      if (!['archive', 'deleteditems', 'junkemail', 'inbox'].includes(destination)) return send(400, { error: { code: 'ErrorInvalidIdMalformed' } });
      const wasInbox = message.folder === 'inbox';
      message.folder = destination;
      if (wasInbox && destination !== 'inbox') this.changes.push({ id: message.id, removed: true });
      if (!wasInbox && destination === 'inbox') this.changes.push({ id: message.id, removed: false });
      return send(201, { id: message.id });
    }
    if ((match = /^\/messages\/([^/]+)$/.exec(rest)) !== null) {
      const message = this.messages.get(match[1] ?? '');
      if (message === undefined) return send(404, { error: { code: 'ErrorItemNotFound' } });
      if (method === 'GET') {
        return send(200, { id: message.id, conversationId: message.conversationId, isRead: message.isRead, categories: message.categories, receivedDateTime: message.receivedDateTime, isDraft: message.isDraft });
      }
      if (method === 'PATCH') {
        if (typeof json.isRead === 'boolean') message.isRead = json.isRead;
        if (Array.isArray(json.categories)) message.categories = json.categories as string[];
        if (message.folder === 'inbox') this.changes.push({ id: message.id, removed: false });
        return send(200, { id: message.id });
      }
      if (method === 'DELETE') {
        this.messages.delete(message.id);
        return send(204);
      }
    }

    if (rest === '/calendarView' && method === 'GET') {
      const min = Date.parse(q.get('startDateTime') ?? '');
      const max = Date.parse(q.get('endDateTime') ?? '');
      if (!Number.isFinite(min) || !Number.isFinite(max)) return send(400, { error: { code: 'ErrorInvalidParameter' } });
      const at = (value: string): number => Date.parse(`${value}Z`);
      const value = this.events
        .filter((event) => at(event.end.dateTime) > min && at(event.start.dateTime) < max)
        .sort((a, b) => at(a.start.dateTime) - at(b.start.dateTime))
        .slice(0, Number(q.get('$top') ?? '10'));
      return send(200, { value });
    }
    if ((match = /^\/events\/([^/]+)(\/cancel)?$/.exec(rest)) !== null) {
      const id = match[1] ?? '';
      const at = this.events.findIndex((entry) => entry.id === id);
      const event = this.events[at];
      if (event === undefined) return send(404, { error: { code: 'ErrorItemNotFound' } });
      const ifMatch = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : null;
      const organiser = event.organizer?.emailAddress.address;
      const view = (): Record<string, unknown> => ({ '@odata.etag': this.etagOf(id), isOrganizer: organiser === undefined || organiser === this.mail || organiser === this.userPrincipalName, ...event });
      const bump = (): void => void this.eventVersions.set(id, (this.eventVersions.get(id) ?? 1) + 1);
      if (match[2] !== undefined) {
        if (method !== 'POST') return send(405, { error: { code: 'MethodNotAllowed' } });
        // Like Graph: only the organiser of a meeting can cancel it.
        if (view().isOrganizer !== true) return send(400, { error: { code: 'ErrorAccessDenied' } });
        this.events.splice(at, 1);
        this.calendarChanges.push({ op: 'cancel', id, body: json, ifMatch });
        return send(202);
      }
      if (method === 'GET') return send(200, view());
      if (method !== 'PATCH' && method !== 'DELETE') return send(405, { error: { code: 'MethodNotAllowed' } });
      if (ifMatch !== null && ifMatch !== this.etagOf(id)) return send(412, { error: { code: 'ErrorIrresolvableConflict' } });
      if (method === 'DELETE') {
        this.events.splice(at, 1);
        this.calendarChanges.push({ op: 'delete', id, ifMatch });
        return send(204);
      }
      const { body: newBody, ...fields } = json as { body?: { content?: string } } & Record<string, unknown>;
      Object.assign(event, fields);
      if (newBody?.content !== undefined) event.bodyPreview = newBody.content.slice(0, 255);
      bump();
      this.calendarChanges.push({ op: 'update', id, body: json, ifMatch });
      return send(200, view());
    }
    if (rest === '/events' && method === 'POST') {
      this.counter += 1;
      const id = `event-${this.counter}`;
      this.createdEvents.push(json);
      return send(201, { id });
    }
    send(404, { error: { code: 'ResourceNotFound' } });
  }
}

export async function startMockGraph(options: MockGraphOptions = {}): Promise<MockGraph> {
  return new MockGraph(options).start();
}
