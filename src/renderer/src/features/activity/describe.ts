import type { AuditEntry, AuditKind, AuditVerifyResult } from '../../../../shared/audit';
import { describeFailedCall } from '../../../../shared/modelErrors';
import { MODEL_OFFERS } from '../../../../shared/modelOffers';
import { TOOL_WORDS, UNKNOWN_TOOL_WORDS } from '../chat/statusCopy';

const KIND_LABELS: Record<AuditKind, string> = {
  tool: 'Tool',
  approval: 'Permission',
  guard: 'Safety check',
  grant: 'Standing permission',
  secret: 'Saved secret',
  schedule: 'Scheduled task',
  memory: 'Memory',
  budget: 'Spending limit',
  policy: 'Rule',
  mail: 'Mail',
  calendar: 'Calendar',
  connector: 'Your data',
  trigger: 'Started by an event',
  credential: 'Saved sign-in',
  attachment: 'Attachment',
  gateway: 'Messaging',
  browser: 'Web browser',
  mcp: 'Add-on tool',
  skill: 'Skill',
  plugin: 'Add-on package',
  trust: 'Folder trust',
  broker: 'Saved sign-in used',
  webhook: 'Started by another program',
  import: 'Brought over from another app',
  runtime: 'Built-in model runner',
  fleet: 'Team task',
  engine: 'Coding program',
  desktop: 'Apps on your screen',
  review: 'Changes to review',
  flow: 'Workflow',
  voice: 'Voice',
  relay: 'Relay',
  signin: 'Sign-in',
  model: 'Model',
  backup: 'Backup',
};

/** One plain sentence per kind of entry, for the owner who wonders what a row in the list is about. */
export const KIND_SENTENCES: Record<AuditKind, string> = {
  tool: 'A bot used one of its tools.',
  approval: 'A bot asked before doing something, and this is what was answered.',
  guard: 'A safety check stopped or changed something a bot tried to do.',
  grant: 'A standing permission was given, used or taken away.',
  secret: 'A saved secret was stored, used or removed. Its value is never written here.',
  schedule: 'A scheduled task was saved, started or finished.',
  memory: 'Something was added to or changed in what a bot remembers.',
  budget: 'A spending or step limit was reached.',
  policy: 'One of the app\'s own rules decided something.',
  mail: 'A mailbox was read, a draft was written or a message was sent.',
  calendar: 'A calendar was read or an event was created.',
  connector: 'A bot used one of your own services, databases or shared folders.',
  trigger: 'Something that happened (a message, a file) started a task.',
  credential: 'A saved sign-in was added, renewed or removed.',
  attachment: 'A file from outside was checked, read or handed to a bot.',
  gateway: 'A message came in from, or went out to, Discord, Telegram or Slack, or someone asked to be let in.',
  browser: 'A bot used its own browser window: it opened a page, followed a link or typed into a form, or was stopped from doing so.',
  mcp: 'A bot used a tool that an add-on provides.',
  skill: 'A skill was installed, reviewed, switched on, changed or used.',
  plugin: 'An add-on package was installed, switched on or removed, or its signature was checked.',
  trust: 'You were asked whether a folder\'s own instructions may be used, and this is what was answered.',
  broker: 'A saved sign-in was attached to a request on its way out, without the bot ever holding it.',
  webhook: 'Another program on this computer asked for a task to start.',
  import: 'Something was brought over from another assistant app.',
  runtime: 'The built-in model runner was installed, started or stopped.',
  fleet: 'A bot handed work to another bot, or a background task started or finished.',
  engine: 'One of your own coding programs was started for a bot, or was stopped from starting.',
  desktop: 'A bot looked at, or did something in, an app on your screen, or was stopped from doing so.',
  review: 'Changes a bot made in a separate copy of its folder were accepted, rejected or thrown away.',
  flow: 'A workflow was started, moved on to its next step, stopped or finished.',
  voice: 'Something you said was turned into text, or a reply was read aloud. No recording is kept.',
  relay: 'A device was paired or removed, a licence was checked, or a message from the relay was dropped.',
  signin: 'You signed in to, or out of, a service with your own account. No sign-in detail is written here.',
  model: 'A request to the model failed. Its size and settings are written here, never what it said.',
  backup: 'You made a backup, or restored one.',
};

export function kindSentence(kind: AuditKind): string {
  return KIND_SENTENCES[kind];
}

export function kindLabel(kind: AuditKind): string {
  return KIND_LABELS[kind];
}

/** A status code such as "allowed-by-rule" or "policy_refused" as words. */
export function statusWords(status: string): string {
  const words = status.replace(/[-_]+/g, ' ').trim();
  return words === '' ? 'unknown' : words.charAt(0).toUpperCase() + words.slice(1);
}

/** What was acted on: the tool and the kind of action, when the entry names them. */
export function describeSubject(entry: Pick<AuditEntry, 'tool' | 'action'>): string {
  const tool = entry.tool !== undefined && entry.tool !== '' ? entry.tool.replace(/_/g, ' ') : '';
  const action = entry.action !== undefined && entry.action !== '' ? entry.action.replace(/[-_]/g, ' ') : '';
  if (tool !== '' && action !== '' && tool !== action) return `${tool} (${action})`;
  return tool !== '' ? tool : action;
}

