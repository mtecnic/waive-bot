import { describe, expect, it } from 'vitest';
import { HOST_LOST_MESSAGE } from '../../src/shared/chatLink';
import type { StreamEvent } from '../../src/shared/events';
import type { SessionView } from '../../src/shared/sessions';
import { SESSION_MEMORY_KEY, createChatStore, stepsOf, turnText, turnToolCalls } from '../../src/renderer/src/features/chat/store';
import type { AssistantMessage, SessionMemory } from '../../src/renderer/src/features/chat/store';

const MODEL = 'ollama/qwen3:8b';

function memoryOf(initial: Record<string, string> = {}): SessionMemory & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

function setup(memory: SessionMemory | null = null) {
  let n = 0;
  const store = createChatStore({ newId: () => `id-${String(++n)}`, memory });
  const begin = (text = 'hello') => {
    const request = store.getState().beginTurn(text, MODEL);
    if (request === null) throw new Error('beginTurn refused');
    return request;
  };
  const feed = (turnId: string, events: StreamEvent[]) => {
    for (const event of events) store.getState().applyEvent({ turnId, event });
  };
  const assistant = (): AssistantMessage => {
    const last = store.getState().messages.at(-1);
    if (last === undefined || last.role !== 'assistant') throw new Error('no assistant message');
    return last;
  };
  return { store, begin, feed, assistant };
}

function viewOf(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    id,
    botId: 'assistant',
    title: 'Earlier chat',
    controls: { permissionMode: 'locked', thinking: 'on' },
    items: [
      { type: 'user', id: 'u1', text: 'hello' },
      { type: 'assistant', id: 'a1', turnId: 't-old', text: 'hi there', toolCalls: [], finishReason: 'stop' },
      { type: 'turnEnd', id: 'e1', exit: 'completed', outcome: 'done' },
    ],
    ...overrides,
  };
}

describe('chat store: starting a turn', () => {
  it('sends only the new message: the host keeps the history', () => {
    const { store, begin, feed } = setup();
    const first = begin('hello');
    expect(first).toEqual({
      turnId: expect.any(String),
      sessionId: store.getState().sessionId,
      model: MODEL,
      botId: 'assistant',
      text: 'hello',
    });
    expect(store.getState().activeTurnId).toBe(first.turnId);
    feed(first.turnId, [{ type: 'text-delta', text: 'hi there' }, { type: 'finish', reason: 'stop' }]);

    const second = begin('again');
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.turnId).not.toBe(first.turnId);
    // Nothing of the earlier exchange travels with it.
    expect(second).toEqual({ turnId: second.turnId, sessionId: first.sessionId, model: MODEL, botId: 'assistant', text: 'again' });
    expect(Object.keys(second)).not.toContain('messages');
  });

  it('refuses blank text and a second turn while one is running', () => {
    const { store, begin } = setup();
    expect(store.getState().beginTurn('   \n', MODEL)).toBeNull();
    expect(store.getState().messages).toHaveLength(0);
    begin();
    expect(store.getState().beginTurn('second', MODEL)).toBeNull();
    expect(store.getState().messages).toHaveLength(2);
  });

  it('carries pictures, the chosen bot, a pinned model and plan-first', () => {
    const { store } = setup();
    store.getState().setBot('bookkeeper');
    store.getState().pinModel('openai/gpt-4.1');
    const image = { mediaType: 'image/png' as const, data: 'AAAA' };
    const request = store.getState().beginTurn('', MODEL, { images: [image], planFirst: true });
    expect(request).toEqual({
      turnId: expect.any(String),
      sessionId: store.getState().sessionId,
      model: 'openai/gpt-4.1',
      botId: 'bookkeeper',
      text: '',
      images: [image],
      pinModel: true,
      planFirst: true,
    });
    expect(store.getState().messages[0]).toMatchObject({ role: 'user', text: '', images: 1 });
  });

  it('keeps a conversation with the bot it began with', () => {
    const { store, begin } = setup();
    begin();
    store.getState().setBot('other');
    expect(store.getState().botId).toBe('assistant');
  });

  it('continues a paused task without adding a message', () => {
    const { store, begin, feed } = setup();
    const first = begin('long job');
    feed(first.turnId, [
      { type: 'turn-end', exit: 'round_end', outcome: 'paused', open: { done: 1, total: 3 }, resumable: true },
      { type: 'finish', reason: 'stop' },
    ]);
    const resumed = store.getState().beginTurn('', MODEL, { resume: true });
    expect(resumed).toEqual({ turnId: expect.any(String), sessionId: first.sessionId, model: MODEL, botId: 'assistant', text: '', resume: true });
    expect(store.getState().messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(store.getState().activeTurnId).toBe(resumed?.turnId);
  });
});

