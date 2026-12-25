import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { embedTexts } from '../../providers/embeddings';
import type { EmbedFailure, EmbedResult } from '../../providers/embeddings';
import { findProvider } from '../../providers/registry';
import { estimateTextTokens } from '../../providers/tokens';
import { embedFormat, MEANING_OFF, MAX_MEANING_LINES } from '../../shared/meaning';
import type { EmbedFormat, MeaningModel, MeaningStatus, MeaningTrouble } from '../../shared/meaning';
import { MemoryScopeId } from '../../shared/memory';
import type { MemorySearchHit } from '../../shared/memory';
import { splitModelRef } from '../../shared/settings';
import type { ModelRef, ProviderConfig, Settings } from '../../shared/settings';
import { localDay } from '../budgets/usageStore';
import type { BudgetMeterHandle } from '../budgets/meter';
import { PAUSED_LIMIT } from '../budgets/meter';
import type { Log, MemorySearchBy, MemoryStore } from '../contracts';
import { closeIfRefused, sqliteTrouble } from '../storage/sqlite';
import type { SqliteDb } from '../storage/sqlite';
import { fileKey, snippetOf } from './invertedIndex';
import type { IndexedFile } from './invertedIndex';
import { clipText, inOrderOfWorth, meaningLines } from './meaningLines';
import type { MeaningLine } from './meaningLines';
import { showModel, whereOf } from './meaningModels';
import { addByMeaning } from './mergeByRank';
import { searchLimit, wasUnread } from './store';
import type { MemoryStoreHandle } from './store';
import { createTextTries } from './textTries';
import { createSqliteVectors, createVectorsInMemory, nextTurn } from './vectorIndex';
import type { VectorIndex } from './vectorIndex';

/**
 * Finding memory by meaning, beside finding it by words (docs/ARCHITECTURE.md, section 28).
 *
 * Off until the owner picks a model; until then a search is the word search and nothing else happens here. With a
 * model, both run and their lists are merged by rank. The word search is the floor: whatever goes wrong with the
 * model (gone, slow, refusing, answering nonsense, out of budget) the answer is what the words found, the bot sees
 * no error, and the Memory page says in one sentence what is the matter.
 *
 * In the background each line of memory is sent to the model once and its vector kept. A pass first brings the
 * index in step with the files without asking anybody (lines that went, moved, or read like one it knows), then
 * sends what is new in small batches, one at a time, behind every turn that is running. What goes into a batch is
 * read from the files right before it is sent. The pass starts a while after the app, waits longer after every
 * failure, stands still while the owner has paused all bots, and stops with the app.
 *
 * After a failure the first thing sent is a word of ours, never the lines again; textTries.ts counts how often a
 * line may be sent in vain. A search asks for itself and never makes the lines go sooner.
 */

/** Whom the usage is counted for when no bot asked: indexing, and the owner's own search. No bot id can contain a colon. */
export const MEANING_USER = 'app:memory';
/** Sent to see whether the service works, before any line is sent after a failure. */
const PROBE = 'memory';

/** Lines sent in one request. A model on this PC gets fewer, so that a turn never waits long behind one. */
const BATCH_LOCAL = 16;
const BATCH_ONLINE = 32;
/**
 * The least similarity that counts as a match. Every line is similar to a question to some degree, so without a
 * floor each search would come back full. An ASSUMPTION: models differ in what they give to unrelated texts, and
 * none has been tried. Low on purpose; the order, not this number, does the work.
 */
export const MIN_SIMILARITY = 0.2;
/** How deep both lists go before they are merged: a line that is 15th in both may belong in the first eight. */
const MERGE_DEPTH = 20;
/** Questions still waiting for a slow service. Beyond this no further one is sent. */
const MAX_WAITING = 4;
/** The page may ask for another try, but not more often than this. */
const LOOK_AGAIN_MS = 5000;
/** The longest a service can ask to be left alone. A timer cannot be set much further ahead either. */
const LONGEST_WAIT_MS = 86_400_000;
const PUBLISH_EVERY_MS = 500;
const MAX_RESTARTS = 3;
/** Requests are cut off when the app closes; this is for one that does not notice. */
const STOP_WAIT_MS = 2000;
/** An index that cannot be opened is tried so often before it is held in memory. A virus scanner lets go of a file sooner. */
const OPEN_TRIES = 3;
/** Found damaged for the second time, it is not made anew on the disk again. */
const MAX_DAMAGES = 2;
/** How long it holds that a model runs where it ran when Ollama was last asked. */
const PLACE_HOLDS_MS = 3_600_000;
const PLACE_TIMEOUT_MS = 10_000;
/** What is in the way here and not at the service. An answer from the service changes nothing about these. */
const OWN_TROUBLES: ReadonlySet<MeaningTrouble> = new Set(['budget', 'not-saved', 'once-a-day']);
/** How long this process works on the files before it lets something else have a turn. */
const SLICE_MS = 8;

export interface MeaningWaits {
  /** After the app started, before the first look at the files. */
  startMs: number;
  /** After memory changed: an editor saves several times in a row. */
  changeMs: number;
  /** The longest a search waits for the meaning. */
  searchMs: number;
  /**
   * How long the request of such a search may go on by itself afterwards. It is not cut off with the search: an
   * Ollama that is loading the model would stop loading, and the next search would find it no further.
   */
  lateMs: number;
  /** For one batch in the background. */
  batchMs: number;
  /** After the first failure, the second, and so on; the last one stands for all that follow. */
  retryMs: readonly number[];
  /** How long, in all, indexing waits behind work that is not a chat before it goes on beside it. */
  politeMs: number;
  /**
   * How long the vectors of a file are kept after it was found gone, when it was not the app that deleted it. A
   * folder that is moved, restored or synchronised is back soon, and would be sent again as a whole.
   */
  goneMs: number;
}

