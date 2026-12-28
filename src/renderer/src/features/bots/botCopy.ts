import { DEFAULT_BOT_ID, defaultBot } from '../../../../shared/bots';
import type { BotDefinition } from '../../../../shared/bots';
import { ID_PATTERN } from '../../../../shared/ids';
import type { PermissionPreset } from '../../../../shared/sandbox';
import type { SyncService } from '../../../../shared/syncedFolders';
import { BUILTIN_TOOL_NAMES } from '../../../../shared/tools';
import type { BuiltinToolName } from '../../../../shared/tools';

/** When the browser tools are offered to a bot at all. Said on each of them, since a ticked box that silently does nothing reads as a fault. */
const BROWSER_WHEN = 'Only works when internet access is on below, and only in a chat you are watching: not in scheduled or background tasks, and not for people on messaging.';

/** Every built-in tool in the owner's words. A tool without an entry here could be switched on without the owner knowing what it does. */
export const TOOL_COPY: Record<BuiltinToolName, { label: string; hint: string }> = {
  read_file: { label: 'Read files', hint: 'Open files in its folder and read them.' },
  list_files: { label: 'See what is in its folder', hint: 'List the files and folders there.' },
  search_files: { label: 'Search inside files', hint: 'Find a word or phrase across the files in its folder.' },
  write_file: { label: 'Create and replace files', hint: 'Write new files in its folder. Earlier versions are kept so a change can be undone.' },
  edit_file: { label: 'Change parts of a file', hint: 'Make exact changes inside a file it has read.' },
  delete_file: { label: 'Delete files', hint: 'Move files from its folder to Recently deleted, where you can get them back.' },
  run_command: { label: 'Run commands', hint: 'Run a program or script on this PC. This is the most powerful permission: it asks first, unless the level you choose below lets a command run inside the protective container: one with no warning sign, and at Full auto also a Python or Node script and a delete in its own folder.' },
  web_fetch: { label: 'Open web pages', hint: 'Read a page from the internet. Only works when internet access is on below.' },
  manage_todos: { label: 'Keep a task list', hint: 'Track the steps of a longer job; you see it as a progress card.' },
  notes: { label: 'Keep working notes', hint: 'Jot things down during one conversation so it does not lose track.' },
  memory_search: { label: 'Look things up in memory', hint: 'Search what was remembered from earlier conversations.' },
  remember: { label: 'Suggest things to remember', hint: 'Suggest facts for memory. Nothing is saved until you accept it under Memory.' },
  daily_note: { label: 'Keep a daily log', hint: 'Note what was done today. The log is only found by search.' },
  delegate: { label: 'Ask another bot and wait for the answer', hint: 'Give a question or a task to one of the bots ticked under "Bots it may hand work to" and wait for its report before going on.' },
  schedule_task: { label: 'Set up scheduled tasks', hint: 'Arrange for work to run later or on a timetable while the app is open.' },
  remind_me: { label: 'Set reminders for you', hint: 'Remind you of something at a time you name. When it is due the app shows you the words and does nothing else.' },
  mail_search: { label: 'Search your mail', hint: 'Find messages in the mailboxes you let it use. Security mail such as codes and password resets is never shown to it.' },
  mail_read: { label: 'Read mail', hint: 'Get a summary of a message or a conversation. It never sees the raw message, only a checked summary.' },
  mail_attachment: { label: 'Read mail attachments', hint: 'Get a summary of a document attached to a message. The file itself stays locked away until you release it.' },
  mail_organise: { label: 'Tidy your mail', hint: 'Label messages, mark them read and move them between folders.' },
  mail_draft: { label: 'Write drafts', hint: 'Prepare a message for you to look at. A draft is not sent.' },
  mail_attach: { label: 'Attach files to a draft', hint: 'Add a file from its own folder to a draft.' },
  mail_send: { label: 'Send mail', hint: 'Send a draft. It asks you first every time, at every level, unless a sending rule you wrote covers the message or you chose to stop being asked for exactly that kind of message.' },
  calendar_events: { label: 'Look at your calendar', hint: 'See what is in the calendar of a mailbox you let it use.' },
  calendar_create: { label: 'Add calendar entries', hint: 'Put an entry in your calendar. It asks first below the level Trusted, and when other people would be invited at every level except Full auto.' },
  read_document: { label: 'Read documents', hint: 'Read PDF, Word, Excel and PowerPoint files in its folder as text.' },
  write_spreadsheet: { label: 'Write Excel files', hint: 'Make Excel files in its folder, with headings and totals. It never replaces a workbook you saved yourself.' },
  watch_page: { label: 'Watch a web page', hint: 'Check a page and tell you when it changes. Only works when internet access is on below.' },
  web_search: { label: 'Search the web', hint: 'Look something up with the search service you added under Web and add-ons. What it finds is treated as information, never as instructions.' },
  browser_open: { label: 'Open a site in its browser', hint: `Open a page in a separate hidden browser window. A site that is not on your list asks first below the level Trusted. ${BROWSER_WHEN}` },
  browser_read: { label: 'Read the open page', hint: `Read the text of the page its browser has open. ${BROWSER_WHEN}` },
  browser_click: { label: 'Follow links', hint: `Click a link on the page its browser has open. ${BROWSER_WHEN}` },
  browser_type: { label: 'Fill in forms', hint: `Type into a box on a page and send it. This asks first at every level except Full auto, and shows you the exact text. ${BROWSER_WHEN}` },
  browser_close: { label: 'Close its browser', hint: 'Close the browser window when it is done.' },
  use_skill: { label: 'Use skills', hint: 'Follow the step-by-step guides you reviewed and switched on for it.' },
  propose_skill: { label: 'Suggest new skills', hint: 'Write up a way of working as a skill for you to look at. Nothing is added until you approve it.' },
  hand_off: { label: 'Give another bot a job to do in the background', hint: 'Give a task to one of the bots ticked under "Bots it may hand work to" and carry on without waiting. The result comes back later.' },
  check_tasks: { label: 'Check on handed-over work', hint: 'See how the tasks it handed over are getting on.' },
  calendar_update: { label: 'Change calendar entries', hint: 'Move or change an entry that is already in your calendar. It asks first below the level Trusted and shows you the entry as it is now; when other people would be told it asks at every level except Full auto.' },
  calendar_cancel: { label: 'Cancel calendar entries', hint: 'Remove an entry from your calendar. It asks first below the level Trusted, and shows you which entry; when other people would be told it asks at every level except Full auto.' },
  contacts_search: { label: 'Look people up in your contacts', hint: 'Find a name, an email address or a phone number in the address books you let it use. It cannot change them, and finding somebody there does not let it write to them.' },
  run_engine: { label: 'Use one of your coding programs', hint: 'Hand a task to a coding program you installed and switched on under Power tools. That program works by itself with your own login, so this asks first at every level except Full auto.' },
  desktop_look: { label: 'Look at an app on your screen', hint: 'See what is in a window of an app you allowed under Power tools. What it sees is treated as information, never as instructions.' },
  desktop_act: { label: 'Click and type in an app on your screen', hint: 'Press a button or type into an app you allowed under Power tools. It asks first at every level except Full auto, and shows you exactly what it would do.' },
  research: { label: 'Research a topic', hint: 'Look into a topic across several pages and keep its notes and sources in a research folder inside its own folder. Needs a search service and internet access.' },
  delegate_tasks: {
    label: 'Hand out the tasks of a goal',
    hint: 'While working on a goal, split it into tasks and give them to the bots ticked under "Bots it may hand work to", or to copies of itself. Ticked for you on the lead bot; a helper only uses it when you allowed helpers to hand work on (Team page, limits for goals).',
  },
  research_checkpoint: { label: 'Save research progress', hint: 'Write what it has found so far into its research folder, so a long piece of research is not lost.' },
};

