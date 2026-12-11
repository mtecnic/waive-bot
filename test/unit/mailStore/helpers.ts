/**
 * Fakes for the mail store tests: a mailbox that lives in memory, a
 * quarantine that writes real files into the test's own folder, a recording
 * model call and a recording routine starter. Nothing here opens a socket.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AttachmentService, QuarantineOwner } from '../../../src/agent-host/attachments/types';
import type { OneShotInput } from '../../../src/agent-host/contracts';
import { mimeCodec } from '../../../src/agent-host/mail/mime/index';
import { createMailService } from '../../../src/agent-host/mail/service';
import type { MailServiceDeps } from '../../../src/agent-host/mail/service';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import type { MailboxConnector, MailConnectorErrorKind, MailModification, MailService, RawMailRef } from '../../../src/agent-host/mail/types';
import type { ExtractionResult, SniffResult } from '../../../src/shared/attachments';
import type { AuditInput } from '../../../src/shared/audit';
import type { MailboxStatus, ReaderSummary } from '../../../src/shared/mail';
import type { FireResult, Routine, RoutineEvent } from '../../../src/shared/routines';
import { Routine as RoutineSchema } from '../../../src/shared/routines';
import { Settings } from '../../../src/shared/settings';

export const FIXTURES = join(__dirname, '..', '..', 'fixtures', 'mail');

export interface Fixture {
  name: string;
  raw: Uint8Array;
  text: string;
}

export function loadFixtures(folder: 'security' | 'ordinary' | 'injection'): Fixture[] {
  const dir = join(FIXTURES, folder);
  return readdirSync(dir)
    .filter((name) => name.endsWith('.eml'))
    .sort()
    .map((name) => {
      const raw = readFileSync(join(dir, name));
      return { name: name.replace(/\.eml$/, ''), raw: new Uint8Array(raw), text: raw.toString('utf8') };
    });
}

/** A minimal message as bytes. */
export function eml(fields: { from?: string; to?: string; subject?: string; body?: string; html?: string; id?: string; headers?: string[]; date?: string }): Uint8Array {
  const lines = [
    `From: ${fields.from ?? 'Maria Lopez <maria@supplier.example.test>'}`,
    `To: ${fields.to ?? 'Shop Owner <owner@shop.example.test>'}`,
    `Subject: ${fields.subject ?? 'Hello'}`,
    `Date: ${fields.date ?? 'Fri, 4 Dec 2026 10:00:00 +0000'}`,
    `Message-ID: <${fields.id ?? `m-${Math.random().toString(36).slice(2)}`}@test.example.test>`,
    ...(fields.headers ?? []),
    'MIME-Version: 1.0',
    `Content-Type: ${fields.html !== undefined ? 'text/html' : 'text/plain'}; charset=utf-8`,
    'Content-Transfer-Encoding: 8bit',
    '',
    fields.html ?? fields.body ?? 'Hello there.',
    '',
  ];
  return new Uint8Array(Buffer.from(lines.join('\n'), 'utf8'));
}

export interface FakeMessage {
  id: string;
  raw: Uint8Array;
  labels?: string[];
  receivedAt: string;
  unread?: boolean;
  threadId?: string;
}

export interface FakeMailbox extends MailboxConnector {
  messages: FakeMessage[];
  deliver(message: FakeMessage): void;
  /** The next `sync` calls fail with this, once each. */
  failNext: MailConnectorError[];
  syncCalls: number;
  fetchCalls: string[];
  modified: { id: string; change: MailModification }[];
  /** Forget the cursor on the server side: the next sync lists everything again, as a full re-sync does. */
  resetCursor(): void;
  closed: boolean;
}

