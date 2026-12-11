import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../../workspace/revisions';

/**
 * Time limits for commands learned from how long the same kind of command
 * took before on this computer (ledger row P-213), instead of left to a
 * model's guess. In the earlier project the model chose ten different
 * limits over 169 calls and left the field empty on 91 of them: it cannot
 * know how long this project's tests take, and the app has watched them run.
 *
 * Kinds and durations only are kept (`timing/commands.json`): never a
 * command line, an argument, a folder name or output. A kind is a program
 * name with at most its sub-command ("npm-test", "cargo-build"), and one
 * that does not look like a plain name is not kept at all.
 */
export interface CommandTimingStore {
  /** Durations of earlier finished runs of one kind, newest last, in milliseconds. */
  history(kind: string, workspace?: string): number[];
  /** The limits at which earlier runs of one kind were stopped, newest last, in milliseconds. */
  kills(kind: string, workspace?: string): number[];
  /** Records how long one run took and how it ended. Never throws. */
  record(kind: string, sample: { durationMs: number; timedOut: boolean; exitCode: number | null }, workspace?: string): void;
  flush(): Promise<void>;
}

/** Below this many finished runs the slowest one is noise, and the asked-for limit stays. */
export const TIMING_MIN_SAMPLES = 3;
/** Two stops before a command is believed to be slow rather than broken once. */
export const TIMING_MIN_KILLS = 2;
/**
 * Earlier runs are multiplied by this. Generous on purpose: a limit that is
 * too short costs a stopped command and a wasted step, one that is too long
 * is bounded by the policy's maximum.
 */
export const TIMING_SAFETY_FACTOR = 2.5;
/** Smaller than the factor above: "it needed more than this" is weaker evidence than a duration. */
export const TIMING_KILL_FACTOR = 1.5;
/** Kept per kind, and kinds per workspace, and workspaces: the file stays small whatever a bot runs. */
const MAX_SAMPLES = 40;
const MAX_KINDS = 200;
const MAX_WORKSPACES = 64;
const KIND_PATTERN = /^[a-z0-9][a-z0-9._+-]{0,47}$/;
const WRITE_DELAY_MS = 500;

// Not the command, only how one gets to it.
const NAVIGATION = new Set(['cd', 'pushd', 'popd', 'export', 'source', '.', 'true', ':', 'set', 'unset']);
const NAVIGATION_POWERSHELL = new Set(['cd', 'chdir', 'sl', 'set-location', 'push-location', 'pop-location', 'pushd', 'popd', '.', 'set-item', 'set-variable', 'sv', 'set-strictmode', 'import-module', 'ipmo']);
// Wrappers that run something else: `timeout 60 npx vitest run` is a vitest run. Counting it as `timeout` was a
// sixth of one recorded session's commands, which is why its tests never gathered three samples.
const WRAPPERS = new Set(['timeout', 'nohup', 'time', 'env', 'stdbuf', 'nice', 'command', 'exec']);
// `&` runs what follows; the others time or start it.
const WRAPPERS_POWERSHELL = new Set(['&', 'measure-command', 'start-process', 'saps', 'start', 'invoke-expression', 'iex']);
// A trailing filter says nothing about how long the pipeline took: `... | tail -5` is not a `tail` command.
const FILTERS = new Set(['tail', 'head', 'wc', 'sort', 'uniq', 'cut', 'tr', 'tee', 'less', 'cat', 'xargs']);
const FILTERS_POWERSHELL = new Set([
  'select-object', 'select', 'where-object', 'where', '?', 'foreach-object', 'foreach', '%', 'sort-object', 'sort', 'measure-object', 'measure', 'out-string', 'out-file', 'out-null', 'out-host',
  'tee-object', 'tee', 'get-content', 'gc', 'cat', 'type', 'format-table', 'ft', 'format-list', 'fl', 'write-output', 'write-host', 'echo',
]);
// Programs whose first argument is what really runs: `npm run build` and `npm run lint` are not one kind.
const RUNNERS = new Set(['npm', 'npx', 'yarn', 'pnpm', 'uv', 'poetry', 'pipenv', 'python', 'python3', 'py', 'node', 'bun', 'cargo', 'go', 'make', 'docker', 'dotnet']);
const SUBCOMMAND_RUNNERS = new Set(['npx', 'yarn', 'pnpm', 'cargo', 'go', 'docker', 'make', 'dotnet']);
const DURATION = /^[\d.]+[smhd]?$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Words of one piece of a command line, quotes removed. Unbalanced quotes fall back to splitting on spaces: models write half-quoted lines all the time. */
function words(segment: string, powershell: boolean): string[] {
  const out: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && !powershell && i + 1 < segment.length) {
        i += 1;
        current += segment[i] as string;
      } else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(current);
      current = '';
      started = false;
    } else if (ch === '\\' && !powershell && i + 1 < segment.length) {
      i += 1;
      current += segment[i] as string;
      started = true;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote !== null) return segment.split(/\s+/).filter((word) => word !== '');
  if (started) out.push(current);
  return out;
}

