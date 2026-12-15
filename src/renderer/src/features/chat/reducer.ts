import type { StreamEvent } from '../../../../shared/events';
import type { SessionItem, SessionView } from '../../../../shared/sessions';
import { emptyDisplay, emptyStep, emptyTurn } from './model';
import type { AssistantMessage, ChatDisplay, ChatItem, StepPart, ToolCallView, TurnPart } from './model';

/**
 * Pure functions that turn host events, or a stored conversation, into what
 * the chat column draws. Both routes must give the same picture, so that a
 * conversation looks the same after a reload as it did while it ran.
 */

function upsertToolCall(
  calls: ToolCallView[],
  index: number,
  update: (existing: ToolCallView | undefined) => ToolCallView,
): ToolCallView[] {
  const at = calls.findIndex((c) => c.index === index);
  if (at === -1) return [...calls, update(undefined)].sort((a, b) => a.index - b.index);
  return calls.map((c, i) => (i === at ? update(c) : c));
}

function lastPart(turn: AssistantMessage): TurnPart | undefined {
  return turn.parts[turn.parts.length - 1];
}

/** Applies `fn` to the step the model is writing now, starting one when there is none. */
function onOpenStep(turn: AssistantMessage, fn: (step: StepPart) => StepPart): AssistantMessage {
  const last = lastPart(turn);
  if (last !== undefined && last.kind === 'step' && !last.closed) {
    return { ...turn, parts: [...turn.parts.slice(0, -1), fn(last)] };
  }
  return { ...turn, parts: [...turn.parts, fn(emptyStep())] };
}

/** Applies `fn` to the newest step, open or not. Does nothing when the turn has no step. */
function onNewestStep(turn: AssistantMessage, fn: (step: StepPart) => StepPart): AssistantMessage {
  for (let i = turn.parts.length - 1; i >= 0; i -= 1) {
    const part = turn.parts[i];
    if (part !== undefined && part.kind === 'step') {
      return { ...turn, parts: turn.parts.map((p, at) => (at === i ? fn(part) : p)) };
    }
  }
  return turn;
}

function isUntouched(step: StepPart): boolean {
  return step.text === '' && step.reasoning === '' && step.toolCalls.length === 0 && step.error === undefined;
}

function closeOpenStep(turn: AssistantMessage, reason?: StepPart['finishReason']): AssistantMessage {
  const last = lastPart(turn);
  if (last === undefined || last.kind !== 'step' || last.closed) return turn;
  const closed: StepPart = { ...last, closed: true, reasoningDone: true };
  if (reason !== undefined) closed.finishReason = reason;
  return { ...turn, parts: [...turn.parts.slice(0, -1), closed] };
}

