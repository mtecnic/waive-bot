import type { BotDefinition } from './bots';
import { DEFAULT_BOT_ID } from './bots';
import { connectorsForBot, connectorToolName, DB_TOOL_EXECUTE, FILES_TOOL_APPEND, filesAllowAppend, operationAccess, SHEETS_CHANGE_TOOLS, SHEETS_TOOL_ADD_ROWS } from './connectorTools';
import type { ConnectorConfig } from './connectors';
import { davCalendars } from './dav';
import { nameInQuotes } from './googleSheets';
import { homeActionClass, homeStaysInside } from './homeAssistant';
import { mailAccessFor, mailboxesFor } from './mailAccess';
import { mcpOfTool, mcpToolName } from './mcp';
import type { McpServerConfig } from './mcp';
import { levelAtLeast } from './sandbox';
import type { Settings } from './settings';

/**
 * SEC5 as a rule code applies, never a model: a bot may not hold all three
 * of (1) something that reads content written by strangers, (2) the owner's
 * private data and (3) a channel out that the owner does not see each use
 * of, unless the owner said so for that bot (`allowRiskyCombination`). What
 * a bot can reach through the bots it may hand work to counts as its own.
 *
 * The rule reads settings and nothing else: no model, no file, no clock. It
 * counts what a bot is set up to hold, not what happens to be connected
 * this minute, so its answer does not change when a server goes down. The
 * one fact about the computer it takes into account is handed to it by the
 * caller (`TrifectaFacts`): whether a program started here with its network
 * off is really kept offline.
 *
 * A bot's level (shared/sandbox.ts) is part of what it is set up to hold: a
 * level that runs something without asking which reaches beyond this
 * computer makes that thing a way out the owner does not see each use of.
 * So "Trusted" counts web searches, every add-on tool on a server that
 * reaches the internet, the lights and music of a home that is not in the
 * owner's own network, and entries written to a calendar of a password
 * mailbox (such a calendar is often one that others see as well), and "Full
 * auto" counts changes through a connection
 * or a database, coding programs, steps in other apps and invitations as
 * well. The rule is then what holds those back (main/approvals/inbox.ts).
 *
 * A spreadsheet the owner ticked for "Bots may add rows here without asking"
 * is such a way out at every level that lets a bot change anything. It counts
 * for all the rest of what the rule holds; the ticked rows themselves are not
 * asked about again, because the owner said yes to just that.
 */
export type TrifectaLeg = 'untrusted-content' | 'private-data' | 'outbound';

export const TRIFECTA_LEGS: readonly TrifectaLeg[] = ['untrusted-content', 'private-data', 'outbound'];

/** One thing one bot holds that gives a leg. */
export interface TrifectaSource {
  leg: TrifectaLeg;
  /** The bot that holds it: the assessed bot, or one it may hand work to. */
  botId: string;
  /** Plain words for the owner, starting with a verb: "reads web pages". */
  what: string;
}

export interface TrifectaAssessment {
  botId: string;
  /** For each leg, what gives it to the bot, in plain words. An empty list means the bot does not hold that leg. */
  legs: Record<TrifectaLeg, string[]>;
  /** The same, one entry per bot and thing, for a page that wants to say who holds what. */
  sources: TrifectaSource[];
  /** Bots whose reach was counted because this one may hand work to them. */
  through: string[];
  /** All three legs are held. */
  risky: boolean;
  /** The owner allowed the combination for this bot. */
  overridden: boolean;
  /**
   * Bots that hold all three without the owner's yes and whose reach includes this bot (this bot itself
   * among them when that is so). Not empty means this bot's unasked ways out are held back.
   */
  heldBy: string[];
  /** `heldBy` is not empty. */
  gated: boolean;
}

/**
 * What is re-gated for a bot that holds all three legs without the owner's
 * override: outbound channels nobody is asked about go back to asking.
 */