/** The program's own name: no folder, lower case, and on Windows no `.exe`. */
function baseName(token: string, powershell: boolean): string {
  const name = (token.split(/[\\/]/).pop() ?? '').toLowerCase();
  return powershell ? name.replace(/\.(exe|cmd|bat|ps1)$/, '') : name;
}

/** Drops `timeout 60`, `nohup`, `env FOO=1` and the like to reach the command they run. */
function stripWrappers(tokens: string[], powershell: boolean): string[] {
  let rest = tokens;
  for (;;) {
    // `FOO=1 npm test`: the assignment is not the program (and its value is nobody's business).
    while (rest[0] !== undefined && ASSIGNMENT.test(rest[0])) rest = rest.slice(1);
    const first = rest[0];
    if (first === undefined) return rest;
    const program = baseName(first, powershell);
    if (!WRAPPERS.has(program) && !(powershell && WRAPPERS_POWERSHELL.has(program))) return rest;
    rest = rest.slice(1);
    // What belongs to the wrapper and not to the command: its flags, a bare duration, an opening brace, assignments.
    while (rest[0] !== undefined && (rest[0].startsWith('-') || DURATION.test(rest[0]) || rest[0] === '{' || ASSIGNMENT.test(rest[0]))) rest = rest.slice(1);
    if (rest[0]?.startsWith('{') === true) rest = [rest[0].slice(1), ...rest.slice(1)].filter((word) => word !== '');
  }
}

/** The program that decides how long this piece takes. */
function unwrap(tokens: string[], powershell: boolean): string {
  const program = baseName(tokens[0] ?? '', powershell);
  if (!RUNNERS.has(program) || tokens.length < 2) return program;
  // `-m` is the argument that matters, so flags cannot simply be dropped first: that turned `python3 -m pytest`
  // into plain `python3`, the kind every throwaway one-liner also lands in.
  if (tokens[1] === '-m' && tokens[2] !== undefined) return `py-${baseName(tokens[2], powershell)}`;
  const rest = tokens.slice(1).filter((token) => !token.startsWith('-'));
  const second = rest[0] === undefined ? undefined : baseName(rest[0], powershell);
  if (second === undefined) return program;
  const third = rest[1] === undefined ? undefined : baseName(rest[1], powershell);
  if ((program === 'uv' || program === 'poetry' || program === 'pipenv') && second === 'run' && third !== undefined) return third;
  if (program === 'npm' && (second === 'run' || second === 'run-script') && third !== undefined) return `npm-${third}`;
  if (program === 'npm' && (second === 'test' || second === 'start' || second === 'install' || second === 'ci')) return `npm-${second}`;
  if (SUBCOMMAND_RUNNERS.has(program)) return `${program}-${second}`;
  return program;
}