/** Events that concern one block of a turn only. Exported for tests. */
export function reduceTurn(turn: AssistantMessage, event: StreamEvent): AssistantMessage {
  switch (event.type) {
    case 'start':
      // One `start` per model call. A second one before the step ended is a
      // retry or another model taking over the same step, not a new step.
      return onOpenStep(turn, (step) => {
        const next: StepPart = { ...step, servedBy: { provider: event.provider, model: event.model } };
        const answered = `${event.provider}/${event.model}`;
        if (event.requested !== undefined && event.requested !== answered) next.requested = event.requested;
        else delete next.requested;
        return next;
      });
    case 'text-delta':
      // Text following reasoning means the model has finished thinking, even
      // when the adapter sends no explicit reasoning-end.
      return onOpenStep(turn, (step) => ({
        ...step,
        text: step.text + event.text,
        reasoningDone: step.reasoningDone || step.reasoning !== '',
      }));
    case 'reasoning-delta':
      return onOpenStep(turn, (step) => ({ ...step, reasoning: step.reasoning + event.text, reasoningDone: false }));
    case 'reasoning-end':
      return onOpenStep(turn, (step) => ({ ...step, reasoningDone: true }));
    case 'text-retract':
      // The host takes back text it already sent: a failed attempt that is
      // being retried, a claim it corrected, or an action written out as text.
      return onNewestStep(turn, (step) => ({
        ...step,
        text: event.chars === undefined ? '' : step.text.slice(0, Math.max(0, step.text.length - event.chars)),
      }));
    case 'tool-call-start':
      return onOpenStep(turn, (step) => ({
        ...step,
        toolCalls: upsertToolCall(step.toolCalls, event.index, (existing) => ({
          ...existing,
          index: event.index,
          id: event.id,
          name: event.name,
          argsText: existing?.argsText ?? '',
          done: false,
        })),
      }));
    case 'tool-call-delta':
      return onOpenStep(turn, (step) => ({
        ...step,
        toolCalls: upsertToolCall(step.toolCalls, event.index, (existing) => ({
          ...existing,
          index: event.index,
          id: existing?.id ?? '',
          name: existing?.name ?? '',
          argsText: (existing?.argsText ?? '') + event.argsText,
          done: false,
        })),
      }));
    case 'tool-call-end':
      return onOpenStep(turn, (step) => ({
        ...step,
        toolCalls: upsertToolCall(step.toolCalls, event.index, (existing) => ({
          ...existing,
          index: event.index,
          id: event.id,
          name: event.name,
          argsText: existing?.argsText ?? '',
          ...(event.args !== undefined ? { args: event.args } : {}),
          ...(event.argsError !== undefined ? { argsError: event.argsError } : {}),
          done: true,
        })),
      }));
    case 'usage': {
      const usage = {
        input: event.input,
        output: event.output,
        ...(event.cachedInput !== undefined ? { cachedInput: event.cachedInput } : {}),
        ...(event.reasoning !== undefined ? { reasoning: event.reasoning } : {}),
      };
      return onNewestStep(turn, (step) => ({ ...step, usage }));
    }
    case 'error': {
      const last = lastPart(turn);
      if (last !== undefined && last.kind === 'step' && !last.closed) {
        return onOpenStep(turn, (step) => ({ ...step, error: event.error }));
      }
      return { ...turn, error: event.error };
    }
    case 'status': {
      const line: TurnPart = { kind: 'status', statusKind: event.kind, text: event.text };
      const last = lastPart(turn);
      // A step that has shown nothing yet is what the notice is about (a retry
      // before any text): the notice reads better above it.
      if (last !== undefined && last.kind === 'step' && !last.closed && isUntouched(last)) {
        return { ...turn, parts: [...turn.parts.slice(0, -1), line, last] };
      }
      return { ...turn, parts: [...turn.parts, line] };
    }
    case 'step-end':
      return { ...closeOpenStep(turn, event.reason), progress: { step: event.step, round: event.round } };
    case 'turn-end': {
      const end: NonNullable<AssistantMessage['end']> = { exit: event.exit, outcome: event.outcome, resumable: event.resumable };
      if (event.open !== undefined) end.open = event.open;
      if (event.reason !== undefined) end.reason = event.reason;
      return { ...turn, end };
    }
    case 'finish': {
      const closed = closeOpenStep(turn);
      const last = lastPart(closed);
      // A step that was opened and never received anything is not worth a row.
      const parts =
        last !== undefined && last.kind === 'step' && isUntouched(last) && last.usage === undefined
          ? closed.parts.slice(0, -1)
          : closed.parts;
      return { ...closed, parts, finishReason: event.reason, streaming: false };
    }
    default:
      return turn;
  }
}

function findLastTurn(messages: ChatItem[], turnId: string): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m !== undefined && m.role === 'assistant' && m.turnId === turnId) return i;
  }
  return -1;
}

/**
 * Joins a host notice about a call to the call it is about. Call ids are only
 * unique while the call is open: small local models hand out "call_0" again
 * at every step, so the newest call with that id that still waits for a
 * result is the one meant.
 */
