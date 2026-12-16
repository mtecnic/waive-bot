import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttachmentService } from '../../../src/agent-host/attachments/types';
import type { ExecutedCall, HostServices, SpillStore, ToolRegistry, ToolRunContext } from '../../../src/agent-host/contracts';
import { createMailOutbox } from '../../../src/agent-host/mail/outbox';
import type { HostMailOutbox } from '../../../src/agent-host/mail/outbox';
import { createMailTools } from '../../../src/agent-host/mail/tools/index';
import type { MailAttachmentRef, MailboxConnector, MailService, MailThreadMessage, MimeCodec, OutgoingMime } from '../../../src/agent-host/mail/types';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import { STANDARD_PROFILE } from '../../../src/agent-host/profile';
import { memoryTurnStateHandle } from '../../../src/agent-host/runs/turnState';
import { createToolExecutor } from '../../../src/agent-host/tools/executor';
import { createConcurrencyGate, createRateLimiter } from '../../../src/agent-host/tools/guardrails';
import { configuredFor } from '../../../src/agent-host/tools/offer';
import { createToolRegistry } from '../../../src/agent-host/tools/registry';
import { createWorkspaceAccess } from '../../../src/agent-host/workspace/paths';
import { ApprovalInbox } from '../../../src/main/approvals/inbox';
import { createSendRules } from '../../../src/main/approvals/sendRules';
import type { ApprovalItem, ApprovalRequestInput } from '../../../src/shared/approvals';
import type { SniffResult } from '../../../src/shared/attachments';
import type { AuditInput } from '../../../src/shared/audit';
import { defaultBot } from '../../../src/shared/bots';
import type { BotDefinition } from '../../../src/shared/bots';
import type { ApprovalResolved } from '../../../src/shared/ipc';
import type { MailAttachmentState, MailMessageMeta, MailQuery, ReaderSummary } from '../../../src/shared/mail';
import { mailboxesFor } from '../../../src/shared/mail';
import { SandboxPolicy } from '../../../src/shared/sandbox';
import { Settings } from '../../../src/shared/settings';
import type { OfferCtx } from '../../../src/agent-host/contracts';
import { WAIT_MS } from '../../fixtures/waits';

/**
 * The real pieces wired together the way the app wires them, with only the
 * mailbox itself faked: the tool executor and the outbox of the agent host,
 * the approvals inbox and the send rules of the main process.
 */

export const MAIL_TOOL_NAMES = ['mail_search', 'mail_read', 'mail_attachment', 'mail_organise', 'mail_draft', 'mail_attach', 'mail_send'] as const;

export const sha = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

export const SUMMARY: ReaderSummary = {
  category: 'needs-reply',
  summary: 'The supplier asks whether Tuesday suits for the delivery.',
  keyPoints: ['Delivery of 40 boxes'],
  questions: ['Does Tuesday suit?'],
  requestedActions: ['Confirm the day'],
  amounts: [{ label: 'Total', value: '480.00', currency: 'EUR' }],
  dates: [{ label: 'Delivery', date: '2026-06-09' }],
  needsReply: true,
  suspicious: false,
  suspicionReasons: [],
  language: 'en',
};

export function meta(over: Partial<MailMessageMeta> = {}): MailMessageMeta {
  return {
    mailboxId: 'shop',
    messageId: 'm1',
    threadKey: 't1',
    from: { name: 'Dana Supplier', address: 'Dana.Order@Supplier.test' },
    to: [{ address: 'owner@shop.test' }],
    cc: [],
    subject: 'Delivery on Tuesday?',
    receivedAt: '2026-06-01T08:00:00.000Z',
    labels: ['INBOX'],
    hasAttachments: false,
    unread: true,
    ...over,
  };
}

/** A codec that is easy to read back: the message as JSON, each file as base64. */
export const jsonMime: MimeCodec = {
  parse: () => {
    throw new Error('not used');
  },
  compose: (message: OutgoingMime) => Buffer.from(JSON.stringify({ ...message, attachments: message.attachments.map((file) => ({ ...file, content: Buffer.from(file.content).toString('base64') })) })),
};

export interface SentMail {
  message: Omit<OutgoingMime, 'attachments'> & { attachments: { filename: string; mime: string; content: string }[] };
  envelope: { from: string; to: string[] };
  opts: { threadId?: string };
}

