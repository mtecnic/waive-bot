import type { ApprovalItem } from '../../../../shared/approvals';
import type { BotDefinition } from '../../../../shared/bots';
import type { BudgetLimits } from '../../../../shared/budgets';
import { GROUP_MAX_MEMBERS, GROUP_MIN_MEMBERS, GroupChat } from '../../../../shared/fleet';
import type { FleetBoard, FleetBotCard, FleetInboxItem, FleetTask } from '../../../../shared/fleet';
import { MIN_ROUTINE_PROMPT_CHARS } from '../../../../shared/routines';
import type { RunSummary } from '../../../../shared/runs';
import type { SessionSummary } from '../../../../shared/sessions';
import { COPY, runKindLabel, runStepLabel, taskStateLabel } from './copy';

/** The most groups the settings keep (see `Settings.groups`). */
export const MAX_GROUPS = 32;

/** A background task's own conversation. The agent host names it this way; the page only opens it. */
export function taskSessionId(taskId: string): string {
  return `task-${taskId}`;
}

export interface RunRow {
  id: string;
  title: string;
  kind: string;
  step: string;
  sessionId: string;
  /** Set when this run is a background task: stopping it goes through the task, so its result says who stopped it. */
  taskId?: string;
  /** The name of the bot whose work started this one. */
  startedBy?: string;
  stopping: boolean;
}

export interface BudgetLine {
  /** "12,400 of 10,000,000 words-worth used today" style line, always present. */
  text: string;
  /** 0..1 of the nearest limit, for the bar. */
  fraction: number;
  over: boolean;
}

export interface BotCardRow {
  botId: string;
  name: string;
  state: FleetBotCard['state'];
  stateLabel: string;
  runs: RunRow[];
  /** Requests of this bot waiting for the owner, from the page's own approvals list. */
  waiting: number;
  budget: BudgetLine;
}

const whole = (n: number): string => Math.max(0, Math.round(n)).toLocaleString('en-US');
const money = (usd: number): string => `$${Math.max(0, usd).toFixed(2)}`;

/** The app-wide limits with a bot's own laid over them: a bot's can only be tighter. */
export function dayLimits(limits: Pick<BudgetLimits, 'perDayTokens' | 'perDayCostUsd'>, own: BotDefinition['limits']): { tokens: number; cost: number } {
  const lower = (base: number, patch: number | undefined): number => (typeof patch === 'number' && Number.isFinite(patch) && patch >= 0 ? Math.min(base, patch) : base);
  return { tokens: lower(limits.perDayTokens, own?.perDayTokens), cost: lower(limits.perDayCostUsd, own?.perDayCostUsd) };
}

/**
 * Today's use against the limit. Tokens are always counted; money only where
 * a price is known, and then it is shown beside the tokens, never in their
 * place: a figure of $0.00 for a model with no price would read as "free".
 */
export function budgetLine(today: FleetBotCard['today'], limit: { tokens: number; cost: number }): BudgetLine {
  const tokenPart = limit.tokens > 0 ? today.tokens / limit.tokens : 0;
  const costPart = today.cost !== undefined && limit.cost > 0 ? today.cost / limit.cost : 0;
  const fraction = Math.min(1, Math.max(tokenPart, costPart, 0));
  // A model on this computer costs nothing: a line of "$0.00 of $5.00" would only be noise.
  const text = `${whole(today.tokens)} of ${whole(limit.tokens)} tokens today${today.cost !== undefined && today.cost > 0 ? ` · ${money(today.cost)} of ${money(limit.cost)}` : ''}`;
  return { text, fraction, over: tokenPart >= 1 || costPart >= 1 };
}

/** Requests that still need the owner: asked while they watch, or put aside by work nobody was watching. */
const OPEN_APPROVAL: ReadonlySet<ApprovalItem['state']> = new Set(['pending', 'queued']);

export function waitingFor(approvals: readonly Pick<ApprovalItem, 'botId' | 'state' | 'sessionId'>[], botId: string): number {
  return approvals.filter((item) => item.botId === botId && OPEN_APPROVAL.has(item.state)).length;
}

