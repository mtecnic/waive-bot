/**
 * Notices a model going round in circles, in two tiers.
 *
 * Blocking tier (from the earlier project): only an exact repeat of a
 * call, with nothing changed in between, is ever refused. A file change
 * forgets the repeats it could affect, so "edit, run the check, edit, run the
 * check" (the commonest correct workflow, where the command is identical by
 * necessity) is never a loop. A command counts as a change of unknown scope
 * for every other call, and a call whose result has left the model's view is
 * forgotten: neither is "nothing changed".
 *
 * Advisory tier (from the earlier project): counters that key on
 * what came back rather than on what was asked. They only ever add a note for
 * the model; none of them stops, changes or delays a call.
 *
 * Pure logic: no clock, no files, no I/O. One instance per turn; `serialize`
 * gives plain JSON so the counters survive a pause and later rounds.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/canonical';
import { NEUTRAL_STATUSES } from '../../shared/tools';
import type { CallGuard, GuardConfig, GuardVerdict, PendingCall } from '../contracts';

/** A second identical call of these is answered from the first: the answer cannot have changed. */
const SEARCH_TOOLS = new Set(['search_files', 'memory_search', 'web_search']);
/** Never paused by the breaker: reading is how a model recovers from the failures that trip it. */
const READ_TOOLS = new Set(['read_file', 'list_files', 'search_files', 'memory_search']);
/** Repeats of these are the read tracker's to answer, so no "second identical call" note is added here. */
const FILE_READ_TOOLS = new Set(['read_file', 'list_files']);
/** The model's own notes. They are not work: they neither count as repetition nor break a run of it. */
const BOOKKEEPING_TOOLS = new Set(['manage_todos', 'notes']);
/** Tools that fetch one named thing, counted per path or address however the call was spelled. */
const FETCH_TOOLS = new Set(['read_file', 'web_fetch']);
/** A successful one of these brings a paused edit_file back at once: a fresh read is what the failing edit needed. */
const REVIVES_EDIT = new Set(['read_file', 'write_file']);

const RECOVERY_HINTS: Record<string, string> = {
  edit_file:
    'Read the file again with read_file (its content may differ from what you expect), then copy the text to replace from that fresh read.',
  write_file: 'Check the exact path with list_files; the folder may differ from what you assumed.',
  read_file: 'The file has not changed. Work from the copy you already have, or read a specific range of lines.',
  list_files: 'The folder has not changed. Work from the listing you already have.',
  search_files: 'Change the search words or the folder, or read one of the files it already found.',
  run_command: 'Running it again will print the same thing. Change something first, or read the output you already have for what it says.',
  web_fetch: 'The page will be the same. Use what was fetched, or look for the information at a different address.',
  memory_search: 'Search for different words, or carry on without it.',
  web_search: 'The results will be the same. Open one of the pages it already found, or search for something genuinely different.',
  delegate: 'Give the helper a narrower, different task, or do the work directly.',
};

const SEARCH_STOPWORDS = new Set('the a an of on for in to and or with best top latest current 2024 2025 2026 2027'.split(' '));
/** Near-duplicate queries remembered per turn. */
const SEARCH_MEMORY = 60;
/** Share of a query's words that may already have been searched before the model is told so. */
const SEARCH_OVERLAP = 0.65;
/** Cap on what is remembered per turn, so saved state stays small however long a turn runs. */
const MAX_TRACKED = 400;

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Tool name plus a hash of the canonical (key-sorted) arguments: two calls
 * with the same key are the same call however the model ordered the fields.
 */
export function callKey(name: string, args: unknown): string {
  let canonical: string;
  try {
    canonical = canonicalJson(args === undefined || args === null ? {} : args);
  } catch {
    canonical = String(args);
  }
  return `${name}:${sha(canonical).slice(0, 16)}`;
}

/**
 * Durations, clock times and object addresses: the parts of an outcome that
 * differ on every run of the same command and say nothing about whether
 * anything moved. `1 failed, 41 passed in 2.03s` and `... in 1.98s` are the
 * same answer; a turn in the earlier project produced 22 "different" results
 * from 17 identical verdicts until these were normalised.
 */
const VOLATILE =
  /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins)\b|\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}\S*|\b\d{2}:\d{2}:\d{2}\b|\b0x[0-9a-f]{6,}\b/g;

/**
 * A short signature of a result, with volatile parts (timings, clock times,
 * addresses) left out, to recognise "the same outcome". Only the first 2,000
 * characters count, so the per-result tail of a long output never reaches
 * the hash. Counts are kept on purpose: "1 failed" and "3 failed" must
 * differ, because that difference is the progress.
 */
