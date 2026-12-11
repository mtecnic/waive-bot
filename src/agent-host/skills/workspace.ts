import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PROJECT_INSTRUCTIONS_FILE } from './format';

/**
 * What a workspace folder can supply to a bot's prompt, and a digest of
 * exactly that.
 *
 * A folder the owner points a bot at may hold text written by anyone: a
 * cloned project, a shared drive, a download. Two things in it could reach a
 * prompt: its instruction file (AGENTS.md) and skills under `skills/` or
 * `.agents/skills/`. Nothing else is loaded from a folder in this version:
 * no settings, no permission mode, no add-on server, no hook. The project
 * this was ported from loaded hooks, skill folders and a provider list on
 * sight when a folder was opened; an older one read `skills/` straight into
 * the prompt with no question asked.
 *
 * The digest covers the gated files and nothing else, so editing an
 * unrelated file does not ask the owner again, and changing one byte of a
 * gated file does.
 *
 * Used by the agent host (to read) and by the main process (to check what
 * the host says for itself): pure file reading, no state.
 */

/** Folders of a workspace whose skills are gated, in the order they are searched. */
export const WORKSPACE_SKILL_DIRS = ['skills', '.agents/skills'] as const;

/** Bounds on what is read to answer the question. Past them the folder is treated as changed every time, which fails closed. */
export const GATED_MAX_FILES = 400;
export const GATED_MAX_BYTES = 4 * 1024 * 1024;
const GATED_MAX_DEPTH = 6;

export interface GatedFile {
  /** Relative to the workspace, with forward slashes. */
  path: string;
  bytes: Buffer;
  /** A link: `bytes` holds where it points, not content. It is counted in the digest and never read as text. */
  link?: true;
}

export interface GatedFiles {
  /** The workspace as the file system resolves it: the key the trust record is stored under. */
  folder: string;
  files: GatedFile[];
  /** SHA-256, hex, over each path and its bytes in path order. */
  digest: string;
  /** True when the bounds were hit and not everything was read. Never trusted. */
  overflow: boolean;
}

/** The workspace path the trust record is keyed by. Windows paths compare without case. */
export async function trustKey(folder: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(folder);
  } catch {
    real = resolve(folder);
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Reads the gated files of a workspace. Null when the folder brings nothing
 * of the kind, in which case there is nothing to trust and nothing to ask.
 */
export async function readGatedFiles(workspaceRoot: string): Promise<GatedFiles | null> {
  const folder = await trustKey(workspaceRoot);
  const files: GatedFile[] = [];
  let total = 0;
  let overflow = false;

  const add = async (abs: string, rel: string): Promise<void> => {
    if (overflow) return;
    let info;
    try {
      info = await lstat(abs);
    } catch {
      return;
    }
    let bytes: Buffer;
    let link = false;
    if (info.isSymbolicLink()) {
      link = true;
      // Not followed. Where it points is part of what the owner is asked about, so a re-pointed link asks again.
      try {
        bytes = Buffer.from(`link:${await readlink(abs)}`, 'utf8');
      } catch {
        return;
      }
    } else if (info.isFile()) {
      if (files.length >= GATED_MAX_FILES || total + info.size > GATED_MAX_BYTES) {
        overflow = true;
        return;
      }
      try {
        bytes = await readFile(abs);
      } catch {
        return;
      }
    } else {
      return;
    }
    total += bytes.length;
    files.push(link ? { path: rel, bytes, link: true } : { path: rel, bytes });
  };

  const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
    if (overflow || depth > GATED_MAX_DEPTH) return;
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const childAbs = join(abs, entry.name);
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(childAbs, childRel, depth + 1);
      else await add(childAbs, childRel);
    }
  };

  await add(join(folder, PROJECT_INSTRUCTIONS_FILE), PROJECT_INSTRUCTIONS_FILE);
  for (const dir of WORKSPACE_SKILL_DIRS) {
    const abs = join(folder, dir);
    try {
      // A linked skills folder is not walked: its content lives somewhere the digest would not cover.
      if (!(await lstat(abs)).isDirectory()) continue;
    } catch {
      continue;
    }
    await walk(abs, dir, 1);
  }
  if (files.length === 0 && !overflow) return null;

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { folder, files, digest: digestGated(files, overflow), overflow };
}

/** The digest of a set of gated files. Paths and contents are length-prefixed, so two different sets cannot hash alike. */
export function digestGated(files: readonly GatedFile[], overflow = false): string {
  const hash = createHash('sha256');
  hash.update('waivebot-folder-trust-v1\n');
  for (const file of files) {
    const path = Buffer.from(file.path, 'utf8');
    hash.update(`${path.length}:`);
    hash.update(path);
    hash.update(`${file.bytes.length}:`);
    hash.update(file.bytes);
  }
  if (overflow) hash.update('overflow');
  return hash.digest('hex');
}
