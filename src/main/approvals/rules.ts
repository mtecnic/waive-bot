import type { ApprovalRequestInput, Grant, PermissionPreset } from '../../shared/approvals';
import type { ActionClass } from '../../shared/tools';
import { payloadHash } from './hash';

export type RuleOutcome = 'allow' | 'ask' | 'deny';

/**
 * What each preset does with each class of action. Every class has a rule in
 * every preset: there is no tier that "never asks", and a command that
 * deletes is judged as a delete or as a command with a finding, not as "just
 * shell". (The earlier project ranked tools by risk tier and put the
 * shell at a tier that never asked, so `rm` walked past the delete policy.)
 *
 * This is data, and a table test maps every class under every preset.
 */
export const PRESET_RULES: Record<PermissionPreset, Record<ActionClass, RuleOutcome>> = {
  // Look, never touch.
  locked: {
    read: 'allow',
    list: 'allow',
    search: 'allow',
    write: 'deny',
    edit: 'deny',
    delete: 'deny',
    shell: 'deny',
    network: 'deny',
    'outside-workspace': 'deny',
    memory: 'deny',
    delegate: 'deny',
    schedule: 'deny',
    plan: 'deny',
    send: 'deny',
    'mail-draft': 'deny',
    'mail-organise': 'deny',
    'calendar-write': 'deny',
    'connector-write': 'deny',
    'db-write': 'deny',
    // Nothing is opened, typed, called or handed over; a tool the owner marked as only looking is still looking.
    'browser-navigate': 'deny',
    'browser-act': 'deny',
    'mcp-call': 'deny',
    'mcp-read': 'allow',
    handoff: 'deny',
    // No program is started and nothing on the screen is looked at or touched.
    'engine-run': 'deny',
    'desktop-read': 'deny',
    'desktop-act': 'deny',
  },
  // The default: reading is free, everything that changes something asks.
  ask: {
    read: 'allow',
    list: 'allow',
    search: 'allow',
    write: 'ask',
    edit: 'ask',
    delete: 'ask',
    shell: 'ask',
    network: 'ask',
    'outside-workspace': 'deny',
    // The bot's own notes. Lasting memory files change only through a proposal the user applies in the Memory page.
    memory: 'allow',
    delegate: 'ask',
    schedule: 'ask',
    plan: 'ask',
    // Sending always reaches a person or a send rule; see mustAlwaysAsk.
    send: 'ask',
    // A draft changes nothing outside the app and sends nothing.
    'mail-draft': 'allow',
    'mail-organise': 'ask',
    'calendar-write': 'ask',
    'connector-write': 'ask',
    'db-write': 'ask',
    // A site off the owner's list, anything typed into a page, and an add-on's tool each ask.
    'browser-navigate': 'ask',
    'browser-act': 'ask',
    'mcp-call': 'ask',
    // Only tools the owner marked as changing nothing are filed here.
    'mcp-read': 'allow',
    // Handing work to another bot is judged like delegating to one.
    handoff: 'ask',
    // One of the owner's coding programs is not contained by the app: every run asks (see mustAlwaysAsk).
    'engine-run': 'ask',
    // Looking at a window of an app the owner allowed changes nothing; every click or keystroke asks.
    'desktop-read': 'allow',
    'desktop-act': 'ask',
  },
  // File changes inside the workspace are undoable, so they run; the rest still asks.
  auto: {
    read: 'allow',
    list: 'allow',
    search: 'allow',
    write: 'allow',
    edit: 'allow',
    delete: 'ask',
    shell: 'ask',
    network: 'ask',
    // A folder outside the workspace is opened by adding it to the bot, never by a mode.
    'outside-workspace': 'deny',
    memory: 'allow',
    delegate: 'ask',
    schedule: 'ask',
    plan: 'ask',
    send: 'ask',
    'mail-draft': 'allow',
    // Labels, read state and archiving can be put back by hand; nothing leaves the mailbox.
    'mail-organise': 'allow',
    'calendar-write': 'ask',
    'connector-write': 'ask',
    'db-write': 'ask',
    // Nothing here can be undone from the app, so the mode does not wave it through: a site or an add-on tool runs
    // unasked only once the owner allowed exactly that site or that tool, and typing into a page always asks.
    'browser-navigate': 'ask',
    'browser-act': 'ask',
    'mcp-call': 'ask',
    'mcp-read': 'allow',
    handoff: 'ask',
    // Neither can be undone from the app, so the mode waves neither through.
    'engine-run': 'ask',
    'desktop-read': 'allow',
    'desktop-act': 'ask',
  },
};

