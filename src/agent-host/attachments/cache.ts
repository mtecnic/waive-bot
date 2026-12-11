import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExtractionResult } from '../../shared/attachments';
import type { Log } from '../contracts';
import type { DeclaredFile } from './types';
import { writeFileAtomic } from '../fsRetry';

/**
 * Extracted text, kept by the hash of the file it came from, so the same
 * attachment is parsed once however often it is read. The folder is bounded
 * in entries and in bytes; the least recently used entries go first. It
 * holds text from outside files and is as untrusted as they are.
 */

/** Raised when the parser's output for the same bytes would differ (a new reader, a changed shape). */
export const EXTRACT_CACHE_VERSION = 1;
const MAX_ENTRIES = 300;
const MAX_BYTES = 64 * 1024 * 1024;
const PRUNE_EVERY = 20;

/** Outcomes that depend only on the file's bytes. A timeout or a crash may not happen next time and is not kept. */
const STABLE_FAILURES: ReadonlySet<string> = new Set(['blocked-type', 'macro', 'legacy-office', 'bomb', 'malformed', 'encrypted', 'unsupported']);

export function isCacheable(result: ExtractionResult): boolean {
  return result.ok || STABLE_FAILURES.has(result.reason);
}

function extensionOf(name: string): string {
  const match = /\.([A-Za-z0-9]{1,12})$/.exec(name.trim());
  return match?.[1]?.toLowerCase() ?? '';
}

/**
 * The same bytes under another name can read differently (the name is
 * compared with the content, and decides between kinds of text), so what
 * the name claims is part of the key. The name itself is not.
 */
export function cacheKey(sha256: string, declared: DeclaredFile): string {
  const claim = `${EXTRACT_CACHE_VERSION}\n${sha256}\n${extensionOf(declared.name)}\n${(declared.mime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''}`;
  return `${sha256}.${createHash('sha256').update(claim).digest('hex').slice(0, 16)}`;
}

export interface ExtractCache {
  get(sha256: string, declared: DeclaredFile): Promise<ExtractionResult | null>;
  set(sha256: string, declared: DeclaredFile, result: ExtractionResult): Promise<void>;
  /** Forgets everything kept for these files (they were deleted from quarantine). */
  forget(hashes: readonly string[]): Promise<void>;
}

export function createExtractCache(deps: { dir: string; log: Log; maxEntries?: number; maxBytes?: number; pruneEvery?: number }): ExtractCache {
  const dir = join(deps.dir, 'extracted');
  const maxEntries = deps.maxEntries ?? MAX_ENTRIES;
  const maxBytes = deps.maxBytes ?? MAX_BYTES;
  const pruneEvery = deps.pruneEvery ?? PRUNE_EVERY;
  let writes = 0;

  const prune = async (): Promise<void> => {
    const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith('.json'));
    const files: { name: string; size: number; used: number }[] = [];
    for (const name of names) {
      const info = await stat(join(dir, name)).catch(() => null);
      if (info !== null) files.push({ name, size: info.size, used: info.mtimeMs });
    }
    files.sort((a, b) => b.used - a.used);
    let bytes = 0;
    for (const [position, file] of files.entries()) {
      bytes += file.size;
      if (position >= maxEntries || bytes > maxBytes) await unlink(join(dir, file.name)).catch(() => undefined);
    }
  };

  return {
    async get(sha256, declared): Promise<ExtractionResult | null> {
      const path = join(dir, `${cacheKey(sha256, declared)}.json`);
      try {
        const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { ok?: unknown }).ok !== 'boolean') return null;
        // Touched on use, so pruning removes what has not been read for longest.
        const now = new Date();
        void utimes(path, now, now).catch(() => undefined);
        return parsed as ExtractionResult;
      } catch {
        return null;
      }
    },

    async set(sha256, declared, result): Promise<void> {
      if (!isCacheable(result)) return;
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, `${cacheKey(sha256, declared)}.json`);
        await writeFileAtomic(path, JSON.stringify(result), { mode: 0o600 });
        writes += 1;
        if (writes % pruneEvery === 0) await prune();
      } catch (err) {
        // The cache is a convenience: a full disk costs a second parse, not the read.
        deps.log('extracted text could not be kept', err);
      }
    },

    async forget(hashes): Promise<void> {
      if (hashes.length === 0) return;
      const gone = new Set(hashes);
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (gone.has(name.slice(0, 64))) await unlink(join(dir, name)).catch(() => undefined);
      }
    },
  };
}