export interface TrifectaGate {
  /**
   * Nothing goes out unasked: commands, the browser and page watches get no network at all, and a tool that
   * asks about one address at a time (web_fetch, web_search, research) asks every time, with no standing
   * "always" answer honoured or offered.
   */
  networkAsks: boolean;
  /** No standing send rule matches: every message asks. */
  sendRulesOff: boolean;
  /** Tools of add-on servers marked read-only ask like the others. */
  mcpReadAsks: boolean;
  /** People on messaging platforms get words only, whatever their tier. */
  gatewayWordsOnly: boolean;
}

export const NO_TRIFECTA_GATE: TrifectaGate = Object.freeze({ networkAsks: false, sendRulesOff: false, mcpReadAsks: false, gatewayWordsOnly: false });

const FULL_TRIFECTA_GATE: TrifectaGate = Object.freeze({ networkAsks: true, sendRulesOff: true, mcpReadAsks: true, gatewayWordsOnly: true });

/** How far handing work on is followed. The roster holds at most 64 bots, so this never cuts a real chain short. */
const MAX_DELEGATION_DEPTH = 64;

const MAIL_READ_TOOLS = ['mail_search', 'mail_read', 'mail_attachment'];
const CALENDAR_TOOLS = ['calendar_events', 'calendar_create', 'calendar_update', 'calendar_cancel'];
/** Those that show what stands in an entry. Anybody who can invite the owner, or shares the calendar, writes there. */
const CALENDAR_READ_TOOLS = ['calendar_events', 'calendar_update', 'calendar_cancel'];
const CALENDAR_WRITE_TOOLS = ['calendar_create', 'calendar_update', 'calendar_cancel'];
const MEMORY_TOOLS = ['memory_search', 'remember', 'daily_note'];
// A command can print any file the bot may read, so it reads files as surely as read_file does.
const FILE_READ_TOOLS = ['read_file', 'list_files', 'search_files', 'read_document', 'run_command'];
// The lead's tool for handing out the tasks of a goal counts like the other two: what a task's bot can reach,
// the lead can reach through it.
const HAND_OVER_TOOLS = ['delegate', 'hand_off', 'delegate_tasks'];
const PLATFORMS = [
  { key: 'discord', name: 'Discord' },
  { key: 'telegram', name: 'Telegram' },
  { key: 'slack', name: 'Slack' },
] as const;

function isBrowserTool(name: string): boolean {
  return name.startsWith('browser_');
}

/**
 * What this computer was measured to do, as far as the rule needs it. The rule itself still reads nothing but
 * its arguments: whoever calls it passes what the command runner reported (`programsHeldOffline` in sandbox.ts).
 */
export interface TrifectaFacts {
  /**
   * A program the app starts here with its network switched off is really kept off the network: a container
   * exists on this computer, was tried on it, and is in force. Left out or false, such a program counts as a
   * way out, which is the strict answer and the right one wherever nothing was measured.
   */
  programsHeldOffline?: boolean;
}

/**
 * Whether an add-on server's process or address can reach beyond this computer's own programs. A remote server
 * can. A program on this computer can unless three things hold together: its own setting says "no network", the
 * owner did not choose to run it without the container, and this computer really keeps such a program offline
 * (`facts.programsHeldOffline`: the Linux namespace container or the Windows AppContainer, measured here).
 * Everywhere else the program runs with the network whatever its setting says, so it is counted as a way out
 * (SEC5). `declared` says whether the settings themselves admit it.
 */
function serverIsNetworked(server: McpServerConfig, facts: TrifectaFacts): { networked: boolean; declared: boolean } {
  const declared = server.transport.kind === 'http' || server.transport.network === 'unrestricted';
  if (declared) return { networked: true, declared };
  const held = facts.programsHeldOffline === true && server.transport.kind === 'stdio' && server.transport.runUncontained !== true;
  return { networked: !held, declared };
}

/**
 * The tools of a connection through which this bot could change something there: an operation that is not a
 * plain read, statements that change a database, or adding lines to a file. Empty when it has none.
 */
