/**
 * Tests of modules that the phase 1c builders own, written with the
 * placeholders so that the contract was proven before the builders started.
 *
 * THE BUILDER WHO OWNS A MODULE MAY EDIT OR DELETE ITS BLOCK HERE. A block
 * marked "inert" asserts that an unbuilt part refuses rather than pretends;
 * it is expected to be deleted when the part becomes real and its own test
 * file takes over. Blocks marked "real" pin behaviour that already exists
 * and must keep holding.
 */
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAttachmentService } from '../../src/agent-host/attachments/service';
import { databaseHandler } from '../../src/agent-host/connectors/db/index';
import { httpApiHandler } from '../../src/agent-host/connectors/http/index';
import { importOpenApi } from '../../src/agent-host/connectors/openapi/index';
import { createConnectorService } from '../../src/agent-host/connectors/service';
import { createTunnelOpener } from '../../src/agent-host/connectors/tunnel/index';
import type { ConnectorDeps } from '../../src/agent-host/connectors/types';
import { toolImageKey } from '../../src/agent-host/contracts';
import type { ToolImageRef } from '../../src/agent-host/contracts';
import { startAgentHost } from '../../src/agent-host/index';
import { createGmailConnector } from '../../src/agent-host/mail/connectors/gmail';
import { createGraphConnector } from '../../src/agent-host/mail/connectors/graph';
import { createImapSmtpConnector } from '../../src/agent-host/mail/connectors/imapSmtp';
import { mimeCodec } from '../../src/agent-host/mail/mime/index';
import { createMailOutbox } from '../../src/agent-host/mail/outbox';
import { createMailService } from '../../src/agent-host/mail/service';
import { createMailTools } from '../../src/agent-host/mail/tools/index';
import { MainLink } from '../../src/agent-host/mainLink';
import type { ClientPort, ParentPortLike } from '../../src/agent-host/mainLink';
import { createScheduler } from '../../src/agent-host/scheduler/engine';
import { openSchedulerStore } from '../../src/agent-host/scheduler/store';
import { openSqlite } from '../../src/agent-host/storage/sqlite';
import { configuredFor, NOTHING_CONFIGURED } from '../../src/agent-host/tools/offer';
import { createToolRegistry } from '../../src/agent-host/tools/registry';
import { createSendRules } from '../../src/main/approvals/sendRules';
import { createOAuthService } from '../../src/main/oauth/oauthService';
import { ParserSupervisor } from '../../src/main/parser/parserSupervisor';
import { REAL_TIMERS } from '../../src/providers/types';
import { APPROVAL_DESCRIBERS } from '../../src/renderer/src/features/approvals/describers';
import { actionFields, describeApproval } from '../../src/renderer/src/features/approvals/describe';
import { TOOL_COPY, TOOL_ORDER, TOOLS_NOT_BUILT, toggleToolName } from '../../src/renderer/src/features/bots/botCopy';
import { describeTrigger, fromTrigger, isTimed } from '../../src/renderer/src/features/routines/schedule';
import { ApprovalKind, ApprovalRequestInput, DEFERRED_KINDS } from '../../src/shared/approvals';
import { defaultBot } from '../../src/shared/bots';
import { HostControlRequest, HostRpcCall, HostToMainSchema, SecretResolveRequest } from '../../src/shared/ipc';
import type { MailboxConfig } from '../../src/shared/mail';
import { Routine, RoutineEvent, RoutineTrigger } from '../../src/shared/routines';
import { Settings } from '../../src/shared/settings';
import { BUILTIN_TOOL_NAMES } from '../../src/shared/tools';
import { createLoopHarness, fakeTool } from '../fixtures/loopHarness';
import type { AgentHost } from '../../src/agent-host/index';
import { removeTempDirAsync } from '../fixtures/platform';
import { until } from '../fixtures/waits';

const log = (): void => undefined;
const SHA = 'a'.repeat(64);
const never = new AbortController().signal;

