import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MockOAuth } from './mockOAuth';

/**
 * In-process stand-in for Gmail's and Google Calendar's REST APIs over a
 * seeded store. Node built-ins only. The shapes follow Google's published
 * reference; this is not Google, and passing against it proves the app's
 * requests are well formed, not that Google accepts them.
 */

export interface GmailSeed {
  id: string;
  threadId?: string;
  /** The whole message as it would travel. */
  raw: string;
  labelIds?: string[];
  /** Milliseconds since 1970. */
  internalDate?: number;
}

export interface GoogleEventSeed {
  id: string;
  summary?: string;
  start: { dateTime?: string; date?: string };
  end: { dateTime?: string; date?: string };
  location?: string;
  description?: string;
  attendees?: { email: string }[];
  organizer?: { email: string };
  status?: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  status: number;
}

export interface Fault {
  status: number;
  /** Retry-After header. */
  retryAfter?: string;
  /** The body to send instead of the default error. */
  body?: unknown;
  /** Only requests whose path matches. */
  match?: RegExp;
  /** A redirect target, for status 3xx. */
  location?: string;
}

interface StoredMessage {
  id: string;
  threadId: string;
  raw: string;
  labelIds: string[];
  internalDate: number;
}

interface HistoryRecord {
  id: number;
  messagesAdded?: { message: { id: string; threadId: string; labelIds: string[] } }[];
  messagesDeleted?: { message: { id: string; threadId: string } }[];
  labelsAdded?: { message: { id: string; threadId: string }; labelIds: string[] }[];
  labelsRemoved?: { message: { id: string; threadId: string }; labelIds: string[] }[];
}

export interface MockGoogleOptions {
  /** Access tokens are checked with the sign-in stand-in that issued them. */
  oauth?: MockOAuth;
  /** Or: these exact tokens are accepted. */
  tokens?: string[];
  emailAddress?: string;
  pageSize?: number;
}

export class MockGoogle {
  url = '';
  emailAddress: string;
  pageSize: number;
  readonly messages = new Map<string, StoredMessage>();
  readonly labels: { id: string; name: string; type: 'system' | 'user' }[] = [
    { id: 'INBOX', name: 'INBOX', type: 'system' },
    { id: 'UNREAD', name: 'UNREAD', type: 'system' },
    { id: 'SENT', name: 'SENT', type: 'system' },
    { id: 'SPAM', name: 'SPAM', type: 'system' },
    { id: 'TRASH', name: 'TRASH', type: 'system' },
    { id: 'DRAFT', name: 'DRAFT', type: 'system' },
  ];
  readonly drafts = new Map<string, { raw: string; threadId?: string }>();
  readonly sent: { id: string; raw: string; threadId?: string }[] = [];
  /** Open upload sessions for large messages, by upload id. */
  readonly uploads = new Map<string, { size: number; received: Buffer; threadId?: string; sentId?: string }>();
  /** Sessions that finished: asking one how far it got answers with the sent message, as Google does. */
  readonly finished = new Map<string, { id: string; threadId?: string }>();
  /** Each request to the upload address: method, the range it named, and the answer. */
  readonly uploadLog: string[] = [];
  /** What goes wrong with the next pieces of an upload, in order. See MockGraph.uploadFaults. */
  readonly uploadFaults: ('lost-request' | 'lost-answer' | 'expire' | number)[] = [];
  /** Where sessions are said to be; a test can point it elsewhere to see that refused. */
  uploadBase: string | null = null;
  readonly trashed: string[] = [];
  readonly events: GoogleEventSeed[] = [];
  readonly createdEvents: { body: Record<string, unknown>; sendUpdates: string | null }[] = [];
  /** Every change and cancellation of an entry that was carried out, in order. Refused ones are not here. */
  readonly calendarChanges: { op: 'update' | 'delete'; id: string; body?: Record<string, unknown>; sendUpdates: string | null; ifMatch: string | null }[] = [];
  private readonly eventVersions = new Map<string, number>();
  readonly requests: RecordedRequest[] = [];
  /** History ids below this are "too old": asking from one answers 404. */
  oldestHistoryId = 1;

  private readonly history: HistoryRecord[] = [];
  private historyId = 1000;
  private readonly faults: (Fault & { left: number })[] = [];
  private readonly oauth: MockOAuth | undefined;
  private readonly tokens: Set<string>;
  private server: Server | null = null;
  private counter = 0;

  constructor(options: MockGoogleOptions = {}) {
    this.oauth = options.oauth;
    this.tokens = new Set(options.tokens ?? []);
    this.emailAddress = options.emailAddress ?? 'owner@shop.example';
    this.pageSize = options.pageSize ?? 100;
  }