function connectorWriteTools(connector: ConnectorConfig, tools: ReadonlySet<string>): string[] {
  if (connector.kind === 'database') return connector.allowWrites && tools.has(connectorToolName(connector.id, DB_TOOL_EXECUTE)) ? [DB_TOOL_EXECUTE] : [];
  if (connector.kind === 'google-sheets') return connector.allowChanges ? SHEETS_CHANGE_TOOLS.filter((tool) => tools.has(connectorToolName(connector.id, tool))) : [];
  // Nothing in the books can be changed through this app; every request is held to that (main/broker/quickbooksGuard.ts).
  if (connector.kind === 'quickbooks') return [];
  if (connector.kind === 'files') return filesAllowAppend(connector) && tools.has(connectorToolName(connector.id, FILES_TOOL_APPEND)) ? [FILES_TOOL_APPEND] : [];
  // A smart home in the owner's own network sends nothing to anybody, and what could do harm there asks at every
  // level (./homeAssistant). The mark alone does not say where the home is: at an address on the internet, the name
  // of a colour or of a device is a way out like any other.
  if (connector.preset === 'home-assistant' && homeStaysInside(connector)) return [];
  return connector.operations.filter((operation) => operationAccess(operation) === 'write' && tools.has(connectorToolName(connector.id, operation.name))).map((operation) => operation.name);
}

/** Whether this bot may work lights or music of a home that is not in the owner's own network: from "Trusted" on that runs without asking. */
function worksHomeOutside(connector: ConnectorConfig, tools: ReadonlySet<string>): boolean {
  if (connector.kind !== 'http-api' || connector.preset !== 'home-assistant') return false;
  const unasked = new Set(connectorWriteTools(connector, tools));
  return connector.operations.some((operation) => unasked.has(operation.name) && homeActionClass(connector, operation) === 'home-control');
}

/** The platforms on which this bot answers people AND may use tools for them. */
function platformsWithTools(settings: Settings, botId: string): string[] {
  return PLATFORMS.filter(({ key }) => {
    const platform = settings.integrations[key];
    return platform.enabled && platform.allowTools && (platform.botId ?? DEFAULT_BOT_ID) === botId;
  }).map(({ name }) => name);
}

