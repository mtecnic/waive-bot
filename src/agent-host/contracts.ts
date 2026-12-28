/**
 * Types every part of the agent host agrees on. No logic lives here.
 *
 * Storage layout. Everything is under the profile folder (userData) and is
 * written owner-only (directories 0700, files 0600) on systems that honour
 * modes. Nothing here ever holds a key, a header or provider configuration.
 *
 * | Path                                         | Written by | What it is                                                    |
 * |----------------------------------------------|------------|---------------------------------------------------------------|
 * | sessions/<id>.jsonl                          | host       | Append-only transcript; stored content is never rewritten     |
 * | sessions/<id>.marks.json                     | host       | Side table of context marks (stubbed output, compaction)      |
 * | sessions/<id>.state.json                     | host       | Turn state: todo, notes, plan, controls, checkpoint, inbox    |
 * | sessions/<id>.meta.json                      | host       | Where a conversation belongs: its group, or the conversation  |
 * |                                              |            | and task it is a side chat of. Ids and a title only           |
 * | approvals/inbox.json, approvals/grants.json  | main       | Requests waiting for the user; standing grants                |
 * | audit/audit.jsonl                            | main       | Hash-chained log of actions and decisions                     |
 * | usage/usage-YYYY-MM.jsonl                    | host       | One line per model call: counts and names only                |
 * | memory/<scope>/{MEMORY,USER,SOUL}.md         | host       | Curated memory; changed only by the user or an applied proposal |
 * | memory/<scope>/daily/YYYY-MM-DD.md           | host       | Daily log                                                     |
 * | memory/proposals.json                        | host       | Memory changes waiting for review                             |
 * | memory/index.sqlite                          | host       | Full-text index; can be deleted, it is rebuilt from the files |
 * | memory/vectors.sqlite                        | host       | Only with "Find by meaning" on: numbers a model made from each |
 * |                                              |            | line of memory, no text. Can be deleted, it is filled again   |
 * | scheduler/scheduler.sqlite                   | host       | Routines and their run history                                |
 * | scratch/<sessionId>/                         | host       | Spill files and a private HOME/TEMP for commands. The only    |
 * |                                              |            | part of the profile a bot may read                            |
 * | workspaces/<workspaceId>/{trash,revisions}/  | host       | Undo data for one workspace; workspaceId is the first 16 hex  |
 * |                                              |            | digits of SHA-256 of the resolved workspace root              |
 * | web-archive/                                 | host       | Pages fetched for a bot, kept for a limited time              |
 * | attachments/quarantine/<sha256>              | host, main | Every binary from outside (mail, web, a dropped file), named  |
 * |                                              |            | by the hash of its content. Outside every workspace; passed   |
 * |                                              |            | between processes by hash, never by path                      |
 * | attachments/extracted/, attachments/images/  | host       | Text extracted from a quarantined file; pictures made from    |
 * |                                              |            | one (page images, scaled copies). Can be deleted              |
 * | attachments/descriptions.json                | host       | Bounded cache of picture descriptions written by a vision     |
 * |                                              |            | model, by hash                                                |
 * | mail/cache.sqlite                            | host       | Local copy of each mailbox within its retention window, with  |
 * |                                              |            | the full-text index. Purged per mailbox                       |
 * | mail/outbox.sqlite                           | host       | Drafts and what happened to them                              |
 * | watch/watch.json                             | host       | Pages being watched: address, last content hash, last look    |
 * | approvals/send-counts.json                   | main       | Messages sent per rule and per mailbox today (send caps)      |
 * | approvals/sheet-row-counts.json              | main       | Rows added today per spreadsheet by the owner's tick          |
 * | runtime/{bin,models,logs}/                   | host       | The managed model runner, the models fetched for it and its   |
 * |                                              |            | own output. Deleted by "remove"                               |
 * | runtime/runtime.json                         | host       | What is installed for the runner (versions, file hashes)      |
 * | local-profile/repairs.json                   | host       | Per model: how many tool calls were mended. Counts only       |
 * | traces/traces-YYYY-MM-DD.jsonl               | host       | One span per line: names, times, counts. Never a prompt, a    |
 * |                                              |            | reply, an argument or a secret. Pruned after retentionDays    |
 * | fleet/tasks.json                             | host       | Background tasks and the inbox of their results               |
 * | goals/goals.json                             | host       | Goals a lead bot works on: the plan, each task's state and    |
 * |                                              |            | short result. Transcripts stay in sessions/                   |
 * | gateway/<platform>/state.json                | host       | Where reading a platform's messages left off (offsets only;   |
 * |                                              |            | never a message, never a token)                               |
 * | watch-folders/state.json                     | host       | Which files of the watched folders were already seen          |
 * | skills/installed/<name>/                     | main       | Skills the owner reviewed                                     |
 * | skills/quarantine/<name>/                    | main       | Skills copied in and not yet reviewed; never offered to a bot |
 * | skills/manifest.json, skills/proposals.json  | main       | State and hash pin per skill; skills bots suggested           |
 * | trust/folders.json                           | main       | Folders whose own instructions the owner trusted, by digest   |
 * | plugins/installed.json, plugins/<name>/      | main       | Installed add-on packages and their files                     |
 * | importer/records/<time>.json                 | main       | What an import brought over (names only, no values)           |
 * | mcp-work/<id>/                               | main, the  | Working folder of an add-on server run on this computer: main |
 * |                                              | server     | creates it, the server's own process writes in it             |
 * | <workspace>/.git/waivebot-worktrees/<id>/    | git        | A review worktree. Inside the owner's own project, not in the |
 * |                                              |            | profile: made and removed by git on the host's instruction    |
 * | reviews/<id>.json, reviews/index.json        | host       | Changes waiting for the owner, per review, and the list       |
 * | flows/runs/<runId>.json                      | host       | One workflow run: the flow as started, each step's state and  |
 * |                                              |            | saved progress                                                |
 * | timing/commands.json                         | host       | How long kinds of commands took. Kinds and durations only     |
 * | relay/state.json, relay/usage.json           | main       | Paired devices (public parts only) and counters against plan  |
 * |                                              |            | limits. Keys are in the vault                                 |
 * | signin/revoked.json                          | main       | Read only: sign-ins the app must no longer use                |
 * | backup/state.json                            | main       | How the last restore went and what is left to do; the page    |
 * |                                              |            | shows it                                                      |
 * | restore/<id>/, restore.json                  | main       | A backup that was opened, and the note that it is put in      |
 * |                                              |            | place at the next start                                       |
 * | before-restore-<time>/                       | main       | What this PC had before a restore. Never deleted by the app   |
 * | audit-earlier/<time>/                        | main       | The activity log of the PC a restored backup came from        |
 * | <workspace>/research/<slug>/                 | host       | A bot's research folder (brief, notes, sources), inside the   |
 * |                                              |            | bot's own folder                                              |
 *
 * Audio is never stored. A picture of a window goes to
 * attachments/quarantine/<sha256> like any other binary from outside.
 *
 * Every store above that is a single JSON file carries a `version` field,
 * and gets a migration test the day a second version exists (X-17).
 *
 * A bot's default workspace is <Documents>/waivebot/<botId>, resolved by the
 * main process and created on first use. It is outside the profile.
 */