/** A mailbox in memory. The cursor is a position in its list; `resend` makes it list old messages again. */
export function fakeMailbox(mailboxId: string, messages: FakeMessage[] = []): FakeMailbox {
  let ignoreCursor = false;
  const box: FakeMailbox = {
    mailboxId,
    provider: 'imap',
    messages,
    failNext: [],
    syncCalls: 0,
    fetchCalls: [],
    modified: [],
    closed: false,
    deliver: (message) => void box.messages.push(message),
    resetCursor: () => {
      ignoreCursor = true;
    },
    capabilities: () => ({ labels: true, folders: true, threads: false, serverDrafts: false, savesSentCopy: false }),
    check: () => Promise.resolve({ address: 'owner@shop.example.test' }),
    sync(cursor, opts) {
      box.syncCalls += 1;
      const failure = box.failNext.shift();
      if (failure !== undefined) return Promise.reject(failure);
      const from = ignoreCursor || cursor === null ? 0 : Number(cursor);
      ignoreCursor = false;
      const page = box.messages.slice(from, from + opts.max);
      const added: RawMailRef[] = page.map((message) => ({ id: message.id, ...(message.threadId !== undefined ? { threadId: message.threadId } : {}) }));
      return Promise.resolve({ added, changed: [], removed: [], cursor: String(from + page.length) });
    },
    fetchRaw(ref) {
      box.fetchCalls.push(ref.id);
      const message = box.messages.find((entry) => entry.id === ref.id);
      if (message === undefined) return Promise.reject(new MailConnectorError('not-found', 'gone'));
      return Promise.resolve({ raw: message.raw, labels: message.labels ?? ['INBOX'], receivedAt: message.receivedAt, unread: message.unread ?? true });
    },
    modify(ref, change) {
      box.modified.push({ id: ref.id, change });
      return Promise.resolve();
    },
    saveDraft: () => Promise.resolve({ draftId: 'd' }),
    deleteDraft: () => Promise.resolve(),
    send: () => Promise.resolve({}),
    listFolders: () => Promise.resolve([]),
    close: () => {
      box.closed = true;
      return Promise.resolve();
    },
  };
  return box;
}

export const failure = (kind: MailConnectorErrorKind, retryAfterMs?: number): MailConnectorError =>
  new MailConnectorError(kind, `server said: ${kind}`, retryAfterMs !== undefined ? { retryAfterMs } : undefined);

export interface FakeQuarantine extends AttachmentService {
  dir: string;
  owners: Map<string, Set<string>>;
  extracted: string[];
  setAvailable(value: boolean): void;
}