export interface FakeMail {
  service: MailService;
  rows: MailMessageMeta[];
  /** Every search a tool asked for, as the service received it. */
  searches: MailQuery[];
  thread: MailThreadMessage[] | null;
  withheld: number;
  sent: SentMail[];
  serverDrafts: Map<string, unknown>;
  deletedDrafts: string[];
  organised: { ref: unknown; change: unknown }[];
  facts: { replyInThread: boolean; autoSubmittedThread: boolean; references: string[]; providerThreadId?: string };
  factsAsked: { mailboxId: string; inReplyTo: string | undefined; recipients: string[] }[];
  attachmentRefs: Map<string, { sha256: string; filename: string; sniff: SniffResult; state: MailAttachmentState }>;
  /** Thrown by the next call into the store or the connector, once. */
  failNext: Error | null;
  failSend: Error | null;
  status: 'ok' | 'error';
}

export function sniffOf(bytes: Uint8Array, over: Partial<SniffResult> = {}): SniffResult {
  return { detected: 'pdf', declared: 'pdf', mismatch: false, macro: false, encrypted: false, sizeBytes: bytes.byteLength, sha256: sha(bytes), ...over };
}

function fakeMail(settings: () => Settings): FakeMail {
  const state: FakeMail = {
    service: undefined as unknown as MailService,
    rows: [],
    searches: [],
    thread: null,
    withheld: 0,
    sent: [],
    serverDrafts: new Map(),
    deletedDrafts: [],
    organised: [],
    facts: { replyInThread: false, autoSubmittedThread: false, references: [] },
    factsAsked: [],
    attachmentRefs: new Map(),
    failNext: null,
    failSend: null,
    status: 'ok',
  };
  const trip = (): void => {
    const err = state.failNext;
    state.failNext = null;
    if (err !== null) throw err;
  };
  let draftSeq = 0;
  const connector: MailboxConnector = {
    mailboxId: 'shop',
    provider: 'imap',
    capabilities: () => ({ labels: true, folders: true, threads: false, serverDrafts: true, savesSentCopy: true }),
    check: () => Promise.resolve({ address: 'owner@shop.test' }),
    sync: () => Promise.resolve({ added: [], changed: [], removed: [], cursor: '' }),
    fetchRaw: () => Promise.reject(new Error('not used')),
    modify: () => Promise.resolve(),
    saveDraft: (raw, existing) => {
      const draftId = existing ?? `srv-${++draftSeq}`;
      state.serverDrafts.set(draftId, JSON.parse(Buffer.from(raw).toString('utf8')) as unknown);
      return Promise.resolve({ draftId });
    },
    deleteDraft: (draftId) => {
      state.deletedDrafts.push(draftId);
      state.serverDrafts.delete(draftId);
      return Promise.resolve();
    },
    send: (raw, envelope, opts) => {
      const err = state.failSend;
      state.failSend = null;
      if (err !== null) return Promise.reject(err);
      state.sent.push({ message: JSON.parse(Buffer.from(raw).toString('utf8')) as SentMail['message'], envelope, opts });
      return Promise.resolve({ id: `server-${state.sent.length}` });
    },
    listFolders: () => Promise.resolve([]),
    close: () => Promise.resolve(),
  };
  const refKey = (ref: MailAttachmentRef): string => `${ref.mailboxId}/${ref.messageId}/${ref.attachmentId}`;
  const service: Partial<MailService> = {
    mailboxesFor: (botId, need) => mailboxesFor(settings(), botId, need),
    search: (_access, query) => {
      trip();
      state.searches.push(query);
      return Promise.resolve({ rows: state.rows, withheld: state.withheld, more: false });
    },
    readThread: () => {
      trip();
      return Promise.resolve(state.thread === null ? null : { messages: state.thread, withheld: state.withheld });
    },
    readAttachment: (_access, ref) => {
      trip();
      const found = state.attachmentRefs.get(refKey(ref));
      return Promise.resolve(
        found === undefined
          ? { ok: false as const, message: 'There is no such attachment.' }
          : { ok: true as const, filename: found.filename, summary: { docType: 'invoice' as const, summary: 'An invoice for 40 boxes.', fields: [{ label: 'Number', value: 'INV-7' }], totals: [{ label: 'Total', amount: '480.00', currency: 'EUR' }], dates: [] } },
      );
    },
    organise: (_access, ref, change) => {
      trip();
      state.organised.push({ ref, change });
      return Promise.resolve({ changed: ref.messageIds.length });
    },
    threadFacts: (mailboxId, inReplyTo, recipients) => {
      state.factsAsked.push({ mailboxId, inReplyTo, recipients });
      return inReplyTo === undefined ? { replyInThread: false, autoSubmittedThread: false, references: [] } : state.facts;
    },
    attachmentRef: (ref) => Promise.resolve(state.attachmentRefs.get(refKey(ref)) ?? null),
    connector: (mailboxId) => {
      const mailbox = settings().mail.mailboxes.find((entry) => entry.id === mailboxId);
      if (mailbox === undefined || !mailbox.enabled) throw new MailConnectorError('unavailable', 'This mailbox is not connected.');
      return { ...connector, mailboxId };
    },
    status: () => settings().mail.mailboxes.map((mailbox) => ({ mailboxId: mailbox.id, state: state.status, messages: state.rows.length, withheld: state.withheld })),
  };
  state.service = service as MailService;
  return state;
}

