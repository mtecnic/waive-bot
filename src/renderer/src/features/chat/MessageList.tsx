import { useLayoutEffect, useRef, useState } from 'react';
import type { MeterSnapshot } from '../../../../shared/budgets';
import { RUNNER_NOT_RUNNING } from '../../../../shared/runtime';
import { useAppStore } from '../../state/appStore';
import { OPEN_FILE_EVENT } from '../canvas/canvasLogic';
import { ReadAloud } from '../voice/ReadAloud';
import { UndoTaskButton } from '../files/UndoTaskButton';
import { splitAttachments } from '../onboarding/attachments';
import { copy } from '../onboarding/copy';
import { askForSection } from '../settings/focus';
import { errorWords } from './errorMessages';
import { Markdown } from './MarkdownView';
import type { AssistantMessage, ChatItem, PlanView, QueuedSteer, StatusPart, StepPart, TodoView, ToolCallView, UserMessage } from './model';
import {
  END_COPY,
  PASSING_STATUS,
  RESULT_WORDS,
  SERVED_BY,
  SERVED_BY_HINT,
  STATUS_LABELS,
  STEER_COPY,
  TOOL_COPY,
  endingLine,
  pausedText,
  roundText,
  toolCardState,
  toolLine,
  toolSubject,
} from './statusCopy';
import './chat.css';

// How close to the bottom still counts as "following the stream".
const STICK_THRESHOLD_PX = 48;
/** Lines of a result shown before "Show details" in simple mode. */
const SIMPLE_PREVIEW_LINES = 4;

function formatArgs(call: ToolCallView): string {
  if (call.args !== undefined) {
    try {
      return JSON.stringify(call.args, null, 2);
    } catch {
      return call.argsText;
    }
  }
  // A stored conversation keeps the request as the model wrote it; laid out, it reads the same as it did live.
  try {
    const parsed: unknown = JSON.parse(call.argsText);
    if (typeof parsed === 'object' && parsed !== null) return JSON.stringify(parsed, null, 2);
  } catch {
    // Not complete yet, or not JSON at all: shown as it is.
  }
  return call.argsText;
}

/**
 * Tools whose output is what the user asked to see: a file's text, a listing,
 * a command's output, a page. For every other tool the one-line summary says
 * it all, and what came back is wording meant for the model.
 */
const OUTPUT_TOOLS = new Set(['read_file', 'list_files', 'search_files', 'run_command', 'web_fetch', 'memory_search']);

function firstLines(text: string, lines: number): { text: string; cut: boolean } {
  const all = text.split('\n');
  if (all.length <= lines) return { text, cut: false };
  return { text: all.slice(0, lines).join('\n'), cut: true };
}

/**
 * One action the bot asked for: what it was in plain words, how it went and
 * a look at what came back. Everything here is text from the model or from a
 * tool and is drawn as text, never as markup.
 */