/** A quarantine that keeps real files under `dir`, so "nothing is left on disk" can be checked by looking. */
export function fakeQuarantine(dir: string): FakeQuarantine {
  const folder = join(dir, 'quarantine');
  mkdirSync(folder, { recursive: true });
  const owners = new Map<string, Set<string>>();
  let available = true;
  const ownerKey = (owner: QuarantineOwner): string => (owner.kind === 'mail' ? `mail:${owner.mailboxId}` : owner.kind);
  const read = (sha256: string): Buffer | null => {
    try {
      return readFileSync(join(folder, sha256));
    } catch {
      return null;
    }
  };
  const sniffOf = (sha256: string, name: string): SniffResult => {
    const bytes = read(sha256) ?? Buffer.alloc(0);
    const lower = name.toLowerCase();
    const executable = bytes.subarray(0, 2).toString('latin1') === 'MZ';
    return {
      detected: executable ? 'executable' : lower.endsWith('.csv') ? 'csv' : 'txt',
      declared: lower.endsWith('.csv') ? 'csv' : lower.endsWith('.txt') ? 'txt' : lower.endsWith('.pdf') ? 'pdf' : null,
      mismatch: executable || (lower.endsWith('.pdf') && bytes.subarray(0, 4).toString('latin1') !== '%PDF'),
      macro: bytes.includes('MACRO-MARKER'),
      encrypted: false,
      sizeBytes: bytes.byteLength,
      sha256,
    };
  };
  const service: FakeQuarantine = {
    dir: folder,
    owners,
    extracted: [],
    setAvailable: (value) => {
      available = value;
    },
    available: () => available,
    put(bytes, owner) {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      writeFileSync(join(folder, sha256), bytes);
      const set = owners.get(ownerKey(owner)) ?? new Set<string>();
      set.add(sha256);
      owners.set(ownerKey(owner), set);
      return Promise.resolve({ sha256, sizeBytes: bytes.byteLength });
    },
    sniff: (sha256, declared) => Promise.resolve(sniffOf(sha256, declared.name)),
    extract(sha256, declared): Promise<ExtractionResult> {
      service.extracted.push(sha256);
      const bytes = read(sha256);
      if (bytes === null) return Promise.resolve({ ok: false, reason: 'unavailable', message: 'The file is not there.' });
      const sniff = sniffOf(sha256, declared.name);
      if (sniff.macro) return Promise.resolve({ ok: false, reason: 'macro', message: 'macros', sniff });
      const text = bytes.toString('utf8');
      return Promise.resolve({ ok: true, sniff, format: 'txt', text, approxTokens: Math.ceil(text.length / 4), warnings: [] });
    },
    preview: () => Promise.resolve({ ok: false, reason: 'unavailable', message: 'no preview in tests' }),
    readOriginal: (sha256) => Promise.resolve(read(sha256)),
    isQuarantinedMail: (sha256) => Promise.resolve([...owners.entries()].some(([key, set]) => key.startsWith('mail:') && set.has(sha256))),
    releaseOwner(owner) {
      const key = ownerKey(owner);
      const mine = owners.get(key) ?? new Set<string>();
      owners.delete(key);
      for (const sha256 of mine) {
        const shared = [...owners.values()].some((set) => set.has(sha256));
        if (!shared) rmSync(join(folder, sha256), { force: true });
      }
      return Promise.resolve();
    },
  };
  return service;
}

export const GOOD_SUMMARY: ReaderSummary = {
  category: 'other',
  summary: 'A supplier writes about an invoice.',
  keyPoints: ['Invoice attached'],
  questions: [],
  requestedActions: [],
  amounts: [],
  dates: [],
  needsReply: false,
  suspicious: false,
  suspicionReasons: [],
  language: 'en',
};

export const mailboxConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'shop',
  label: 'Shop',
  provider: 'imap',
  address: 'owner@shop.example.test',
  imap: { host: 'imap.shop.example.test', port: 993, security: 'tls', smtpHost: 'smtp.shop.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'owner@shop.example.test', authservId: 'mx.shop.example.test' },
  features: { organise: true },
  grants: [{ botId: 'assistant', read: true, draft: true, organise: true }],
  ...over,
});

export function settingsWith(mailboxes: Record<string, unknown>[] = [mailboxConfig()], more: Record<string, unknown> = {}): Settings {
  return Settings.parse({ mail: { mailboxes }, ...more });
}

export function mailRoutine(id: string, over: Record<string, unknown> = {}): Routine {
  return RoutineSchema.parse({
    id,
    botId: 'assistant',
    name: `Routine ${id}`,
    enabled: true,
    trigger: { kind: 'mail', mailboxId: 'shop', match: {} },
    prompt: 'Sort the new message: say what it is about and whether it needs an answer.',
    ...over,
  });
}

export interface Rig {
  service: MailService;
  dir: string;
  box: FakeMailbox;
  boxes: Map<string, FakeMailbox>;
  quarantine: FakeQuarantine;
  /** Every model request made, in order. */
  modelCalls: OneShotInput[];
  /** Every event handed to the scheduler. */
  fired: { routineId: string; event: RoutineEvent }[];
  audit: AuditInput[];
  statuses: MailboxStatus[][];
  changed: string[];
  credentialAsks: { mailboxId: string; botId: string | undefined; use: string }[];
  logs: string[];
  state: { settings: Settings; routines: Routine[]; now: number; reply: (input: OneShotInput) => { ok: true; text: string } | { ok: false; kind: string }; fire: (routineId: string, event: RoutineEvent) => FireResult };
  access(botId?: string): { botId: string; scope: { runId: string; taskId: string; botId: string }; signal: AbortSignal };
  sync(mailboxId?: string): Promise<void>;
}

