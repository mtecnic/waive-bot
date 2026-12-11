import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../fsRetry';

export interface ArchivedPage {
  url: string;
  /** ISO 8601. */
  fetchedAt: string;
  status: number;
  contentType: string;
  /** Absolute path of the stored body. */
  path: string;
}

export interface PageArchive {
  put(page: { url: string; status: number; contentType: string; body: Uint8Array }): Promise<ArchivedPage>;
  /** A stored copy younger than the archive's maximum age, or null. */
  get(url: string): Promise<ArchivedPage | null>;
  prune(): Promise<number>;
}

export interface PageArchiveOptions {
  now?(): Date;
}

interface Meta {
  url: string;
  fetchedAt: string;
  status: number;
  contentType: string;
}

/**
 * Keeps fetched pages under `dir` for at most `maxAgeMs`.
 *
 * A second request for the same page inside a day is often answered with
 * "forbidden" by the site, and the bot then reports a page it read an hour
 * ago as unreachable. The copy that was already fetched is served instead.
 *
 * A page is stored under a hash of its address, never under anything taken
 * from the address itself, so no address can name a file outside `dir`.
 */
export function createPageArchive(dir: string, maxAgeMs: number, options: PageArchiveOptions = {}): PageArchive {
  const now = options.now ?? (() => new Date());
  const keyOf = (url: string): string => createHash('sha256').update(url, 'utf8').digest('hex');
  const metaFile = (key: string): string => join(dir, `${key}.json`);
  const bodyFile = (key: string): string => join(dir, `${key}.body`);

  const readMeta = async (key: string): Promise<Meta | null> => {
    try {
      const raw: unknown = JSON.parse(await readFile(metaFile(key), 'utf8'));
      if (typeof raw !== 'object' || raw === null) return null;
      const m = raw as Partial<Meta>;
      if (typeof m.url !== 'string' || typeof m.fetchedAt !== 'string' || typeof m.status !== 'number' || typeof m.contentType !== 'string') return null;
      return { url: m.url, fetchedAt: m.fetchedAt, status: m.status, contentType: m.contentType };
    } catch {
      return null;
    }
  };

  const fresh = (meta: Meta): boolean => {
    const at = Date.parse(meta.fetchedAt);
    return !Number.isNaN(at) && now().getTime() - at < maxAgeMs;
  };

  return {
    async put(page): Promise<ArchivedPage> {
      const key = keyOf(page.url);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const meta: Meta = { url: page.url, fetchedAt: now().toISOString(), status: page.status, contentType: page.contentType };
      // The body first, then the record that says it is there, each put in place in one step.
      await writeFileAtomic(bodyFile(key), page.body, { mode: 0o600 });
      await writeFileAtomic(metaFile(key), JSON.stringify(meta), { mode: 0o600 });
      return { ...meta, path: bodyFile(key) };
    },

    async get(url): Promise<ArchivedPage | null> {
      const key = keyOf(url);
      const meta = await readMeta(key);
      // The stored address is compared too: two addresses can never be confused by sharing a hash prefix or a file.
      if (meta === null || meta.url !== url || !fresh(meta)) return null;
      return { ...meta, path: bodyFile(key) };
    },

    async prune(): Promise<number> {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return 0;
      }
      let removed = 0;
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const key = name.slice(0, -'.json'.length);
        const meta = await readMeta(key);
        if (meta !== null && fresh(meta)) continue;
        await rm(metaFile(key), { force: true }).catch(() => undefined);
        await rm(bodyFile(key), { force: true }).catch(() => undefined);
        removed += 1;
      }
      return removed;
    },
  };
}