const MAILBOX = {
  id: 'shop',
  label: 'Shop',
  provider: 'imap',
  address: 'shop@example.test',
  imap: { host: 'imap.example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'shop@example.test' },
  grants: [{ botId: 'assistant', read: true, draft: true }],
};
const SETTINGS = Settings.parse({ mail: { mailboxes: [MAILBOX] } });
const mailbox = SETTINGS.mail.mailboxes[0] as MailboxConfig;

// ---------------------------------------------------------------------------
// real: contracts that already hold
// ---------------------------------------------------------------------------

describe('real: the host protocol for mail, connectors, the parser and pictures (contract)', () => {
  it('accepts the new secret scopes and nothing wider', () => {
    const base = { type: 'secret.resolve', requestId: 'r1' };
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'mailbox', mailboxId: 'shop', use: 'sync' }).success).toBe(true);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'mailbox', mailboxId: 'shop', botId: 'clerk', use: 'send' }).success).toBe(true);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'connector', connectorId: 'crm', botId: 'clerk' }).success).toBe(true);
    // A use that does not exist, a connector with no bot, an id that could be a path.
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'mailbox', mailboxId: 'shop', use: 'everything' }).success).toBe(false);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'mailbox', mailboxId: '../vault', use: 'sync' }).success).toBe(false);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'connector', connectorId: 'crm' }).success).toBe(false);
    expect(SecretResolveRequest.safeParse({ ...base, scope: 'oauthclient', key: 'google' }).success).toBe(false);
  });

  it('accepts a parser job and a picture only by hash, and mail events only in their shape', () => {
    expect(HostControlRequest.safeParse({ type: 'parser.run', requestId: 'r', job: { mode: 'extract', sha256: SHA, declaredName: 'a.pdf' } }).success).toBe(true);
    expect(HostControlRequest.safeParse({ type: 'parser.run', requestId: 'r', job: { mode: 'extract', path: '/etc/passwd', declaredName: 'a.pdf' } }).success).toBe(false);
    expect(HostControlRequest.safeParse({ type: 'image.prepare', requestId: 'r', sha256: SHA, maxEdge: 1568, maxBytes: 4_000_000 }).success).toBe(true);
    expect(HostControlRequest.safeParse({ type: 'image.prepare', requestId: 'r', sha256: 'x', maxEdge: 1568, maxBytes: 4_000_000 }).success).toBe(false);
    expect(HostControlRequest.safeParse({ type: 'image.prepare', requestId: 'r', sha256: SHA, maxEdge: 100_000, maxBytes: 4_000_000 }).success).toBe(false);
    const status = { mailboxId: 'shop', state: 'ok', messages: 3, withheld: 1 };
    expect(HostToMainSchema.safeParse({ type: 'event', event: 'mail.status', statuses: [status] }).success).toBe(true);
    expect(HostToMainSchema.safeParse({ type: 'event', event: 'mail.status', statuses: [{ ...status, state: 'hacked' }] }).success).toBe(false);
    expect(HostToMainSchema.safeParse({ type: 'event', event: 'mail.changed', mailboxId: 'shop' }).success).toBe(true);
    expect(HostToMainSchema.safeParse({ type: 'event', event: 'mail.changed', mailboxId: 'Shop!' }).success).toBe(false);
    // The host cannot tell main that something was approved: that message only ever travels the other way.
    expect(HostToMainSchema.safeParse({ type: 'approval.resolved', approvalId: 'a', botId: 'assistant', kind: 'mail-send', payload: {}, payloadHash: SHA, outcome: 'approved' }).success).toBe(false);
  });

  it('accepts each new call main may make of the host, and refuses a malformed one', () => {
    const calls = [
      { method: 'mail.status' },
      { method: 'mail.verifyImap', mailbox, secret: 'app-password' },
      { method: 'mail.syncNow', mailboxId: 'shop' },
      { method: 'mail.purge', mailboxId: 'shop' },
      { method: 'mail.forget', mailboxId: 'shop', purge: true },
      { method: 'mail.listMessages', query: { mailboxId: 'shop', limit: 20 } },
      { method: 'mail.readMessage', mailboxId: 'shop', messageId: 'm1' },
      { method: 'mail.listDrafts' },
      { method: 'mail.saveDraft', edit: { mailboxId: 'shop', to: ['a@x.test'], subject: 's', text: 't' } },
      { method: 'mail.discardDraft', id: 'd1' },
      { method: 'mail.requestSend', draftId: 'd1' },
      { method: 'mail.previewAttachment', mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1' },
      { method: 'mail.releaseAttachment', mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1', botId: 'assistant' },
      { method: 'attachments.previewWorkspaceFile', botId: 'assistant', path: 'a.pdf' },
      { method: 'connectors.importOpenApi', text: 'openapi: 3.0.0' },
      { method: 'connectors.testCall', req: { connectorId: 'crm', botId: 'assistant', tool: 'crm__list', args: {} } },
      { method: 'connectors.verify', connectorId: 'crm', botId: 'assistant' },
      { method: 'connectors.dbSchema', connectorId: 'books', botId: 'assistant' },
      { method: 'connectors.probeHostKey', host: 'ssh.example.test', port: 22 },
      { method: 'providers.contextFixOffer', model: 'ollama/qwen3:8b' },
      { method: 'providers.applyContextFix', model: 'ollama/qwen3:8b' },
    ];
    for (const call of calls) expect(HostRpcCall.safeParse(call).success, call.method).toBe(true);
    expect(HostRpcCall.safeParse({ method: 'mail.verifyImap', mailbox, secret: '' }).success).toBe(false);
    expect(HostRpcCall.safeParse({ method: 'mail.forget', mailboxId: 'shop' }).success).toBe(false);
    expect(HostRpcCall.safeParse({ method: 'mail.readSecret', mailboxId: 'shop' }).success).toBe(false);
    expect(HostRpcCall.safeParse({ method: 'connectors.probeHostKey', host: 'a b', port: 22 }).success).toBe(false);
  });

  it('has a kind for each new request, and carries the two that are done later by name', () => {
    for (const kind of ['mail-send', 'mail-change', 'calendar-event', 'connector-call', 'db-statement']) expect(ApprovalKind.options).toContain(kind);
    expect([...DEFERRED_KINDS]).toEqual(['mail-send', 'calendar-event']);
    const parsed = ApprovalRequestInput.parse({
      runId: 'r',
      taskId: 't',
      botId: 'assistant',
      kind: 'mail-send',
      action: 'send',
      ruleKey: 'mail:send:shop',
      summary: 'Send',
      payload: {},
      reason: '',
      unattended: true,
      alwaysAllowOffered: false,
      facts: { mail: { replyInThread: true, autoSubmittedThread: false }, hasAttendees: false, approved: true },
    });
    // There is no fact a request can carry that says it was approved.
    expect(parsed.facts).toEqual({ mail: { replyInThread: true, autoSubmittedThread: false }, hasAttendees: false });
  });
});

class Port implements ParentPortLike {
  sent: Record<string, unknown>[] = [];
  private listener: ((event: { data: unknown; ports: ClientPort[] }) => void) | null = null;
  on(_event: 'message', listener: (event: { data: unknown; ports: ClientPort[] }) => void): void {
    this.listener = listener;
  }
  postMessage(message: unknown): void {
    this.sent.push(message as Record<string, unknown>);
  }
  deliver(data: unknown): void {
    this.listener?.({ data, ports: [] });
  }
  last(type: string): Record<string, unknown> {
    const found = [...this.sent].reverse().find((m) => m.type === type);
    if (found === undefined) throw new Error(`nothing of type ${type} was sent`);
    return found;
  }
}