function runRow(run: RunSummary, board: Pick<FleetBoard, 'tasks'>, all: readonly RunSummary[]): RunRow {
  const task = board.tasks.find((candidate) => candidate.sessionId === run.sessionId);
  const parent = run.parentId === undefined ? undefined : all.find((other) => other.id === run.parentId);
  return {
    id: run.id,
    title: (task?.title ?? run.title).trim() || 'Untitled',
    kind: runKindLabel(run.kind),
    step: runStepLabel(run),
    sessionId: run.sessionId,
    ...(task !== undefined ? { taskId: task.id } : {}),
    ...(parent !== undefined && parent.botId !== run.botId ? { startedBy: parent.botName } : {}),
    stopping: run.state === 'stopping',
  };
}

/**
 * One card per bot, in the order the owner keeps their bots. A bot with a
 * request waiting is "Waiting for you" even when nothing of it is running:
 * work that ran unseen puts its requests aside and ends, and the owner still
 * has to answer them.
 */
export function botCards(
  board: FleetBoard,
  approvals: readonly Pick<ApprovalItem, 'botId' | 'state' | 'sessionId'>[],
  bots: readonly BotDefinition[],
  limits: Pick<BudgetLimits, 'perDayTokens' | 'perDayCostUsd'>,
): BotCardRow[] {
  const allRuns = board.bots.flatMap((card) => card.runs);
  return board.bots.map((card) => {
    const waiting = waitingFor(approvals, card.botId);
    const state: FleetBotCard['state'] = waiting > 0 ? 'waiting' : card.state;
    const bot = bots.find((candidate) => candidate.id === card.botId);
    return {
      botId: card.botId,
      name: card.name,
      state,
      stateLabel: COPY.state[state],
      runs: card.runs.map((run) => runRow(run, board, allRuns)),
      waiting,
      budget: budgetLine(card.today, dayLimits(limits, bot?.limits)),
    };
  });
}

/** Bots with something going on first and always shown; the resting ones go behind one toggle. */
export function splitCards(cards: readonly BotCardRow[]): { active: BotCardRow[]; resting: BotCardRow[] } {
  return { active: cards.filter((card) => card.state !== 'idle'), resting: cards.filter((card) => card.state === 'idle') };
}

export interface TaskRow {
  id: string;
  title: string;
  botName: string;
  /** Who asked: a bot's name, or "you". */
  from: string;
  state: FleetTask['state'];
  stateLabel: string;
  sessionId: string;
  canStop: boolean;
  summary?: string;
  /** It ended with something left undone that needed the owner's yes. */
  needsOk: boolean;
  /** Requests of this task still wait on the Approvals page. */
  asked: boolean;
  /** What starting the same task once more takes; absent while it is still going or when its bot is gone. */
  again?: { toBotId: string; title: string; prompt: string; originSessionId?: string };
}

/** The request that starts a task once more, exactly as it was given: same bot, same words, the result back to the same conversation. */
export function againRequest(task: Pick<FleetTask, 'toBotId' | 'title' | 'prompt' | 'origin'>): { toBotId: string; title: string; prompt: string; originSessionId?: string } {
  return { toBotId: task.toBotId, title: task.title, prompt: task.prompt, ...(task.origin !== undefined && task.origin.sessionId !== '' ? { originSessionId: task.origin.sessionId } : {}) };
}

const LIVE_TASK: ReadonlySet<FleetTask['state']> = new Set(['queued', 'running', 'waiting-approval']);

