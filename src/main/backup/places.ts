import nodePath from 'node:path';
import type { DoAgain, PlaceOffer } from '../../shared/backup';
import type { Settings } from '../../shared/settings';
import { isInsidePath, pathApiFor } from '../policy/protectedPaths';
import { isPlainName } from './names';

/**
 * Places on the other PC that the settings name by their path. None of them
 * is taken over silently: each is shown to the owner before anything
 * changes, with the place that would take its part here. A place under the
 * old home or Documents folder is offered under the new one. Anything else,
 * and whatever the owner does not accept, is chosen again: until then the bot
 * has no folder, the connection does without that folder, and the database or
 * program is switched off.
 */

export interface PcPlaces {
  platform: NodeJS.Platform;
  home: string;
  documents: string;
}

/** Where `path` of the other PC would be on this one, or null when that cannot be worked out. */
export function samePlaceHere(path: string, there: PcPlaces, here: PcPlaces): string | null {
  const from = pathApiFor(there.platform);
  const to = pathApiFor(here.platform);
  if (path.includes('\0') || !from.isAbsolute(path)) return null;
  // Documents first: it usually lies inside the home folder, and on this PC it may lie somewhere else entirely.
  for (const [old, now] of [
    [there.documents, here.documents],
    [there.home, here.home],
  ] as const) {
    // A whole drive as "home" would cover everything on it: then nothing is offered.
    if (old === '' || now === '' || !from.isAbsolute(old) || from.parse(old).root === from.resolve(old) || !isInsidePath(path, old, there.platform)) continue;
    const below = from.relative(from.resolve(old), from.resolve(path));
    if (below === '') return to.resolve(now);
    const parts = below.split(from.sep);
    // A name the other system allows and this one does not has no place here.
    if (here.platform === 'win32' && !isPlainName(parts.join('/'))) return null;
    return to.join(now, ...parts);
  }
  return null;
}

/** A path as either kind of system writes it. */
function isAbsoluteAnywhere(value: string): boolean {
  return nodePath.posix.isAbsolute(value) || /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\)/.test(value);
}

interface Place {
  what: PlaceOffer['what'];
  owner: string;
  /** All of them move together, or none does. */
  paths: readonly string[];
  /** The bot works in the folder every bot has by default, and that one is there already: where it is. */
  standing?: string;
}

/** For each path of the place where it is here, or null: it is taken out and chosen again. */
type Decide = (place: Place) => readonly string[] | null;

/**
 * Goes through every place in the settings, always in the same order, and
 * puts in what `decide` says. The list the owner is shown and the settings
 * that are stored come from this one walk, so they cannot differ.
 */
function rewrite(settings: Settings, standingFolder: (botId: string) => string | null, decide: Decide): Settings {
  const one = (what: Place['what'], owner: string, was: string): string | null => decide({ what, owner, paths: [was] })?.[0] ?? null;

  const bots = settings.bots.map((bot) => {
    const { workspaceRoot, folderToChoose, ...rest } = bot;
    const was = workspaceRoot ?? folderToChoose;
    let folder: { workspaceRoot?: string; folderToChoose?: string } = {};
    if (was !== undefined) {
      const here = one('bot-folder', bot.name, was);
      folder = here === null ? { folderToChoose: was } : { workspaceRoot: here };
    } else {
      const standing = standingFolder(bot.id);
      if (standing !== null && decide({ what: 'bot-folder', owner: bot.name, paths: [standing], standing }) === null) folder = { folderToChoose: standing };
    }
    const extraFolders = bot.extraFolders.flatMap((extra) => {
      const here = one('extra-folder', bot.name, extra.path);
      return here === null ? [] : [{ ...extra, path: here }];
    });
    return { ...rest, ...folder, extraFolders };
  });

  const connectors = settings.connectors.map((connector) => {
    if (connector.kind === 'files') {
      const folders = connector.folders.flatMap((folder) => {
        const here = one('watched-folder', connector.name, folder.path);
        return here === null ? [] : [{ ...folder, path: here }];
      });
      // A connection of this kind has at least one folder. With none left it stays in the list as it was, switched off.
      return folders.length > 0 ? { ...connector, folders } : { ...connector, enabled: false };
    }
    if (connector.kind === 'database' && connector.file !== undefined) {
      const here = one('database', connector.name, connector.file);
      return here === null ? { ...connector, enabled: false } : { ...connector, file: here };
    }
    return connector;
  });

  const servers = settings.mcp.servers.map((server) => {
    // The entry of an installed package is written anew from the package at every start.
    if (server.transport.kind !== 'stdio' || server.pluginName !== undefined) return server;
    const line = [server.transport.command, ...server.transport.args];
    const paths = line.filter(isAbsoluteAnywhere);
    if (paths.length === 0) return server;
    const here = decide({ what: 'program', owner: server.label, paths });
    if (here === null) return { ...server, enabled: false };
    const [command = server.transport.command, ...args] = line.map((part) => (paths.includes(part) ? (here[paths.indexOf(part)] ?? part) : part));
    return { ...server, transport: { ...server.transport, command, args } };
  });

  const entries = Object.fromEntries(
    Object.entries(settings.engines.entries).map(([id, entry]) => {
      if (entry?.command === undefined) return [id, entry];
      const here = one('program', id, entry.command);
      const { command: _was, ...rest } = entry;
      return [id, here === null ? { ...rest, enabled: false } : { ...rest, command: here }];
    }),
  );

  // The built-in model runner is a download for one PC. Files the owner picked for it are picked again.
  const { binaryPath: _binary, modelPath: _model, ...runtime } = settings.runtime;
  return { ...settings, bots, connectors, mcp: { ...settings.mcp, servers }, engines: { ...settings.engines, entries }, runtime };
}

