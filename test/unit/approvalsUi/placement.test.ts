import { describe, expect, it } from 'vitest';
import { barRequests, placeInChat } from '../../../src/renderer/src/features/approvals/placement';
import type { AssistantMessage, ChatItem, ToolCallView } from '../../../src/renderer/src/features/chat/model';
import type { ApprovalItem } from '../../../src/shared/approvals';

/**
 * Where a waiting request is shown. Two things must hold whatever the list and the conversation look like:
 * every request a person is being asked about can be answered from the page in front, and no request is offered
 * in two places of that page at once.
 */

let n = 0;
function item(over: Partial<ApprovalItem> = {}): ApprovalItem {
  n += 1;
  return {
    id: `ap-${String(n)}`,
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    botName: 'Assistant',
    sessionId: 'chat-1',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { path: 'notes.txt' },
    payloadText: '{}',
    payloadHash: 'a'.repeat(64),
    reason: '',
    unattended: false,
    alwaysAllowOffered: true,
    createdAt: `2026-03-01T10:00:${String(n).padStart(2, '0')}.000Z`,
    state: 'pending',
    ...over,
  };
}

const call = (id: string, over: Partial<ToolCallView> = {}): ToolCallView => ({ index: 0, id, name: 'write_file', argsText: '', done: true, ...over });
const done = { ok: true, status: 'ok', summary: 'Done' } as const;

function turn(calls: ToolCallView[], over: Partial<AssistantMessage> = {}): AssistantMessage {
  return { role: 'assistant', id: `m-${calls.map((c) => c.id).join('-')}-${String((n += 1))}`, turnId: 't1', streaming: true, parts: [{ kind: 'step', text: '', reasoning: '', reasoningDone: true, toolCalls: calls, closed: true }], ...over };
}

const chat = (messages: ChatItem[], over: { sessionId?: string; plan?: { steps: { n: number; text: string; status: 'pending' }[]; state: 'proposed' | 'approved' | 'rejected' } } = {}) => ({ sessionId: 'chat-1', messages, ...over });

describe('placing requests in the conversation on screen', () => {
  it('puts a request with the call the host says is waiting on it', () => {
    const waiting = call('c1', { phase: 'waiting-approval', approvalId: 'ap-x' });
    const asked = item({ id: 'ap-x', callId: 'c1' });
    const placed = placeInChat([asked], chat([turn([waiting])]));
    expect(placed.byCall.get(waiting)).toEqual([asked]);
    expect([...placed.placed]).toEqual(['ap-x']);
    expect(placed.newestId).toBe('ap-x');
    expect(placed.plan).toBeNull();
  });

  it('finds the call by its own id when the page has not heard which request it waits on (a conversation read back from the host)', () => {
    const open = call('c1');
    const asked = item({ callId: 'c1' });
    const placed = placeInChat([asked], chat([turn([open], { streaming: false })]));
    expect(placed.byCall.get(open)).toEqual([asked]);
  });

  it('two calls waiting in one reply each get their own request, and the newest is the one that may take the keyboard', () => {
    const first = call('c1', { phase: 'waiting-approval', approvalId: 'ap-a' });
    const second = call('c2', { index: 1, phase: 'waiting-approval', approvalId: 'ap-b' });
    const a = item({ id: 'ap-a', callId: 'c1', createdAt: '2026-03-01T10:00:01.000Z' });
    const b = item({ id: 'ap-b', callId: 'c2', createdAt: '2026-03-01T10:00:02.000Z' });
    const placed = placeInChat([a, b], chat([turn([first, second])]));
    expect(placed.byCall.get(first)).toEqual([a]);
    expect(placed.byCall.get(second)).toEqual([b]);
    expect(placed.newestId).toBe('ap-b');
    // With the newer one answered, the older one is the newest that is left.
    expect(placeInChat([a], chat([turn([first, { ...second, phase: 'not-run' }])])).newestId).toBe('ap-a');
  });

  it('one call can wait on several requests at once (pages read side by side): all of them are shown with it', () => {
    const research = call('c1', { name: 'research', phase: 'waiting-approval', approvalId: 'ap-2nd' });
    const one = item({ id: 'ap-1st', callId: 'c1', kind: 'network-request' });
    const two = item({ id: 'ap-2nd', callId: 'c1', kind: 'network-request' });
    expect(placeInChat([one, two], chat([turn([research])])).byCall.get(research)).toEqual([one, two]);
  });

  it('a call id handed out again at a later step means the newest call that still has no result (P-005)', () => {
    const finished = call('call_0', { result: { ...done } });
    const stale = call('call_0');
    const current = call('call_0', { phase: 'waiting-approval' });
    const asked = item({ callId: 'call_0' });
    const placed = placeInChat([asked], chat([turn([finished]), turn([stale], { streaming: false }), turn([current])]));
    expect(placed.byCall.get(current)).toEqual([asked]);
    expect(placed.byCall.has(stale)).toBe(false);
    expect(placed.byCall.has(finished)).toBe(false);
    // A call that already has its result is never given a request, even when it is the only one with that id.
    expect(placeInChat([asked], chat([turn([finished])])).placed.size).toBe(0);
  });

  it('places nothing from another conversation, and nothing a run left while nobody was there', () => {
    const open = call('c1', { phase: 'waiting-approval' });
    const elsewhere = item({ callId: 'c1', sessionId: 'chat-2' });
    const helper = item({ callId: 'c1', sessionId: 'sub-1' });
    const noSession = { ...item({ callId: 'c1' }), sessionId: undefined } as ApprovalItem;
    const queued = item({ callId: 'c1', state: 'queued', unattended: true });
    const placed = placeInChat([elsewhere, helper, noSession, queued], chat([turn([open])]));
    expect(placed.placed.size).toBe(0);
    expect(placed.byCall.size).toBe(0);
    expect(placed.newestId).toBeNull();
  });

  it('a request with no call to stand beside is not placed, so the bar offers it', () => {
    const asked = item({ callId: 'gone' });
    const unlabelled = item({});
    const placed = placeInChat([asked, unlabelled], chat([turn([call('c1', { result: { ...done } })])]));
    expect(placed.placed.size).toBe(0);
    expect(barRequests([asked, unlabelled], { view: 'chat', settingsOpen: false }, placed.placed)).toEqual([asked, unlabelled]);
  });

  it('the request about a plan goes to the plan card while the plan is proposed', () => {
    const plan = item({ kind: 'plan', action: 'plan', ruleKey: 'plan' });
    const steps = [{ n: 1, text: 'Look', status: 'pending' as const }];
    const placed = placeInChat([plan], chat([turn([])], { plan: { steps, state: 'proposed' } }));
    expect(placed.plan).toBe(plan);
    expect(placed.newestId).toBe(plan.id);
    // A plan that was already answered has no place for a request, and neither has a conversation without a plan.
    expect(placeInChat([plan], chat([turn([])], { plan: { steps, state: 'approved' } })).plan).toBeNull();
    expect(placeInChat([plan], chat([turn([])])).plan).toBeNull();
  });

  it('a plan left waiting by a run with nobody there is answered where the conversation says it is paused for it, and never takes the keyboard', () => {
    const queuedPlan = item({ kind: 'plan', action: 'plan', ruleKey: 'plan', state: 'queued', unattended: true });
    const paused = turn([], { streaming: false, end: { exit: 'awaiting_plan_approval', outcome: 'paused', resumable: true } });
    const placed = placeInChat([queuedPlan], chat([paused]));
    expect(placed.plan).toBe(queuedPlan);
    expect(placed.placed.has(queuedPlan.id)).toBe(true);
    expect(placed.newestId).toBeNull();
    // Paused for another reason: the plan's request has no place here.
    const limit = turn([], { streaming: false, end: { exit: 'budget_stop', outcome: 'paused', resumable: true } });
    expect(placeInChat([queuedPlan], chat([limit])).plan).toBeNull();
  });

  it('gives back the same empty answer while nothing of this conversation waits, so nothing is redrawn for it', () => {
    const other = item({ sessionId: 'chat-2' });
    expect(placeInChat([other], chat([turn([call('c1')])]))).toBe(placeInChat([], chat([])));
  });
});

