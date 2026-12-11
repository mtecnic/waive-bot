import type { SessionSummary } from '../../../../shared/sessions';

/** Conversations the user did not type: they can be opened and read, never continued from here. */
export const READ_ONLY_KINDS: ReadonlySet<SessionSummary['kind']> = new Set(['scheduled', 'subagent', 'gateway', 'background', 'workflow']);

/** The kind of a conversation by the way the host names it; the host uses the same prefixes. */
export function kindOfSessionId(id: string): SessionSummary['kind'] {
  if (id.startsWith('discord-') || id.startsWith('telegram-') || id.startsWith('slack-')) return 'gateway';
  if (id.startsWith('routine-')) return 'scheduled';
  if (id.startsWith('sub-')) return 'subagent';
  if (id.startsWith('task-')) return 'background';
  if (id.startsWith('group-')) return 'group';
  if (id.startsWith('flow-')) return 'workflow';
  return 'chat';
}