export function formatWhen(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

/** The result of checking the record, in words. Honest about what the check can and cannot show. */
export function describeVerify(result: AuditVerifyResult): string {
  if (result.ok) {
    return 'The record is in order: no entry has been changed, removed or moved. This check catches accidental damage and simple edits. It cannot catch a program on this PC that rewrites the whole record.';
  }
  const where = result.brokenAtSeq !== undefined ? ` at entry ${result.brokenAtSeq}` : '';
  return `The record is damaged or was changed${where}. Entries before it are as they were written; entries from there on cannot be relied on.`;
}

/** A site as the record holds it (a host, perhaps with a port). Anything that is not shaped like one is not shown as one. */
function siteWords(host: string | undefined): string {
  return host !== undefined && /^[a-z0-9.-]{1,253}(:\d{1,5})?$/.test(host) ? host : 'a website';
}

const plainName = (text: string): string => text.replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 60) || 'unnamed';

const lower = (text: string): string => (text === '' ? text : text.charAt(0).toLowerCase() + text.slice(1));

/** `key=value` pairs of a tool row's detail. Identifiers and counts only; read for "who allowed it", never shown as they are. */
function factsOf(detail: string | undefined): Record<string, string> {
  const facts: Record<string, string> = {};
  for (const part of (detail ?? '').split(/\s+/)) {
    const at = part.indexOf('=');
    if (at > 0) facts[part.slice(0, at)] = part.slice(at + 1);
  }
  return facts;
}

/**
 * What a rule key stands for, as something a bot does: "write a file", "run
 * a command (echo)", "open a page on shop.example.com". The part of a key
 * after its prefix is a program or site name the app recognised, shown as
 * text.
 */
export function actionWords(resource: string | undefined, tool: string | undefined, action?: string): string {
  const key = resource ?? '';
  // A site in the bot's own browser window. Typing and opening are different questions and are worded apart.
  if (key.startsWith('browser:')) {
    const site = siteWords(key.slice('browser:'.length));
    return action === 'browser-act' ? `type into a page on ${site}` : `open ${site} in its browser window`;
  }
  if (key.startsWith('handoff:')) return `hand a task to the bot “${key.slice('handoff:'.length)}” to do in the background`;
  // The tool's name is the add-on's own wording: shown as a name in quotes, cut short, with nothing unprintable.
  if (key.startsWith('mcp:')) return `use the add-on tool “${plainName(key.slice(key.indexOf('/') + 1))}”`;
  // A Git command on Windows that ran, or was to run, outside the protective container on the owner's yes.
  if (key.startsWith('shell:outside-container:')) {
    const name = key.slice('shell:outside-container:'.length);
    return name === 'compound' ? 'run a Git command made of several parts outside the protective container' : `run a Git command outside the protective container (${name})`;
  }
  if (key.startsWith('shell:')) return key === 'shell:compound' ? 'run a command made of several parts' : `run a command (${key.slice(6)})`;
  // What a learned rule covers, by its kind (shared/learnedTrust.ts). Who a mail rule is for is not in the log.
  if (key.startsWith('learned:mail:')) {
    const [, , kind, files, whom] = key.split(':');
    return `send ${kind === 'reply' ? 'replies in existing threads' : 'messages'} to ${whom === 'domain' ? 'anyone at one domain' : 'one address'}${files === 'files' ? ', with or without attachments' : ', without attachments'}`;
  }
  if (key === 'learned:git:read') return 'run Git commands that only look, in one folder, outside the protective container';
  if (key === 'learned:git:local') return 'run Git commands that change the repository on this PC without throwing anything away, in one folder, outside the protective container';
  if (key === 'learned:git:fetch') return 'run Git commands that fetch from one other computer, in one folder, outside the protective container';
  if (key.startsWith('learned:message:')) return 'send messages to one place on a chat platform';
  if (key.startsWith('net:')) return `open a page on ${key.slice(4)}`;
  if (key === 'tool:delegate_tasks') return 'hand out the tasks of a goal to helpers';
  if (key.startsWith('tool:delegate:')) return `hand work to the bot “${key.slice('tool:delegate:'.length)}”`;
  if (key === 'plan') return 'carry out a plan';
  // Mail, calendar and connected data name their action in the rule key, followed by which mailbox or connection.
  if (key.startsWith('mail:send:')) return 'send a message';
  if (key.startsWith('mail:organise:')) return 'tidy your mail';
  if (key.startsWith('mail:draft:')) return 'write a draft';
  if (key.startsWith('mail:save-attachment:')) return 'copy a file from a message into its folder';
  if (key.startsWith('calendar_update:')) return 'change a calendar entry';
  if (key.startsWith('calendar_cancel:')) return 'cancel a calendar entry';
  if (key.startsWith('calendar')) return 'add a calendar entry';
  if (key.startsWith('connector:')) return 'change something in a service you connected';
  if (key.startsWith('database:')) return 'change something in a database you connected';
  const name = key.startsWith('tool:') ? key.slice(5) : (tool ?? '');
  if (name === '') return 'do something';
  return (TOOL_WORDS[name] ?? UNKNOWN_TOOL_WORDS).want;
}

function allowedBy(facts: Record<string, string>): string {
  if (facts['via'] === 'user') {
    if (facts['scope'] === 'always-allow') return ' You allowed it, from now on.';
    if (facts['scope'] === 'allow-for-task') return ' You allowed it for that task.';
    return ' You allowed it once.';
  }
  if (facts['via'] === 'grant') return ' A standing permission you gave covered it.';
  return '';
}

/**
 * One activity entry as a sentence an owner can read: who did or wanted
 * what, and who allowed or stopped it. Built from the entry's fixed fields
 * only (its kind, status, tool and rule key); the codes themselves are kept
 * for the technical details.
 */
