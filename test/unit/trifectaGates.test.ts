/**
 * SEC5 at its call sites. The rule itself (shared/trifecta.ts) belongs to
 * the core builder; here it is replaced by a switch, to prove that each of
 * the four places that must honour its answer does, and that a rule which
 * throws is treated as the strict answer.
 */
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import { createSendRules } from '../../src/main/approvals/sendRules';
import type { PolicyEnv } from '../../src/main/policy/protectedPaths';
import { resolveSandboxPolicy } from '../../src/main/policy/sandboxPolicy';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import { defaultBot } from '../../src/shared/bots';
import { mcpGrantKey } from '../../src/shared/mcp';
import { askedNetwork } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { removeTempDirAsync } from '../fixtures/platform';

const gate = vi.hoisted(() => ({
  value: { networkAsks: false, sendRulesOff: false, mcpReadAsks: false, gatewayWordsOnly: false },
  throws: false,
  askedFor: [] as string[],
}));
vi.mock('../../src/shared/trifecta', () => ({
  trifectaGate: (_settings: unknown, botId: string) => {
    gate.askedFor.push(botId);
    if (gate.throws) throw new Error('the rule broke');
    return gate.value;
  },
}));

const OFF = { networkAsks: false, sendRulesOff: false, mcpReadAsks: false, gatewayWordsOnly: false };
const ON = { networkAsks: true, sendRulesOff: true, mcpReadAsks: true, gatewayWordsOnly: true };
const NOW = new Date('2026-06-01T10:00:00');

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-trifecta-')));
  gate.value = OFF;
  gate.throws = false;
  gate.askedFor.length = 0;
});
/** Every inbox a test made. A test that ends with a save still under way must not have its folder removed under that save. */
const inboxes: ApprovalInbox[] = [];
afterEach(async () => {
  // Waited for by name (each inbox says when nothing is being saved), not for a length of time; the removal is
  // tried again for a write the send rules may have started by themselves.
  for (const box of inboxes.splice(0)) await box.settled();
  await removeTempDirAsync(dir);
});

describe('SEC5 call site: a bot\'s rules', () => {
  const env = (): PolicyEnv => ({ platform: process.platform, homeDir: join(dir, 'home'), documentsDir: join(dir, 'home', 'Documents'), userDataDir: join(dir, 'home', '.config', 'waivebot'), tempDir: join(dir, 'tmp'), env: {} });
  const settings = Settings.parse({ bots: [{ ...defaultBot(), network: { mode: 'allowlist', hosts: ['shop.example'] } }] });

  it('keeps the bot\'s own network setting while the gate is open, and resolves it as off when the gate closes', () => {
    expect(resolveSandboxPolicy(settings, 'assistant', env())?.network).toEqual({ mode: 'allowlist', hosts: ['shop.example'] });
    gate.value = { ...OFF, networkAsks: true };
    const held = resolveSandboxPolicy(settings, 'assistant', env());
    expect(held?.network).toEqual({ mode: 'off' });
    // The tools that ask about one address at a time keep the bot's own list; commands get nothing.
    expect(held?.webNetwork).toEqual({ mode: 'allowlist', hosts: ['shop.example'] });
    expect(askedNetwork(held as NonNullable<typeof held>)).toEqual({ mode: 'allowlist', hosts: ['shop.example'] });
    // Only that part of the gate matters here.
    gate.value = { ...ON, networkAsks: false };
    expect(resolveSandboxPolicy(settings, 'assistant', env())?.network).toEqual({ mode: 'allowlist', hosts: ['shop.example'] });
    expect(resolveSandboxPolicy(settings, 'assistant', env())?.webNetwork).toBeUndefined();
    expect(gate.askedFor.every((botId) => botId === 'assistant')).toBe(true);
  });

  it('a rule that throws is the strict answer: no network', () => {
    gate.throws = true;
    expect(resolveSandboxPolicy(settings, 'assistant', env())?.network).toEqual({ mode: 'off' });
  });
});