function ToolCallCard({ call, simple, turnOver }: { call: ToolCallView; simple: boolean; turnOver: boolean }) {
  const setView = useAppStore((s) => s.setView);
  const state = toolCardState(call, turnOver);
  const args = formatArgs(call);
  const subject = toolSubject(call);
  const result = call.result;
  // A result that brings its own "Not done: …" sentence says more than the one-word status, so the word is
  // left out; and a summary that only repeats the word is not shown under it ("Stopped / Stopped").
  const ownWords = result !== undefined && !result.ok && /^Not (?:done|run)\b/.test(result.summary);
  const resultWord = result !== undefined && !result.ok && !ownWords ? RESULT_WORDS[result.status] : undefined;
  const summaryRepeats = result !== undefined && resultWord !== undefined && result.summary.trim().replace(/\.$/, '').toLowerCase() === resultWord.toLowerCase();
  const preview = result?.preview ?? '';
  const showInline = result?.ok === true && OUTPUT_TOOLS.has(call.name);
  const short = showInline ? firstLines(preview, SIMPLE_PREVIEW_LINES) : { text: '', cut: preview !== '' };
  const command = result?.ui?.kind === 'command' ? result.ui : undefined;
  const writtenFile = result?.ok === true && result.ui?.kind === 'file' && result.ui.change !== 'deleted' && result.ui.path !== '' ? result.ui : undefined;

  return (
    <div className={`tool-card tool-card-${state}`} data-testid="tool-call" data-tool-status={state} data-tool-name={call.name}>
      <div className="tool-card-head">
        <span className="tool-name">{toolLine(call, state)}</span>
        {subject !== null && <span className="tool-subject">{subject}</span>}
        {state === 'writing' && <span className="muted">{TOOL_COPY.writing}</span>}
        {state === 'not-run' && <span className="muted">{TOOL_COPY.notRun}</span>}
        {resultWord !== undefined && <span className="muted">{resultWord}</span>}
      </div>
      {state === 'waiting' && (
        <div className="tool-waiting" role="status">
          <span>{TOOL_COPY.waitingApproval}</span>
          <button
            type="button"
            className="primary"
            data-testid="tool-open-approval"
            onClick={() => {
              setView('approvals');
            }}
          >
            {TOOL_COPY.openApproval}
          </button>
        </div>
      )}
      {call.runSummary !== undefined && result === undefined && <div className="tool-summary">{call.runSummary}</div>}
      {result !== undefined && result.summary !== '' && !summaryRepeats && (
        <div className="tool-summary" data-testid="tool-summary">
          {result.summary}
        </div>
      )}
      {/* A file the bot wrote can be looked at beside the conversation. The pane asks the host for the file by this
          path, and the host resolves it inside the bot's own folder like any other path. */}
      {writtenFile !== undefined && (
        <button type="button" className="ob-link" data-testid="tool-open-file" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_FILE_EVENT, { detail: { path: writtenFile.path } }))}>
          Open this file
        </button>
      )}
      {command !== undefined && !simple && (
        <div className="muted" data-testid="tool-exit">
          {command.timedOut ? 'Stopped after taking too long' : command.exitCode === null ? 'Did not finish' : `Finished with code ${String(command.exitCode)}`}
        </div>
      )}
      {simple ? (
        <>
          {short.text !== '' && (
            <pre className="tool-preview" data-testid="tool-preview">
              {short.text}
              {short.cut ? '\n…' : ''}
            </pre>
          )}
          {(args !== '' || short.cut) && (
            // Simple mode keeps the raw request and the full output out of the way but one tap from view.
            <details className="ob-tool-details">
              <summary>{TOOL_COPY.showDetails}</summary>
              {args !== '' && (
                <>
                  <div className="muted">{TOOL_COPY.asked}</div>
                  <pre className="tool-args">{args}</pre>
                </>
              )}
              {short.cut && (
                <>
                  <div className="muted">{TOOL_COPY.output}</div>
                  <pre className="tool-preview">{preview}</pre>
                </>
              )}
            </details>
          )}
        </>
      ) : (
        <>
          {args !== '' && <pre className="tool-args">{args}</pre>}
          {preview !== '' && (
            <pre className="tool-preview" data-testid="tool-preview">
              {preview}
            </pre>
          )}
        </>
      )}
      {call.argsError !== undefined && (
        <div className="inline-error">
          {TOOL_COPY.badArgs}
          {!simple && ` ${call.argsError}`}
        </div>
      )}
    </div>
  );
}

/** Asks the main process to open an address; it opens only the few sites on the app's own list. */
function openAllowedLink(url: string): void {
  void window.waivebot.app.openExternal(url).catch(() => false);
}

