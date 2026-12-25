import nodePath from 'node:path';
import type { DoAgain, PathHere, PlaceOffer } from '../../shared/backup';
import type { Settings } from '../../shared/settings';
import { isInsidePath, pathApiFor } from '../policy/protectedPaths';
import { partOf } from './aside';
import { isPlainName } from './names';
import { shownLine, shownName } from './shown';

/**
 * Places on the other PC that the settings name by their path. A backup can
 * be made by hand, so a place in it is only ever offered: as something that
 * is on this PC already, one by one, and none of them is ticked beforehand.
 * A place under the old home or Documents folder is looked for under the new
 * one, and any other, where both PCs have the same system, where it was.
 * What is found there may be a link. The owner is shown where it leads and
 * agrees to that, and a folder or a database file is stored by that name, so a
 * link that is turned elsewhere later changes nothing. A place nothing is ever
 * opened in for a bot (policy/protectedPaths.ts) is not offered.
 *
 * Nothing from the backup is ever put into such a place. What a backup says
 * is a bot's folder may be one other programs start things from, and there is
 * no end to those: so files go into a new folder below the one the app gives
 * bots by default (`NewFolders`), whatever was ticked.
 *
 * Without a tick a bot works in a new folder of its own, a connection does
 * without that folder, and a database is switched off. Every program is off
 * after a restore (switches.ts), and the file of a coding program is always
 * picked again.
 */

export interface PcPlaces {
  platform: NodeJS.Platform;
  home: string;
  documents: string;
}

/** Where `path` of the other PC would be on this one, or null when that cannot be worked out. Says nothing about whether it is there. */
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
  // Another disk, or a program for all users: the same path, where paths are written alike. A path on another
  // computer is not even looked at: looking would have this PC sign in there.
  return there.platform === here.platform && (here.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(path) : !/^\/(?:net|Network)(?:\/|$)/.test(to.resolve(path))) ? to.resolve(path) : null;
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
  changes?: boolean;
  /** The bot works in the folder every bot has by default, which is there already on this PC: `paths` says where. */
  standing?: true;
}

/** For each path of the place where it is here, or null: it is taken out and chosen again. */
type Decide = (place: Place) => readonly string[] | null;

/**
 * Goes through every place in the settings, always in the same order, and
 * puts in what `decide` says. The list the owner is shown and the settings
 * that are stored come from this one walk, so they cannot differ.
 */
