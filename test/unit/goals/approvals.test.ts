import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalInbox } from '../../../src/main/approvals/inbox';
import type { ApprovalInboxDeps, SendRuleGate } from '../../../src/main/approvals/inbox';
import { ApprovalRequestInput } from '../../../src/shared/approvals';
import type { ApprovalDecision, ApprovalItem } from '../../../src/shared/approvals';
import type { AuditInput } from '../../../src/shared/audit';
import { Settings } from '../../../src/shared/settings';
import { removeTempDirAsync } from '../../fixtures/platform';
import { WAIT_MS } from '../../fixtures/waits';

/**
 * Requests from work on a goal, as the main process judges them: labelled
 * with the goal and the task, and held to the rights of every bot above the
 * asker. A lead must not be able to borrow a helper's standing "always", a
 * looser permission mode or a send rule by handing the work to that helper.
 */

const LABEL = { goalId: 'g1', goalTitle: 'Sort out March', taskId: 't1', taskTitle: 'Check the ledger', chain: ['assistant'] };

function request(over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'clerk',
    sessionId: 'sub-g1-t1',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { path: 'notes.txt', content: 'hello' },
    reason: 'Saving the notes',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
}

interface Rig {
  inbox: ApprovalInbox;
  audit: AuditInput[];
  state: { settings: Settings };
}

const made: ApprovalInbox[] = [];
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-goal-approvals-'));
});
afterEach(async () => {
  for (const inbox of made.splice(0)) await inbox.settled();
  await removeTempDirAsync(dir);
});

async function rig(bots: Record<string, unknown>[], over: Partial<ApprovalInboxDeps> = {}): Promise<Rig> {
  const audit: AuditInput[] = [];
  const state = { settings: Settings.parse({ bots }) };
  const inbox = new ApprovalInbox({
    dir,
    settings: () => state.settings,
    audit: {
      append: (entry) => {
        audit.push(entry);
        return Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' });
      },
    },
    commandsContained: () => true,
    now: () => new Date(Date.UTC(2026, 2, 2, 9)),
    onChange: () => undefined,
    ...over,
  });
  await inbox.load();
  made.push(inbox);
  return { inbox, audit, state };
}