describe('real: the host side of the control channel (contract)', () => {
  const link = (port: Port, resolved: unknown[] = []): MainLink => {
    const l = new MainLink(
      port,
      { onInit: () => undefined, onSettingsChanged: () => undefined, onClientPort: () => undefined, onRpc: () => Promise.resolve(null), onApprovalResolved: (event) => resolved.push(event) },
      { controlTimeoutMs: 40 },
    );
    l.start();
    return l;
  };

  it('asks for a mailbox credential by mailbox, bot and use, and reads the answer as a credential or a reason', async () => {
    const port = new Port();
    const l = link(port);
    const asked = l.resolveMailboxSecret('shop', 'clerk', 'send');
    const request = port.last('secret.resolve');
    expect(request).toMatchObject({ scope: 'mailbox', mailboxId: 'shop', botId: 'clerk', use: 'send' });
    port.deliver({ type: 'secret.resolved', requestId: request.requestId, value: JSON.stringify({ kind: 'oauth', accessToken: 'at', expiresAt: '2026-01-01T00:00:00Z', refreshToken: 'must-not-pass' }) });
    expect(await asked).toEqual({ ok: true, value: { kind: 'oauth', accessToken: 'at', expiresAt: '2026-01-01T00:00:00Z' } });

    // Nothing is said about a stand-in unless one is asked for: main then decides what may leave as it is.
    expect('via' in request).toBe(false);
    void l.resolveMailboxSecret('shop', 'clerk', 'contacts-read', undefined, { via: 'broker' });
    expect(port.last('secret.resolve')).toMatchObject({ use: 'contacts-read', via: 'broker' });
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: null, reason: 'not-granted' });

    const sync = l.resolveMailboxSecret('shop', undefined, 'sync');
    expect('botId' in port.last('secret.resolve')).toBe(false);
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: null, reason: 'needs-sign-in' });
    expect(await sync).toEqual({ ok: false, reason: 'needs-sign-in' });

    const odd = l.resolveMailboxSecret('shop', undefined, 'sync');
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: null, reason: 'because I said so' });
    expect(await odd).toEqual({ ok: false, reason: 'unknown' });

    const garbage = l.resolveConnectorSecret('crm', 'clerk');
    expect(port.last('secret.resolve')).toMatchObject({ scope: 'connector', connectorId: 'crm', botId: 'clerk' });
    port.deliver({ type: 'secret.resolved', requestId: port.last('secret.resolve').requestId, value: 'not json' });
    expect(await garbage).toEqual({ ok: false, reason: 'unknown' });

    // No answer at all is no credential.
    expect(await l.resolveConnectorSecret('crm', 'clerk')).toEqual({ ok: false, reason: 'unknown' });
  });

  it('never rejects for the parser or the image worker: no answer is that file\'s failure', async () => {
    const port = new Port();
    const l = link(port);
    const parsed = l.runParser({ mode: 'sniff', sha256: SHA, declaredName: 'a.pdf' });
    const request = port.last('parser.run');
    expect(request.job).toEqual({ mode: 'sniff', sha256: SHA, declaredName: 'a.pdf' });
    port.deliver({ type: 'parser.done', requestId: request.requestId, reply: { ok: false, reason: 'macro', message: 'This file contains macros.' } });
    expect(await parsed).toEqual({ ok: false, reason: 'macro', message: 'This file contains macros.' });

    const image = l.prepareImage(SHA, { maxEdge: 1568, maxBytes: 4_000_000 });
    port.deliver({ type: 'image.prepared', requestId: port.last('image.prepare').requestId, result: { ok: true, mediaType: 'image/svg+xml', dataBase64: 'x', width: 1, height: 1 } });
    // A media type the app does not send to models is not accepted as a prepared picture.
    expect(await image).toEqual({ ok: false, reason: 'failed' });
    const good = l.prepareImage(SHA, { maxEdge: 1568, maxBytes: 4_000_000 });
    port.deliver({ type: 'image.prepared', requestId: port.last('image.prepare').requestId, result: { ok: true, mediaType: 'image/jpeg', dataBase64: 'aGk=', width: 10, height: 8 } });
    expect(await good).toEqual({ ok: true, mediaType: 'image/jpeg', dataBase64: 'aGk=', width: 10, height: 8 });
  });

  it('hands on a well-formed "the owner answered" notice and drops a malformed one', () => {
    const port = new Port();
    const resolved: unknown[] = [];
    link(port, resolved);
    const notice = { type: 'approval.resolved', approvalId: 'ap-1', botId: 'assistant', kind: 'mail-send', payload: { to: ['a@x.test'] }, payloadHash: SHA, outcome: 'approved' };
    port.deliver(notice);
    port.deliver({ ...notice, outcome: 'approved-for-everything' });
    port.deliver({ ...notice, payloadHash: 'short' });
    port.deliver({ ...notice, botId: 'Bad Bot' });
    expect(resolved).toEqual([notice]);
  });
});