function rewrite(settings: Settings, world: PlaceWorld, decide: Decide): Settings {
  const one = (what: Place['what'], owner: string, was: string, changes = false): string | null => decide({ what, owner, paths: [was], ...(changes ? { changes } : {}) })?.[0] ?? null;

  const bots = settings.bots.map((bot) => {
    // A bot without either is given a new folder of its own (prepare.ts).
    const { workspaceRoot, folderToChoose, ...rest } = bot;
    const was = workspaceRoot ?? folderToChoose;
    const usual = world.defaultFolder(bot.id);
    let here: string | null = null;
    if (was !== undefined) here = one('bot-folder', bot.name, was);
    else if (usual !== null && world.kind(usual) === 'folder') here = decide({ what: 'bot-folder', owner: bot.name, paths: [usual], standing: true })?.[0] ?? null;
    const extraFolders = bot.extraFolders.flatMap((extra) => {
      const folder = one('extra-folder', bot.name, extra.path, extra.write);
      return folder === null ? [] : [{ ...extra, path: folder }];
    });
    return { ...rest, ...(here !== null ? { workspaceRoot: here } : {}), extraFolders };
  });

  const connectors = settings.connectors.map((connector) => {
    if (connector.kind === 'files') {
      const folders = connector.folders.flatMap((folder) => {
        const here = one('watched-folder', connector.name, folder.path, folder.append);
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

  // The built-in model runner is a download for one PC. Files the owner picked for it are picked again.
  const { binaryPath: _binary, modelPath: _model, ...runtime } = settings.runtime;
  return { ...settings, bots, connectors, mcp: { ...settings.mcp, servers }, runtime };
}

export interface PlaceWorld {
  there: PcPlaces;
  here: PcPlaces;
  /** What is there on this PC, also through a link. */
  kind(path: string): 'folder' | 'file' | null;
  /** Whether the name is taken by anything at all, a link to nowhere included. */
  taken(path: string): boolean;
  /** Whether a bot may be given this folder at all on this PC. */
  usable(path: string): boolean;
  /** The place a path leads to with every link on the way followed. Null where nothing is opened for a bot, and where it cannot be told. */
  leadsTo(path: string): string | null;
  /** The folder a bot has on this PC when none was chosen for it. Null when there is no such place. */
  defaultFolder(botId: string): string | null;
  /** The folders the bots this PC has now work in, there or not. */
  foldersHere(): readonly string[];
}

/** What the owner is shown: every place, and what is there in its part on this PC. */
export function offerPlaces(settings: Settings, world: PlaceWorld): PlaceOffer[] {
  const offers: PlaceOffer[] = [];
  rewrite(settings, world, (place) => {
    const [first, ...also] = mapPlace(place, world) ?? place.paths.map((was): PathHere => ({ was }));
    offers.push({ id: `p${offers.length}`, what: place.what, owner: place.owner, ...(first ?? { was: '' }), ...(also.length > 0 ? { also } : {}), ...(place.changes === true ? { changes: true } : {}) });
    return place.paths;
  });
  return offers;
}

const A_FOLDER: ReadonlySet<Place['what']> = new Set(['bot-folder', 'extra-folder', 'watched-folder']);

/** What a place is on this PC, path by path, or null when one of them is nothing that can be offered. */
function mapPlace(place: Place, world: PlaceWorld): (PathHere & { here: string })[] | null {
  const out: (PathHere & { here: string })[] = [];
  for (const was of place.paths) {
    const path = place.standing === true ? was : samePlaceHere(was, world.there, world.here);
    if (path === null) return null;
    // What is not there is no offer: nothing is made at a place a backup names.
    const kind = world.kind(path);
    if (kind === null || (A_FOLDER.has(place.what) && kind !== 'folder')) return null;
    const leads = world.leadsTo(path);
    if (leads === null || ((place.what === 'bot-folder' || place.what === 'extra-folder') && !world.usable(leads))) return null;
    // A program is started by the name it has: many are links on purpose, and look at the name they were called by.
    const mapped = place.what === 'program' ? { was, here: path, ...(samePath(leads, path, world.here.platform) ? {} : { leads }) } : { was, here: leads };
    // Shown whole or not offered: with the end cut off it would say something else than what is used.
    if (![mapped.here, leads].every((text) => shownLine(text) === text.replace(/\s+/g, ' ').trim())) return null;
    out.push(mapped);
  }
  return out;
}

const samePath = (a: string, b: string, platform: NodeJS.Platform): boolean => isInsidePath(a, b, platform) && isInsidePath(b, a, platform);

/** Whether a place is still what the owner was shown: the same paths, leading to the same places. */
function asShown(offer: PlaceOffer, mapped: readonly PathHere[]): boolean {
  const shown = [offer, ...(offer.also ?? [])];
  return shown.length === mapped.length && shown.every(({ was, here, leads }, index) => here !== undefined && was === mapped[index]?.was && here === mapped[index].here && leads === mapped[index].leads);
}

/** Every folder these bots work in, or would: the one that was chosen, the one they get without a choice, and those given on top. */
export function foldersOf(bots: Settings['bots'], defaultFolder: (botId: string) => string | null): string[] {
  return bots.flatMap((bot) => [bot.workspaceRoot, defaultFolder(bot.id), ...bot.extraFolders.map(({ path }) => path)].filter((path) => typeof path === 'string'));
}

/** New folders for the bots of one backup, all below the folder bots have by default, whatever the backup says. */
export class NewFolders {
  private readonly given = new Set<string>();

  constructor(
    private readonly world: Pick<PlaceWorld, 'here' | 'taken' | 'usable' | 'defaultFolder' | 'foldersHere'>,
    private readonly madeAt: string,
  ) {}

  /**
   * A folder for this bot whose name nothing has yet, and that was not given out before. Null when there can be none on this PC.
   * `files`: files out of the backup go into it. They are there before the restart, and may stay when the restore is
   * put back, so it is never one that a bot of this PC works in.
   */
  next(botId: string, files = false): string | null {
    const theirs = new Set(files ? this.world.foldersHere().map((path) => path.toLowerCase()) : []);
    const usual = this.world.defaultFolder(botId);
    if (usual === null) return null;
    const { dirname, basename, join } = pathApiFor(this.world.here.platform);
    const name = isPlainName(basename(usual)) ? basename(usual) : 'bot';
    for (let n = 0; n < 1000; n += 1) {
      const path = n === 0 ? join(dirname(usual), name) : join(dirname(usual), `${name} (from the backup of ${this.madeAt.slice(0, 10)})${n === 1 ? '' : ` ${n}`}`);
      if (theirs.has(path.toLowerCase()) || this.given.has(path.toLowerCase()) || this.world.taken(path) || this.world.taken(partOf(path))) continue;
      if (!this.world.usable(path)) return null;
      this.given.add(path.toLowerCase());
      return path;
    }
    return null;
  }
}

/** The settings with the accepted places put in and all others taken out, and what is left for the owner to choose again. Which bots then have no folder is for prepare.ts. */
export function applyPlaces(settings: Settings, offers: readonly PlaceOffer[], accept: ReadonlySet<string>, world: PlaceWorld): { settings: Settings; again: DoAgain[] } {
  const open = new Map<PlaceOffer['what'], string[]>();
  let index = 0;
  const changed = rewrite(settings, world, (place) => {
    const offer = offers[index];
    index += 1;
    const was = place.paths[0] ?? '';
    // Only what was shown can be accepted, and it is worked out again: the page names the line and nothing else.
    const mapped = offer !== undefined && offer.what === place.what && offer.here !== undefined && accept.has(offer.id) ? mapPlace(place, world) : null;
    if (offer !== undefined && mapped !== null && asShown(offer, mapped)) return mapped.map((path) => path.here);
    if (place.what !== 'bot-folder') open.set(place.what, [...(open.get(place.what) ?? []), `${shownName(place.owner)}: ${was}`]);
    return null;
  });
  return { settings: changed, again: [...open].map(([what, names]) => ({ what, names, count: names.length })) };
}
