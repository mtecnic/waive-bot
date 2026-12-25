import type { DoAgain } from '../../shared/backup';
import { ENGINE_LABELS, EngineId } from '../../shared/engines';
import type { GatewayPlatform } from '../../shared/gateway';
import { Settings } from '../../shared/settings';

/**
 * Every switch and every address in the settings, in one table: what becomes
 * of it when a backup is restored, and why. Whoever knows the password can
 * write a backup by hand, and "All bots are paused" holds the bots, not the
 * programs, connections and people around them. So whatever would start a
 * program, open a connection or let somebody else in without a click of the
 * owner is switched off by every restore, on this PC or another, and the
 * owner is told which of them were on. This table is what does it: a row in
 * `OFF` that is taken out switches nothing off any more.
 *
 * A switch, a choice that can be "off" or an address that the settings get and
 * this table does not name fails a test (test/unit/backup/switches.test.ts),
 * so that somebody has to decide. ARCHITECTURE.md, section 27.7, says the same
 * in words, with the things that have no switch.
 *
 * A field is written with dots; `*` stands for every entry of a list.
 */

/** `undefined`: taken out. */
type Value = boolean | string | readonly never[] | undefined;

export interface OffRow {
  /** The fields, and what each becomes. */
  set: Readonly<Record<string, Value>>;
  why: string;
}

/** Off after every restore, or back at what the app starts out with. */
export const OFF: readonly OffRow[] = [
  { set: { 'background.paused': true }, why: 'No bot is given a turn, no task starts and no reminder is told until the owner presses Resume.' },
  {
    set: { 'mcp.servers.*.enabled': false, 'mcp.servers.*.readOnlyTools': [], 'mcp.servers.*.transport.network': 'off', 'mcp.servers.*.transport.runUncontained': false },
    why: 'An add-on server is a program, or an address, that is started and connected to with the app, paused or not. A tool marked as only reading runs without asking.',
  },
  {
    set: { 'engines.entries.*.enabled': false, 'engines.entries.*.command': undefined, 'engines.entries.*.runUncontained': false, 'engines.requireReview': true },
    why: 'A bot could hand work to it. A file the owner had picked is started to ask for its version as soon as the page with the coding programs is opened, also while the program is off.',
  },
  {
    set: { 'integrations.discord.enabled': false, 'integrations.telegram.enabled': false, 'integrations.slack.enabled': false },
    why: 'A messaging bot connects with the app, paused or not, and lets other people write. With the old PC running, both would answer.',
  },
  {
    set: { 'integrations.discord.approvalsInDm': false, 'integrations.telegram.approvalsInDm': false, 'integrations.discord.allowTools': false, 'integrations.telegram.allowTools': false, 'integrations.slack.allowTools': false },
    why: 'The account the backup calls the owner could answer requests from a chat, and other people could have a bot use its tools there. Connecting the bot again does not bring this back.',
  },
  { set: { 'integrations.signIn.chatgpt.enabled': false }, why: 'The addresses are in the backup: one is opened to sign in, and the sign-in is sent to another.' },
  { set: { 'runtime.enabled': false, 'runtime.autoStart': false }, why: 'The built-in model runner is a program that starts with the app, paused or not.' },
  { set: { 'webhooks.enabled': false }, why: 'Opens a port on this PC through which other programs start tasks.' },
  { set: { 'voice.enabled': false, 'voice.quickEntry.enabled': false }, why: 'What is said into the microphone, and replies read aloud, go to the addresses in the backup. Quick entry takes a key for itself in the whole system.' },
  { set: { 'traces.exportEnabled': false }, why: 'Sends times and names of what bots did to the address in the backup, by itself.' },
  { set: { 'desktop.enabled': false }, why: 'Lets a bot work in other programs.' },
  { set: { 'relay.enabled': false }, why: 'Would connect to a service through which other devices reach this PC. There is none in this version.' },
  { set: { 'browser.allowedHosts': [] }, why: 'Websites a bot opens without asking: a standing yes, already left out when a backup is made.' },
  { set: { 'mail.sendRules.*.enabled': false, 'bots.*.allowRiskyCombination': false }, why: 'A standing yes, already left out when a backup is made.' },
];

/**
 * 'held': nothing uses it while all bots are paused, or while the switch above it is off.
 * 'shown': used as soon as the app starts, and on the page before the owner confirms.
 * 'harmless': starts nothing, connects to nothing the backup names, and lets nobody in.
 */
export interface StaysRow {
  how: 'held' | 'shown' | 'harmless';
  fields: readonly string[];
  why: string;
}