export function outcomeSignature(text: string): string {
  return sha(text.trim().slice(0, 2000).replace(VOLATILE, '<t>')).slice(0, 16);
}

interface Target {
  tool: string;
  /** A path argument as written, tidied; '' is the workspace root. */
  path?: string;
  url?: string;
}

interface Announced {
  count: number;
  said: number[];
}

interface GuardState {
  iteration: number;
  counts: Record<string, number>;
  targets: Record<string, Target>;
  /** key -> id of the latest call with these arguments whose successful result went into the conversation. */
  answered: Record<string, string>;
  /** Call ids whose result has been stubbed out of the model's view. */
  evicted: string[];
  blockIterations: number[];
  failures: Record<string, number>;
  pausedUntil: Record<string, number>;
  recent: string[];
  alternation: Announced;
  outcomes: Record<string, { signature: string; count: number; said: number[] }>;
  sameError: { signature: string; count: number; actions: string[]; said: number[] };
  errorRun: { count: number; actions: string[]; said: number[] };
  tally: Record<string, { count: number; actions: string[]; said: boolean }>;
  fetches: Record<string, { count: number; said: boolean }>;
  searches: string[][];
  pending: string[];
}

function freshState(): GuardState {
  return {
    iteration: 0,
    counts: {},
    targets: {},
    answered: {},
    evicted: [],
    blockIterations: [],
    failures: {},
    pausedUntil: {},
    recent: [],
    alternation: { count: 0, said: [] },
    outcomes: {},
    sameError: { signature: '', count: 0, actions: [], said: [] },
    errorRun: { count: 0, actions: [], said: [] },
    tally: {},
    fetches: {},
    searches: [],
    pending: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Saved state comes from a file. It is taken back only when every field has
 * the expected basic shape; anything else starts the guard afresh, which
 * costs a few notes and can never block a legitimate call.
 */
function restore(saved: unknown): GuardState {
  const fresh = freshState();
  if (!isRecord(saved)) return fresh;
  try {
    const copy = JSON.parse(JSON.stringify(saved)) as Record<string, unknown>;
    for (const key of Object.keys(fresh) as (keyof GuardState)[]) {
      const want = fresh[key];
      const got = copy[key];
      const sameShape = Array.isArray(want) ? Array.isArray(got) : typeof want === 'number' ? typeof got === 'number' && Number.isFinite(got) : isRecord(got);
      if (!sameShape) return freshState();
    }
    const state = copy as unknown as GuardState;
    const numbers = (list: unknown): boolean => Array.isArray(list) && list.every((n) => typeof n === 'number');
    const strings = (list: unknown): boolean => Array.isArray(list) && list.every((s) => typeof s === 'string');
    if (!numbers(state.blockIterations) || !strings(state.recent) || !strings(state.evicted) || !strings(state.pending)) return freshState();
    if (!numbers(state.alternation.said) || typeof state.alternation.count !== 'number') return freshState();
    if (!strings(state.sameError.actions) || !numbers(state.sameError.said) || typeof state.sameError.count !== 'number') return freshState();
    if (!strings(state.errorRun.actions) || !numbers(state.errorRun.said) || typeof state.errorRun.count !== 'number') return freshState();
    if (!Object.values(state.counts).every((n) => typeof n === 'number')) return freshState();
    if (!Object.values(state.failures).every((n) => typeof n === 'number')) return freshState();
    if (!Object.values(state.pausedUntil).every((n) => typeof n === 'number')) return freshState();
    if (!Object.values(state.outcomes).every((o) => isRecord(o) && typeof o.count === 'number' && numbers(o.said))) return freshState();
    if (!Object.values(state.tally).every((o) => isRecord(o) && typeof o.count === 'number' && strings(o.actions))) return freshState();
    if (!Object.values(state.fetches).every((o) => isRecord(o) && typeof o.count === 'number')) return freshState();
    if (!state.searches.every(strings)) return freshState();
    return state;
  } catch {
    return freshState();
  }
}

/** A path as the guard compares it: forward slashes, no leading './' or '/', no trailing '/'; '' for the root. */
function tidyPath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '')
    .replace(/^\.$/, '');
}