function patchCall(
  messages: ChatItem[],
  turnId: string,
  callId: string,
  name: string,
  patch: (call: ToolCallView) => ToolCallView,
): ChatItem[] {
  let fallback: { m: number; p: number; c: number } | null = null;
  let target: { m: number; p: number; c: number } | null = null;
  outer: for (let m = messages.length - 1; m >= 0; m -= 1) {
    const message = messages[m];
    if (message === undefined || message.role !== 'assistant' || message.turnId !== turnId) continue;
    for (let p = message.parts.length - 1; p >= 0; p -= 1) {
      const part = message.parts[p];
      if (part === undefined || part.kind !== 'step') continue;
      for (let c = part.toolCalls.length - 1; c >= 0; c -= 1) {
        const call = part.toolCalls[c];
        if (call === undefined || call.id !== callId) continue;
        fallback ??= { m, p, c };
        if (call.result === undefined) {
          target = { m, p, c };
          break outer;
        }
      }
    }
  }
  const at = target ?? fallback;
  if (at === null) {
    // The host ran a call the page never saw being written (one it recovered
    // from the model's text, for instance). It still gets its card.
    const m = findLastTurn(messages, turnId);
    if (m === -1) return messages;
    return messages.map((message, i) => {
      if (i !== m || message.role !== 'assistant') return message;
      const hasStep = message.parts.some((part) => part.kind === 'step');
      const base = hasStep ? message : { ...message, parts: [...message.parts, { ...emptyStep(), closed: true }] };
      return onNewestStep(base, (step) => ({
        ...step,
        toolCalls: [
          ...step.toolCalls,
          patch({ index: step.toolCalls.reduce((n, call) => Math.max(n, call.index + 1), 0), id: callId, name, argsText: '', done: true }),
        ],
      }));
    });
  }
  return messages.map((message, m) => {
    if (m !== at.m || message.role !== 'assistant') return message;
    return {
      ...message,
      parts: message.parts.map((part, p) =>
        p !== at.p || part.kind !== 'step'
          ? part
          : { ...part, toolCalls: part.toolCalls.map((call, c) => (c === at.c ? patch(call) : call)) },
      ),
    };
  });
}

/**
 * Applies one event of turn `turnId` to the display. Events of a turn that is
 * not on screen change nothing; whether a turn may still speak at all is the
 * store's decision.
 */