/** Everything after a heredoc or here-string marker is data, not commands: `cat > f.py <<'EOF'` with a Python body was once counted as `import`. */
function withoutBodies(command: string, powershell: boolean): string {
  const at = powershell ? command.search(/@['"]\s*\r?\n/) : command.indexOf('<<');
  return at < 0 ? command : command.slice(0, at);
}

/**
 * What kind of command this is, as a short stable key: the program and its
 * sub-command ("npm-test", "cargo-build", "pytest"), never its arguments.
 * Where a line changes folder first and filters the output last
 * (`cd app && npm run build 2>&1 | tail -5`), the kind is the command in
 * the middle: counting by the first word put 44 % of the earlier project's
 * commands under `cd` and learned a limit that fitted none of them.
 * Null for a command with no program that can be named safely, which then
 * keeps the limit it asked for.
 */
export function commandKind(command: string, shell: 'sh' | 'powershell' | 'none'): string | null {
  if (typeof command !== 'string') return null;
  const powershell = shell === 'powershell';
  const head = shell === 'none' ? command : withoutBodies(command, powershell);
  const segments = shell === 'none' ? [head] : head.split(/&&|\|\||[;|]|\n/);
  const navigation = powershell ? NAVIGATION_POWERSHELL : NAVIGATION;
  const filters = powershell ? FILTERS_POWERSHELL : FILTERS;
  let best: string | null = null;
  for (const segment of segments) {
    let tokens = words(segment, powershell)
      // A group in brackets is still the commands inside it.
      .map((token) => token.replace(/^\(+/, '').replace(/\)+$/, ''))
      .filter((token) => token !== '' && !/^(\d?>|<|&>)/.test(token) && token !== '}' && token !== '{');
    if (tokens.length === 0) continue;
    tokens = stripWrappers(tokens, powershell);
    const first = tokens[0];
    if (first === undefined) continue;
    // `$env:CI = 'true'` and other variable work in PowerShell.
    if (powershell && first.startsWith('$')) continue;
    if (navigation.has(baseName(first, powershell))) continue;
    const program = unwrap(tokens, powershell);
    if (!KIND_PATTERN.test(program)) continue;
    // The first real program wins, but a filter only ever holds the place.
    if (best === null || (filters.has(best) && !filters.has(program))) best = program;
  }
  return best;
}

/**
 * The limit for the next run of a kind, from its history: null when there is
 * too little to go on (fewer than three finished runs and fewer than two
 * stops). `floorMs` is the limit that was asked for and `ceilingMs` the
 * policy's maximum.
 *
 * It only ever raises the limit asked for, never lowers it: a cold workspace
 * behaves exactly as before, and a handful of quick runs can never shorten a
 * command that is slow this time. It never passes the maximum.
 */
export function deriveTimeout(historyMs: readonly number[], bounds: { floorMs: number; ceilingMs: number }, killsMs: readonly number[] = []): number | null {
  const usable = (values: readonly number[]): number[] => values.filter((value) => Number.isFinite(value) && value >= 0);
  const samples = usable(historyMs);
  const kills = usable(killsMs);
  if (samples.length < TIMING_MIN_SAMPLES && kills.length < TIMING_MIN_KILLS) return null;
  const clamp = (value: number): number => Math.min(bounds.ceilingMs, Math.max(bounds.floorMs, Math.ceil(value)));
  let derived = bounds.floorMs;
  if (samples.length >= TIMING_MIN_SAMPLES) {
    const ordered = [...samples].sort((a, b) => a - b);
    // The 95th percentile by index, not the slowest: one freak run must not set the limit for every later one.
    const index = Math.min(ordered.length - 1, Math.floor(ordered.length * 0.95));
    derived = clamp((ordered[index] ?? 0) * TIMING_SAFETY_FACTOR);
  }
  // A stopped run's duration is its limit, not the work, so it is never averaged in. But a command that was
  // stopped more than once needs longer than the longest stop; without this its limit could never rise.
  if (derived <= bounds.floorMs && kills.length >= TIMING_MIN_KILLS) derived = clamp(Math.max(...kills) * TIMING_KILL_FACTOR);
  return Math.min(bounds.ceilingMs, Math.max(bounds.floorMs, derived));
}

/**
 * The name timings of one folder are kept under: a short hash, so the file
 * names no folder. A review copy of a folder shares the folder's own name,
 * because the commands are the same commands.
 */
export function timingWorkspaceId(workspaceRoot: string): string {
  const real = workspaceRoot.replace(/[\\/]\.git[\\/]waivebot-worktrees[\\/][a-z0-9-]+[\\/]?$/, '');
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

interface KindTimings {
  ok: number[];
  killed: number[];
}
type Stored = Record<string, Record<string, KindTimings>>;

const FILE_VERSION = 1;
const WORKSPACE_PATTERN = /^[a-z0-9-]{0,64}$/;

function durations(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0).slice(-MAX_SAMPLES);
}

/** Reads the file leniently: anything that is not a kind with durations is left out, so a damaged or edited file can add nothing else. */
function parseStored(text: string): Stored {
  const out: Stored = {};
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) return out;
  const workspaces = (parsed as { workspaces?: unknown }).workspaces;
  if (typeof workspaces !== 'object' || workspaces === null) return out;
  for (const [workspace, kinds] of Object.entries(workspaces as Record<string, unknown>).slice(-MAX_WORKSPACES)) {
    if (!WORKSPACE_PATTERN.test(workspace) || typeof kinds !== 'object' || kinds === null) continue;
    const kept: Record<string, KindTimings> = {};
    for (const [kind, timings] of Object.entries(kinds as Record<string, unknown>).slice(-MAX_KINDS)) {
      if (!KIND_PATTERN.test(kind) || typeof timings !== 'object' || timings === null) continue;
      kept[kind] = { ok: durations((timings as { ok?: unknown }).ok), killed: durations((timings as { killed?: unknown }).killed) };
    }
    out[workspace] = kept;
  }
  return out;
}

export function createCommandTimingStore(options: { file: string; now(): Date; log(message: string, err?: unknown): void }): CommandTimingStore {
  let data: Stored | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let writing: Promise<void> = Promise.resolve();

  const load = (): Stored => {
    if (data !== null) return data;
    data = {};
    try {
      data = parseStored(readFileSync(options.file, 'utf8'));
    } catch (err) {
      // No file yet is the ordinary start. Anything else: begin again from nothing, since only timings are lost.
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') options.log('earlier command timings could not be read; starting afresh', err);
    }
    return data;
  };

  const write = (): Promise<void> => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return writing;
    dirty = false;
    const text = `${JSON.stringify({ version: FILE_VERSION, updatedAt: options.now().toISOString(), workspaces: load() }, null, 1)}\n`;
    writing = writing
      .then(async () => {
        await mkdir(dirname(options.file), { recursive: true });
        await writeFileAtomic(options.file, text, 0o600);
      })
      .catch((err: unknown) => options.log('command timings could not be saved', err));
    return writing;
  };

  const find = (kind: string, workspace: string): KindTimings | undefined => {
    try {
      const kinds = load()[workspace];
      return kinds !== undefined && Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    history: (kind, workspace = '') => [...(find(kind, workspace)?.ok ?? [])],
    kills: (kind, workspace = '') => [...(find(kind, workspace)?.killed ?? [])],
    record(kind, sample, workspace = '') {
      try {
        // Only a plain program name is ever written down, whatever the caller hands over.
        if (!KIND_PATTERN.test(kind) || !WORKSPACE_PATTERN.test(workspace)) return;
        if (!Number.isFinite(sample.durationMs) || sample.durationMs < 0) return;
        // A run that never started (no exit code, not stopped by its limit) says nothing about how long it takes.
        if (!sample.timedOut && sample.exitCode === null) return;
        const stored = load();
        if (!Object.hasOwn(stored, workspace)) {
          const names = Object.keys(stored);
          if (names.length >= MAX_WORKSPACES && names[0] !== undefined) delete stored[names[0]];
          stored[workspace] = {};
        }
        const kinds = stored[workspace] as Record<string, KindTimings>;
        if (!Object.hasOwn(kinds, kind)) {
          const names = Object.keys(kinds);
          if (names.length >= MAX_KINDS && names[0] !== undefined) delete kinds[names[0]];
          kinds[kind] = { ok: [], killed: [] };
        }
        const timings = kinds[kind] as KindTimings;
        const list = sample.timedOut ? timings.killed : timings.ok;
        list.push(Math.round(sample.durationMs));
        if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES);
        dirty = true;
        if (timer === null) {
          timer = setTimeout(() => void write(), WRITE_DELAY_MS);
          // A pending save never keeps the process alive.
          timer.unref();
        }
      } catch (err) {
        options.log('a command timing could not be recorded', err);
      }
    },
    flush: () => write(),
  };
}

let active: { store: CommandTimingStore; enabled(): boolean } | null = null;

/**
 * Called once by the host's start-up code with where the timings are kept and
 * the owner's switch (`settings.agent.learnedTimeouts`). `run_command` asks
 * `commandTiming()`; null (nothing configured, or switched off) means the
 * limit that was asked for.
 */
export function setCommandTiming(options: { file: string; enabled(): boolean; now(): Date; log(message: string, err?: unknown): void }): void {
  active = { store: createCommandTimingStore({ file: options.file, now: options.now, log: options.log }), enabled: options.enabled };
}

/** For tests: back to "nothing configured". */
export function clearCommandTiming(): void {
  active = null;
}

export function commandTiming(): CommandTimingStore | null {
  if (active === null) return null;
  try {
    return active.enabled() ? active.store : null;
  } catch {
    return null;
  }
}