describe('real: what is set up for a bot decides what it is offered (contract)', () => {
  const services = (settings: Settings, documents = true) => ({
    scheduler: { status: () => ({ available: true, onlyWhileOpen: true as const }) } as never,
    settings: () => settings,
    attachments: { available: () => documents } as never,
  });

  it('reads mail access from the grants, connectors from the bot\'s allowlist, and documents from the parser', () => {
    const settings = Settings.parse({
      bots: [{ ...defaultBot(), tools: ['read_file', 'crm__list'] }],
      mail: { mailboxes: [MAILBOX] },
      connectors: [
        { kind: 'http-api', id: 'crm', name: 'CRM', baseUrl: 'https://crm.example', operations: [{ name: 'list', description: '', method: 'GET', path: '/', access: 'read' }] },
        { kind: 'database', id: 'books', name: 'Books', engine: 'sqlite', file: '/x.sqlite' },
      ],
    });
    const bot = settings.bots[0] ?? defaultBot();
    expect(configuredFor(bot, services(settings))).toEqual({
      memory: true,
      scheduler: true,
      mail: { read: true, draft: true, organise: false, send: false, calendar: 'none', contacts: 'none' },
      documents: true,
      connectors: ['crm'],
      // Nothing of phase 2 is set up here; what is, is pinned in placeholders2.test.ts.
      search: false,
      browser: false,
      skills: false,
      mcp: [],
      fleet: false,
      // Nothing of phase 3 either: no coding program is switched on and there is no desktop to reach.
      engines: [],
      desktop: false,
    });
    expect(configuredFor(bot, services(settings, false)).documents).toBe(false);
  });

  it('offers nothing extra when a service cannot answer', () => {
    const broken = {
      scheduler: { status: () => { throw new Error('down'); } } as never,
      settings: () => { throw new Error('not ready'); },
      attachments: { available: () => { throw new Error('down'); } } as never,
    };
    expect(configuredFor({ ...defaultBot(), memoryScope: 'none' }, broken)).toEqual(NOTHING_CONFIGURED);
  });
});

describe('real: pictures from tools travel by reference (P-099, P-100, P-101; loop contract)', () => {
  const ref = (n: number): ToolImageRef => ({ sha256: String(n).repeat(64).slice(0, 64), mediaType: 'image/png' });

  it('stores only the reference, loads the newest pictures through the hook, and hands them to the request renderer', async () => {
    const asked: ToolImageRef[][] = [];
    const rendered: (ReadonlyMap<string, unknown> | undefined)[] = [];
    const h = createLoopHarness({
      tools: [fakeTool('look', 'read')],
      handlers: { look: (call) => ({ images: [ref((call.args as { n: number }).n)] }) },
      script: [{ calls: [{ name: 'look', args: { n: 1 } }] }, { calls: [{ name: 'look', args: { n: 2 } }] }, { text: 'Done.' }],
    });
    const inner = h.deps.context.renderRequest;
    h.deps.context.renderRequest = (input) => {
      rendered.push(input.toolImages === undefined ? undefined : new Map(input.toolImages));
      return inner(input);
    };
    h.deps.extras = {
      ...h.deps.extras,
      resolveToolImages: (refs, owner) => {
        asked.push(refs);
        expect(owner).toEqual({ botId: 'assistant', sessionId: 'session-1' });
        // The second picture cannot be loaded: it is simply absent.
        return Promise.resolve(new Map(refs.filter((r) => r.sha256 === ref(1).sha256).map((r) => [toolImageKey(r), { mediaType: r.mediaType, data: 'cGl4ZWxz' }])));
      },
    };
    await h.run();

    const records = h.recordsOf().filter((record) => record.kind === 'tool');
    expect(records.map((record) => (record.kind === 'tool' ? record.images : undefined))).toEqual([[ref(1)], [ref(2)]]);
    // The transcript holds no picture data.
    expect(JSON.stringify(h.recordsOf())).not.toContain('cGl4ZWxz');
    // Asked once per picture that was not loaded yet, never before a tool produced one.
    expect(asked[0]).toEqual([ref(1)]);
    expect(asked.flat().filter((r) => r.sha256 === ref(1).sha256)).toHaveLength(1);
    expect(rendered[0]).toBeUndefined();
    const last = rendered.at(-1);
    expect([...(last?.keys() ?? [])]).toEqual([toolImageKey(ref(1))]);
    expect(last?.get(toolImageKey(ref(1)))).toEqual({ mediaType: 'image/png', data: 'cGl4ZWxz' });
  });

  it('sends the request that carries a tool\'s picture with thinking off (P-088)', async () => {
    const h = createLoopHarness({
      tools: [fakeTool('look', 'read')],
      handlers: { look: () => ({ images: [ref(1)] }) },
      script: [{ calls: [{ name: 'look', args: {} }] }, { text: 'Done.' }],
    });
    h.deps.extras = {
      ...h.deps.extras,
      resolveToolImages: (refs) => Promise.resolve(new Map(refs.map((r) => [toolImageKey(r), { mediaType: r.mediaType, data: 'cGl4ZWxz' }]))),
    };
    await h.run();
    expect(h.requests).toHaveLength(2);
    // Before the picture arrived the owner's switch stood; the request that shows the picture goes out without thinking.
    expect(h.requests[0]?.req.thinking).toBeUndefined();
    expect(h.requests[1]?.req.thinking).toBe('off');
  });

  it('names a picture by hash or by path, and the two never collide', () => {
    expect(toolImageKey({ sha256: SHA, mediaType: 'image/png' })).toBe(`sha256:${SHA}`);
    expect(toolImageKey({ path: '/w/a.png', mediaType: 'image/png' })).toBe('path:/w/a.png');
    expect(toolImageKey({ path: SHA, mediaType: 'image/png' })).not.toBe(toolImageKey({ sha256: SHA, mediaType: 'image/png' }));
  });

  it('goes on without pictures when the hook fails', async () => {
    const h = createLoopHarness({
      tools: [fakeTool('look', 'read')],
      handlers: { look: () => ({ images: [ref(3)] }) },
      script: [{ calls: [{ name: 'look', args: {} }] }, { text: 'Done anyway.' }],
    });
    h.deps.extras = { ...h.deps.extras, resolveToolImages: () => Promise.reject(new Error('image worker gone')) };
    const result = await h.run();
    expect(result.outcome).toBe('done');
    expect(result.finalText).toBe('Done anyway.');
  });
});