export const MEANING_WAITS: MeaningWaits = {
  startMs: 15_000,
  changeMs: 2000,
  searchMs: 3000,
  lateMs: 60_000,
  batchMs: 120_000,
  retryMs: [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000],
  politeMs: 600_000,
  goneMs: 600_000,
};

export interface MeaningDeps {
  /** The memory folder. */
  dir: string;
  words: Pick<MemoryStoreHandle, 'search' | 'snapshot'>;
  /** As for the word index. Absent, or without SQLite, the vectors are held in memory. */
  openDb?(file: string): SqliteDb;
  settings(): Settings;
  /** The provider's key, or a stand-in for it with the fetch it is good on: the same as for chat. */
  access(provider: ProviderConfig): Promise<{ apiKey: string | null; fetch?: typeof fetch }>;
  meter: Pick<BudgetMeterHandle, 'check' | 'record' | 'ready' | 'totals'>;
  yieldToChat(signal: AbortSignal): Promise<void>;
  /** Whether any bot is at work right now. */
  working(): boolean;
  onStatus(status: MeaningStatus): void;
  /** The chosen model is passed on to the internet by now, and nobody said yes to that: the choice is to be taken out of the settings. */
  switchOff(model: ModelRef): void;
  now(): Date;
  log?: Log;
  waits?: Partial<MeaningWaits>;
  maxLines?: number;
}

export interface MeaningSearch {
  start(): void;
  /** `MemoryStore.search`: words, and meaning where it is on. */
  search: MemoryStore['search'];
  status(): MeaningStatus;
  /** The owner opened the page. The same answer, and when something is wrong, another try soon. */
  look(): MeaningStatus;
  /** The page was given this list. What it says of a model is what the owner says yes to by picking it. */
  listed(models: readonly MeaningModel[]): void;
  /** `cleared`: the owner deleted all of this memory. */
  memoryChanged(cleared?: MemoryScopeId): void;
  settingsChanged(): void;
  /** Resolves once nothing is being sent and nothing waits to be done now. For tests. */
  settled(): Promise<void>;
  /** Ends what is under way. Searches go on, by words. */
  stop(): Promise<void>;
  close(): void;
}

interface Target {
  ref: ModelRef;
  modelId: string;
  /** What the vectors in the index belong to: the model, at that address. Absent when the provider is gone. */
  key?: string;
  /** Absent when nothing can be asked: the provider is gone or off, or has no way to do this. */
  reach?: { provider: ProviderConfig; format: EmbedFormat };
  /** Any difference here starts everything anew: other address, other key kind, switched on again. */
  identity: string;
}

function targetOf(settings: Settings): Target | null {
  const ref = settings.roles.memory;
  if (ref === undefined) return null;
  const { providerId, modelId } = splitModelRef(ref);
  const provider = findProvider(settings, providerId);
  if (provider === undefined || modelId === '') return { ref, modelId, identity: ref };
  const format = embedFormat(provider);
  const at = createHash('sha256').update(`${format ?? ''}\n${provider.baseUrl}`, 'utf8').digest('hex').slice(0, 16);
  return {
    ref,
    modelId,
    key: `${ref} ${at}`,
    ...(provider.enabled && format !== null ? { reach: { provider, format } } : {}),
    identity: JSON.stringify([ref, at, provider.enabled, provider.auth, provider.authHeader ?? null]),
  };
}

const NO_COUNTS = { looked: false, lines: 0, ready: 0, leftOut: 0, skipped: 0 };

/** What the index still lacks of one file. */
interface FileState {
  scope: string;
  path: string;
  hash: string;
  /** How many of its lines count (the maximum may cut a file short). */
  lines: number;
  /** By fingerprint: the text to send, and the lines that read like that. */
  missing: Map<string, { text: string; lines: number[] }>;
}

type Payer = MemorySearchBy;
type Access = Awaited<ReturnType<MeaningDeps['access']>>;

