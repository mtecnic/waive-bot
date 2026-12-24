import type { BotDefinition } from '../../shared/bots';
import { DELEGATE_TASKS_TOOL, stricterPreset } from '../../shared/goals';
import type { MailNeed, MailSettings } from '../../shared/mail';
import { mailboxesFor } from '../../shared/mailAccess';
import type { NetworkPolicy, SandboxPolicy } from '../../shared/sandbox';
import type { ToolCategory } from '../contracts';
import { isInsidePath } from '../workspace/paths';

/**
 * What a task of a goal may do: never more than the bot it was given to,
 * and never more than the bot that handed it out (and, for a task handed on
 * by a task, every bot above that one up to the lead).
 *
 * The danger this closes is the confused deputy: a lead that has no way to
 * send mail, or no access to the bookkeeper's folder, asks the bookkeeper to
 * do it for it. So a task gets the tools both bots have, the folders both
 * can open, the network both may use, the stricter of their permission
 * modes, and mail only where every bot above it may use the same mailboxes
 * the same way. Standing answers ("always allow", send rules) are held to
 * the same rule by the main process (main/approvals/inbox.ts), which is
 * told the chain of bots with every request.
 *
 * Everything here is a pure function of settings and of the containment
 * rules main resolved. Nothing a model wrote takes part.
 */

/** What is known about a registered tool, for the rules that go by kind rather than by name. */
export interface ToolInfo {
  category: ToolCategory;
  effect: 'read' | 'write';
}

/** A task never sets up work that runs later, and hands work on only through the goal's own tool. */
const NEVER_FOR_TASKS: readonly string[] = ['schedule_task', 'remind_me', 'delegate', 'hand_off', 'check_tasks'];

const MEMORY_TOOLS: readonly string[] = ['memory_search', 'remember', 'daily_note'];

/** The mail, calendar and contacts tools by what they need of a mailbox. */
const MAIL_TOOLS: readonly { need: MailNeed; tools: readonly string[]; what: string }[] = [
  { need: 'read', tools: ['mail_search', 'mail_read', 'mail_attachment'], what: 'reading mail' },
  { need: 'draft', tools: ['mail_draft', 'mail_attach'], what: 'writing drafts' },
  { need: 'organise', tools: ['mail_organise'], what: 'tidying mail' },
  { need: 'send', tools: ['mail_send'], what: 'sending mail' },
  { need: 'calendar-read', tools: ['calendar_events'], what: 'reading the calendar' },
  { need: 'calendar-write', tools: ['calendar_create', 'calendar_update', 'calendar_cancel'], what: 'changing the calendar' },
  { need: 'contacts-read', tools: ['contacts_search'], what: 'looking people up in the address book' },
];

/** Tools that are of no use without the internet. */
const NETWORK_CATEGORIES: ReadonlySet<ToolCategory> = new Set<ToolCategory>(['web', 'search', 'browser', 'watch', 'research']);
/** Tools that work in the bot's folder. */
const FOLDER_CATEGORIES: ReadonlySet<ToolCategory> = new Set<ToolCategory>(['files', 'shell']);

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export interface ToolRightsInput {
  settings: { mail: MailSettings };
  /** The bot the task is given to. */
  bot: BotDefinition;
  /** Every bot above the task: the one that handed it out first, the lead last. Never empty. */
  holders: readonly BotDefinition[];
  /** Whether the task may hand part of its work on (the owner's switch, and the depth allows it). */
  mayDelegate: boolean;
  toolInfo(name: string): ToolInfo | undefined;
}

export interface ToolRights {
  toolNames: string[];
  /** Whether the task is given its bot's memory (in its prompt and through the memory tools). */
  memory: boolean;
  /** What was taken away, in the owner's words. */
  narrowed: string[];
}

/**
 * The tools of a task: its bot's own list, in that bot's order, less
 * everything a bot above it does not have as well.
 */
