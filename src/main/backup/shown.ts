import type { ChatLine, DoAgain, PathHere, PlaceOffer, Shown, StartLine } from '../../shared/backup';
import { DoAgain as DoAgainSchema, SHOWN_LINE, SHOWN_NAME, SHOWN_NAMES } from '../../shared/backup';
import { ENGINE_LABELS, EngineId } from '../../shared/engines';
import { clip, withoutHidden } from '../../shared/plainText';
import type { PluginManifest } from '../../shared/plugins';
import { isLoopbackUrl, PRESETS } from '../../shared/presets';
import type { ProviderConfig, Settings } from '../../shared/settings';
import type { Manifest } from './content';
import { isOfPackage } from './packages';

/**
 * What the owner is shown of a backup before anything changes. Whoever knows
 * the password can write a backup by hand, so every text in it is somebody
 * else's: the page says its own sentences, and what comes from the file is a
 * name, a path, an address or a command line in them, cut to a length, on
 * one line, without characters that do not show or turn the reading
 * direction round, and limited in number. A list that is cut here holds
 * only what a restore leaves off, or what has to be ticked to be used at
 * all. What stays on is never cut from a list (reach.ts).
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

/** Lines that say more than a name: a place on the PC, websites, a level. */
const WITH_MORE: ReadonlySet<DoAgain['what']> = new Set(['levels', 'network', 'variables', 'own-folder', 'bot-folder', 'extra-folder', 'watched-folder', 'database', 'program', 'bot-files', 'files-left-out']);

/** The list of what is to be done again, as it is shown and kept. */
export function shownAgain(items: readonly DoAgain[]): DoAgain[] {
  return items.map(({ what, names, count }) => ({
    what,
    ...(names !== undefined && names.length > 0 ? { names: names.slice(0, SHOWN_NAMES).map((name) => shownName(name, WITH_MORE.has(what) ? SHOWN_LINE : SHOWN_NAME)) } : {}),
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
  const path = <T extends PathHere>(of: T): T => ({ ...of, was: shownLine(of.was), ...(of.here !== undefined ? { here: shownLine(of.here) } : {}), ...(of.leads !== undefined ? { leads: shownLine(of.leads) } : {}) });
  return firstOf(
    offers.map((offer) => ({ ...path(offer), owner: shownName(offer.owner), ...(offer.also !== undefined ? { also: offer.also.map(path) } : {}) })),
    PLACES,
  );
}

/** A command line with each part that has a space in it in quotes, so that what is one part looks like one. */
function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map((part) => (/^[^\s"]+$/.test(part) ? part : JSON.stringify(part))).join(' ');
}

/** Where an address really leads: without a name and password in front of the host, which could be made to look like one. */
export function plainAddress(address: string): string {
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return address;
  }
}

/**
 * Every add-on server, package and coding program the backup knows, on or off. All of them are off afterwards; the
 * Docker image is what stays in use, so it is first. `packages`: what each package says in its own files, or null
 * for one that cannot be read, which the app blocks.
 */
export function startsIn(settings: Settings, packages: ReadonlyMap<string, PluginManifest | null>): Shown<StartLine> {
  const readable = new Set([...packages].flatMap(([name, manifest]) => (manifest === null ? [] : [name])));
  const lineOf = (server: { command: string; args: readonly string[] } | { url: string }): string => ('url' in server ? plainAddress(server.url) : commandLine(server.command, server.args));
  const rows: StartLine[] = [
    ...(settings.agent.executionBackend === 'docker' && settings.agent.dockerImage !== undefined ? [{ what: 'docker', name: settings.agent.dockerImage } as const] : []),
    ...settings.mcp.servers
      // The entry of a package is written anew from the package, so it is the package that says what is started.
      .filter((server) => !isOfPackage(server, readable))
      .map((server): StartLine => ({ what: 'server', name: server.label, line: lineOf(server.transport) })),
    ...[...packages].map(([name, manifest]): StartLine => ({ what: 'package', name, ...(manifest !== null ? { line: lineOf(manifest.server) } : {}) })),
    ...EngineId.options.flatMap((id): StartLine[] => {
      const entry = settings.engines.entries[id];
      if (entry === undefined || (!entry.enabled && entry.command === undefined && entry.extraArgs.length === 0)) return [];
      return [{ what: 'engine', name: ENGINE_LABELS[id], ...(entry.command !== undefined || entry.extraArgs.length > 0 ? { line: commandLine(entry.command ?? id, entry.extraArgs) } : {}) }];
    }),
  ];
  return firstOf(
    rows.map((row) => ({ ...row, name: shownName(row.name), ...(row.line !== undefined ? { line: shownLine(row.line) } : {}) })),
    ROWS,
  );
}

const LOCAL = PRESETS.filter((preset) => preset.kind === 'local' && preset.baseUrl !== '').map(({ id, label, baseUrl }) => ({ id, label, port: new URL(baseUrl).port }));

/** The program a model service on this PC belongs to, by the app's own name for it. The entry's own label is never one: this is about what to install. */
function programOf(provider: ProviderConfig): string | undefined {
  if (!isLoopbackUrl(provider.baseUrl)) return undefined;
  const port = provider.preset === undefined ? new URL(provider.baseUrl).port : LOCAL.find((preset) => preset.id === provider.preset)?.port;
  return LOCAL.find((preset) => preset.port === port)?.label;
}

/** The model services that ran on the other PC: the programs the app knows by name, and how many others there are. */
export function localPrograms(settings: Settings): DoAgain[] {
  const local = settings.providers.filter((provider) => provider.enabled && provider.local && provider.managed !== true).map(programOf);
  const names = [...new Set(local.filter((name) => name !== undefined))];
  const others = local.filter((name) => name === undefined).length;
  return [...(names.length > 0 ? [{ what: 'local-models' as const, names, count: names.length }] : []), ...(others > 0 ? [{ what: 'other-models' as const, count: others }] : [])];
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
