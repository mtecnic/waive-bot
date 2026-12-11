import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { renameWithRetry, writeFileAtomic } from '../fsRetry';

/**
 * What the page watcher remembers between looks: for each bot, address and
 * thing looked for, the value last seen and when.
 *
 * One JSON file, `<profile>/watch/watch.json`, inside the app's own data
 * where no bot's file tool can reach it: a bot that could edit its own
 * baseline could hide a change from the owner.
 *
 * The file carries a version (X-17). A file from an older version is brought
 * forward one step at a time by `UPGRADES`; a file from a newer version, or
 * one that does not parse, is never overwritten: it is left where it is (or
 * set aside) and the watcher says it cannot keep track, rather than quietly
 * starting again and reporting "first look" for a page it has watched for
 * months.
 */

export const WATCH_FILE_VERSION = 1;
export const WATCH_FILE_NAME = 'watch.json';
/** Oldest looks are dropped past this many, so the file cannot grow without end. */
export const MAX_WATCH_ENTRIES = 500;
/** How much of a page's text is kept to show what changed when nothing specific was looked for. */
export const SNAPSHOT_CHARS = 20_000;

export const WatchEntry = z.object({
  botId: z.string().min(1).max(64),
  url: z.string().min(1).max(2048),
  /** Empty when the whole page is compared. */
  lookFor: z.string().max(500),
  /**
   * 'match': `value` is the text found for `lookFor`. 'hash': `value` is a
   * hash of the page's text. 'missing': `lookFor` was on the page before and
   * is not there now.
   */
  kind: z.enum(['match', 'hash', 'missing']),
  value: z.string().max(4096),
  /** The page's text at the last look, for 'hash' entries only: it is what "before" is shown from. */
  snapshot: z.string().max(SNAPSHOT_CHARS).optional(),
  /** ISO instants. */
  firstSeenAt: z.string().max(64),
  changedAt: z.string().max(64),
  checkedAt: z.string().max(64),
});
export type WatchEntry = z.infer<typeof WatchEntry>;

const WatchFile = z.object({
  version: z.literal(WATCH_FILE_VERSION),
  entries: z.record(z.string().max(64), WatchEntry),
});
type WatchFile = z.infer<typeof WatchFile>;

/** One step forward: the data of version N in, the data of version N + 1 out. Keyed by N. */
export type WatchUpgrades = Readonly<Record<number, (data: Record<string, unknown>) => Record<string, unknown>>>;

/**
 * There has only been one version so far, so there is no step yet. The first
 * change of shape adds `1: (data) => ...` here and a test with a version 1
 * file beside the ones in test/unit/watch/store.test.ts.
 */
export const UPGRADES: WatchUpgrades = {};

export type UpgradeResult = { ok: true; data: Record<string, unknown> } | { ok: false; reason: 'newer' | 'no-path' | 'not-a-watch-file' };

/** Brings parsed file content forward to `current`, one version at a time. Pure. */
export function upgradeWatchData(raw: unknown, upgrades: WatchUpgrades = UPGRADES, current: number = WATCH_FILE_VERSION): UpgradeResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'not-a-watch-file' };
  let data = raw as Record<string, unknown>;
  let version = data.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return { ok: false, reason: 'not-a-watch-file' };
  if (version > current) return { ok: false, reason: 'newer' };
  while (version < current) {
    const step = upgrades[version];
    if (step === undefined) return { ok: false, reason: 'no-path' };
    data = { ...step(data), version: version + 1 };
    version += 1;
  }
  return { ok: true, data };
}

/** Stable key for one watch: the same bot, address and thing looked for always land on the same entry. */
export function watchKey(botId: string, url: string, lookFor: string): string {
  return createHash('sha256').update(`${botId}\n${url}\n${lookFor}`).digest('hex').slice(0, 32);
}

/** Thrown when the file exists but cannot be used. Nothing was changed on disk by the call that threw. */
export class WatchStoreError extends Error {
  constructor(readonly reason: 'newer' | 'no-path' | 'unreadable') {
    super(`The watch list cannot be used (${reason}).`);
    this.name = 'WatchStoreError';
  }
}

export interface WatchStore {
  get(key: string): Promise<WatchEntry | null>;
  put(key: string, entry: WatchEntry): Promise<void>;
  /** Everything this bot watches. */
  list(botId: string): Promise<WatchEntry[]>;
}

/** Writes to one file take turns, across every store object for that file in this process. */
const queues = new Map<string, Promise<unknown>>();

export function createWatchStore(dir: string, options: { now?(): Date } = {}): WatchStore {
  const file = join(dir, WATCH_FILE_NAME);
  const now = options.now ?? (() => new Date());

  async function load(): Promise<WatchFile> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: WATCH_FILE_VERSION, entries: {} };
      throw new WatchStoreError('unreadable');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = undefined;
    }
    const upgraded = upgradeWatchData(raw);
    if (!upgraded.ok && upgraded.reason !== 'not-a-watch-file') throw new WatchStoreError(upgraded.reason);
    const parsed = upgraded.ok ? WatchFile.safeParse(upgraded.data) : null;
    if (parsed === null || !parsed.success) {
      // Damaged beyond reading. It is set aside, not deleted, and the list starts again;
      // every watch then honestly reports a first look.
      await renameWithRetry(file, `${file}.damaged-${String(now().getTime())}`).catch(() => undefined);
      return { version: WATCH_FILE_VERSION, entries: {} };
    }
    return parsed.data;
  }

  async function save(data: WatchFile): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    // Replaced in one step: a crash leaves the old list or the new one, never half of one.
    await writeFileAtomic(file, JSON.stringify(data), { mode: 0o600 });
  }

  function queued<T>(job: () => Promise<T>): Promise<T> {
    const next = (queues.get(file) ?? Promise.resolve()).then(job, job);
    queues.set(
      file,
      next.catch(() => undefined),
    );
    return next;
  }

  return {
    get: (key) => queued(async () => (await load()).entries[key] ?? null),
    put: (key, entry) =>
      queued(async () => {
        const data = await load();
        const entries = { ...data.entries, [key]: WatchEntry.parse(entry) };
        const keys = Object.keys(entries);
        if (keys.length > MAX_WATCH_ENTRIES) {
          const oldestFirst = keys.sort((a, b) => (entries[a]?.checkedAt ?? '').localeCompare(entries[b]?.checkedAt ?? ''));
          for (const stale of oldestFirst.slice(0, keys.length - MAX_WATCH_ENTRIES)) delete entries[stale];
        }
        await save({ version: WATCH_FILE_VERSION, entries });
      }),
    list: (botId) => queued(async () => Object.values((await load()).entries).filter((entry) => entry.botId === botId)),
  };
}