function targetOf(name: string, args: unknown): Target {
  const a = isRecord(args) ? args : {};
  const text = (key: string): string | undefined => (typeof a[key] === 'string' ? a[key] : undefined);
  const url = text('url');
  if (url !== undefined) return { tool: name, url };
  const path = text('path') ?? text('file') ?? text('directory') ?? text('dir') ?? text('folder');
  if (path !== undefined) return { tool: name, path: tidyPath(path) };
  // A listing or a search with no folder named is about the whole workspace.
  if (name === 'list_files' || name === 'search_files') return { tool: name, path: '' };
  return { tool: name };
}

/**
 * Whether a change to `changed` (an absolute path) could alter what a call
 * about `target` returns. The guard does not know the workspace root, so a
 * relative target is matched against the end of the changed path. A wrong
 * "yes" only lets one repeat run; a wrong "no" would block real work, so
 * every doubtful case answers yes.
 */
function touches(target: Target, changed: string): boolean {
  if (target.url !== undefined) return false;
  if (target.path === undefined) return true;
  const p = target.path;
  if (p === '') return true;
  const c = tidyPath(changed);
  const tail = p.startsWith('/') ? p : `/${p}`;
  if (c === p || c.endsWith(tail)) return true;
  // A listing or a search of a folder sees changes anywhere below it.
  if (c.includes(`${tail}/`) || c.startsWith(`${p}/`)) return true;
  // A change to a folder covers what is inside it.
  return p.startsWith(`${c}/`);
}

/** The highest rung of `ladder` that `count` has reached and that has not been said yet. */
function reached(count: number, ladder: readonly number[], said: number[]): number | undefined {
  let highest: number | undefined;
  for (const rung of ladder) if (count >= rung && (highest === undefined || rung > highest)) highest = rung;
  if (highest === undefined || said.includes(highest)) return undefined;
  said.push(highest);
  return highest;
}

function searchTokens(args: unknown): string[] {
  const a = isRecord(args) ? args : {};
  const query = [a['query'], a['pattern'], a['q']].find((v): v is string => typeof v === 'string') ?? '';
  const words = query.toLowerCase().match(/[a-z0-9.-]+/g) ?? [];
  const tokens = new Set(words.filter((w) => !SEARCH_STOPWORDS.has(w)).map((w) => (w.length > 3 ? w.replace(/s+$/, '') : w)));
  return [...tokens];
}

function trimRecord<T>(record: Record<string, T>): void {
  const keys = Object.keys(record);
  // Insertion order is age: the oldest entries are the ones a long turn no longer needs.
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_TRACKED))) delete record[key];
}

/** What the loop writes to the audit log when the guard answered a call in place of the executor. */
export interface GuardAudit {
  kind: 'guard';
  tool: string;
  status: 'blocked' | 'skipped' | 'paused' | 'halt';
  detail: string;
  payloadHash: string;
}

export interface GuardVerdictWithAudit extends GuardVerdict {
  /** Present for every block and skip: the guard bypasses the executor, so the loop must record it. */
  audit?: GuardAudit;
}

export interface CallGuardWithView extends CallGuard {
  check(call: PendingCall): GuardVerdictWithAudit;
  /** The results of these calls were stubbed out of the model's view: an identical call, of any tool, must be able to run again. */
  markEvicted(callIds: readonly string[]): void;
  /**
   * Something may have changed files without saying which (a command ran; a helper reported no file list).
   * Repeats of anything about the workspace are forgotten, except the call that caused it.
   */
  onUnknownMutation(by?: PendingCall): void;
}