function ErrorLine({ error, simple }: { error: NonNullable<StepPart['error']>; simple: boolean }) {
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const words = errorWords(error, simple);
  return (
    <div className="inline-error" role="alert" data-testid="chat-error" data-error-kind={error.kind}>
      <div>{words.headline}</div>
      {words.detail !== undefined && (
        <div className="error-detail" data-testid="chat-error-detail">
          {words.detail}
        </div>
      )}
      {words.offerSettings && (
        <button type="button" className="ob-link" data-testid="chat-error-settings" onClick={() => setSettingsOpen(true)}>
          Open Settings
        </button>
      )}
      {error.message === RUNNER_NOT_RUNNING && <StartRunner />}
    </div>
  );
}

/**
 * Beside "the built-in model runner is not running": the button that starts
 * it, so the owner does not have to find the page. It does what "Start" on
 * that page does and says how it went; sending again is left to the owner.
 */
function StartRunner() {
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [state, setState] = useState<'idle' | 'starting' | 'ready' | 'slow' | 'failed'>('idle');
  const start = async (): Promise<void> => {
    setState('starting');
    try {
      const settings = useAppStore.getState().settings;
      // Switched on first: the app stops a runner whose switch is off.
      if (settings !== null && !settings.runtime.enabled && !(await saveSettings({ ...settings, runtime: { ...settings.runtime, enabled: true } }))) {
        setState('failed');
        return;
      }
      const status = await window.waivebot.runtime.start();
      setState(status.state === 'ready' ? 'ready' : status.state === 'starting' ? 'slow' : 'failed');
    } catch {
      setState('failed');
    }
  };
  return (
    <div className="error-detail" data-testid="chat-error-runner">
      {(state === 'idle' || state === 'starting') && (
        <button type="button" data-testid="chat-error-start-runner" disabled={state === 'starting'} onClick={() => void start()}>
          {state === 'starting' ? 'Starting…' : 'Start the built-in model runner'}
        </button>
      )}
      {state === 'ready' && <span role="status">It is running now. Send your message again.</span>}
      {state === 'slow' && <span role="status">It is starting and loading its model, which can take a few minutes. Send your message again when Settings shows it as ready.</span>}
      {state === 'failed' && (
        <span role="status">
          It could not be started from here.{' '}
          <button type="button" className="ob-link" data-testid="chat-error-runner-settings" onClick={() => setSettingsOpen(true)}>
            Open Settings
          </button>
        </span>
      )}
    </div>
  );
}

/** A line the app wrote itself. Drawn unlike the bot's words on purpose. */
function StatusLine({ part }: { part: StatusPart }) {
  const passing = PASSING_STATUS.has(part.statusKind);
  return (
    <div
      className={passing ? 'run-status run-status-passing' : 'run-status'}
      role="status"
      data-testid="run-status"
      data-kind={part.statusKind}
    >
      <span className="run-status-label">{STATUS_LABELS[part.statusKind]}</span>
      <span className="run-status-text">{part.text}</span>
    </div>
  );
}

function Step({ step, simple, turnOver, isLast }: { step: StepPart; simple: boolean; turnOver: boolean; isLast: boolean }) {
  const { usage } = step;
  return (
    <>
      {step.requested !== undefined && step.servedBy !== undefined && (
        <div className="served-by" data-testid="served-by" title={SERVED_BY_HINT}>
          {SERVED_BY(step.servedBy.model)}
        </div>
      )}
      {step.reasoning !== '' && (
        // Open while the model is thinking, folded away once the answer starts.
        <details className="reasoning" open={!step.reasoningDone}>
          <summary>{simple ? 'Thinking' : 'Reasoning'}</summary>
          <div className="reasoning-text">{step.reasoning}</div>
        </details>
      )}
      {step.text !== '' && (
        <div className="message-text message-markdown">
          <Markdown text={step.text} openLink={openAllowedLink} />
        </div>
      )}
      {step.toolCalls.map((call) => (
        <ToolCallCard key={`${String(call.index)}:${call.id}`} call={call} simple={simple} turnOver={turnOver} />
      ))}
      {step.error !== undefined && <ErrorLine error={step.error} simple={simple} />}
      {isLast && turnOver && step.finishReason === 'length' && <div className="muted">{END_COPY.cutOff}</div>}
      {step.finishReason === 'content-filter' && <div className="muted">{END_COPY.filtered}</div>}
      {usage !== undefined && !simple && (
        <div className="usage" data-testid="usage">
          {usage.input.toLocaleString()} tokens in
          {usage.cachedInput !== undefined && usage.cachedInput > 0 ? ` (${usage.cachedInput.toLocaleString()} cached)` : ''}
          {' · '}
          {usage.output.toLocaleString()} out
        </div>
      )}
    </>
  );
}