export function createMeaningSearch(deps: MeaningDeps): MeaningSearch {
  const log: Log = deps.log ?? (() => undefined);
  const waits: MeaningWaits = { ...MEANING_WAITS, ...deps.waits };
  const maxLines = deps.maxLines ?? MAX_MEANING_LINES;
  const indexFile = join(deps.dir, 'vectors.sqlite');

  let started = false;
  let stopped = false;
  let earliest = 0;
  let paused = false;
  let target: Target | null = null;
  /** Ends everything that belongs to the chosen model. A new one for every choice. */
  let era = new AbortController();
  /** Ends what is being asked, and nothing else: the owner paused all bots. A new one when they go on. */
  let pauseStop = new AbortController();

  let index: { key: string; vectors: VectorIndex } | null = null;
  /** Goes up when the index is closed or emptied. Whatever was bringing it in step then starts over. */
  let generation = 0;
  let damages = 0;
  let openTries = 0;
  /** There is no keeping it on the disk; it is made anew at every start. */
  let inMemory = false;
  /** An index in memory got the go-ahead to be filled by a service that may charge for it. */
  let filling = false;
  /** Came back from the service and is not in the index yet. */
  let unsaved = new Map<string, Float32Array>();
  let files = new Map<string, FileState>();
  /** `files` is what the index was last brought in step with. */
  let inStep = false;
  /** Files the index has lines of and that are not there any more, and since when. */
  let goneSince = new Map<string, number>();
  /** Memories the owner deleted: what the index has of them goes at once. */
  const cleared = new Set<string>();
  /** Lines beyond the maximum, as of the last look at the files. */
  let leftOut = 0;
  /** Something changed a file, or the bots, since the last look. */
  let filesChanged = true;
  let parsed = new Map<string, { hash: string; lines: MeaningLine[]; byLine: Map<number, MeaningLine> }>();
  let tries = createTextTries();
  /** How often the index was emptied because the vectors came back with another length. */
  let restarts = 0;

  let trouble: MeaningTrouble | null = null;
  /** Of requests in the background, since lines last got through. */
  let failures = 0;
  /** Before this, nothing is sent in the background. */
  let retryAt = 0;
  /** The last request failed: a word of ours goes before the lines. */
  let askFirst = false;
  /** Somebody opened the page and wants to know: that word goes out now, however long was left to wait. */
  let askNow = false;
  /** The service asked to be left alone until then, by everybody. */
  let serviceFrom = 0;
  /** Its last answer was of no use, or without end. Until then no search asks for another one. */
  let searchesFrom = 0;
  let triedAt = 0;
  let counts = { ...NO_COUNTS };
  let waiting = 0;
  let patience = waits.politeMs;
  const calls = new Set<Promise<unknown>>();

  /** The host behind an Ollama the owner said yes to, or undefined when the model was picked as one that runs there. */
  let agreed: string | undefined;
  /** What the page was last shown: the models an Ollama passes on, and to whom. */
  let offered = new Map<string, string>();
  let placeSeenAt = -Infinity;
  let placeLook: Promise<EmbedFailure | null> | null = null;
  /** Switched off here because it is passed on. Until the settings say so as well, it stays off. */
  let turnedOff: ModelRef | null = null;
  let passedOnBy: string | null = null;

  // ---------------------------------------------------------------------------
  // What the page is told
  // ---------------------------------------------------------------------------

  /** Nobody is told that it is off as long as it was never on. */
  let told = JSON.stringify(MEANING_OFF);
  let toldAt = 0;
  let tellLater: ReturnType<typeof setTimeout> | null = null;

  const status = (): MeaningStatus =>
    target === null ? { ...MEANING_OFF, passedOnBy } : { model: target.ref, ...counts, saved: index?.vectors.kind !== 'memory', trouble: paused ? 'paused' : trouble, passedOnBy: null };
  const tell = (): void => {
    if (tellLater !== null) clearTimeout(tellLater);
    tellLater = null;
    if (stopped) return;
    const next = status();
    const text = JSON.stringify(next);
    if (text === told) return;
    told = text;
    toldAt = Date.now();
    deps.onStatus(next);
  };
  /** Progress, a few times a second at most. */
  const tellSoon = (): void => {
    const wait = toldAt + PUBLISH_EVERY_MS - Date.now();
    if (wait <= 0) tell();
    else tellLater ??= setTimeout(tell, wait);
  };

  /** After the first failure in a row, the second, and so on. */
  const usualWait = (after: number): number => waits.retryMs[Math.min(after, waits.retryMs.length - 1)] ?? 0;
  const leaveAlone = (ms = 0): void => {
    if (ms > 0) serviceFrom = Math.max(serviceFrom, Date.now() + Math.min(ms, LONGEST_WAIT_MS));
  };
  /** Work in the background came to nothing. It waits longer each time. */
  const failed = (reason: MeaningTrouble, retryAfterMs?: number): void => {
    trouble = reason;
    leaveAlone(retryAfterMs);
    retryAt = Math.max(Date.now() + usualWait(failures), serviceFrom);
    failures += 1;
    if (!OWN_TROUBLES.has(reason)) askFirst = true;
    if (reason === 'bad-answer') searchesFrom = Math.max(searchesFrom, retryAt);
    tell();
    schedule(retryAt - Date.now());
  };
  /** The service does what it should. */
  const worked = (): void => {
    failures = 0;
    retryAt = 0;
    answers(null);
  };
  const answers = (still: 'slow' | null): void => {
    askFirst = false;
    serviceFrom = 0;
    searchesFrom = 0;
    trouble = still;
    tell();
  };
  /**
   * A question came to nothing. The page is told, and a while later the background looks whether that is still so. A
   * question that finds what is known already changes nothing about when that is.
   */
  const searchFailed = (reason: MeaningTrouble, retryAfterMs?: number): void => {
    const known = trouble !== null;
    trouble = reason;
    leaveAlone(retryAfterMs);
    // If the background finds the same it waits longer each time, and searches with it (`failed`).
    if (reason === 'bad-answer') searchesFrom = Date.now() + usualWait(0);
    if (!OWN_TROUBLES.has(reason)) askFirst = true;
    if (!known) {
      retryAt = Math.max(retryAt, serviceFrom, Date.now() + usualWait(0));
      schedule(retryAt - Date.now());
    }
    tell();
  };
  /** A question was answered. That says nothing about the lines: when they go is left as it is. */
  const searchWorked = (): void => {
    if (trouble === null || OWN_TROUBLES.has(trouble)) return;
    trouble = null;
    tell();
  };

  // ---------------------------------------------------------------------------
  // The index
  // ---------------------------------------------------------------------------

  const removeFiles = (): void => {
    for (const end of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${indexFile}${end}`, { force: true });
      } catch (err) {
        log('the index for finding memory by meaning could not be deleted', err);
      }
    }
  };
  const forgetFiles = (): void => {
    generation += 1;
    files = new Map();
    inStep = false;
  };
  const closeIndex = (): void => {
    try {
      index?.vectors.close();
    } catch {
      // Already closed.
    }
    index = null;
    forgetFiles();
  };
  /** The index of the chosen model. Throws when it is there and cannot be used right now. Only called while that model is the chosen one. */
  const vectorsFor = (key: string): VectorIndex => {
    if (index === null || index.key !== key) {
      closeIndex();
      const { openDb } = deps;
      if (openDb === undefined || inMemory || damages >= MAX_DAMAGES) {
        index = { key, vectors: createVectorsInMemory() };
        filling = false;
      } else {
        const db = openDb(indexFile);
        index = { key, vectors: closeIfRefused(db, () => createSqliteVectors(db, key)) };
        openTries = 0;
      }
      agreed ??= index.vectors.agreed();
    }
    return index.vectors;
  };
  /**
   * The database failed. True when the work can go on at once: a damaged file was thrown away and is made anew, or
   * it is held in memory from now on. False when it has to wait: another program holds the file, or the disk is
   * full. Then what is in it stays, and so does what came back from the service.
   */
  const indexBroke = (err: unknown): boolean => {
    // There is nothing simpler to fall back to than the index in memory.
    if (index?.vectors.kind === 'memory') throw err;
    const what = sqliteTrouble(err);
    log(`the index for finding memory by meaning failed (${what})`, err);
    if (what === 'damaged') {
      damages += 1;
      closeIndex();
      removeFiles();
      return true;
    }
    if (index === null && what !== 'held') {
      openTries += 1;
      inMemory = what === 'missing' || openTries >= OPEN_TRIES;
      if (inMemory) return true;
    }
    failed('not-saved');
    return false;
  };

  /** A model on this computer, and not one that an Ollama here only passes on. */
  const costsNothing = (reach: Target['reach']): boolean => reach?.provider.local === true && agreed === undefined;

  /**
   * The vectors come back with another length than those in the index: the model behind the name was replaced, and
   * the old numbers mean nothing beside the new ones. They go, and are made again; a service that does this all the
   * time is given up on, and one that may charge gets the whole memory for this reason once a day at most, however
   * often the app starts. False when it stays as it is.
   */
  const startAfresh = (vectors: VectorIndex): boolean => {
    const day = localDay(deps.now());
    if (restarts >= MAX_RESTARTS || (!costsNothing(target?.reach) && vectors.clearedOn() === day)) return false;
    restarts += 1;
    vectors.clear(day);
    unsaved = new Map();
    forgetFiles();
    return true;
  };
  /** Whether vectors of this length can go into the index, after it was emptied for them if need be. */
  const makeFit = (vectors: VectorIndex, dim: number): boolean => {
    const length = vectors.dim();
    return length === undefined || length === dim || startAfresh(vectors);
  };

  /** The owner deleted this memory. What the index has of it goes now, and not only with the next look at the files: the app may be closed before that. */
  const dropAtOnce = (scope: MemoryScopeId): void => {
    // Not opened yet in the first seconds after a start.
    if (index === null && (target?.key === undefined || !existsSync(indexFile))) return;
    try {
      const { vectors } = index ?? { vectors: vectorsFor(target?.key as string) };
      for (const file of vectors.files()) if (file.scope === scope) vectors.dropFile(file.scope, file.path);
      vectors.sweep();
    } catch (err) {
      log('the index for finding memory by meaning could not be emptied right now', err);
    }
    forgetFiles();
  };

  const linesOf = (file: IndexedFile): { hash: string; lines: MeaningLine[]; byLine: Map<number, MeaningLine> } => {
    const key = fileKey(file.scope, file.path);
    let known = parsed.get(key);
    if (known === undefined || known.hash !== file.hash) {
      const lines = meaningLines(file.content);
      known = { hash: file.hash, lines, byLine: new Map(lines.map((line) => [line.line, line])) };
      parsed.set(key, known);
    }
    return known;
  };

  /**
   * Brings the index in step with the files as they are now, asking nobody: rows of lines that went or read
   * differently go, and a line whose text is known from another one gets the same vector. Only the shared memory
   * and those of the bots there are count; a folder left behind by a bot that was deleted does not. False when it
   * was `over` before it came to its end.
   */
  const bringInStep = async (vectors: VectorIndex, everything: readonly IndexedFile[], unread: ReadonlySet<string>, over: () => boolean): Promise<boolean> => {
    const scopes = new Set<string>(['shared', ...deps.settings().bots.map((bot) => bot.id)]);
    const snapshot = everything.filter((file) => scopes.has(file.scope));
    const emptied = [...cleared];
    let since = Date.now();
    const breathe = async (): Promise<void> => {
      if (Date.now() - since < SLICE_MS) return;
      await nextTurn();
      since = Date.now();
    };
    let same = inStep && goneSince.size === 0 && snapshot.length === files.size;
    const next = new Map<string, FileState>();
    let room = maxLines;
    let beyond = 0;
    const present = new Set<string>();
    for (const file of inOrderOfWorth(snapshot)) {
      await breathe();
      if (over()) return false;
      const key = fileKey(file.scope, file.path);
      present.add(key);
      const all = linesOf(file).lines;
      const lines = all.length > room ? all.slice(0, room) : all;
      room -= lines.length;
      beyond += all.length - lines.length;
      const before = files.get(key);
      if (before !== undefined && before.hash === file.hash && before.lines === lines.length) {
        next.set(key, before);
        continue;
      }
      same = false;
      const have = vectors.linesOf(file.scope, file.path);
      const put: { line: number; hash: string; vector: Float32Array }[] = [];
      const state: FileState = { scope: file.scope, path: file.path, hash: file.hash, lines: lines.length, missing: new Map() };
      const right = new Set<number>();
      for (const { line, hash, text } of lines) {
        const vector = have.get(line) === hash ? undefined : vectors.vectorOf(hash);
        if (vector !== undefined) put.push({ line, hash, vector });
        if (vector !== undefined || have.get(line) === hash) {
          right.add(line);
          continue;
        }
        const missing = state.missing.get(hash);
        if (missing === undefined) state.missing.set(hash, { text, lines: [line] });
        else missing.lines.push(line);
      }
      vectors.update(file.scope, file.path, [...have.keys()].filter((line) => !right.has(line)), put);
      next.set(key, state);
    }
    for (const scope of emptied) cleared.delete(scope);
    // Nothing changed since the last time, as before most requests: that is all there was to find out.
    if (same) return true;
    let again = Infinity;
    const gone = new Map<string, number>();
    for (const { scope, path } of vectors.files()) {
      const key = fileKey(scope, path);
      if (present.has(key)) continue;
      if (scopes.has(scope) && !emptied.includes(scope)) {
        // There, and not to be read right now: nothing is known about it, so its time does not begin.
        const since = wasUnread(unread, scope, path) ? Date.now() : (goneSince.get(key) ?? Date.now());
        const left = since + waits.goneMs - Date.now();
        if (left > 0) {
          gone.set(key, since);
          again = Math.min(again, left);
          continue;
        }
      }
      vectors.dropFile(scope, path);
    }
    for (const key of parsed.keys()) if (!present.has(key)) parsed.delete(key);
    goneSince = gone;
    if (again < Infinity) schedule(again);
    files = next;
    inStep = true;
    leftOut = beyond;
    count();
    return true;
  };

  /**
   * Puts what came back from the service where it belongs: by the fingerprint of what was sent. A line that was
   * changed meanwhile has another one. Until the files are looked at again its row is out of date, and a search,
   * which compares the fingerprint with the file as it is at that moment, passes over it.
   */
  const keep = (vectors: VectorIndex, fresh: ReadonlyMap<string, Float32Array>): void => {
    for (const state of files.values()) {
      if (state.missing.size === 0) continue;
      const put = [...fresh].flatMap(([hash, vector]) => (state.missing.get(hash)?.lines ?? []).map((line) => ({ line, hash, vector })));
      vectors.update(state.scope, state.path, [], put);
      for (const { hash } of put) state.missing.delete(hash);
    }
    count();
  };

  const count = (): void => {
    const now = { ...NO_COUNTS, looked: true, leftOut };
    for (const state of files.values()) {
      now.lines += state.lines;
      now.ready += state.lines;
      for (const [hash, { lines }] of state.missing) {
        now.ready -= lines.length;
        if (tries.isAside(hash)) now.skipped += lines.length;
      }
    }
    counts = now;
    tellSoon();
  };

  const save = (vectors: VectorIndex): void => {
    if (unsaved.size === 0) return;
    keep(vectors, unsaved);
    unsaved = new Map();
  };

  /** Looks at the files and brings the index in step with them. False when it is over, or has to wait: then it was seen to that this is tried again. */
  const lookAtFiles = async (key: string, gone: AbortSignal): Promise<boolean> => {
    while (!gone.aborted) {
      let vectors: VectorIndex | undefined;
      let mine = generation;
      try {
        vectors = vectorsFor(key);
        mine = generation;
        filesChanged = false;
        const unread = new Set<string>();
        const snapshot = await deps.words.snapshot(unread);
        const over = (): boolean => gone.aborted || mine !== generation;
        if (over() || !(await bringInStep(vectors, snapshot, unread, over))) continue;
        save(vectors);
        if (agreed !== undefined && vectors.agreed() !== agreed) vectors.agree(agreed);
        vectors.sweep();
        if (trouble === 'not-saved') {
          trouble = target?.reach === undefined ? 'no-service' : null;
          failures = 0;
          retryAt = 0;
          tell();
        }
        return true;
      } catch (err) {
        if (gone.aborted) return false;
        // Closed or emptied by a search meanwhile.
        if (vectors !== undefined && mine !== generation) continue;
        if (!indexBroke(err)) return false;
      }
    }
    return false;
  };

  // ---------------------------------------------------------------------------
  // One request
  // ---------------------------------------------------------------------------

  const theApp = (purpose: 'memory-index' | 'memory-search' | 'memory-check'): Payer => {
    // One "task" a day, so that the limit for a task holds for a day's indexing and not for ever.
    const taskId = `${purpose}-${localDay(deps.now())}`;
    return { botId: MEANING_USER, runId: taskId, taskId, sessionId: purpose };
  };
  const allowed = (payer: Payer): ReturnType<BudgetMeterHandle['check']> => deps.meter.check({ runId: payer.runId, taskId: payer.taskId, botId: payer.botId, depth: 0, activeWorkers: 0 });

  const placeIsOld = ({ reach }: Target): boolean => reach?.format === 'ollama' && whereOf(reach.provider) !== 'online' && Date.now() - placeSeenAt >= PLACE_HOLDS_MS;
  /**
   * An Ollama can begin to pass a model on to a service on the internet, under the same name. The owner picked it
   * as one that runs here, so before anything is sent Ollama is asked where the model runs: at each start of the
   * app, and again when the last time was an hour ago. If it is passed on to somebody the owner did not say yes
   * to, finding by meaning is switched off as after a change of the address. Null when all is as it was.
   */
  const placeHolds = (chosen: Target, access: Access, own: AbortController): Promise<EmbedFailure | null> => {
    const { reach, modelId, ref } = chosen;
    if (reach === undefined || !placeIsOld(chosen)) return Promise.resolve(null);
    if (placeLook !== null) return placeLook;
    const look = (async (): Promise<EmbedFailure | null> => {
      const shown = await showModel({ config: reach.provider, ...access }, modelId, AbortSignal.any([own.signal, AbortSignal.timeout(PLACE_TIMEOUT_MS)]));
      if (own.signal.aborted) return 'aborted';
      // Without an answer nothing is known, and nothing is sent.
      if (!shown.ok) return shown.reason;
      if (shown.passedOnTo !== undefined && shown.passedOnTo !== agreed) {
        take(null);
        turnedOff = ref;
        passedOnBy = reach.provider.label.slice(0, 200);
        tell();
        deps.switchOff(ref);
        return 'aborted';
      }
      placeSeenAt = Date.now();
      return null;
    })().finally(() => {
      if (placeLook === look) placeLook = null;
    });
    placeLook = look;
    return look;
  };

  /** What it takes to ask the service: its key, and that the model still runs where the owner was told. Never rejects. */
  const approach = async (chosen: Target, provider: ProviderConfig, own: AbortController, signal: AbortSignal): Promise<{ ok: true; access: Access } | { ok: false; reason: EmbedFailure }> => {
    triedAt = Date.now();
    let access: Access;
    try {
      access = await deps.access(provider);
    } catch {
      access = { apiKey: null };
    }
    if (signal.aborted) return { ok: false, reason: 'aborted' };
    if (provider.auth !== 'none' && (access.apiKey === null || access.apiKey === '')) return { ok: false, reason: 'key' };
    const reason = await placeHolds(chosen, access, own);
    if (signal.aborted) return { ok: false, reason: 'aborted' };
    return reason === null ? { ok: true, access } : { ok: false, reason };
  };

  /** Asks the service, and writes down what it used like any other model call. Never rejects. */
  const ask = async (reach: NonNullable<Target['reach']>, access: Access, modelId: string, texts: readonly string[], payer: Payer, signal: AbortSignal, timeoutMs: number): Promise<EmbedResult & { tookMs: number }> => {
    const { provider, format } = reach;
    const begun = Date.now();
    const answer = await embedTexts({ config: provider, ...access }, format, modelId, texts, signal, timeoutMs);
    const tookMs = Date.now() - begun;
    const estimate = (): number => texts.reduce((sum, text) => sum + estimateTextTokens(text), 0);
    try {
      deps.meter.record({
        at: deps.now().toISOString(),
        runId: payer.runId,
        taskId: payer.taskId,
        botId: payer.botId,
        sessionId: payer.sessionId,
        role: 'memory',
        provider: provider.id,
        model: modelId,
        // A service that did not say, or was not waited for, may still charge: counted by estimate, not as nothing.
        input: answer.ok ? (answer.tokens ?? estimate()) : answer.maybeCounted ? estimate() : 0,
        output: 0,
        durationMs: tookMs,
        outcome: answer.ok ? 'stop' : answer.reason === 'aborted' ? 'aborted' : 'error',
      });
    } catch (err) {
      log('usage could not be recorded', err);
    }
    return { ...answer, tookMs };
  };
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const entry = work.then(
      () => undefined,
      () => undefined,
    );
    calls.add(entry);
    void entry.then(() => calls.delete(entry));
    return work;
  };

  // ---------------------------------------------------------------------------
  // In the background
  // ---------------------------------------------------------------------------

  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerAt = 0;
  let running: Promise<void> | null = null;
  let again = false;

  function schedule(ms: number): void {
    if (stopped || !started || target === null) return;
    const now = Date.now();
    const at = Math.max(now + ms, earliest);
    // Overdue: the computer slept, and the time that is left on the timer did not go on meanwhile.
    const overdue = timer !== null && timerAt < now;
    if (timer !== null && timerAt <= at && !overdue) return;
    if (timer !== null) clearTimeout(timer);
    timerAt = overdue ? now : at;
    timer = setTimeout(run, timerAt - now);
  }

  function run(): void {
    timer = null;
    if (running !== null) {
      again = true;
      return;
    }
    running = pass()
      .catch((err: unknown) => log('finding memory by meaning: a pass over the files failed', err))
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          schedule(0);
        }
      });
  }

  /** Behind every chat turn, always; behind other work for as long as the patience lasts. */
  const quiet = async (signal: AbortSignal): Promise<void> => {
    await deps.yieldToChat(signal);
    while (patience > 0 && deps.working() && !signal.aborted) {
      const nap = Math.min(500, patience);
      patience -= nap;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(waited);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const waited = setTimeout(done, nap);
        signal.addEventListener('abort', done, { once: true });
      });
      await deps.yieldToChat(signal);
    }
    if (!deps.working()) patience = waits.politeMs;
  };

  const missing = function* (): Generator<readonly [string, string]> {
    for (const state of files.values()) for (const [hash, { text }] of state.missing) yield [hash, text];
  };
  const nextBatch = (size: number): Map<string, string> => tries.pick(missing(), size, Date.now());

  /**
   * An index in memory is empty at every start. A service that may charge for it is not asked to do the whole
   * memory over and over: once a day at most, as the usage of the day says. False when that was today.
   */
  const mayFill = (reach: NonNullable<Target['reach']>): boolean => {
    if (index?.vectors.kind !== 'memory' || filling || costsNothing(reach)) return true;
    filling = deps.meter.totals({ taskId: theApp('memory-index').taskId }).input === 0;
    return filling;
  };
  const untilTomorrow = (): number => {
    const now = deps.now();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime() + 1000;
  };

  async function pass(): Promise<void> {
    const chosen = target;
    const own = era;
    if (chosen === null || chosen.key === undefined || own.signal.aborted) return;
    const { key, reach, modelId } = chosen;
    const signal = AbortSignal.any([own.signal, pauseStop.signal]);
    const size = reach?.provider.local === true ? BATCH_LOCAL : BATCH_ONLINE;
    for (let first = true; ; first = false) {
      // What is left to do: the last look at the files says so, except in the beginning and before this ends.
      if (first || filesChanged || nextBatch(size).size === 0) {
        if (!(await lookAtFiles(key, own.signal))) return;
      }
      if (signal.aborted || paused || reach === undefined) return;
      const lines = nextBatch(size).size > 0;
      if (!lines && trouble === null) {
        // Nothing to send. If it is passed on by now the owner still hears of it now, and not with the next question.
        if (placeIsOld(chosen)) await approach(chosen, reach.provider, own, signal);
        if (signal.aborted) return;
        const next = tries.nextChance([...missing()].map(([hash]) => hash));
        return next === undefined ? undefined : schedule(next - Date.now());
      }
      const wait = Math.max(retryAt, serviceFrom) - Date.now();
      if (wait > 0 && !askNow) return schedule(wait);
      askNow = false;

      try {
        await quiet(signal);
      } catch {
        return;
      }
      await deps.meter.ready();
      if (signal.aborted) return;
      const verdict = allowed(theApp('memory-index'));
      if (!verdict.allowed) {
        if (verdict.limit !== PAUSED_LIMIT) failed('budget');
        return;
      }
      if (lines && !mayFill(reach)) {
        trouble = 'once-a-day';
        tell();
        return schedule(untilTomorrow());
      }
      if (trouble === 'budget' || trouble === 'once-a-day') {
        trouble = null;
        tell();
        if (!lines) continue;
      }
      const way = await approach(chosen, reach.provider, own, signal);
      if (signal.aborted) return;
      if (!way.ok) return failed(asTrouble(way.reason));
      const send = (texts: string[], purpose: 'memory-index' | 'memory-check'): ReturnType<typeof ask> => tracked(ask(reach, way.access, modelId, texts, theApp(purpose), signal, waits.batchMs));

      if (askFirst || !lines) {
        // Something was wrong. One word shows whether it still is, and it is none of the owner's.
        const answer = await send([PROBE], 'memory-check');
        if (signal.aborted) return;
        if (!answer.ok) return failed(asTrouble(answer.reason), answer.retryAfterMs);
        if (index !== null && !makeFit(index.vectors, answer.dim)) return failed('bad-answer');
        const slow = answer.tookMs > waits.searchMs;
        if (slow && !lines) return failed('slow');
        // How long it waits after the next failure is settled by the lines, and not by a word that got through.
        if (lines) answers(slow ? 'slow' : null);
        else worked();
        continue;
      }

      // The files as they are now. Between this and the request nothing is waited for.
      if (!(await lookAtFiles(key, own.signal))) return;
      if (signal.aborted) return;
      if (filesChanged) continue;
      const batch = nextBatch(size);
      if (batch.size === 0) continue;
      const hashes = [...batch.keys()];
      const answer = await send([...batch.values()], 'memory-index');
      if (signal.aborted) return;

      if (!answer.ok) {
        if (answer.reason === 'key' || answer.reason === 'no-model') return failed(answer.reason, answer.retryAfterMs);
        tries.failed(hashes, Date.now());
        count();
        if (answer.aboutTheTexts !== true || answer.retryAfterMs !== undefined) return failed(asTrouble(answer.reason), answer.retryAfterMs);
        const [only] = hashes.length === 1 ? hashes : [];
        // By itself it gets a second try before it is blamed: a service can fail now and then.
        if (only !== undefined && !tries.refusedAlone(only)) continue;
        // Is it the lines, or everything? A word of ours tells.
        const check = await send([PROBE], 'memory-check');
        if (signal.aborted) return;
        if (!check.ok) return failed(asTrouble(check.reason), check.retryAfterMs);
        if (only !== undefined) tries.setAside(only, Date.now());
        else tries.separate(hashes);
        count();
        continue;
      }

      if (index !== null && !makeFit(index.vectors, answer.dim)) {
        tries.failed(hashes, Date.now());
        return failed('bad-answer');
      }
      hashes.forEach((hash, at) => {
        const vector = answer.vectors[at];
        if (vector !== undefined) unsaved.set(hash, vector);
      });
      try {
        // After the index was emptied, the next look at the files says where they belong.
        if (index !== null && inStep) save(index.vectors);
      } catch (err) {
        if (!indexBroke(err)) return;
      }
      // A service a search found too slow is only taken for well again when it was quick.
      if (trouble !== 'slow' || answer.tookMs <= waits.searchMs) worked();
      else failures = 0;
    }
  }

  const asTrouble = (reason: Extract<EmbedResult, { ok: false }>['reason']): MeaningTrouble => (reason === 'aborted' ? 'unreachable' : reason);

  // ---------------------------------------------------------------------------
  // Searching
  // ---------------------------------------------------------------------------

  /**
   * What lies close to the question in meaning, nearest first, or null when that cannot be said. `own` belongs to
   * the choice of the moment the search began: once it is ended, nothing is sent, opened or made any more. Never
   * rejects.
   */
  const byMeaning = async (chosen: Target, own: AbortController, scope: MemoryScopeId, question: string, by: Payer | undefined, step: { asking: boolean }): Promise<MemorySearchHit[] | null> => {
    const { key, reach, modelId } = chosen;
    // Also ended by "Pause all bots", while it waits for the key as well as while it is under way.
    const signal = AbortSignal.any([own.signal, pauseStop.signal]);
    if (key === undefined || reach === undefined || signal.aborted) return null;
    if (Date.now() < Math.max(serviceFrom, searchesFrom)) return null;
    try {
      const vectors = vectorsFor(key);
      // Nothing to compare with yet, so there is nothing to ask for either.
      if (vectors.dim() === undefined) return null;
      await deps.meter.ready();
      if (signal.aborted) return null;
      const payer = by ?? theApp('memory-search');
      const verdict = allowed(payer);
      if (!verdict.allowed) {
        // A limit of this one bot or task is its own affair; the page speaks of what holds for the app.
        const forAll = allowed(theApp('memory-search'));
        if (!forAll.allowed && forAll.limit !== PAUSED_LIMIT) searchFailed('budget');
        return null;
      }
      // One that was already found too slow is still out: this one would only wait for nothing as well.
      if (waiting >= MAX_WAITING || (waiting > 0 && trouble === 'slow')) return null;
      waiting += 1;
      step.asking = true;
      const begun = Date.now();
      const asked = async (): ReturnType<typeof ask> => {
        const way = await approach(chosen, reach.provider, own, signal);
        if (!way.ok) return { ok: false, reason: way.reason, maybeCounted: false, tookMs: 0 };
        return ask(reach, way.access, modelId, [clipText(question)], payer, signal, waits.lateMs);
      };
      const answer = await tracked(asked()).finally(() => (waiting -= 1));
      step.asking = false;
      if (signal.aborted) return null;
      if (!answer.ok) {
        searchFailed(asTrouble(answer.reason), answer.retryAfterMs);
        return null;
      }
      // Too late for this question; the page was told when its time was up.
      if (Date.now() - begun > waits.searchMs) return null;
      const vector = answer.vectors[0];
      const length = index?.vectors === vectors ? vectors.dim() : undefined;
      if (vector === undefined || length === undefined) return null;
      if (length !== vector.length) {
        if (startAfresh(vectors)) schedule(0);
        else searchFailed('bad-answer');
        return null;
      }
      searchWorked();
      const now = new Map((await deps.words.snapshot()).map((file) => [fileKey(file.scope, file.path), file]));
      if (signal.aborted) return null;
      const lineNow = (inScope: string, path: string, line: number): MeaningLine | undefined => {
        const file = now.get(fileKey(inScope, path));
        return file === undefined ? undefined : linesOf(file).byLine.get(line);
      };
      const { near } = await vectors.scan({
        // The bot's own memory and the shared one. The lines of another bot are not read, let alone compared.
        scopes: scope === 'shared' ? ['shared'] : [scope, 'shared'],
        vector,
        count: MERGE_DEPTH,
        minScore: MIN_SIMILARITY,
        current: (inScope, path, line, hash) => lineNow(inScope, path, line)?.hash === hash,
      });
      if (signal.aborted) return null;
      // The words come from the file, as in every search. The index holds none, and the service sent none.
      return near.flatMap(({ scope: inScope, path, line, score }) => {
        const found = lineNow(inScope, path, line);
        return found === undefined ? [] : [{ scope: inScope, path, line, snippet: snippetOf(found.shown), score }];
      });
    } catch (err) {
      if (own.signal.aborted) return null;
      // Held by another program, or full: the background waits for that, and says so. A damaged one is made anew.
      if (index?.vectors.kind !== 'memory' && sqliteTrouble(err) === 'damaged' && indexBroke(err)) schedule(0);
      else log('finding memory by meaning: a search failed', err);
      return null;
    }
  };

  const search: MeaningSearch['search'] = async (scope, query, limit, by) => {
    const chosen = target;
    const own = era;
    const question = query.trim();
    if (chosen === null || stopped || question === '' || !MemoryScopeId.safeParse(scope).success) return deps.words.search(scope, query, limit);
    const max = searchLimit(limit);
    const begun = Date.now();
    const words = await deps.words.search(scope, query, Math.max(max, MERGE_DEPTH));
    const step = { asking: false };
    let bell: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      bell = setTimeout(() => resolve('late'), Math.max(0, waits.searchMs - (Date.now() - begun)));
    });
    const near = await Promise.race([byMeaning(chosen, own, scope, question, by, step), late]);
    clearTimeout(bell);
    if (near === 'late' && step.asking && !own.signal.aborted && !paused) searchFailed('slow');
    return near === null || near === 'late' ? words.slice(0, max) : addByMeaning(words, near, max);
  };

  // ---------------------------------------------------------------------------
  // The owner's choice
  // ---------------------------------------------------------------------------

  const take = (next: Target | null): void => {
    era.abort();
    era = new AbortController();
    const other = target !== null && target.key !== next?.key;
    // Picked now, by somebody who was shown where the model runs. After a start, the index says what was agreed to.
    if (target === null || other) agreed = next === null ? undefined : offered.get(next.ref);
    target = next;
    trouble = next !== null && next.reach === undefined ? 'no-service' : null;
    failures = 0;
    retryAt = 0;
    askFirst = false;
    askNow = false;
    serviceFrom = 0;
    searchesFrom = 0;
    tries = createTextTries();
    restarts = 0;
    counts = { ...NO_COUNTS };
    unsaved = new Map();
    goneSince = new Map();
    forgetFiles();
    placeSeenAt = -Infinity;
    placeLook = null;
    turnedOff = null;
    passedOnBy = null;
    if (next === null || (other && next.key !== undefined)) {
      // Off, or another model: what the old one made is of no use to anybody.
      closeIndex();
      parsed = new Map();
      damages = 0;
      openTries = 0;
      inMemory = false;
      removeFiles();
    }
    if (timer !== null) clearTimeout(timer);
    timer = null;
    tell();
  };

  return {
    start() {
      started = true;
      earliest = Date.now() + waits.startMs;
      paused = deps.settings().background.paused;
      if (paused) pauseStop.abort();
      take(targetOf(deps.settings()));
      schedule(0);
    },

    search,
    status,

    look() {
      if (trouble !== null && Date.now() - triedAt > LOOK_AGAIN_MS) {
        askFirst = true;
        askNow = true;
        schedule(0);
      }
      return status();
    },

    listed(models) {
      offered = new Map(models.flatMap((model) => (model.passedOn === true ? [[model.ref, model.host] as const] : [])));
    },

    memoryChanged(scope) {
      if (scope !== undefined) {
        cleared.add(scope);
        dropAtOnce(scope);
      }
      filesChanged = true;
      schedule(waits.changeMs);
    },

    settingsChanged() {
      if (stopped || !started) return;
      const settings = deps.settings();
      const wasPaused = paused;
      paused = settings.background.paused;
      if (paused && !wasPaused) pauseStop.abort();
      if (!paused && wasPaused) pauseStop = new AbortController();
      const next = targetOf(settings);
      if (next === null) turnedOff = null;
      if (next === null || next.ref !== turnedOff) {
        if (next?.identity !== target?.identity) take(next);
        else if (trouble !== null && trouble !== 'no-service') retryAt = 0;
      }
      // A bot may be new, or gone.
      filesChanged = true;
      tell();
      schedule(waits.changeMs);
    },

    async settled() {
      while (running !== null || calls.size > 0 || (timer !== null && timerAt <= Date.now() + 5)) {
        await Promise.all([running, ...calls]);
        await nextTurn();
      }
    },

    async stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      if (tellLater !== null) clearTimeout(tellLater);
      timer = null;
      tellLater = null;
      era.abort();
      let bell: ReturnType<typeof setTimeout> | undefined;
      const enough = new Promise<void>((resolve) => (bell = setTimeout(resolve, STOP_WAIT_MS)));
      await Promise.race([Promise.all([running, ...calls]), enough]);
      clearTimeout(bell);
    },

    close: closeIndex,
  };
}
