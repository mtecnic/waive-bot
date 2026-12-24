import type { ApprovalKind } from '../../../../shared/approvals';
import { describeConnectorCall } from '../connectors/approvalText';
import { describeDbStatement } from '../databases/approvalText';
import { describeDesktopAction } from '../desktop/approvalText';
import { describeEngineRun } from '../engines/approvalText';
import { describeMailChange, describeMailSend } from '../mail/approvalText';
import { describeCalendarEvent } from '../mailboxes/calendarApprovalText';
import { describeMcpCall } from '../mcp/approvalText';
import { describeBrowser } from '../web/approvalText';

/**
 * A request in the owner's words: what kind of thing it is, the facts that
 * matter in reading order, and (for a message) its text. Everything here is
 * copied from the payload the approval is bound to; nothing is shortened,
 * and the complete payload is still shown beneath it.
 */
export interface ApprovalDescription {
  title: string;
  lines: { label: string; value: string }[];
  /** Rows as the table they will be. Every cell is shown apart from the others, so that none can seem to belong to the next. */
  table?: { label: string; columns: string[]; rows: string[][] };
  body?: string;
}

/** What the page knows and a payload does not carry: the owner's own names for things a payload names by id. */
export interface DescribeContext {
  /** The address of a connected mailbox, by its id. */
  mailboxAddress?(mailboxId: string): string | undefined;
}

/** Pure: the payload in, words out. Null when the payload is not the shape the describer knows. */
export type ApprovalDescriber = (payload: unknown, context?: DescribeContext) => ApprovalDescription | null;

/** One describer per kind of request added with mail, calendars and connectors. Each lives with the feature that knows the payload. */
export const APPROVAL_DESCRIBERS: Partial<Record<ApprovalKind, ApprovalDescriber>> = {
  'mail-send': describeMailSend,
  'mail-change': describeMailChange,
  'calendar-event': describeCalendarEvent,
  'connector-call': describeConnectorCall,
  'db-statement': describeDbStatement,
  browser: describeBrowser,
  'mcp-call': describeMcpCall,
  'engine-run': describeEngineRun,
  desktop: describeDesktopAction,
};