interface TurnProps {
  message: AssistantMessage;
  simple: boolean;
  extraRounds: number;
  /** Set on the newest turn only, and only when it can be carried on. */
  onContinue?: (() => void) | undefined;
  /** False for all but the last block of a turn, so one task has one undo. */
  showUndo: boolean;
}

function AssistantBubble({ message, simple, extraRounds, onContinue, showUndo }: TurnProps) {
  const setView = useAppStore((s) => s.setView);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const settings = useAppStore((s) => s.settings);
  const turnOver = !message.streaming;
  const waiting = message.streaming && message.parts.every((p) => p.kind === 'step' && p.text === '' && p.reasoning === '' && p.toolCalls.length === 0);
  const end = message.end;
  const lastStepAt = message.parts.reduce((at, part, i) => (part.kind === 'step' ? i : at), -1);
  const round = message.streaming ? roundText(message.progress, extraRounds) : null;
  // A turn stopped from here may never hear how the host ended it.
  const stoppedLocally = end === undefined && message.finishReason === 'aborted';
  const ending = end !== undefined ? endingLine(end.outcome, end) : stoppedLocally ? END_COPY.stopped : null;

  return (
    <div className="message message-assistant" data-testid="message-assistant" data-outcome={end?.outcome}>
      {message.speaker !== undefined && (
        <div className="speaker-chip" data-testid={`speaker-${message.speaker.botId}`}>
          {message.speaker.name}
        </div>
      )}
      {message.parts.map((part, i) =>
        part.kind === 'status' ? (
          <StatusLine key={i} part={part} />
        ) : (
          <Step key={i} step={part} simple={simple} turnOver={turnOver} isLast={i === lastStepAt} />
        ),
      )}
      {waiting && <div className="muted">Waiting for the model…</div>}
      {round !== null && (
        <div className="round-indicator muted" data-testid="round-indicator">
          {round}
        </div>
      )}
      {message.error !== undefined && <ErrorLine error={message.error} simple={simple} />}
      {/* Shows nothing unless the owner switched voice on and set up a service that speaks. */}
      {turnOver && settings !== null && settings.voice.enabled && (
        <ReadAloud
          settings={settings}
          text={message.parts
            .map((part) => (part.kind === 'step' ? part.text : ''))
            .filter((text) => text.trim() !== '')
            .join('\n\n')}
        />
      )}
      {end !== undefined && end.outcome === 'paused' && (
        <div className="paused-banner" role="status" data-testid="paused-banner" data-exit={end.exit}>
          <div>
            <strong>{END_COPY.pausedTitle}</strong> <span data-testid="paused-text">{pausedText(end)}</span>
          </div>
          <div className="row">
            {end.exit === 'awaiting_plan_approval' ? (
              <button
                type="button"
                className="primary"
                data-testid="paused-open-approvals"
                onClick={() => {
                  setView('approvals');
                }}
              >
                {END_COPY.openApprovals}
              </button>
            ) : (
              onContinue !== undefined && (
                <button type="button" className="primary" data-testid="continue-run" onClick={onContinue}>
                  {END_COPY.continue}
                </button>
              )
            )}
            {end.exit === 'budget_stop' && (
              <button
                type="button"
                className="ob-link"
                data-testid="open-limits"
                onClick={() => {
                  askForSection('limits');
                  setSettingsOpen(true);
                }}
              >
                {END_COPY.openLimits}
              </button>
            )}
          </div>
        </div>
      )}
      {ending !== null && (
        <div className="turn-ending muted" data-testid="turn-ending">
          <span>{ending}</span>
          {end !== undefined && end.outcome === 'stopped' && end.resumable && onContinue !== undefined && (
            <button type="button" className="ob-link" data-testid="continue-run" onClick={onContinue}>
              {END_COPY.continue}
            </button>
          )}
        </div>
      )}
      {/* Shows itself only when the task really changed files. */}
      {turnOver && showUndo && message.taskId !== undefined && <UndoTaskButton taskId={message.taskId} />}
    </div>
  );
}