import type { z } from 'zod';
import type { ApprovalDecision, ApprovalKind, ApprovalRequestInput, ApprovalToken, DeferredKind } from '../shared/approvals';
import type { AuditInput } from '../shared/audit';
import type { BotDefinition } from '../shared/bots';
import type { BrowserCommand, BrowserResult } from '../shared/browser';
import type { DesktopCommand, DesktopResult } from '../shared/desktop';
import type { WorkspaceMode } from '../shared/review';
import type { FinishedRun, FleetBoard, FleetInboxItem, FleetStartResult, FleetTask, FleetTaskRequest } from '../shared/fleet';
import type { DelegatedLabel, Goal, GoalActionResult, GoalStartRequest, GoalStartResult } from '../shared/goals';
import type { McpServerStatus } from '../shared/mcp';
import type { SearchResult, SearchTestResult } from '../shared/search';
import type { SkillContent, SkillIndexEntry, SkillInstallResult } from '../shared/skills';
import type { TraceSpan, TraceSummary } from '../shared/traces';
import type { ConnectorCredential } from '../shared/connectors';
import type { ApprovalResolved, SecretRefusal } from '../shared/ipc';
import type { MailboxCredential, MailUse } from '../shared/mail';
import type { MailAccess } from '../shared/mailAccess';
import type { BudgetLimits, BudgetVerdict, MeterSnapshot, UsageEvent, UsageSummary, UsageTotals } from '../shared/budgets';
import type {
  ChatMessage,
  ContentPart,
  FinishReason,
  ImageMediaType,
  OpaqueReasoning,
  ProviderError,
  StatusKind,
  StreamEvent,
  ToolDefinition,
  TurnExitReason,
  TurnOutcome,
} from '../shared/events';
import type { MemoryEntry, MemoryProposal, MemoryScopeId, MemorySearchHit, MemoryWriteResult } from '../shared/memory';
import type { FireResult, Routine, RoutineEvent, RoutineRun, RunNowResult, SchedulerStatus } from '../shared/routines';
import type { RunKind, RunSummary } from '../shared/runs';
import type { CommandRequest, CommandResult, PermissionPreset, RunnerCapabilities, SandboxPolicy } from '../shared/sandbox';
import type { ModelRef, Settings } from '../shared/settings';
import type { ActionClass, ShellFinding, ToolResultStatus, ToolUiPayload } from '../shared/tools';
import type { CompletionPlan } from '../providers/failover';
import type { TokenCounter } from '../providers/tokens';
import type { ChatRequest, Timers } from '../providers/types';
import type { AttachmentService } from './attachments/types';
import type { CalendarService } from './calendar/types';
import type { ConnectorService } from './connectors/types';
import type { CompactionDeps, CompactionResult, CompactionState } from './context/compaction';
import type { ContextBudget, ContextBudgetInput } from './context/budget';
import type { RenderRequestInput } from './context/requestRenderer';
import type { Retention, RetentionThresholds } from './context/retention';
import type { SystemPromptInput } from './context/systemPrompt';
import type { LevelChanges } from './loop/currentLevel';
import type { Nudger } from './loop/nudges';
import type { Presummariser } from './context/presummary';
import type { EngineService } from './engines/service';
import type { MailService } from './mail/types';
import type { LoopProfile } from './profile';
import type { TurnState, InboxRow } from './runs/turnState';
import type { WorktreeService } from './worktree/service';

export type Log = (message: string, err?: unknown) => void;

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

/** A tool call as the model issued it. `argsError` is set when its arguments were not valid JSON. */
export interface StoredToolCall {
  id: string;
  name: string;
  args?: unknown;
  /** The raw argument text, kept when it could not be parsed or was cut off. */
  argsText?: string;
  argsError?: string;
  truncated?: boolean;
}

/** One message of the model's view of a conversation, rebuilt from the transcript. */
export interface StoredMessage {
  /** The id of the transcript record it came from; marks refer to it. */
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string | ContentPart[];
  toolCalls?: StoredToolCall[];
  toolCallId?: string;
  toolName?: string;
  reasoning?: OpaqueReasoning;
  turnId: string;
  at: string;
  /** Set for messages the app composed rather than a person or the model. */
  kind?: 'summary' | 'notice' | 'steer' | 'interrupted';
}

interface RecordBase {
  /** Unique within the session. */
  id: string;
  turnId: string;
  /** ISO 8601. */
  at: string;
}

export interface UserRecord extends RecordBase {
  kind: 'user';
  content: string | ContentPart[];
  /** True for guidance added while a turn was running. */
  steered?: boolean;
}

export interface AssistantRecord extends RecordBase {
  kind: 'assistant';
  /** "providerId/modelId" as requested. */
  model: string;
  /** Who actually answered, when that is known. */
  servedBy?: { provider: string; model: string };
  /** Text produced; partial when the call was stopped or failed. Holds exactly what the user saw. */
  content: string;
  reasoningChars?: number;
  toolCalls?: StoredToolCall[];
  finish: FinishReason;
  /** Present (true) when the user stopped the call. */
  aborted?: true;
  usage?: { input: number; cachedInput?: number; output: number; reasoning?: number };
  error?: ProviderError;
  /** Signed reasoning for replay to the same provider and model. */
  opaque?: OpaqueReasoning;
  /** In a group chat: the bot that said this. */
  speaker?: { botId: string; name: string };
}

export interface ToolRecord extends RecordBase {
  kind: 'tool';
  callId: string;
  name: string;
  ok: boolean;
  status: ToolResultStatus;
  /** What the model was given as the result. */
  modelText: string;
  /** One line for the page. */
  summary: string;
  preview?: string;
  ui?: ToolUiPayload;
  /** Where the content can be read again, so the stored text may later be replaced by a stub. */
  durable?: { path: string; startLine?: number; endLine?: number; hash?: string };
  /** Path of the spill file holding the full output. */
  spill?: string;
  /**
   * Pictures the tool vouched for, by reference: a file in the workspace or
   * scratch, or a quarantined picture by hash. Never the picture itself; it
   * is loaded (and scaled down) only when a request is built.
   */
  images?: ToolImageRef[];
}

/** A picture a tool result points at. Exactly one of `path` and `sha256` is set. */
export interface ToolImageRef {
  path?: string;
  sha256?: string;
  mediaType: ImageMediaType;
}

/** The key a resolved picture is stored under in the map handed to the request renderer. */
export function toolImageKey(ref: ToolImageRef): string {
  return ref.sha256 !== undefined ? `sha256:${ref.sha256}` : `path:${ref.path ?? ''}`;
}

export interface StatusRecord extends RecordBase {
  kind: 'status';
  statusKind: StatusKind;
  text: string;
}

/** Marks everything up to `hidesThroughId` as replaced by `summary` in the model's view. Nothing is deleted. */
export interface CompactionRecord extends RecordBase {
  kind: 'compaction';
  summary: string;
  hidesThroughId: string;
  replacedCount: number;
}

/** The oldest messages were left out without a summary (compaction was not possible). */
export interface TrimRecord extends RecordBase {
  kind: 'trim';
  droppedThroughId: string;
  notice: string;
}

export interface TurnEndRecord extends RecordBase {
  kind: 'turn-end';
  exit: TurnExitReason;
  outcome: TurnOutcome;
  open?: { done: number; total: number };
  /** The turn was cut short because the app was closed, not because the user stopped it. */
  appClosed?: boolean;
}

export interface TitleRecord extends RecordBase {
  kind: 'title';
  title: string;
}

/**
 * Records hold conversation content and outcome only. There is deliberately
 * no field for request headers, keys or provider configuration, so a secret
 * has no way into a transcript file.
 */
export type TranscriptRecord =
  | UserRecord
  | AssistantRecord
  | ToolRecord
  | StatusRecord
  | CompactionRecord
  | TrimRecord
  | TurnEndRecord
  | TitleRecord;

