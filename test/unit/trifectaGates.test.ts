/**
 * SEC5 at its call sites. The rule itself (shared/trifecta.ts) belongs to
 * the core builder; here it is replaced by a switch, to prove that each of
 * the four places that must honour its answer does, and that a rule which
 * throws is treated as the strict answer.
 */
import { mkdtemp, realpath, rm } from 'node:fs/promises';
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
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  await rm(dir, { recursive: true, force: true });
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