export const STAYS: readonly StaysRow[] = [
  { how: 'shown', fields: ['providers.*.baseUrl', 'providers.*.enabled'], why: 'The app asks each service for its list of models when it starts, with the key from the backup. Nothing is written to a model while bots are paused. An address that is not one of the app\'s own presets is shown.' },
  {
    how: 'shown',
    fields: ['mail.mailboxes.*.enabled', 'mail.mailboxes.*.idle', 'mail.mailboxes.*.imap.host', 'mail.mailboxes.*.imap.smtpHost'],
    why: 'New mail is fetched when the app starts, with the sign-in from the backup, and only read. It starts no task while bots are paused, and is not caught up on later. Nothing is sent without a yes. A server that is not one of the app\'s own presets is shown.',
  },
  {
    how: 'shown',
    fields: ['bots.*.workspaceRoot', 'bots.*.folderToChoose', 'bots.*.extraFolders.*.path', 'connectors.*.file', 'connectors.*.folders.*.path'],
    why: 'Places on the PC. Each is offered on the page and used only when it is ticked there (places.ts).',
  },
  { how: 'harmless', fields: ['runtime.binaryPath', 'runtime.modelPath'], why: 'Left out: the files for the built-in model runner are picked again (places.ts).' },
  { how: 'shown', fields: ['agent.dockerImage'], why: 'Used for a command of a bot only, and each of those asks. At the start the Docker of this PC is asked for its version.' },

  { how: 'held', fields: ['scheduler.enabled', 'background.carryOn', 'flows.*.enabled', 'flows.*.steps.*.check.command', 'delegation.tasksMayDelegate', 'bots.*.lead'], why: 'Tasks, reminders, goals, workflows and carrying on by itself all wait for Resume, and so does waking the PC for one.' },
  { how: 'held', fields: ['bots.*.chatOnly', 'bots.*.review', 'bots.*.extraFolders.*.write', 'bots.*.credentials.*.origin', 'bots.*.network.hosts'], why: 'What a bot may use once it is given a turn. Its level is shown, and its folders are asked for one by one.' },
  {
    how: 'held',
    fields: [
      'connectors.*.enabled',
      'connectors.*.baseUrl',
      'connectors.*.host',
      'connectors.*.tls',
      'connectors.*.tunnel.host',
      'connectors.*.allowedHosts',
      'connectors.*.auth.authorizationUrl',
      'connectors.*.auth.tokenUrl',
      'connectors.*.allowWrites',
      'connectors.*.allowChanges',
      'connectors.*.folders.*.append',
      'connectors.*.operations.*.accessRaised',
    ],
    why: 'Shops, web services, databases, spreadsheets, shared folders and the smart home are reached when a bot uses them, or by a click on their page. A new file in a watched folder starts nothing while bots are paused.',
  },
  { how: 'held', fields: ['search.providers.*.enabled', 'search.providers.*.baseUrl'], why: 'Reached when a bot searches.' },
  {
    how: 'held',
    fields: [
      'mail.mailboxes.*.features.organise',
      'mail.mailboxes.*.features.send',
      'mail.mailboxes.*.features.calendar',
      'mail.mailboxes.*.grants.*.read',
      'mail.mailboxes.*.grants.*.draft',
      'mail.mailboxes.*.grants.*.organise',
      'mail.mailboxes.*.grants.*.send',
      'mail.mailboxes.*.dav.calendarUrl',
      'mail.mailboxes.*.dav.contactsUrl',
      'mail.mailboxes.*.dav.ownPassword',
    ],
    why: 'What bots may do with a mailbox, its calendar and its contacts, which are reached when a bot uses them. Sending asks.',
  },
  { how: 'held', fields: ['mail.sendRules.*.replyInThread', 'mail.sendRules.*.recipientsKnown', 'mail.sendRules.*.recipientsOwnDomain'], why: 'Count only while the rule is on, and it is off.' },
  { how: 'held', fields: ['attachments.visionForScans', 'agent.presummary', 'agent.executionBackend'], why: 'Count for the work of a bot. A command in Docker always asks.' },
  {
    how: 'held',
    fields: [
      'integrations.discord.respondToMentions',
      'integrations.discord.respondToDms',
      'integrations.discord.behaviour.conversations.remember',
      'integrations.telegram.respondInGroups',
      'integrations.telegram.respondToDms',
      'integrations.telegram.behaviour.conversations.remember',
      'integrations.slack.respondToMentions',
      'integrations.slack.respondToDms',
      'integrations.slack.behaviour.conversations.remember',
    ],
    why: 'Count only while the messaging bot is connected, and it is off. The account that would count as the owner is shown.',
  },
  {
    how: 'held',
    fields: ['mcp.servers.*.transport.url', 'mcp.servers.*.transport.command', 'mcp.servers.*.transport.args', 'mcp.servers.*.transport.envAllowlist', 'mcp.servers.*.transport.oauthIssuer', 'mcp.clientMetadataUrl', 'engines.entries.*.extraArgs'],
    why: 'Count only while the server or the coding program is on, and it is off. Its command line or address is shown.',
  },
  { how: 'held', fields: ['integrations.signIn.chatgpt.authUrl', 'integrations.signIn.chatgpt.tokenUrl', 'integrations.signIn.chatgpt.revokeUrl', 'integrations.signIn.chatgpt.apiBaseUrl'], why: 'Count only while this sign-in is on, and it is off.' },
  { how: 'held', fields: ['voice.stt.baseUrl', 'voice.tts.baseUrl', 'voice.readReplies'], why: 'Count only while voice is on, and it is off.' },
  { how: 'held', fields: ['traces.otlpEndpoint', 'relay.features.push', 'relay.features.mailPush', 'relay.features.inboundWebhooks', 'relay.features.remoteApprovals', 'desktop.apps.*.access'], why: 'Count only while the switch above them is on, and it is off.' },

  { how: 'harmless', fields: ['updates.check'], why: 'Asks one fixed address whether there is a newer version.' },
  { how: 'harmless', fields: ['background.startWithSystem', 'background.keepRunning', 'background.preventSleep', 'background.explainedTray'], why: 'Whether the app itself starts with Windows and stays open. Its bots are paused then too.' },
  { how: 'harmless', fields: ['background.notifications.approvals', 'background.notifications.tasks', 'background.notifications.reminders', 'background.notifications.safety'], why: 'What this PC shows to the owner.' },
  {
    how: 'harmless',
    fields: [
      'providers.*.local',
      'providers.*.managed',
      'providers.*.compat.supportsUsageInStreaming',
      'providers.*.compat.supportsDeveloperRole',
      'providers.*.compat.supportsToolChoice',
      'providers.*.compat.parallelToolCalls',
      'providers.*.compat.supportsThinkingKwargs',
      'providers.*.learned.*.thinkBoolean',
    ],
    why: 'How a model service is spoken to.',
  },
  { how: 'harmless', fields: ['approvals.learning.enabled', 'bots.*.learnsTrust', 'bots.*.acceptsGateRisk'], why: 'What was learned and the risks accepted are left out: only the owner\'s own answers on this PC count, from the first one on.' },
  { how: 'harmless', fields: ['mail.mailboxes.*.dav.calendars.*.readOnly', 'mail.mailboxes.*.dav.addressBooks.*.readOnly', 'connectors.*.operations.*.parameters.*.required'], why: 'Facts about a service.' },
  { how: 'harmless', fields: ['browser.keepSignIns', 'browser.ownBrowser.enabled'], why: 'The sign-ins themselves are left out, and there is nothing yet that uses the owner\'s own browser.' },
  { how: 'harmless', fields: ['ui.autoScroll', 'ui.simpleMode', 'onboarding.checklistDismissed', 'agent.thinking', 'agent.localProfile', 'agent.learnedTimeouts', 'traces.enabled'], why: 'How the app looks, asks a model, waits and keeps its own notes on this PC.' },
];

