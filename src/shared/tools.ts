import { z } from 'zod';

/** How one tool call ended, as the loop, the transcript and the page all name it. */
export const ToolResultStatus = z.enum([
  'ok',
  'error',
  'invalid_args',
  'unknown_tool',
  'denied',
  'skipped',
  'policy_refused',
  'rate_limited',
  'blocked',
  'cancelled',
  'timeout',
  'truncated',
]);
export type ToolResultStatus = z.infer<typeof ToolResultStatus>;

/**
 * Outcomes that are neither the tool working nor the tool failing: the call
 * did not run. They must not count as failures for loop guards or as progress.
 */
export const NEUTRAL_STATUSES: readonly ToolResultStatus[] = [
  'denied',
  'skipped',
  'policy_refused',
  'rate_limited',
  'blocked',
  'cancelled',
  'unknown_tool',
];

/** What an action does, as approval rules see it. There is no "risk tier": every class maps to a rule. */
export const ActionClass = z.enum([
  'read',
  'list',
  'search',
  'write',
  'edit',
  'delete',
  'shell',
  'network',
  'outside-workspace',
  'memory',
  'delegate',
  'schedule',
  'plan',
  // Phase 1c. Each has a row in every preset (main/approvals/rules.ts).
  /** A message leaves a mailbox. Always asked unless a send rule evaluated in main matches. */
  'send',
  'mail-draft',
  /** Labels, read state, archive and the like inside a mailbox. */
  'mail-organise',
  'calendar-write',
  /** A connector operation that changes something on the owner's own API. */
  'connector-write',
  /** Something in the owner's home that does no harm: a light, music, a fan, a robot vacuum (shared/homeAssistant.ts). */
  'home-control',
  /** A plug, a scene or the heating. What it sets in motion only the owner knows: allowed for good one by one. */
  'home-switch',
  /** A lock, a door, a blind, an alarm, a script, and every kind the app does not know. Always asked. */
  'home-secure',
  /** Rows added to, or cells changed in, a Google spreadsheet the owner shares (shared/googleSheets.ts). Allowed for good one kind of change and one spreadsheet at a time. */
  'sheet-write',
  /** A database statement that is not a plain read. */
  'db-write',
  // Phase 2. Each has a row in every preset (main/approvals/rules.ts).
  /** The browser opens a site that is not on the owner's list. */
  'browser-navigate',
  /** The browser types into a page or submits a form. */
  'browser-act',
  /** A tool of an add-on (MCP) server that may change something. */
  'mcp-call',
  /** A tool of an add-on server the owner marked as changing nothing. */
  'mcp-read',
  /** Work handed to another bot to do in the background. */
  'handoff',
  // Phase 3. Each has a row in every preset (main/approvals/rules.ts).
  /** One of the owner's own coding programs is started with a task. Never contained by the app: always asked. */
  'engine-run',
  /** A window of an app the owner allowed is looked at. */
  'desktop-read',
  /** Something is clicked or typed in an app on the owner's screen. Always asked. */
  'desktop-act',
]);
export type ActionClass = z.infer<typeof ActionClass>;