export function toolRights(input: ToolRightsInput): ToolRights {
  const { bot, holders, settings } = input;
  const others = holders.filter((holder) => holder.id !== bot.id);
  const narrowed: string[] = [];
  const own = [...new Set(bot.tools)];
  let kept = own.filter((name) => !NEVER_FOR_TASKS.includes(name) && (name !== DELEGATE_TASKS_TOOL || input.mayDelegate));

  // Tools: on every list, or not given. A bot that only chats has no tools to share.
  const missing = kept.filter((name) => others.some((holder) => holder.chatOnly || !holder.tools.includes(name)));
  if (missing.length > 0) {
    kept = kept.filter((name) => !missing.includes(name));
    const shown = missing.slice(0, 8).join(', ');
    narrowed.push(`Not given ${missing.length === 1 ? 'the tool' : 'the tools'} ${shown}${missing.length > 8 ? ` and ${String(missing.length - 8)} more` : ''}: the bot that handed out the task does not have ${missing.length === 1 ? 'it' : 'them'}.`);
  }

  // Mail: a kind of use is given only when every bot above may use, in that way, every mailbox this bot can.
  for (const group of MAIL_TOOLS) {
    if (!kept.some((name) => group.tools.includes(name))) continue;
    const mine = mailboxesFor(settings, bot.id, group.need).map((mailbox) => mailbox.id);
    const shared = others.every((holder) => {
      const theirs = new Set(mailboxesFor(settings, holder.id, group.need).map((mailbox) => mailbox.id));
      return mine.every((id) => theirs.has(id));
    });
    if (shared) continue;
    kept = kept.filter((name) => !group.tools.includes(name));
    narrowed.push(`Not given ${group.what}: the bot that handed out the task may not use the same mailboxes that way.`);
  }

  // The internet: off for the task when it is off for any bot above it.
  if (others.some((holder) => holder.network.mode === 'off') && bot.network.mode !== 'off') {
    const online = kept.filter((name) => {
      const info = input.toolInfo(name);
      return info !== undefined && NETWORK_CATEGORIES.has(info.category);
    });
    if (online.length > 0) {
      kept = kept.filter((name) => !online.includes(name));
      narrowed.push('Works without the internet: it is switched off for the bot that handed out the task.');
    }
  }

  // Memory: a bot's notes are its own. A task gets them only when every bot above reads the very same notes.
  const sameNotes = others.every((holder) => bot.memoryScope === 'shared' && holder.memoryScope === 'shared');
  const memory = bot.memoryScope !== 'none' && sameNotes;
  if (!memory && bot.memoryScope !== 'none') {
    const had = kept.some((name) => MEMORY_TOOLS.includes(name));
    kept = kept.filter((name) => !MEMORY_TOOLS.includes(name));
    if (had || others.length > 0) narrowed.push('Works without its memory: the bot that handed out the task cannot read those notes.');
  }

  return { toolNames: kept, memory, narrowed };
}

/** What both network settings allow. */
export function narrowNetwork(a: NetworkPolicy, b: NetworkPolicy): NetworkPolicy {
  if (a.mode === 'off' || b.mode === 'off') return { mode: 'off' };
  if (a.mode === 'unrestricted') return b.mode === 'unrestricted' ? { mode: 'unrestricted' } : { mode: 'allowlist', hosts: [...b.hosts] };
  if (b.mode === 'unrestricted') return { mode: 'allowlist', hosts: [...a.hosts] };
  const theirs = new Set(b.hosts.map((host) => host.toLowerCase()));
  const hosts = a.hosts.filter((host) => theirs.has(host.toLowerCase()));
  return hosts.length === 0 ? { mode: 'off' } : { mode: 'allowlist', hosts };
}

export interface NarrowedPolicy {
  policy: SandboxPolicy;
  /** What became of the task's own folder: still writable, readable only, or not usable at all. */
  workspace: 'write' | 'read' | 'none';
}

/**
 * A task's containment rules, held to what `holder` (a bot above it) may
 * reach as well. Only ever narrower than `own`:
 *
 * - a folder stays writable only where the holder can write it, readable
 *   only where the holder can read it, and is dropped otherwise;
 * - everything denied to the holder is denied to the task (which, between
 *   two bots with folders of their own, includes the task's own folder: the
 *   app keeps bots out of each other's folders, so a lead cannot reach in
 *   through a task either);
 * - the network is what both may use, and the permission mode the stricter.
 *
 * The same bot above and below (a copy of the lead) changes nothing.
 */