describe('chat store: events of the running turn', () => {
  it('accumulates text and thinking, records usage and who answered', () => {
    const { store, begin, feed, assistant } = setup();
    const { turnId } = begin();
    feed(turnId, [
      { type: 'start', turnId, provider: 'ollama', model: 'qwen3:8b' },
      { type: 'reasoning-delta', text: 'Let me ' },
      { type: 'reasoning-delta', text: 'think.' },
    ]);
    expect(stepsOf(assistant())[0]).toMatchObject({ reasoning: 'Let me think.', reasoningDone: false });
    expect(assistant().streaming).toBe(true);

    feed(turnId, [
      { type: 'reasoning-end' },
      { type: 'text-delta', text: 'Hel' },
      { type: 'text-delta', text: 'lo\n' },
      { type: 'text-delta', text: 'world' },
      { type: 'usage', input: 12, cachedInput: 4, output: 7 },
      { type: 'finish', reason: 'stop' },
    ]);
    expect(turnText(assistant())).toBe('Hello\nworld');
    expect(stepsOf(assistant())[0]).toMatchObject({
      servedBy: { provider: 'ollama', model: 'qwen3:8b' },
      usage: { input: 12, cachedInput: 4, output: 7 },
      reasoningDone: true,
    });
    expect(assistant()).toMatchObject({ finishReason: 'stop', streaming: false });
    expect(store.getState().activeTurnId).toBeNull();
  });

  it('treats text after thinking as the end of thinking', () => {
    const { begin, feed, assistant } = setup();
    const { turnId } = begin();
    feed(turnId, [{ type: 'reasoning-delta', text: 'hm' }, { type: 'text-delta', text: 'ok' }]);
    expect(stepsOf(assistant())[0]?.reasoningDone).toBe(true);
  });

  it('shows a tool call that arrives only as an end event', () => {
    const { begin, feed, assistant } = setup();
    const { turnId } = begin();
    feed(turnId, [{ type: 'tool-call-end', index: 0, id: 'c1', name: 'now', args: {} }]);
    expect(turnToolCalls(assistant())).toEqual([{ index: 0, id: 'c1', name: 'now', argsText: '', args: {}, done: true }]);
  });

  it('keeps the error and what was said when a turn fails, and lets the next message through', () => {
    const { store, begin, feed, assistant } = setup();
    const { turnId } = begin();
    feed(turnId, [{ type: 'error', error: { kind: 'auth', status: 401, message: 'invalid key' } }]);
    expect(assistant()).toMatchObject({ error: { kind: 'auth', status: 401 }, streaming: true });
    expect(store.getState().activeTurnId).toBe(turnId);

    feed(turnId, [{ type: 'finish', reason: 'error' }]);
    expect(assistant()).toMatchObject({ error: { kind: 'auth', message: 'invalid key' }, finishReason: 'error', streaming: false });
    expect(store.getState().activeTurnId).toBeNull();
    expect(store.getState().stale).toBe(false);
    expect(store.getState().beginTurn('retry', MODEL)?.text).toBe('retry');
  });

  it('keeps the task figures beside the conversation', () => {
    const { store, begin, feed } = setup();
    const { turnId } = begin();
    const totals = { input: 10, output: 2, costKnown: true, costUsd: 0.01, calls: 1 };
    const limits = { perTaskCostUsd: 1, perDayCostUsd: 5, perTaskTokens: 1, perDayTokens: 1, maxWorkers: 1, maxDepth: 1, maxRetries: 1, stepBudget: 1, extraRounds: { chat: 3, scheduled: 1, subagent: 0 } };
    const snapshot = { task: totals, bot: totals, day: totals, limits, context: { used: 500, budget: 8000, estimated: true, parts: { system: 1, tools: 1, messages: 1, note: 0, overhead: 0 } } };
    feed(turnId, [{ type: 'meter', snapshot }]);
    expect(store.getState().meter).toEqual(snapshot);
  });

  it('ignores events for an unknown turn id', () => {
    const { store, begin, feed, assistant } = setup();
    feed('nobody', [{ type: 'text-delta', text: 'x' }, { type: 'finish', reason: 'stop' }]);
    expect(store.getState().messages).toHaveLength(0);

    const { turnId } = begin();
    const before = store.getState();
    feed('someone-else', [{ type: 'text-delta', text: 'x' }, { type: 'finish', reason: 'stop' }]);
    expect(store.getState()).toBe(before);
    expect(turnText(assistant())).toBe('');
    expect(store.getState().activeTurnId).toBe(turnId);
  });
});