/** Structured extra for the page to draw a result; never fed back to the model. */
export const ToolUiPayload = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('file'),
    path: z.string(),
    change: z.enum(['created', 'modified', 'deleted']),
    bytes: z.number().optional(),
  }),
  z.object({
    kind: z.literal('command'),
    command: z.string(),
    exitCode: z.number().nullable(),
    timedOut: z.boolean(),
    /** What the app itself says to the owner about this run, with a line to copy (see `CommandNote`). */
    note: z.object({ text: z.string(), line: z.string().optional() }).optional(),
  }),
  z.object({ kind: z.literal('web'), url: z.string(), status: z.number() }),
  z.object({ kind: z.literal('subagent'), botId: z.string(), sessionId: z.string() }),
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({
    kind: z.literal('mail'),
    mailboxId: z.string(),
    messageId: z.string().optional(),
    draftId: z.string().optional(),
    change: z.enum(['read', 'drafted', 'organised', 'sent', 'queued']),
  }),
  z.object({ kind: z.literal('document'), name: z.string(), format: z.string(), pages: z.number().optional() }),
  z.object({ kind: z.literal('connector'), connectorId: z.string(), tool: z.string(), status: z.number().optional() }),
  z.object({ kind: z.literal('calendar'), title: z.string(), start: z.string() }),
  z.object({ kind: z.literal('search'), query: z.string(), count: z.number() }),
  z.object({ kind: z.literal('browser'), url: z.string(), title: z.string(), status: z.number() }),
  z.object({ kind: z.literal('skill'), name: z.string() }),
  z.object({ kind: z.literal('task'), taskId: z.string(), botId: z.string() }),
  z.object({ kind: z.literal('mcp'), server: z.string(), tool: z.string() }),
  z.object({ kind: z.literal('engine'), engine: z.string(), exitCode: z.number().nullable() }),
  z.object({ kind: z.literal('desktop'), app: z.string(), action: z.string() }),
  z.object({ kind: z.literal('research'), topic: z.string(), sources: z.number() }),
]);
export type ToolUiPayload = z.infer<typeof ToolUiPayload>;

export const TodoItem = z.object({
  id: z.string().min(1).max(64),
  text: z.string().max(2000),
  status: z.enum(['pending', 'in_progress', 'done']),
});
export type TodoItem = z.infer<typeof TodoItem>;

export const PlanStep = z.object({
  n: z.number().int().min(1),
  text: z.string().max(4000),
  status: z.enum(['pending', 'in_progress', 'done']),
});
export type PlanStep = z.infer<typeof PlanStep>;

/** Every tool the app itself ships. A bot's allowlist is a subset of these (plus, later, connector tools). */
export const BUILTIN_TOOL_NAMES = [
  'read_file',
  'list_files',
  'search_files',
  'write_file',
  'edit_file',
  'delete_file',
  'run_command',
  'web_fetch',
  'manage_todos',
  'notes',
  'memory_search',
  'remember',
  'daily_note',
  'delegate',
  'schedule_task',
  'remind_me',
  'mail_search',
  'mail_read',
  'mail_attachment',
  'mail_organise',
  'mail_draft',
  'mail_attach',
  'mail_send',
  'calendar_events',
  'calendar_create',
  'read_document',
  'write_spreadsheet',
  'watch_page',
  'web_search',
  'browser_open',
  'browser_read',
  'browser_click',
  'browser_type',
  'browser_close',
  'use_skill',
  'propose_skill',
  'hand_off',
  'check_tasks',
  // Phase 3. None of these is on the default bot's list: the owner switches them on.
  'calendar_update',
  'calendar_cancel',
  'run_engine',
  'desktop_look',
  'desktop_act',
  'research',
  'research_checkpoint',
  // Goals. Only a bot working on a goal is offered it, and then only where the owner allowed handing out tasks.
  'delegate_tasks',
  // Looks people up in the address books of a password mailbox. Off for every bot until the owner switches it on.
  'contacts_search',
] as const;
export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number];

/**
 * A connector's tools are named `<connectorId>__<operation>`. Connector ids
 * and operation names cannot contain two underscores in a row and no built-in
 * name does either (a test holds that), so a name says unambiguously whether
 * it is a built-in or belongs to a connector, and to which.
 */
export const CONNECTOR_TOOL_SEPARATOR = '__';

/** True for a name shaped like a connector tool. Says nothing about whether the connector exists. */
export function isConnectorToolName(name: string): boolean {
  const at = name.indexOf(CONNECTOR_TOOL_SEPARATOR);
  return at > 0 && at + CONNECTOR_TOOL_SEPARATOR.length < name.length && !(BUILTIN_TOOL_NAMES as readonly string[]).includes(name);
}

/** Static labels the command classifier attaches to a command. Labels inform the approval; they contain nothing. */
export const ShellFinding = z.enum([
  'destructive',
  'publishes',
  'fetches-and-executes',
  'protected-path',
  'environment-injection',
  'opaque-shell',
  'outside-workspace',
  'network',
]);
export type ShellFinding = z.infer<typeof ShellFinding>;