export interface Quarantine {
  service: AttachmentService;
  files: Map<string, Uint8Array>;
  /** Hashes that arrived by mail. */
  fromMail: Set<string>;
}

function fakeQuarantine(): Quarantine {
  const files = new Map<string, Uint8Array>();
  const fromMail = new Set<string>();
  const service: Partial<AttachmentService> = {
    available: () => true,
    put: (bytes, owner) => {
      const hash = sha(bytes);
      files.set(hash, bytes);
      if (owner.kind === 'mail') fromMail.add(hash);
      return Promise.resolve({ sha256: hash, sizeBytes: bytes.byteLength });
    },
    readOriginal: (hash) => Promise.resolve(files.get(hash) ?? null),
    isQuarantinedMail: (hash) => Promise.resolve(fromMail.has(hash)),
    releaseOwner: () => Promise.resolve(),
  };
  return { service: service as AttachmentService, files, fromMail };
}

export interface RigOptions {
  /** Replaces the default mail settings (one mailbox "shop", everything granted to "assistant"). */
  mail?: unknown;
  bots?: Partial<BotDefinition>[];
  now?: string;
}

export interface Rig {
  dir: string;
  /** The workspace folder of a bot. */
  ws(botId?: string): string;
  state: { settings: Settings };
  clock: { now: Date };
  mail: FakeMail;
  quarantine: Quarantine;
  inbox: ApprovalInbox;
  outbox: HostMailOutbox;
  registry: ToolRegistry;
  audit: AuditInput[];
  requests: ApprovalRequestInput[];
  logs: string[];
  ctx(over?: Partial<ToolRunContext>, botId?: string): ToolRunContext;
  offer(botId?: string): OfferCtx;
  call(name: string, args: unknown, over?: Partial<ToolRunContext>, botId?: string): Promise<ExecutedCall>;
  /** Answers the next request that shows up in the inbox, after running `before`. */
  answer(decision: 'allow' | 'deny', before?: () => Promise<void> | void): Promise<ApprovalItem>;
  waiting(count: number): Promise<ApprovalItem[]>;
  /**
   * Resolves when nothing the app started without waiting for it is still under way: the steps in the inbox's
   * queue, what follows an answer given there (a deferred send), the count of a send, a copy to a Drafts folder.
   * For a check that something was NOT done: after this, whatever an answer leads to has happened.
   */
  quiet(): Promise<void>;
  setMail(mail: unknown): void;
  close(): Promise<void>;
}

export const FULL_GRANT = { botId: 'assistant', read: true, draft: true, organise: true, send: true, calendar: 'none' };
export const SHOP = { id: 'shop', label: 'Shop', provider: 'imap', address: 'Owner@Shop.test'.toLowerCase(), features: { organise: true, send: true, calendar: false }, grants: [FULL_GRANT] };