/** A sent message, with any attached files folded away under their names. */
function UserBubble({ message }: { message: UserMessage }) {
  const parts = splitAttachments(message.text);
  return (
    <div className="message message-user" data-testid="message-user">
      {parts.map((part, i) =>
        part.kind === 'text' ? (
          <div key={i} className="message-text">
            {part.text}
          </div>
        ) : (
          <details key={i} className="ob-attached" data-testid="message-attachment">
            <summary>{copy.attachmentSummary(part.name)}</summary>
            <div className="message-text ob-attached-text">{part.text}</div>
          </details>
        ),
      )}
      {message.images !== undefined && message.images > 0 && (
        <div className="muted" data-testid="message-images">
          {copy.picturesSent(message.images)}
        </div>
      )}
      {message.steered === true && (
        <div className="steer-note muted" data-testid="steer-note">
          {STEER_COPY.added}
        </div>
      )}
    </div>
  );
}

function QueuedSteerBubble({ steer }: { steer: QueuedSteer }) {
  return (
    <div className="message message-user message-queued" data-testid="steer-queued" data-missed={steer.missed === true}>
      <div className="message-text">{steer.text}</div>
      <div className="steer-note muted">{steer.missed === true ? STEER_COPY.missed : STEER_COPY.waiting}</div>
    </div>
  );
}

const TODO_MARK = { pending: '○', in_progress: '◐', done: '●' } as const;
const TODO_WORD = { pending: 'to do', in_progress: 'doing now', done: 'done' } as const;

