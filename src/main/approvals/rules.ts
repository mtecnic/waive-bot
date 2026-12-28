import type { ApprovalRequestInput, Grant, PermissionPreset } from '../../shared/approvals';
import { stricterLevel } from '../../shared/sandbox';
import type { ActionClass } from '../../shared/tools';
import { payloadHash } from './hash';

export type RuleOutcome = 'allow' | 'ask' | 'deny';

/**
 * What each level does with each class of action. Every class has a rule in
 * every level: there is no tier that "never asks", and a command that
 * deletes is judged as a delete or as a command with a finding, not as "just
 * shell". (The earlier project ranked tools by risk tier and put the
 * shell at a tier that never asked, so `rm` walked past the delete policy.)
 *
 * The five levels, strictest first:
 * - `locked` (Read only): looking is all it does.
 * - `ask` (Ask for everything): reading is free, everything that changes something asks.
 * - `auto` (Auto inside its folder): what stays inside the bot's own folder and can be put back runs.
 * - `trusted` (Trusted): also reaches out to read and to hand work on.
 * - `full` (Full auto): also changes things outside the folder that the owner gave it write access to.
 *
 * "allow" in this table is never the whole answer. `mustAlwaysAsk` names the
 * actions that are put to the owner whatever the level says, an uncontained
 * command always asks, and the rule on risky combinations (SEC5) takes back
 * what the two loosest levels add (see `GATE_HELD_CLASSES`).
 *
 * This is data, and a table test maps every class under every level.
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
    'home-control': 'deny',
    'home-switch': 'deny',
    'home-secure': 'deny',
    'sheet-write': 'deny',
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
    // The owner's home: a light, a plug or scene, a lock or door (shared/homeAssistant.ts).
    'home-control': 'ask',
    'home-switch': 'ask',
    'home-secure': 'ask',
    'sheet-write': 'ask',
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
  // What stays inside the bot's own folder and can be put back runs; everything that reaches further still asks.
  auto: {
    read: 'allow',
    list: 'allow',
    search: 'allow',
    write: 'allow',
    edit: 'allow',
    // A delete is a move to "Recently deleted", which the owner can put back. The deletes that cannot be put
    // back, and the very large ones, are named in mustAlwaysAsk and ask at every level.
    delete: 'allow',
    // Only a command held inside the protective container, and only one the classifier attached no warning sign
    // to: an uncontained command asks (resolveRule), and one with any finding asks (mustAlwaysAsk). "Full auto"
    // also runs a script and a delete by command there, in the bot's own folder (isFolderWork).
    shell: 'allow',
    network: 'ask',
    // A folder outside the workspace is opened by adding it to the bot, never by a level.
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
    'home-control': 'ask',
    'home-switch': 'ask',
    'home-secure': 'ask',
    'sheet-write': 'ask',
    'db-write': 'ask',
    // Nothing here can be undone from the app, so this level does not wave it through: a site or an add-on tool
    // runs unasked only once the owner allowed exactly that site or that tool, and typing into a page always asks.
    'browser-navigate': 'ask',
    'browser-act': 'ask',
    'mcp-call': 'ask',
    'mcp-read': 'allow',
    handoff: 'ask',
    // Neither can be undone from the app, so this level waves neither through.
    'engine-run': 'ask',
    'desktop-read': 'allow',
    'desktop-act': 'ask',
  },
  // Everything in "auto", and it may also go and read (the web, its browser, its add-ons), hand work to the
  // bots the owner listed for it, set up its own scheduled tasks and follow its own plan. What changes something
  // outside its folder still asks.
  trusted: {
    read: 'allow',
    list: 'allow',
    search: 'allow',
    write: 'allow',
    edit: 'allow',
    delete: 'allow',
    shell: 'allow',
    // web_fetch, web_search and research, within the sites the bot's own internet setting allows.
    network: 'allow',
    'outside-workspace': 'deny',
    memory: 'allow',
    // Only to the bots ticked for it; the host offers no other.
    delegate: 'allow',
    schedule: 'allow',
    plan: 'allow',
    // A message to a person asks at every level (mustAlwaysAsk), unless a send rule the owner wrote covers it.
    send: 'ask',
    'mail-draft': 'allow',
    'mail-organise': 'allow',
    // An entry in the owner's own calendar. One that invites people sends mail in their name: mustAlwaysAsk.
    'calendar-write': 'allow',
    'connector-write': 'ask',
    // A light, music, a fan or the vacuum does no harm and is put back in a moment. What hangs on a plug, what a
    // scene sets off and how cold the house may get only the owner knows: each asks until it was allowed for good.
    'home-control': 'allow',
    'home-switch': 'ask',
    'home-secure': 'ask',
    'sheet-write': 'ask',
    'db-write': 'ask',
    // Opening and reading a page runs; typing into one or sending a form does not.
    'browser-navigate': 'allow',
    'browser-act': 'ask',
    'mcp-call': 'allow',
    'mcp-read': 'allow',
    handoff: 'allow',
    'engine-run': 'ask',
    'desktop-read': 'allow',
    'desktop-act': 'ask',
  },
  // Everything in "trusted", and what the owner gave it the means to change: a connection or a database it was
  // given write access to, forms in its browser, a coding program, another app, an invitation. Sending a message
  // and the hard stops in mustAlwaysAsk still ask.
  full: {
    read: 'allow',
    list: 'allow',
    search: 'allow',
    write: 'allow',
    edit: 'allow',
    delete: 'allow',
    shell: 'allow',
    network: 'allow',
    'outside-workspace': 'deny',
    memory: 'allow',
    delegate: 'allow',
    schedule: 'allow',
    plan: 'allow',
    send: 'ask',
    'mail-draft': 'allow',
    'mail-organise': 'allow',
    'calendar-write': 'allow',
    'connector-write': 'allow',
    // Also here: "Full auto" was never meant to open the front door. A lock, a door, the alarm and everything the
    // app does not know asks every single time (mustAlwaysAsk); a plug or a scene until it was allowed for good.
    'home-control': 'allow',
    'home-switch': 'ask',
    'home-secure': 'ask',
    'sheet-write': 'allow',
    'db-write': 'allow',
    'browser-navigate': 'allow',
    'browser-act': 'allow',
    'mcp-call': 'allow',
    'mcp-read': 'allow',
    handoff: 'allow',
    'engine-run': 'allow',
    'desktop-read': 'allow',
    'desktop-act': 'allow',
  },
};

/**
 * The classes through which something can leave this computer and which "Trusted" or "Full auto" would run
 * without asking. While the rule on risky combinations (SEC5) holds a bot back, each of them is judged by the
 * row of "Auto inside its folder" instead, whatever the bot's level: the two loosest levels then add nothing
 * that reaches outside. (A web request and an add-on tool marked as only reading are held more strictly still,
 * as they always were: asked every time, with no standing answer. For the owner's home no "always" answers either.
 * Both parts are in the inbox.)
 */