export function describeEntry(entry: Pick<AuditEntry, 'kind' | 'status' | 'tool' | 'action' | 'resource' | 'detail'>, botName: string | undefined, names: EntryNames = {}): string {
  const bot = botName !== undefined && botName !== '' ? botName : 'A bot';
  const what = actionWords(entry.resource, entry.tool, entry.action);
  const facts = factsOf(entry.detail);
  switch (entry.kind) {
    case 'tool': {
      const words = TOOL_WORDS[entry.tool ?? ''] ?? UNKNOWN_TOOL_WORDS;
      switch (entry.status) {
        case 'ok':
          return `${bot} ${lower(words.done)}.${allowedBy(facts)}`;
        case 'denied':
          return `${bot} wanted to ${what}. You said no.`;
        case 'skipped':
          return facts['approvalId'] !== undefined ? `${bot} wanted to ${what} while nobody was there. It was not done and is waiting for you under Approvals.` : `${bot} wanted to ${what}. It was skipped, so nothing was done.`;
        case 'policy_refused':
          return `${bot} tried to ${what}, but that is not allowed for this bot. Nothing was done.`;
        case 'unknown_tool':
          // A tool the app has but this bot was not given (internet access off, a permission unticked) looks
          // the same to the bot as one that does not exist; to the owner it is worth saying which it was.
          return Object.hasOwn(TOOL_WORDS, entry.tool ?? '')
            ? `${bot} tried to ${what}, but that is switched off for this bot. Nothing was done.`
            : `${bot} asked for something it cannot do. Nothing was run.`;
        case 'invalid_args':
          return `${bot} tried to ${what}, but the request could not be understood. Nothing was done.`;
        case 'truncated':
          return `${bot} tried to ${what}, but the request arrived cut off. Nothing was done.`;
        case 'rate_limited':
          return `${bot} tried to ${what} too many times in a short while, so it was made to wait.`;
        case 'blocked':
          return `${bot} kept repeating the same step (${what}), so it was not run again.`;
        case 'cancelled':
          return `${bot} was about to ${what} when the task was stopped.`;
        case 'timeout':
          return `${bot} tried to ${what}, but it took too long and was stopped.`;
        default:
          return `${bot} tried to ${what}, and it did not work.`;
      }
    }
    case 'approval':
      switch (entry.status) {
        case 'asked':
          return `${bot} asked you whether it may ${what}.`;
        case 'queued':
        case 'queued-again':
          return `${bot} wanted to ${what} while nobody was there. The request is waiting under Approvals.`;
        case 'allowed-once':
          return `You allowed ${bot} to ${what}, once.`;
        case 'allowed-for-task':
          return `You allowed ${bot} to ${what} for the rest of that task.`;
        case 'allowed-always':
          return `You allowed ${bot} to ${what} from now on.`;
        case 'allowed-by-rule': {
          // The browser tools pass this first check without a question because their real question comes right
          // after it, from the browser itself: a site that is not allowed is asked about, and typing always is.
          // "May do this without asking" would be untrue for them, so each says what is really the case.
          const browserStep = BROWSER_FIRST_CHECK[entry.resource ?? ''];
          if (browserStep !== undefined) return `${bot} ${browserStep}`;
          return `${bot} may ${what} without asking, by its settings.`;
        }
        case 'allowed-by-grant':
          return `${bot} was let through to ${what} by a standing permission you gave.`;
        case 'allowed-by-learned-rule':
          return `${bot} was let through to ${what} without asking, because you chose to stop being asked for exactly that.`;
        case 'learned-rule-lapsed':
          return `${bot} was let through to ${what} without asking, and then had to wait its turn. By then something had changed, so it was not done. It can ask again.`;
        case 'allowed-by-sheet-tick':
          return `${bot} was let through to ${what} without asking, because you ticked "Bots may add rows here without asking" for that spreadsheet.`;
        case 'denied-by-user':
          return `You said no when ${bot} asked to ${what}.`;
        case 'dismissed':
          return `You dismissed a waiting request from ${bot} to ${what}.`;
        case 'denied-by-policy':
          return `${bot} asked to ${what}. Its settings do not allow that, so it was refused without asking you.`;
        case 'expired':
          return `${bot} asked to ${what}. Nobody answered in time, so it was skipped.`;
        case 'cancelled':
          return `${bot} asked to ${what}, then the task stopped. The request was withdrawn.`;
        default:
          return `${bot} asked to ${what}.`;
      }
    case 'grant':
      if (entry.action === 'sheet-rows-unasked') {
        return entry.status === 'switched-on'
          ? 'You let bots add rows to one of your Google spreadsheets without asking.'
          : 'Bots ask again before they add rows to one of your Google spreadsheets: you took the tick away, signed in again or out, or the spreadsheet, its connection or the right to change it is gone.';
      }
      if (entry.status === 'allowed-always') return `You gave ${bot} a standing permission to ${what}.`;
      if (entry.status === 'allowed-next-run') return `You allowed ${bot} to ${what} the next time it runs, exactly as shown to you.`;
      if (entry.status === 'revoked') return `You took back a permission from ${bot}: to ${what}.`;
      if (entry.status === 'learned-rule-made') return `You chose to stop being asked when ${bot} wants to ${what}. It is listed under Approvals, where you can take it back.`;
      if (entry.status === 'learned-rule-made-automatically') return `The app stopped asking when ${bot} wants to ${what}: you had allowed it several times in a row and the bot is at Full auto. It is listed under Approvals, where you can take it back.`;
      if (entry.status === 'learned-rule-taken-back') return `You took back what you had stopped being asked about for ${bot}: to ${what}. It asks again.`;
      if (entry.status === 'learned-rule-removed') return `${bot} asks again before it may ${what}: what you had stopped being asked about ended (you said no to it, or the bot, its folder or the mailbox changed).`;
      if (entry.status === 'learned-rule-expired') return `${bot} asks again before it may ${what}: that was not used for a long time, so it ended.`;
      if (entry.status === 'learned-rules-unreadable') return 'The file of what you stopped being asked about could not be read. It was set aside, and every such request asks again.';
      return `A permission for ${bot} to ${what} changed.`;
    case 'guard':
      return entry.status === 'paused'
        ? `${bot} had the same step fail several times, so that step was paused for a while.`
        : `${bot} repeated the same step (${what}) with nothing changed, so it was not run again.`;
    case 'secret':
      if (entry.status === 'saved') return `A login was saved for ${bot}.`;
      if (entry.status === 'removed') return `A saved login of ${bot} was removed.`;
      if (entry.status === 'released') return `${bot} used a saved login on the site it was saved for.`;
      if (entry.status === 'refused') return `${bot} asked for a saved login it may not use there. It was not given.`;
      return `Something changed about a saved login of ${bot}.`;
    case 'schedule':
      return describeSchedule(entry, bot, names);
    case 'budget':
      // The owner's own "Pause all bots" ends a task the same way a limit does, and is not one.
      if (entry.status === 'paused-by-owner') return `${bot} stopped because all bots are paused.`;
      return `A spending limit stopped ${bot}.`;
    case 'memory':
      return `Memory of ${bot}: ${lower(statusWords(entry.status))}.`;
    case 'trigger':
      return describeTrigger(entry, botName, names);
    case 'credential':
      return describeCredential(entry, botName, names);
    case 'mail':
      return describeMail(entry, botName, names);
    case 'attachment':
      if (entry.status === 'released') return `A file from a message was copied into the folder of ${botName ?? 'a bot'}, after you allowed it.`;
      if (entry.status === 'ok') return `${bot} read a summary of a file that came with a message.`;
      return `${bot} asked for a file that came with a message. It was not given.`;
    case 'calendar': {
      const calendar = `the calendar of ${mailboxName(entry.resource, names)}`;
      if (entry.status === 'created') return `${bot} added an entry to ${calendar}, after you allowed it.`;
      if (entry.status === 'changed') return `${bot} changed an entry in ${calendar}, after you allowed it.`;
      if (entry.status === 'cancelled') return `${bot} cancelled an entry in ${calendar}, after you allowed it.`;
      if (entry.status === 'not-changed') return `${bot} was allowed to change an entry in ${calendar}, but nothing was changed: the entry was no longer as you were shown it.`;
      if (entry.status === 'read') return `${bot} looked at ${calendar}.`;
      if (entry.status === 'failed') return `${bot} tried to look at ${calendar}, and it did not work.`;
      return `${bot} was allowed to add an entry to ${calendar}, but it could not be added.`;
    }
    case 'connector': {
      if (entry.status === 'refused') return `${bot} tried to reach an address that is not on the list for a service you connected. Nothing was sent.`;
      // The owner's own "Try it" on the connection page is recorded too.
      const tested = entry.action === 'test-call' || entry.action === 'test-call-write';
      const who = tested ? 'You' : bot;
      const worked = entry.status === 'ok' || entry.status === 'ok-truncated' || /^http-2\d\d$/.test(entry.status);
      const [did, toDo] =
        entry.action === 'db-write' || entry.action === 'test-call-write' || entry.action === 'sheets-add-rows' || entry.action === 'sheets-change-cells'
          ? ['changed something in', 'change something in']
          : entry.action === 'db-schema'
            ? ['looked at what is in', 'look at what is in']
            : tested
              ? ['tried out', 'try out']
              : ['asked', 'ask'];
      return worked ? `${who} ${did} your connected data.` : `${who} tried to ${toDo} your connected data, and it did not work.`;
    }
    case 'browser':
      return describeBrowserRow(entry, bot);
    case 'model':
      // What went wrong and the shape of the request, from the counts the host wrote down. Never any of its text.
      return describeModelDownload(entry) ?? describeFailedCall(entry.status, entry.detail) ?? `${kindSentence(entry.kind)} This time: ${lower(statusWords(entry.status))}.`;
    case 'fleet': {
      // A goal's lines say what happened in a sentence of their own; the rest of the team's lines are worded as before.
      const goal = describeGoalRow(entry, bot) ?? describeCarryOnRow(entry, bot);
      return goal ?? `${kindSentence(entry.kind)} This time: ${lower(statusWords(entry.status))}.`;
    }
    case 'gateway':
    case 'mcp':
    case 'skill':
    case 'plugin':
    case 'trust':
    case 'broker':
    case 'webhook':
    case 'import':
    case 'runtime':
    case 'engine':
    case 'desktop':
    case 'review':
    case 'flow':
    case 'voice':
    case 'relay':
    case 'signin':
      // One plain sentence about what this kind of entry is, then how this one ended.
      return `${kindSentence(entry.kind)} This time: ${lower(statusWords(entry.status))}.`;
    default:
      return `${kindLabel(entry.kind)}: ${lower(statusWords(entry.status))}.`;
  }
}