/** Puts `to` at a place written with dots, or takes out what is there, wherever the settings have it. Never makes a place that is not there. */
function put(value: unknown, path: readonly string[], to: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return to;
  if (typeof value !== 'object' || value === null) return value;
  if (key === '*') return Array.isArray(value) ? value.map((entry) => put(entry, rest, to)) : Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, put(entry, rest, to)]));
  if (Array.isArray(value) || !Object.hasOwn(value, key)) return value;
  const { [key]: was, ...others } = value as Record<string, unknown>;
  const now = put(was, rest, to);
  return now === undefined ? others : { ...others, [key]: now };
}

const PLATFORM_NAMES: Readonly<Record<GatewayPlatform, string>> = { discord: 'Discord', telegram: 'Telegram', slack: 'Slack' };

/** The settings with everything in `OFF` off, and which of it was on. Done when a backup is opened, so that nothing in the file has a say in it. */
export function switchOff(settings: Settings): { settings: Settings; again: DoAgain[] } {
  const { integrations, engines, voice } = settings;
  const were = (what: DoAgain['what'], on: boolean): DoAgain[] => (on ? [{ what }] : []);
  const named = (what: DoAgain['what'], names: string[]): DoAgain[] => (names.length > 0 ? [{ what, names, count: names.length }] : []);
  const again: DoAgain[] = [
    ...named('servers', settings.mcp.servers.filter((server) => server.enabled).map((server) => server.label)),
    ...named('engines', EngineId.options.filter((id) => engines.entries[id]?.enabled === true || engines.entries[id]?.command !== undefined).map((id) => ENGINE_LABELS[id])),
    ...named('chat', (['discord', 'telegram', 'slack'] as const).filter((platform) => integrations[platform].enabled).map((platform) => PLATFORM_NAMES[platform])),
    ...were('runner', settings.runtime.enabled),
    ...were('voice', voice.enabled || voice.quickEntry.enabled),
    ...were('webhooks', settings.webhooks.enabled),
    ...were('sign-in', integrations.signIn.chatgpt.enabled),
    ...were('traces', settings.traces.exportEnabled),
    ...were('desktop', settings.desktop.enabled),
    ...were('devices', settings.relay.enabled),
  ];
  let off: unknown = settings;
  for (const row of OFF) for (const [field, to] of Object.entries(row.set)) off = put(off, field.split('.'), to);
  return { settings: Settings.parse(off), again };
}