export const GATE_HELD_CLASSES: ReadonlySet<ActionClass> = new Set<ActionClass>([
  'network',
  'mcp-read',
  'mcp-call',
  'browser-navigate',
  'browser-act',
  'connector-write',
  // Nothing leaves the computer with a light. It is held all the same: a stranger's text should not work the house either.
  'home-control',
  'sheet-write',
  'db-write',
  'engine-run',
  'desktop-act',
  'calendar-write',
]);

/** The level a class is judged by while the rule on risky combinations holds the bot back. */
export function levelUnderGate(level: PermissionPreset, action: ActionClass): PermissionPreset {
  return GATE_HELD_CLASSES.has(action) ? stricterLevel(level, 'auto') : level;
}

/**
 * The level a conversation with people on a messaging platform is judged by. Nobody is there to say yes, and
 * what arrives is written by other people, so a bot's level never gives such a turn more than the fixed rules
 * gave it before the levels existed: at most file changes inside its folder (see `ruleFor`).
 */
export function levelForMessaging(level: PermissionPreset): PermissionPreset {
  return stricterLevel(level, 'auto');
}

/**
 * The table's answer for one class. For a turn on a messaging platform the level is capped first, and the two
 * things "Auto inside its folder" gained with the levels (commands and deletes) still ask there.
 */
export function ruleFor(level: PermissionPreset, action: ActionClass, messaging = false): RuleOutcome {
  if (!messaging) return PRESET_RULES[level][action];
  const capped = levelForMessaging(level);
  const outcome = PRESET_RULES[capped][action];
  return outcome === 'allow' && (action === 'shell' || action === 'delete') ? 'ask' : outcome;
}

/** The kinds of action on the owner's home (shared/homeAssistant.ts). */
export const HOME_CLASSES: ReadonlySet<ActionClass> = new Set<ActionClass>(['home-control', 'home-switch', 'home-secure']);