/** What one bot holds by itself, without the bots it may hand work to. */
function ownSources(settings: Settings, bot: BotDefinition, facts: TrifectaFacts): TrifectaSource[] {
  // A bot that only talks is offered no tool whatever its list says, so it holds nothing.
  if (bot.chatOnly) return [];
  const out: TrifectaSource[] = [];
  const add = (leg: TrifectaLeg, what: string): void => {
    out.push({ leg, botId: bot.id, what });
  };
  const tools = new Set(bot.tools);
  const has = (names: readonly string[]): boolean => names.some((name) => tools.has(name));
  const online = bot.network.mode !== 'off';
  const browser = bot.tools.some(isBrowserTool);
  const mail = mailAccessFor(settings, bot.id);
  const writable = mailboxesFor(settings, bot.id, 'calendar-write');
  // What the bot's level runs without asking (main/approvals/rules.ts). Below "Trusted" each of these asks, so
  // the owner sees every use and it is not counted.
  const trusted = levelAtLeast(bot.preset, 'trusted');
  const full = levelAtLeast(bot.preset, 'full');

  // ----- Readers of content written by strangers -----
  // The web tools are not offered at all while the bot's internet access is off.
  if (online && tools.has('web_fetch')) add('untrusted-content', 'reads web pages');
  if (online && tools.has('web_search')) add('untrusted-content', 'reads web search results');
  if (online && tools.has('watch_page')) add('untrusted-content', 'watches a web page');
  if (browser) add('untrusted-content', 'reads pages in the browser');
  if (tools.has('research')) add('untrusted-content', 'researches on the web');
  if (mail.read && has(MAIL_READ_TOOLS)) add('untrusted-content', 'reads mail that anyone can send');
  if (mail.calendar !== 'none' && has(CALENDAR_READ_TOOLS)) add('untrusted-content', 'reads calendar entries, which other people can write');
  if (mail.contacts === 'read' && tools.has('contacts_search')) add('untrusted-content', 'reads contacts, which can hold what other people wrote');
  if (tools.has('run_engine') && Object.values(settings.engines.entries).some((entry) => entry?.enabled === true)) {
    add('untrusted-content', 'reads what another coding program reports');
  }
  const desktop = tools.has('desktop_look') && settings.desktop.enabled && settings.desktop.apps.some((app) => app.access !== 'off');
  if (desktop) add('untrusted-content', 'reads what is on screen in other apps');

  // Add-on servers: a server counts when it is switched on, offers something, and the bot has one of its tools.
  const addOnTools = bot.tools.flatMap((name) => {
    const parsed = mcpOfTool(name);
    const server = parsed === null ? undefined : settings.mcp.servers.find((entry) => entry.id === parsed.serverId);
    return parsed !== null && server !== undefined && server.enabled && server.toolAllowlist.length > 0 ? [{ server, name }] : [];
  });
  const addOnServers = [...new Map(addOnTools.map(({ server }) => [server.id, server])).values()];
  for (const server of addOnServers) add('untrusted-content', `reads what the add-on "${server.label}" returns`);

  // A form writes what anyone typed into it straight into a sheet, and a shared one is written by several people.
  for (const connector of connectorsForBot(settings.connectors, bot.tools)) {
    // Customers type their own names and notes in a web shop or on a payment page, and suppliers' bills are read in by machine.
    if (connector.kind === 'google-sheets' || connector.kind === 'quickbooks') add('untrusted-content', `reads what others can write in "${connector.name}"`);
  }

  const platforms = platformsWithTools(settings, bot.id);
  for (const platform of platforms) add('untrusted-content', `reads messages from people on ${platform}`);

  // ----- The owner's private data -----
  if (mail.read && has(MAIL_READ_TOOLS)) add('private-data', 'reads your mail');
  if (mail.calendar !== 'none' && has(CALENDAR_TOOLS)) add('private-data', 'reads your calendar');
  if (mail.contacts === 'read' && tools.has('contacts_search')) add('private-data', 'looks people up in your contacts');
  for (const connector of connectorsForBot(settings.connectors, bot.tools)) add('private-data', `uses your connection "${connector.name}"`);
  if (bot.memoryScope !== 'none' && has(MEMORY_TOOLS)) add('private-data', 'reads what it was told to remember');
  if (has(FILE_READ_TOOLS)) add('private-data', bot.extraFolders.length > 0 ? 'reads files in its folder and the extra folders' : 'reads files in its folder');
  if (desktop) add('private-data', 'sees your other apps');

  // ----- Ways out the owner does not see each use of -----
  // A Git command that runs outside the Windows container (where Git cannot start inside it) can use the
  // internet whatever the bot's network setting says. It is not counted here, because it is not a way out the
  // owner does not see by default: each such command is put to them, or goes by a rule learned from their own
  // answers, and with nobody present only where they switched that on. It stands where an approved send and a
  // learned mail rule stand. A push by rule is held to more: it asks as soon as the conversation it belongs to
  // has read other people's words (main/approvals/learnedGate.ts), and so does every run of a task a bot set up in
  // such a conversation. What gets past that is a note or a file a bot left for itself earlier (SECURITY.md).
  if (online && tools.has('web_fetch')) add('outbound', 'opens web addresses of its own choosing');
  if (online && tools.has('watch_page')) add('outbound', 'opens web addresses of its own choosing');
  if (online && browser) add('outbound', 'opens and fills in pages in the browser');
  if (online && tools.has('run_command')) add('outbound', 'runs commands that can use the internet');
  // The words of a search go to the search service. Below "Trusted" the owner is asked about a search.
  if (trusted && online && has(['web_search', 'research'])) add('outbound', 'searches the web with words of its own choosing, without asking');
  if (tools.has('mail_send')) {
    for (const rule of settings.mail.sendRules) {
      if (!rule.enabled || rule.botId !== bot.id) continue;
      const mailbox = settings.mail.mailboxes.find((entry) => entry.id === rule.mailboxId);
      if (mailbox === undefined || !mailbox.enabled || !mailbox.features.send) continue;
      if (mailbox.grants.find((grant) => grant.botId === bot.id)?.send !== true) continue;
      add('outbound', `sends mail from "${mailbox.label}" without asking, under a standing rule`);
    }
  }
  for (const server of addOnServers) {
    const { networked, declared } = serverIsNetworked(server, facts);
    // A program that is held offline on this computer has no way out, whatever is sent to it.
    if (!networked) continue;
    // Tools the owner marked as changing nothing run without asking; on a server that reaches the internet
    // their arguments are a way out all the same. Matched by the start of the registered name, so a name the
    // service had to lengthen to tell two tools apart still counts.
    const marked = server.readOnlyTools.map((tool) => mcpToolName(server.id, tool));
    // At "Trusted" and above every tool of an add-on runs without asking, marked or not.
    const unasked = trusted || addOnTools.some((entry) => entry.server.id === server.id && marked.some((name) => entry.name.startsWith(name)));
    if (unasked && declared) add('outbound', `calls the online add-on "${server.label}" without asking`);
    else if (unasked) add('outbound', `calls the add-on program "${server.label}" without asking, and nothing on this computer keeps that program off the internet`);
  }
  for (const platform of platforms) add('outbound', `answers people on ${platform} with tools`);
  if (levelAtLeast(bot.preset, 'ask')) {
    // Rows go where everybody the spreadsheet is shared with can read them. The owner ticked this one by one.
    for (const connector of connectorsForBot(settings.connectors, bot.tools)) {
      if (connector.kind !== 'google-sheets' || !connectorWriteTools(connector, tools).includes(SHEETS_TOOL_ADD_ROWS)) continue;
      for (const sheet of connector.spreadsheets) {
        if (sheet.addRowsUnasked === true) add('outbound', `adds rows to the spreadsheet ${nameInQuotes(sheet.name)} without asking, because you ticked that for this spreadsheet`);
      }
    }
  }
  if (trusted) {
    for (const connector of connectorsForBot(settings.connectors, bot.tools)) {
      if (worksHomeOutside(connector, tools)) add('outbound', `changes things through your connection "${connector.name}" without asking`);
    }
    // Nobody can be invited there, but the owner picks the calendar from a list, and one that others see too shows
    // them whatever is written into it.
    if (has(CALENDAR_WRITE_TOOLS)) {
      for (const mailbox of writable) if (davCalendars(mailbox).some((calendar) => calendar.readOnly !== true)) add('outbound', `writes to the calendar of "${mailbox.label}" without asking, and others may see that calendar`);
    }
  }
  if (full) {
    // "Full auto" runs these without asking, so each is a way out the owner no longer sees every use of.
    for (const connector of connectorsForBot(settings.connectors, bot.tools)) {
      if (connectorWriteTools(connector, tools).length === 0) continue;
      add('outbound', connector.kind === 'database' ? `changes the database "${connector.name}" without asking` : `changes things through your connection "${connector.name}" without asking`);
    }
    if (tools.has('run_engine') && Object.values(settings.engines.entries).some((entry) => entry?.enabled === true)) add('outbound', 'starts a coding program without asking, and that program uses the internet by itself');
    if (tools.has('desktop_act') && settings.desktop.enabled && settings.desktop.apps.some((app) => app.access === 'interact')) add('outbound', 'clicks and types in your other apps without asking');
    if (writable.some((mailbox) => mailbox.provider !== 'imap') && has(CALENDAR_WRITE_TOOLS)) add('outbound', 'invites people to calendar entries without asking');
  }

  // The same reason twice (two tools, one meaning) is said once.
  return out.filter((source, index) => out.findIndex((other) => other.leg === source.leg && other.what === source.what) === index);
}