export function applyTurnEvent(display: ChatDisplay, turnId: string, event: StreamEvent, newId: () => string, speaker?: { botId: string; name: string }): ChatDisplay {
  if (speaker !== undefined) display = forSpeaker(display, turnId, speaker, newId);
  const at = findLastTurn(display.messages, turnId);
  if (at === -1) return display;
  const mapTurn = (fn: (turn: AssistantMessage) => AssistantMessage): ChatItem[] =>
    display.messages.map((m, i) => (i === at && m.role === 'assistant' ? fn(m) : m));

  switch (event.type) {
    case 'tool-run':
      return {
        ...display,
        messages: patchCall(display.messages, turnId, event.callId, event.name, (call) => {
          const next: ToolCallView = { ...call, done: true, phase: event.phase };
          if (event.approvalId !== undefined) next.approvalId = event.approvalId;
          if (event.summary !== undefined) next.runSummary = event.summary;
          return next;
        }),
      };
    case 'tool-result':
      return {
        ...display,
        messages: patchCall(display.messages, turnId, event.callId, event.name, (call) => {
          const next: ToolCallView = { ...call, done: true };
          // The request the call waited on stays named: the card can still say how the owner answered it.
          delete next.phase;
          next.result = { ok: event.ok, status: event.status, summary: event.summary };
          if (event.preview !== undefined) next.result.preview = event.preview;
          if (event.ui !== undefined) next.result.ui = event.ui;
          return next;
        }),
      };
    case 'todo': {
      const todo: NonNullable<ChatDisplay['todo']> = { items: event.items };
      if (event.deliverable !== undefined) todo.deliverable = event.deliverable;
      return { ...display, todo };
    }
    case 'plan':
      return { ...display, plan: { steps: event.steps, state: event.state } };
    case 'steer-injected': {
      // The message now belongs to the conversation, at the point where the
      // model will read it: after what it has done so far, before what follows.
      const queued = display.queuedSteers;
      const match = queued.findIndex((s) => s.turnId === turnId && s.text === event.text);
      const taken = match !== -1 ? match : queued.findIndex((s) => s.turnId === turnId);
      const before = display.messages.slice(0, at + 1).map((m, i) => (i === at && m.role === 'assistant' ? { ...closeOpenStep(m), streaming: false } : m));
      const current = display.messages[at];
      const next = emptyTurn(newId(), turnId);
      if (current !== undefined && current.role === 'assistant' && current.progress !== undefined) next.progress = current.progress;
      return {
        ...display,
        queuedSteers: taken === -1 ? queued : queued.filter((_, i) => i !== taken),
        messages: [...before, { role: 'user', id: newId(), text: event.text, steered: true }, next, ...display.messages.slice(at + 1)],
      };
    }
    case 'finish':
      return {
        ...display,
        messages: mapTurn((turn) => reduceTurn(turn, event)),
        // Whatever was still waiting can no longer be added; the page says so instead of dropping it silently.
        queuedSteers: display.queuedSteers.map((s) => (s.turnId === turnId ? { ...s, missed: true } : s)),
      };
    case 'meter':
      return display;
    default:
      return { ...display, messages: mapTurn((turn) => reduceTurn(turn, event)) };
  }
}

/**
 * In a group chat every event names the bot it belongs to. The newest block
 * of the turn takes that name while it is still empty; when another bot
 * starts to speak, the block of the one before is closed and a new block
 * begins, so each bot's words stand under its own name.
 */
function forSpeaker(display: ChatDisplay, turnId: string, speaker: { botId: string; name: string }, newId: () => string): ChatDisplay {
  const at = findLastTurn(display.messages, turnId);
  const current = at === -1 ? undefined : display.messages[at];
  if (current === undefined || current.role !== 'assistant' || current.speaker?.botId === speaker.botId) return display;
  if (current.speaker === undefined && current.parts.length === 0) {
    return { ...display, messages: display.messages.map((m, i) => (i === at ? { ...current, speaker } : m)) };
  }
  const next = emptyTurn(newId(), turnId);
  next.speaker = speaker;
  const closed: AssistantMessage = { ...closeOpenStep(current), streaming: false };
  return { ...display, messages: [...display.messages.slice(0, at), closed, next, ...display.messages.slice(at + 1)] };
}

type AssistantItem = Extract<SessionItem, { type: 'assistant' }>;

function stepFromItem(item: AssistantItem): StepPart {
  const step: StepPart = {
    kind: 'step',
    text: item.text,
    reasoning: item.reasoning ?? '',
    reasoningDone: true,
    toolCalls: item.toolCalls.map((call, index) => {
      const view: ToolCallView = { index, id: call.id, name: call.name, argsText: call.argsText, done: true };
      if (call.result !== undefined) view.result = { ...call.result };
      return view;
    }),
    closed: true,
  };
  if (item.usage !== undefined) step.usage = { ...item.usage };
  if (item.error !== undefined) step.error = item.error;
  if (item.finishReason !== undefined) step.finishReason = item.finishReason;
  if (item.servedBy !== undefined) step.servedBy = { ...item.servedBy };
  return step;
}