export const NOW = Date.parse('2026-12-05T12:00:00.000Z');

export function rig(dir: string, options: { messages?: FakeMessage[]; settings?: Settings; over?: Partial<MailServiceDeps> } = {}): Rig {
  const boxes = new Map<string, FakeMailbox>();
  const box = fakeMailbox('shop', options.messages ?? []);
  boxes.set('shop', box);
  const quarantine = fakeQuarantine(join(dir, 'attachments'));
  const modelCalls: OneShotInput[] = [];
  const fired: { routineId: string; event: RoutineEvent }[] = [];
  const audit: AuditInput[] = [];
  const statuses: MailboxStatus[][] = [];
  const changed: string[] = [];
  const credentialAsks: Rig['credentialAsks'] = [];
  const logs: string[] = [];
  let runs = 0;
  const state: Rig['state'] = {
    settings: options.settings ?? settingsWith(),
    routines: [],
    now: NOW,
    reply: () => ({ ok: true, text: JSON.stringify(GOOD_SUMMARY) }),
    fire: () => {
      runs += 1;
      return { state: 'started', runId: `run-${runs}` };
    },
  };
  const factory = (mailbox: { id: string }): MailboxConnector => {
    const existing = boxes.get(mailbox.id);
    if (existing !== undefined) return existing;
    const made = fakeMailbox(mailbox.id);
    boxes.set(mailbox.id, made);
    return made;
  };
  const service = createMailService({
    dir: join(dir, 'mail'),
    settings: () => state.settings,
    connectors: { gmail: factory, microsoft: factory, imap: factory },
    mime: mimeCodec,
    attachments: quarantine,
    resolveCredential: (mailboxId, botId, use) => {
      credentialAsks.push({ mailboxId, botId, use });
      return Promise.resolve({ ok: true, value: { kind: 'password', username: 'u', password: 'p' } });
    },
    oneShot: (input) => {
      modelCalls.push(input);
      return Promise.resolve(state.reply(input));
    },
    routines: {
      list: () => Promise.resolve(state.routines),
      fireEvent: (routineId, event) => {
        fired.push({ routineId, event });
        return Promise.resolve(state.fire(routineId, event));
      },
    },
    audit: { append: (entry) => (audit.push(entry), Promise.resolve()) },
    estimateTokens: (text) => Math.ceil(text.length / 4),
    notify: { status: (list) => void statuses.push(list), changed: (id) => void changed.push(id) },
    // Long enough that no timer fires during a test: passes are started by hand.
    pollMsOverride: 600_000,
    now: () => new Date(state.now),
    log: (message) => void logs.push(message),
    ...options.over,
  });
  return {
    service,
    dir,
    box,
    boxes,
    quarantine,
    modelCalls,
    fired,
    audit,
    statuses,
    changed,
    credentialAsks,
    logs,
    state,
    access: (botId = 'assistant') => ({ botId, scope: { runId: 'run-test', taskId: 'task-test', botId }, signal: new AbortController().signal }),
    sync: (mailboxId = 'shop') => service.syncNow(mailboxId),
  };
}

/** Every file under a folder, with its bytes. */
export function filesUnder(dir: string): { path: string; bytes: Buffer }[] {
  const out: { path: string; bytes: Buffer }[] = [];
  const walk = (folder: string): void => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(folder, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push({ path: full, bytes: readFileSync(full) });
    }
  };
  walk(dir);
  return out;
}

/** Everything a request to a model carries, as one string. */
export function requestText(input: OneShotInput): string {
  return `${input.system}\n${typeof input.user === 'string' ? input.user : JSON.stringify(input.user)}`;
}

export const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
export const daysAgo = (days: number): string => new Date(NOW - days * 86_400_000).toISOString();
