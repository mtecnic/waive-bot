import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { BROKER_HANDLE_PREFIX } from '../../shared/broker';
import { ENGINE_LABELS, EngineId, EngineRunRequest, isForbiddenEngineExtraArg, isForbiddenEngineFlag } from '../../shared/engines';
import type { EngineEntry, EngineRunPayload, EngineRunResult, EngineStatus } from '../../shared/engines';
import { isSecretName, windowsHomeVars } from '../../shared/sandbox';
import type { Settings } from '../../shared/settings';
import type { Log } from '../contracts';
import { outsideBotFolders, withoutBotFolders } from '../sandbox/hostProbe';
import type { HostProgramResult, HostProgramSpec } from '../sandbox/hostProgram';
import { startLongProcess } from '../sandbox/longProcess';
import type { LongProcess, LongProcessSpec } from '../sandbox/longProcess';
import { killTree } from '../sandbox/proc';
import type { ContainedProgram, ContainedProgramResult } from '../sandbox/runner';
import { cmdCommandLine, MAX_CMD_LINE_CHARS } from '../sandbox/winCommand';
import { createAcpClient, createStdioAcpTransport } from './acpClient';
import type { AcpPermissionAsk } from './acpClient';
import { ENGINE_ADAPTERS, plainText } from './adapters';

/**
 * External engines (requirement S9, ledger row P-385): the owner's own,
 * unmodified Claude Code, Codex CLI or GitHub Copilot CLI, started as a
 * subprocess with the owner's own login.
 *
 * What this service holds to, in code:
 *
 * - Only the three programs in `EngineId`, started exactly as installed. The
 *   program file is the one the owner picked or the one found on PATH, named
 *   by its full path and shown before every run. On Windows that file is
 *   usually a `.cmd` file written by npm (`claude.cmd`); it is started through
 *   cmd.exe by the host's process starter (sandbox/winCommand.ts), which
 *   writes the arguments so that cmd cannot read any of them as a command.
 *   What is shown and approved is still the program and its arguments.
 * - The program gets the owner's real home folder, because its own sign-in
 *   lives there. The app never opens, copies or forwards that sign-in.
 * - Nothing of the app's reaches the program: every variable whose name
 *   looks like a secret is dropped, and so is any value that is a broker
 *   handle.
 * - No option that switches off the program's own permission checks or its
 *   own sandbox is passed. Settings refuse them when they are typed; they are
 *   refused again here when a run is planned and once more when it starts,
 *   because a settings file can be edited by hand.
 * - What starts is exactly what was approved: `run` builds the command line
 *   again from the current settings and starts nothing when it differs from
 *   the payload it was given.
 *
 * The app does not contain what such a program does. What it prints is
 * untrusted text. NOT RUN AGAINST THE REAL PROGRAMS: see adapters.ts.
 */