export async function createRig(options: RigOptions = {}): Promise<Rig> {
  // Resolved, because the workspace resolver compares real paths and a temp folder is often behind a link.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'wb-mailtools-')));
  const clock = { now: new Date(options.now ?? '2026-06-01T10:00:00') };
  const bots: BotDefinition[] = (options.bots ?? [{}]).map((over) => ({ ...defaultBot(), tools: [...defaultBot().tools, ...MAIL_TOOL_NAMES], ...over }));
  const state = { settings: Settings.parse({ bots, mail: options.mail ?? { mailboxes: [SHOP] } }) };
  const settings = (): Settings => state.settings;
  const audit: AuditInput[] = [];
  const requests: ApprovalRequestInput[] = [];
  const logs: string[] = [];
  const log = (message: string, err?: unknown): void => void logs.push(err === undefined ? message : `${message}: ${String(err)}`);
  const append = (entry: AuditInput): Promise<void> => {
    audit.push(entry);
    return Promise.resolve();
  };

  // Work the app starts without waiting for it: what follows an answer given in the inbox (a deferred send),
  // and the count of a send, which is written just after the send itself. Kept here so a test can wait for
  // exactly that work to end (`quiet`) instead of for a length of time.
  const started = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    const seen = work.then(
      () => undefined,
      () => undefined,
    );
    started.add(seen);
    void seen.then(() => started.delete(seen));
    return work;
  };
  const handlers: ((event: ApprovalResolved) => Promise<void>)[] = [];
  const tell = (item: ApprovalItem, outcome: 'approved' | 'denied'): void => {
    for (const handler of handlers) void track(handler({ type: 'approval.resolved', approvalId: item.id, botId: item.botId, kind: item.kind, payload: item.payload, payloadHash: item.payloadHash, outcome }));
  };
  const rules = createSendRules({ settings, dir: join(dir, 'approvals'), now: () => clock.now });
  const sendRules: typeof rules = { ...rules, noteSend: (request) => track(rules.noteSend(request)) };
  const inbox = new ApprovalInbox({
    dir: join(dir, 'approvals'),
    settings,
    audit: { append: (entry) => append(entry).then(() => ({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) },
    commandsContained: () => true,
    now: () => clock.now,
    onChange: () => undefined,
    sendRules,
    onQueuedApproved: (item) => tell(item, 'approved'),
    onQueuedDenied: (item) => tell(item, 'denied'),
  });
  await inbox.load();

  let ref = 0;
  const approvals: HostServices['approvals'] = {
    request: (input) => {
      requests.push(input);
      return inbox.request(input, `ref-${++ref}`);
    },
    redeem: (token, payload) => Promise.resolve(inbox.verify(token, payload)),
    cancelRun: (runId) => inbox.cancelRun(runId),
  };

  const ws = (botId = 'assistant'): string => join(dir, 'workspaces', botId);
  for (const bot of bots) await mkdir(ws(bot.id), { recursive: true });
  const policyOf = (botId: string): SandboxPolicy | null => {
    const bot = state.settings.bots.find((entry) => entry.id === botId);
    if (bot === undefined) return null;
    return SandboxPolicy.parse({
      botId,
      workspaceRoot: ws(botId),
      readablePaths: bot.extraFolders.map((folder) => folder.path),
      writablePaths: [],
      deniedPaths: [join(dir, 'approvals'), join(dir, 'mail')],
      readOnlyPaths: [],
      scratchDir: join(dir, 'scratch', botId),
      stateDir: join(dir, 'state', botId),
      network: { mode: 'off' },
      envAllowlist: [],
      limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
      preset: bot.preset,
    });
  };

  const mail = fakeMail(settings);
  const quarantine = fakeQuarantine();
  const outbox = createMailOutbox({
    dir: join(dir, 'mail'),
    settings,
    mail: mail.service,
    mime: jsonMime,
    attachments: quarantine.service,
    approvals,
    audit: { append },
    policy: { sandbox: (botId) => Promise.resolve(policyOf(botId)) },
    deferred: { on: (_kind, handler) => void handlers.push(handler) },
    notifyChanged: () => undefined,
    now: () => clock.now,
    log,
    resumeAfterMs: 0,
  });

  const registry = createToolRegistry();
  for (const spec of createMailTools({ mail: mail.service, outbox, attachments: quarantine.service })) registry.register(spec);
  const spill: SpillStore = {
    spill: () => Promise.reject(new Error('no spill in this test')),
    preview: (text) => text,
    isSpillPath: () => false,
    prune: () => Promise.resolve(),
  };
  const executor = createToolExecutor({ registry, rateLimiter: createRateLimiter(() => clock.now.getTime()), gate: createConcurrencyGate(4), spill, profile: STANDARD_PROFILE, log, settleGraceMs: 20 });

  const capabilities = { kind: 'restricted-process' as const, available: true, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' };
  const services = {
    approvals,
    audit: { append },
    runner: { capabilities: () => Promise.resolve(capabilities) },
    scheduler: { status: () => ({ available: true, onlyWhileOpen: true }) },
    attachments: quarantine.service,
    mail: mail.service,
    meter: { snapshot: () => ({ context: undefined }) },
    settings,
    now: () => clock.now,
  } as unknown as HostServices;

  // One saved state per conversation, as in the app: what a conversation has read is kept there, across its
  // turns and runs. Each starts the way the agent loop starts a new conversation: nothing read yet.
  const conversations = new Map<string, ReturnType<typeof memoryTurnStateHandle>>();
  const conversation = (sessionId: string): ReturnType<typeof memoryTurnStateHandle> => {
    let handle = conversations.get(sessionId);
    if (handle === undefined) {
      handle = memoryTurnStateHandle();
      handle.update((turn) => void (turn.takenIn = { other: false, mailFrom: [] }));
      conversations.set(sessionId, handle);
    }
    return handle;
  };

  const ctx = (over: Partial<ToolRunContext> = {}, botId = 'assistant'): ToolRunContext => {
    const bot = state.settings.bots.find((entry) => entry.id === botId) as BotDefinition;
    const policy = policyOf(botId) as SandboxPolicy;
    return {
      botId,
      bot,
      runId: 'run-1',
      taskId: 'task-1',
      sessionId: 's1',
      turnId: 'turn-1',
      depth: 0,
      runKind: 'chat',
      unattended: false,
      signal: new AbortController().signal,
      policy,
      workspace: createWorkspaceAccess(policy),
      services,
      turnState: conversation(over.sessionId ?? 's1'),
      noteSecret: () => undefined,
      emit: () => undefined,
      ...over,
    } as unknown as ToolRunContext;
  };

  /** Waits for the list to hold that many. The limit is for a failure: it returns the moment the list does. */
  const waiting = async (count: number): Promise<ApprovalItem[]> => {
    for (const deadline = Date.now() + WAIT_MS; ; ) {
      const items = inbox.list();
      if (items.length === count) return items;
      if (Date.now() > deadline) throw new Error(`expected ${count} waiting, have ${items.length}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  // Each of these can start another (an answer starts a send, a send starts a count), so it goes round until a
  // whole round finds nothing left.
  const quiet = async (): Promise<void> => {
    for (;;) {
      await inbox.settled();
      await Promise.all([...started]);
      await outbox.idle();
      await inbox.settled();
      if (started.size === 0) return;
    }
  };

  let n = 0;
  return {
    dir,
    ws,
    state,
    clock,
    mail,
    quarantine,
    inbox,
    outbox,
    registry,
    audit,
    requests,
    logs,
    ctx,
    offer: (botId = 'assistant') => {
      const bot = state.settings.bots.find((entry) => entry.id === botId) as BotDefinition;
      return { bot, runKind: 'chat', depth: 0, chatOnly: false, unattended: false, capabilities, configured: configuredFor(bot, services) };
    },
    call: (name, args, over = {}, botId = 'assistant') => {
      n += 1;
      return executor.execute({ id: `call-${n}`, name, args, argsText: JSON.stringify(args), index: 0 }, ctx(over, botId));
    },
    async answer(decision, before) {
      let item: ApprovalItem | undefined;
      for (const deadline = Date.now() + WAIT_MS; item === undefined && Date.now() <= deadline; ) {
        item = inbox.list().at(-1);
        if (item === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (item === undefined) throw new Error('nothing was asked');
      await before?.();
      await inbox.decide(item.id, { decision });
      return item;
    },
    waiting,
    setMail(next) {
      state.settings = Settings.parse({ ...state.settings, mail: next });
    },
    quiet,
    async close() {
      // The count of a send is written just after the send itself; let that finish before the folder goes.
      await quiet();
      outbox.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Waits for what a promise chain that was started without being awaited (a deferred send) leads to. The limit
 * is for a failure, not a delay: it returns the moment the state is there.
 */
export async function settle(until: () => boolean, what = 'the expected state'): Promise<void> {
  for (const deadline = Date.now() + WAIT_MS; ; ) {
    if (until()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
