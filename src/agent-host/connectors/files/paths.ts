import { lstat, realpath } from 'node:fs/promises';
import nodePath from 'node:path';
import type { FilesConnector } from '../../../shared/connectors';
import { isInsidePath } from '../../workspace/paths';

/**
 * Which file a bot means, and whether it may have it.
 *
 * Decided on every call by resolving, never by looking for patterns in the
 * name: the folders the owner listed are resolved by the operating system,
 * the path asked for is folded and joined to one of them, every part of it
 * is looked at, and the place it really leads to is compared with the
 * listed folders and with the bot's denied locations. A name such as
 * `draft..md` or `Q;A.md` is an ordinary name and passes unchanged (X-46);
 * `..` that leaves the folder, a link anywhere on the way and a location
 * the bot's own policy denies do not.
 *
 * What this cannot close is another program swapping a folder for a link
 * between the check and the read; the tools open the resolved path at once
 * to keep that window short. Windows junctions and short names are handled
 * by the same calls but were not exercised on Windows in this build.
 */

export interface SharedFolder {
  /** Position in the connector's list, from 1. */
  n: number;
  /** How the folder is named to a bot: its own last name, made unique. */
  alias: string;
  /** Resolved by the operating system. */
  real: string;
  append: boolean;
}

export type PathRefusal = 'not-shared' | 'outside' | 'link' | 'denied' | 'not-found' | 'unusable';

export type Resolved = { ok: true; abs: string; folder: SharedFolder; shown: string; isFile: boolean; isDirectory: boolean; size: number; mtimeMs: number } | { ok: false; why: PathRefusal };

type PathApi = typeof nodePath.posix;
const apiOf = (platform: NodeJS.Platform): PathApi => (platform === 'win32' ? nodePath.win32 : nodePath.posix);

const MAX_PARTS = 32;

async function realOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/** The bot's denied locations, resolved where they exist and kept as written where they do not (which fails closed). */
export async function deniedRoots(denied: readonly string[] | undefined): Promise<string[]> {
  const out: string[] = [];
  for (const path of denied ?? []) {
    if (path === '') continue;
    out.push(path);
    const real = await realOrNull(path);
    if (real !== null && real !== path) out.push(real);
  }
  return out;
}

/**
 * The connector's folders as they are right now. A folder that is gone,
 * that is not a folder, or that lies inside a denied location is left out:
 * nothing in it can be reached.
 */
export async function sharedFolders(connector: Pick<FilesConnector, 'folders'>, denied: readonly string[], platform: NodeJS.Platform = process.platform): Promise<SharedFolder[]> {
  const api = apiOf(platform);
  const out: SharedFolder[] = [];
  const used = new Set<string>();
  for (const [index, folder] of connector.folders.entries()) {
    if (!api.isAbsolute(folder.path)) continue;
    const real = await realOrNull(folder.path);
    if (real === null) continue;
    const info = await lstat(real).catch(() => null);
    if (info === null || !info.isDirectory()) continue;
    if (denied.some((root) => isInsidePath(real, root, platform))) continue;
    const base = api.basename(real) === '' ? `Folder ${index + 1}` : api.basename(real);
    let alias = base;
    for (let k = 2; used.has(alias.toLowerCase()); k += 1) alias = `${base} (${k})`;
    used.add(alias.toLowerCase());
    out.push({ n: index + 1, alias, real, append: folder.append });
  }
  return out;
}

/** A path inside a shared folder as a bot is shown it: the folder's name, then the way down, with forward slashes. */
export function shownPath(folder: SharedFolder, abs: string, platform: NodeJS.Platform = process.platform): string {
  const api = apiOf(platform);
  const rel = api.relative(folder.real, abs);
  return rel === '' ? folder.alias : `${folder.alias}/${rel.split(api.sep).join('/')}`;
}

/**
 * Resolves what a bot asked for. `input` is `<folder name>/<path inside>`
 * as the list tool shows it, or a full path that lies inside a shared
 * folder; with a single shared folder its name may be left out.
 */
export async function resolveShared(folders: readonly SharedFolder[], input: string, denied: readonly string[], platform: NodeJS.Platform = process.platform): Promise<Resolved> {
  const api = apiOf(platform);
  if (typeof input !== 'string' || input.includes('\0') || input.trim() === '') return { ok: false, why: 'unusable' };
  const asked = input.trim();

  let folder: SharedFolder | undefined;
  let lexical: string;
  if (api.isAbsolute(asked)) {
    lexical = api.resolve(asked);
    folder = folders.find((entry) => isInsidePath(lexical, entry.real, platform));
    if (folder === undefined) {
      // The owner may have listed the folder under another spelling (through a link of their own). What counts is
      // where the path really leads: if that is inside a shared folder, it is used in its resolved form.
      const real = await realOrNull(lexical);
      folder = real === null ? undefined : folders.find((entry) => isInsidePath(real, entry.real, platform));
      if (folder === undefined || real === null) return { ok: false, why: 'not-shared' };
      lexical = real;
    }
  } else {
    const parts = asked.split(platform === 'win32' ? /[\\/]+/ : /\/+/).filter((part) => part !== '');
    const first = parts[0] ?? '';
    folder = folders.find((entry) => entry.alias === first) ?? folders.find((entry) => entry.alias.toLowerCase() === first.toLowerCase());
    let rest = parts.slice(1);
    if (folder === undefined) {
      if (folders.length !== 1) return { ok: false, why: 'not-shared' };
      folder = folders[0];
      rest = parts;
    }
    if (folder === undefined) return { ok: false, why: 'not-shared' };
    lexical = api.resolve(folder.real, ...rest);
    // `..` is folded by now; what matters is where the path ends up.
    if (!isInsidePath(lexical, folder.real, platform)) return { ok: false, why: 'outside' };
  }

  // Every part below the shared folder is looked at: a link anywhere on the way is refused, wherever it points.
  const rel = api.relative(folder.real, lexical);
  const parts = rel === '' ? [] : rel.split(api.sep);
  if (parts.length > MAX_PARTS) return { ok: false, why: 'unusable' };
  let at = folder.real;
  let info = await lstat(at).catch(() => null);
  for (const part of parts) {
    at = api.join(at, part);
    info = await lstat(at).catch(() => null);
    if (info === null) return { ok: false, why: 'not-found' };
    if (info.isSymbolicLink()) return { ok: false, why: 'link' };
  }
  if (info === null) return { ok: false, why: 'not-found' };

  // The operating system has the last word on where this is.
  const real = await realOrNull(lexical);
  if (real === null) return { ok: false, why: 'not-found' };
  if (!isInsidePath(real, folder.real, platform)) return { ok: false, why: 'link' };
  if (denied.some((root) => isInsidePath(real, root, platform))) return { ok: false, why: 'denied' };
  return { ok: true, abs: real, folder, shown: shownPath(folder, real, platform), isFile: info.isFile(), isDirectory: info.isDirectory(), size: info.size, mtimeMs: info.mtimeMs };
}