export interface EngineServiceDeps {
  settings(): Settings;
  /** Absolute path of a program on PATH, or null. */
  findProgram(name: string): Promise<string | null>;
  runProgram(spec: HostProgramSpec): Promise<HostProgramResult>;
  /** PATH and the like. An engine keeps the owner's real home folder: its login lives there. */
  baseEnv: Record<string, string | undefined>;
  homeDir: string;
  /** Test builds only: replaces every engine's time limit. */
  timeoutMsOverride?: number;
  audit(entry: { botId?: string; runId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  now(): Date;
  log: Log;
  /**
   * Puts a start inside this computer's container for programs (sandbox/runner.ts, `containProgram`). Null, or
   * left out: this computer has none in force, and the program starts as an ordinary one. A refusal is reported
   * and nothing is started in its place.
   */
  contain?(start: { owner: string; file: string; args: readonly string[]; folder: string; env: Record<string, string>; timeoutMs: number }): Promise<ContainedProgramResult | null>;
  /** Starts a program that is talked to over its standard streams (ACP). Defaults to the host's own long-process starter. */
  startProcess?(spec: LongProcessSpec): LongProcess;
  platform?: NodeJS.Platform;
}

export type EnginePlan = { ok: true; payload: EngineRunPayload } | { ok: false; message: string };

/** A question the program put while it worked, with what it would be allowed for. The words are the program's: untrusted. */
export type EnginePermissionAsk = AcpPermissionAsk;

export interface EngineRunOptions {
  botId: string;
  runId: string;
  signal: AbortSignal;
  onProgress?(text: string): void;
  /** Nobody is watching: a question from the program is answered no without being asked. */
  unattended?: boolean;
  /** Asks the owner about a question the program put (ACP only). True only for the owner's own yes. */
  onPermission?(ask: EnginePermissionAsk, signal: AbortSignal): Promise<boolean>;
}

export interface EngineService {
  /** What is known without looking again (the first call looks). */
  status(): Promise<EngineStatus[]>;
  /** Looks for the programs on this computer again. */
  detect(): Promise<EngineStatus[]>;
  /** Engines that are switched on and found, for deciding whether the tool is offered. Synchronous: from the last look. */
  ready(): EngineId[];
  /** Exactly what would be started for this request: the approval is bound to it. Starts nothing. */
  plan(request: EngineRunRequest): Promise<EnginePlan>;
  /** Starts exactly the approved payload. Never rejects. */
  run(payload: EngineRunPayload, options: EngineRunOptions): Promise<EngineRunResult>;
}

export const VERSION_PROBE_TIMEOUT_MS = 5_000;
/** What one run's answer may be, in characters, before the tool applies its own cap. */
export const MAX_ENGINE_TEXT_CHARS = 200_000;
const MAX_VERSION_CHARS = 80;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const STDERR_TAIL_CHARS = 2000;

export const ENGINE_TEXTS = {
  badRequest: 'The task could not be handed over: the request was not complete.',
  off: (label: string): string => `${label} is switched off in waivebot. The owner can switch it on under Power tools.`,
  notFound: (label: string): string => `${label} was not found on this computer. The owner can install it, or choose the program file under Power tools.`,
  forbiddenOption: 'An option that switches off the program\'s own safety checks is set for it. waivebot never starts a coding program that way; the owner has to remove that option under Power tools.',
  dashTask: 'The task has to start with a word, not with a dash: a task that looks like an option could be read as one by the program.',
  oneLineTask: (label: string): string =>
    `On this PC ${label} is installed as a .cmd file, and Windows cannot hand such a program a task of more than one line. Write the whole task on one line (sentences instead of a list) and ask again.`,
  longTask: (label: string): string =>
    `On this PC ${label} is installed as a .cmd file, and Windows hands such a program at most about ${String(MAX_CMD_LINE_CHARS)} characters. Make the task shorter, or put the details in a file in the folder and name that file in the task.`,
  noAcp: (label: string): string => `${label} cannot be talked to in that way. The owner can switch it back to the ordinary way under Power tools.`,
  badFolder: 'The folder for this task could not be used.',
  changed: 'Not started: the program, its options or the folder changed after this run was approved. Ask again.',
  notStarted: 'The program could not be started.',
  timedOut: (minutes: string): string => `The program was stopped after ${minutes} (its time limit). Everything it had started was stopped too.`,
  cancelled: 'The program was stopped, with everything it had started.',
  containerFailed: (label: string): string =>
    `${label} could not be started inside the protective container on this computer, and it was not started outside it. If the owner trusts it, they can switch on "Run without the container" for it under Power tools.`,
  notYet: (label: string): string => `${label} was not started: the app is still finding out how programs are kept contained on this computer. Try again in a moment.`,
  containedNote: (label: string): string =>
    `Note: ${label} ran inside the protective container on this computer. There it can change only the folder it was given, and it cannot read its own sign-in in the owner's home folder. If that is why it failed, the owner can switch on "Run without the container" for it under Power tools.`,
} as const;

/**
 * The environment an engine is started with: the base names the host passes
 * on (PATH and the like), the owner's real home, and nothing that could be a
 * credential of the app's. Exported for the test that reads back what a
 * started program actually saw.
 */
export function engineEnv(baseEnv: Record<string, string | undefined>, homeDir: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value === undefined || value.includes('\0')) continue;
    if (isSecretName(name)) continue;
    // A broker handle is worthless outside the app's own fetch, and still has no business in somebody else's program.
    if (value.includes(BROKER_HANDLE_PREFIX)) continue;
    env[name] = value;
  }
  env['HOME'] = homeDir;
  env['USERPROFILE'] = homeDir;
  if (platform === 'win32') {
    Object.assign(env, windowsHomeVars(homeDir));
    // Untested here (no Windows in this build's checks): where such programs keep their sign-in on Windows.
    env['APPDATA'] = join(homeDir, 'AppData', 'Roaming');
    env['LOCALAPPDATA'] = join(homeDir, 'AppData', 'Local');
  }
  // Nobody is at a terminal.
  env['TERM'] = 'dumb';
  env['NO_COLOR'] = '1';
  return env;
}

