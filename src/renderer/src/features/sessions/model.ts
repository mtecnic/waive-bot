import type { SessionSummary } from '../../../../shared/sessions';

/** One line of the conversations list, ready to draw. */
export interface SessionRow {
  id: string;
  /** For a group's conversation: the group, so it can be continued. */
  groupId?: string;
  title: string;
  botName: string;
  /** "just now", "5 min ago", "yesterday", or a date. */
  when: string;
  /** Set for conversations the user did not type: where they came from. */
  mark: string | null;
  /** Can be opened and read, not continued. */
  readOnly: boolean;
  current: boolean;
  /** The last task in it stopped with work left. */
  paused: boolean;
}

const MARKS: Record<SessionSummary['kind'], string | null> = {
  chat: null,
  scheduled: 'Scheduled',
  subagent: 'Helper bot',
  gateway: 'Discord',
  background: 'Background task',
  group: 'Group chat',
  workflow: 'Workflow step',
};

/** What a conversation from outside the app is marked with, by where it happened. */
const PLATFORM_MARKS: Record<NonNullable<SessionSummary['platform']>, string> = { discord: 'Discord', telegram: 'Telegram', slack: 'Slack' };

/** The mark of a stored conversation, or null for an ordinary chat. A side chat about a task says so. */
export function markOf(session: Pick<SessionSummary, 'kind' | 'platform' | 'parent'>): string | null {
  if (session.kind === 'gateway' && session.platform !== undefined) return PLATFORM_MARKS[session.platform];
  if (session.kind === 'chat' && session.parent !== undefined) return 'Side chat';
  return MARKS[session.kind];
}

export const UNTITLED = 'New conversation';

/** How long ago, in words a glance takes in. `now` and `iso` in the user's own clock. */
export function timeAgo(iso: string, now: Date): string {
  const then = new Date(iso);
  const ms = now.getTime() - then.getTime();
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24 && then.getDate() === now.getDate()) return `${String(hours)} h ago`;
  const days = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime()) / 86_400_000);
  if (days <= 1) return 'yesterday';
  if (days < 7) return `${String(days)} days ago`;
  return then.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(then.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

/** Shown in place of a group's name once the group itself was removed. */
export const GROUP_GONE = 'A group that was removed';

/**
 * The list as shown: newest first, each with the name of its bot (the id when
 * the bot has since been removed) and a mark when it was not typed here.
 */
export function sessionRows(
  summaries: readonly SessionSummary[],
  bots: readonly { id: string; name: string }[],
  currentId: string,
  now: Date,
  groups: readonly { id: string; name: string }[] = [],
): SessionRow[] {
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  // A group's conversation is the group's, not one bot's: under a single bot's name it read as if that bot
  // were taking part, even when it is not a member.
  const who = (s: SessionSummary): string => (s.kind === 'group' ? (s.groupId !== undefined ? (groupNames.get(s.groupId) ?? GROUP_GONE) : GROUP_GONE) : (names.get(s.botId) ?? s.botId));
  return [...summaries]
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    .map((s) => ({
      id: s.id,
      title: s.title.trim() === '' ? UNTITLED : s.title.trim(),
      botName: who(s),
      when: timeAgo(s.updatedAt, now),
      mark: markOf(s),
      // A group's conversation can be carried on like a chat, as long as the group it belongs to is known.
      readOnly: s.kind !== 'chat' && !(s.kind === 'group' && s.groupId !== undefined),
      ...(s.kind === 'group' && s.groupId !== undefined ? { groupId: s.groupId } : {}),
      current: s.id === currentId,
      paused: s.lastOutcome === 'paused',
    }));
}

/** Later answers replace earlier ones; an answer overtaken by a newer question is dropped. */
export function createLatest(): { next(): number; isLatest(n: number): boolean } {
  let seq = 0;
  return {
    next: () => ++seq,
    isLatest: (n) => n === seq,
  };
}