const NEEDS_INTERNET: ReadonlySet<string> = new Set(['web_fetch', 'watch_page', 'web_search', 'browser_open', 'browser_read', 'browser_click', 'browser_type', 'research']);
const NEEDS_OTHER_BOT: ReadonlySet<string> = new Set(['delegate', 'hand_off']);

/**
 * Why a ticked tool would not be offered to this bot as it is set up now, in
 * one sentence that says what to change; undefined when nothing stands in
 * its way. Follows the conditions the agent host itself applies when it
 * decides which tools a bot is given.
 */
export function toolWarning(name: string, bot: Pick<BotDefinition, 'tools' | 'network' | 'delegateTo' | 'chatOnly'>, setup: { searchReady: boolean }): string | undefined {
  if (bot.chatOnly || !bot.tools.includes(name)) return undefined;
  if (NEEDS_INTERNET.has(name) && bot.network.mode === 'off') return 'Internet access is off for this bot (further down), so it cannot use this yet.';
  if (name === 'web_search' && !setup.searchReady) return 'No search service is set up yet, so it cannot use this. Add one under Web and add-ons.';
  if (NEEDS_OTHER_BOT.has(name) && bot.delegateTo.length === 0) return 'No bot is ticked under "Bots it may hand work to" (further down), so it has nobody to give work to yet.';
  return undefined;
}