interface Seen {
  /** The owner's chosen file at the time of the look; a different one now means the look is stale. */
  command: string | undefined;
  found: boolean;
  path?: string;
  version?: string;
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

function versionLine(result: HostProgramResult): string {
  const lines = plainText(result.stdout !== '' ? result.stdout : result.stderr).split('\n');
  return (lines.find((line) => line.trim() !== '') ?? '').trim().slice(0, MAX_VERSION_CHARS);
}

function minutesText(ms: number): string {
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** Whether any argument other than the task itself is one of the refused options. */
function hasForbidden(args: readonly string[], task: string | null): boolean {
  let taskSeen = false;
  return args.some((arg) => {
    if (task !== null && !taskSeen && arg === task) {
      // The task is one argument, in one place; a second argument with the same text is an option like any other.
      taskSeen = true;
      return false;
    }
    return isForbiddenEngineFlag(arg);
  });
}

export function createEngineService(deps: EngineServiceDeps): EngineService {
  const platform = deps.platform ?? process.platform;
  const seen = new Map<EngineId, Seen>();
  let looking: Promise<void> | null = null;

  const entryOf = (id: EngineId): EngineEntry | undefined => deps.settings().engines.entries[id];
  const env = (): Record<string, string> => engineEnv(deps.baseEnv, deps.homeDir, platform);

  const probe = async (file: string): Promise<{ ok: boolean; version: string }> => {
    if (!isAbsolute(file)) return { ok: false, version: '' };
    const result = await deps
      .runProgram({ file, args: [...ENGINE_ADAPTERS['claude-code'].versionArgs], cwd: deps.homeDir, env: env(), timeoutMs: VERSION_PROBE_TIMEOUT_MS, maxStdoutBytes: 4096, maxStderrBytes: 4096 })
      .catch(() => null);
    if (result === null || result.exitCode !== 0 || result.timedOut) return { ok: false, version: '' };
    return { ok: true, version: versionLine(result) };
  };

  const look = async (id: EngineId): Promise<void> => {
    const command = entryOf(id)?.command;
    const adapter = ENGINE_ADAPTERS[id];
    let row: Seen = { command, found: false };
    try {
      const candidates: string[] = [];
      if (command !== undefined) candidates.push(command);
      else {
        for (const name of adapter.programNames) {
          const path = await deps.findProgram(name).catch(() => null);
          if (path !== null) candidates.push(path);
        }
      }
      for (const path of candidates) {
        const answer = await probe(path);
        if (answer.ok) {
          row = { command, found: true, path, ...(answer.version !== '' ? { version: answer.version } : {}) };
          break;
        }
        // A file the owner picked is shown even when it did not answer, so the page can say which file was tried.
        if (command !== undefined) row = { command, found: false, path };
      }
    } catch (err) {
      deps.log(`Looking for ${ENGINE_LABELS[id]} failed.`, err);
    }
    seen.set(id, row);
  };

  const lookAll = (only?: (id: EngineId) => boolean): Promise<void> => {
    if (looking !== null) return looking;
    const run = Promise.all(EngineId.options.filter((id) => only === undefined || only(id)).map(look)).then(() => undefined);
    looking = run.finally(() => {
      looking = null;
    });
    return looking;
  };

  const current = (id: EngineId): Seen | undefined => {
    const row = seen.get(id);
    return row !== undefined && row.command === entryOf(id)?.command ? row : undefined;
  };

  const rows = (): EngineStatus[] =>
    EngineId.options.map((id) => {
      const row = current(id);
      return {
        id,
        found: row?.found === true,
        ...(row?.path !== undefined ? { path: row.path } : {}),
        ...(row?.version !== undefined ? { version: row.version } : {}),
        enabled: entryOf(id)?.enabled === true,
        modes: [...ENGINE_ADAPTERS[id].modes],
      };
    });

  const stale = (id: EngineId): boolean => current(id) === undefined;

  const plan = async (request: EngineRunRequest): Promise<EnginePlan> => {
    const parsed = EngineRunRequest.safeParse(request);
    if (!parsed.success) return { ok: false, message: ENGINE_TEXTS.badRequest };
    const { engine, task, cwd } = parsed.data;
    const label = ENGINE_LABELS[engine];
    const entry = entryOf(engine);
    if (entry === undefined || !entry.enabled) return { ok: false, message: ENGINE_TEXTS.off(label) };
    // One the app found by itself is looked for again once its place has become a bot's. A file the owner chose stays.
    const before = current(engine);
    if (before === undefined || (before.command === undefined && before.path !== undefined && !(await outsideBotFolders(before.path, platform)))) await look(engine);
    const row = current(engine);
    if (row === undefined || !row.found || row.path === undefined) return { ok: false, message: ENGINE_TEXTS.notFound(label) };
    if (!isAbsolute(cwd) || cwd.includes('\0') || !isAbsolute(row.path)) return { ok: false, message: ENGINE_TEXTS.badFolder };
    if (entry.extraArgs.some(isForbiddenEngineExtraArg)) return { ok: false, message: ENGINE_TEXTS.forbiddenOption };
    if (task.includes('\0') || task.trimStart().startsWith('-')) return { ok: false, message: ENGINE_TEXTS.dashTask };
    const adapter = ENGINE_ADAPTERS[engine];
    let args: string[];
    if (entry.mode === 'acp') {
      if (adapter.acp === undefined) return { ok: false, message: ENGINE_TEXTS.noAcp(label) };
      args = adapter.acp(entry.extraArgs).args;
      if (hasForbidden(args, null)) return { ok: false, message: ENGINE_TEXTS.forbiddenOption };
    } else {
      args = adapter.headless(task, entry.extraArgs).args;
      if (hasForbidden(args, task)) return { ok: false, message: ENGINE_TEXTS.forbiddenOption };
    }
    // Windows: a program npm installed is a .cmd file and is started through cmd.exe (sandbox/winCommand.ts),
    // whose one command line can hold neither a line break nor more than a few thousand characters. Said here,
    // in the program's name and before the owner is asked, rather than as a failed start afterwards.
    if (platform === 'win32' && /\.(cmd|bat)$/i.test(row.path)) {
      if (args.some((arg) => /[\r\n]/.test(arg))) return { ok: false, message: ENGINE_TEXTS.oneLineTask(label) };
      try {
        cmdCommandLine(row.path, args);
      } catch {
        return { ok: false, message: ENGINE_TEXTS.longTask(label) };
      }
    }
    return { ok: true, payload: { tool: 'engine', engine, program: row.path, args, folder: cwd, task } };
  };

  const failed = (text: string, over: Partial<EngineRunResult> = {}): EngineRunResult => ({ ok: false, exitCode: null, text, truncated: false, timedOut: false, cancelled: false, ...over });

  const capped = (text: string, truncated: boolean): { text: string; truncated: boolean } =>
    text.length > MAX_ENGINE_TEXT_CHARS ? { text: text.slice(0, MAX_ENGINE_TEXT_CHARS), truncated: true } : { text, truncated };

  type Start = { ok: true; file: string; args: string[]; env: Record<string, string>; contained: ContainedProgram | null } | { ok: false; message: string };

  /**
   * What is really started for an approved run: the program itself, or the container's helper around it. The
   * container is used whenever this computer has one in force and the owner did not switch it off for this
   * program. When it cannot be set up the run is refused: it is never started outside the container instead.
   */
  const startFor = async (payload: EngineRunPayload, timeoutMs: number): Promise<Start> => {
    // Outside a container what it looks up on PATH must not be a bot's file (see HostProgramSpec; this start may be another).
    const plain = async (): Promise<Start> => ({ ok: true, file: payload.program, args: [...payload.args], env: await withoutBotFolders(env(), platform), contained: null });
    if (deps.contain === undefined || entryOf(payload.engine)?.runUncontained === true) return plain();
    const wrapped = await deps.contain({ owner: `engine-${payload.engine}`, file: payload.program, args: payload.args, folder: payload.folder, env: env(), timeoutMs }).catch((): ContainedProgramResult => ({ ok: false, reason: 'the container could not be asked' }));
    if (wrapped === null) return plain();
    if (!wrapped.ok) return { ok: false, message: (wrapped.later === true ? ENGINE_TEXTS.notYet : ENGINE_TEXTS.containerFailed)(ENGINE_LABELS[payload.engine]) };
    return { ok: true, file: wrapped.program.file, args: wrapped.program.args, env: wrapped.program.env, contained: wrapped.program };
  };

  /** A failed run inside the container says so: the likeliest cause is the container, and the owner has the switch. */
  const withContainedNote = (result: EngineRunResult, payload: EngineRunPayload, contained: ContainedProgram | null): EngineRunResult => {
    if (contained === null || result.ok || result.cancelled || result.timedOut) return result;
    const note = ENGINE_TEXTS.containedNote(ENGINE_LABELS[payload.engine]);
    return { ...result, text: result.text === '' ? note : `${result.text}\n\n${note}` };
  };

  const runHeadless = async (payload: EngineRunPayload, timeoutMs: number, options: EngineRunOptions): Promise<EngineRunResult> => {
    const adapter = ENGINE_ADAPTERS[payload.engine];
    const onProgress = options.onProgress;
    let partial = '';
    const start = await startFor(payload, timeoutMs);
    if (!start.ok) return failed(start.message);
    const result = await deps.runProgram({
      file: start.file,
      args: start.args,
      cwd: payload.folder,
      env: start.env,
      timeoutMs,
      maxStdoutBytes: MAX_STDOUT_BYTES,
      maxStderrBytes: MAX_STDERR_BYTES,
      signal: options.signal,
      ...(onProgress !== undefined
        ? {
            onStdout: (chunk: string): void => {
              const lines = (partial + chunk).split('\n');
              partial = (lines.pop() ?? '').slice(-100_000);
              for (const line of lines) {
                const shown = adapter.progress(line);
                if (shown !== null) onProgress(shown);
              }
            },
          }
        : {}),
    });
    await start.contained?.dispose();
    if (start.contained !== null && start.contained.failure(result) !== null) {
      deps.log(`${ENGINE_LABELS[payload.engine]}: the container's helper failed: ${String(start.contained.failure(result))}`);
      return failed(ENGINE_TEXTS.containerFailed(ENGINE_LABELS[payload.engine]));
    }
    const read = adapter.readOutput(result.stdout);
    const errTail = plainText(result.stderr).trim().slice(-STDERR_TAIL_CHARS);
    const cost = read.costNote !== undefined ? { costNote: read.costNote } : {};
    if (result.cancelled) return { ...failed(read.text === '' ? ENGINE_TEXTS.cancelled : `${read.text}\n\n${ENGINE_TEXTS.cancelled}`, { cancelled: true, truncated: result.truncated }), ...cost };
    if (result.timedOut) {
      const note = ENGINE_TEXTS.timedOut(minutesText(timeoutMs));
      return { ...failed(read.text === '' ? note : `${read.text}\n\n${note}`, { timedOut: true, truncated: result.truncated }), ...cost };
    }
    if (result.exitCode === null) return failed(errTail === '' ? ENGINE_TEXTS.notStarted : `${ENGINE_TEXTS.notStarted}\n${errTail}`);
    const body = read.text !== '' ? read.text : errTail;
    const out = capped(body, result.truncated);
    return withContainedNote({ ok: result.exitCode === 0 && read.failed !== true, exitCode: result.exitCode, text: out.text, truncated: out.truncated, timedOut: false, cancelled: false, ...cost }, payload, start.contained);
  };

  const runAcp = async (payload: EngineRunPayload, timeoutMs: number, options: EngineRunOptions): Promise<EngineRunResult> => {
    const start = deps.startProcess ?? ((spec: LongProcessSpec) => startLongProcess(spec, platform));
    // The stream is a conversation, not a log: a cap on it would end the conversation in the middle. Time and
    // the size of each message are what is bounded.
    const what = await startFor(payload, timeoutMs);
    if (!what.ok) return failed(what.message);
    // Stopped while it was found out how it may start, which can take half a minute at the start of the app.
    if (options.signal.aborted) {
      await what.contained?.dispose();
      return failed(ENGINE_TEXTS.cancelled, { cancelled: true });
    }
    const child = start({ file: what.file, args: what.args, cwd: payload.folder, env: what.env, maxLogBytes: Number.MAX_SAFE_INTEGER });
    if (child.pid === undefined) {
      await what.contained?.dispose();
      return failed(ENGINE_TEXTS.notStarted);
    }
    const startedAtMs = Date.now();
    let errTail = '';
    child.onStderr((text) => {
      errTail = (errTail + text).slice(-STDERR_TAIL_CHARS);
    });
    const client = createAcpClient({
      transport: createStdioAcpTransport(child, { log: deps.log }),
      cwd: payload.folder,
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      timeoutMs,
      maxOutputChars: MAX_ENGINE_TEXT_CHARS,
      log: deps.log,
      unattended: options.unattended === true,
      ...(options.onPermission !== undefined ? { onPermission: options.onPermission } : {}),
    });
    try {
      const result = await client.prompt(payload.task, options.signal);
      // The helper's own complaint in what was printed means the program never ran inside the container.
      if (what.contained !== null && what.contained.failure({ exitCode: 0x7f00, stderr: errTail }) !== null) return failed(ENGINE_TEXTS.containerFailed(ENGINE_LABELS[payload.engine]));
      if (!result.ok && result.text === '' && errTail.trim() !== '') return withContainedNote({ ...result, text: plainText(errTail).trim() }, payload, what.contained);
      return withContainedNote(result, payload, what.contained);
    } finally {
      await what.contained?.dispose();
      // Whatever happened, the program and everything it started ends with the run. The whole group is ended
      // first: a program that leaves by itself when its input closes would otherwise leave behind what it started.
      await killTree(child.pid, platform, startedAtMs).catch(() => undefined);
      await client.close();
    }
  };

  const run = async (payload: EngineRunPayload, options: EngineRunOptions): Promise<EngineRunResult> => {
    const engine = EngineId.safeParse(payload.engine);
    if (!engine.success || payload.tool !== 'engine' || !Array.isArray(payload.args)) return failed(ENGINE_TEXTS.badRequest);
    const id = engine.data;
    const entry = entryOf(id);
    const audit = (status: string, detail: string): void => {
      try {
        // Names and hashes only: the task and the options can hold anything, and the log is read by people.
        deps.audit({ botId: options.botId, runId: options.runId, action: 'engine.run', status, resource: id, detail });
      } catch (err) {
        deps.log('An engine run could not be written to the activity log.', err);
      }
    };
    const facts = `program=${basename(String(payload.program)).slice(0, 80)} args=${hash(JSON.stringify(payload.args))} task=${hash(String(payload.task))} chars=${String(payload.task).length}`;
    const refuse = (message: string): EngineRunResult => {
      audit('refused', facts);
      return failed(message);
    };

    // First, on its own: no option that switches off the program's own checks, whatever else is true.
    if (hasForbidden(payload.args, entry?.mode === 'acp' ? null : payload.task)) return refuse(ENGINE_TEXTS.forbiddenOption);
    // Then: what is about to start is what would be planned now, for this folder and this task.
    const again = await plan({ engine: id, task: payload.task, cwd: payload.folder, botId: options.botId, runId: options.runId }).catch((): EnginePlan => ({ ok: false, message: ENGINE_TEXTS.badRequest }));
    if (!again.ok) return refuse(again.message);
    if (again.payload.program !== payload.program || JSON.stringify(again.payload.args) !== JSON.stringify(payload.args)) return refuse(ENGINE_TEXTS.changed);
    const folder = await stat(payload.folder).catch(() => null);
    if (folder === null || !folder.isDirectory()) return refuse(ENGINE_TEXTS.badFolder);
    if (options.signal.aborted) return failed(ENGINE_TEXTS.cancelled, { cancelled: true });

    const timeoutMs = deps.timeoutMsOverride ?? (entry?.timeoutMinutes ?? 30) * 60_000;
    const startedAt = deps.now().getTime();
    audit('started', facts);
    let result: EngineRunResult;
    try {
      result = entry?.mode === 'acp' ? await runAcp(payload, timeoutMs, options) : await runHeadless(payload, timeoutMs, options);
    } catch (err) {
      deps.log(`${ENGINE_LABELS[id]} could not be run.`, err);
      result = failed(ENGINE_TEXTS.notStarted);
    }
    const status = result.cancelled ? 'cancelled' : result.timedOut ? 'timeout' : result.ok ? 'ok' : 'failed';
    audit(status, `${facts} exit=${result.exitCode === null ? 'none' : String(result.exitCode)} ms=${Math.max(0, deps.now().getTime() - startedAt)} answer=${hash(result.text)}`);
    return result;
  };

  return {
    async status() {
      if (EngineId.options.some(stale)) await lookAll(stale);
      return rows();
    },
    async detect() {
      // A look that is already under way may have begun before the owner changed something: wait it out, then look afresh.
      if (looking !== null) await looking;
      await lookAll();
      return rows();
    },
    ready() {
      const out: EngineId[] = [];
      let unknown = false;
      for (const id of EngineId.options) {
        if (entryOf(id)?.enabled !== true) continue;
        const row = current(id);
        if (row === undefined) unknown = true;
        else if (row.found) out.push(id);
      }
      // Offering tools must not wait for a program to answer; the look happens beside it and counts from the next turn.
      if (unknown) void lookAll(stale).catch(() => undefined);
      return out;
    },
    plan,
    run,
  };
}