export interface TranscriptSink {
  append(sessionId: string, record: TranscriptRecord): Promise<void>;
  /** Records in the order they were written. A session with no file yet is empty. */
  read(sessionId: string): Promise<TranscriptRecord[]>;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type ToolCategory =
  | 'files'
  | 'shell'
  | 'web'
  | 'memory'
  | 'planning'
  | 'fleet'
  | 'schedule'
  | 'mail'
  | 'calendar'
  | 'documents'
  | 'connector'
  | 'watch'
  | 'browser'
  | 'search'
  | 'skills'
  | 'mcp'
  | 'fleet-task'
  | 'engine'
  | 'desktop'
  | 'research';

/** What a tool asks the user for before it runs. The executor turns it into an ApprovalRequestInput. */
export interface ApprovalDescriptor {
  kind: ApprovalKind;
  action: ActionClass;
  ruleKey: string;
  summary: string;
  /** The exact action. The approval is bound to its hash. */
  payload: unknown;
  reason: string;
  /**
   * Fixed-wording lines the model is given with the refusal when the owner or the settings say no. `reason` is for
   * the person reading the approval card and never reaches the model; this is what lets the model correct the
   * request in one step (for a command of several parts: which parts were the problem and which were not).
   * Built from checked names only, never from the raw action.
   */
  refusalDetail?: string;
  findings?: ShellFinding[];
  alwaysAllowOffered: boolean;
  facts?: ApprovalRequestInput['facts'];
}

export interface ToolOutput {
  ok: boolean;
  /** Defaults to 'ok' or 'error' from `ok`. */
  status?: ToolResultStatus;
  /** What the model receives. Untrusted content in it is already framed as data by the tool. */
  modelText: string;
  /** One plain line for the page. */
  summary: string;
  /**
   * What a model reads in place of `summary`, where that line repeats a name somebody else may have chosen. The
   * line stands in front of the result, outside its data frame, and in the app's own reports of a run.
   */
  modelSummary?: string;
  ui?: ToolUiPayload;
  /** Images to attach to the next request: files inside the workspace or scratch by path, quarantined pictures by hash. */
  images?: ToolImageRef[];
  meta?: {
    /** Absolute paths. */
    read?: string[];
    written?: string[];
    deleted?: string[];
    durable?: ToolRecord['durable'];
    exitCode?: number | null;
    /** SHA-256 (hex) of the file's bytes: what was read, or, with exactly one path in `written`, what was written. */
    contentHash?: string;
    /** The result must reach the model whole (e.g. it is already a preview of a spill file). */
    spillExempt?: boolean;
    /**
     * The tool already put everything in `modelText` that came from outside inside a data frame (`dataNote`),
     * so the executor does not add a second one. A flag, because the content itself must never be able to say so.
     * In a refusal before asking (`RefusedBeforeAsking`) it also says that the refusal repeats something from
     * outside, so the conversation counts as having read it (learned trust).
     */
    dataFramed?: boolean;
    /**
     * For a tool whose results count as coming from outside (`contentKind: 'external'`): what this one result
     * really brought in. 'none': nothing other people wrote (the tool only did something and says that it did).
     * `mailFrom`: mail, from these senders and from nobody else. Left out, the result counts as content from
     * outside without further detail. 'content': this result holds content from outside although the tool is
     * not of that kind (a command that ran outside the protective container, where it had the network whatever
     * the bot's setting says). The executor keeps count of this per conversation for learned trust
     * (shared/learnedTrust.ts) and does not pass it on; a tool sets it from what it did, never from its text.
     */
    outside?: 'none' | 'content' | { mailFrom: string[] };
  };
}

/** What decides whether a tool is offered at all. A pure function of the bot and where the run stands. */
export interface OfferCtx {
  bot: BotDefinition;
  runKind: RunKind;
  depth: number;
  chatOnly: boolean;
  unattended: boolean;
  capabilities: RunnerCapabilities;
  /** The run is work on a goal and may hand out tasks (the lead, or a task the owner allowed to hand on). */
  goalDelegate?: boolean;
  configured: {
    memory: boolean;
    scheduler: boolean;
    /** What the owner granted this bot across all mailboxes. */
    mail: MailAccess;
    /** Whether the document parser can be reached at all. */
    documents: boolean;
    /** Ids of the connectors that are switched on and have a tool on this bot's allowlist. */
    connectors: string[];
    /** A search provider is set up and switched on. */
    search: boolean;
    /** The browser window in the main process can be reached. */
    browser: boolean;
    /** At least one skill is switched on for this bot. */
    skills: boolean;
    /** Ids of the add-on servers that are connected and have a tool on this bot's allowlist. */
    mcp: string[];
    /** The bot has another bot it may hand work to. */
    fleet: boolean;
    /** Ids of the owner's coding programs that are switched on and were found on this computer. */
    engines: string[];
    /** Desktop control is switched on and main has a driver that works. */
    desktop: boolean;
  };
}

export interface ToolSpec<A = unknown> {
  name: string;
  description: string;
  /** A one-line form of the description, used where every token of the tool list counts (the local profile). */
  shortDescription?: string;
  category: ToolCategory;
  /** 'write' tools change something; they run one at a time and are never run from a cut-off call. */
  effect: 'read' | 'write';
  /**
   * A tool that saves files in a folder of the bot's although its `effect` is 'read', or its category is one that works
   * elsewhere (mail): it waits its turn like any other that writes there (folderTurns.ts).
   */
  writesFiles?: true;
  /** The tool only keeps the model's own notes (todo list, notes): it is not progress and is not counted as work. */
  bookkeeping?: boolean;
  schema: z.ZodType<A>;
  timeoutMs: number;
  maxInputBytes: number;
  maxOutputBytes: number;
  network: 'none' | 'egress';
  rateLimit?: { max: number; perMs: number };
  /** Working out what to ask the owner already reaches the network: the call counts for the rate limit before that, and not again after a yes. */
  approvalReads?: boolean;
  /** Where the result's content comes from; decides how it is framed and whether it may be shown verbatim. */
  contentKind?: 'own-file' | 'external' | 'command' | 'other';
  /** Calls sharing a key (a resolved path) keep their issue order even when otherwise parallel. */
  sequenceKeys?(args: A): string[];
  available?(ctx: OfferCtx): boolean;
  /**
   * Describes the action for the approvals service; the executor, never the tool, talks to that service.
   * Null means there is nothing to ask, which only a tool that changes nothing may say: a null from a
   * 'write' tool is treated as a refusal. A call that is refused before there is anything to ask about
   * throws `RefusedBeforeAsking` with the result, and `run` is then never called.
   */
  approval?(args: A, ctx: ToolRunContext): Promise<ApprovalDescriptor | null>;
  run(args: A, ctx: ToolRunContext): Promise<ToolOutput>;
}

/**
 * A spec of any argument type, for collections. `any` is needed here: a
 * registry holds tools with different argument types, and `unknown` would
 * reject every one of them because arguments are contravariant.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolSpec = ToolSpec<any>;

export interface ToolRunContext {
  botId: string;
  bot: BotDefinition;
  runId: string;
  taskId: string;
  sessionId: string;
  turnId: string;
  depth: number;
  runKind: RunKind;
  unattended: boolean;
  /**
   * The run's own instructions carry words somebody other than the owner wrote: something that happened
   * started it (a mail that arrived, a call from another app, a file that appeared) and was put after the
   * owner's prompt, or another bot wrote its task (a helper, a task of a goal, work handed over). Counted by
   * the executor like content a tool brought in (learned trust, `facts.untrusted`).
   */
  outsideInput?: boolean;
  /**
   * While a tool runs: how the main process allowed this call. `repository` comes with a learned rule for a Git
   * command (`ApprovalDecision`). Set by the executor and never by a caller; absent for a call nobody was asked about.
   */
  allowed?: { via: 'user' | 'grant' | 'rule'; repository?: string } | undefined;
  signal: AbortSignal;
  policy: SandboxPolicy;
  workspace: WorkspaceAccess;
  services: HostServices;
  ledger: Ledger;
  readTracker: ReadTracker;
  turnState: TurnStateHandle;
  /** Registers a value the host was handed, so it is replaced wherever it later appears in output. */
  noteSecret(value: string): void;
  emit(e: StreamEvent): void;
  /**
   * The tools this turn was offered. A call for any other name is answered as
   * an unknown tool even when the bot's allowlist holds it: a read-only
   * helper must not reach a write tool its bot could use elsewhere.
   */
  offeredTools?: ReadonlySet<string>;
  /** Set when the turn is work on a goal; see `AgentTurnRequest.goal`. */
  goal?: { goalId: string; role: 'lead' | 'task'; mayDelegate: boolean };
  /**
   * Where this turn's writes land. 'worktree': `policy.workspaceRoot` is a review worktree and the owner's
   * own folder is read-only. Absent means 'direct'.
   */
  workspaceMode?: 'direct' | 'worktree';
  /**
   * This turn has no tool that changes anything, because the bot's changes are to be reviewed and no review
   * copy could be had. Only used to tell the owner why a call was not run.
   */
  writesRefused?: boolean;
}

/** A tool call waiting to run, as assembled from the stream. */
export interface PendingCall {
  id: string;
  name: string;
  args?: unknown;
  argsText: string;
  argsError?: string;
  truncated?: boolean;
  /** Position among the calls of its step. */
  index: number;
}

export interface ExecutedCall {
  call: PendingCall;
  status: ToolResultStatus;
  ok: boolean;
  modelText: string;
  summary: string;
  /** See `ToolOutput.modelSummary`. */
  modelSummary?: string;
  preview?: string;
  ui?: ToolUiPayload;
  images?: ToolOutput['images'];
  meta?: ToolOutput['meta'];
  durationMs: number;
}

/** Never rejects: whatever goes wrong around a tool becomes that call's result. */
export interface ToolExecutor {
  execute(call: PendingCall, ctx: ToolRunContext): Promise<ExecutedCall>;
}

