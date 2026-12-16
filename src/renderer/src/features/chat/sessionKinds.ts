import { sessionKindOfId } from '../../../../shared/sessions';
import type { SessionSummary } from '../../../../shared/sessions';

/** Conversations the user did not type: they can be opened and read, never continued from here. */
export const READ_ONLY_KINDS: ReadonlySet<SessionSummary['kind']> = new Set(['scheduled', 'subagent', 'gateway', 'background', 'workflow']);

/** The kind of a conversation by the way the host names it; the host uses the same prefixes. One function for the page and the main process. */
export const kindOfSessionId: (id: string) => SessionSummary['kind'] = sessionKindOfId;