/** Why permissions for a connection are taken back: it is gone, it leads somewhere else, or the owner took a spreadsheet or the right to change away from it. The last: a kind of permission that is not given any more. */
export type ConnectionGone = 'connection-removed' | 'connection-moved' | 'connection-narrowed' | 'not-given-any-more';

/**
 * The connection a rule key belongs to, by the id the owner's settings have for it, or null for any other key:
 * a web service, a home or Google Sheets (`connector:<id>:…`), a database (`database:<id>`) or shared folders (`files:<id>`).
 * An id holds no colon (shared/ids.ts), so the first two parts are never one id cut in two.
 */
export function connectionOfRuleKey(ruleKey: string): string | null {
  return (/^connector:([^:]+):/.exec(ruleKey) ?? /^(?:database|files):([^:]+)$/.exec(ruleKey))?.[1] ?? null;
}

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
  /** The level in force for this request: the chat's or the bot's, and for work on a goal the strictest of its chain. */
  preset: PermissionPreset;
  request: ApprovalRequestInput;
  /** Whether commands run inside an operating-system sandbox on this machine. Without one, every command asks. */
  commandsContained: boolean;
  /** The request comes from a turn on a messaging platform (see `ruleFor`). Absent means it does not. */
  messaging?: boolean;
  /**
   * Whether the container also keeps a command from reading the protected places of this computer
   * (`commandsFullyContained` in shared/sandbox.ts). A level lets a command run by itself only then. Absent
   * means the same answer as `commandsContained`.
   */
  commandsFullyContained?: boolean;
  /**
   * Whether the container also keeps in a program nobody has looked at (`holdsAnyProgram` in shared/sandbox.ts).
   * "Full auto" lets a script run by itself only then. Absent means it does not.
   */
  programsHeld?: boolean;
}

/** The warning signs "Full auto" passes over, and only where `isFolderWork` holds: a script nobody can look into, and a delete by command. */
const FOLDER_WORK_FINDINGS: ReadonlySet<string> = new Set(['opaque-shell', 'destructive']);

/**
 * Whether a request is one of the two kinds of command that "Full auto" runs although they carry a warning sign
 * (the owner's decision of 2026-12-28): a Python or Node script, and a delete by command, both in the bot's own
 * folder and in a container that is in force and keeps in whatever a script tries. The command tool says that the
 * command is of this kind and has neither the internet nor another folder to change (`facts.folderWork`); that the
 * container holds is what the main process knows by itself (`held`). Any other warning sign beside it, and a
 * command outside the container, and it is not.
 */
export function isFolderWork(request: ApprovalRequestInput, held: boolean): boolean {
  if (!held || request.action !== 'shell' || request.facts?.folderWork !== 'held' || runsOutsideContainer(request)) return false;
  return request.findings !== undefined && request.findings.length > 0 && request.findings.every((finding) => FOLDER_WORK_FINDINGS.has(finding));
}

/** `isFolderWork` with the container as this request's judge knows it: nothing is held where commands are not contained. */
function folderWorkHeld(input: Pick<RuleInput, 'request' | 'commandsContained' | 'commandsFullyContained' | 'programsHeld'>): boolean {
  return isFolderWork(input.request, input.programsHeld === true && input.commandsContained && (input.commandsFullyContained ?? input.commandsContained));
}

/**
 * The level's rule for one request, before any grant is looked at. Decided
 * by code from the request's class and facts; never by a model.
 */
export function resolveRule(input: RuleInput): RuleOutcome {
  const level = input.messaging === true ? levelForMessaging(input.preset) : input.preset;
  const outcome = ruleFor(input.preset, input.request.action, input.messaging === true);
  if (outcome === 'deny') return 'deny';
  if (mustAlwaysAsk(input.request, level, folderWorkHeld(input)) !== null) return 'ask';
  // Nothing stops an uncontained command from reaching the rest of the PC, so no level waves one through.
  if (input.request.action === 'shell' && !input.commandsContained) return 'ask';
  if (outcome === 'allow' && !measured(input)) return 'ask';
  return outcome;
}

/**
 * Whether the facts a level's "allow" rests on were really established for this request. A level lets a command
 * run because the classifier looked at it and attached no warning sign and because the container holds it, in
 * what it can read as well as in what it can change; and a delete because it is small enough to be put back. A
 * command nobody classified (no list of findings at all, as for a workflow's check command), a command in a
 * container that only confines writes, and a delete nobody measured are none of that, so they ask. Standing
 * permissions are not touched by this: it only decides what a level waves through by itself.
 */
