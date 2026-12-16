import type { ApprovalItem } from '../../../../shared/approvals';
import type { ChatItem, PlanView, ToolCallView } from '../chat/model';

/**
 * Where each waiting request is shown, so the owner can answer it where they
 * are: beside the call it belongs to in the conversation on screen, or in the
 * bar at the bottom of the window. Pure: the same list and the same
 * conversation always give the same answer, so the conversation and the bar
 * can each work it out and never show one request twice or not at all.
 *
 * Nothing here decides anything. A request is matched to a call by labels the
 * agent host attached for exactly this purpose; the answer still names one
 * request id and goes to the main process, which holds what was asked.
 */
export interface ChatPlacement {
  /** Requests shown inside the card of the call they belong to, oldest first. */
  byCall: ReadonlyMap<ToolCallView, readonly ApprovalItem[]>;
  /** The request about this conversation's plan, shown with the plan or with the notice that the task is paused for it. */
  plan: ApprovalItem | null;
  /** Every request that has a place in the conversation. */
  placed: ReadonlySet<string>;
  /** The newest placed request that a person is being asked about right now: the only one that may take the keyboard. */
  newestId: string | null;
}

const NOTHING_PLACED: ChatPlacement = { byCall: new Map(), plan: null, placed: new Set(), newestId: null };

/** What of the conversation on screen the placement depends on. */
export interface ChatOnScreen {
  sessionId: string;
  messages: readonly ChatItem[];
  plan?: PlanView | undefined;
}

/** True when the conversation has a place for a request about its plan: the plan card, or the notice that the task is paused for the plan. */
function planHasPlace(chat: ChatOnScreen): boolean {
  if (chat.plan !== undefined && chat.plan.state === 'proposed' && chat.plan.steps.length > 0) return true;
  const newest = chat.messages[chat.messages.length - 1];
  return newest !== undefined && newest.role === 'assistant' && newest.end?.outcome === 'paused' && newest.end.exit === 'awaiting_plan_approval';
}

/**
 * Matches the waiting requests of one conversation to what is on screen.
 *
 * A request waiting on a person goes to the call whose card already carries
 * its id (the host said which request the call waits on), or else to the
 * newest call with the same call id that has no result yet. Call ids are only
 * unique while a call is open (small local models hand out "call_0" again at
 * every step), which is why only calls without a result are looked at, newest
 * first. A request left by a run with nobody there is not shown in a
 * conversation, with one exception: the plan a paused task is waiting on.
 */
export function placeInChat(items: readonly ApprovalItem[], chat: ChatOnScreen): ChatPlacement {
  const mine = items.filter((item) => item.sessionId === chat.sessionId && (item.state === 'pending' || item.state === 'queued'));
  if (mine.length === 0) return NOTHING_PLACED;

  const byCall = new Map<ToolCallView, ApprovalItem[]>();
  const placed = new Set<string>();
  let plan: ApprovalItem | null = null;
  let newest: ApprovalItem | null = null;
  const note = (item: ApprovalItem): void => {
    placed.add(item.id);
    if (item.state === 'pending' && (newest === null || item.createdAt >= newest.createdAt)) newest = item;
  };

  const asked = mine.filter((item) => item.state === 'pending' && item.kind !== 'plan');
  if (asked.length > 0) {
    // The open calls of the conversation, newest first: by the request they say they wait on, and by their own id.
    const byApproval = new Map<string, ToolCallView>();
    const byId = new Map<string, ToolCallView>();
    for (let m = chat.messages.length - 1; m >= 0; m -= 1) {
      const message = chat.messages[m];
      if (message === undefined || message.role !== 'assistant') continue;
      for (let p = message.parts.length - 1; p >= 0; p -= 1) {
        const part = message.parts[p];
        if (part === undefined || part.kind !== 'step') continue;
        for (let c = part.toolCalls.length - 1; c >= 0; c -= 1) {
          const call = part.toolCalls[c];
          if (call === undefined || call.result !== undefined) continue;
          if (call.approvalId !== undefined && !byApproval.has(call.approvalId)) byApproval.set(call.approvalId, call);
          if (call.id !== '' && !byId.has(call.id)) byId.set(call.id, call);
        }
      }
    }
    for (const item of asked) {
      const call = byApproval.get(item.id) ?? (item.callId !== undefined ? byId.get(item.callId) : undefined);
      if (call === undefined) continue;
      const list = byCall.get(call);
      if (list === undefined) byCall.set(call, [item]);
      else list.push(item);
      note(item);
    }
  }

  const aboutPlan = mine.filter((item) => item.kind === 'plan');
  if (aboutPlan.length > 0 && planHasPlace(chat)) {
    // One plan is asked about at a time; should two ever wait, the newest is the plan on screen.
    plan = aboutPlan[aboutPlan.length - 1] ?? null;
    if (plan !== null) note(plan);
  }

  if (placed.size === 0) return NOTHING_PLACED;
  return { byCall, plan, placed, newestId: (newest as ApprovalItem | null)?.id ?? null };
}

/** Which page is in front. Settings opens over whichever page was there. */
export interface WhereTheOwnerIs {
  view: string;
  settingsOpen: boolean;
}

/**
 * The requests the bar at the bottom of the window offers, oldest first.
 *
 * Only requests a person is being asked about right now: one left by a run
 * with nobody there stays on the Approvals page, where its different answers
 * ("next time") are explained. The Approvals page shows everything itself, so
 * the bar is not there. In the chat the bar leaves out what the conversation
 * on screen already shows beside its calls, and offers the rest: a helper
 * bot's request, another conversation's, a send asked for from Mail. With
 * Settings open over the page, nothing of the page counts as shown.
 */
export function barRequests(items: readonly ApprovalItem[], where: WhereTheOwnerIs, placedInChat: ReadonlySet<string>): ApprovalItem[] {
  if (where.view === 'approvals') return [];
  const asked = items.filter((item) => item.state === 'pending');
  if (where.view === 'chat' && !where.settingsOpen) return asked.filter((item) => !placedInChat.has(item.id));
  return asked;
}