export interface PlaceWorld {
  there: PcPlaces;
  here: PcPlaces;
  exists(path: string): boolean;
  /** Whether a bot may be given this folder at all on this PC. */
  usable(path: string): boolean;
  /** The default folder of a bot on this PC when there are files in it already, else null. */
  standingFolder(botId: string): string | null;
}

/** What the owner is shown: every place, and what would take its part here. */
export function offerPlaces(settings: Settings, world: PlaceWorld): PlaceOffer[] {
  const offers: PlaceOffer[] = [];
  rewrite(settings, (id) => world.standingFolder(id), (place) => {
    const mapped = mapPlace(place, world);
    const here = mapped?.[0];
    offers.push({
      id: `p${offers.length}`,
      what: place.what,
      owner: place.owner,
      was: place.paths[0] ?? '',
      ...(here !== undefined ? { here, ...(world.exists(here) ? { exists: true } : {}) } : {}),
    });
    return place.paths;
  });
  return offers;
}

function mapPlace(place: Place, world: PlaceWorld): string[] | null {
  if (place.standing !== undefined) return [place.standing];
  const mapped = place.paths.map((path) => samePlaceHere(path, world.there, world.here));
  if (!mapped.every((path) => path !== null)) return null;
  if ((place.what === 'bot-folder' || place.what === 'extra-folder') && !mapped.every((path) => world.usable(path))) return null;
  // A program or a database that is not where it would have to be is no offer: there is nothing to start or to open.
  if ((place.what === 'program' || place.what === 'database') && !mapped.every((path) => world.exists(path))) return null;
  return mapped;
}

/** The settings with the accepted places put in and all others taken out, and what is left for the owner to choose again. */
export function applyPlaces(settings: Settings, offers: readonly PlaceOffer[], accept: ReadonlySet<string>, world: PlaceWorld): { settings: Settings; again: DoAgain[] } {
  const open = new Map<PlaceOffer['what'], string[]>();
  let index = 0;
  const changed = rewrite(settings, (id) => world.standingFolder(id), (place) => {
    const offer = offers[index];
    index += 1;
    const was = place.paths[0] ?? '';
    // Only what was shown can be accepted, and it is worked out again: the page names the line and nothing else.
    const mapped = offer !== undefined && offer.what === place.what && offer.was === was && offer.here !== undefined && accept.has(offer.id) ? mapPlace(place, world) : null;
    if (mapped !== null && mapped[0] === offer?.here) return mapped;
    open.set(place.what, [...(open.get(place.what) ?? []), `${place.owner}: ${was}`]);
    return null;
  });
  return { settings: changed, again: [...open].map(([what, names]) => ({ what, names: names.slice(0, 200), count: names.length })) };
}