  get gmailBase(): string {
    return `${this.url}/gmail/v1`;
  }

  get calendarBase(): string {
    return `${this.url}/calendar/v3`;
  }

  get currentHistoryId(): number {
    return this.historyId;
  }

  /** Puts a message in the mailbox. With `record`, as a new arrival that the change feed reports. */
  addMessage(seed: GmailSeed, record = true): void {
    const message: StoredMessage = { id: seed.id, threadId: seed.threadId ?? seed.id, raw: seed.raw, labelIds: seed.labelIds ?? ['INBOX', 'UNREAD'], internalDate: seed.internalDate ?? Date.now() };
    this.messages.set(message.id, message);
    if (record) this.note({ messagesAdded: [{ message: { id: message.id, threadId: message.threadId, labelIds: [...message.labelIds] } }] });
  }

  removeMessage(id: string): void {
    const message = this.messages.get(id);
    if (message === undefined) return;
    this.messages.delete(id);
    this.note({ messagesDeleted: [{ message: { id, threadId: message.threadId } }] });
  }

  /** The version tag of an entry, as Google writes one: a quoted string that changes with every change. */
  etagOf(id: string): string {
    return `"v${this.eventVersions.get(id) ?? 1}"`;
  }

  /** Someone else changes an entry (in another program): the fields given are set and the version moves on. */
  touchEvent(id: string, changes: Partial<Omit<GoogleEventSeed, 'id'>> = {}): void {
    const event = this.events.find((entry) => entry.id === id);
    if (event === undefined) return;
    Object.assign(event, changes);
    this.eventVersions.set(id, (this.eventVersions.get(id) ?? 1) + 1);
  }

  /** The next `times` matching requests are answered with this instead. */
  failNext(fault: Fault, times = 1): void {
    this.faults.push({ ...fault, left: times });
  }