/**
 * The bots whose reach counts as this bot's: itself first, then every bot it
 * may hand work to, and theirs. Each bot is visited once, so a ring of bots
 * handing work to each other ends.
 *
 * A group conversation is a second configured path between bots: every
 * member is given what the others said, and a member that names another
 * makes it run. So the members of a group a bot is in are within its reach
 * as well, whatever tools they have (SEC5).
 */
function reachOf(settings: Settings, botId: string): BotDefinition[] {
  const byId = new Map(settings.bots.map((bot) => [bot.id, bot]));
  const root = byId.get(botId);
  if (root === undefined) return [];
  const seen = new Set<string>([root.id]);
  const order: BotDefinition[] = [root];
  let frontier: BotDefinition[] = [root];
  for (let depth = 0; depth < MAX_DELEGATION_DEPTH && frontier.length > 0; depth += 1) {
    const next: BotDefinition[] = [];
    const visit = (id: string): void => {
      const target = byId.get(id);
      if (target === undefined || seen.has(target.id)) return;
      seen.add(target.id);
      order.push(target);
      next.push(target);
    };
    for (const bot of frontier) {
      for (const group of settings.groups) if (group.members.includes(bot.id)) for (const id of group.members) visit(id);
      // Handing work on needs one of the two tools for it; a bot that only talks has neither.
      if (bot.chatOnly || !bot.tools.some((name) => HAND_OVER_TOOLS.includes(name))) continue;
      for (const id of bot.delegateTo) visit(id);
    }
    frontier = next;
  }
  return order;
}

