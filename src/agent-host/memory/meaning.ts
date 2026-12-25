import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { embedFormat, embedTexts } from '../../providers/embeddings';
import type { EmbedFormat, EmbedResult } from '../../providers/embeddings';
import { findProvider } from '../../providers/registry';
import { estimateTextTokens } from '../../providers/tokens';
import { MEANING_OFF, MAX_MEANING_LINES } from '../../shared/meaning';
import type { MeaningStatus, MeaningTrouble } from '../../shared/meaning';
import { MemoryScopeId } from '../../shared/memory';
import type { MemorySearchHit } from '../../shared/memory';
import { splitModelRef } from '../../shared/settings';
import type { ModelRef, ProviderConfig, Settings } from '../../shared/settings';
import { localDay } from '../budgets/usageStore';
import type { BudgetMeterHandle } from '../budgets/meter';
import { PAUSED_LIMIT } from '../budgets/meter';
import type { Log, MemorySearchBy, MemoryStore } from '../contracts';
import { closeIfRefused } from '../storage/sqlite';
import type { SqliteDb } from '../storage/sqlite';
import { fileKey, snippetOf } from './invertedIndex';
import type { IndexedFile } from './invertedIndex';
import { clipText, inOrderOfWorth, meaningLines } from './meaningLines';
import type { MeaningLine } from './meaningLines';
import { mergeByRank } from './mergeByRank';
import { searchLimit } from './store';
import type { MemoryStoreHandle } from './store';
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
 * sends what is new in small batches, one at a time, behind every turn that is running. It starts a while after
 * the app, waits longer after every failure, stands still while the owner has paused all bots, and stops with the
 * app.
 */

/** Whom the usage is counted for when no bot asked: indexing, and the owner's own search. No bot id can contain a colon. */
export const MEANING_USER = 'app:memory';
/** Sent to see whether the service is back, when no line is waiting to be sent. */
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
/** While lines are being sent, the files are looked at again this often, and whenever the app itself changed one. */
const LOOK_AT_FILES_MS = 10_000;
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
}