/** The display of a conversation as the host stored it. */
export function fromSessionView(view: SessionView): ChatDisplay {
  const display = emptyDisplay();
  const messages = display.messages;
  /** The block that further items of the same turn join; null once a new message or an ending closed it. */
  let open: AssistantMessage | null = null;
  let seq = 0;
  let lastEnded: AssistantMessage | null = null;

  const block = (turnId: string | undefined, id: string): AssistantMessage => {
    if (open !== null && (turnId === undefined || open.turnId === turnId || open.parts.every((p) => p.kind !== 'step'))) {
      if (turnId !== undefined && open.turnId !== turnId && open.parts.every((p) => p.kind !== 'step')) open.turnId = turnId;
      return open;
    }
    seq += 1;
    open = { role: 'assistant', id: `view-${id}`, turnId: turnId ?? `view-turn-${String(seq)}`, parts: [], streaming: false };
    messages.push(open);
    return open;
  };

  for (const item of view.items) {
    switch (item.type) {
      case 'user': {
        const user: ChatItem = { role: 'user', id: item.id, text: item.text };
        if (item.images !== undefined && item.images > 0) user.images = item.images;
        if (item.steered === true) {
          user.steered = true;
          // A message added to a running task splits its block, exactly as it did on screen.
          const turnId: string | undefined = open === null ? undefined : (open as AssistantMessage).turnId;
          messages.push(user);
          open = null;
          if (turnId !== undefined) block(turnId, item.id);
        } else {
          messages.push(user);
          open = null;
        }
        break;
      }
      case 'assistant': {
        // Another bot speaking starts a block of its own, exactly as it did on screen.
        const speaking = open as AssistantMessage | null;
        if (item.speaker !== undefined && speaking !== null && speaking.parts.length > 0 && speaking.speaker?.botId !== item.speaker.botId) open = null;
        const turn = block(item.turnId, item.id);
        if (item.speaker !== undefined && turn.speaker === undefined) turn.speaker = { ...item.speaker };
        turn.parts.push(stepFromItem(item));
        break;
      }
      case 'status':
        block(undefined, item.id).parts.push({ kind: 'status', statusKind: item.kind, text: item.text });
        break;
      case 'turnEnd': {
        const turn = block(undefined, item.id);
        turn.end = { exit: item.exit, outcome: item.outcome, resumable: false };
        if (item.open !== undefined) turn.end.open = item.open;
        if (item.appClosed === true) turn.end.appClosed = true;
        lastEnded = turn;
        open = null;
        break;
      }
    }
  }

  // Only the newest ending can still be continued, and only while nothing was said after it.
  const newest = messages[messages.length - 1];
  if (view.paused !== undefined && lastEnded !== null && newest === lastEnded) {
    const end = (lastEnded as AssistantMessage).end;
    if (end !== undefined) {
      end.resumable = true;
      if (view.paused.reason !== undefined) end.reason = view.paused.reason;
    }
  }
  if (view.todo !== undefined && view.todo.length > 0) display.todo = { items: view.todo };
  return display;
}

/**
 * The content of a display without anything that only exists while a turn is
 * live (ids, streaming flags, the model's thinking, raw argument text). Two
 * displays with the same comparable form show the same conversation.
 */
export function comparable(display: ChatDisplay): unknown {
  return {
    todo: display.todo?.items ?? [],
    messages: display.messages.map((m) => {
      if (m.role === 'user') {
        return { role: 'user', text: m.text, images: m.images ?? 0, steered: m.steered === true };
      }
      return {
        role: 'assistant',
        ...(m.speaker !== undefined ? { speaker: m.speaker.botId } : {}),
        end: m.end === undefined ? null : { exit: m.end.exit, outcome: m.end.outcome, open: m.end.open ?? null, resumable: m.end.resumable },
        parts: m.parts.map((part) =>
          part.kind === 'status'
            ? { kind: 'status', statusKind: part.statusKind, text: part.text }
            : {
                kind: 'step',
                text: part.text,
                servedBy: part.servedBy ?? null,
                usage: part.usage ?? null,
                finishReason: part.finishReason ?? null,
                error: part.error ?? null,
                toolCalls: part.toolCalls.map((call) => ({ id: call.id, name: call.name, result: call.result ?? null })),
              },
        ),
      };
    }),
  };
}