/** The bot's own list of what it is working through. Shown in every mode: it is the plainest sign of progress. */
export function TodoCard({ todo }: { todo: TodoView }) {
  if (todo.items.length === 0) return null;
  const done = todo.items.filter((item) => item.status === 'done').length;
  return (
    <div className="todo-card" data-testid="todo-card">
      <div className="todo-head">
        <strong>To do</strong>
        <span className="muted">
          {String(done)} of {String(todo.items.length)} done
        </span>
      </div>
      {todo.deliverable !== undefined && todo.deliverable !== '' && <div className="muted">Aim: {todo.deliverable}</div>}
      <ul className="todo-list">
        {todo.items.map((item) => (
          <li key={item.id} className={`todo-item todo-${item.status}`} data-testid="todo-item" data-status={item.status}>
            <span aria-hidden="true">{TODO_MARK[item.status]}</span>
            <span>{item.text}</span>
            <span className="visually-hidden">({TODO_WORD[item.status]})</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const PLAN_STATE = {
  proposed: 'Waiting for your OK',
  approved: 'You approved this plan',
  rejected: 'You turned this plan down',
} as const;

/** The plan the bot wrote before starting, as steps with their progress. The yes or no is given in Approvals, never here. */
export function PlanCard({ plan }: { plan: PlanView }) {
  const setView = useAppStore((s) => s.setView);
  if (plan.steps.length === 0) return null;
  return (
    <div className="plan-card" data-testid="plan-card" data-plan-state={plan.state}>
      <div className="todo-head">
        <strong>Plan</strong>
        <span className="muted">{PLAN_STATE[plan.state]}</span>
        {plan.state === 'proposed' && (
          <button
            type="button"
            className="ob-link"
            data-testid="plan-open-approval"
            onClick={() => {
              setView('approvals');
            }}
          >
            {TOOL_COPY.openApproval}
          </button>
        )}
      </div>
      <ol className="todo-list">
        {plan.steps.map((step) => (
          <li key={step.n} className={`todo-item todo-${step.status}`} data-testid="plan-step" data-status={step.status}>
            <span aria-hidden="true">{TODO_MARK[step.status]}</span>
            <span>
              {String(step.n)}. {step.text}
            </span>
            <span className="visually-hidden">({TODO_WORD[step.status]})</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** How full the model's working memory is. Numbers are for people who asked for them: never shown in simple mode. */
export function ContextMeter({ meter }: { meter: MeterSnapshot }) {
  const context = meter.context;
  if (context === undefined || !(context.budget > 0)) return null;
  const share = Math.min(1, context.used / context.budget);
  return (
    <div className="context-meter muted" data-testid="context-meter" title="How much of what the model can keep in mind is in use">
      <span className="context-meter-bar" aria-hidden="true">
        <span style={{ width: `${String(Math.round(share * 100))}%` }} />
      </span>
      <span>
        {context.estimated ? 'about ' : ''}
        {context.used.toLocaleString()} of {context.budget.toLocaleString()} tokens in mind
      </span>
    </div>
  );
}

export interface MessageListProps {
  messages: ChatItem[];
  autoScroll: boolean;
  /** Simple mode: raw requests and full outputs are folded away and no counts are shown. */
  simple?: boolean;
  /** Inside the first-run guide, which does the scrolling for the whole column. */
  embedded?: boolean;
  todo?: TodoView | undefined;
  plan?: PlanView | undefined;
  queuedSteers?: readonly QueuedSteer[];
  meter?: MeterSnapshot | null;
  /** How many times a task may carry on by itself, for the round indicator. */
  extraRounds?: number;
  /** Carries on with the newest turn; absent when that is not possible right now. */
  onContinue?: (() => void) | undefined;
}

export function MessageList({
  messages,
  autoScroll,
  simple = false,
  embedded = false,
  todo,
  plan,
  queuedSteers = [],
  meter = null,
  extraRounds = 0,
  onContinue,
}: MessageListProps) {
  const ref = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const count = messages.length + queuedSteers.length;
  const lastCount = useRef(count);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || embedded) return;
    // A message the user just sent always comes into view; after that the list
    // follows the stream only while the user has not scrolled away.
    const grew = count > lastCount.current;
    lastCount.current = count;
    if (grew) stuck.current = true;
    if (grew || (autoScroll && stuck.current)) el.scrollTop = el.scrollHeight;
  }, [messages, count, autoScroll, embedded, todo, plan]);

  const lastIndex = messages.length - 1;
  return (
    <div
      className={embedded ? 'message-list ob-embedded' : 'message-list'}
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD_PX;
      }}
    >
      {messages.map((m, i) =>
        m.role === 'user' ? (
          <UserBubble key={m.id} message={m} />
        ) : (
          <AssistantBubble
            key={m.id}
            message={m}
            simple={simple}
            extraRounds={extraRounds}
            onContinue={i === lastIndex && m.end?.resumable === true ? onContinue : undefined}
            showUndo={!messages.slice(i + 1).some((later) => later.role === 'assistant' && later.turnId === m.turnId)}
          />
        ),
      )}
      {queuedSteers.map((steer) => (
        <QueuedSteerBubble key={steer.id} steer={steer} />
      ))}
      {plan !== undefined && <PlanCard plan={plan} />}
      {todo !== undefined && <TodoCard todo={todo} />}
      {!simple && meter !== null && <ContextMeter meter={meter} />}
    </div>
  );
}