describe('P-050: events are accepted by turn id', () => {
  it('after Stop and an immediate new message, a late event of the old turn is dropped', () => {
    const { store, begin, feed } = setup();
    const old = begin('first');
    feed(old.turnId, [{ type: 'text-delta', text: 'partial' }]);
    expect(store.getState().abortTurn()).toBe(old.turnId);

    // Sent at once, before the host has said anything about the stop.
    const next = begin('second');
    const before = store.getState();
    feed(old.turnId, [
      { type: 'text-delta', text: ' LATE' },
      { type: 'tool-call-end', index: 0, id: 'c', name: 'write_file', args: {} },
      { type: 'tool-result', callId: 'c', name: 'write_file', ok: true, status: 'ok', summary: 'late' },
      { type: 'status', kind: 'notice', text: 'late notice' },
      { type: 'turn-end', exit: 'cancelled_stream', outcome: 'stopped', resumable: true },
      { type: 'finish', reason: 'aborted' },
    ]);
    // Not one of them changed anything, and the new turn is still the running one.
    expect(store.getState()).toBe(before);
    expect(store.getState().activeTurnId).toBe(next.turnId);

    const turns = store.getState().messages.filter((m): m is AssistantMessage => m.role === 'assistant');
    expect(turns.map((t) => turnText(t))).toEqual(['partial', '']);
    expect(turns[0]).toMatchObject({ finishReason: 'aborted', streaming: false });
    expect(turns[0]?.end).toBeUndefined();

    feed(next.turnId, [{ type: 'text-delta', text: 'fresh' }, { type: 'finish', reason: 'stop' }]);
    expect(turnText(store.getState().messages.at(-1) as AssistantMessage)).toBe('fresh');
  });

  it('ends the turn locally on Stop; afterwards it may only say how it ended', () => {
    const { store, begin, feed, assistant } = setup();
    const { turnId } = begin();
    feed(turnId, [{ type: 'text-delta', text: 'partial' }]);

    expect(store.getState().abortTurn()).toBe(turnId);
    expect(store.getState().activeTurnId).toBeNull();
    expect(assistant()).toMatchObject({ finishReason: 'aborted', streaming: false });

    feed(turnId, [
      { type: 'text-delta', text: ' late' },
      { type: 'tool-call-end', index: 0, id: 'c', name: 'run_command', args: {} },
      { type: 'turn-end', exit: 'cancelled_stream', outcome: 'stopped', open: { done: 1, total: 4 }, resumable: true },
      { type: 'finish', reason: 'aborted' },
    ]);
    expect(turnText(assistant())).toBe('partial');
    expect(turnToolCalls(assistant())).toEqual([]);
    expect(assistant().end).toEqual({ exit: 'cancelled_stream', outcome: 'stopped', open: { done: 1, total: 4 }, resumable: true });
    expect(store.getState().abortTurn()).toBeNull();

    // Once it has said how it ended it has nothing more to say.
    feed(turnId, [{ type: 'turn-end', exit: 'completed', outcome: 'done', resumable: false }]);
    expect(assistant().end?.outcome).toBe('stopped');
  });

  it('leaves a turn behind when a new chat is started, and draws none of its later events', () => {
    const { store, begin, feed } = setup();
    const { turnId, sessionId } = begin();
    expect(store.getState().newChat()).toBe(turnId);
    expect(store.getState().messages).toHaveLength(0);
    expect(store.getState().sessionId).not.toBe(sessionId);
    expect(store.getState().activeTurnId).toBeNull();

    feed(turnId, [{ type: 'text-delta', text: 'late' }, { type: 'finish', reason: 'stop' }]);
    expect(store.getState().messages).toHaveLength(0);
    expect(store.getState().newChat()).toBeNull();
  });
});

