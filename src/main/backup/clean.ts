import { SHOWN_NAMES } from '../../shared/backup';
import type { DoAgain } from '../../shared/backup';
import type { Settings } from '../../shared/settings';
import { sheetTicks, withoutSheetTicks } from '../sheetTicks';

/**
 * What is taken out of the owner's files on their way, so that nothing on the
 * new PC runs without asking because of a yes given on the old one. Done when
 * a backup is made, so that it is not in the file, and once more when one is
 * restored, because a file may have been made by something else.
 *
 * What would start or connect by itself is switched off when a backup is
 * opened, and only then (switches.ts). A bot's level stays: it is a setting,
 * it is shown by name before the owner confirms, and all bots are paused
 * after a restore.
 */

export interface CleanSettings {
  settings: Settings;
  again: DoAgain[];
}

const listed = (what: DoAgain['what'], names: string[]): DoAgain[] => (names.length === 0 ? [] : [{ what, names: names.slice(0, SHOWN_NAMES), count: names.length }]);

/** The settings without any standing yes, and what was taken out, by the names the owner gave things. */
export function cleanSettings(settings: Settings): CleanSettings {
  const nameOf = (botId: string): string => settings.bots.find((bot) => bot.id === botId)?.name ?? botId;
  const addressOf = (mailboxId: string): string => settings.mail.mailboxes.find((mailbox) => mailbox.id === mailboxId)?.address ?? mailboxId;
  const ticks = sheetTicks(settings).map((tick) => {
    const connector = settings.connectors.find((entry) => entry.id === tick.connectorId);
    const sheet = connector?.kind === 'google-sheets' ? connector.spreadsheets.find((entry) => entry.id === tick.spreadsheetId) : undefined;
    return sheet?.name ?? tick.spreadsheetId;
  });
  const again: DoAgain[] = [
    ...listed('mail-rules', settings.mail.sendRules.filter((rule) => rule.enabled).map((rule) => `${nameOf(rule.botId)}: ${addressOf(rule.mailboxId)}`)),
    ...listed('sheet-ticks', ticks),
    ...listed('risk', settings.bots.filter((bot) => bot.allowRiskyCombination || bot.acceptsGateRisk === true).map((bot) => bot.name)),
    ...listed('uncontained', [
      ...settings.mcp.servers.filter((server) => server.transport.kind === 'stdio' && server.transport.runUncontained).map((server) => server.label),
      ...Object.entries(settings.engines.entries).flatMap(([id, entry]) => (entry?.runUncontained === true ? [id] : [])),
    ]),
    ...listed('sites', settings.browser.allowedHosts),
  ];
  return {
    again,
    settings: {
      ...settings,
      bots: settings.bots.map((bot) => {
        const { acceptsGateRisk: _accepted, trustConfirmed: _confirmed, ...rest } = bot;
        return { ...rest, allowRiskyCombination: false };
      }),
      browser: { ...settings.browser, allowedHosts: [] },
      mail: { ...settings.mail, sendRules: settings.mail.sendRules.map((rule) => ({ ...rule, enabled: false })) },
      connectors: settings.connectors.reduce((all, connector) => withoutSheetTicks(all, connector.id), settings).connectors,
      mcp: { ...settings.mcp, servers: settings.mcp.servers.map((server) => (server.transport.kind === 'stdio' ? { ...server, transport: { ...server.transport, runUncontained: false } } : server)) },
      engines: {
        ...settings.engines,
        entries: Object.fromEntries(Object.entries(settings.engines.entries).map(([id, entry]) => [id, entry === undefined ? entry : { ...entry, runUncontained: false }])),
      },
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The files that are changed on the way, by their path in the data folder. */
const EDITS: readonly { file: RegExp; edit: (value: Record<string, unknown>) => Record<string, unknown> }[] = [
  {
    file: /^sessions\/[^/]+\.state\.json$/,
    edit: (state) => {
      // The stored system prompt names folders of the other PC and is made anew.
      const { frozenPrompt: _prompt, controls, ...rest } = state;
      if (!isRecord(controls)) return rest;
      // A level chosen for one conversation was a permission given at that moment, so one that lets anything through
      // becomes "ask". It is not simply dropped: the conversation would then follow its bot, which may do more.
      const { permissionMode, ...kept } = controls;
      if (permissionMode === undefined) return { ...rest, controls };
      return { ...rest, controls: { ...kept, permissionMode: permissionMode === 'locked' ? 'locked' : 'ask' } };
    },
  },
  {
    file: /^fleet\/tasks\.json$/,
    // A result a bot was about to carry on with by itself waits for the owner: the other PC may have carried on with it.
    edit: (file) => ({ ...file, inbox: Array.isArray(file.inbox) ? file.inbox.map((item: unknown) => (isRecord(item) && item.carryOn === 'due' ? { ...item, carryOn: 'held' } : item)) : [] }),
  },
  {
    file: /^results\/(?:state|telegram)\.json$/,
    // Messages waiting to go to the owner: the other PC sends them.
    edit: (file) => ({ ...file, waiting: [], heldBack: null }),
  },
  {
    file: /^plugins\/installed\.json$/,
    // A package that was on would be started, and its entry in the settings switched on again, at the next start.
    edit: (file) => ({ ...file, ...(Array.isArray(file.plugins) ? { plugins: file.plugins.map((item: unknown) => (isRecord(item) && item.state === 'enabled' ? { ...item, state: 'installed' } : item)) } : {}) }),
  },
];

export function isEdited(path: string): boolean {
  return EDITS.some((entry) => entry.file.test(path));
}

/** The file as it goes into a backup, or comes out of one. Null for one that cannot be read, which is left out rather than passed on unread. */
export function cleanFile(path: string, text: string): string | null {
  const rule = EDITS.find((entry) => entry.file.test(path));
  if (rule === undefined) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? `${JSON.stringify(rule.edit(parsed))}\n` : null;
  } catch {
    return null;
  }
}