export function createCallGuard(config: GuardConfig, saved?: unknown): CallGuardWithView {
  const s = restore(saved);
  const advisory = config.advisory;

  const liveBlocks = (): number => s.blockIterations.filter((at) => s.iteration - at < config.blockDecayIterations).length;

  const advise = (text: string, out: string[]): void => {
    out.push(text);
    if (!s.pending.includes(text)) s.pending.push(text);
  };

  const unpause = (tool: string): void => {
    delete s.pausedUntil[tool];
    s.failures[tool] = 0;
  };

  const nearDuplicateSearch = (args: unknown): boolean => {
    const tokens = searchTokens(args);
    if (tokens.length === 0) return false;
    const hasDigit = (t: string): boolean => /\d/.test(t);
    const entities = tokens.filter(hasDigit);
    let similar = false;
    for (const prior of s.searches) {
      const priorSet = new Set(prior);
      const shared = tokens.filter((t) => priorSet.has(t)).length;
      const containment = shared / Math.max(1, Math.min(tokens.length, prior.length));
      // Queries about different numbered things (a version, a year, an id) are different questions.
      const sameEntities = entities.length > 0 ? entities.every((e) => priorSet.has(e)) : !prior.some(hasDigit);
      if (containment > SEARCH_OVERLAP && sameEntities) {
        similar = true;
        break;
      }
    }
    s.searches.push(tokens);
    if (s.searches.length > SEARCH_MEMORY) s.searches = s.searches.slice(-SEARCH_MEMORY);
    return similar;
  };

  const audit = (call: PendingCall, key: string, status: GuardAudit['status'], detail: string): GuardAudit => ({
    kind: 'guard',
    tool: call.name.slice(0, 64),
    status,
    detail,
    payloadHash: key.slice(key.lastIndexOf(':') + 1),
  });

  return {
    setIteration(n) {
      if (!Number.isFinite(n)) return;
      s.iteration = n;
      // A block stops counting towards the halt once it is old: one early loop must not end a long run.
      s.blockIterations = s.blockIterations.filter((at) => n - at < config.blockDecayIterations);
      for (const [tool, until] of Object.entries(s.pausedUntil)) if (n >= until) unpause(tool);
    },

    check(call) {
      const name = call.name;
      if (BOOKKEEPING_TOOLS.has(name)) return { action: 'run' };
      const key = callKey(name, call.args);
      const count = (s.counts[key] ?? 0) + 1;
      s.counts[key] = count;
      s.targets[key] = targetOf(name, call.args);
      trimRecord(s.counts);
      trimRecord(s.targets);

      if (count >= config.blockAt) {
        s.blockIterations.push(s.iteration);
        const hint = RECOVERY_HINTS[name] ?? 'Use the result you already have, or try a different approach.';
        return {
          action: 'block',
          text:
            `NOT DONE: this is the same ${name} call, with the same arguments, for the ${count === 3 ? 'third' : `${count}th`} time, ` +
            `and nothing has changed since the last one, so it was not run. Sending it again will be blocked again. ${hint}`,
          audit: audit(call, key, liveBlocks() >= config.haltBlocks ? 'halt' : 'blocked', `identical call ${count}; ${liveBlocks()} recent blocks`),
        };
      }

      if (count === 2 && SEARCH_TOOLS.has(name)) {
        const first = s.answered[key];
        if (first !== undefined && s.evicted.includes(first)) {
          // The first answer has been stubbed out of view, so this is a first call again: the search has to run.
          s.counts[key] = 1;
          delete s.answered[key];
          return { action: 'run' };
        }
        // Skipped only while there is an answer to point at. A search that never succeeded falls through and runs.
        if (first !== undefined) {
          return {
            action: 'skip',
            text:
              `NOT DONE: you already ran ${name} with exactly these arguments, and its results are already in your context above. ` +
              'Use those results. To learn something new, change the search.',
            audit: audit(call, key, 'skipped', 'identical search; first result still in view'),
          };
        }
      }

      const until = s.pausedUntil[name];
      if (until !== undefined) {
        const left = Math.max(1, until - s.iteration);
        const hint = RECOVERY_HINTS[name] ?? 'Carry on with other steps meanwhile.';
        // Not a repeat of this call: a paused tool must not push the model towards the block threshold.
        s.counts[key] = count - 1;
        return {
          action: 'block',
          text:
            // No count of steps in the text (X-43): a model told how many steps are left starts managing the number.
            // The figure is in the audit line only.
            `NOT DONE: ${name} failed several times in a row, so it is paused for now; ` +
            `do other steps first and use it again later in this task. Look at its last errors first: the same call will fail the same way. ${hint}`,
          audit: audit(call, key, 'paused', `paused after ${config.breakerFailures} failures; ${left} steps left`),
        };
      }

      if (count === 2 && !FILE_READ_TOOLS.has(name)) {
        return {
          action: 'run',
          note: `This was your second identical ${name} call in this task. If it gives the same result as before, change your approach instead of sending it again: a third identical call will not be run.`,
        };
      }
      if (SEARCH_TOOLS.has(name) && nearDuplicateSearch(call.args)) {
        return {
          action: 'run',
          note: `That ${name} search is very similar to one you already ran in this task, and its results are above. Search again only for something genuinely new.`,
        };
      }
      return { action: 'run' };
    },

    record(call, result) {
      const name = call.name;
      const out: string[] = [];
      // The model's own notes are transparent: a list update between two identical searches must not hide the repeat.
      if (BOOKKEEPING_TOOLS.has(name)) return out;
      const key = callKey(name, call.args);
      // The call did not run because of a rule, an answer, a limit or a stop. That says nothing about the tool.
      if (NEUTRAL_STATUSES.includes(result.status)) {
        // A read the read tracker answered ("that copy is still above; asking again will read it once more") was
        // never run, so it is not a repeat: counting it blocked the very next call the answer had invited.
        if (result.status === 'skipped' && FILE_READ_TOOLS.has(name)) {
          const counted = s.counts[key] ?? 0;
          if (counted <= 1) {
            delete s.counts[key];
            delete s.targets[key];
          } else s.counts[key] = counted - 1;
        }
        return out;
      }

      // A command that exits non-zero ran and reported: a search that finds nothing exits 1. That is a result.
      const failed = !result.ok && typeof result.meta?.exitCode !== 'number';

      // Breaker.
      if (!failed) {
        s.failures[name] = 0;
        if (result.ok && REVIVES_EDIT.has(name) && s.pausedUntil['edit_file'] !== undefined) unpause('edit_file');
        if (result.ok) {
          // The newest copy is the one that matters: when it leaves the model's view, the call is forgotten.
          delete s.answered[key];
          s.answered[key] = call.id;
          trimRecord(s.answered);
        }
      } else if (!READ_TOOLS.has(name)) {
        const n = (s.failures[name] ?? 0) + 1;
        s.failures[name] = n;
        if (n >= config.breakerFailures) s.pausedUntil[name] = s.iteration + config.breakerPause + 1;
      }

      // Every counter is updated before any is consulted: a note that returned early would leave the others blind to this call.

      // A-B-A-B between two calls is as stuck as repeating one.
      const previous = s.recent[s.recent.length - 1];
      const before = s.recent[s.recent.length - 2];
      s.alternation.count = before === key && previous !== undefined && previous !== key ? s.alternation.count + 1 : 0;
      if (s.alternation.count === 0) s.alternation.said = [];
      s.recent.push(key);
      if (s.recent.length > advisory.alternationWindow) s.recent = s.recent.slice(-advisory.alternationWindow);

      const signature = `${name}:${outcomeSignature(result.modelText)}`;

      // The same call returning the same thing. Counted per call, so other tools in between do not break the run.
      const run = s.outcomes[key];
      const outcome = run !== undefined && run.signature === signature ? run : { signature, count: 0, said: [] as number[] };
      outcome.count += 1;
      s.outcomes[key] = outcome;
      trimRecord(s.outcomes);

      // The two counters that do not key on the call. Any success clears both: whatever it was, the model got past it.
      if (!failed) {
        s.errorRun = { count: 0, actions: [], said: [] };
        s.sameError = { signature: '', count: 0, actions: [], said: [] };
      } else {
        s.errorRun.count += 1;
        if (!s.errorRun.actions.includes(key)) s.errorRun.actions.push(key);
        if (s.sameError.signature !== signature) s.sameError = { signature, count: 0, actions: [], said: [] };
        s.sameError.count += 1;
        if (!s.sameError.actions.includes(key)) s.sameError.actions.push(key);
      }

      // One exact result, over and over, however it was asked for and whatever happened in between.
      let tally: GuardState['tally'][string] | undefined;
      if (advisory.tallyTools.includes(name)) {
        tally = s.tally[signature] ?? { count: 0, actions: [], said: false };
        tally.count += 1;
        if (!tally.actions.includes(key)) tally.actions.push(key);
        s.tally[signature] = tally;
        trimRecord(s.tally);
      }

      // Visits to one file or address, whatever range or spelling each call used.
      let fetched: { resource: string; entry: GuardState['fetches'][string] } | undefined;
      if (FETCH_TOOLS.has(name)) {
        const target = targetOf(name, call.args);
        const resource = result.meta?.read?.[0] ?? target.url ?? target.path;
        if (resource !== undefined && resource !== '') {
          const entry = s.fetches[resource] ?? { count: 0, said: false };
          entry.count += 1;
          s.fetches[resource] = entry;
          trimRecord(s.fetches);
          fetched = { resource, entry };
        }
      }

      // At most one note per result, most specific first.
      const sameResultAt = reached(outcome.count, failed ? advisory.sameResultErrorAt : advisory.sameResultSuccessAt, outcome.said);
      if (sameResultAt !== undefined) {
        advise(
          failed
            ? `${name} has now failed ${outcome.count} times with the same error, including after your changes in between: whatever you changed is not reaching it. Read the error text again before calling it once more.`
            : `${name} has returned the same output ${outcome.count} times, including after your changes: what you are changing is not affecting what this call sees.`,
          out,
        );
      } else if (failed && s.sameError.actions.length >= 2 && reached(s.sameError.count, advisory.sameErrorAt, s.sameError.said) !== undefined) {
        // One call repeating one error is the counter above; this is the same answer to calls that never repeated.
        advise(
          `The last ${s.sameError.count} tool calls all failed with the same error although you changed the arguments each time. The arguments are not what it objects to: read the error text and change what it names, or do something else.`,
          out,
        );
      } else if (failed && s.errorRun.actions.length >= 2 && reached(s.errorRun.count, advisory.consecutiveFailuresAt, s.errorRun.said) !== undefined) {
        advise(
          `${s.errorRun.count} tool calls in a row have failed, with nothing succeeding in between. Read the last few errors together; if they name a limit rather than a mistake, say so and work within it.`,
          out,
        );
      } else if (tally !== undefined && tally.count >= advisory.tallyAt && !tally.said) {
        tally.said = true;
        advise(
          `You have had the same result back ${tally.count} times in this task, ${tally.actions.length > 1 ? 'from different commands' : 'from the same command'}. What you are changing is not changing that answer: read it once more in full, and if it is telling you something you have been working around, say so.`,
          out,
        );
      } else if (fetched !== undefined && fetched.entry.count >= advisory.fetchAt && !fetched.entry.said) {
        fetched.entry.said = true;
        advise(
          `You have now fetched the same ${name === 'web_fetch' ? 'address' : 'file'} ${fetched.entry.count} times in this task (different ranges or spellings included). If you still need it, read it once in full and note what you need from it.`,
          out,
        );
      } else {
        const repeats = Math.floor((s.alternation.count + 2) / 2);
        if (s.alternation.count > 0 && reached(repeats, advisory.alternationAt, s.alternation.said) !== undefined) {
          advise(
            `The same two tool calls have alternated ${repeats} times without anything changing. Going back and forth between them makes no more progress than repeating one: re-read what they returned and take a different approach, or conclude.`,
            out,
          );
        }
      }
      return out;
    },

    onMutation(paths) {
      if (paths.length === 0) return;
      // Something changed on disk: a repeat of anything it could affect is new work, not a loop.
      for (const key of Object.keys(s.counts)) {
        const target = s.targets[key];
        if (target !== undefined && !paths.some((changed) => touches(target, changed))) continue;
        delete s.counts[key];
        delete s.targets[key];
        delete s.answered[key];
      }
      // A landed edit makes the back-and-forth before it prove nothing. The outcome counters are left alone on
      // purpose: the same failure arriving after the edit is exactly the evidence they exist to catch.
      s.recent = [];
      s.alternation = { count: 0, said: [] };
    },

    advisories() {
      const out = s.pending;
      s.pending = [];
      return out;
    },

    halt: () => liveBlocks() >= config.haltBlocks,

    onUnknownMutation(by) {
      // A command (or a helper that named no files) may have changed anything in the workspace. Every call
      // about the workspace is new work again; only a web address cannot have been changed by it. The call
      // that did it keeps its own count, so one command sent over and over with nothing else in between is
      // still an exact repeat. The back-and-forth counter is left alone: it is advice only, and two commands
      // alternating for ever is exactly what it is there to mention.
      const own = by === undefined ? undefined : callKey(by.name, by.args);
      for (const key of Object.keys(s.counts)) {
        if (key === own || s.targets[key]?.url !== undefined) continue;
        delete s.counts[key];
        delete s.targets[key];
        delete s.answered[key];
      }
    },

    markEvicted(callIds) {
      const gone = new Set(callIds);
      for (const id of callIds) if (!s.evicted.includes(id)) s.evicted.push(id);
      if (s.evicted.length > MAX_TRACKED) s.evicted = s.evicted.slice(-MAX_TRACKED);
      // The result is no longer in front of the model, so asking for it again is not a loop, whatever the
      // tool: a read, a listing, a fetch or a command whose output was replaced by a placeholder that says
      // "run it again if you need the exact text" must then be allowed to run. Without this, the third
      // identical read was refused with "work from the copy you already have" when no copy was left.
      for (const [key, id] of Object.entries(s.answered)) {
        if (!gone.has(id)) continue;
        delete s.counts[key];
        delete s.targets[key];
        delete s.answered[key];
      }
    },

    serialize: () => JSON.parse(JSON.stringify(s)) as unknown,
  };
}