/** One line of the record about a model the owner had Ollama download, or null for a line that is not one. The name comes from the app's own list. */
function describeModelDownload(entry: Pick<AuditEntry, 'action' | 'status' | 'resource'>): string | null {
  if (entry.action !== 'model-download') return null;
  const model = MODEL_OFFERS.find((row) => row.tag === entry.resource)?.label ?? 'a model';
  switch (entry.status) {
    case 'started':
      return `You asked Ollama to download ${model}.`;
    case 'done':
      return `Ollama finished downloading ${model}.`;
    case 'cancelled':
      return `The download of ${model} was stopped.`;
    default:
      return `The download of ${model} did not finish.`;
  }
}

/** Why the app started no turn by itself, by the word the host writes down (agent-host/fleet/carryOn.ts). */
const NOT_CARRIED_ON_WORDS: Record<string, string> = {
  row: 'it had done so several times in a row without a word from you',
  hour: 'it had done so many times within the hour',
  limit: 'a spending or usage limit was reached',
  model: 'its model was not available',
};

/**
 * One line of the record about a bot that carried on by itself when a background job came back, or null for a
 * line that is not one. Built from the action, the status and one fixed word; never from what came back.
 */
export function describeCarryOnRow(entry: Pick<AuditEntry, 'status' | 'action' | 'detail'>, bot: string): string | null {
  switch (entry.action) {
    case 'carry-on.start':
      return `${bot} carried on by itself in a conversation, because a background job had come back.`;
    case 'carry-on.end':
      return entry.status === 'done'
        ? `${bot} finished what it carried on with by itself.`
        : entry.status === 'stopped'
          ? `${bot} was stopped while it carried on by itself.`
          : `${bot} did not finish what it carried on with by itself.`;
    case 'carry-on.wait':
      return `${bot} did not carry on by itself, because ${NOT_CARRIED_ON_WORDS[entry.detail ?? ''] ?? 'it could not'}. The result waits for you in its conversation.`;
    default:
      return null;
  }
}