/** Waits for the list to hold that many. The limit is for a failure: it returns the moment the list does. */
async function waiting(inbox: ApprovalInbox, count: number): Promise<ApprovalItem[]> {
  for (const deadline = Date.now() + WAIT_MS; ; ) {
    const items = inbox.list();
    if (items.length === count) return items;
    if (Date.now() > deadline) throw new Error(`expected ${String(count)} waiting, have ${String(items.length)}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Asks, waits for the request to show, answers it. */
async function answer(inbox: ApprovalInbox, input: ApprovalRequestInput, scope: 'allow-once' | 'always-allow', ref: string): Promise<{ decision: ApprovalDecision; item: ApprovalItem }> {
  const pending = inbox.request(input, ref);
  const item = (await waiting(inbox, 1))[0] as ApprovalItem;
  expect(await inbox.decide(item.id, { decision: 'allow', scope })).toBe(true);
  return { decision: await pending, item };
}

const LEAD = { id: 'assistant', name: 'Lead', lead: true, tools: ['read_file', 'write_file', 'delegate_tasks'], delegateTo: ['clerk'] };
const CLERK = { id: 'clerk', name: 'Clerk', tools: ['read_file', 'write_file'] };

describe('a request from work on a goal', () => {
  it('waits in the same inbox, carrying the goal and the task it belongs to', async () => {
    const r = await rig([LEAD, CLERK]);
    const { item, decision } = await answer(r.inbox, request({ delegated: LABEL }), 'allow-once', 'a');
    expect(item.delegated).toEqual(LABEL);
    expect(item.botName).toBe('Clerk');
    expect(decision.outcome).toBe('approved');
  });

  it('a helper\'s own "always allow" does not answer for it; the same "always" given to the lead as well does', async () => {
    const r = await rig([LEAD, CLERK]);
    // The owner once said "always" to the clerk writing files, in the clerk's own work.
    expect((await answer(r.inbox, request(), 'always-allow', 'a')).decision.outcome).toBe('approved');
    expect((await r.inbox.request(request({ runId: 'run-2' }), 'b')).outcome).toBe('approved');

    // The same action as a task of the lead's goal is put to the owner again: the lead has no such "always".
    const asked = r.inbox.request(request({ runId: 'run-3', delegated: LABEL }), 'c');
    const item = (await waiting(r.inbox, 1))[0] as ApprovalItem;
    expect(item.delegated?.chain).toEqual(['assistant']);
    expect(await r.inbox.decide(item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    expect(await asked).toMatchObject({ outcome: 'approved', via: 'user' });

    // Once the lead has it too, both bots would be let through, and so is the task.
    expect((await answer(r.inbox, request({ botId: 'assistant', sessionId: 'chat-2', runId: 'run-4' }), 'always-allow', 'd')).decision.outcome).toBe('approved');
    expect(await r.inbox.request(request({ runId: 'run-5', delegated: LABEL }), 'e')).toMatchObject({ outcome: 'approved', via: 'grant' });
  });

  it('is judged under the strictest permission mode of the asker and the bots above it', async () => {
    // By itself the clerk may change files without asking.
    const loose = await rig([LEAD, { ...CLERK, preset: 'auto' }]);
    expect(await loose.inbox.request(request(), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
    // For the lead, which asks first, it asks first too.
    const asked = loose.inbox.request(request({ runId: 'run-2', delegated: LABEL }), 'b');
    const item = (await waiting(loose.inbox, 1))[0] as ApprovalItem;
    expect(await loose.inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    expect((await asked).outcome).toBe('denied');
    // A read stays free under every mode.
    expect((await loose.inbox.request(request({ runId: 'run-3', action: 'read', ruleKey: 'tool:read_file', delegated: LABEL }), 'c')).outcome).toBe('approved');

    // A lead that may only look cannot have a helper change things for it.
    const locked = await rig([{ ...LEAD, preset: 'locked' }, { ...CLERK, preset: 'auto' }], { dir: join(dir, 'second') });
    expect(await locked.inbox.request(request({ delegated: LABEL }), 'a')).toMatchObject({ outcome: 'denied', by: 'policy' });
    expect(locked.inbox.list()).toEqual([]);
  });

  it('runs at the strictest of the five levels along its chain, whichever end the strict one is at', async () => {
    const fetch = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
      request({ kind: 'network-request', action: 'network', ruleKey: 'net:example.com', summary: 'Fetch', payload: { url: 'https://example.com/' }, unattended: true, ...over });
    const write = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
      request({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm__update', summary: 'Update', payload: { id: 7 }, alwaysAllowOffered: false, unattended: true, ...over });
    const levels = async (lead: string, clerk: string, sub: string): Promise<Rig> => rig([{ ...LEAD, preset: lead }, { ...CLERK, preset: clerk }], { dir: join(dir, sub) });

    // By itself a clerk at "Full auto" reads the web and changes things through a connection without asking.
    const alone = await levels('ask', 'full', 'alone');
    expect(await alone.inbox.request(fetch(), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
    expect(await alone.inbox.request(write(), 'b')).toMatchObject({ outcome: 'approved', via: 'rule' });
    // For a lead that asks for everything, both wait for the owner.
    expect((await alone.inbox.request(fetch({ runId: 'run-2', delegated: LABEL }), 'c')).outcome).toBe('queued');
    expect((await alone.inbox.request(write({ runId: 'run-2', delegated: LABEL }), 'd')).outcome).toBe('queued');

    // A lead at "Full auto" does not lift a helper that is only "Trusted": the web request runs, the change asks.
    const helper = await levels('full', 'trusted', 'helper');
    expect(await helper.inbox.request(fetch({ delegated: LABEL }), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
    expect((await helper.inbox.request(write({ delegated: LABEL }), 'b')).outcome).toBe('queued');
    expect(helper.audit.filter((entry) => entry.status === 'allowed-by-rule').map((entry) => entry.detail?.split(';')[0])).toEqual(['preset trusted']);

    // "Trusted" above "Auto inside its folder" is "Auto inside its folder": nothing goes online unasked.
    const auto = await levels('trusted', 'auto', 'auto');
    expect((await auto.inbox.request(fetch({ delegated: LABEL }), 'a')).outcome).toBe('queued');
    expect(await auto.inbox.request(request({ delegated: LABEL, unattended: true }), 'b')).toMatchObject({ outcome: 'approved', via: 'rule' });

    // Only when every bot of the chain is at "Full auto" does the work run at it.
    const both = await levels('full', 'full', 'both');
    expect(await both.inbox.request(write({ delegated: LABEL }), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
  });

  it('is refused when a bot above the asker no longer exists', async () => {
    const r = await rig([LEAD, CLERK]);
    const decision = await r.inbox.request(request({ delegated: { ...LABEL, chain: ['gone'] } }), 'a');
    expect(decision).toMatchObject({ outcome: 'denied', by: 'policy', reasonCode: 'unknown-bot' });
    expect(r.inbox.list()).toEqual([]);
  });

  it('a copy of the lead is held to nobody else: its own standing answers count', async () => {
    const r = await rig([LEAD, CLERK]);
    const own = request({ botId: 'assistant', sessionId: 'sub-g1-t2' });
    expect((await answer(r.inbox, own, 'always-allow', 'a')).decision.outcome).toBe('approved');
    // The chain names only other bots; the asker's own id in it changes nothing.
    expect(await r.inbox.request({ ...own, runId: 'run-2', delegated: { ...LABEL, chain: [] } }, 'b')).toMatchObject({ outcome: 'approved', via: 'grant' });
    expect(await r.inbox.request({ ...own, runId: 'run-3', delegated: { ...LABEL, chain: ['assistant'] } }, 'c')).toMatchObject({ outcome: 'approved', via: 'grant' });
  });

  it('sends without asking only where a send rule lets the lead send the same message too', async () => {
    const send = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
      request({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:box', summary: 'Send a reply', payload: { mailboxId: 'box' }, alwaysAllowOffered: false, ...over });
    const judged: string[] = [];
    const rules = (allowed: string[]): SendRuleGate => ({
      evaluate: (asked) => {
        judged.push(asked.botId);
        return allowed.includes(asked.botId) ? { allow: true, ruleId: `rule-${asked.botId}` } : { allow: false, reason: 'no-rule' };
      },
      noteSend: () => Promise.resolve(),
    });

    // The clerk has a rule; the lead has none.
    const one = await rig([LEAD, CLERK], { sendRules: rules(['clerk']) });
    expect(await one.inbox.request(send(), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
    const asked = one.inbox.request(send({ runId: 'run-2', delegated: LABEL }), 'b');
    const item = (await waiting(one.inbox, 1))[0] as ApprovalItem;
    expect(judged).toEqual(['clerk', 'clerk', 'assistant']);
    expect(await one.inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    expect((await asked).outcome).toBe('denied');

    // Both have a rule that covers it.
    const both = await rig([LEAD, CLERK], { dir: join(dir, 'second'), sendRules: rules(['clerk', 'assistant']) });
    expect(await both.inbox.request(send({ delegated: LABEL }), 'a')).toMatchObject({ outcome: 'approved', via: 'rule' });
  });
});
