import { createHash, randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { CURATED_FILES, MEMORY_LIMITS, MemoryPath, MemoryScopeId } from '../../shared/memory';
import type { MemoryEntry, MemoryProposal, MemoryWriteResult } from '../../shared/memory';
import { estimateTextTokens } from '../../providers/tokens';
import type { Log, MemoryProposalInput, MemoryStore } from '../contracts';
import { hasFts5 } from '../storage/sqlite';
import type { SqliteDb } from '../storage/sqlite';
import { localDay } from '../budgets/usageStore';
import { cleanOwnerFacts, factKey, MAX_FACTS, MemoryRefusal, requireFacts } from './facts';
import { createFtsIndex } from './ftsIndex';
import { createInvertedIndex, fileKey } from './invertedIndex';
import type { IndexedFile, MemoryIndex } from './invertedIndex';
import { appChars, appFacts, lineDiff, sliceForPrompt, tidyFacts, withAppended, withAppFacts } from './sections';
import { renameWithRetry, writeFileAtomic } from '../fsRetry';

export interface MemoryStoreOptions {
  /** Opens memory/index.sqlite; throws SqliteUnavailableError when there is no SQLite, and the store then uses the inverted index. */
  openDb?(file: string): SqliteDb;
  now(): Date;
  /** Called after any change to files or proposals. `cleared` names the memory when all of it was deleted. */
  onChange?(cleared?: MemoryScopeId): void;
  log?: Log;
}

/** What the store offers beyond the shared contract, for the host's shutdown and for tests. */
export interface MemoryStoreHandle extends MemoryStore {
  /** Which index answered the last search: FTS5 in SQLite, or the in-memory fallback. */
  indexKind(): 'fts' | 'inverted' | 'not-opened';
  /**
   * Every memory file of every scope as it is on disk now: exactly what the word search looks through. What is
   * there and could not be read at this moment is missing, too; `unread` is given its places (see `wasUnread`).
   */
  snapshot(unread?: Set<string>): Promise<IndexedFile[]>;
  close(): void;
}

/** Version of memory/proposals.json. */
export const PROPOSALS_VERSION = 1;
/** Proposals waiting at once. Beyond this the oldest lapse: a queue nobody reads must not grow without end. */
const MAX_PENDING = 200;
/** A daily log is not capped like curated memory, but it is not a place for unbounded text either. */
const DAILY_CAP_CHARS = 200_000;
const MAX_DAILY_LISTED = 400;
const DEFAULT_SEARCH_LIMIT = 8;
/** How many matches a search returns when asked for `limit`. */
export const searchLimit = (limit: number | undefined): number => Math.max(1, Math.min(50, Math.floor(limit ?? DEFAULT_SEARCH_LIMIT)));
/** A tidy-up aims well under the point where the next one would be offered. */
const TIDY_TARGET_CHARS = Math.floor(MEMORY_LIMITS.consolidateAtChars * 0.75);

const StoredProposal = z.object({
  id: z.string().min(1).max(100),
  scope: MemoryScopeId,
  path: z.enum(CURATED_FILES),
  kind: z.enum(['append', 'consolidate']),
  facts: z.array(z.string().max(2000)).max(2000),
  proposedBy: z.object({ botId: z.string().max(200), sessionId: z.string().max(200), runId: z.string().max(200) }),
  createdAt: z.string().max(40),
});
type StoredProposal = z.infer<typeof StoredProposal>;
const ProposalFile = z.object({ version: z.literal(PROPOSALS_VERSION), proposals: z.array(StoredProposal) });

/** The places `snapshot` could not read: the memory folder itself, the folder of a scope, its daily logs, or one file. */
const ALL_OF_IT = '*';
const DAILY = 'daily';
/** Whether that file may well be there, although `snapshot` did not have it. */
export const wasUnread = (unread: ReadonlySet<string>, scope: string, path: string): boolean =>
  unread.has(ALL_OF_IT) || unread.has(scope) || unread.has(fileKey(scope, path)) || (path.startsWith(`${DAILY}/`) && unread.has(fileKey(scope, DAILY)));
/** Not there, as opposed to there and not to be read right now (in use, no right to it, a drive that does not answer). */
const isAbsent = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(String((err as { code?: unknown } | null)?.code));

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const isCurated = (path: string): path is (typeof CURATED_FILES)[number] => (CURATED_FILES as readonly string[]).includes(path);

interface Cached {
  size: number;
  mtimeMs: number;
  content: string;
  hash: string;
}

/**
 * Markdown memory under `dir` (memory/<scope>/…).
 *
 * One writer: every change to a file or to the review queue goes through
 * this object's queue, one at a time, whether it comes from a bot's tool,
 * a reviewed proposal or the owner's editor. A save from the editor names
 * the version it started from and is refused when the file has moved on, so
 * an open editor never overwrites something newer.
 *
 * A model never writes a curated file (MEMORY.md, USER.md, SOUL.md). It can
 * only propose facts; `apply` after the owner's review is the one path from
 * a proposal to a file. The earlier projects let the model, a pre-summary
 * flush and an end-of-task step write memory directly, and what ended up
 * there was the model's narration and things nobody had checked.
 *
 * Files edited by hand outside the app are picked up before each search by
 * comparing size and modification time.
 */
export function createMemoryStore(dir: string, options: MemoryStoreOptions): MemoryStoreHandle {
  const log: Log = options.log ?? (() => undefined);
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const changed = (cleared?: MemoryScopeId): void => {
    try {
      options.onChange?.(cleared);
    } catch (err) {
      log('memory change listener threw', err);
    }
  };

  /** The folder of a scope. A scope is 'shared' or a bot id; neither can contain a path separator or a dot. */
  const scopeDir = (scope: string): string | null => (MemoryScopeId.safeParse(scope).success ? join(dir, scope) : null);
  const fileOf = (scope: string, path: string): string | null => {
    const base = scopeDir(scope);
    return base !== null && MemoryPath.safeParse(path).success ? join(base, ...path.split('/')) : null;
  };

  const entryOf = (scope: string, path: string, content: string, updatedAt: string): MemoryEntry => ({
    scope,
    path,
    content,
    updatedAt,
    tokenCost: estimateTextTokens(content),
    hash: sha256(content),
    curated: isCurated(path),
  });

  const readEntry = async (scope: string, path: string): Promise<MemoryEntry | null> => {
    const file = fileOf(scope, path);
    if (file === null) return null;
    try {
      const [content, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
      return entryOf(scope, path, content, info.mtime.toISOString());
    } catch {
      return null;
    }
  };

  /** Whole-file replace through a temporary file, so a crash leaves the old file or the new one, never half of either. */
  const writeAtomic = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, content, { mode: 0o600 });
  };

  // -------------------------------------------------------------------------
  // The review queue
  // -------------------------------------------------------------------------

  const proposalsFile = join(dir, 'proposals.json');
  let pending: StoredProposal[] | null = null;

  const loadProposals = async (): Promise<StoredProposal[]> => {
    if (pending !== null) return pending;
    let text: string | null;
    try {
      text = await readFile(proposalsFile, 'utf8');
    } catch {
      text = null;
    }
    if (text === null) return (pending = []);
    let parsed: z.infer<typeof ProposalFile> | null;
    try {
      const result = ProposalFile.safeParse(JSON.parse(text));
      parsed = result.success ? result.data : null;
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      // Damaged, or written by a newer build: set aside, never overwritten. Nothing in it was ever applied.
      const aside = join(dir, `proposals.invalid-${options.now().getTime()}.json`);
      await renameWithRetry(proposalsFile, aside).catch(() => undefined);
      log(`memory proposals file could not be read; set aside as ${aside}`);
      return (pending = []);
    }
    return (pending = parsed.proposals);
  };

  const saveProposals = async (list: StoredProposal[]): Promise<void> => {
    pending = list.length > MAX_PENDING ? list.slice(list.length - MAX_PENDING) : list;
    await writeAtomic(proposalsFile, `${JSON.stringify({ version: PROPOSALS_VERSION, proposals: pending }, null, 2)}\n`);
  };

  /** A proposal as shown for review: its facts and difference worked out against the file as it is now. */
  const present = async (stored: StoredProposal): Promise<MemoryProposal> => {
    const current = (await readEntry(stored.scope, stored.path))?.content ?? '';
    const facts = stored.kind === 'consolidate' ? tidyFacts(appFacts(current), TIDY_TARGET_CHARS) : stored.facts;
    const after = stored.kind === 'consolidate' ? withAppFacts(current, facts) : withAppended(current, facts);
    return { ...stored, facts, diff: lineDiff(current, after) };
  };

  /** Offers a tidy-up of the app's section once it has grown past the threshold. At most one waits per file. */
  const offerTidyUp = async (scope: string, path: (typeof CURATED_FILES)[number], content: string, proposedBy: StoredProposal['proposedBy'], full = false): Promise<void> => {
    if (appFacts(content).length === 0) return;
    if (!full && appChars(content) < MEMORY_LIMITS.consolidateAtChars) return;
    const list = await loadProposals();
    if (list.some((p) => p.kind === 'consolidate' && p.scope === scope && p.path === path)) return;
    const facts = tidyFacts(appFacts(content), TIDY_TARGET_CHARS);
    await saveProposals([...list, { id: `mp-${randomUUID()}`, scope, path, kind: 'consolidate', facts, proposedBy, createdAt: options.now().toISOString() }]);
  };

  // -------------------------------------------------------------------------
  // The index
  // -------------------------------------------------------------------------

  let index: MemoryIndex | null = null;
  let kind: 'fts' | 'inverted' | 'not-opened' = 'not-opened';
  let db: SqliteDb | null = null;
  const cache = new Map<string, Cached>();
  const indexFile = join(dir, 'index.sqlite');
  let closed = false;
  /** Counts the changes to files made here, so that a search does not put into the index what was deleted while it was reading. */
  let changes = 0;

  const useFallback = (why: unknown): MemoryIndex => {
    if (why !== undefined) log('memory search is using the built-in index', why);
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    db = null;
    kind = 'inverted';
    return (index = createInvertedIndex());
  };

  const openIndex = async (): Promise<MemoryIndex> => {
    if (index !== null) return index;
    if (options.openDb === undefined) return useFallback(undefined);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // Meanwhile another search may have opened it. A second handle would stay open: nobody knows of it.
      if (index !== null) return index;
      // A search that was still under way when the store was closed: answered without the file.
      if (closed) return createInvertedIndex();
      db = options.openDb(indexFile);
      if (!hasFts5(db)) return useFallback(new Error('This SQLite has no full-text search.'));
      index = createFtsIndex(db);
      kind = 'fts';
      return index;
    } catch (err) {
      return useFallback(err);
    }
  };

  const scopesOnDisk = async (unread?: Set<string>): Promise<string[]> => {
    try {
      const names = await readdir(dir, { withFileTypes: true });
      return names.filter((entry) => entry.isDirectory() && MemoryScopeId.safeParse(entry.name).success).map((entry) => entry.name);
    } catch (err) {
      if (!isAbsent(err)) unread?.add(ALL_OF_IT);
      return [];
    }
  };

  const pathsOf = async (scope: string, unread?: Set<string>): Promise<string[]> => {
    const base = scopeDir(scope);
    if (base === null) return [];
    const paths: string[] = [...CURATED_FILES];
    try {
      const daily = (await readdir(join(base, DAILY))).filter((name) => MemoryPath.safeParse(`daily/${name}`).success);
      daily.sort().reverse();
      for (const name of daily.slice(0, MAX_DAILY_LISTED)) paths.push(`daily/${name}`);
    } catch (err) {
      // Mostly: no daily log yet.
      if (!isAbsent(err)) unread?.add(fileKey(scope, DAILY));
    }
    return paths;
  };

  /**
   * Every memory file as it is on disk now. A file whose size and
   * modification time are unchanged is taken from the cache; anything else
   * is read again, so an edit made in another program a second ago is seen.
   */
  const scan = async (unread?: Set<string>): Promise<IndexedFile[]> => {
    const files: IndexedFile[] = [];
    const seen = new Set<string>();
    for (const scope of await scopesOnDisk(unread)) {
      for (const path of await pathsOf(scope, unread)) {
        const file = fileOf(scope, path);
        if (file === null) continue;
        let info: Awaited<ReturnType<typeof stat>>;
        try {
          info = await stat(file);
        } catch (err) {
          if (!isAbsent(err)) unread?.add(fileKey(scope, path));
          continue;
        }
        if (!info.isFile()) continue;
        const key = fileKey(scope, path);
        let cached = cache.get(key);
        if (cached === undefined || cached.size !== info.size || cached.mtimeMs !== info.mtimeMs) {
          try {
            const content = await readFile(file, 'utf8');
            cached = { size: info.size, mtimeMs: info.mtimeMs, content, hash: sha256(content) };
            cache.set(key, cached);
          } catch (err) {
            if (!isAbsent(err)) unread?.add(key);
            continue;
          }
        }
        seen.add(key);
        files.push({ scope, path, content: cached.content, hash: cached.hash });
      }
    }
    for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key);
    return files;
  };

  /**
   * After something was taken out of a file here. The word index holds the lines themselves, so what the owner
   * deleted leaves it now and not at the next search.
   */
  const takeOutOfIndex = async (): Promise<void> => {
    changes += 1;
    if (closed || kind === 'inverted') return;
    try {
      if (index === null) await access(indexFile);
      const files = await scan();
      if (!closed) (await openIndex()).sync(files);
    } catch (err) {
      // There is no index yet, or it failed: the next search sees to it.
      if (index !== null) log('the memory index could not be brought up to date', err);
    }
  };

  const requireScope = (scope: string): string => {
    const base = scopeDir(scope);
    if (base === null) throw new Error('That is not a memory this app knows.');
    return base;
  };

  return {
    async list(scope) {
      if (scopeDir(scope) === null) return [];
      const entries: MemoryEntry[] = [];
      for (const path of await pathsOf(scope)) {
        const entry = await readEntry(scope, path);
        if (entry !== null) entries.push(entry);
      }
      return entries;
    },

    read: (scope, path) => readEntry(scope, path),

    write(scope, path, content, expectedHash) {
      return enqueue(async (): Promise<MemoryWriteResult> => {
        const file = fileOf(scope, path);
        if (file === null) return { ok: false, reason: 'invalid-path' };
        const current = await readEntry(scope, path);
        if (content.length > (isCurated(path) ? MEMORY_LIMITS.capChars : DAILY_CAP_CHARS)) {
          return { ok: false, reason: 'too-large', ...(current !== null ? { current } : {}) };
        }
        // A file that does not exist yet has the hash of nothing, so "I started from an empty file" can be said too.
        if (expectedHash !== undefined && expectedHash !== (current?.hash ?? sha256(''))) {
          return { ok: false, reason: 'conflict', ...(current !== null ? { current } : {}) };
        }
        await writeAtomic(file, content);
        await takeOutOfIndex();
        const entry = (await readEntry(scope, path)) ?? entryOf(scope, path, content, options.now().toISOString());
        changed();
        return { ok: true, entry };
      });
    },

    async search(scope, query, limit) {
      if (scopeDir(scope) === null || query.trim() === '') return [];
      const max = searchLimit(limit);
      let files: IndexedFile[];
      let active: MemoryIndex;
      let seen: number;
      do {
        seen = changes;
        files = await scan();
        active = await openIndex();
      } while (seen !== changes);
      try {
        active.sync(files);
        return active.search(scope, query, max);
      } catch (err) {
        if (kind !== 'fts') throw err;
        // The database failed mid-use: the files are the truth, so the built-in index answers instead.
        active = useFallback(err);
        active.sync(files);
        return active.search(scope, query, max);
      }
    },

    propose(input: MemoryProposalInput) {
      return enqueue(async (): Promise<MemoryProposal> => {
        if (scopeDir(input.scope) === null) throw new MemoryRefusal('That memory does not exist.', 'Use your own memory.');
        if (!isCurated(input.path)) throw new MemoryRefusal('Only MEMORY.md, USER.md and SOUL.md take proposals.', 'Leave the file name out.');
        const list = await loadProposals();
        const current = (await readEntry(input.scope, input.path))?.content ?? '';
        if (input.kind === 'consolidate') {
          const existing = list.find((p) => p.kind === 'consolidate' && p.scope === input.scope && p.path === input.path);
          if (existing !== undefined) return present(existing);
          const tidy: StoredProposal = {
            id: `mp-${randomUUID()}`,
            scope: input.scope,
            path: input.path,
            kind: 'consolidate',
            facts: tidyFacts(appFacts(current), TIDY_TARGET_CHARS),
            proposedBy: { ...input.proposedBy },
            createdAt: options.now().toISOString(),
          };
          await saveProposals([...list, tidy]);
          changed();
          return present(tidy);
        }
        const facts = requireFacts(input.facts);
        // What is already saved, or already waiting, is not asked about twice.
        const known = new Set(appFacts(current).map(factKey));
        for (const line of current.split('\n')) known.add(factKey(line.replace(/^\s*[-*+]\s+/, '')));
        for (const p of list) if (p.kind === 'append' && p.scope === input.scope && p.path === input.path) for (const fact of p.facts) known.add(factKey(fact));
        const fresh = facts.filter((fact) => !known.has(factKey(fact)));
        if (fresh.length === 0) {
          throw new MemoryRefusal('Nothing new to remember.', 'Those facts are already saved, or already waiting for the owner to look at.');
        }
        const stored: StoredProposal = {
          id: `mp-${randomUUID()}`,
          scope: input.scope,
          path: input.path,
          kind: 'append',
          facts: fresh,
          proposedBy: { ...input.proposedBy },
          createdAt: options.now().toISOString(),
        };
        await saveProposals([...list, stored]);
        changed();
        return present(stored);
      });
    },

    async proposals() {
      // Read behind the queue, so a list asked for right after a change sees it.
      const list = await enqueue(loadProposals);
      return Promise.all([...list].map(present));
    },

    apply(id, facts) {
      return enqueue(async (): Promise<boolean> => {
        const list = await loadProposals();
        const stored = list.find((p) => p.id === id);
        if (stored === undefined) return false;
        const file = fileOf(stored.scope, stored.path);
        if (file === null) return false;
        const rest = list.filter((p) => p.id !== id);
        const current = (await readEntry(stored.scope, stored.path))?.content ?? '';
        // The owner may have edited the facts in the review; what they left is what is written.
        const chosen = facts !== undefined ? cleanOwnerFacts(facts) : stored.kind === 'consolidate' ? tidyFacts(appFacts(current), TIDY_TARGET_CHARS) : stored.facts;
        if (stored.kind === 'append' && chosen.length === 0) {
          // Every fact was removed in the review: that is a "no".
          await saveProposals(rest);
          changed();
          return false;
        }
        const next = stored.kind === 'consolidate' ? withAppFacts(current, chosen) : withAppended(current, chosen);
        if (stored.kind === 'append' && next.length > MEMORY_LIMITS.capChars) {
          // Full. Nothing is dropped silently to make room: the owner is offered a tidy-up and this proposal waits.
          await offerTidyUp(stored.scope, stored.path, current, stored.proposedBy, true);
          changed();
          return false;
        }
        await writeAtomic(file, next);
        if (stored.kind === 'consolidate') await takeOutOfIndex();
        await saveProposals(rest);
        if (stored.kind === 'append') await offerTidyUp(stored.scope, stored.path, next, stored.proposedBy);
        changed();
        return true;
      });
    },

    reject(id) {
      return enqueue(async (): Promise<void> => {
        const list = await loadProposals();
        if (!list.some((p) => p.id === id)) return;
        await saveProposals(list.filter((p) => p.id !== id));
        changed();
      });
    },

    reset(scope) {
      return enqueue(async (): Promise<void> => {
        const base = requireScope(scope);
        await rm(base, { recursive: true, force: true });
        await takeOutOfIndex();
        const list = await loadProposals();
        if (list.some((p) => p.scope === scope)) await saveProposals(list.filter((p) => p.scope !== scope));
        changed(scope);
      });
    },

    exportTo(scope, folder) {
      // Queued like a write, so the copy is of one consistent moment.
      return enqueue(async (): Promise<string[]> => {
        const base = requireScope(scope);
        if (!isAbsolute(folder)) throw new Error('Choose a folder to save the copy in.');
        let target = join(folder, `waivebot-memory-${scope}`);
        // Never over an earlier copy: a second export gets its own folder.
        for (let n = 2; n < 1000; n += 1) {
          try {
            await stat(target);
            target = join(folder, `waivebot-memory-${scope}-${n}`);
          } catch {
            break;
          }
        }
        const written: string[] = [];
        for (const path of await pathsOf(scope)) {
          const from = join(base, ...path.split('/'));
          try {
            await stat(from);
          } catch {
            continue;
          }
          const to = join(target, ...path.split('/'));
          await mkdir(dirname(to), { recursive: true });
          await copyFile(from, to);
          written.push(to);
        }
        return written;
      });
    },

    appendDaily(scope, facts) {
      return enqueue(async (): Promise<MemoryEntry> => {
        requireScope(scope);
        const lines = cleanOwnerFacts(facts).slice(0, MAX_FACTS * 2);
        if (lines.length === 0) throw new MemoryRefusal('There was nothing to note.', 'Send at least one fact.');
        const now = options.now();
        const day = localDay(now);
        const path = `daily/${day}.md`;
        const file = fileOf(scope, path);
        if (file === null) throw new Error('The daily log could not be opened.');
        const current = (await readEntry(scope, path))?.content ?? '';
        const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        const body = current === '' ? `# ${day}\n` : current.replace(/\s+$/, '') + '\n';
        const next = `${body}${lines.map((line) => `- ${time} ${line}`).join('\n')}\n`;
        if (next.length > DAILY_CAP_CHARS) throw new MemoryRefusal("Today's log is full.", 'Nothing more can be noted today.');
        await writeAtomic(file, next);
        const entry = (await readEntry(scope, path)) ?? entryOf(scope, path, next, now.toISOString());
        changed();
        return entry;
      });
    },

    async promptSlice(scope, budgetChars, sliceOptions) {
      if (scopeDir(scope) === null) return '';
      // Who the bot is, then who it works for, then what it knows. Daily logs are never put in a prompt.
      const files: { path: string; content: string }[] = [];
      // The notes about the owner are left out unless the caller says the reader is the owner (the default, for the app's own chats).
      const paths = sliceOptions?.aboutOwner === false ? ['SOUL.md', 'MEMORY.md'] : ['SOUL.md', 'USER.md', 'MEMORY.md'];
      for (const path of paths) {
        const entry = await readEntry(scope, path);
        if (entry !== null) files.push({ path, content: entry.content });
      }
      return sliceForPrompt(files, Math.floor(budgetChars));
    },

    indexKind: () => kind,
    snapshot: scan,

    close() {
      closed = true;
      try {
        db?.close();
      } catch {
        // Already closed.
      }
      db = null;
      index = null;
      kind = 'not-opened';
    },
  };
}