describe('what the bar at the bottom of the window offers', () => {
  const pendingA = item({ id: 'ap-a' });
  const pendingB = item({ id: 'ap-b', sessionId: 'sub-7' });
  const queued = item({ id: 'ap-q', state: 'queued', unattended: true });
  const all = [pendingA, queued, pendingB];
  const none: ReadonlySet<string> = new Set();

  it('offers every request a person is being asked about, oldest first, on any page that is not the chat or Approvals', () => {
    for (const view of ['bots', 'fleet', 'routines', 'mail', 'gateway', 'connectors', 'tools', 'memory', 'activity', 'review', 'flows', 'power']) {
      expect(barRequests(all, { view, settingsOpen: false }, none)).toEqual([pendingA, pendingB]);
    }
  });

  it('never offers a request left by a run with nobody there: those stay on the Approvals page', () => {
    expect(barRequests([queued], { view: 'bots', settingsOpen: false }, none)).toEqual([]);
    expect(barRequests([queued], { view: 'chat', settingsOpen: true }, none)).toEqual([]);
  });

  it('is empty on the Approvals page, which lists everything itself, with or without Settings open over it', () => {
    expect(barRequests(all, { view: 'approvals', settingsOpen: false }, none)).toEqual([]);
    expect(barRequests(all, { view: 'approvals', settingsOpen: true }, none)).toEqual([]);
  });

  it('in the chat, leaves out what the conversation shows beside its calls and offers the rest', () => {
    expect(barRequests(all, { view: 'chat', settingsOpen: false }, new Set(['ap-a']))).toEqual([pendingB]);
    expect(barRequests(all, { view: 'chat', settingsOpen: false }, new Set(['ap-a', 'ap-b']))).toEqual([]);
    expect(barRequests(all, { view: 'chat', settingsOpen: false }, none)).toEqual([pendingA, pendingB]);
  });

  it('with Settings open over the chat, offers everything: the conversation behind it does not count as shown', () => {
    expect(barRequests(all, { view: 'chat', settingsOpen: true }, new Set(['ap-a', 'ap-b']))).toEqual([pendingA, pendingB]);
  });

  it('every request a person is being asked about is in exactly one place of the page in front', () => {
    const open = call('c1', { phase: 'waiting-approval', approvalId: 'ap-a' });
    const placed = placeInChat(all, { sessionId: 'chat-1', messages: [turn([open])] });
    const bar = barRequests(all, { view: 'chat', settingsOpen: false }, placed.placed).map((entry) => entry.id);
    const inline = [...placed.placed];
    expect([...inline, ...bar].sort()).toEqual(['ap-a', 'ap-b']);
    expect(inline.filter((id) => bar.includes(id))).toEqual([]);
  });
});