/** Rule keys of requests that copy a mail attachment out of safekeeping into a bot's folder. */
export const ATTACHMENT_RELEASE_RULE_PREFIX = 'mail:save-attachment:';

/**
 * The rule key of a command that runs outside the protective container on the owner's yes (Git on Windows). No
 * permission that was ever remembered carries this key, so none can answer for such a command; the key is also
 * what the audit log shows for it.
 */
export const OUTSIDE_CONTAINER_RULE_PREFIX = 'shell:outside-container:';

/** Whether a request is for a command that would run outside the protective container. The key is checked as well as the fact. */
export function runsOutsideContainer(request: Pick<ApprovalRequestInput, 'facts' | 'ruleKey'>): boolean {
  return request.facts?.outsideContainer === true || request.ruleKey.startsWith(OUTSIDE_CONTAINER_RULE_PREFIX);
}

/** A delete of more than this many files always asks. */
export const MAX_UNASKED_DELETE_FILES = 200;
/** A delete of more than this many bytes always asks. */
export const MAX_UNASKED_DELETE_BYTES = 500 * 1024 * 1024;

export interface RuleInput {
  preset: PermissionPreset;
  request: ApprovalRequestInput;
  /** Whether commands run inside an operating-system sandbox on this machine. Without one, every command asks. */
  commandsContained: boolean;
}

/**
 * The preset's rule for one request, before any grant is looked at. Decided
 * by code from the request's class and facts; never by a model.
 */
export function resolveRule(input: RuleInput): RuleOutcome {
  const outcome = PRESET_RULES[input.preset][input.request.action];
  if (outcome === 'deny') return 'deny';
  if (mustAlwaysAsk(input.request) !== null) return 'ask';
  // Nothing stops an uncontained command from reaching the rest of the PC, so no preset waves one through.
  if (input.request.action === 'shell' && !input.commandsContained) return 'ask';
  return outcome;
}

/**
 * A reason code why this request must be put to the user whatever the preset
 * or any standing grant says, or null. These are facts about this one action
 * that no earlier "yes" could have seen:
 * - a delete of a workspace root, of the trash itself (which cannot be
 *   undone), of more than 200 files or 500 MB, or one whose move to the
 *   trash failed (approving it deletes for good);
 * - a command the classifier attached any finding to;
 * - a message being sent, a call that changes something on a connected API,
 *   a database statement that is not a read, text typed into a web page, and a calendar event that
 *   invites people, and the original of a file a stranger sent being
 *   copied into a bot's folder, one of the owner's coding programs being started, and a click or keystroke
 *   in another app. For these no standing "always" or "for this task" can
 *   exist at all: only a yes to the exact payload (given at once, or to a
 *   queued request for the next run) lets one through. A send has one more
 *   way: a send rule, which is evaluated by the inbox, not here;
 * - a command that would run outside the protective container (Git on
 *   Windows). For it not even a yes saved for the next run counts, and the
 *   inbox refuses one that is asked with nobody present.
 */
export function mustAlwaysAsk(request: ApprovalRequestInput): string | null {
  const facts = request.facts;
  if (request.action === 'delete' || request.kind === 'delete') {
    if (facts?.isWorkspaceRoot === true) return 'delete-workspace-root';
    if (facts?.isTrash === true) return 'delete-from-trash';
    if (facts?.trashFailed === true) return 'trash-failed';
    if ((facts?.fileCount ?? 0) > MAX_UNASKED_DELETE_FILES) return 'delete-many-files';
    if ((facts?.totalBytes ?? 0) > MAX_UNASKED_DELETE_BYTES) return 'delete-large';
  }
  // A command that leaves the container on the owner's yes: that yes is for this one command, this one time.
  if (runsOutsideContainer(request)) return 'outside-container';
  if (request.findings !== undefined && request.findings.length > 0) return 'command-finding';
  if (request.action === 'send' || request.kind === 'mail-send') return 'send-needs-approval';
  if (request.action === 'connector-write') return 'connector-write';
  if (request.action === 'db-write') return 'db-write';
  // What is typed into a stranger's page, or a form sent to it, is different every time: no earlier yes saw this one.
  if (request.action === 'browser-act') return 'browser-act';
  // A program the app does not contain, and a click or keystroke in another app: the task and the control differ
  // every time, so there is never an "always allow" for either. The kind is checked as well as the class, so a
  // request filed under another class is still caught.
  if (request.action === 'engine-run' || request.kind === 'engine-run') return 'engine-run';
  if (request.action === 'desktop-act' || (request.kind === 'desktop' && request.action !== 'desktop-read')) return 'desktop-act';
  if (request.action === 'calendar-write' && facts?.hasAttendees === true) return 'event-with-attendees';
  // Filed as a write, but "writes run without asking" was never meant to hand a bot a stranger's file. The rule key
  // is checked as well as the fact, so a request that forgot the fact is still caught.
  if (facts?.releasesOutsideFile === true || request.ruleKey.startsWith(ATTACHMENT_RELEASE_RULE_PREFIX)) return 'attachment-release';
  return null;
}