function measured(input: Pick<RuleInput, 'request' | 'commandsContained' | 'commandsFullyContained'>): boolean {
  const { request } = input;
  if (request.action === 'shell') return request.findings !== undefined && (input.commandsFullyContained ?? input.commandsContained);
  if (request.action === 'delete') return request.facts?.fileCount !== undefined && request.facts.totalBytes !== undefined;
  return true;
}

/** Rule keys of a question one of the owner's coding programs puts while it works end like this (tools/builtin/runEngine.ts). */
export const ENGINE_QUESTION_RULE_SUFFIX = ':question';

/**
 * The two reasons that stand at every level and that learned trust may answer (learned.ts, learnedGate.ts): a
 * message to a person, and a command outside the container. For a request that carries one of them, and for no
 * other, the inbox looks, after the level and every grant have had their say, whether a rule made of the
 * owner's own counted answers covers it. Nothing else answers such a request but the owner, or for a message a
 * send rule the owner wrote.
 */
export const LEARNED_TRUST_REASONS: readonly string[] = ['send-needs-approval', 'outside-container'];

/**
 * A reason code why this request must be put to the user whatever the level
 * or any standing grant says, or null. These are facts about this one action
 * that no earlier "yes" could have seen.
 *
 * At every level, "Full auto" included:
 * - a delete of a workspace root, of the trash itself (which cannot be
 *   undone), of more than 200 files or 500 MB, or one whose move to the
 *   trash failed (approving it deletes for good);
 * - a command the classifier attached any finding to. "Full auto" passes over two of them, and only for a
 *   script or a delete that stays in the bot's own folder in a container that holds it (`isFolderWork`; the
 *   caller says so with `folderWork`);
 * - a command that would run outside the protective container (Git on
 *   Windows). For it not even a yes saved for the next run counts, and the
 *   inbox refuses one that is asked with nobody present;
 * - a message being sent. A send has one more way: a send rule, which is
 *   evaluated by the inbox, not here;
 * - a lock, a door, the alarm or a script in the owner's home. Like the
 *   command above, it is refused when it is asked with nobody present;
 * - the original of a file a stranger sent being copied into a bot's folder;
 * - a question one of the owner's coding programs puts while it works: the
 *   program asked a person, and a level is not one.
 *
 * At every level except "Full auto":
 * - a call that changes something on a connected API, a row or a cell of
 *   the owner's spreadsheets, a database statement that is not a read, text
 *   typed into a web page, one of the owner's coding programs being started,
 *   a click or keystroke in another app, and a calendar event that invites
 *   people. (Rows added to a spreadsheet have one more way: the owner's tick
 *   for that spreadsheet, which is looked at by the inbox, not here.)
 *
 * `level` is the level in force. Left out, the strictest reading applies,
 * which is also what decides whether a standing "always" or "for this task"
 * can exist at all: for none of the actions named here, at any level. "Full
 * auto" lets the second group run by its rule, never by a remembered yes.
 */
export function mustAlwaysAsk(request: ApprovalRequestInput, level?: PermissionPreset, folderWork = false): string | null {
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
  if (request.findings !== undefined && request.findings.length > 0 && !(folderWork && level === 'full')) return 'command-finding';
  if (request.action === 'send' || request.kind === 'mail-send') return 'send-needs-approval';
  // A lock, a door, a garage, the alarm, a script: no earlier yes is a yes to opening it now.
  if (request.action === 'home-secure') return 'home-secure';
  // Filed as a write, but "writes run without asking" was never meant to hand a bot a stranger's file. The rule key
  // is checked as well as the fact, so a request that forgot the fact is still caught.
  if (facts?.releasesOutsideFile === true || request.ruleKey.startsWith(ATTACHMENT_RELEASE_RULE_PREFIX)) return 'attachment-release';

  // From here on: what only "Full auto" runs without asking.
  if (level === 'full') {
    // Another program asked a person something. The host takes nothing but the owner's own yes for an answer, so
    // a level that let this through would only leave the program's question unanswered. (Below "Full auto" it is
    // caught as any other request about a coding program, a few lines down.)
    if (request.kind === 'engine-run' && request.ruleKey.endsWith(ENGINE_QUESTION_RULE_SUFFIX)) return 'engine-question';
    return null;
  }
  if (request.action === 'connector-write') return 'connector-write';
  // Rows and cells of the owner's spreadsheets are what any other change through a connection is. The one way past
  // the owner is their tick for one spreadsheet, for added rows only, which the inbox looks at (main/sheetTicks.ts).
  if (request.action === 'sheet-write') return 'sheet-write';
  if (request.action === 'db-write') return 'db-write';
  // What is typed into a stranger's page, or a form sent to it, is different every time: no earlier yes saw this one.
  if (request.action === 'browser-act') return 'browser-act';
  // A program the app does not contain, and a click or keystroke in another app: the task and the control differ
  // every time, so there is never an "always allow" for either. The kind is checked as well as the class, so a
  // request filed under another class is still caught.
  if (request.action === 'engine-run' || request.kind === 'engine-run') return 'engine-run';
  if (request.action === 'desktop-act' || (request.kind === 'desktop' && request.action !== 'desktop-read')) return 'desktop-act';
  if (request.action === 'calendar-write' && facts?.hasAttendees === true) return 'event-with-attendees';
  return null;
}