describe('chat store: adding to a running task', () => {
  it('queues the message for the running turn and shows it as added once the host says so', () => {
    const { store, begin, feed } = setup();
    expect(store.getState().queueSteer('too early')).toBeNull();
    const { turnId } = begin('write the letter');
    expect(store.getState().queueSteer('  ')).toBeNull();
    expect(store.getState().queueSteer('sign it as Sam')).toBe(turnId);
    expect(store.getState().queuedSteers).toMatchObject([{ turnId, text: 'sign it as Sam' }]);
    // Not part of the conversation until the model is actually given it.
    expect(store.getState().messages.filter((m) => m.role === 'user')).toHaveLength(1);

    feed(turnId, [{ type: 'text-delta', text: 'Dear…' }, { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' }, { type: 'steer-injected', text: 'sign it as Sam' }]);
    expect(store.getState().queuedSteers).toEqual([]);
    expect(store.getState().messages.filter((m) => m.role === 'user')).toMatchObject([{ text: 'write the letter' }, { text: 'sign it as Sam', steered: true }]);
    expect(store.getState().activeTurnId).toBe(turnId);

    feed(turnId, [{ type: 'text-delta', text: 'Yours, Sam' }, { type: 'finish', reason: 'stop' }]);
    expect(turnText(store.getState().messages.at(-1) as AssistantMessage)).toBe('Yours, Sam');
  });

  it('says so when the task ended or was stopped before the message could be added', () => {
    const { store, begin } = setup();
    begin();
    store.getState().queueSteer('one more thing');
    store.getState().abortTurn();
    expect(store.getState().queuedSteers).toMatchObject([{ text: 'one more thing', missed: true }]);
    begin('next');
    expect(store.getState().queuedSteers).toEqual([]);
  });
});

describe('P-237: per-chat controls', () => {
  it('returns only what changed, to be sent to the host, also while a turn runs', () => {
    const { store, begin } = setup();
    expect(store.getState().controls).toEqual({ permissionMode: 'ask', thinking: 'auto' });
    expect(store.getState().setControls({ permissionMode: 'ask' })).toBeNull();

    begin('a long task');
    expect(store.getState().setControls({ permissionMode: 'locked', thinking: 'auto' })).toEqual({ permissionMode: 'locked' });
    expect(store.getState().setControls({ thinking: 'on' })).toEqual({ thinking: 'on' });
    expect(store.getState().controls).toEqual({ permissionMode: 'locked', thinking: 'on' });
    // The running turn is untouched: the host applies the change from its next step.
    expect(store.getState().activeTurnId).not.toBeNull();
  });

  it('a chat with no level of its own runs at its bot\'s: choosing anything but the level shown is a change, the store\'s starting value included', () => {
    const { store } = setup();
    expect(store.getState().modeChosen).toBe(false);
    // The bot is at "Trusted", so that is what the picker showed. Choosing it again changes nothing.
    expect(store.getState().setControls({ permissionMode: 'trusted' }, 'trusted')).toBeNull();
    expect(store.getState().modeChosen).toBe(false);
    // "Ask for everything" is what the store starts with, and for this chat it is a change that must reach the host.
    expect(store.getState().setControls({ permissionMode: 'ask' }, 'trusted')).toEqual({ permissionMode: 'ask' });
    expect(store.getState().modeChosen).toBe(true);
    expect(store.getState().controls.permissionMode).toBe('ask');
    // A group shows no level until one is chosen: whatever is chosen is a change.
    store.getState().newGroupChat('office');
    expect(store.getState().modeChosen).toBe(false);
    expect(store.getState().setControls({ permissionMode: 'ask' }, null)).toEqual({ permissionMode: 'ask' });
    expect(store.getState().modeChosen).toBe(true);
    // Thinking alone never makes the level the chat's own.
    store.getState().newChat();
    expect(store.getState().setControls({ thinking: 'on' }, 'trusted')).toEqual({ thinking: 'on' });
    expect(store.getState().modeChosen).toBe(false);
  });

  it('a stored conversation says whether its level is its own', () => {
    const { store } = setup();
    const view = { id: 's-own', botId: 'assistant', title: 'T', items: [], controls: { permissionMode: 'full' as const, thinking: 'auto' as const } };
    store.getState().openSession('s-own');
    store.getState().acceptView('s-own', { ...view, ownMode: true });
    expect(store.getState()).toMatchObject({ modeChosen: true, controls: { permissionMode: 'full' } });
    store.getState().openSession('s-bot');
    store.getState().acceptView('s-bot', { ...view, id: 's-bot', controls: { permissionMode: 'ask', thinking: 'auto' } });
    expect(store.getState().modeChosen).toBe(false);
  });

  it('starts a new chat with the usual switches again', () => {
    const { store } = setup();
    store.getState().setControls({ permissionMode: 'auto' });
    store.getState().pinModel('a/b');
    store.getState().newChat();
    expect(store.getState().controls).toEqual({ permissionMode: 'ask', thinking: 'auto' });
    expect(store.getState().pinnedModel).toBeNull();
  });
});

describe('chat store: conversations survive a reload', () => {
  it('remembers the open conversation once something was sent, and reopens it', () => {
    const memory = memoryOf();
    const first = setup(memory);
    const { sessionId } = first.begin('hello');
    expect(JSON.parse(memory.data[SESSION_MEMORY_KEY] ?? '{}')).toEqual({ id: sessionId, readOnly: false });

    // The page reloads: a new store, the same session storage.
    const second = setup(memory);
    expect(second.store.getState()).toMatchObject({ sessionId, loading: true, messages: [] });

    second.store.getState().acceptView(sessionId, viewOf(sessionId));
    const state = second.store.getState();
    expect(state.loading).toBe(false);
    expect(state.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(turnText(state.messages[1] as AssistantMessage)).toBe('hi there');
    expect(state.controls).toEqual({ permissionMode: 'locked', thinking: 'on' });
    // And the next message goes to that same conversation.
    expect(second.begin('again').sessionId).toBe(sessionId);
  });

  it('starts fresh when nothing usable was remembered', () => {
    for (const junk of ['not json', '{"id":"../../etc"}', '{"id":42}', 'null']) {
      const { store } = setup(memoryOf({ [SESSION_MEMORY_KEY]: junk }));
      expect(store.getState().loading).toBe(false);
      expect(store.getState().sessionId).toMatch(/^id-\d+$/);
    }
  });

  it('ignores an answer for another conversation, and one that arrives after a message was sent', () => {
    const { store, begin } = setup();
    store.getState().openSession('stored-1');
    store.getState().acceptView('stored-2', viewOf('stored-2'));
    expect(store.getState().messages).toHaveLength(0);
    expect(store.getState().loading).toBe(true);

    begin('typed while it loaded');
    store.getState().acceptView('stored-1', viewOf('stored-1'));
    expect(store.getState().messages.map((m) => (m.role === 'user' ? m.text : ''))).toEqual(['typed while it loaded', '']);
  });

  it('treats "nothing stored" as an empty conversation', () => {
    const { store } = setup();
    store.getState().openSession('gone');
    store.getState().acceptView('gone', null);
    expect(store.getState()).toMatchObject({ loading: false, messages: [], sessionId: 'gone' });
  });

  it('opens a routine or helper conversation for reading only', () => {
    const memory = memoryOf();
    const { store } = setup(memory);
    store.getState().openSession('routine-abc', true);
    store.getState().acceptView('routine-abc', viewOf('routine-abc'));
    expect(store.getState().readOnly).toBe(true);
    expect(store.getState().beginTurn('hello?', MODEL)).toBeNull();
    expect(store.getState().beginTurn('', MODEL, { resume: true })).toBeNull();
    // Still read-only after a reload.
    expect(setup(memory).store.getState()).toMatchObject({ sessionId: 'routine-abc', readOnly: true });
    store.getState().newChat();
    expect(store.getState().readOnly).toBe(false);
  });

  it('asks for the stored conversation again when the host that ran the turn was lost, and keeps what was on screen when nothing of the reply was saved', () => {
    const { store, begin, feed } = setup();
    const { turnId, sessionId } = begin('long job');
    feed(turnId, [
      { type: 'text-delta', text: 'half of an ans' },
      { type: 'error', error: { kind: 'unknown', message: HOST_LOST_MESSAGE } },
      { type: 'finish', reason: 'error' },
    ]);
    expect(store.getState().stale).toBe(true);

    // The host had only the user's message on disk when it went away.
    store.getState().acceptView(sessionId, viewOf(sessionId, { items: [{ type: 'user', id: 'u1', text: 'long job' }] }));
    const state = store.getState();
    expect(state.stale).toBe(false);
    expect(state.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    const turn = state.messages.at(-1) as AssistantMessage;
    // The partial text stays, with the explanation, and is not a finished answer.
    expect(turnText(turn)).toBe('half of an ans');
    expect(stepsOf(turn)[0]?.error?.message).toBe(HOST_LOST_MESSAGE);
    expect(turn).toMatchObject({ streaming: false, finishReason: 'error' });
    expect(turn.end).toBeUndefined();
  });

  it('shows what the host did save of a lost turn, with the explanation', () => {
    const { store, begin, feed } = setup();
    const { turnId, sessionId } = begin('long job');
    feed(turnId, [
      { type: 'text-delta', text: 'Step one done.' },
      { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
      { type: 'text-delta', text: 'half of step tw' },
      { type: 'error', error: { kind: 'unknown', message: HOST_LOST_MESSAGE } },
      { type: 'finish', reason: 'error' },
    ]);
    store.getState().acceptView(
      sessionId,
      viewOf(sessionId, {
        items: [
          { type: 'user', id: 'u1', text: 'long job' },
          { type: 'assistant', id: 'a1', turnId, text: 'Step one done.', toolCalls: [], finishReason: 'tool-calls' },
        ],
      }),
    );
    const turn = store.getState().messages.at(-1) as AssistantMessage;
    // The half-written second step was never saved, so the model will not remember it either.
    expect(turnText(turn)).toBe('Step one done.');
    expect(turn.error?.message).toBe(HOST_LOST_MESSAGE);
    expect(store.getState().messages).toHaveLength(2);
  });

  it('does not carry a lost turn into another conversation', () => {
    const { store, begin, feed } = setup();
    const { turnId } = begin('long job');
    feed(turnId, [{ type: 'error', error: { kind: 'unknown', message: HOST_LOST_MESSAGE } }, { type: 'finish', reason: 'error' }]);
    store.getState().openSession('other');
    store.getState().acceptView('other', viewOf('other'));
    expect(store.getState().messages).toHaveLength(2);
    expect((store.getState().messages.at(-1) as AssistantMessage).error).toBeUndefined();
  });

  it('notes the task of a finished turn so its file changes can be undone', () => {
    const { store, begin, feed, assistant } = setup();
    const { turnId } = begin();
    feed(turnId, [{ type: 'finish', reason: 'stop' }]);
    store.getState().setTaskId(turnId, 'task-9');
    expect(assistant().taskId).toBe('task-9');
    store.getState().setTaskId('another-turn', 'task-10');
    expect(assistant().taskId).toBe('task-9');
  });
});

describe('chat store: group chats and side chats', () => {
  it('a group conversation has an id that says so, sends every message to its group, and is remembered across a reload', () => {
    const memory = memoryOf();
    const { store, begin } = setup(memory);
    store.getState().newGroupChat('team');
    const sessionId = store.getState().sessionId;
    expect(sessionId).toMatch(/^group-/);
    expect(sessionId.length).toBeLessThanOrEqual(64);
    const first = begin('@Sales what sold?');
    expect(first).toMatchObject({ sessionId, groupId: 'team', text: '@Sales what sold?' });
    store.getState().applyEvent({ turnId: first.turnId, event: { type: 'text-delta', text: 'Shoes.' }, speaker: { botId: 'sales', name: 'Sales' } });
    store.getState().applyEvent({ turnId: first.turnId, event: { type: 'text-delta', text: 'Noted.' }, speaker: { botId: 'books', name: 'Books' } });
    store.getState().applyEvent({ turnId: first.turnId, event: { type: 'finish', reason: 'stop' }, speaker: { botId: 'books', name: 'Books' } });
    const said = store.getState().messages.flatMap((m) => (m.role === 'assistant' ? [[m.speaker?.botId, m.parts.map((p) => (p.kind === 'step' ? p.text : '')).join('')]] : []));
    expect(said).toEqual([['sales', 'Shoes.'], ['books', 'Noted.']]);
    // The next message goes to the same group.
    expect(begin('and hats?')).toMatchObject({ sessionId, groupId: 'team' });

    // After a reload the conversation is still the group's.
    const again = createChatStore({ newId: () => 'x', memory });
    expect(again.getState()).toMatchObject({ sessionId, groupId: 'team', readOnly: false });
    // A new ordinary chat is not.
    again.getState().newChat();
    expect(again.getState().groupId).toBeNull();
    expect(createChatStore({ newId: () => 'y', memory }).getState().groupId).toBeNull();
  });

  it('opening a stored group conversation keeps its group, and opening anything else clears it', () => {
    const { store, begin } = setup();
    store.getState().openSession('group-old', false, 'team');
    store.getState().acceptView('group-old', null);
    expect(begin('hello again')).toMatchObject({ sessionId: 'group-old', groupId: 'team' });
    store.getState().applyEvent({ turnId: store.getState().activeTurnId ?? '', event: { type: 'finish', reason: 'stop' } });
    store.getState().openSession('plain-chat');
    store.getState().acceptView('plain-chat', null);
    expect(begin('hi')).not.toHaveProperty('groupId');
  });

  it('a side chat says what it is about with its first message only, to the bot it was opened with', () => {
    const { store, begin, feed } = setup();
    store.getState().newSideChat({ sessionId: 'task-9', taskId: 'task:9' }, 'clerk');
    expect(store.getState()).toMatchObject({ botId: 'clerk', sideOf: { sessionId: 'task-9', taskId: 'task:9' }, groupId: null });
    const first = begin('why did this stop?');
    expect(first).toMatchObject({ botId: 'clerk', sideOf: { sessionId: 'task-9', taskId: 'task:9' } });
    expect(first.sessionId).not.toMatch(/^(group|task)-/);
    feed(first.turnId, [{ type: 'text-delta', text: 'Because.' }, { type: 'finish', reason: 'stop' }]);
    // The host recorded it with the first message; it is not said again.
    expect(begin('and then?')).not.toHaveProperty('sideOf');
    expect(store.getState().sideOf).toBeNull();
  });
});