  requestsTo(pattern: RegExp, method?: string): RecordedRequest[] {
    return this.requests.filter((request) => pattern.test(request.path) && (method === undefined || request.method === method));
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

  private note(record: Omit<HistoryRecord, 'id'>): void {
    this.historyId += 1;
    this.history.push({ id: this.historyId, ...record });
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
    // A piece of an upload is a message, not JSON; it is kept as bytes and not shown as text.
    const isUpload = url.pathname.startsWith('/upload/');
    const body = isUpload && (req.method ?? 'GET') === 'PUT' ? '' : rawBody.toString('utf8');
    const record: RecordedRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : (value ?? '')])),
      body,
      status: 0,
    };
    this.requests.push(record);
    const send = (status: number, payload?: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(payload === undefined ? '' : JSON.stringify(payload));
    };

    const fault = this.faults.find((entry) => entry.left > 0 && (entry.match === undefined || entry.match.test(url.pathname)));
    if (fault !== undefined) {
      fault.left -= 1;
      const reason = fault.status === 429 ? 'rateLimitExceeded' : fault.status === 403 ? 'userRateLimitExceeded' : 'backendError';
      return send(fault.status, fault.body ?? { error: { code: fault.status, message: 'mock fault', errors: [{ reason }] } }, {
        ...(fault.retryAfter !== undefined ? { 'retry-after': fault.retryAfter } : {}),
        ...(fault.location !== undefined ? { location: fault.location } : {}),
      });
    }
    if (!this.authorised(req.headers.authorization)) return send(401, { error: { code: 401, status: 'UNAUTHENTICATED' } });

    let json: Record<string, unknown> = {};
    if (body !== '') {
      try {
        json = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return send(400, { error: { code: 400, message: 'bad json' } });
      }
    }
    const method = record.method;
    const path = url.pathname;
    const q = url.searchParams;

    if (path === '/upload/gmail/v1/users/me/messages/send') {
      const sendUpload = (status: number, payload?: unknown, headers: Record<string, string> = {}): void => {
        this.uploadLog.push(`${method} ${req.headers['content-range'] ?? ''} ${status}`.replace(/\s+/g, ' ').trim());
        send(status, payload, headers);
      };
      const uploadId = q.get('upload_id');
      if (method === 'POST' && q.get('uploadType') === 'resumable' && uploadId === null) {
        const size = Number(req.headers['x-upload-content-length']);
        if (req.headers['x-upload-content-type'] !== 'message/rfc822' || !Number.isInteger(size) || size <= 0) return sendUpload(400, { error: { code: 400 } });
        // Like Google: a message sent this way may be 35 MB at most.
        if (size > 35 * 1024 * 1024) return sendUpload(413, { error: { code: 413 } });
        this.counter += 1;
        const id = `up-${this.counter}`;
        this.uploads.set(id, { size, received: Buffer.alloc(0), ...(typeof json.threadId === 'string' ? { threadId: json.threadId } : {}) });
        return sendUpload(200, undefined, { location: `${this.uploadBase ?? this.url}/upload/gmail/v1/users/me/messages/send?uploadType=resumable&upload_id=${id}` });
      }
      const done = uploadId === null ? undefined : this.finished.get(uploadId);
      // A session that finished answers any further question with the message it sent.
      if (method === 'PUT' && done !== undefined) return sendUpload(200, { id: done.id, threadId: done.threadId ?? done.id, labelIds: ['SENT'] });
      const session = uploadId === null ? undefined : this.uploads.get(uploadId);
      if (method !== 'PUT' || session === undefined) return sendUpload(404, { error: { code: 404 } });
      const range = String(req.headers['content-range'] ?? '');
      const progress = (): Record<string, string> => (session.received.length > 0 ? { range: `bytes=0-${session.received.length - 1}` } : {});
      const finish = (): void => {
        this.counter += 1;
        const id = `sent-${this.counter}`;
        this.sent.push({ id, raw: session.received.toString('utf8'), ...(session.threadId !== undefined ? { threadId: session.threadId } : {}) });
        this.uploads.delete(uploadId ?? '');
        session.sentId = id;
        this.finished.set(uploadId ?? '', { id, ...(session.threadId !== undefined ? { threadId: session.threadId } : {}) });
      };
      if (/^bytes \*\/\d+$/.test(range)) return sendUpload(308, undefined, progress());
      const fault = this.uploadFaults.shift();
      if (fault === 'expire') {
        this.uploads.delete(uploadId ?? '');
        return sendUpload(404, { error: { code: 404 } });
      }
      if (fault === 'lost-request') {
        this.uploadLog.push(`${method} ${range} lost`);
        req.socket.destroy();
        return;
      }
      if (typeof fault === 'number') return sendUpload(fault, { error: { code: fault, errors: [{ reason: 'backendError' }] } });
      const parsed = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (parsed === null) return sendUpload(400, { error: { code: 400 } });
      const [from, to, total] = [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])];
      if (total !== session.size || to - from + 1 !== rawBody.length || from !== session.received.length) return sendUpload(400, { error: { code: 400 } });
      // Like Google: every piece but the last is a multiple of 256 KiB.
      if (to + 1 < total && rawBody.length % (256 * 1024) !== 0) return sendUpload(400, { error: { code: 400 } });
      session.received = Buffer.concat([session.received, rawBody]);
      const complete = session.received.length === session.size;
      if (complete) finish();
      if (fault === 'lost-answer') {
        this.uploadLog.push(`${method} ${range} answer lost`);
        req.socket.destroy();
        return;
      }
      if (complete) return sendUpload(200, { id: session.sentId, threadId: session.threadId ?? session.sentId, labelIds: ['SENT'] });
      return sendUpload(308, undefined, progress());
    }
    if (path.startsWith('/calendar/v3/')) return this.calendar(method, path.slice('/calendar/v3'.length), q, json, send, req.headers['if-match'] ?? null);
    const prefix = '/gmail/v1/users/me';
    if (!path.startsWith(prefix)) return send(404, { error: { code: 404 } });
    const rest = path.slice(prefix.length);
    let match: RegExpExecArray | null;

    if (rest === '/profile' && method === 'GET') return send(200, { emailAddress: this.emailAddress, messagesTotal: this.messages.size, historyId: String(this.historyId) });

    if (rest === '/labels' && method === 'GET') return send(200, { labels: this.labels });
    if (rest === '/labels' && method === 'POST') {
      const name = String(json.name ?? '');
      if (name === '' || this.labels.some((label) => label.name.toLowerCase() === name.toLowerCase())) return send(409, { error: { code: 409 } });
      this.counter += 1;
      const label = { id: `Label_${this.counter}`, name, type: 'user' as const };
      this.labels.push(label);
      return send(200, label);
    }

    if (rest === '/messages' && method === 'GET') {
      const query = q.get('q') ?? '';
      const after = Number(/after:(\d+)/.exec(query)?.[1] ?? '0') * 1000;
      const skipDrafts = /-in:draft/.test(query);
      const all = [...this.messages.values()]
        .filter((message) => message.internalDate >= after && !message.labelIds.includes('SPAM') && !message.labelIds.includes('TRASH') && !(skipDrafts && message.labelIds.includes('DRAFT')))
        .sort((a, b) => b.internalDate - a.internalDate);
      const size = Math.min(Number(q.get('maxResults') ?? this.pageSize), this.pageSize);
      const from = Number(q.get('pageToken') ?? '0');
      const page = all.slice(from, from + size);
      return send(200, {
        messages: page.map((message) => ({ id: message.id, threadId: message.threadId })),
        resultSizeEstimate: all.length,
        ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}),
      });
    }
    if (rest === '/messages/send' && method === 'POST') {
      // Like Google: a request that is not an upload stays small.
      if (rawBody.length > 5 * 1024 * 1024) return send(413, { error: { code: 413 } });
      this.counter += 1;
      const id = `sent-${this.counter}`;
      const threadId = typeof json.threadId === 'string' ? json.threadId : undefined;
      this.sent.push({ id, raw: Buffer.from(String(json.raw ?? ''), 'base64url').toString('utf8'), ...(threadId !== undefined ? { threadId } : {}) });
      return send(200, { id, threadId: threadId ?? id, labelIds: ['SENT'] });
    }
    if ((match = /^\/messages\/([^/]+)$/.exec(rest)) !== null && method === 'GET') {
      const message = this.messages.get(decodeURIComponent(match[1] ?? ''));
      if (message === undefined) return send(404, { error: { code: 404 } });
      return send(200, {
        id: message.id,
        threadId: message.threadId,
        labelIds: message.labelIds,
        internalDate: String(message.internalDate),
        ...(q.get('format') === 'raw' ? { raw: Buffer.from(message.raw, 'utf8').toString('base64url') } : {}),
      });
    }
    if ((match = /^\/messages\/([^/]+)\/(modify|trash)$/.exec(rest)) !== null && method === 'POST') {
      const message = this.messages.get(decodeURIComponent(match[1] ?? ''));
      if (message === undefined) return send(404, { error: { code: 404 } });
      const known = new Set(this.labels.map((label) => label.id));
      const add = match[2] === 'trash' ? ['TRASH'] : ((json.addLabelIds as string[] | undefined) ?? []);
      const remove = match[2] === 'trash' ? ['INBOX'] : ((json.removeLabelIds as string[] | undefined) ?? []);
      if ([...add, ...remove].some((id) => !known.has(id))) return send(400, { error: { code: 400, message: 'Invalid label' } });
      if (match[2] === 'trash') this.trashed.push(message.id);
      message.labelIds = [...new Set([...message.labelIds.filter((id) => !remove.includes(id)), ...add])];
      const ref = { id: message.id, threadId: message.threadId };
      if (add.length > 0) this.note({ labelsAdded: [{ message: ref, labelIds: add }] });
      if (remove.length > 0) this.note({ labelsRemoved: [{ message: ref, labelIds: remove }] });
      return send(200, { id: message.id, threadId: message.threadId, labelIds: message.labelIds });
    }

    if (rest === '/history' && method === 'GET') {
      const start = Number(q.get('startHistoryId') ?? 'NaN');
      if (!Number.isFinite(start) || start < this.oldestHistoryId) return send(404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
      const all = this.history.filter((entry) => entry.id > start);
      const from = Number(q.get('pageToken') ?? '0');
      const page = all.slice(from, from + this.pageSize);
      return send(200, {
        ...(page.length > 0 ? { history: page.map((entry) => ({ ...entry, id: String(entry.id) })) } : {}),
        historyId: String(this.historyId),
        ...(from + this.pageSize < all.length ? { nextPageToken: String(from + this.pageSize) } : {}),
      });
    }

    if (rest === '/drafts' && method === 'POST') {
      this.counter += 1;
      const id = `draft-${this.counter}`;
      const message = (json.message ?? {}) as Record<string, unknown>;
      this.drafts.set(id, { raw: Buffer.from(String(message.raw ?? ''), 'base64url').toString('utf8') });
      return send(200, { id, message: { id: `m-${id}` } });
    }
    if ((match = /^\/drafts\/([^/]+)$/.exec(rest)) !== null) {
      const id = decodeURIComponent(match[1] ?? '');
      if (!this.drafts.has(id)) return send(404, { error: { code: 404 } });
      if (method === 'PUT') {
        const message = (json.message ?? {}) as Record<string, unknown>;
        this.drafts.set(id, { raw: Buffer.from(String(message.raw ?? ''), 'base64url').toString('utf8') });
        return send(200, { id, message: { id: `m-${id}` } });
      }
      if (method === 'DELETE') {
        this.drafts.delete(id);
        return send(204);
      }
    }
    send(404, { error: { code: 404 } });
  }

  private calendar(method: string, rest: string, q: URLSearchParams, json: Record<string, unknown>, send: (status: number, payload?: unknown) => void, ifMatch: string | null): void {
    const one = /^\/calendars\/primary\/events\/([^/]+)$/.exec(rest);
    if (one !== null) {
      const id = decodeURIComponent(one[1] ?? '');
      const event = this.events.find((entry) => entry.id === id);
      if (event === undefined) return send(404, { error: { code: 404, status: 'NOT_FOUND' } });
      const etag = this.etagOf(id);
      // Like Google: an entry fetched by its id is returned even when called off, marked as such.
      if (method === 'GET') return send(200, { kind: 'calendar#event', etag, status: 'confirmed', ...event });
      if (method !== 'PATCH' && method !== 'DELETE') return send(405, { error: { code: 405 } });
      if (event.status === 'cancelled') return send(410, { error: { code: 410, message: 'Resource has been deleted' } });
      if (ifMatch !== null && ifMatch !== etag) return send(412, { error: { code: 412, message: 'Precondition Failed', errors: [{ reason: 'conditionNotMet' }] } });
      const sendUpdates = q.get('sendUpdates');
      if (method === 'DELETE') {
        event.status = 'cancelled';
        this.eventVersions.set(id, (this.eventVersions.get(id) ?? 1) + 1);
        this.calendarChanges.push({ op: 'delete', id, sendUpdates, ifMatch });
        return send(204);
      }
      const target = event as unknown as Record<string, unknown>;
      for (const [name, value] of Object.entries(json)) {
        if (name === 'start' || name === 'end') {
          // Patch semantics: a field set to null is removed, the others are merged in.
          const merged: Record<string, unknown> = { ...(target[name] as Record<string, unknown> | undefined) };
          for (const [key, part] of Object.entries(value as Record<string, unknown>)) {
            if (part === null) delete merged[key];
            else merged[key] = part;
          }
          target[name] = merged;
        } else if (value === null) delete target[name];
        else target[name] = value;
      }
      this.eventVersions.set(id, (this.eventVersions.get(id) ?? 1) + 1);
      this.calendarChanges.push({ op: 'update', id, body: json, sendUpdates, ifMatch });
      return send(200, { kind: 'calendar#event', etag: this.etagOf(id), status: 'confirmed', ...event });
    }
    if (rest !== '/calendars/primary/events') return send(404, { error: { code: 404 } });
    if (method === 'GET') {
      const min = Date.parse(q.get('timeMin') ?? '');
      const max = Date.parse(q.get('timeMax') ?? '');
      if (!Number.isFinite(min) || !Number.isFinite(max)) return send(400, { error: { code: 400, message: 'timeMin and timeMax' } });
      // Google refuses orderBy=startTime unless repeating entries are expanded.
      if (q.get('orderBy') === 'startTime' && q.get('singleEvents') !== 'true') return send(400, { error: { code: 400, message: 'singleEvents' } });
      const startOf = (event: GoogleEventSeed): number => Date.parse(event.start.dateTime ?? `${event.start.date ?? ''}T00:00:00Z`);
      const endOf = (event: GoogleEventSeed): number => Date.parse(event.end.dateTime ?? `${event.end.date ?? ''}T00:00:00Z`);
      const text = (q.get('q') ?? '').toLowerCase();
      // Like Google: a called-off entry is left out unless showDeleted is asked for.
      const showDeleted = q.get('showDeleted') === 'true';
      const items = this.events
        .filter((event) => showDeleted || event.status !== 'cancelled')
        .filter((event) => endOf(event) > min && startOf(event) < max)
        .filter((event) => text === '' || `${event.summary ?? ''} ${event.description ?? ''} ${event.location ?? ''}`.toLowerCase().includes(text))
        .sort((a, b) => startOf(a) - startOf(b))
        .slice(0, Number(q.get('maxResults') ?? '250'));
      return send(200, { kind: 'calendar#events', items });
    }
    if (method === 'POST') {
      this.counter += 1;
      const id = `event-${this.counter}`;
      this.createdEvents.push({ body: json, sendUpdates: q.get('sendUpdates') });
      this.events.push({ id, ...(json as Omit<GoogleEventSeed, 'id'>) });
      return send(200, { id, status: 'confirmed' });
    }
    send(405, { error: { code: 405 } });
  }
}

export async function startMockGoogle(options: MockGoogleOptions = {}): Promise<MockGoogle> {
  return new MockGoogle(options).start();
}