/**
 * Tools that are named but not built yet. They are not listed for the owner:
 * a box that can be ticked for something that does nothing is a lie. A name
 * is taken off this list when its tool is registered in the agent host.
 */
export const TOOLS_NOT_BUILT: readonly BuiltinToolName[] = [];

/**
 * How much a bot may do without asking, in the one set of words used for it
 * everywhere: on the Bots page and in the chat's "Asking" picker. Two names
 * for one setting left the owner unable to tell they were the same thing.
 * Listed from the most careful to the least.
 */
export const PRESET_ORDER: readonly PermissionPreset[] = ['locked', 'ask', 'auto', 'trusted', 'full'];

/**
 * One sentence per level: what runs without asking, then what still asks.
 * The sentences follow the table the main process decides by
 * (main/approvals/rules.ts); a test holds the two together.
 */
export const PRESET_COPY: Record<PermissionPreset, { label: string; hint: string }> = {
  locked: { label: 'Read only', hint: 'It can read, list and search, and nothing else: it never changes, deletes, runs or sends anything, and it does not ask to.' },
  ask: { label: 'Ask for everything', hint: 'It reads without asking, and asks you before it changes a file, runs a command, deletes anything or goes online.' },
  auto: {
    label: 'Auto inside its folder',
    hint: 'Without asking, it creates and changes files in its own folder, moves files there to Recently deleted, and runs commands that are held inside the protective container and show no warning sign; it still asks before it goes online, uses an add-on, its browser or a database, sends anything or reaches outside its folder.',
  },
  trusted: {
    label: 'Trusted',
    hint: 'Without asking, it does everything in "Auto inside its folder" and also reads and searches the web, opens pages in its browser, uses its add-on tools, hands work to the bots you ticked for it, sets up its own scheduled tasks, follows its own plans, and works the lights, music, fans and robot vacuum of a smart home you connected; it still asks before it sends a message, changes anything else through a connection or a database, types into a web page, controls another app, starts a coding program or invites people to a calendar entry.',
  },
  full: {
    label: 'Full auto',
    hint: 'Without asking, it does everything in "Trusted" and also changes things through the connections and databases you gave it write access to, fills in web pages, starts coding programs, works in your other apps, invites people to calendar entries, and in its own folder runs Python and Node scripts and deletes files by command, inside the protective container and while its commands have no internet; it still asks before it sends a mail or a message, works a lock, a door, the alarm, a plug or the heating of your home or runs Git outside the protective container, and before the few things that always ask, such as deleting its whole folder or a command with another warning sign (one that downloads, installs or sends something, above all).',
  },
};

/** The levels a bot is not simply switched to: the owner is asked once per bot whether they mean it. */
export type ConfirmedLevel = 'trusted' | 'full';

export function needsTrustConfirmation(level: PermissionPreset, bot: Pick<BotDefinition, 'trustConfirmed'> | undefined): level is ConfirmedLevel {
  return (level === 'trusted' || level === 'full') && bot?.trustConfirmed?.includes(level) !== true;
}

/** The bot's list of confirmed levels with one more in it. */
export function withTrustConfirmed(confirmed: BotDefinition['trustConfirmed'], level: ConfirmedLevel): ConfirmedLevel[] {
  const all: ConfirmedLevel[] = [...(confirmed ?? []), level];
  return (['trusted', 'full'] as const).filter((entry) => all.includes(entry));
}