/** Tools are registered explicitly, per host. There is no global registry and no self-registration. */
export interface ToolRegistry {
  register(spec: AnyToolSpec): void;
  get(name: string): AnyToolSpec | undefined;
  names(): string[];
  /** Takes a tool away. Unknown names are ignored. */
  unregister(name: string): void;
  /**
   * Replaces every tool registered under `group` (a connector id) with
   * `specs`, in one step: a connector whose operations changed never shows a
   * half-updated list, and a name that would collide with a tool outside
   * the group is refused before anything is changed.
   */
  replaceGroup(group: string, specs: AnyToolSpec[]): void;
  /** The tools this run may be shown: on the bot's allowlist, available, and with a registered handler. */
  offered(ctx: OfferCtx): AnyToolSpec[];
  definitions(ctx: OfferCtx): ToolDefinition[];
}

export type PathIntent = 'read' | 'write' | 'delete' | 'list';

export type ResolvedPath =
  | { ok: true; abs: string; rel: string; insideWorkspace: boolean }
  /** `refusal` is the fixed text given to the model. */
  | { ok: false; refusal: string };

/** The only way a tool turns a model-supplied path into a real one. Containment is by resolution, not by pattern. */
export interface WorkspaceAccess {
  root: string;
  resolve(input: string, intent: PathIntent): Promise<ResolvedPath>;
  /** Workspace-relative form with forward slashes, for display. */
  relative(abs: string): string;
}