/**
 * One line of the record about a goal (stage 7), or null for a line that is not one. Built from the action and the
 * status only; the detail is the app's own short note (who a task went to), never a task's text.
 */
export function describeGoalRow(entry: Pick<AuditEntry, 'status' | 'action' | 'detail'>, bot: string): string | null {
  const action = entry.action ?? '';
  if (!action.startsWith('goal.')) return null;
  const refused = entry.status === 'refused';
  switch (action) {
    case 'goal.start':
      return refused ? 'A goal was not started. The Team page said why at the time.' : `You gave ${bot} a goal to lead.`;
    case 'goal.resume':
      if (refused) return 'An interrupted goal was not continued. The Team page said why at the time.';
      return (entry.detail ?? '').startsWith('after a pause') ? `You asked ${bot} to continue a goal that was on hold since all bots were paused.` : `You asked ${bot} to continue a goal that was interrupted when the app closed.`;
    case 'goal.handoff': {
      if (refused) return `${bot} wanted to hand out a task of a goal. It was not handed out.`;
      const to = /^to ([a-z0-9-]+)( \(a copy of itself\))?/.exec(entry.detail ?? '');
      if (to === null) return `${bot} handed out a task of a goal.`;
      return to[2] !== undefined ? `${bot} handed a task of a goal to a copy of itself.` : `${bot} handed a task of a goal to the bot “${to[1] ?? ''}”.`;
    }
    case 'goal.task.end':
      return entry.status === 'done'
        ? `${bot} finished a task of a goal.`
        : entry.status === 'stopped'
          ? `A task of a goal that ${bot} was working on was stopped.`
          : entry.status === 'interrupted'
            ? `A task of a goal that ${bot} was working on was cut short because the app closed.`
            : entry.status === 'held'
              ? `A task of a goal that ${bot} was working on was put on hold because all bots were paused.`
              : `${bot} did not finish a task of a goal.`;
    case 'goal.task.stop':
      return 'You stopped one task of a goal.';
    case 'goal.stop':
      return 'You stopped a goal and every task of it.';
    case 'goal.hold':
      return `A goal led by ${bot} was put on hold because you paused all bots.`;
    case 'goal.limit':
      return entry.status === 'time' ? 'A goal used the time allowed for one goal. No more tasks were started.' : 'A goal reached the limit set for one goal. No more tasks were started.';
    case 'goal.end':
      return entry.status === 'done'
        ? `${bot} finished a goal and wrote its answer.`
        : entry.status === 'stopped'
          ? `A goal led by ${bot} was stopped.`
          : entry.status === 'interrupted'
            ? `A goal led by ${bot} was cut short because the app closed.`
            : entry.status === 'held'
              ? `A goal led by ${bot} is on hold because all bots were paused. Resume the bots, then continue it on the Team page.`
              : `A goal led by ${bot} did not finish.`;
    default:
      return null;
  }
}

/** What the first, never-asking check of a browser tool really means, by its rule key. */
const BROWSER_FIRST_CHECK: Readonly<Record<string, string>> = {
  'tool:browser_open': 'started to open a website in its browser window. If the site is not one you allowed, you are asked before it opens.',
  'tool:browser_click': 'started to follow a link in its browser window. A link to a site you have not allowed is not followed.',
  'tool:browser_type': 'started to fill in a form in its browser window. You are asked about the exact text before anything is typed.',
};

/**
 * One line of the bot's browser window: who, which site, and how it really
 * ended. The site is the record's own (a host name, never a full address);
 * what was typed is never in the record, so it is not here either.
 */