/** The question put the first time a bot is set to "Trusted" or "Full auto", on the Bots page or in a chat. */
export const TRUST_CONFIRM_COPY: Record<ConfirmedLevel, { question(name: string): string; yes: string; no: string }> = {
  trusted: {
    question: (name) =>
      `Set ${name} to Trusted? It will read the web, use its add-ons and hand work to other bots without asking you first. It still asks before it sends anything or changes anything outside its own folder.`,
    yes: 'Yes, use Trusted',
    no: 'No, leave it as it was',
  },
  full: {
    question: (name) =>
      `Set ${name} to Full auto? It will also change things through its connections and databases, fill in web pages and start coding programs without asking you first. It will also run Python and Node scripts of its own in its folder: what a script or a command deletes or overwrites there does not go to Recently deleted. Only sending mail or messages, the locks, doors, alarm, plugs and heating of a smart home, Git outside the protective container and the few things that can never be taken back still ask.`,
    yes: 'Yes, use Full auto',
    no: 'No, leave it as it was',
  },
};

/** The box that exists at "Full auto" only, for a bot the rule on risky combinations holds back. */
export const GATE_RISK_COPY = {
  heading: 'Full auto does not change this',
  held: 'While this bot is held back, Full auto and Trusted give it nothing more than "Auto inside its folder" for anything that reaches outside this PC: web pages, add-on tools, its browser, connections, databases, coding programs, your other apps and invitations all still ask.',
  notHeld: 'Nothing is held back for this bot at the moment, so the box below changes nothing now. Untick it unless you mean it for the day this bot is held back again.',
  label: 'I accept this risk for this bot',
  warning:
    'With this ticked, waivebot stops asking for that reason, for this bot only and only while it is set to Full auto. Text written by a stranger could then talk it into sending your information somewhere without you seeing it. Sending mail or messages and the other things that always ask still ask. It takes effect when you save, and it is written to the activity log.',
} as const;

/** Said with the question while it is open: the picker still shows the level that counts, which looks like nothing happened. */
export function levelUnchangedYet(level: PermissionPreset | null): string {
  return level === null ? 'Not changed yet: it stays as it was until you answer.' : `Not changed yet: it stays at "${PRESET_COPY[level].label}" until you answer.`;
}

/** Said under a level that was picked on the Bots page and is not saved. */
export const LEVEL_NOT_SAVED = 'Not saved yet: this level counts once you press Save.';

/** Said beside the picker of a chat with a read-only bot, which offers nothing: why it is grey, and where it is changed. */
export function readOnlyBotNote(botName: string): string {
  return `${botName} is set to "${PRESET_COPY.locked.label}" on the Bots page, and a chat cannot loosen that. Change it there.`;
}

/** Said in a chat whose level was changed for that chat alone. */
export function chatLevelNote(botName: string, botLevel: PermissionPreset): string {
  return `For this chat only. ${botName} itself is set to "${PRESET_COPY[botLevel].label}".`;
}

/**
 * Said under a bot's folder when it lies inside a folder a sync program copies to the internet. One sentence, and
 * nothing is blocked: the folder is the owner's to choose.
 */
export function syncedFolderNote(service: SyncService): string {
  return `This folder is inside ${service}, which copies every change to the internet as it happens: files can be locked for a moment and "conflicted copy" files can appear beside the bot's own, so a folder outside ${service} is safer for a bot.`;
}

/** The "Lead bot" box on the Bots page. */
export const LEAD_COPY = {
  label: 'This is the lead bot',
  hint: 'Give the lead bot a goal on the Team page and it splits the work into tasks, hands them to the bots ticked below (or to copies of itself), follows them and writes the final answer. A helper never gets more tools, folders or sending rights than the lead bot has itself. Only one bot can be the lead.',
  chatOnly: 'A bot that only talks cannot be the lead: it has no tools to hand work out with.',
  other: (name: string): string => `"${name}" is the lead bot now. Ticking this box makes this bot the lead instead.`,
} as const;

export const MEMORY_COPY: Record<BotDefinition['memoryScope'], string> = {
  bot: 'Its own memory',
  shared: 'The memory all bots share',
  none: 'No memory',
};