export function narrowPolicy(own: SandboxPolicy, holder: SandboxPolicy, platform: NodeJS.Platform = process.platform): NarrowedPolicy {
  if (own.botId === holder.botId) return { policy: own, workspace: 'write' };
  const insideAny = (path: string, roots: readonly string[]): boolean => roots.some((root) => isInsidePath(path, root, platform));
  const holderReads = [holder.workspaceRoot, ...holder.readablePaths, ...holder.writablePaths];
  const holderWrites = [holder.workspaceRoot, ...holder.writablePaths];
  const canRead = (path: string): boolean => insideAny(path, holderReads) && !insideAny(path, holder.deniedPaths);
  const canWrite = (path: string): boolean => insideAny(path, holderWrites) && !insideAny(path, holder.deniedPaths) && !insideAny(path, holder.readOnlyPaths);

  const workspace: NarrowedPolicy['workspace'] = canWrite(own.workspaceRoot) ? 'write' : canRead(own.workspaceRoot) ? 'read' : 'none';
  const unique = (paths: string[]): string[] => [...new Set(paths)];
  const writablePaths = own.writablePaths.filter(canWrite);
  const readablePaths = unique([...own.readablePaths.filter(canRead), ...own.writablePaths.filter((path) => canRead(path) && !canWrite(path))]);
  // What the holder may not open stays shut, even inside a folder both have.
  const deniedPaths = unique([...own.deniedPaths, ...holder.deniedPaths, ...(workspace === 'none' ? [own.workspaceRoot] : [])]);
  const readOnlyPaths = unique([...own.readOnlyPaths, ...holder.readOnlyPaths, ...(workspace === 'read' ? [own.workspaceRoot] : [])]);

  const network = narrowNetwork(own.network, holder.network);
  // Set only while a bot is held back by the rule on risky combinations; what the web tools may ask about is narrowed the same way.
  const web = own.webNetwork !== undefined || holder.webNetwork !== undefined ? narrowNetwork(own.webNetwork ?? own.network, holder.webNetwork ?? holder.network) : undefined;
  const { webNetwork: _dropped, ...rest } = own;
  return {
    policy: {
      ...rest,
      readablePaths,
      writablePaths,
      deniedPaths,
      readOnlyPaths,
      network,
      ...(web !== undefined && web.mode !== 'off' ? { webNetwork: web } : {}),
      preset: stricterPreset(own.preset, holder.preset),
    },
    workspace,
  };
}

/** A task's rules held to every bot above it in turn. */
export function narrowPolicyThrough(own: SandboxPolicy, holders: readonly SandboxPolicy[], platform: NodeJS.Platform = process.platform): NarrowedPolicy {
  let policy = own;
  let workspace: NarrowedPolicy['workspace'] = 'write';
  const rank = { write: 2, read: 1, none: 0 } as const;
  for (const holder of holders) {
    const next = narrowPolicy(policy, holder, platform);
    policy = next.policy;
    if (rank[next.workspace] < rank[workspace]) workspace = next.workspace;
  }
  return { policy, workspace };
}

/**
 * The tools a task loses because of what became of its folder: with no
 * folder, everything that works in one; with a folder it may only read,
 * everything that changes files there (a command among them, because not
 * every system can keep a command from writing).
 */
export function folderRights(toolNames: readonly string[], workspace: NarrowedPolicy['workspace'], toolInfo: (name: string) => ToolInfo | undefined): { toolNames: string[]; narrowed: string[] } {
  if (workspace === 'write') return { toolNames: [...toolNames], narrowed: [] };
  const lost = toolNames.filter((name) => {
    const info = toolInfo(name);
    if (info === undefined || !FOLDER_CATEGORIES.has(info.category)) return false;
    return workspace === 'none' || info.effect === 'write' || info.category === 'shell';
  });
  const kept = toolNames.filter((name) => !lost.includes(name));
  if (workspace === 'none') {
    return { toolNames: kept, narrowed: ['Works without its folder: the bot that handed out the task cannot open it. Give both bots the same folder to change that.'] };
  }
  return { toolNames: kept, narrowed: ['May read its folder but not change it: the bot that handed out the task may only read it.'] };
}

/** One plain line naming a bot, for a note the model reads. Names are typed by the owner. */
export function botLine(bot: Pick<BotDefinition, 'id' | 'name'>): string {
  return `${bot.id} ("${oneLine(bot.name, 80)}")`;
}
