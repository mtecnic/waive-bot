import { z } from 'zod';
import type { AddressLine, ChatLine, DoAgain, PlaceOffer, Shown, StartLine } from '../../shared/backup';
import { DoAgain as DoAgainSchema, SHOWN_LINE, SHOWN_NAME, SHOWN_NAMES } from '../../shared/backup';
import { ENGINE_LABELS, EngineId } from '../../shared/engines';
import { MAIL_PRESETS } from '../../shared/mailPresets';
import { clip, withoutHidden } from '../../shared/plainText';
import { PluginManifest } from '../../shared/plugins';
import { PRESETS } from '../../shared/presets';
import type { Settings } from '../../shared/settings';
import type { Manifest } from './content';

/**
 * What the owner is shown of a backup before anything changes. Whoever knows
 * the password can write a backup by hand, so every text in it is somebody
 * else's: the page says its own sentences, and what comes from the file is a
 * name, a path, an address or a command line in them, cut to a length, on
 * one line, without characters that do not show or turn the reading
 * direction round, and limited in number.
 */

/** How many rows of one list are shown. */
const ROWS = 50;
/** How many places are offered. Each is something the owner says yes to, so there may be more of them. */
const PLACES = 200;

const NOTHING_LEFT = '(a name that cannot be shown)';

/** A text from the file as a name: one line, only what can be seen, and no longer than `max`. */
export function shownName(text: string, max = SHOWN_NAME): string {
  const line = withoutHidden(text).replace(/\s+/g, ' ').trim();
  if (line === '') return NOTHING_LEFT;
  return line.length <= max ? line : `${clip(line, max - 1).trimEnd()}\u2026`;
}

/** The same for a path, an address or a command line. */
export const shownLine = (text: string): string => shownName(text, SHOWN_LINE);

const firstOf = <T>(rows: T[], max: number): Shown<T> => ({ rows: rows.slice(0, max), more: Math.max(0, rows.length - max) });

/** Lines whose names have a place on the PC in them. */
const WITH_A_PLACE: ReadonlySet<DoAgain['what']> = new Set(['bot-folder', 'extra-folder', 'watched-folder', 'database', 'program', 'bot-files', 'files-left-out']);

/** The list of what is to be done again, as it is shown and kept. */
export function shownAgain(items: readonly DoAgain[]): DoAgain[] {
  return items.map(({ what, names, count }) => ({
    what,
    ...(names !== undefined && names.length > 0 ? { names: names.slice(0, SHOWN_NAMES).map((name) => shownName(name, WITH_A_PLACE.has(what) ? SHOWN_LINE : SHOWN_NAME)) } : {}),
    ...(count !== undefined || (names?.length ?? 0) > SHOWN_NAMES ? { count: Math.max(count ?? 0, names?.length ?? 0) } : {}),
  }));
}

/**
 * What a backup may say about itself: these things and no others, by their
 * code. 'named': the maker took them out, so only it knows what they were
 * called. Everything else that is to be done again is worked out here.
 */
const TOLD: ReadonlyMap<string, 'named' | 'bare'> = new Map([
  ['permissions', 'bare'],
  ['trusted-folders', 'bare'],
  ['browser', 'bare'],
  ['devices', 'bare'],
  ['mail-rules', 'named'],
  ['sheet-ticks', 'named'],
  ['risk', 'named'],
  ['uncontained', 'named'],
  ['sites', 'named'],
]);

export function toldAgain(items: Manifest['again']): DoAgain[] {
  return shownAgain(
    items.flatMap(({ what, names, count }) => {
      const code = DoAgainSchema.shape.what.safeParse(what);
      const kind = TOLD.get(what);
      if (!code.success || kind === undefined) return [];
      return [kind === 'named' ? { what: code.data, ...(names !== undefined ? { names } : {}), ...(count !== undefined ? { count } : {}) } : { what: code.data }];
    }),
  );
}

export function shownPlaces(offers: readonly PlaceOffer[]): Shown<PlaceOffer> {
  return firstOf(
    offers.map((offer) => ({ ...offer, owner: shownName(offer.owner), was: shownLine(offer.was), ...(offer.here !== undefined ? { here: shownLine(offer.here) } : {}) })),
    PLACES,
  );
}