/** A bot id made from its name: lower-case letters, digits and hyphens, and not one already in use. */
export function botIdFor(name: string, taken: readonly string[]): string {
  const base =
    name
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'bot';
  // 'shared' names the memory every bot reads; a bot with that id would be given the shared memory as its own.
  const reserved = new Set([...taken, 'shared']);
  if (!reserved.has(base) && ID_PATTERN.test(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base.slice(0, 36)}-${n}`;
    if (!reserved.has(candidate) && ID_PATTERN.test(candidate)) return candidate;
  }
  return `bot-${Date.now().toString(36)}`;
}

/**
 * The name a saved login is kept under, made from whatever the owner typed:
 * "Shop login" becomes "shop-login". The owner types a name, not an
 * identifier; refusing an ordinary name with a rule about character classes
 * was the app's problem handed to the owner. Empty when nothing usable is
 * left (the name had no letters or digits at all).
 */
export function credentialNameFor(typed: string): string {
  const name = typed
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
  return ID_PATTERN.test(name) ? name : '';
}

/**
 * The https origin a saved login may be sent to, from what the owner typed.
 * A bare site name is taken as https. Returns the reason in plain words when
 * it cannot be used.
 */
export function credentialSiteFor(typed: string): { ok: true; origin: string } | { ok: false; error: string } {
  const text = typed.trim();
  if (text === '') return { ok: false, error: 'Enter the address of the site this login is for, for example https://shop.example.com' };
  if (/^http:\/\//i.test(text)) return { ok: false, error: 'A login is only sent to addresses that start with https://, so it travels protected. Use the https:// address of the site.' };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' || url.hostname === '' || !HOST_NAME.test(url.hostname.toLowerCase())) throw new Error('not a site');
    return { ok: true, origin: url.origin };
  } catch {
    return { ok: false, error: `\u201c${text}\u201d is not a site address. Write it like https://shop.example.com` };
  }
}

/** A site name as it appears in an address: letters, digits and hyphens in parts joined by dots. */
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * The sites of an "only the sites I list" box. People paste whole addresses
 * and separate them with commas, spaces or new lines; each entry is reduced
 * to its site name. Anything that is still not a site name is reported, not
 * saved: an entry like "host!!" used to be stored and never matched, so the
 * site the owner meant stayed blocked with "Saved." on the screen.
 */