describe('SEC5 call site: standing send rules', () => {
  const SHOP = { id: 'shop', label: 'Shop', provider: 'gmail', address: 'owner@shop.test', features: { organise: false, send: true, calendar: false }, grants: [{ botId: 'assistant', read: true, draft: true, organise: false, send: true, calendar: 'none' }] };
  const RULE = { id: 'replies', botId: 'assistant', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, dailyCap: 20 };
  const settings = (): Settings => Settings.parse({ mail: { mailboxes: [SHOP], knownContacts: ['dana@supplier.test'], sendRules: [RULE] } });
  const request = ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    kind: 'mail-send',
    action: 'send',
    ruleKey: 'mail:send:shop',
    summary: 'Send',
    payload: { mailboxId: 'shop', from: 'owner@shop.test', to: ['dana@supplier.test'], cc: [], bcc: [], subject: 'Re: Delivery', text: 'Tuesday suits us.', inReplyTo: 'm1@supplier.test', attachments: [] },
    reason: '',
    unattended: true,
    alwaysAllowOffered: false,
    facts: { mail: { replyInThread: true, autoSubmittedThread: false } },
  });
  const rules = () => createSendRules({ settings, dir, now: () => NOW });

  it('a rule that covers the message lets it through while the gate is open, and matches nothing when it closes', () => {
    expect(rules().evaluate(request, NOW)).toEqual({ allow: true, ruleId: 'replies' });
    gate.value = { ...OFF, sendRulesOff: true };
    expect(rules().evaluate(request, NOW)).toEqual({ allow: false, reason: 'risky-combination' });
    gate.value = { ...ON, sendRulesOff: false };
    expect(rules().evaluate(request, NOW)).toEqual({ allow: true, ruleId: 'replies' });
  });

  it('a rule that throws is the strict answer: every message asks', () => {
    gate.throws = true;
    expect(rules().evaluate(request, NOW)).toEqual({ allow: false, reason: 'risky-combination' });
  });
});