const WAITS: MeaningWaits = {
  startMs: 15_000,
  changeMs: 2000,
  searchMs: 3000,
  lateMs: 60_000,
  batchMs: 120_000,
  retryMs: [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000],
  politeMs: 600_000,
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
  meter: Pick<BudgetMeterHandle, 'check' | 'record' | 'ready'>;
  yieldToChat(signal: AbortSignal): Promise<void>;
  /** Whether any bot is at work right now. */
  working(): boolean;
  onStatus(status: MeaningStatus): void;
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
  memoryChanged(): void;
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

export function createMeaningSearch(deps: MeaningDeps): MeaningSearch {
  const log: Log = deps.log ?? (() => undefined);
  const waits: MeaningWaits = { ...WAITS, ...deps.waits };
  const maxLines = deps.maxLines ?? MAX_MEANING_LINES;
  const indexFile = join(deps.dir, 'vectors.sqlite');

  let started = false;
  let stopped = false;
  let earliest = 0;
  let paused = false;
  let target: Target | null = null;
  /** Ends everything that belongs to the chosen model. A new one for every choice. */
  let era = new AbortController();
  /** Ends the pass alone: the owner paused all bots. */
  let passStop = new AbortController();

  let index: { key: string; vectors: VectorIndex } | null = null;
  let indexFailures = 0;
  let files = new Map<string, FileState>();
  /** Lines beyond the maximum, as of the last look at the files. */
  let leftOut = 0;
  /** The app changed a file since the last look. */
  let filesChanged = true;
  let parsed = new Map<string, { hash: string; lines: MeaningLine[]; byLine: Map<number, MeaningLine> }>();
  /** Texts the service would not take, although it takes others. */
  let skipped = new Set<string>();
  /** Texts sent one at a time, because a batch with one of them was refused. */
  let alone = new Set<string>();
  /** How often the index was emptied because the vectors came back with another length. */
  let restarts = 0;

  let trouble: MeaningTrouble | null = null;
  let failures = 0;
  let retryAt = 0;
  let triedAt = 0;
  let counts = { ...NO_COUNTS };
  let waiting = 0;
  let patience = waits.politeMs;
  const calls = new Set<Promise<unknown>>();

  // ---------------------------------------------------------------------------
  // What the page is told
  // ---------------------------------------------------------------------------

  /** Nobody is told that it is off as long as it was never on. */
  let told = JSON.stringify(MEANING_OFF);
  let toldAt = 0;
  let tellLater: ReturnType<typeof setTimeout> | null = null;

  const status = (): MeaningStatus => (target === null ? { ...MEANING_OFF } : { model: target.ref, ...counts, trouble: paused ? 'paused' : trouble });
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

  /** A question that finds what the background knows already does not make it wait any longer. */
  const failed = (reason: MeaningTrouble, retryAfterMs = 0, asked = false): void => {
    const known = trouble !== null;
    trouble = reason;
    if (asked && known) return tell();
    const wait = Math.max(waits.retryMs[Math.min(failures, waits.retryMs.length - 1)] ?? 0, Math.min(retryAfterMs, LONGEST_WAIT_MS));
    failures += 1;
    retryAt = Date.now() + wait;
    tell();
    schedule(wait);
  };
  const worked = (): void => {
    failures = 0;
    retryAt = 0;
    if (trouble === null) return;
    trouble = null;
    tell();
    schedule(0);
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
  const closeIndex = (): void => {
    try {
      index?.vectors.close();
    } catch {
      // Already closed.
    }
    index = null;
    files = new Map();
  };
  const openVectors = (key: string): VectorIndex => {
    const { openDb } = deps;
    // A damaged file is thrown away once: everything in it can be made again.
    for (let attempt = 0; openDb !== undefined && indexFailures < 2 && attempt < 2; attempt += 1) {
      try {
        const db = openDb(indexFile);
        return closeIfRefused(db, () => createSqliteVectors(db, key));
      } catch (err) {
        log('the index for finding memory by meaning could not be opened', err);
        removeFiles();
      }
    }
    return createVectorsInMemory();
  };
  const vectorsFor = (key: string): VectorIndex => {
    if (index === null || index.key !== key) {
      closeIndex();
      index = { key, vectors: openVectors(key) };
    }
    return index.vectors;
  };
  /** The database failed while it was used. It is made anew, and held in memory if that happens again. */
  const indexBroke = (err: unknown): void => {
    // There is nothing simpler to fall back to than the index in memory.
    if (index?.vectors.kind === 'memory') throw err;
    log('the index for finding memory by meaning failed and is made anew', err);
    indexFailures += 1;
    closeIndex();
    removeFiles();
  };

  /**
   * The vectors come back with another length than those in the index: the model behind the name was replaced, and
   * the old numbers mean nothing beside the new ones. They go, and are made again; a service that does this all the
   * time is given up on. False when it is.
   */
  const startAfresh = (vectors: VectorIndex): boolean => {
    if (restarts >= MAX_RESTARTS) return false;
    restarts += 1;
    vectors.clear();
    files = new Map();
    return true;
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
   * differently go, and a line whose text is known from another one gets the same vector.
   */
  const bringInStep = async (vectors: VectorIndex, snapshot: readonly IndexedFile[], signal: AbortSignal): Promise<void> => {
    let since = Date.now();
    const breathe = async (): Promise<void> => {
      if (Date.now() - since < SLICE_MS) return;
      await nextTurn();
      since = Date.now();
    };
    const next = new Map<string, FileState>();
    let room = maxLines;
    let beyond = 0;
    const present = new Set<string>();
    for (const file of inOrderOfWorth(snapshot)) {
      await breathe();
      if (signal.aborted) return;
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
    for (const { scope, path } of vectors.files()) if (!present.has(fileKey(scope, path))) vectors.dropFile(scope, path);
    for (const key of parsed.keys()) if (!present.has(key)) parsed.delete(key);
    files = next;
    leftOut = beyond;
    count();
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
        if (skipped.has(hash)) now.skipped += lines.length;
      }
    }
    counts = now;
    tellSoon();
  };

  // ---------------------------------------------------------------------------
  // One request
  // ---------------------------------------------------------------------------

  const theApp = (purpose: 'memory-index' | 'memory-search'): Payer => {
    // One "task" a day, so that the limit for a task holds for a day's indexing and not for ever.
    const taskId = `${purpose}-${localDay(deps.now())}`;
    return { botId: MEANING_USER, runId: taskId, taskId, sessionId: purpose };
  };
  const allowed = (payer: Payer): ReturnType<BudgetMeterHandle['check']> => deps.meter.check({ runId: payer.runId, taskId: payer.taskId, botId: payer.botId, depth: 0, activeWorkers: 0 });

  /** Asks the service, and writes down what it used like any other model call. Never rejects. */
  const ask = async (reach: NonNullable<Target['reach']>, modelId: string, texts: readonly string[], payer: Payer, signal: AbortSignal, timeoutMs: number): Promise<EmbedResult & { tookMs: number }> => {
    const { provider, format } = reach;
    const begun = Date.now();
    triedAt = begun;
    let access: { apiKey: string | null; fetch?: typeof fetch };
    try {
      access = await deps.access(provider);
    } catch {
      access = { apiKey: null };
    }
    if (provider.auth !== 'none' && (access.apiKey === null || access.apiKey === '')) return { ok: false, reason: 'key', maybeCounted: false, tookMs: 0 };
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
    const at = Math.max(Date.now() + ms, earliest);
    if (timer !== null && timerAt <= at) return;
    if (timer !== null) clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(run, Math.max(0, at - Date.now()));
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

  /** What is sent next: a few lines, or one that has to go alone. */
  const nextBatch = (size: number): Map<string, string> => {
    const batch = new Map<string, string>();
    for (const state of files.values()) {
      for (const [hash, { text }] of state.missing) {
        if (skipped.has(hash) || batch.has(hash)) continue;
        if (alone.has(hash)) {
          if (batch.size === 0) return new Map([[hash, text]]);
          continue;
        }
        batch.set(hash, text);
        if (batch.size >= size) return batch;
      }
    }
    return batch;
  };

  async function pass(): Promise<void> {
    const chosen = target;
    const own = era;
    passStop = new AbortController();
    const signal = AbortSignal.any([own.signal, passStop.signal]);
    if (chosen === null || chosen.key === undefined || own.signal.aborted) return;
    const size = chosen.reach?.provider.local === true ? BATCH_LOCAL : BATCH_ONLINE;
    let lookedAt = 0;
    for (;;) {
      let vectors: VectorIndex;
      let batch = nextBatch(size);
      try {
        vectors = vectorsFor(chosen.key);
        if (lookedAt === 0 || filesChanged || batch.size === 0 || Date.now() - lookedAt > LOOK_AT_FILES_MS) {
          filesChanged = false;
          const snapshot = await deps.words.snapshot();
          if (own.signal.aborted) return;
          await bringInStep(vectors, snapshot, own.signal);
          lookedAt = Date.now();
          batch = nextBatch(size);
        }
      } catch (err) {
        if (own.signal.aborted) return;
        indexBroke(err);
        lookedAt = 0;
        continue;
      }
      if (signal.aborted || paused || chosen.reach === undefined) return;

      if (batch.size === 0 && trouble === null) return;
      const wait = retryAt - Date.now();
      if (wait > 0) return schedule(wait);

      try {
        await quiet(signal);
      } catch {
        return;
      }
      await deps.meter.ready();
      if (signal.aborted) return;
      const payer = theApp('memory-index');
      const verdict = allowed(payer);
      if (!verdict.allowed) {
        if (verdict.limit !== PAUSED_LIMIT) failed('budget');
        return;
      }

      const { reach } = chosen;
      const send = (texts: string[]): ReturnType<typeof ask> => tracked(ask(reach, chosen.modelId, texts, payer, signal, waits.batchMs));
      if (batch.size === 0) {
        // Nothing to send, and something was wrong: one word shows whether it still is.
        const answer = await send([PROBE]);
        if (signal.aborted) return;
        if (!answer.ok) return failed(asTrouble(answer.reason), answer.retryAfterMs);
        if (answer.tookMs > waits.searchMs) return failed('slow');
        const length = vectors.dim();
        if (length !== undefined && length !== answer.dim && !startAfresh(vectors)) return failed('bad-answer');
        return worked();
      }

      let texts = [...batch];
      let answer = await send(texts.map(([, text]) => text));
      if (signal.aborted) return;
      if (!answer.ok && answer.aboutTheTexts === true) {
        // Is it one of the lines, or everything? The shortest line, or a word where there was only one, tells.
        const shortest = texts.length > 1 ? texts.reduce((a, b) => (b[1].length < a[1].length ? b : a)) : undefined;
        const check = await send([shortest?.[1] ?? PROBE]);
        if (signal.aborted) return;
        if (!check.ok) return failed(asTrouble(check.reason), check.retryAfterMs);
        for (const [hash] of texts) if (shortest === undefined) skipped.add(hash);
        else if (hash !== shortest[0]) alone.add(hash);
        if (shortest === undefined) continue;
        answer = check;
        texts = [shortest];
      }
      if (!answer.ok) return failed(asTrouble(answer.reason), answer.retryAfterMs);

      const dim = vectors.dim();
      if (dim !== undefined && dim !== answer.dim && !startAfresh(vectors)) return failed('bad-answer');
      const fresh = new Map<string, Float32Array>();
      texts.forEach(([hash], at) => {
        const vector = answer.ok ? answer.vectors[at] : undefined;
        if (vector !== undefined) fresh.set(hash, vector);
      });
      try {
        keep(vectors, fresh);
      } catch (err) {
        indexBroke(err);
        lookedAt = 0;
      }
      // A service a search found too slow is only taken for well again when it was quick.
      if (trouble !== 'slow' || answer.tookMs <= waits.searchMs) worked();
    }
  }

  const asTrouble = (reason: Extract<EmbedResult, { ok: false }>['reason']): MeaningTrouble => (reason === 'aborted' ? 'unreachable' : reason);

  // ---------------------------------------------------------------------------
  // Searching
  // ---------------------------------------------------------------------------

  /** What lies close to the question in meaning, nearest first, or null when that cannot be said. Never rejects. */
  const byMeaning = async (chosen: Target, scope: MemoryScopeId, question: string, by: Payer | undefined, step: { asking: boolean }): Promise<MemorySearchHit[] | null> => {
    const { key, reach, modelId } = chosen;
    if (key === undefined || reach === undefined) return null;
    const own = era;
    try {
      const vectors = vectorsFor(key);
      // Nothing to compare with yet, so there is nothing to ask for either.
      if (vectors.dim() === undefined) return null;
      await deps.meter.ready();
      if (own.signal.aborted) return null;
      const verdict = allowed(by ?? theApp('memory-search'));
      if (!verdict.allowed) {
        // A limit of this one bot or task is its own affair; the page speaks of what holds for the app.
        const forAll = allowed(theApp('memory-search'));
        if (!forAll.allowed && forAll.limit !== PAUSED_LIMIT) failed('budget', 0, true);
        return null;
      }
      // One that was already found too slow is still out: this one would only wait for nothing as well.
      if (waiting >= MAX_WAITING || (waiting > 0 && trouble === 'slow')) return null;
      waiting += 1;
      step.asking = true;
      const answer = await tracked(ask(reach, modelId, [clipText(question)], by ?? theApp('memory-search'), own.signal, waits.lateMs)).finally(() => (waiting -= 1));
      step.asking = false;
      if (own.signal.aborted) return null;
      if (!answer.ok) {
        failed(asTrouble(answer.reason), answer.retryAfterMs, true);
        return null;
      }
      if (answer.tookMs > waits.searchMs) {
        // Too late for this question. It may have been loading the model, so it is asked again soon.
        retryAt = 0;
        schedule(0);
        return null;
      }
      const vector = answer.vectors[0];
      if (vector === undefined || vectors.dim() !== vector.length) {
        if (startAfresh(vectors)) schedule(0);
        else failed('bad-answer', 0, true);
        return null;
      }
      worked();
      const now = new Map((await deps.words.snapshot()).map((file) => [fileKey(file.scope, file.path), file]));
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
      // The words come from the file, as in every search. The index holds none, and the service sent none.
      return near.flatMap(({ scope: inScope, path, line, score }) => {
        const found = lineNow(inScope, path, line);
        return found === undefined ? [] : [{ scope: inScope, path, line, snippet: snippetOf(found.shown), score }];
      });
    } catch (err) {
      if (own.signal.aborted) return null;
      try {
        indexBroke(err);
        schedule(0);
      } catch {
        log('finding memory by meaning: a search failed', err);
      }
      return null;
    }
  };

  const search: MeaningSearch['search'] = async (scope, query, limit, by) => {
    const chosen = target;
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
    const near = await Promise.race([byMeaning(chosen, scope, question, by, step), late]);
    clearTimeout(bell);
    if (near === 'late' && step.asking && target === chosen) failed('slow', 0, true);
    return near === null || near === 'late' || near.length === 0 ? words.slice(0, max) : mergeByRank([words, near], max);
  };

  // ---------------------------------------------------------------------------
  // The owner's choice
  // ---------------------------------------------------------------------------

  const take = (next: Target | null): void => {
    era.abort();
    era = new AbortController();
    const other = target !== null && target.key !== next?.key;
    target = next;
    trouble = next !== null && next.reach === undefined ? 'no-service' : null;
    failures = 0;
    retryAt = 0;
    skipped = new Set();
    alone = new Set();
    restarts = 0;
    counts = { ...NO_COUNTS };
    files = new Map();
    if (next === null || (other && next.key !== undefined)) {
      // Off, or another model: what the old one made is of no use to anybody.
      closeIndex();
      parsed = new Map();
      indexFailures = 0;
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
      take(targetOf(deps.settings()));
      schedule(0);
    },

    search,
    status,

    look() {
      if (trouble !== null && Date.now() - triedAt > LOOK_AGAIN_MS) {
        retryAt = 0;
        schedule(0);
      }
      return status();
    },

    memoryChanged() {
      filesChanged = true;
      schedule(waits.changeMs);
    },

    settingsChanged() {
      if (stopped || !started) return;
      const settings = deps.settings();
      const wasPaused = paused;
      paused = settings.background.paused;
      if (paused && !wasPaused) passStop.abort();
      const next = targetOf(settings);
      if (next?.identity !== target?.identity) take(next);
      else if (trouble !== null && trouble !== 'no-service') retryAt = 0;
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
