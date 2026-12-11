import { readdir, readFile, stat } from 'node:fs/promises';
import type { FlowEachSource } from '../../shared/flows';
import type { SandboxPolicy } from '../../shared/sandbox';
import { createWorkspaceAccess } from '../workspace/paths';

/**
 * Where a fan-out step's items come from. A file or a folder is found
 * through the bot's own rules, the same resolver its tools use: a path that
 * leaves its folder, follows a link out of it or names a protected place is
 * refused here, before anything is read.
 */
export type ItemsResult = { ok: true; items: string[] } | { ok: false; message: string };

/** A list file larger than this is not read: it is not a list a person wrote. */
export const MAX_LINES_FILE_BYTES = 1024 * 1024;
export const MAX_ITEM_CHARS = 2000;
/** How many folder entries are looked at before giving up, however many are wanted. */
const MAX_FOLDER_ENTRIES = 20_000;

/** One item per line that has something on it. A list marker a bot put in front ("- ", "3. ") is not part of the item. */
export function linesOf(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[-*•]|\d{1,4}[.)])\s+/, '').trim();
    if (line !== '') out.push(line.slice(0, MAX_ITEM_CHARS));
  }
  return out;
}

const tooMany = (found: number, max: number): ItemsResult => ({
  ok: false,
  message: `There are ${found > max ? 'more than ' : ''}${max} items and this step takes at most ${max}. Raise the step's limit or split the list.`,
});

export interface ItemSourceDeps {
  policy(botId: string): Promise<SandboxPolicy | null>;
  /** The result of an earlier step, or undefined when it has none. */
  stepOutput(stepId: string): string | undefined;
}

export async function resolveItems(source: FlowEachSource, botId: string, maxItems: number, deps: ItemSourceDeps): Promise<ItemsResult> {
  const capped = (items: string[]): ItemsResult => {
    if (items.length === 0) return { ok: true, items };
    // Never quietly dropped: a list that is longer than the limit is the owner's to cut or to allow.
    return items.length > maxItems ? tooMany(items.length, maxItems) : { ok: true, items };
  };

  if (source.from === 'list') return capped(source.items.map((item) => item.slice(0, MAX_ITEM_CHARS)));
  if (source.from === 'step') {
    const output = deps.stepOutput(source.stepId);
    if (output === undefined) return { ok: false, message: `The step "${source.stepId}" has no result to take items from.` };
    return capped(linesOf(output));
  }

  const policy = await deps.policy(botId);
  if (policy === null) return { ok: false, message: 'This bot no longer exists.' };
  const access = createWorkspaceAccess(policy);

  if (source.from === 'lines') {
    const where = await access.resolve(source.path, 'read');
    if (!where.ok) return { ok: false, message: `The list file cannot be used: ${where.refusal}` };
    try {
      const info = await stat(where.abs);
      if (!info.isFile()) return { ok: false, message: 'The list file is not a file.' };
      if (info.size > MAX_LINES_FILE_BYTES) return { ok: false, message: 'The list file is too large to use as a list.' };
      return capped(linesOf(await readFile(where.abs, 'utf8')));
    } catch {
      return { ok: false, message: `The list file "${where.rel}" could not be read.` };
    }
  }

  const folder = await access.resolve(source.folder, 'read');
  if (!folder.ok) return { ok: false, message: `The folder cannot be used: ${folder.refusal}` };
  let names: string[];
  try {
    const entries = await readdir(folder.abs, { withFileTypes: true });
    if (entries.length > MAX_FOLDER_ENTRIES) return tooMany(entries.length, maxItems);
    // Hidden files are settings and leftovers, not the owner's documents.
    names = entries.filter((entry) => !entry.name.startsWith('.') && (entry.isFile() || entry.isSymbolicLink())).map((entry) => entry.name);
  } catch {
    return { ok: false, message: `The folder "${folder.rel === '' ? '.' : folder.rel}" could not be read.` };
  }
  const suffixes = (source.suffixes ?? []).map((suffix) => suffix.toLowerCase());
  const wanted = names.filter((name) => suffixes.length === 0 || suffixes.some((suffix) => name.toLowerCase().endsWith(suffix))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const items: string[] = [];
  for (const name of wanted) {
    // Each file goes through the same rules by itself: a link in the folder that points outside it is left out.
    const file = await access.resolve(`${folder.abs}/${name}`, 'read');
    if (!file.ok) continue;
    try {
      if (!(await stat(file.abs)).isFile()) continue;
    } catch {
      continue;
    }
    items.push(file.insideWorkspace ? file.rel : file.abs);
    if (items.length > maxItems) return tooMany(items.length, maxItems);
  }
  return capped(items);
}

/** Whether a path in the bot's folder names something that is there. A path the bot may not read is "not there". */
export async function pathExists(policy: SandboxPolicy | null, path: string): Promise<{ exists: boolean; detail: string }> {
  if (policy === null) return { exists: false, detail: 'This bot no longer exists.' };
  const where = await createWorkspaceAccess(policy).resolve(path, 'read');
  if (!where.ok) return { exists: false, detail: `The path cannot be checked: ${where.refusal}` };
  try {
    await stat(where.abs);
    return { exists: true, detail: '' };
  } catch {
    return { exists: false, detail: `"${where.rel}" is not there.` };
  }
}