/**
 * Whether a grant covers this exact request. Keys are compared whole: a
 * grant for `tool:write_file`, `shell:git status` or `net:example.com`
 * covers that key for that bot and nothing else. (The earlier project once let a single "always" for one tool wave every terminal
 * command through; a grant here can never be a blanket.)
 *
 * - `always-allow` covers only requests that offered "always".
 * - `allow-for-task` covers the task it was given in; when it carries a
 *   payload hash (it was given for an action that did not offer "always") it
 *   covers only that same payload again.
 * - `next-run` covers the one payload the user saw in the inbox.
 *
 * `nowMs`, when given, also rejects an expired grant.
 */
export function grantCovers(grant: Grant, request: ApprovalRequestInput, nowMs?: number): boolean {
  if (grant.botId !== request.botId || grant.ruleKey !== request.ruleKey) return false;
  if (nowMs !== undefined && grant.expiresAt !== undefined) {
    const expires = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expires) || expires <= nowMs) return false;
  }
  switch (grant.scope) {
    case 'always-allow':
      return request.alwaysAllowOffered;
    case 'allow-for-task':
      if (grant.taskId === undefined || grant.taskId !== request.taskId) return false;
      return grant.payloadHash === undefined ? request.alwaysAllowOffered : grant.payloadHash === safeHash(request.payload);
    case 'next-run':
      return grant.payloadHash !== undefined && grant.payloadHash === safeHash(request.payload);
    default:
      return false;
  }
}

/** Null when the payload cannot be written canonically; such a payload matches no grant. */
function safeHash(payload: unknown): string | null {
  try {
    return payloadHash(payload);
  } catch {
    return null;
  }
}

export type Resolution =
  | { outcome: 'allow'; via: 'rule' }
  | { outcome: 'allow'; via: 'grant'; grant: Grant }
  | { outcome: 'ask'; mustAsk: string | null }
  | { outcome: 'deny'; reasonCode: string };

export interface ResolveInput extends RuleInput {
  grants: readonly Grant[];
  nowMs: number;
}

/**
 * Everything short of asking a person. Pure and deterministic.
 *
 * Order:
 * 1. A preset's "deny" is final. Grants turn "ask" into "allow"; they never
 *    lift a refusal, so switching a bot to Locked stops it at once, whatever
 *    was allowed earlier.
 * 2. A grant for exactly this payload (the user saw it in the inbox and
 *    allowed it for the next run).
 * 3. `mustAlwaysAsk`: nothing below this line can answer for the user.
 * 4. A grant for this task.
 * 5. An always-allow grant for this bot and exactly this rule key. For a
 *    command it counts only while commands are contained.
 * 6. The bot's preset.
 */
export function resolveRequest(input: ResolveInput): Resolution {
  const { request, preset, commandsContained, grants, nowMs } = input;
  const presetOutcome = PRESET_RULES[preset][request.action];
  if (presetOutcome === 'deny') return { outcome: 'deny', reasonCode: `preset-${preset}` };

  // Not for a command that would leave the container: its yes is given by a person who is there, at that moment.
  const nextRun = runsOutsideContainer(request) ? undefined : grants.find((grant) => grant.scope === 'next-run' && grantCovers(grant, request, nowMs));
  if (nextRun !== undefined) return { outcome: 'allow', via: 'grant', grant: nextRun };

  const mustAsk = mustAlwaysAsk(request);
  if (mustAsk !== null) return { outcome: 'ask', mustAsk };

  const forTask = grants.find((grant) => grant.scope === 'allow-for-task' && grantCovers(grant, request, nowMs));
  if (forTask !== undefined) return { outcome: 'allow', via: 'grant', grant: forTask };

  const uncontainedCommand = request.action === 'shell' && !commandsContained;
  if (!uncontainedCommand) {
    const always = grants.find((grant) => grant.scope === 'always-allow' && grantCovers(grant, request, nowMs));
    if (always !== undefined) return { outcome: 'allow', via: 'grant', grant: always };
    if (presetOutcome === 'allow') return { outcome: 'allow', via: 'rule' };
  }
  return { outcome: 'ask', mustAsk: null };
}