function describeBrowserRow(entry: Pick<AuditEntry, 'status' | 'action' | 'resource' | 'detail'>, bot: string): string {
  const site = siteWords(entry.resource);
  const status = entry.status;
  const doing = entry.action === 'type' ? `type into a page on ${site}` : entry.action === 'click' ? `follow a link to ${site}` : entry.action === 'back' ? `go back to ${site}` : `open ${site} in its browser`;
  if (entry.action === 'show') return 'You opened a bot\'s browser window to look at it.';
  if (status === 'opened') return entry.action === 'click' ? `${bot} followed a link to ${site} in its browser.` : entry.action === 'back' ? `${bot} went back to ${site} in its browser.` : `${bot} opened ${site} in its browser.`;
  if (status === 'typed and sent') return `${bot} typed into a form on ${site} and sent it, after you allowed exactly that text.`;
  if (status === 'typed') return `${bot} typed into a form on ${site}, after you allowed exactly that text. The form was not sent.`;
  if (status === 'allowed by the owner at the window') return `You let the browser window of ${bot} go on to ${site}.`;
  if (status === 'refused: needs-approval') {
    return entry.action === 'type'
      ? `${bot} wanted to type into a page on ${site}. Nothing was typed: that needs your OK each time.`
      : `${bot} wanted to ${doing}. It did not go there: you have not allowed that site, so it waits for your OK.`;
  }
  if (status === 'refused: blocked-address') return `${bot} wanted to ${doing}, but that address is on this computer or its own network. It was refused.`;
  if (status === 'refused: sign-in page') return `${bot} wanted to type into a sign-in page on ${site}. Nothing was typed: signing in is yours to do.`;
  if (status === 'refused: download') return `${bot} wanted to ${doing}, but that address is a file to download. The browser does not download files.`;
  if (status === 'refused: not-allowed') return `${bot} wanted to ${doing}, but that kind of address is never opened. Nothing was done.`;
  if (status === 'failed: timeout') return `${bot} tried to ${doing}, but the site did not answer in time.`;
  if (/^http \d{3}$/.test(status)) return `${bot} tried to ${doing}, but the site answered with an error page.`;
  if (status.startsWith('refused')) return `${bot} wanted to ${doing}. It was refused.`;
  return `${bot} tried to ${doing}, and it did not work.`;
}

/** The codes behind a sentence, for someone who wants them: shown only with simple mode off. */
export function technicalLines(entry: AuditEntry): { name: string; text: string }[] {
  const lines: { name: string; text: string }[] = [
    { name: 'Kind', text: entry.kind },
    { name: 'Result', text: entry.status },
  ];
  if (entry.tool !== undefined && entry.tool !== '') lines.push({ name: 'Tool', text: entry.tool });
  if (entry.action !== undefined && entry.action !== '') lines.push({ name: 'Action', text: entry.action });
  if (entry.resource !== undefined && entry.resource !== '') lines.push({ name: 'Rule', text: entry.resource });
  if (entry.detail !== undefined && entry.detail !== '') lines.push({ name: 'Detail', text: entry.detail });
  return lines;
}

/** Names the page knows and the record does not hold: a task's and a mailbox's. Both fall back to plain words. */
export interface EntryNames {
  routine?(id: string): string | undefined;
  mailbox?(id: string): string | undefined;
}

/** "mailbox shop message ..." or "mailbox:shop/draft:..." to the mailbox's own name. */
function mailboxName(resource: string | undefined, names: EntryNames): string {
  const id = /^(?:[a-z]+ )?mailbox[ :]([a-z0-9][a-z0-9-]*)/.exec(resource ?? '')?.[1];
  const name = id !== undefined ? names.mailbox?.(id) : undefined;
  return name !== undefined && name !== '' ? name : 'a mailbox';
}

const TRIGGER_REASONS: Readonly<Record<string, (bot: string) => string>> = {
  'bot-has-no-access': (bot) => `${bot} is not allowed to read this mailbox. Allow it under Mail, then \u201cWho can do what\u201d`,
  'sender-not-listed': () => 'its sender is not one of the people the task listens to',
  'sender-not-verified': () => 'your mail service did not confirm who really sent it',
  'automatic-message': () => 'it was an automatic reply, not a person writing',
};

/** Mail that did or did not start a task: which task, which mailbox, and why not. Never anything from the message itself. */
function describeTrigger(entry: Pick<AuditEntry, 'status' | 'resource' | 'detail'>, botName: string | undefined, names: EntryNames): string {
  const found = /^routine ([^:;\s]+)(?:: ([a-z-]+))?/.exec(entry.detail ?? '');
  const taskName = found?.[1] !== undefined ? names.routine?.(found[1]) : undefined;
  const task = taskName !== undefined && taskName !== '' ? `the task \u201c${taskName}\u201d` : 'a scheduled task';
  const where = mailboxName(entry.resource, names);
  if (entry.status === 'started') return `A new message in ${where} started ${task}.`;
  if (entry.status === 'queued') return `A new message in ${where} will start ${task} when its turn comes.`;
  if (entry.status === 'ignored') {
    const why = TRIGGER_REASONS[found?.[2] ?? '']?.(botName ?? 'Its bot');
    return `A new message in ${where} did not start ${task}${why !== undefined ? `: ${why}` : ''}.`;
  }
  return `A new message in ${where} did not start ${task}.`;
}