describe('real: a routine started by mail has no clock time (scheduler and page contract)', () => {
  const MAIL_TRIGGER = RoutineTrigger.parse({ kind: 'mail', mailboxId: 'shop', match: { from: 'orders@supplier.test', hasAttachment: true } });
  const routine = (over: Record<string, unknown> = {}): Routine =>
    Routine.parse({ id: 'inv', botId: 'assistant', name: 'Sort invoices', enabled: true, trigger: MAIL_TRIGGER, prompt: 'File the attached invoice in the right folder for its month.', ...over });

  it('validates the trigger: a mailbox id, bounded match fields, and trusted senders as lower-case addresses', () => {
    expect(RoutineTrigger.safeParse({ kind: 'mail', mailboxId: 'shop', match: {} }).success).toBe(true);
    expect(RoutineTrigger.safeParse({ kind: 'mail', mailboxId: '../x', match: {} }).success).toBe(false);
    expect(RoutineTrigger.safeParse({ kind: 'mail', mailboxId: 'shop', match: { subjectContains: 'x'.repeat(201) } }).success).toBe(false);
    expect(RoutineTrigger.safeParse({ kind: 'mail', mailboxId: 'shop', match: {}, trusted: { senders: ['owner@example.test'], tools: ['write_file'] } }).success).toBe(true);
    expect(RoutineTrigger.safeParse({ kind: 'mail', mailboxId: 'shop', match: {}, trusted: { senders: [], tools: [] } }).success).toBe(false);
    expect(RoutineTrigger.safeParse({ kind: 'mail', mailboxId: 'shop', match: {}, trusted: { senders: ['Owner@Example.test'], tools: [] } }).success).toBe(false);
    expect(RoutineTrigger.safeParse({ kind: 'mail', mailboxId: 'shop', match: {}, trusted: { senders: ['Owner <owner@example.test>'], tools: [] } }).success).toBe(false);
    expect(RoutineEvent.safeParse({ key: 'shop:m1', label: 'Invoice 42', promptBlock: 'x'.repeat(20_001) }).success).toBe(false);
  });

  it('is saved without a next time, is never started by a tick, and stays switched on after a run by hand', async () => {
    const clock = { t: Date.parse('2026-03-01T08:00:00.000Z') };
    const started: string[] = [];
    const scheduler = createScheduler({
      store: openSchedulerStore(openSqlite(':memory:')),
      now: () => new Date(clock.t),
      timers: REAL_TIMERS,
      tickMs: 3_600_000,
      runRoutine: (r) => (started.push(r.id), Promise.resolve({ status: 'success' as const, summary: 'Filed.' })),
      notify: () => undefined,
      enabled: () => true,
    });
    await scheduler.save(routine());
    expect(scheduler.status()).toEqual({ available: true, onlyWhileOpen: true });
    for (let day = 0; day < 3; day += 1) {
      clock.t += 86_400_000;
      await scheduler.tick();
    }
    expect(started).toEqual([]);
    expect(await scheduler.history('inv', 10)).toEqual([]);

    expect(await scheduler.runNow('inv')).toMatchObject({ started: true });
    await until(async () => (await scheduler.history('inv', 1))[0]?.status === 'success', 'the run to be recorded as done');
    expect(started).toEqual(['inv']);
    // Unlike a one-off task, it is not switched off by having run.
    expect((await scheduler.list())[0]).toMatchObject({ id: 'inv', enabled: true, trigger: { kind: 'mail' } });
    await scheduler.stop();
  });

  it('is described to the owner in words, and the timed form leaves it alone', () => {
    expect(isTimed(MAIL_TRIGGER)).toBe(false);
    expect(isTimed({ kind: 'once', at: '2026-03-01T08:00:00.000Z' })).toBe(true);
    expect(describeTrigger(MAIL_TRIGGER, 'UTC')).toBe('When a message from orders@supplier.test, with an attachment arrives in the mailbox shop.');
    expect(describeTrigger(RoutineTrigger.parse({ kind: 'mail', mailboxId: 'shop', match: {} }), 'UTC')).toBe('When any new message arrives in the mailbox shop.');
    expect(describeTrigger(RoutineTrigger.parse({ kind: 'mail', mailboxId: 'shop', match: {}, trusted: { senders: ['owner@example.test'], tools: [] } }), 'UTC')).toContain('one trusted sender');
    expect(fromTrigger(MAIL_TRIGGER)).toMatchObject({ kind: 'mail', mail: { mailboxId: 'shop', from: 'orders@supplier.test', hasAttachment: true, trustedOn: false } });
  });
});