/**
 * Whether a grant covers this exact request. Keys are compared whole: a
 * grant for `tool:write_file`, `shell:git status` or `net:example.com`
 * covers that key for that bot and nothing else. (The earlier project once let a single "always" for one tool wave every terminal
 * command through; a grant here can never be a blanket.)
 *
 * - `always-allow` covers only requests that offered "always".
 * - `allow-for-task` covers the task it was given in, and never a request
 *   made with nobody present; when it carries a payload hash (it was given for
 *   an action that did not offer "always") it covers only that same payload
 *   again.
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
      // Given by the owner while they were there and looking at the work. A turn the app starts later by itself
      // belongs to the same task, and so does a job handed out in it: neither is what the owner said yes to.
      if (request.unattended) return false;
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
 * 1. A level's "deny" is final. Grants turn "ask" into "allow"; they never
 *    lift a refusal, so switching a bot to Read only stops it at once,
 *    whatever was allowed earlier.
 * 2. A grant for exactly this payload (the user saw it in the inbox and
 *    allowed it for the next run). It answers neither for a command outside
 *    the container nor for a lock, a door or a script of the owner's home.
 * 3. `mustAlwaysAsk` at the level in force: nothing below this line can
 *    answer for the user.
 * 4. A grant for this task, for a request made while the owner is there.
 * 5. An always-allow grant for this bot and exactly this rule key. For a
 *    command it counts only while commands are contained.
 * 6. The level's own rule.
 *
 * A turn on a messaging platform is judged by `ruleFor`'s capped level. The
 * rule on risky combinations is applied by the caller: it passes the level
 * `levelUnderGate` gives, and for the requests it holds most strictly only
 * the grants for an exact payload.
 */
export function resolveRequest(input: ResolveInput): Resolution {
  const { request, preset, commandsContained, grants, nowMs } = input;
  const messaging = input.messaging === true;
  const level = messaging ? levelForMessaging(preset) : preset;
  const presetOutcome = ruleFor(preset, request.action, messaging);
  if (presetOutcome === 'deny') return { outcome: 'deny', reasonCode: `preset-${level}` };

  // Not for a command that would leave the container, and not for a lock or a door of the owner's home: the yes to
  // either is given by a person who is there, at that moment. No such permission is made today; one that an older
  // file still holds, or that comes about some other way, must not open the door at night.
  const nextRun = runsOutsideContainer(request) || request.action === 'home-secure' ? undefined : grants.find((grant) => grant.scope === 'next-run' && grantCovers(grant, request, nowMs));
  if (nextRun !== undefined) return { outcome: 'allow', via: 'grant', grant: nextRun };

  const mustAsk = mustAlwaysAsk(request, level, folderWorkHeld(input));
  if (mustAsk !== null) return { outcome: 'ask', mustAsk };

  const forTask = grants.find((grant) => grant.scope === 'allow-for-task' && grantCovers(grant, request, nowMs));
  if (forTask !== undefined) return { outcome: 'allow', via: 'grant', grant: forTask };

  const uncontainedCommand = request.action === 'shell' && !commandsContained;
  if (!uncontainedCommand) {
    const always = grants.find((grant) => grant.scope === 'always-allow' && grantCovers(grant, request, nowMs));
    if (always !== undefined) return { outcome: 'allow', via: 'grant', grant: always };
    if (presetOutcome === 'allow' && measured(input)) return { outcome: 'allow', via: 'rule' };
  }
  return { outcome: 'ask', mustAsk: null };
}
