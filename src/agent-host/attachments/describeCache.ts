import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Log } from '../contracts';
import { writeFileAtomic } from '../fsRetry';

/**
 * What the picture model said about a picture, kept so the same page is not
 * paid for twice (a scanned invoice is usually read more than once: when it
 * arrives, when the owner asks about it, when a routine files it).
 *
 * Keyed by the picture's hash and the model that read it: another model
 * gets its own reading. Bounded, oldest out first, in one small file.
 * What is stored is text derived from a file from outside, so it is as
 * private as that file; `forget` and `clear` exist for whoever deletes one.
 */
export const DESCRIPTIONS_MAX = 200;
/** One reading is at most this long in the cache; a longer one is simply not kept. */
export const DESCRIPTION_MAX_CHARS = 40_000;
export const DESCRIPTIONS_FILE = 'descriptions.json';

interface Entry {
  sha256: string;
  model: string;
  text: string;
}

export interface DescribeCache {
  get(sha256: string, model: string): Promise<string | undefined>;
  set(sha256: string, model: string, text: string): Promise<void>;
  /** Drops every reading of one picture. */
  forget(sha256: string): Promise<void>;
  clear(): Promise<void>;
  size(): Promise<number>;
}

function isEntry(value: unknown): value is Entry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v['sha256'] === 'string' && typeof v['model'] === 'string' && typeof v['text'] === 'string';
}

export function createDescribeCache(deps: { dir: string; log: Log; max?: number }): DescribeCache {
  const file = join(deps.dir, DESCRIPTIONS_FILE);
  const max = deps.max ?? DESCRIPTIONS_MAX;
  /** Oldest first; a reading that is used again moves to the end. */
  let entries: Entry[] | null = null;
  let writing: Promise<void> = Promise.resolve();

  const load = async (): Promise<Entry[]> => {
    if (entries !== null) return entries;
    let loaded: Entry[] = [];
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
      const list: unknown = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['entries'] : undefined;
      // A damaged file is an empty cache: everything in it can be made again.
      if (Array.isArray(list)) loaded = (list as unknown[]).filter(isEntry).slice(-max);
    } catch {
      /* no file yet, or not readable */
    }
    entries ??= loaded;
    return entries;
  };

  const save = (): Promise<void> => {
    writing = writing.then(async () => {
      try {
        await mkdir(deps.dir, { recursive: true, mode: 0o700 });
        await writeFileAtomic(file, JSON.stringify({ version: 1, entries: entries ?? [] }), { mode: 0o600 });
      } catch (err) {
        deps.log('picture descriptions could not be saved', err);
      }
    });
    return writing;
  };

  return {
    async get(sha256, model) {
      const list = await load();
      const at = list.findIndex((entry) => entry.sha256 === sha256 && entry.model === model);
      const found = list[at];
      if (found === undefined) return undefined;
      list.splice(at, 1);
      list.push(found);
      return found.text;
    },
    async set(sha256, model, text) {
      if (text === '' || text.length > DESCRIPTION_MAX_CHARS) return;
      const list = await load();
      const at = list.findIndex((entry) => entry.sha256 === sha256 && entry.model === model);
      if (at !== -1) list.splice(at, 1);
      list.push({ sha256, model, text });
      if (list.length > max) list.splice(0, list.length - max);
      await save();
    },
    async forget(sha256) {
      const list = await load();
      const kept = list.filter((entry) => entry.sha256 !== sha256);
      if (kept.length === list.length) return;
      entries = kept;
      await save();
    },
    async clear() {
      await load();
      entries = [];
      await save();
    },
    size: async () => (await load()).length,
  };
}