export interface CommandRunner {
  /** What the runner can do, measured. Waits for the measuring where it is still going on. */
  capabilities(): Promise<RunnerCapabilities>;
  /**
   * The same for somebody who only wants to show it: answers at once, with `checking: true` and no claim while
   * the measuring is still going on. Left out by a runner that never makes anybody wait. No command is ever run
   * or allowed on this answer.
   */
  capabilitiesNow?(): Promise<RunnerCapabilities>;
  /** Calls `listener` at the moment the answer of `capabilities` becomes another one. Returns how to stop listening. */
  onChange?(listener: () => void): () => void;
  run(
    request: CommandRequest,
    policy: SandboxPolicy,
    signal: AbortSignal,
    onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void,
  ): Promise<CommandResult>;
  /**
   * Runs one command OUTSIDE the protective container although one is in force. It exists for a single case:
   * a Git command on Windows where the container may not open the NUL device, after the owner allowed exactly
   * that command (tools/builtin/gitRoute.ts). The runner checks the case itself and refuses anything else; it
   * keeps what does not need the container (the bot's folder as working folder, the time limit, the output
   * caps, the scrubbed environment, ending everything the command started) and switches off Git's hooks.
   * Left out by a runner that has no such route. Never called without the owner's yes for that command, or a rule
   * learned from the owner's answers. `byRule` is given in the second case, with the repository the main process
   * looked at: Git then stays with that one and starts no program for signatures.
   */
  runOutside?(
    request: CommandRequest,
    policy: SandboxPolicy,
    signal: AbortSignal,
    onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void,
    byRule?: { repository: string },
  ): Promise<CommandResult>;
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

export interface BudgetScope {
  runId: string;
  taskId: string;
  botId: string;
  depth: number;
  activeWorkers: number;
  retries?: number;
  /** A routine's own token ceiling for this run. */
  tokenBudget?: number;
  /** The run's own conversation, and the tokens that conversation may use: one helper's ceiling inside a shared task. */
  sessionId?: string;
  sessionTokenBudget?: number;
}

/** Checked before every model call and every spawn. Fails closed: unreadable limits mean the defaults apply. */
export interface BudgetMeter {
  check(scope: BudgetScope): BudgetVerdict;
  record(e: UsageEvent): void;
  /** `sessionId` asks for what one conversation used (one helper of a shared task). */
  totals(q: { taskId?: string; botId?: string; day?: string; sessionId?: string }): UsageTotals;
  snapshot(scope: Pick<BudgetScope, 'taskId' | 'botId'>): MeterSnapshot;
  summary(): UsageSummary;
}

export interface MemoryProposalInput {
  scope: MemoryScopeId;
  path: string;
  kind: MemoryProposal['kind'];
  facts: string[];
  proposedBy: MemoryProposal['proposedBy'];
}

/** Whose search it is: a model used for it is counted for that task, and held to its limits. */
export interface MemorySearchBy {
  botId: string;
  runId: string;
  taskId: string;
  /** The conversation, or the helper's own part of one. */
  sessionId: string;
}

/** The single writer of memory files. Curated files change only through `write` (the user) or `apply` (a reviewed proposal). */
export interface MemoryStore {
  list(scope: MemoryScopeId): Promise<MemoryEntry[]>;
  read(scope: MemoryScopeId, path: string): Promise<MemoryEntry | null>;
  write(scope: MemoryScopeId, path: string, content: string, expectedHash?: string): Promise<MemoryWriteResult>;
  /** What a scope and the shared memory say about `query`, best first. Without `by`, the owner is looking. */
  search(scope: MemoryScopeId, query: string, limit?: number, by?: MemorySearchBy): Promise<MemorySearchHit[]>;
  propose(input: MemoryProposalInput): Promise<MemoryProposal>;
  proposals(): Promise<MemoryProposal[]>;
  apply(id: string, facts?: string[]): Promise<boolean>;
  reject(id: string): Promise<void>;
  reset(scope: MemoryScopeId): Promise<void>;
  /** Copies the scope's files into `folder`; returns the files written. */
  exportTo(scope: MemoryScopeId, folder: string): Promise<string[]>;
  appendDaily(scope: MemoryScopeId, facts: string[]): Promise<MemoryEntry>;
  /**
   * The part of a scope's memory that goes into a prompt, cut to `budgetChars`.
   * `aboutOwner: false` leaves out the notes about the owner (USER.md), for a
   * reader who is not the owner.
   */
  promptSlice(scope: MemoryScopeId, budgetChars: number, options?: { aboutOwner?: boolean }): Promise<string>;
}

export interface Roster {
  list(): BotDefinition[];
  get(id: string): BotDefinition | undefined;
  defaultBot(): BotDefinition;
  /** Names on the bot's allowlist that are registered: a pure function of the definition and the registry. */
  allowedTools(bot: BotDefinition, registry: ToolRegistry): string[];
}

export interface RunInit {
  kind: RunKind;
  botId: string;
  botName: string;
  sessionId: string;
  title: string;
  /** Continues an existing task (a resumed turn); otherwise a new task id is minted. */
  taskId?: string;
  parent?: { runId: string; depth: number; taskId: string };
  /** The run stops when this fires (the turn's own abort). */
  signal?: AbortSignal;
  /** Set for a turn the app started by itself (RunSummary.carryOn). */
  carryOn?: number;
}

export interface Run {
  id: string;
  kind: RunKind;
  botId: string;
  sessionId: string;
  taskId: string;
  parentId?: string;
  depth: number;
  /** Fires when the run is stopped, by the user, a parent or a budget. */
  signal: AbortSignal;
  abort(reason: string): void;
  setState(s: RunSummary['state']): void;
  setStep(n: number): void;
  /** Idempotent. Releases the worker slot. */
  end(): void;
  /** Resolves when the run has ended. */
  done: Promise<void>;
}

/**
 * Every piece of work in flight. `start` throws a RunRefusedError (see
 * runs/runRegistry.ts) when the depth or worker ceiling would be passed.
 */
export interface RunRegistry {
  start(init: RunInit): Run;
  get(id: string): Run | undefined;
  list(): RunSummary[];
  /** False when there is no such run. Stops its descendants too. */
  stop(id: string, reason: string): boolean;
  stopAll(waitMs: number): Promise<void>;
  /** Background work (scheduled runs, sub-agents) waits here for a free slot. Returns the release function. */
  acquireBackgroundSlot(signal: AbortSignal): Promise<() => void>;
  activeWorkers(): number;
  /** The runs that ended most recently, newest first, at most `limit`. Kept in memory only. */
  recent(limit: number): FinishedRun[];
  /**
   * Resolves when no chat turn is waiting for the model, so background work does not starve a person.
   * `exceptTaskId` leaves out the chat turn of that one task: work a turn handed over itself must not wait
   * for that very turn to end, or its result could never arrive while the turn is still going.
   */
  yieldToChat(signal: AbortSignal, options?: { exceptTaskId?: string }): Promise<void>;
}

export type LedgerEvent =
  | {
      type: 'tool';
      name: string;
      status: ToolResultStatus;
      ok: boolean;
      effect: 'read' | 'write';
      bookkeeping?: boolean;
      read?: string[];
      written?: string[];
      deleted?: string[];
      exitCode?: number | null;
      summary: string;
    }
  | { type: 'model-call'; finish: FinishReason; textChars: number };

export interface LedgerStats {
  modelCalls: number;
  toolCalls: number;
  toolFailures: number;
  filesRead: number;
  filesWritten: number;
  filesDeleted: number;
  commandsRun: number;
  /**
   * Commands that ran and exited non-zero. Not failures of the tool (the command gave its answer), but a
   * reply that reports one as a failure is telling the truth.
   */
  nonZeroExits: number;
  /** Calls that did not run: refused, denied, skipped, blocked, stopped. Not failures either, and just as reportable. */
  notRun: number;
  textChars: number;
}

/** An opaque position in the ledger, for "did anything real happen since". */
export type LedgerMark = number;

/** What a turn actually did, counted by the host. Reports come from here, never from the model's own account. */
export interface Ledger {
  record(e: LedgerEvent): void;
  stats(): LedgerStats;
  mark(): LedgerMark;
  /** True when a non-bookkeeping tool succeeded, or a file changed, since `mark`. */
  progressedSince(mark: LedgerMark): boolean;
  /** Absolute paths, in first-written order. */
  filesWritten(): string[];
  /** A factual end-of-turn report: what was done, and what is still open. */
  report(headline: string, open?: { done: number; total: number }): string;
}

export interface ReadRange {
  startLine?: number;
  endLine?: number;
}

export interface ReadTrackerIo {
  /** SHA-256 (hex) of the file's current content, or null when it cannot be read. */
  hashFile(abs: string): Promise<string | null>;
}

/** Remembers what the model has read, so unchanged files are not re-sent and stale reads are noticed. */
export interface ReadTracker {
  /** `skip` with `text` when the same range of an unchanged file is still in context. */
  beforeRead(abs: string, range: ReadRange): Promise<{ skip: boolean; text?: string }>;
  afterRead(abs: string, range: ReadRange, hash: string, messageId: string): void;
  /**
   * The bot changed or deleted the file. `contentHash` is the hash of the bytes it wrote, when exactly that is
   * known (the same hash `ReadTrackerIo.hashFile` gives): it becomes the state a later edit is checked against
   * without reading the disk again. Without it the file is hashed as it is found.
   */
  onWrite(abs: string, contentHash?: string): void;
  /** True when the file changed on disk since it was last read. */
  staleSince(abs: string): Promise<boolean>;
  hashAtRead(abs: string): string | undefined;
  /** The message holding a read was stubbed out of context. */
  markEvicted(messageId: string): void;
  /** The stub that stands in for an evicted read: says whether the file has changed since. Empty for a message this tracker did not record. */
  placeholder(messageId: string): Promise<string>;
}

export type GuardConfig = LoopProfile['guard'];

export interface GuardVerdict {
  /** 'skip': answered from an identical earlier result; 'block': refused as an exact repeat. */
  action: 'run' | 'skip' | 'block';
  /** Advisory text for the model. */
  note?: string;
  /** The result text to use in place of running the call. */
  text?: string;
}

/** One instance per turn, kept in turn state so it survives rounds. Blocks only exact repeats; everything else advises. */
export interface CallGuard {
  setIteration(n: number): void;
  check(call: PendingCall): GuardVerdict;
  /** Returns advisory notes this result triggered. */
  record(call: PendingCall, result: ExecutedCall): string[];
  /** A file changed: repeats of reads of it are legitimate again. */
  onMutation(paths: string[]): void;
  advisories(): string[];
  halt(): boolean;
  /** JSON-serialisable; pass back as `saved` to continue. */
  serialize(): unknown;
}

/** Live view of one session's turn state. Changes are persisted soon after, without blocking the caller. */
export interface TurnStateHandle {
  get(): TurnState;
  update(fn: (state: TurnState) => void): void;
  /** Records that work on a prompt or tool call is about to start. */
  admit(row: Omit<InboxRow, 'state'>): void;
  /** Must happen before the terminal event of the turn is emitted. */
  settle(id: string, state: Exclude<InboxRow['state'], 'pending'>): void;
}

/** Whose output a spill file holds. A bot can read only its own. */
export interface SpillOwner {
  botId: string;
  sessionId: string;
}

export interface SpillRef {
  /** Absolute path under scratch/<botId>/<sessionId>/. */
  path: string;
  lines: number;
  bytes: number;
}

export interface SpillStore {
  spill(owner: SpillOwner, label: string, text: string): Promise<SpillRef>;
  /** Head and tail of `text` with where the rest can be read. */
  preview(text: string, ref: SpillRef): string;
  isSpillPath(abs: string): boolean;
  prune(owner: SpillOwner): Promise<void>;
}

/** Runs while the app is running, with or without its window. There is no service that outlives the app. */
export interface SchedulerApi {
  start(): void;
  stop(): Promise<void>;
  /** One pass over what is due. Exposed for tests and for the timer. */
  tick(): Promise<void>;
  /** The computer woke from sleep: look now for what passed meanwhile. Never rejects. */
  wake(): Promise<void>;
  runNow(id: string): Promise<RunNowResult>;
  status(): SchedulerStatus;
  /** Validates the trigger; throws a plain-language Error when it cannot be scheduled. */
  save(routine: Routine): Promise<Routine>;
  remove(id: string): Promise<void>;
  list(): Promise<Routine[]>;
  history(id: string, limit: number): Promise<RoutineRun[]>;
  /**
   * Starts a routine because something happened (a message arrived). The
   * event's key is recorded before the run starts, so the same event never
   * starts the routine twice; the routine's rate cap and budget apply as to
   * any run. 'queued' means the cap was reached and it will start later.
   */
  fireEvent(routineId: string, event: RoutineEvent): Promise<FireResult>;
}

export interface SubagentSpec {
  botId: string;
  task: string;
  /** A read-only helper gets no write tools, whatever its allowlist says. */
  readOnly: boolean;
  toolNames?: string[];
  /**
   * Set by the goal service for a task of a goal (goals/service.ts). Everything here narrows the helper or
   * lets its owner watch and stop it; nothing widens what its bot may do.
   */
  goalTask?: {
    /** The helper's conversation id, chosen ahead so the task can name it before the helper starts. Must start with the helper prefix. */
    sessionId: string;
    /** Stops this one helper. The parent's own stop still stops it too. */
    signal: AbortSignal;
    /** The helper's events, as the loop emits them. */
    onEvent(event: StreamEvent): void;
    /** How long it may work before it is asked for a report. */
    timeoutMs: number;
    /** Passed to the helper's turn as they are. */
    goal: NonNullable<AgentTurnRequest['goal']>;
    restrictPolicy?: AgentTurnRequest['restrictPolicy'];
    surfaceRules?: string;
  };
}

/** What comes back from a sub-agent: a summary, never its transcript. */
export interface SubagentReport {
  ok: boolean;
  summary: string;
  /** Spill file with the full report when the summary was cut. */
  reportPath?: string;
  filesWritten: string[];
  exit: TurnExitReason;
  /** The helper's own conversation, so the page can link its card to it. */
  sessionId?: string;
}

/**
 * Everything a tool or the loop reaches outside itself. Approvals, audit,
 * secrets and sandbox policy are answered by the main process: the host only
 * asks, and holds no policy of its own.
 */
export interface HostServices {
  approvals: {
    /**
     * `onWaiting` is called when the main process has put the request to a person: with the id it waits under in
     * the approvals inbox. Once, or again with a new id where the owner chose another level meanwhile and the
     * request had to be made anew (loop/currentLevel.ts). A request answered at once (by a rule, a standing permission, a
     * refusal, or by being queued for later) never calls it. It is for what the conversation shows; the answer
     * is only ever what the promise resolves to.
     *
     * Aborting `signal` ends the wait at once, as a stop does. Aborting `recall` asks the main process to take the
     * request back and waits for its word: `cancelled`, or the answer it had already taken. An answer the owner
     * gave a moment before is then never lost.
     */
    request(input: ApprovalRequestInput, signal: AbortSignal, onWaiting?: (approvalId: string) => void, recall?: AbortSignal): Promise<ApprovalDecision>;
    /**
     * Hands an approval back to the main process with the payload about to run. True once per approval and
     * only for the payload it was given for; the executor calls this immediately before the tool runs.
     */
    redeem(token: ApprovalToken, payload: unknown): Promise<boolean>;
    cancelRun(runId: string): void;
  };
  audit: { append(entry: AuditInput): Promise<void> };
  secrets: {
    /** With `via: 'broker'` the answer is a handle, good only on `HostServices.brokerFetch` and only towards `origin`. */
    resolveBotSecret(botId: string, name: string, origin: string, via?: 'broker'): Promise<string | null>;
    /**
     * A mailbox's credential for one use. `botId` undefined is the app's own
     * fetch or something the owner did from the Mail page. Use it for the one
     * call and drop it: nothing is cached on this side.
     */
    /** `fresh` asks main for a newly fetched token: the service refused the one handed over before. */
    resolveMailbox(mailboxId: string, botId: string | undefined, use: MailUse, fresh?: boolean): Promise<ScopedSecret<MailboxCredential>>;
    /** With `via: 'broker'` every secret in the credential is a handle in the place of its value. */
    resolveConnector(connectorId: string, botId: string, via?: 'broker'): Promise<ScopedSecret<ConnectorCredential>>;
  };
  /**
   * A `fetch` whose requests the main process makes, swapping a broker handle
   * for its secret at the network boundary (see shared/broker.ts). The only
   * fetch on which a handle means anything.
   */
  brokerFetch: typeof fetch;
  models: {
    /**
     * One model call with no tools: a reader for untrusted text, or a vision
     * read of a page. The request carries no tool definitions, thinking is
     * off, the budget is checked first and the usage is metered. What comes
     * back is text a model wrote about a stranger's content: data.
     */
    oneShot(input: OneShotInput): Promise<{ ok: true; text: string } | { ok: false; kind: string }>;
  };
  /** Actions the owner allowed from the inbox while nobody was watching, to be carried out now. */
  deferred: { on(kind: DeferredKind, handler: (event: ApprovalResolved) => Promise<void>): void };
  mail: MailService;
  calendar: CalendarService;
  attachments: AttachmentService;
  connectors: ConnectorService;
  /** With `worktreeId`: the bot's rules moved onto that review worktree (main checks that it exists under the bot's own folder). */
  policy: { sandbox(botId: string, opts?: { worktreeId?: string }): Promise<SandboxPolicy | null> };
  meter: BudgetMeter;
  memory: MemoryStore;
  roster: Roster;
  runs: RunRegistry;
  runner: CommandRunner;
  spill: SpillStore;
  scheduler: SchedulerApi;
  runSubagent(spec: SubagentSpec, parent: ToolRunContext): Promise<SubagentReport>;
  search: SearchService;
  browser: BrowserClient;
  skills: SkillService;
  mcp: Pick<McpService, 'readyServerIds' | 'status'>;
  fleet: FleetService;
  goals: GoalService;
  traces: TraceRecorder;
  /** The owner's own coding programs. Every run is approved for its exact program, arguments, folder and task. */
  engines: EngineService;
  /** The host's end of desktop control; main owns the driver and decides. */
  desktop: DesktopClient;
  /** Whether this computer can do review worktrees at all. */
  worktrees: Pick<WorktreeService, 'available'>;
  settings(): Settings;
  now(): Date;
}

/** The host's end of desktop control, which only the main process owns. It can ask; main decides. */
export interface DesktopClient {
  /** False until main has said it has a driver that works and the owner switched desktop control on. */
  available(): boolean;
  /** Never rejects: no answer is an 'unavailable' result. */
  command(botId: string, command: DesktopCommand, signal?: AbortSignal): Promise<DesktopResult>;
}

/** Web search through the providers the owner added. Everything it returns is text from strangers: data. */
export interface SearchService {
  /** True when at least one provider is set up and switched on. */
  configured(): boolean;
  search(
    query: string,
    opts: { limit: number; botId: string; signal: AbortSignal },
  ): Promise<{ ok: true; results: SearchResult[]; providers: string[] } | { ok: false; message: string }>;
  /** One real search through one provider, for the owner's "try it". Never rejects. */
  test(providerId: string): Promise<SearchTestResult>;
}

/** The host's end of the browser window, which only the main process owns. It can ask; main decides. */
export interface BrowserClient {
  /** False once the main process has said it has no browser to offer. */
  available(): boolean;
  /** Never rejects: no answer is an 'unavailable' result. */
  command(botId: string, command: BrowserCommand, signal?: AbortSignal): Promise<BrowserResult>;
}

/** A workspace's own instruction file, as it goes into a prompt, or what was left out of it. */
export interface ProjectInstructions {
  text: string;
  truncated?: { keptChars: number; totalChars: number };
}

/**
 * Skills as the host sees them: only what the main process says is reviewed
 * and switched on for a bot. The host cannot mark a skill reviewed, and a
 * skill's text reaches a model only inside a data frame.
 */
export interface SkillService {
  forBot(bot: BotDefinition): Promise<SkillIndexEntry[]>;
  /** The list of a bot's skills as it goes into a prompt, cut to `budgetChars`. Empty when it has none. */
  index(bot: BotDefinition, budgetChars: number): Promise<string>;
  /** The text of a skill (SKILL.md), or of one other file in it. Null when the bot may not use it. */
  read(bot: BotDefinition, name: string, file?: string): Promise<SkillContent | null>;
  /** Suggests a skill to the owner. Nothing is installed. */
  propose(bot: BotDefinition, input: { name: string; body: string }): Promise<SkillInstallResult>;
  /** A trusted workspace's own instructions, sized for the window. Null when there are none or the folder is not trusted. */
  projectInstructions(bot: BotDefinition, workspaceRoot: string, windowTokens: number | undefined): Promise<ProjectInstructions | null>;
  /** Drops what was read from main; the next call asks again. */
  invalidate(): void;
}

/** Add-on (MCP) servers. Their tools are registered like a connector's, under `mcp-<serverId>`. */
export interface McpService {
  start(): void;
  /** Connects, reconnects and drops servers so that they match the settings. */
  sync(settings: Settings): void;
  /** Resolves when no server is still connecting, or after `timeoutMs`. Never rejects. */
  whenSettled(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  status(): McpServerStatus[];
  reconnect(id: string): Promise<McpServerStatus[]>;
  /**
   * Resolves once no program of this server is running any more: a connection that is still up is closed, and
   * every closing already under way (the server was just removed or switched off) is waited for. For whoever is
   * about to delete the server's files, which Windows refuses while its program runs. Never rejects.
   */
  release(id: string): Promise<void>;
  readyServerIds(): string[];
  shutdown(): Promise<void>;
}

/**
 * What is handed to a running conversation between two of its steps: a finished task's result, work handed
 * over, or (`side-context`) the app's own note to a side chat about where the work it is about stands. For
 * `side-context` the text was composed and framed as data by the app itself (fleet/note.ts) and `title` is
 * the app's one line for the owner.
 */
export interface TaskInboxDelivery {
  id: string;
  kind: 'task-result' | 'handoff' | 'side-context';
  fromBotId: string;
  fromBotName: string;
  taskId?: string;
  title: string;
  /** Text another bot wrote. Shown to the receiving model as data. */
  text: string;
  ok: boolean;
}

/** Background tasks and the hand-offs between bots. */
export interface FleetService {
  /** `origin` is the conversation the result goes back to and the bot that asked. Refuses when the bot may not hand work to that bot. */
  startTask(req: FleetTaskRequest, origin?: { sessionId: string; botId: string }): Promise<FleetStartResult>;
  /** False when there is no such task or it has already ended. */
  stopTask(id: string): boolean;
  tasks(): FleetTask[];
  inbox(): FleetInboxItem[];
  dismissInbox(id: string): void;
  /**
   * Whether a result that comes back to this conversation while nobody is talking there starts a turn by
   * itself: the owner's switch, and only the owner's own conversations (fleet/carryOn.ts).
   */
  carriesOn(sessionId: string): boolean;
  /**
   * Notes on results that were `due` that their turn is being started, or that it is not and they wait for the
   * owner. Resolves with whether that is on disk: a turn is started only after a yes, so that no result starts
   * two, whatever happens to the app in between.
   */
  markCarryOn(ids: readonly string[], as: 'started' | 'held'): Promise<boolean>;
  /**
   * Waits until fewer of this conversation's handed-over tasks are open than now, or until `ms` has passed,
   * or the signal fires. Resolves either way; never rejects. For check_tasks, so a bot can wait for a result
   * inside its own turn instead of asking again and again.
   */
  waitForTask(owner: { sessionId: string; botId: string }, ms: number, signal: AbortSignal): Promise<void>;
  /** Removes and returns what is waiting for this conversation. Called only at a step boundary. */
  drain(owner: { sessionId: string; runId: string; botId: string }): TaskInboxDelivery[];
  board(): FleetBoard;
  shutdown(): Promise<void>;
}

/** What the tool that hands out tasks is told about one of them when it has ended. */
export interface GoalTaskOutcome {
  taskId: string;
  title: string;
  botId: string;
  botName: string;
  ok: boolean;
  state: 'done' | 'failed' | 'stopped';
  /** Bounded: the helper's report, cut to the profile's size, with where the whole of it is. */
  report: string;
  reportPath?: string;
  /** The helper's own conversation: the full transcript. Absent when it never started. */
  sessionId?: string;
  readUntrusted: boolean;
  filesWritten: string[];
}

/** One task as the lead asked for it. `bot` absent means a copy of the asking bot. */
export interface GoalTaskAsk {
  title: string;
  task: string;
  bot?: string;
}

/** Goals: a lead bot's plan, the tasks it hands out, and what comes back (goals/service.ts). */
export interface GoalService {
  start(req: GoalStartRequest, origin?: { platform: 'discord' | 'telegram' | 'slack' }): GoalStartResult;
  /** Stops the lead and every task. False when there is no such goal or it has ended. */
  stop(id: string): boolean;
  /** Stops one task; the rest of the goal goes on. */
  stopTask(id: string, taskId: string): boolean;
  /** Continues a goal that was interrupted when the app closed, or put on hold by "Pause all bots". */
  resume(id: string): GoalActionResult;
  /**
   * "Pause all bots" was switched on: every goal that is going is put on hold. Its lead and its tasks stop, no
   * task still waiting its turn starts, and it is written down as interrupted by the pause, to be continued by
   * the owner once the bots are resumed. Returns how many goals were put on hold.
   */
  holdForPause(): number;
  /** Takes a goal that has ended off the list. */
  dismiss(id: string): boolean;
  list(): Goal[];
  /**
   * Why this conversation may not hand out tasks right now, as a fixed sentence, or null when it may. Asked
   * before the owner is asked anything.
   */
  refusalFor(sessionId: string, count: number): string | null;
  /**
   * Hands out tasks for the goal this conversation works on, runs them side by side within the owner's
   * limits, and resolves when every one of them has ended. Never rejects; one task failing does not end the others.
   */
  delegate(asks: GoalTaskAsk[], ctx: ToolRunContext): Promise<{ ok: true; outcomes: GoalTaskOutcome[] } | { ok: false; message: string }>;
  /** What a request for the owner's yes from this conversation is labelled with, when it is work on a goal. */
  labelFor(sessionId: string): DelegatedLabel | undefined;
  /** Called once with each goal that ends, for whoever promised to say so (a messaging platform). */
  onEnded(listener: (goal: Goal) => void): () => void;
  shutdown(): Promise<void>;
}

/** Writes what each task did as spans, to files on this computer. Never throws; never holds content. */
export interface TraceRecorder {
  runStarted(run: RunSummary & { taskId: string }): void;
  runEnded(runId: string, outcome: FinishedRun['outcome']): void;
  modelCall(e: UsageEvent & { durationMs?: number }): void;
  toolCall(e: { runId: string; taskId: string; botId: string; name: string; status: ToolResultStatus; startedAtMs: number; durationMs: number }): void;
  /** Newest first. */
  list(limit: number): Promise<TraceSummary[]>;
  read(traceId: string): Promise<TraceSpan[]>;
  /** Every span that started at or after `sinceUnixMs`, oldest first, for counting. Empty when the files cannot be read. */
  spansSince(sinceUnixMs: number): Promise<TraceSpan[]>;
  flush(): Promise<void>;
}

/** A credential main released, or the reason it did not. */
export type ScopedSecret<T> = { ok: true; value: T } | { ok: false; reason: SecretRefusal };

export interface OneShotInput {
  role: 'fast' | 'vision' | 'main';
  bot?: BotDefinition;
  system: string;
  user: string | ContentPart[];
  maxOutputTokens: number;
  purpose: 'mail-reader' | 'document-reader' | 'vision';
  scope: { runId: string; taskId: string; botId: string };
  signal: AbortSignal;
}

// ---------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------

export interface AgentTurnRequest {
  turnId: string;
  sessionId: string;
  runKind: RunKind;
  botId: string;
  /** Unset means the bot's model, then the main model. */
  model?: ModelRef;
  pinModel?: boolean;
  /**
   * The new message, "continue", or, for a turn the app starts by itself because background jobs came back, the
   * how-manieth such turn in a row it is. That turn has no words of anybody's as its input: what it is told to
   * do is fixed (loop/notes.ts CARRY_ON_NOTE), and the results reach it the way every result does.
   */
  input: { text: string; images?: { mediaType: ImageMediaType; data: string }[] } | { resume: true } | { carryOn: number };
  /** No tool is offered (Discord). */
  chatOnly?: boolean;
  /** When given, the transcript is not read: the caller owns the history (Discord). */
  history?: ChatMessage[];
  parent?: { runId: string; depth: number; taskId: string };
  /** Nobody is watching: anything that needs approval is queued and not done. */
  unattended?: boolean;
  /** `input` carries words from outside beside the owner's own (what started an event-started run). See ToolRunContext.outsideInput. */
  outsideInput?: boolean;
  tokenBudget?: number;
  planFirst?: boolean;
  /** Narrows the bot's allowlist for this turn; can never widen it. */
  toolNames?: string[];
  deadlineMs?: number;
  systemPromptKind?: 'default' | 'readonly-subagent';
  /** Guidance the user adds while the turn runs; the loop drains it at each step boundary. */
  steer?: SteerSource;
  /** Extra rules for the surface the turn came from (a messaging platform, a group chat). Written by the host, never by a sender. */
  surfaceRules?: string;
  /** In a group chat: recorded with what the bot says in this turn, so the conversation shows who said what. */
  speaker?: { botId: string; name: string };
  /**
   * The conversation whose pickers (how much it asks, how carefully it thinks) this turn goes by, where that is
   * not its own: a member of a group has a conversation of its own, and the owner sets them for the group.
   */
  controlsSessionId?: string;
  /**
   * One loop detector across several turns (a goal loop, a workflow step that is tried again). `saved` is
   * what the turn before handed to `save`; the turn's own detector starts from it instead of from nothing,
   * and its state is handed to `save` when the turn ends, however it ends. Without this a bot that repeats
   * the same failing call once per turn is never caught, because each turn alone looks fine.
   */
  persistentGuard?: { saved?: unknown; save(state: unknown): void };
  /**
   * The turn is the lead's work on a goal, or one task of it. `mayDelegate` is what offers the tool that
   * hands out tasks; `tokenBudget` and `steps` are the turn's own ceilings (a task's), on top of every
   * other limit; `noMemory` keeps the bot's notes out of the turn. Set only by the goal service.
   */
  goal?: {
    goalId: string;
    role: 'lead' | 'task';
    mayDelegate: boolean;
    tokenBudget?: number;
    steps?: number;
    noMemory?: boolean;
    /** Asked before every model call, after the meter: the whole goal's own ceiling. A fault is read as "not allowed". */
    check?(): BudgetVerdict;
  };
  /**
   * Narrows the bot's containment rules for this turn: a task of a goal gets no folder and no network its
   * lead does not have as well. Called with the rules main resolved; what it returns must allow no more.
   */
  restrictPolicy?(policy: SandboxPolicy): SandboxPolicy;
}

export interface SteerSource {
  /** Removes and returns what has been queued since the last call. */
  drain(): string[];
}

export interface TurnResult {
  exit: TurnExitReason;
  outcome: TurnOutcome;
  finalText: string;
  totals: UsageTotals;
  filesWritten: string[];
  /** The host-composed report of what was done, when one was produced. */
  report?: string;
}

export interface TokenEstimator {
  estimateTextTokens(text: string): number;
  estimateMessageTokens(messages: ChatMessage[]): number;
  estimateToolsTokens(tools: ToolDefinition[]): number;
  scaleUp(estimate: number, reported: number): number;
}

export interface PlanInput {
  role: 'main' | 'planner' | 'fast' | 'vision';
  model?: ModelRef;
  pinned?: boolean;
  bot?: BotDefinition;
}

export interface TurnStateStore {
  load(sessionId: string): Promise<TurnState>;
  handle(sessionId: string): Promise<TurnStateHandle>;
  /** Resolves once everything changed so far is on disk. */
  flush(): Promise<void>;
}

/** Everything the loop touches outside itself, injected so it can be driven by a scripted model in tests. */
export interface AgentLoopDeps {
  settings(): Settings;
  /** The numbers a turn runs on, with the owner's limits laid over them. `local` picks the local profile (see LoopExtras.wantsLocalProfile). */
  profile(limits: BudgetLimits, options?: { local?: boolean }): LoopProfile;
  roster: Roster;
  registry: ToolRegistry;
  executor: ToolExecutor;
  services: HostServices;
  /**
   * The one model-call path (see providers/failover.ts streamCompletion). `maxRetries` is the owner's limit
   * on re-sending a failed request, as it applies to the bot making the call.
   */
  completion(plan: CompletionPlan, req: ChatRequest, signal: AbortSignal, options?: { maxRetries?: number }): AsyncIterable<StreamEvent>;
  planFor(input: PlanInput): CompletionPlan | undefined;
  context: {
    budgetFor(plan: CompletionPlan, input: Pick<ContextBudgetInput, 'thinking'>, signal: AbortSignal): Promise<ContextBudget>;
    renderRequest(input: RenderRequestInput): ChatMessage[];
    createRetention(thresholds: RetentionThresholds): Retention;
    compaction(deps: CompactionDeps, state: CompactionState): Promise<CompactionResult>;
    systemPrompt(input: SystemPromptInput): string;
    tokens: TokenEstimator;
  };
  transcripts: TranscriptSink;
  turnState: TurnStateStore;
  createGuard(config: GuardConfig, saved?: unknown): CallGuard;
  createReadTracker(io: ReadTrackerIo): ReadTracker;
  createNudger(caps: LoopProfile['nudgeCaps']): Nudger;
  createLedger(): Ledger;
  timers: Timers;
  now(): Date;
  log: Log;
  /**
   * What the composition root adds around the loop. Every member is optional
   * so the loop can be driven by plain fakes; the running app sets them all.
   */
  extras?: LoopExtras;
}

export interface LoopExtras {
  /** Says when the owner chose another level, so that a request waiting for them is asked again at that one. */
  levelChanges?: LevelChanges;
  /** Where the retention marks of a conversation are kept between turns, so the request prefix stays the same. */
  marks?: { read(sessionId: string): Promise<string | null>; write(sessionId: string, json: string): Promise<void> };
  /** Reports how full the context is for a task, for the meters bar and for the result caps. */
  meterContext?(taskId: string, context: NonNullable<MeterSnapshot['context']> | undefined): void;
  /**
   * What the system prompt says about this machine and session beyond what the loop knows itself.
   * `windowTokens` is the usable window when it is known; `profile` says which way of working the turn uses.
   */
  promptExtras?(input: {
    bot: BotDefinition;
    /** The conversation the turn is in: whether a job that comes back later starts a turn there depends on it. */
    sessionId: string;
    runKind: RunKind;
    depth: number;
    policy: SandboxPolicy | null;
    plan: CompletionPlan;
    windowTokens?: number;
    profile: LoopProfile['kind'];
    /** The level the turn starts at: the one chosen for its chat, or else its bot's (a read-only bot stays read only). */
    level?: PermissionPreset;
    /**
     * Set only for a turn that is work on a goal: the tools the turn is really offered. A task of a goal may
     * have fewer than its bot's own list, and what the prompt says is switched on has to match.
     */
    goalTools?: string[];
  }): Promise<Partial<SystemPromptInput>>;
  /**
   * Awaited once per turn before the tool list is built, so that services
   * which connect in the background (add-on servers) have had their chance.
   * It must not reject and must give up when `signal` fires.
   */
  beforeTurn?(input: { bot: BotDefinition; runKind: RunKind; signal: AbortSignal }): Promise<void>;
  /**
   * Results of background tasks and work handed over by other bots, waiting
   * for this conversation. Drained only at a step boundary, never while a
   * model call or a tool is in flight, and given to the model as data.
   */
  taskInbox?: { drain(owner: { sessionId: string; runId: string; botId: string }): TaskInboxDelivery[] };
  /**
   * Whether this turn should use the local profile: the owner's setting, and
   * for 'auto' what is known about the model's server and usable window. The
   * loop asks once it has the plan and the budget, and passes the answer to
   * `deps.profile(limits, { local })`. Absent means the standard profile.
   */
  wantsLocalProfile?(input: { plan: CompletionPlan; usableWindow: number | undefined }): boolean;
  /** Counts, per model, the tool calls a model made and the ones that had to be mended. */
  repairs?: { record(model: string, kind: 'call' | 'promotion' | 'json-repair' | 'shape-repair'): void };
  /**
   * Sampling values for this plan's model, where the catalogue has a recommendation. `thinking` is what the
   * request about to be sent says about thinking; a family's values differ with it.
   */
  sampling?(plan: CompletionPlan, thinking?: 'off' | 'on'): { temperature?: number; topP?: number; topK?: number } | undefined;
  /** An exact token counter for this plan's server, where it offers one. Undefined means estimate. */
  tokenCounter?(plan: CompletionPlan): TokenCounter | undefined;
  /** Builds the hook that turns lasting facts into memory proposals before a summary replaces them. */
  offerFacts?(input: {
    bot: BotDefinition;
    sessionId: string;
    runId: string;
    signal: AbortSignal;
    complete: CompactionDeps['complete'];
  }): CompactionDeps['offerFacts'];
  /**
   * Loads the pictures tool results point at, scaled down, just before a
   * request is built. Keys of the answer are `toolImageKey(ref)`; a picture
   * that cannot be loaded is simply absent. Only files the owner's bot may
   * read and pictures in quarantine are ever loaded.
   */
  resolveToolImages?(refs: ToolImageRef[], owner: { botId: string; sessionId: string }, signal: AbortSignal): Promise<Map<string, { mediaType: ImageMediaType; data: string }>>;
  /**
   * A server refused a request and said how large its window really is. The
   * loop uses the figure for the rest of the turn; this lets the host keep it
   * for the turns after, which would otherwise start from the old figure and
   * be refused the same way.
   */
  noteStatedWindow?(plan: CompletionPlan, window: number): void;
  /**
   * Called once per turn, after the first reply of the turn's own model came
   * back. Some local servers only know the window a model is really loaded
   * with once it has answered; the figure, when one was read, is returned so
   * the running turn can use it as well.
   */
  afterFirstReply?(plan: CompletionPlan, signal: AbortSignal): Promise<number | undefined>;
  /**
   * Where this turn's writes go, asked once the bot's rules are known and before any tool is offered.
   * 'worktree': the loop asks for the rules again with that id, and the turn works in the review copy.
   * 'refused': a review was wanted and no copy could be made, so every tool that changes something is taken
   * away for the turn and the message is shown once; nothing is ever written to the owner's folder instead.
   * A hook that throws is treated as 'refused'.
   */
  workspaceMode?(input: { bot: BotDefinition; sessionId: string; taskId: string; runKind: RunKind; policy: SandboxPolicy; title: string; signal: AbortSignal }): Promise<WorkspaceMode>;
  /**
   * Called once when a turn that got as far as starting its run is over, after its last event went out.
   * Awaited, so whoever waited for the turn finds a review brought up to date; it must not reject and must not hang.
   */
  turnEnded?(input: { sessionId: string; botId: string; taskId: string; runKind: RunKind; filesWritten: string[] }): Promise<void>;
  /**
   * Prepares the summary of a long conversation ahead of time. `consider` is called at each step boundary
   * with the conversation as it then stands; `take` is offered to compaction when a summary is needed.
   */
  presummary?: Presummariser;
}