interface Combined {
  reach: BotDefinition[];
  sources: TrifectaSource[];
  risky: boolean;
}

function combine(settings: Settings, botId: string, own: Map<string, TrifectaSource[]>, facts: TrifectaFacts): Combined {
  const reach = reachOf(settings, botId);
  const sources = reach.flatMap((bot) => {
    let found = own.get(bot.id);
    if (found === undefined) {
      found = ownSources(settings, bot, facts);
      own.set(bot.id, found);
    }
    return found;
  });
  return { reach, sources, risky: TRIFECTA_LEGS.every((leg) => sources.some((source) => source.leg === leg)) };
}

export function assessTrifecta(settings: Settings, botId: string, facts: TrifectaFacts = {}): TrifectaAssessment {
  const bot = settings.bots.find((entry) => entry.id === botId);
  const own = new Map<string, TrifectaSource[]>();
  const mine = combine(settings, botId, own, facts);
  const names = new Map(settings.bots.map((entry) => [entry.id, entry.name]));
  const legs: Record<TrifectaLeg, string[]> = { 'untrusted-content': [], 'private-data': [], outbound: [] };
  for (const source of mine.sources) {
    // What another bot holds is said with that bot's name, so the owner knows where to look.
    const line = source.botId === botId ? source.what : `${names.get(source.botId) ?? source.botId}: ${source.what}`;
    if (!legs[source.leg].includes(line)) legs[source.leg].push(line);
  }
  const overridden = bot?.allowRiskyCombination === true;
  // A bot is also held back while another bot that may hand it work holds all three without the owner's yes:
  // otherwise the combination would simply run in the second bot.
  const heldBy: string[] = [];
  if (bot !== undefined) {
    for (const other of settings.bots) {
      if (other.allowRiskyCombination) continue;
      const theirs = other.id === botId ? mine : combine(settings, other.id, own, facts);
      if (theirs.risky && theirs.reach.some((entry) => entry.id === botId)) heldBy.push(other.id);
    }
  }
  return {
    botId,
    legs,
    sources: mine.sources,
    through: mine.reach.filter((entry) => entry.id !== botId).map((entry) => entry.id),
    risky: mine.risky,
    overridden,
    heldBy,
    gated: heldBy.length > 0,
  };
}

export function trifectaGate(settings: Settings, botId: string, facts: TrifectaFacts = {}): TrifectaGate {
  return assessTrifecta(settings, botId, facts).gated ? FULL_TRIFECTA_GATE : NO_TRIFECTA_GATE;
}