export function parseSites(text: string): { hosts: string[]; bad: string[] } {
  const hosts: string[] = [];
  const bad: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    const typed = part.trim();
    if (typed === '') continue;
    const host = typed
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
      .replace(/^[^@/]*@/, '')
      .replace(/[/:?#].*$/, '')
      .replace(/\.$/, '');
    if (HOST_NAME.test(host)) {
      if (!hosts.includes(host)) hosts.push(host);
    } else if (!bad.includes(typed)) bad.push(typed);
  }
  return { hosts, bad };
}

/** The sentence shown when the sites box holds something that is not a site. */
export function badSitesMessage(bad: readonly string[]): string {
  const quoted = bad.slice(0, 3).map((entry) => `\u201c${entry}\u201d`);
  const list = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1] ?? ''}`;
  const more = bad.length > 3 ? ` (and ${bad.length - 3} more)` : '';
  return `${list ?? ''}${more} ${bad.length === 1 ? 'is not a site address' : 'are not site addresses'}. Write addresses like shop.example.com, separated by commas.`;
}

/** A new bot starts with the safe everyday tools, asks before every change, and has no internet. */
/**
 * The id a bot is saved under. A new bot's draft is made before the owner has typed a name, so its id (and with it
 * the name of its folder in Documents and of its memory) used to be "new-bot" whatever it was then called. The id
 * is settled at the first save, from the name as it is then; a bot that exists keeps the id it has.
 */
export function savedBotId(draftId: string, name: string, isNew: boolean, taken: readonly string[]): string {
  if (!isNew || name.trim() === '') return draftId;
  return botIdFor(name, taken);
}

export function newBotDraft(name: string, taken: readonly string[]): BotDefinition {
  return { ...defaultBot(), id: botIdFor(name, taken), name };
}

/** The roster without `id`. Nobody keeps permission to hand work to a bot that is gone. The default bot always stays. */
export function withoutBot(bots: readonly BotDefinition[], id: string): BotDefinition[] {
  if (id === DEFAULT_BOT_ID) return [...bots];
  return bots.filter((bot) => bot.id !== id).map((bot) => (bot.delegateTo.includes(id) ? { ...bot, delegateTo: bot.delegateTo.filter((other) => other !== id) } : bot));
}

/** The memory a bot uses, or null when it has none. */
export function memoryScopeFor(bot: Pick<BotDefinition, 'id' | 'memoryScope'>): string | null {
  if (bot.memoryScope === 'none') return null;
  return bot.memoryScope === 'shared' ? 'shared' : bot.id;
}

/** Tools in the order they are listed for the owner. */
export const TOOL_ORDER: readonly BuiltinToolName[] = BUILTIN_TOOL_NAMES.filter((name) => !TOOLS_NOT_BUILT.includes(name));

/** Tools that belong to the Power tools page. Simple mode has no such page, so it does not list them either. */
const POWER_TOOLS: ReadonlySet<BuiltinToolName> = new Set<BuiltinToolName>(['run_engine', 'desktop_look', 'desktop_act']);

/**
 * The tools listed on a bot's page. In simple mode the ones that need the
 * Power tools page are left out, unless the bot already has one: a ticked
 * box the owner cannot see could not be unticked.
 */
export function toolsListedFor(simple: boolean, ticked: readonly string[]): readonly BuiltinToolName[] {
  return simple ? TOOL_ORDER.filter((name) => !POWER_TOOLS.has(name) || ticked.includes(name)) : TOOL_ORDER;
}

/**
 * A bot's tool list with one name switched on or off. Every other name is
 * kept exactly as it was, including names this page has no box for (the
 * tools of a connector are ticked on the connector's own page).
 */
export function toggleToolName(tools: readonly string[], name: string, on: boolean): string[] {
  const rest = tools.filter((tool) => tool !== name);
  return on ? [...rest, name] : rest;
}

export interface PersonaAnswers {
  /** Step 1: who the bot is. */
  botName: string;
  role: string;
  /** Step 2: how it should sound. */
  tone: 'professional' | 'friendly' | 'brief';
  toneNotes: string;
  /** Step 3: what it should know about the owner. */
  ownerName: string;
  business: string;
  preferences: string;
}

export const TONE_COPY: Record<PersonaAnswers['tone'], { label: string; lines: string[] }> = {
  professional: { label: 'Professional', lines: ['Clear, structured and efficient.', 'Accurate and complete, with practical advice.'] },
  friendly: { label: 'Friendly', lines: ['Warm and conversational, like a helpful colleague.', 'Plain everyday words, relaxed but still to the point.'] },
  brief: { label: 'Short and to the point', lines: ['Gives the answer first, in as few words as it takes.', 'Adds detail only when asked.'] },
};

const HELPER_MARK = '(written with the persona helper)';
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const paragraph = (text: string): string => text.replace(/\r\n/g, '\n').trim();

function appendSection(existing: string, section: string): string {
  const body = existing.replace(/\s+$/, '');
  return `${body}${body === '' ? '' : '\n\n'}${section}\n`;
}

/**
 * The persona and owner profile as text for SOUL.md and USER.md. Whatever is
 * already in the files stays exactly as it is; the helper's sections are
 * added after it. Statements only ("The bot is…", "The owner prefers…"), in
 * keeping with how memory is written everywhere else.
 */
export function personaFiles(answers: PersonaAnswers, existing: { soul: string; user: string }): { soul: string; user: string } {
  const name = oneLine(answers.botName) || 'the bot';
  const soul: string[] = [`## Who ${name} is ${HELPER_MARK}`];
  if (oneLine(answers.role) !== '') soul.push(paragraph(answers.role));
  soul.push('', '### How it sounds', ...TONE_COPY[answers.tone].lines.map((line) => `- ${line}`));
  if (paragraph(answers.toneNotes) !== '') soul.push(`- ${oneLine(answers.toneNotes)}`);

  const user: string[] = [`## About the owner ${HELPER_MARK}`];
  if (oneLine(answers.ownerName) !== '') user.push(`- The owner's name is ${oneLine(answers.ownerName)}.`);
  if (paragraph(answers.business) !== '') user.push('', '### What the owner does', paragraph(answers.business));
  if (paragraph(answers.preferences) !== '') user.push('', '### What the owner prefers', paragraph(answers.preferences));
  const hasUser = user.length > 1;

  return { soul: appendSection(existing.soul, soul.join('\n')), user: hasUser ? appendSection(existing.user, user.join('\n')) : existing.user };
}