/** Background tasks, the ones still going first. A finished task whose requests still wait for the owner says so. */
export function taskRows(board: FleetBoard, approvals: readonly Pick<ApprovalItem, 'botId' | 'state' | 'sessionId'>[], limit = 30): TaskRow[] {
  const name = (botId: string): string => board.bots.find((card) => card.botId === botId)?.name ?? botId;
  const rows = board.tasks.map((task): TaskRow => {
    const asked = approvals.some((item) => item.sessionId === task.sessionId && OPEN_APPROVAL.has(item.state));
    const waiting = asked || task.state === 'waiting-approval';
    const live = LIVE_TASK.has(task.state);
    const needsOk = task.needsOk === true && !live;
    // One story for one task: a task that stopped for the owner's OK is never also called finished.
    const stateLabel = needsOk ? (asked ? COPY.taskNeedsOk : COPY.taskNeedsRerun) : waiting ? COPY.state.waiting : taskStateLabel(task.state);
    const botKnown = board.bots.some((card) => card.botId === task.toBotId);
    return {
      id: task.id,
      title: task.title.trim() || 'Untitled',
      botName: name(task.toBotId),
      from: task.fromBotId !== undefined ? name(task.fromBotId) : 'you',
      state: task.state,
      stateLabel,
      sessionId: task.sessionId,
      canStop: live,
      ...(task.summary !== undefined && !live ? { summary: task.summary } : {}),
      needsOk,
      asked,
      ...(!live && botKnown ? { again: againRequest(task) } : {}),
    };
  });
  const live = rows.filter((row) => row.canStop);
  const over = rows.filter((row) => !row.canStop);
  return [...live, ...over].slice(0, Math.max(0, limit));
}

export interface InboxRow {
  id: string;
  title: string;
  /** "Clerk finished: Sort the invoices" */
  headline: string;
  fromBotName: string;
  text: string;
  ok: boolean;
  /** The task stopped because something needed the owner's yes. */
  needsOk: boolean;
  /** The conversation the result belongs to; undefined for a task the owner started from this page. */
  toSessionId?: string;
  taskSessionId: string;
}

export function inboxRows(items: readonly FleetInboxItem[]): InboxRow[] {
  return [...items]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    .map((item) => ({
      id: item.id,
      title: item.title.trim() || 'Untitled',
      headline: item.needsOk === true ? `${item.fromBotName} stopped, it needs your OK: ${item.title.trim() || 'a task'}` : `${item.fromBotName} ${item.ok ? 'finished' : 'did not finish'}: ${item.title.trim() || 'a task'}`,
      needsOk: item.needsOk === true,
      fromBotName: item.fromBotName,
      text: item.text,
      ok: item.ok,
      ...(item.toSessionId !== '' ? { toSessionId: item.toSessionId } : {}),
      taskSessionId: taskSessionId(item.taskId),
    }));
}

/**
 * A bot's own chat: the conversation the owner last had with it, not counting
 * side chats and conversations the app ran by itself. Undefined means there
 * is none yet and "Message" starts one.
 */
export function ownChat(sessions: readonly SessionSummary[], botId: string): string | undefined {
  return [...sessions]
    .filter((session) => session.kind === 'chat' && session.botId === botId && session.parent === undefined)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))[0]?.id;
}

/** Why a group cannot be made from this draft, or null when it can. */
export function groupDraftError(name: string, members: readonly string[], existing: number): string | null {
  if (name.trim() === '') return COPY.groupNeedsName;
  if (members.length < GROUP_MIN_MEMBERS) return COPY.groupTooFew;
  if (members.length > GROUP_MAX_MEMBERS) return COPY.groupTooMany;
  if (existing >= MAX_GROUPS) return COPY.groupTooManyGroups;
  return null;
}

/**
 * A new group from the form: an id made from its name that no other group
 * has, its members in the order the owner's bots are listed (the first one
 * answers when nobody is named). Null when the draft is not a valid group.
 */
export function newGroup(name: string, members: readonly string[], bots: readonly { id: string }[], existing: readonly { id: string }[], now: Date): GroupChat | null {
  if (groupDraftError(name, members, existing.length) !== null) return null;
  const slug =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'group';
  let id = slug;
  for (let n = 2; existing.some((group) => group.id === id); n += 1) id = `${slug}-${String(n)}`;
  const ordered = bots.map((bot) => bot.id).filter((botId) => members.includes(botId));
  const parsed = GroupChat.safeParse({ id, name: name.trim().slice(0, 80), members: ordered, createdAt: now.toISOString() });
  return parsed.success ? parsed.data : null;
}

/** Why a task cannot be started from this draft, or null when it can. */
export function taskDraftError(title: string, prompt: string): string | null {
  if (title.trim() === '' || prompt.trim().length < MIN_ROUTINE_PROMPT_CHARS) return COPY.taskTooShort;
  return null;
}
