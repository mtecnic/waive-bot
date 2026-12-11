import { readdir, stat } from 'node:fs/promises';
import type { ImportSourceKind } from '../../shared/importer';

/**
 * Finding another assistant's setup inside WSL (Linux on Windows).
 *
 * Someone who ran Hermes or OpenClaw under WSL has its folder in the Linux
 * home folder, not in the Windows one. Windows shows the Linux files as a
 * network place of its own: `\\wsl.localhost\<name of the Linux>\home\<user>`
 * (on older Windows `\\wsl$\...`). This looks there, and only there:
 * which Linux installations exist, which home folders each has, and whether
 * one holds `.hermes` or `.openclaw`. Existence only; nothing inside is read.
 *
 * Bounded: a few installations, a few users each, and the whole search is
 * given up after `timeoutMs`, because a network place that does not answer
 * can keep a program waiting for a long time.
 *
 * NOT VERIFIED ON A WINDOWS PC. Whether Node can list `\\wsl.localhost\`
 * itself was not tried; the tests give it a stand-in for the file system.
 * When the search finds nothing the owner can still choose the folder by
 * hand, and a folder under these places is accepted like any other.
 */

/** The newer name first; the older one is the same place on Windows versions that have both. */
export const WSL_ROOTS: readonly string[] = ['\\\\wsl.localhost\\', '\\\\wsl$\\'];
export const WSL_MAX_DISTROS = 10;
export const WSL_MAX_USERS = 20;
export const WSL_TIMEOUT_MS = 4000;

const FOLDER_OF: Readonly<Record<ImportSourceKind, string>> = { hermes: '.hermes', openclaw: '.openclaw' };

export interface WslSetup {
  kind: ImportSourceKind;
  path: string;
  /** The name of the Linux installation, as Windows shows it: "Ubuntu", "Debian". */
  distro: string;
  user: string;
}

export interface WslDeps {
  platform?: NodeJS.Platform;
  listFolder?(path: string): Promise<string[]>;
  isFolder?(path: string): Promise<boolean>;
  timeoutMs?: number;
}

/** A name Windows or Linux could give a folder here: one path part, nothing that climbs or separates. */
// eslint-disable-next-line no-control-regex
const plainName = (name: string): boolean => name !== '' && name !== '.' && name !== '..' && name.length <= 255 && !/[\\/:*?"<>|\u0000-\u001f]/.test(name);

/** Whether a path lies inside a Linux installation's files as Windows shows them. */
export function isWslPath(path: string): boolean {
  return /^\\\\(wsl\.localhost|wsl\$)\\[^\\]+/i.test(path);
}

const realIsFolder = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

async function search(deps: Required<Pick<WslDeps, 'listFolder' | 'isFolder'>>): Promise<WslSetup[]> {
  const found: WslSetup[] = [];
  for (const root of WSL_ROOTS) {
    let distros: string[];
    try {
      distros = (await deps.listFolder(root)).filter(plainName).slice(0, WSL_MAX_DISTROS);
    } catch {
      continue;
    }
    for (const distro of distros) {
      const base = `${root}${distro}`;
      let users: string[];
      try {
        users = (await deps.listFolder(`${base}\\home`)).filter(plainName).slice(0, WSL_MAX_USERS);
      } catch {
        users = [];
      }
      // The administrator's home is not under /home.
      const homes: [string, string][] = [...users.map((user): [string, string] => [user, `${base}\\home\\${user}`]), ['root', `${base}\\root`]];
      for (const [user, home] of homes) {
        for (const kind of ['hermes', 'openclaw'] as const) {
          const path = `${home}\\${FOLDER_OF[kind]}`;
          if (await deps.isFolder(path)) found.push({ kind, path, distro, user });
        }
      }
    }
    // The second root is the same files under an older name: once one of them answered, the other is not asked.
    if (distros.length > 0) break;
  }
  return found;
}

/** Never rejects. Empty on any system but Windows, when there is no WSL, and when the search took too long. */
export async function findWslSetups(deps: WslDeps = {}): Promise<WslSetup[]> {
  if ((deps.platform ?? process.platform) !== 'win32') return [];
  const work = search({ listFolder: deps.listFolder ?? ((path) => readdir(path)), isFolder: deps.isFolder ?? realIsFolder }).catch((): WslSetup[] => []);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<WslSetup[]>((resolve) => {
    timer = setTimeout(() => resolve([]), deps.timeoutMs ?? WSL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