/** Where a result or a reminder was to go. A row that names no place is about Discord (main/results/delivery.ts, `logged`). */
interface SentTo {
  name: 'Discord' | 'Telegram';
  chat: string;
}
const sentTo = (resource: string | undefined): SentTo => (resource === 'telegram-dm' ? { name: 'Telegram', chat: 'chat with your bot on Telegram' } : { name: 'Discord', chat: 'Discord direct messages' });

/** Why a result was not sent to the owner there, or is no longer to be sent there (main/results/delivery.ts has the names). */
const resultReasons = (name: SentTo['name']): Readonly<Record<string, string>> => ({
  'not-connected': `${name} was not connected.`,
  'no-owner': `No ${name} account was marked as yours.`,
  'owner-changed': `The ${name} account marked as yours, or the bot there, has changed.`,
  'task-unknown': 'The task could not be found any more.',
  'task-changed': 'The task was changed by something other than your own form.',
  'earlier-run': 'This run had begun before you chose this, or before you last changed the task.',
  'too-old': 'It had waited for more than a day.',
  'held-back': 'There had been too many in one hour.',
  'refused-by-discord': 'Discord did not accept it.',
  'refused-by-telegram': 'Telegram did not accept it.',
  'may-not-have-arrived': `It is not known whether ${name} got it, and it is not sent twice.`,
  'switched-off': 'It was switched off.',
  'not-saved': 'Your choice could not be saved on this computer.',
  'nothing-to-show': 'There was not a word in it.',
});

/** A reminder on the same way, and the owner's one switch for all of them. */
function describeReminder(status: string, name: string | undefined, why: string | undefined, to: SentTo): string {
  const what = name !== undefined ? `The reminder \u201c${name}\u201d` : 'A reminder';
  const reason = why !== undefined ? ` ${why}` : '';
  switch (status) {
    case 'result-sent':
      return `${what} was sent to your ${to.chat}.`;
    case 'result-not-sent':
      return `${what} was not sent to your ${to.name}.${reason} It was shown here in the app.`;
    case 'result-maybe-sent':
      return `${what} may not have arrived in your ${to.chat}. ${to.name} did not say whether it got it, and it is not sent twice. It was shown here in the app.`;
    case 'result-sending-on':
      return `You chose to have your reminders sent to your ${to.chat}.`;
    case 'result-sending-off':
      return `Reminders are no longer sent to your ${to.name}.${reason}`;
    default:
      return `${what}: ${lower(statusWords(status))}.`;
  }
}

/** A task's result on its way to the owner's own direct messages. The row has a length, never the text. */
function describeResult(entry: Pick<AuditEntry, 'status' | 'detail' | 'resource'>, taskName: string | undefined, bot: string): string {
  const detail = entry.detail ?? '';
  const of = taskName !== undefined ? `the task \u201c${taskName}\u201d` : `a scheduled task of ${bot}`;
  const to = sentTo(entry.resource);
  const why = resultReasons(to.name)[/^(?:(?:routine|reminder) [^;]+|reminders); ([a-z-]+)/.exec(detail)?.[1] ?? ''];
  if (/^reminders?\b/.test(detail)) return describeReminder(entry.status, taskName, why, to);
  switch (entry.status) {
    case 'result-sent': {
      const size = /; (\d+) characters in (\d+) messages?/.exec(detail);
      return `The result of ${of} was sent to your ${to.chat}${size !== null ? ` (${size[1]} characters${size[2] === '1' ? '' : ` in ${size[2]} messages`})` : ''}.${/; cut$/.test(detail) ? ' It was too long to send all of it.' : ''}`;
    }
    case 'result-not-sent': {
      const part = /; (\d+) of (\d+) messages were sent$/.exec(detail);
      return `The result of ${of} was not sent to your ${to.name}${part !== null ? ` in full: ${part[1]} of ${part[2]} messages were` : ''}.${why !== undefined ? ` ${why}` : ''} You can read it here in the app.`;
    }
    // Nobody knows, so the row says neither.
    case 'result-maybe-sent': {
      const part = /; (\d+) of (\d+) messages were sent$/.exec(detail);
      return `The result of ${of} may not have arrived in your ${to.chat}${part !== null ? ` in full: ${part[1]} of ${part[2]} messages did` : ''}. ${to.name} did not say whether it got ${part !== null ? 'the next one' : 'it'}, and it is not sent twice. You can read it here in the app.`;
    }
    case 'result-count-sent':
    case 'result-count-maybe-sent': {
      const count = Number(/^(\d+) held back$/.exec(detail)?.[1] ?? '0');
      const what = count === 1 ? 'one result was held back' : count > 1 ? `${count} results were held back` : 'results were held back';
      return entry.status === 'result-count-sent' ? `A line saying that ${what} was sent to your ${to.chat}.` : `A line saying that ${what} may not have arrived in your ${to.chat}. It is not sent twice.`;
    }
    case 'result-sending-on':
      return `You chose to have the result of ${of} sent to your ${to.chat}.`;
    case 'result-sending-off':
      return `The result of ${of} is no longer sent to your ${to.name}.${why !== undefined && !/; switched-off$/.test(detail) ? ` ${why} To have it sent again, choose it again on the task\u2019s form.` : ''}`;
    default:
      return `The result of ${of}: ${lower(statusWords(entry.status))}.`;
  }
}

/**
 * A scheduled time that was made up, or passed without a run. The record holds the task's id and the time it was
 * due; the name comes from the page. Written "ran late: was due at ..." so the row answers the question it raises.
 */