describe('SEC5 call site: an add-on tool marked as only looking', () => {
  const read = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
    ApprovalRequestInput.parse({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', sessionId: 'chat-1', kind: 'mcp-call', action: 'mcp-read', ruleKey: mcpGrantKey('files', 'list'), summary: 'List files', payload: { server: 'files', tool: 'list' }, reason: '', unattended: true, alwaysAllowOffered: true, ...over });

  async function inbox(preset: 'locked' | 'ask' | 'auto' = 'ask'): Promise<{ inbox: ApprovalInbox; audit: { status?: string; detail?: string }[] }> {
    const audit: { status?: string; detail?: string }[] = [];
    const settings = Settings.parse({ bots: [{ ...defaultBot(), preset }] });
    const made = new ApprovalInbox({
      dir: join(dir, `approvals-${preset}`),
      settings: () => settings,
      audit: { append: (entry) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) },
      commandsContained: () => true,
      now: () => NOW,
      onChange: () => undefined,
    });
    await made.load();
    inboxes.push(made);
    return { inbox: made, audit };
  }

  it('runs unasked while the gate is open', async () => {
    const { inbox: open } = await inbox();
    expect(await open.request(read(), 'ref-1')).toMatchObject({ outcome: 'approved', via: 'rule' });
  });

  it('asks like any other add-on tool when the gate closes, offers no "always", and a read-only bot is refused', async () => {
    gate.value = { ...OFF, mcpReadAsks: true };
    const { inbox: closed } = await inbox();
    // Nobody is watching: the request is put aside for the owner instead of being let through.
    expect(await closed.request(read(), 'ref-1')).toMatchObject({ outcome: 'queued' });
    const waiting = closed.list();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ action: 'mcp-call', alwaysAllowOffered: false, state: 'queued' });
    const { inbox: locked } = await inbox('locked');
    expect(await locked.request(read(), 'ref-2')).toMatchObject({ outcome: 'denied' });
  });

  it('a request to reach an address asks every time while the gate is closed: an earlier "always" does not answer, and none is offered', async () => {
    const fetch = (): ApprovalRequestInput =>
      ApprovalRequestInput.parse({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', sessionId: 'chat-1', kind: 'network-request', action: 'network', ruleKey: 'net:shop.example', summary: 'Fetch', payload: { tool: 'web_fetch', method: 'GET', url: 'https://shop.example/' }, reason: '', unattended: true, alwaysAllowOffered: true });
    const { inbox: box } = await inbox();
    // The owner once said "always" for this site (written the way the inbox stores it).
    (box as unknown as { grantList: unknown[] }).grantList.push({ id: 'g1', botId: 'assistant', ruleKey: 'net:shop.example', action: 'network', scope: 'always-allow', createdAt: NOW.toISOString() });
    expect(await box.request(fetch(), 'ref-1')).toMatchObject({ outcome: 'approved', via: 'grant' });
    gate.value = { ...OFF, networkAsks: true };
    expect(await box.request(fetch(), 'ref-2')).toMatchObject({ outcome: 'queued' });
    expect(box.list()[0]).toMatchObject({ action: 'network', alwaysAllowOffered: false });
    gate.value = OFF;
    expect(await box.request(fetch(), 'ref-3')).toMatchObject({ outcome: 'approved', via: 'grant' });
  });

  it('other kinds of request are judged as before, and a rule that throws is the strict answer', async () => {
    gate.value = ON;
    const { inbox: closed } = await inbox();
    const list = ApprovalRequestInput.parse({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', kind: 'tool-call', action: 'read', ruleKey: 'tool:read_file', summary: 'Read', payload: { path: 'a.md' }, reason: '', unattended: true, alwaysAllowOffered: true });
    expect(await closed.request(list, 'ref-1')).toMatchObject({ outcome: 'approved' });
    gate.value = OFF;
    gate.throws = true;
    const { inbox: broken } = await inbox();
    expect(await broken.request(read(), 'ref-2')).toMatchObject({ outcome: 'queued' });
  });
});

describe('SEC5 call site: the two loosest levels', () => {
  const ask = (over: Partial<ApprovalRequestInput>): ApprovalRequestInput =>
    ApprovalRequestInput.parse({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', sessionId: 'chat-1', kind: 'tool-call', action: 'write', ruleKey: 'tool:write_file', summary: 'Do it', payload: { n: 1 }, reason: '', unattended: true, alwaysAllowOffered: true, ...over });
  const fetch = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ask({ kind: 'network-request', action: 'network', ruleKey: 'net:shop.example', payload: { tool: 'web_fetch', method: 'GET', url: 'https://shop.example/' }, ...over });
  const read = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ask({ kind: 'mcp-call', action: 'mcp-read', ruleKey: mcpGrantKey('files', 'list'), payload: { server: 'files', tool: 'list' }, ...over });
  const call = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ask({ kind: 'mcp-call', action: 'mcp-call', ruleKey: mcpGrantKey('files', 'add'), payload: { server: 'files', tool: 'add' }, ...over });
  const change = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ask({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update', payload: { id: 7 }, alwaysAllowOffered: false, ...over });
  const OUTSIDE: Partial<ApprovalRequestInput>[] = [
    { kind: 'browser', action: 'browser-navigate', ruleKey: 'browser:shop.example' },
    { kind: 'browser', action: 'browser-act', ruleKey: 'browser:shop.example', alwaysAllowOffered: false },
    { kind: 'db-statement', action: 'db-write', ruleKey: 'db:books', alwaysAllowOffered: false },
    { kind: 'engine-run', action: 'engine-run', ruleKey: 'engine:codex', alwaysAllowOffered: false },
    { kind: 'desktop', action: 'desktop-act', ruleKey: 'desktop:notes', alwaysAllowOffered: false },
    { kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:office', facts: { hasAttendees: true }, alwaysAllowOffered: false },
  ];

  let made = 0;
  async function inboxFor(bots: Record<string, unknown>[]): Promise<{ inbox: ApprovalInbox; audit: { status?: string; detail?: string }[] }> {
    const audit: { status?: string; detail?: string }[] = [];
    const settings = Settings.parse({ bots });
    made += 1;
    const box = new ApprovalInbox({
      dir: join(dir, `approvals-levels-${String(made)}`),
      settings: () => settings,
      audit: { append: (entry) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) },
      commandsContained: () => true,
      now: () => NOW,
      onChange: () => undefined,
    });
    await box.load();
    inboxes.push(box);
    return { inbox: box, audit };
  }
  const bot = (preset: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ ...defaultBot(), preset, ...more });
  const byRule = { outcome: 'approved', via: 'rule' };

  it.each(['trusted', 'full'] as const)('at "%s" everything the level adds runs while the gate is open', async (preset) => {
    const { inbox: open } = await inboxFor([bot(preset)]);
    for (const input of [fetch(), read(), call()]) expect(await open.request(input, 'ref'), input.ruleKey).toMatchObject(byRule);
    if (preset === 'full') for (const over of [change(), ...OUTSIDE.map((entry) => ask(entry))]) expect(await open.request(over, 'ref'), over.ruleKey).toMatchObject(byRule);
  });

  it.each(['trusted', 'full'] as const)('at "%s" the gate is on by default: a web request and an add-on tool ask, and the request says why', async (preset) => {
    gate.value = ON;
    const { inbox: held, audit } = await inboxFor([bot(preset)]);
    expect(await held.request(fetch(), 'a')).toMatchObject({ outcome: 'queued' });
    expect(await held.request(read(), 'b')).toMatchObject({ outcome: 'queued' });
    expect(await held.request(call(), 'c')).toMatchObject({ outcome: 'queued' });
    const [web, marked, tool] = held.list();
    // Asked every time, with no standing answer offered, as at every other level.
    expect(web).toMatchObject({ action: 'network', alwaysAllowOffered: false, facts: { safetyGate: true } });
    expect(marked).toMatchObject({ action: 'mcp-call', alwaysAllowOffered: false, facts: { safetyGate: true } });
    // An add-on tool that is not marked is judged as at "Auto inside its folder": it asks, and says why.
    expect(tool).toMatchObject({ action: 'mcp-call', alwaysAllowOffered: true, facts: { safetyGate: true } });
    expect(audit.filter((entry) => entry.status === 'queued').every((entry) => entry.detail?.includes('held by the rule on risky combinations') === true)).toBe(true);
    // What stays on this computer is not touched by the gate.
    expect(await held.request(ask({}), 'd')).toMatchObject(byRule);
    expect(await held.request(ask({ action: 'handoff', ruleKey: 'tool:hand_off' }), 'e')).toMatchObject(byRule);
  });

  it('at "full" the gate takes back every change that reaches outside, and an earlier "always" for a site does not answer', async () => {
    gate.value = ON;
    const { inbox: held } = await inboxFor([bot('full')]);
    (held as unknown as { grantList: unknown[] }).grantList.push({ id: 'g1', botId: 'assistant', ruleKey: 'net:shop.example', scope: 'always-allow', createdAt: NOW.toISOString() });
    expect(await held.request(fetch(), 'a')).toMatchObject({ outcome: 'queued' });
    for (const input of [change(), ...OUTSIDE.map((entry) => ask(entry))]) expect(await held.request(input, 'b'), input.ruleKey).toMatchObject({ outcome: 'queued' });
    for (const item of held.list()) expect(item.facts?.safetyGate, item.ruleKey).toBe(true);
  });

  it('below "trusted" the gate marks only what it holds: a request the level asks about anyway carries no mark', async () => {
    gate.value = ON;
    const { inbox: held } = await inboxFor([bot('auto')]);
    expect(await held.request(call(), 'a')).toMatchObject({ outcome: 'queued' });
    expect(await held.request(fetch(), 'b')).toMatchObject({ outcome: 'queued' });
    const [tool, web] = held.list();
    expect(tool?.facts?.safetyGate).toBeUndefined();
    expect(web?.facts?.safetyGate).toBe(true);
  });

  it('"I accept this risk for this bot" stops the asking at "Full auto", and only there', async () => {
    gate.value = ON;
    const accepted = await inboxFor([bot('full', { acceptsGateRisk: true })]);
    for (const input of [fetch(), read(), call(), change(), ...OUTSIDE.map((entry) => ask(entry))]) expect(await accepted.inbox.request(input, 'ref'), input.ruleKey).toMatchObject(byRule);
    // A message still waits for the owner.
    expect(await accepted.inbox.request(ask({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', alwaysAllowOffered: false }), 'send')).toMatchObject({ outcome: 'queued' });

    // The same box on a bot that is not at "Full auto" means nothing.
    for (const preset of ['trusted', 'auto', 'ask'] as const) {
      const lower = await inboxFor([bot(preset, { acceptsGateRisk: true })]);
      expect(await lower.inbox.request(fetch(), 'a'), preset).toMatchObject({ outcome: 'queued' });
      expect(await lower.inbox.request(read(), 'b'), preset).toMatchObject({ outcome: 'queued' });
    }
    // Nor does it count in a chat that was turned down from "Full auto", or in one turned up to it on a lesser bot.
    expect(await accepted.inbox.request(fetch({ chatPreset: 'trusted' }), 'c')).toMatchObject({ outcome: 'queued' });
    const lifted = await inboxFor([bot('trusted', { acceptsGateRisk: true })]);
    expect(await lifted.inbox.request(fetch({ chatPreset: 'full' }), 'd')).toMatchObject({ outcome: 'queued' });
  });

  it('one bot\'s yes is not another bot\'s', async () => {
    gate.value = ON;
    const other = { ...defaultBot(), id: 'clerk', name: 'Clerk', preset: 'full' };
    const { inbox: box } = await inboxFor([bot('full', { acceptsGateRisk: true }), other]);
    expect(await box.request(fetch(), 'a')).toMatchObject(byRule);
    expect(await box.request(fetch({ botId: 'clerk' }), 'b')).toMatchObject({ outcome: 'queued' });
    expect(await box.request(change({ botId: 'clerk' }), 'c')).toMatchObject({ outcome: 'queued' });
  });

  it('work on a goal uses the gate unless every bot of the chain accepted the risk', async () => {
    gate.value = ON;
    const chain = { goalId: 'g1', goalTitle: 'March', taskId: 't1', taskTitle: 'Look it up', chain: ['assistant'] };
    const clerk = (more: Record<string, unknown> = {}): Record<string, unknown> => ({ ...defaultBot(), id: 'clerk', name: 'Clerk', preset: 'full', ...more });
    const task = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => fetch({ botId: 'clerk', sessionId: 'sub-g1-t1', delegated: chain, ...over });

    // Only the helper accepted it: the lead did not, so the gate holds the work.
    const helperOnly = await inboxFor([bot('full'), clerk({ acceptsGateRisk: true })]);
    expect(await helperOnly.inbox.request(task(), 'a')).toMatchObject({ outcome: 'queued' });
    expect(helperOnly.inbox.list()[0]?.facts?.safetyGate).toBe(true);
    // By itself the helper is not asked.
    expect(await helperOnly.inbox.request(fetch({ botId: 'clerk' }), 'b')).toMatchObject(byRule);
    // Only the lead accepted it.
    const leadOnly = await inboxFor([bot('full', { acceptsGateRisk: true }), clerk()]);
    expect(await leadOnly.inbox.request(task(), 'a')).toMatchObject({ outcome: 'queued' });
    // Both did.
    const both = await inboxFor([bot('full', { acceptsGateRisk: true }), clerk({ acceptsGateRisk: true })]);
    expect(await both.inbox.request(task(), 'a')).toMatchObject(byRule);
    expect(await both.inbox.request(task({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update', payload: { id: 7 }, alwaysAllowOffered: false }), 'b')).toMatchObject(byRule);
    // Both did, but the lead is only "Trusted": the work runs at "Trusted", where the box means nothing.
    const lower = await inboxFor([bot('trusted', { acceptsGateRisk: true }), clerk({ acceptsGateRisk: true })]);
    expect(await lower.inbox.request(task(), 'a')).toMatchObject({ outcome: 'queued' });
  });

  it('a rule that throws is the strict answer at these levels too', async () => {
    gate.throws = true;
    const { inbox: broken } = await inboxFor([bot('trusted')]);
    expect(await broken.request(fetch(), 'a')).toMatchObject({ outcome: 'queued' });
    expect(await broken.request(call(), 'b')).toMatchObject({ outcome: 'queued' });
  });
});