/** A command line with each part that has a space in it in quotes, so that what is one part looks like one. */
function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map((part) => (/^[^\s"]+$/.test(part) ? part : JSON.stringify(part))).join(' ');
}

/** Where an address really leads: without a name and password in front of the host, which could be made to look like one. */
function plainAddress(address: string): string {
  try {
    const url = new URL(address);
    return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return address;
  }
}

const PackageRecord = z.object({ name: z.string(), manifest: PluginManifest });

/** Every add-on server, package and coding program the backup knows, on or off. `installed`: the list of packages from the backup, if there is one. */
export function startsIn(settings: Settings, installed: unknown): Shown<StartLine> {
  const list = typeof installed === 'object' && installed !== null && 'plugins' in installed && Array.isArray(installed.plugins) ? (installed.plugins as unknown[]) : [];
  const packages = list.flatMap((entry) => {
    const parsed = PackageRecord.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  const lineOf = (server: { command: string; args: readonly string[] } | { url: string }): string => ('url' in server ? plainAddress(server.url) : commandLine(server.command, server.args));
  const rows: StartLine[] = [
    ...settings.mcp.servers
      // The entry of a package is written anew from the package, so it is the package that says what is started.
      .filter((server) => server.pluginName === undefined || !packages.some((entry) => entry.name === server.pluginName))
      .map((server): StartLine => ({ what: 'server', name: server.label, line: lineOf(server.transport) })),
    ...packages.map((entry): StartLine => ({ what: 'package', name: entry.name, line: lineOf(entry.manifest.server) })),
    ...EngineId.options.flatMap((id): StartLine[] => {
      const entry = settings.engines.entries[id];
      if (entry === undefined || (!entry.enabled && entry.command === undefined && entry.extraArgs.length === 0)) return [];
      return [{ what: 'engine', name: ENGINE_LABELS[id], ...(entry.command !== undefined || entry.extraArgs.length > 0 ? { line: commandLine(entry.command ?? id, entry.extraArgs) } : {}) }];
    }),
    ...(settings.agent.executionBackend === 'docker' && settings.agent.dockerImage !== undefined ? [{ what: 'docker', name: settings.agent.dockerImage } as const] : []),
  ];
  return firstOf(
    rows.map((row) => ({ ...row, name: shownName(row.name), ...(row.line !== undefined ? { line: shownLine(row.line) } : {}) })),
    ROWS,
  );
}

const originOf = (address: string): string | null => {
  try {
    return new URL(address).origin.toLowerCase();
  } catch {
    return null;
  }
};
const KNOWN_SERVICES: ReadonlySet<string | null> = new Set(PRESETS.filter((preset) => preset.baseUrl !== '').map((preset) => originOf(preset.baseUrl)));
const KNOWN_MAIL: ReadonlySet<string> = new Set(MAIL_PRESETS.flatMap((preset) => [preset.imap.host, preset.smtp.host]));

/** The addresses the app connects to by itself as soon as it starts, without those of the services it knows. */
export function addressesIn(settings: Settings): Shown<AddressLine> {
  const rows: AddressLine[] = [
    ...settings.providers
      .filter((provider) => provider.managed !== true && !KNOWN_SERVICES.has(originOf(provider.baseUrl)))
      .map((provider): AddressLine => ({ what: 'model', name: provider.label, address: plainAddress(provider.baseUrl) })),
    ...settings.mail.mailboxes.flatMap((mailbox) => {
      const hosts = mailbox.imap === undefined ? [] : [...new Set([mailbox.imap.host, mailbox.imap.smtpHost])].filter((host) => !KNOWN_MAIL.has(host.toLowerCase()));
      return hosts.map((host): AddressLine => ({ what: 'mail', name: mailbox.address, address: host }));
    }),
  ];
  return firstOf(
    rows.map((row) => ({ ...row, name: shownName(row.name), address: shownLine(row.address) })),
    ROWS,
  );
}

/** The messaging bots, and who could write to them: above all the account that would count as the owner. */
export function chatsIn(settings: Settings): ChatLine[] {
  const { discord, telegram, slack } = settings.integrations;
  const lines: ChatLine[] = [];
  const add = (platform: ChatLine['platform'], bot: { enabled: boolean; botName?: string | undefined; ownerUserId?: string | undefined }, people: readonly { id: string; name?: string | undefined }[], places: number): void => {
    const { ownerUserId: id } = bot;
    if (!bot.enabled && bot.botName === undefined && id === undefined && people.length === 0) return;
    // Shown whether or not the mark counts already: it does as soon as that account is let in.
    const name = people.find((person) => person.id === id)?.name;
    lines.push({
      platform,
      ...(bot.botName !== undefined ? { bot: shownName(bot.botName) } : {}),
      ...(id !== undefined ? { owner: { id: shownName(id), ...(name !== undefined ? { name: shownName(name) } : {}) } } : {}),
      others: people.filter((person) => person.id !== id).length,
      places,
    });
  };
  add('discord', discord, discord.allowedUserIds.map((id) => ({ id, name: discord.allowedUserNames[id] })), discord.allowedChannelIds.length);
  const senders = (list: readonly { userId: string; name: string }[]): { id: string; name: string }[] => list.map((sender) => ({ id: sender.userId, name: sender.name }));
  add('telegram', telegram, senders(telegram.senders), telegram.chats.length);
  add('slack', slack, senders(slack.senders), slack.channels.length);
  return lines;
}