function describeSchedule(entry: Pick<AuditEntry, 'status' | 'action' | 'detail'>, bot: string, names: EntryNames): string {
  const detail = entry.detail ?? '';
  const id = /^(?:routine|reminder) ([^:;\s]+)/.exec(detail)?.[1];
  const taskName = id !== undefined ? names.routine?.(id) : undefined;
  if (entry.action === 'send-result') return describeResult(entry, taskName !== '' ? taskName : undefined, bot);
  const task = taskName !== undefined && taskName !== '' ? `The task \u201c${taskName}\u201d` : `A scheduled task of ${bot}`;
  if (entry.status === 'ran-late') {
    const due = formatWhen(/; due ([^;\s]+)/.exec(detail)?.[1] ?? '');
    return due !== '' ? `${task} ran late: was due at ${due}. It was run once, when waivebot was running again.` : `${task} ran late.`;
  }
  if (entry.status === 'missed' && entry.action === 'catch-up') {
    const found = /; missed (\d+)(\+?)/.exec(detail);
    const count = found?.[1] !== undefined ? Number(found[1]) : 1;
    const times = found?.[2] === '+' ? `more than ${count} scheduled times` : count === 1 ? 'a scheduled time' : `${count} scheduled times`;
    const why = /; catch-up-off$/.test(detail) ? ' It is set not to run late.' : /; too-late$/.test(detail) ? ' By the time waivebot was running again it was too late to run it.' : '';
    return `${task} missed ${times} while waivebot was not running.${why}`;
  }
  return `A scheduled task of ${bot}: ${lower(statusWords(entry.status))}.`;
}

const CREDENTIAL_USES: Readonly<Record<string, string>> = { read: 'to read mail', organise: 'to tidy mail', send: 'to send a message', draft: 'to save a draft', calendar: 'for the calendar', contacts: 'for the contacts' };

function describeCredential(entry: Pick<AuditEntry, 'status' | 'resource' | 'detail'>, botName: string | undefined, names: EntryNames): string {
  const where = mailboxName(entry.resource, names);
  const use = CREDENTIAL_USES[/ for ([a-z-]+)$/.exec(entry.resource ?? '')?.[1]?.replace(/^(calendar|contacts)-.*/, '$1') ?? ''];
  switch (entry.status) {
    case 'released':
      return `The saved sign-in of ${where} was used${use !== undefined ? ` ${use}` : ''}${botName !== undefined ? `, for ${botName}` : ''}.`;
    case 'refused':
      return `${botName ?? 'Something'} asked for the saved sign-in of ${where} and may not use it${use !== undefined ? ` ${use}` : ''}. It was not given.`;
    case 'saved':
      return `The sign-in of ${where} was saved in this computer\u2019s secure storage.`;
    case 'removed':
      return `The saved sign-in of ${where} was deleted from this computer.`;
    case 'signed-in':
      return `You signed in to ${where}.`;
    case 'sign-in-failed':
      return 'A sign-in to a mailbox was not finished. Nothing was saved.';
    default:
      return `Something changed about the saved sign-in of ${where}.`;
  }
}

function describeMail(entry: Pick<AuditEntry, 'status' | 'action' | 'resource' | 'detail' | 'tool'>, botName: string | undefined, names: EntryNames): string {
  const who = botName ?? 'You';
  const where = mailboxName(entry.resource, names);
  switch (entry.status) {
    case 'sent':
      return `A message was sent from ${where}${botName !== undefined ? `, written by ${botName}` : ''}.`;
    case 'send-failed':
      return `A message from ${where} was allowed but could not be sent. It is kept as a draft under Mail.`;
    case 'send-refused':
      return (entry.detail ?? '').startsWith('daily-limit')
        ? `A message from ${where} was not sent: the mailbox has reached its limit for today.`
        : `A message from ${where} was not sent: it had been changed after you allowed it, so it has to be asked for again.`;
    case 'send-not-approved':
      return `A message from ${where} was not sent: you said no, or nobody answered.`;
    case 'draft-created':
      return `${who} wrote a draft in ${where}. Nothing was sent.`;
    case 'draft-changed':
      return `${who} changed a draft in ${where}. Nothing was sent.`;
    case 'draft-discarded':
      return `A draft in ${where} was discarded.`;
    case 'organised':
      return `${who} tidied mail in ${where}.`;
    default:
      if (entry.action === 'dav-check') {
        if (entry.status === 'worked') return `You checked the calendar and contacts of ${where}, and the sign-in worked.`;
        if (entry.status === 'declined') return `You chose not to send the password of ${where} to another address. Nothing was sent.`;
        return `You checked the calendar and contacts of ${where}, and it did not work.`;
      }
      if (entry.tool === 'contacts_search') return entry.status === 'read' ? `${who} looked somebody up in the contacts of ${where}.` : `${who} tried to look somebody up in the contacts of ${where}, and it did not work.`;
      if (entry.action === 'purge') return `The mail downloaded from ${where} was deleted from this computer.`;
      if (entry.action === 'read') return `${who} read a summary of a message in ${where}.`;
      if (entry.action === 'organise') return `${who} tidied a message in ${where}.`;
      return `Mail in ${where}: ${lower(statusWords(entry.status))}.`;
  }
}

/**
 * Rows left out of the plain view: each time a saved sign-in is handed out
 * for one request. One approved send produces half a dozen of them, and they
 * say nothing the row about the send does not. They stay in the record and
 * are shown with the technical details switched on.
 */
export function isRoutineNoise(entry: Pick<AuditEntry, 'kind' | 'status'>): boolean {
  return entry.kind === 'credential' && entry.status === 'released';
}