describe('real: the page (contract)', () => {
  it('has words for every built-in tool, lists only the ones that work, and keeps tool names it has no box for', () => {
    for (const name of BUILTIN_TOOL_NAMES) {
      expect(TOOL_COPY[name].label.length, name).toBeGreaterThan(3);
      expect(TOOL_COPY[name].label).not.toContain('_');
    }
    expect([...TOOL_ORDER, ...TOOLS_NOT_BUILT].sort()).toEqual([...BUILTIN_TOOL_NAMES].sort());
    const tools = ['read_file', 'crm__list_customers', 'books__query', 'web_fetch'];
    expect(toggleToolName(tools, 'web_fetch', false)).toEqual(['read_file', 'crm__list_customers', 'books__query']);
    expect(toggleToolName(tools, 'notes', true)).toEqual([...tools, 'notes']);
    expect(toggleToolName(tools, 'read_file', true)).toEqual(['crm__list_customers', 'books__query', 'web_fetch', 'read_file']);
    expect(tools).toEqual(['read_file', 'crm__list_customers', 'books__query', 'web_fetch']);
  });

  it('has a describer for every new kind of request, and falls back to the complete payload when one has nothing to say', () => {
    expect(Object.keys(APPROVAL_DESCRIBERS).sort()).toEqual(['browser', 'calendar-event', 'connector-call', 'db-statement', 'desktop', 'engine-run', 'mail-change', 'mail-send', 'mcp-call']);
    expect(describeApproval({ kind: 'command', payload: {} })).toBeNull();
    // Not a complete message, so the mail describer has nothing to say and the payload is listed as stored.
    expect(describeApproval({ kind: 'mail-send', payload: { to: ['a@x.test'] } })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// inert: parts that are not built yet refuse rather than pretend
// ---------------------------------------------------------------------------

describe('approval wording for the new kinds (the mail kinds are real, test/unit/mailTools/mailPage.test.ts; the rest: google-microsoft, connectors-api, connectors-db-tunnel builders)', () => {
  it('a describer with nothing to say about a payload (a placeholder, or a real one shown something it does not know) leaves every field to be listed as stored', () => {
    for (const kind of Object.keys(APPROVAL_DESCRIBERS) as (keyof typeof APPROVAL_DESCRIBERS)[]) {
      const described = describeApproval({ kind, payload: { anything: 'x' } });
      // A real describer answers null for a payload that is not its own; a placeholder gives a title and no lines.
      if (described !== null) {
        expect(described.lines, kind).toEqual([]);
        expect(described.title.length).toBeGreaterThan(5);
      }
      expect(actionFields({ kind, payload: { anything: 'x' } }), kind).toBeNull();
    }
    expect(describeApproval({ kind: 'mail-send', payload: { anything: 'x' } })).toBeNull();
    expect(describeApproval({ kind: 'mail-change', payload: { anything: 'x' } })).toBeNull();
  });
});

describe('sign-in (google-microsoft builder; the flow itself is covered in test/unit/oauth)', () => {
  const opened: string[] = [];
  const fetched: string[] = [];
  const service = (settings: Settings) =>
    createOAuthService({
      settings: () => settings,
      vault: {} as never,
      openExternal: (url) => (opened.push(url), Promise.resolve()),
      fetch: ((input: unknown) => (fetched.push(String(input)), Promise.reject(new Error('no network in a placeholder')))) as never,
      now: () => new Date(),
      audit: { append: () => Promise.resolve() },
    });
  const features = { organise: false, send: false, calendar: false };

  it('real: reads the owner\'s app registration and the documented endpoints into a flow configuration', () => {
    const s = service(Settings.parse({ integrations: { oauth: { google: { clientId: 'g-id' }, microsoft: { clientId: 'm-id', tenant: 'contoso.example' } } } }));
    expect(s.configFor('google', features)).toMatchObject({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', clientId: 'g-id' });
    expect(s.configFor('microsoft', features)).toMatchObject({
      authUrl: 'https://login.microsoftonline.com/contoso.example/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/contoso.example/oauth2/v2.0/token',
      clientId: 'm-id',
    });
    expect(service(Settings.parse({})).configFor('google', features)).toBeNull();
    expect(service(Settings.parse({})).configFor('microsoft', features)).toBeNull();
  });
});

describe('the mail service, the outbox and the mail tools (built: see test/unit/mailStore and test/unit/mailTools)', () => {
  const attachments = createAttachmentService({ dir: '/nonexistent', link: { runParser: () => Promise.reject(new Error('must not run')) }, estimateTokens: () => 0, settings: () => SETTINGS, log });
  const statuses: unknown[] = [];
  const mail = createMailService({
    dir: '/nonexistent',
    settings: () => SETTINGS,
    connectors: { gmail: createGmailConnector, microsoft: createGraphConnector, imap: createImapSmtpConnector },
    mime: mimeCodec,
    attachments,
    resolveCredential: () => Promise.reject(new Error('must not be asked')),
    oneShot: () => Promise.reject(new Error('must not be called')),
    routines: { list: () => Promise.resolve([]), fireEvent: () => Promise.reject(new Error('must not fire')) },
    audit: { append: () => Promise.resolve() },
    estimateTokens: () => 0,
    notify: { status: (s) => statuses.push(s), changed: () => undefined },
    now: () => new Date(),
    log,
  });

  // The mail service itself is built: its tests are in test/unit/mailStore/. It is made here only because the outbox needs one.

  // The outbox, the send rules and the mail tools are built too: their tests are in test/unit/mailTools/. What is held
  // here is the failure mode the placeholder stood for: when drafts cannot be kept, nothing is saved and nothing is sent.
  it('real: an outbox whose drafts file cannot be opened has no drafts, saves none and sends nothing', async () => {
    const handlers: string[] = [];
    const outbox = createMailOutbox({
      dir: '/nonexistent',
      settings: () => SETTINGS,
      mail,
      mime: mimeCodec,
      attachments,
      approvals: { request: () => Promise.reject(new Error('must not ask')), redeem: () => Promise.resolve(false), cancelRun: () => undefined },
      audit: { append: () => Promise.resolve() },
      policy: { sandbox: () => Promise.resolve(null) },
      deferred: { on: (kind) => void handlers.push(kind) },
      notifyChanged: () => undefined,
      now: () => new Date(),
      log,
      openDb: () => {
        throw new Error('the disk is read-only');
      },
      resumeAfterMs: 0,
    });
    expect(handlers).toEqual(['mail-send']);
    expect(await outbox.list()).toEqual([]);
    expect(await outbox.get('d1')).toBeNull();
    await expect(outbox.save({ mailboxId: 'shop', to: ['a@x.test'], cc: [], bcc: [], subject: 's', text: 't' }, 'owner')).rejects.toThrow('nothing was saved or sent');
    await expect(outbox.payloadFor('d1')).rejects.toThrow();
    expect(await outbox.send('d1', never)).toMatchObject({ ok: false });
    expect(await outbox.requestSendAsOwner('d1')).toMatchObject({ state: 'refused' });
    expect(await outbox.release({ mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1' }, 'assistant')).toMatchObject({ ok: false });
    expect(await outbox.isReleased(SHA, 'assistant')).toBe(false);
    expect(createMailTools({ mail, outbox, attachments }).map((spec) => spec.name)).toEqual(['mail_search', 'mail_read', 'mail_attachment', 'mail_organise', 'mail_draft', 'mail_attach', 'mail_send']);
    outbox.close();
  });

  it('real: a request that is not a message is never let through by a send rule, and is not counted', async () => {
    const rules = createSendRules({ settings: () => Settings.parse({ mail: { mailboxes: [MAILBOX], sendRules: [{ id: 'r', botId: 'assistant', mailboxId: 'shop', replyInThread: false, recipientsKnown: false }] } }), dir: '/nonexistent', now: () => new Date() });
    const request = ApprovalRequestInput.parse({ runId: 'r', taskId: 't', botId: 'assistant', kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', summary: 's', payload: {}, reason: '', unattended: true, alwaysAllowOffered: false });
    expect(rules.evaluate(request, new Date())).toMatchObject({ allow: false });
    await rules.noteSend(request);
  });
});

describe('the parser and attachments (parser builder)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-quarantine-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('real: stores bytes in quarantine under the hash of their content, once, readable by the owner only', async () => {
    const quarantineDir = join(dir, 'attachments', 'quarantine');
    const supervisor = new ParserSupervisor({ quarantineDir, log });
    const bytes = new TextEncoder().encode('hello');
    const stored = await supervisor.putBytes(bytes);
    expect(stored).toEqual({ sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', sizeBytes: 5 });
    expect(await supervisor.putBytes(bytes)).toEqual(stored);
    expect(await readdir(quarantineDir)).toEqual([stored.sha256]);
    expect(await readFile(join(quarantineDir, stored.sha256), 'utf8')).toBe('hello');
    if (process.platform !== 'win32') expect((await stat(join(quarantineDir, stored.sha256))).mode & 0o777).toBe(0o600);
  });
});

describe('real: connectors with nothing saved for them refuse in plain words (built: test/unit/connectors, test/unit/connectorsDb)', () => {
  const deps: ConnectorDeps = { credential: () => Promise.reject(new Error('must not be asked')), tunnel: createTunnelOpener(), protectedPlaces: () => Promise.resolve(['/nowhere/protected']), settings: () => SETTINGS, now: () => new Date(), log };
  const api = { kind: 'http-api' as const, id: 'crm', name: 'CRM', enabled: true, baseUrl: 'https://crm.example', allowedHosts: [], auth: { type: 'none' as const }, operations: [{ name: 'list', description: '', method: 'GET' as const, path: '/', parameters: [], access: 'read' as const }] };
  const db = { kind: 'database' as const, id: 'books', name: 'Books', enabled: true, engine: 'sqlite' as const, file: '/x.sqlite', tls: 'verify' as const, allowWrites: false, maxRows: 200, timeoutMs: 15_000 };

  it('register their tools for no bot in particular, and contact nothing without a credential', async () => {
    const registry = createToolRegistry();
    const service = createConnectorService({ registry, handlers: [httpApiHandler, databaseHandler], deps });
    service.sync(Settings.parse({ connectors: [api, db] }));
    // The web-service half is built (test/unit/connectors): its tool is registered, and offered to no bot that was not given it.
    expect(registry.names()).toContain('crm__list');
    expect(httpApiHandler.kind).toBe('http-api');
    expect(await service.testCall({ connectorId: 'crm', botId: 'assistant', tool: 'crm__list', args: {} })).toMatchObject({ ok: false });
    expect(await service.verify('crm', 'assistant')).toMatchObject({ ok: false });
    expect(await service.dbSchema('books', 'assistant')).toMatchObject({ ok: false });
    // A port on this machine where nothing listens: no name is looked up, and the answer is a refusal, not a key.
    expect(await service.probeHostKey('127.0.0.1', 1)).toMatchObject({ ok: false });
    // A description with nothing in it imports nothing.
    expect(await service.importOpenApi('openapi: 3.0.0')).toMatchObject({ ok: false });
    expect(importOpenApi('{"openapi":"3.0.0"}')).toMatchObject({ ok: false });
  });
});

describe('real: the host answers the new calls by passing them on (composition root)', () => {
  let dir: string;
  let port: Port;
  let host: AgentHost;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-host-1c-'));
    port = new Port();
    host = startAgentHost(port);
    port.deliver({ type: 'init', userDataDir: dir, settings: { mail: { mailboxes: [MAILBOX] } }, testOverrides: { scanTargets: { subnets: [], extraHosts: [], ports: [], localPorts: [] } } });
  });
  afterEach(async () => {
    // Waited for: the host closes its databases at the end of its shutdown, and on Windows an open one cannot be deleted.
    await host.shutdown();
    await removeTempDirAsync(dir);
  });

  const rpc = async (call: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const requestId = `rpc-${port.sent.length}-${String(call.method)}`;
    port.deliver({ type: 'rpc', requestId, ...call });
    return until(() => port.sent.find((m) => m.type === 'rpc.result' && m.requestId === requestId), `an answer to ${String(call.method)}`);
  };

  it('answers every mail, attachment, connector and context-fix call from its service, which refuses what nothing is set up for', async () => {
    // The mail service is real: a mailbox nobody has signed in to is being tried, or has failed, but is never "ok".
    expect(await rpc({ method: 'mail.status' })).toMatchObject({ ok: true, value: [{ mailboxId: 'shop', state: expect.stringMatching(/^(syncing|error|needs-sign-in)$/) as string, messages: 0, withheld: 0 }] });
    expect(await rpc({ method: 'mail.listMessages', query: { mailboxId: 'shop', limit: 5 } })).toMatchObject({ ok: true, value: [] });
    expect(await rpc({ method: 'mail.readMessage', mailboxId: 'shop', messageId: 'm1' })).toMatchObject({ ok: true, value: null });
    expect(await rpc({ method: 'mail.listDrafts' })).toMatchObject({ ok: true, value: [] });
    expect(await rpc({ method: 'mail.requestSend', draftId: 'd1' })).toMatchObject({ ok: true, value: { state: 'refused' } });
    expect(await rpc({ method: 'mail.verifyImap', mailbox, secret: 'app-password-not-kept' })).toMatchObject({ ok: true, value: { ok: false } });
    expect(await rpc({ method: 'mail.forget', mailboxId: 'shop', purge: true })).toMatchObject({ ok: true, value: null });
    expect(await rpc({ method: 'mail.purge', mailboxId: 'shop' })).toMatchObject({ ok: true, value: null });
    expect(await rpc({ method: 'mail.previewAttachment', mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1' })).toMatchObject({ ok: true, value: { ok: false } });
    expect(await rpc({ method: 'mail.releaseAttachment', mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1', botId: 'assistant' })).toMatchObject({ ok: true, value: { ok: false } });
    // The outbox is real: the owner's draft is kept (it sends nothing), and a bad address is refused in plain words.
    const audited = port.sent.filter((m) => m.type === 'audit.append').length;
    const saving = rpc({ method: 'mail.saveDraft', edit: { mailboxId: 'shop', to: ['a@x.test'], subject: 's', text: 't' } });
    // The draft is recorded in the activity log, which main keeps: identifiers and a hash, never the text.
    await until(() => port.sent.filter((m) => m.type === 'audit.append').length > audited, 'the draft to be recorded in the activity log');
    const record = port.last('audit.append');
    expect(record.entry).toMatchObject({ kind: 'mail', status: 'draft-created' });
    expect(JSON.stringify(record.entry)).not.toContain('a@x.test');
    port.deliver({ type: 'audit.appended', requestId: record.requestId, seq: 1 });
    expect(await saving).toMatchObject({ ok: true, value: { mailboxId: 'shop', state: 'draft', to: ['a@x.test'] } });
    expect(await rpc({ method: 'mail.saveDraft', edit: { mailboxId: 'nosuch', to: ['a@x.test'], subject: 's', text: 't' } })).toMatchObject({ ok: false });
    expect(await rpc({ method: 'connectors.importOpenApi', text: 'openapi: 3.0.0' })).toMatchObject({ ok: true, value: { ok: false } });
    expect(await rpc({ method: 'connectors.testCall', req: { connectorId: 'crm', botId: 'assistant', tool: 'crm__list', args: {} } })).toMatchObject({ ok: true, value: { ok: false } });
    expect(await rpc({ method: 'connectors.verify', connectorId: 'crm', botId: 'assistant' })).toMatchObject({ ok: true, value: { ok: false } });
    expect(await rpc({ method: 'connectors.dbSchema', connectorId: 'books', botId: 'assistant' })).toMatchObject({ ok: true, value: { ok: false } });
    expect(await rpc({ method: 'connectors.probeHostKey', host: '127.0.0.1', port: 1 })).toMatchObject({ ok: true, value: { ok: false } });
    expect(await rpc({ method: 'providers.contextFixOffer', model: 'gone/model' })).toMatchObject({ ok: true, value: null });
    expect(await rpc({ method: 'providers.applyContextFix', model: 'gone/model' })).toMatchObject({ ok: true, value: { ok: false } });
    // The password that was sent to be checked is in nothing the host sent back.
    expect(JSON.stringify(port.sent)).not.toContain('app-password-not-kept');
  });

  it('refuses a workspace preview for a bot that has no folder, and takes an "owner answered" notice without falling over', async () => {
    const pending = rpc({ method: 'attachments.previewWorkspaceFile', botId: 'assistant', path: '../../etc/passwd' });
    // The host asks main for the bot's containment rules; there are none.
    await until(() => port.sent.some((m) => m.type === 'policy.sandbox'), 'the host to ask for the containment rules');
    port.deliver({ type: 'policy.sandbox', requestId: port.last('policy.sandbox').requestId, policy: null });
    expect(await pending).toMatchObject({ ok: true, value: { ok: false, reason: 'unavailable' } });

    port.deliver({ type: 'approval.resolved', approvalId: 'ap-1', botId: 'assistant', kind: 'mail-send', payload: {}, payloadHash: SHA, outcome: 'approved' });
    expect(await rpc({ method: 'mail.status' })).toMatchObject({ ok: true });
  });
});
