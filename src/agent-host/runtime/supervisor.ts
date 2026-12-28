import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import type { HostTestOverrides } from '../../shared/ipc';
import { MANAGED_PROVIDER_ID, RUNTIME_DOWNLOAD_HOSTS, runtimeNotSetUp } from '../../shared/runtime';
import type { HardwareInfo, ManagedRuntimeSettings, ManagedRuntimeStatus, RuntimeCatalogue, RuntimeInstallReq } from '../../shared/runtime';
import { usesManagedRunner } from '../../shared/settings';
import type { Settings } from '../../shared/settings';
import { llamaServerArgs, perSlotFromProps, totalContext } from '../../providers/local/managed/args';
import { RUNTIME_CATALOGUE_DATE, chooseBackend, chooseQuant, findBuild, modelCatalogue, runtimeBuilds } from '../../providers/local/managed/catalogue';
import type { ConcreteBackend } from '../../providers/local/managed/catalogue';
import type { Timers } from '../../providers/types';
import type { Log } from '../contracts';
import { BASE_ENV_NAMES, isSecretName, windowsHomeVars } from '../sandbox/env';
import type { LongProcess, LongProcessSpec } from '../sandbox/longProcess';
import { withoutBotFolders } from '../sandbox/hostProbe';
import { killTree, processStartMark } from '../sandbox/proc';
import { downloadFailureText, downloadVerified, emptyRecord, insideDir, readCatalogueFile, readRecord, RECORD_FILE, unpackRunner, writeRecord } from './install';
import type { CatalogueSource, InstalledRecord } from './install';
import { renameWithRetry } from '../fsRetry';

/** Waits and limits of the supervisor. Tests shorten them; the app uses the defaults. */
export interface RuntimeTuning {
  /** How long a model may take to load before the runner is given up on. */
  loadDeadlineMs: number;
  healthPollMs: number;
  /** Wait before each restart after the runner stopped by itself; its length is the number of restarts allowed. */
  backoffMs: readonly number[];
  /** How long the runner may take to end by itself before its process tree is ended. */
  stopGraceMs: number;
  /** How long `start` and `install` wait for an outcome before answering "still going"; the rest arrives as status. */
  replyWaitMs: number;
  /** A runner that ran this long before stopping gets its restarts back. */
  stableMs: number;
  maxLogBytes: number;
  /** Shortest time between two progress updates of a download. */
  progressEveryMs: number;
}

const DEFAULT_TUNING: RuntimeTuning = {
  loadDeadlineMs: 10 * 60_000,
  healthPollMs: 500,
  backoffMs: [1000, 4000, 15_000],
  stopGraceMs: 300,
  // Under the 15 seconds main allows a call to the host.
  replyWaitMs: 10_000,
  stableMs: 5 * 60_000,
  maxLogBytes: 1024 * 1024,
  progressEveryMs: 250,
};

export interface ManagedRuntimeDeps {
  /** `<userData>/runtime`. */
  dir: string;
  settings(): ManagedRuntimeSettings;
  /** Asks the main process what this computer has. Null when it cannot say. */
  hardware(): Promise<HardwareInfo | null>;
  startProcess(spec: LongProcessSpec): LongProcess;
  fetch: typeof fetch;
  /**
   * Tells main to add, update or remove the one provider entry it keeps for the runner. The answer may be a
   * promise: it settles when the change is in force in this process (or the wait for it was given up). "Ready"
   * is not said before an added entry is in force, nor "stopped", after Stop, before it is out of force.
   */
  reportProvider(info: { port: number; model: string; perSlotContext: number } | { remove: true }): void | Promise<void>;
  onStatus(status: ManagedRuntimeStatus): void;
  audit(entry: { action: string; status: string; detail?: string }): void;
  /** Test builds only. */
  overrides?: HostTestOverrides['managedRuntime'];
  /** The app's own executable, for starting a `.mjs` stand-in under test. */
  execPath: string;
  platform: NodeJS.Platform;
  arch: string;
  timers: Timers;
  now(): Date;
  log: Log;
  /**
   * The host's own environment, from which only the base names (PATH and
   * the like) are passed on. This folder may not read it itself; without
   * it the runner gets fixed defaults.
   */
  hostEnv?: Readonly<Record<string, string | undefined>>;
  tuning?: Partial<RuntimeTuning>;
  /** What tells a process from a later one with the same number (see `processStartMark`). Replaced in tests. */
  processMark?(pid: number): Promise<string | null>;
  /** Extra variables for the stand-in runner. Used only together with `overrides.nodeBinary`. */
  standInEnv?: Readonly<Record<string, string>>;
}

export interface ManagedRuntime {
  status(): ManagedRuntimeStatus;
  hardware(): Promise<HardwareInfo>;
  catalogue(): Promise<RuntimeCatalogue>;
  /**
   * Fetches the runner and a model. Never rejects: the reason is in the
   * answer and in the status. A download still going after a few seconds is
   * answered `ok` with a message; its outcome then arrives as status.
   */
  install(req: RuntimeInstallReq, signal?: AbortSignal): Promise<{ ok: boolean; message?: string }>;
  cancelInstall(): void;
  /** Starts the runner. Answers once it is ready or has failed, or after a few seconds with "starting"; the rest arrives as status. */
  start(): Promise<ManagedRuntimeStatus>;
  stop(): Promise<ManagedRuntimeStatus>;
  /** Stops the runner and deletes what the app downloaded. Files the owner chose themselves are not touched. */
  remove(): Promise<{ ok: boolean; message?: string }>;
  onSettingsChanged(settings: Settings): void;
  shutdown(): Promise<void>;
  /** Resolves when the runner is neither starting nor downloading. For callers that wait on an outcome (tests). */
  settled(): Promise<ManagedRuntimeStatus>;
  /** The outcome of the download in progress, or null when none is running. */
  installOutcome(): Promise<{ ok: boolean; message?: string }> | null;
}

/** The settings a running server was started with. A change to any of them needs a restart; a change to the rest does not. */
function launchKey(s: ManagedRuntimeSettings): string {
  return JSON.stringify([s.binaryPath ?? null, s.modelPath ?? null, s.catalogueModelId ?? null, s.quant ?? null, s.contextTokens, s.parallel, s.backend]);
}

const DOWNLOAD_OFF = 'Automatic download is not available in this version. Choose a model runner and a model file you already have instead.';
const LOG_TAIL_CHARS = 8192;
const RUN_FILE = 'running.json';
const HTTP_TIMEOUT_MS = 2000;
/** The smallest window the provider entry can state. */
const MIN_REPORTED_CONTEXT = 1024;

type Fault = 'no-binary' | 'no-model' | 'binary-missing' | 'model-missing' | 'not-started' | 'load-timeout' | 'no-window' | 'stopped-itself';

/**
 * Supervises one llama.cpp server process (S1): starts it bound to this
 * computer on a free port, waits for its health check, reads back the
 * window it really loaded, hands main the per-conversation figure, restarts
 * it with a growing wait when it stops by itself, and ends its whole
 * process tree with the app.
 *
 * What it never does: write settings (main keeps the one provider entry),
 * run a shell, pass a secret in the environment, start a second instance,
 * or budget against the window that was asked for instead of the one read
 * back.
 *
 * Proven here against a stand-in program (`test/fixtures/mockLlamaBinary.mjs`)
 * only. No real llama-server, graphics card or model was available.
 */
export function createManagedRuntime(deps: ManagedRuntimeDeps): ManagedRuntime {
  const tuning: RuntimeTuning = { ...DEFAULT_TUNING, ...deps.tuning };
  const logFile = join(deps.dir, 'logs', 'runner.log');

  let state: ManagedRuntimeStatus = runtimeNotSetUp();
  let record: InstalledRecord = emptyRecord();
  let recordLoaded: Promise<void> | null = null;
  let known: ManagedRuntimeSettings | undefined;
  /** Whether the latest settings name this runner's model for anything (see `usesManagedRunner`). */
  let inUse = false;
  let disposed = false;

  /** Changes with every deliberate start and stop, so that work belonging to an earlier run notices and ends. */
  let session = 0;
  let proc: LongProcess | null = null;
  let providerReported = false;
  let readySince: number | null = null;
  let backoffTimer: unknown = null;
  let logTail = '';
  let logWrites: Promise<void> = Promise.resolve();
  /** start, stop and remove run one after another. */
  let queue: Promise<unknown> = Promise.resolve();
  let installing: { outcome: Promise<{ ok: boolean; message?: string }>; abort: AbortController } | null = null;
  let waiters: (() => void)[] = [];

  const busy = (): boolean => state.state === 'starting' || state.state === 'downloading';
  const running = (): boolean => state.state === 'starting' || state.state === 'ready';

  const emit = (next: ManagedRuntimeStatus): void => {
    state = next;
    if (!disposed) {
      try {
        deps.onStatus({ ...next });
      } catch (err) {
        deps.log('the model runner status could not be sent', err);
      }
    }
    if (!busy()) {
      const done = waiters;
      waiters = [];
      for (const wake of done) wake();
    }
  };

  const audit = (action: string, status: string, detail?: string): void => {
    try {
      deps.audit({ action, status, ...(detail !== undefined ? { detail } : {}) });
    } catch (err) {
      deps.log('the model runner could not be noted in the activity record', err);
    }
  };

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => deps.timers.setTimeout(resolve, ms));

  const loadRecord = (): Promise<void> => {
    recordLoaded ??= readRecord(deps.dir).then((loaded) => {
      record = loaded;
    });
    return recordLoaded;
  };

  // ----- What would be started ------------------------------------------------

  const binaryOf = (s: ManagedRuntimeSettings): string | undefined => {
    if (s.binaryPath !== undefined) return s.binaryPath;
    if (record.runner === undefined) return undefined;
    return insideDir(deps.dir, `${record.runner.folder}/${record.runner.binary}`) ?? undefined;
  };

  const modelOf = (s: ManagedRuntimeSettings): string | undefined => {
    if (s.modelPath !== undefined) return s.modelPath;
    const wanted =
      s.catalogueModelId !== undefined
        ? record.models.find((model) => model.id === s.catalogueModelId && (s.quant === undefined || model.quant === s.quant))
        : record.models[record.models.length - 1];
    return wanted === undefined ? undefined : (insideDir(deps.dir, wanted.file) ?? undefined);
  };

  /** The state of a runner that is not running and has not failed: whether there is something to start. */
  const idle = (): ManagedRuntimeStatus => {
    const s = deps.settings();
    return { state: binaryOf(s) !== undefined && modelOf(s) !== undefined ? 'installed' : 'not-set-up', restarts: 0 };
  };

  const isFile = async (path: string): Promise<boolean> => {
    try {
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  };

  /** One plain sentence and the next step. Never an exit code, a signal name or the runner's own output. */
  const faultText = (fault: Fault): string => {
    switch (fault) {
      case 'no-binary':
        return 'No model runner has been chosen yet. Choose the llama-server program on this computer, then start it again.';
      case 'no-model':
        return 'No model file has been chosen yet. Choose a model file (it ends in .gguf), then start it again.';
      case 'binary-missing':
        return 'The model runner program is not where it was. Choose the llama-server program again, then start it.';
      case 'model-missing':
        return 'The model file is not where it was. Choose the model file again, then start it.';
      case 'not-started':
        return 'The model runner program could not be started. Check that you chose the llama-server program itself, then try again.';
      case 'load-timeout':
        return `The model did not finish loading within ${String(Math.max(1, Math.round(tuning.loadDeadlineMs / 60_000)))} minutes, so the model runner was stopped. Choose a smaller model or a smaller amount to keep in mind, then start it again.`;
      case 'no-window':
        return 'The model runner started but did not say how much it can keep in mind, so it was stopped. Use a newer llama-server program, then start it again.';
      case 'stopped-itself':
        return stoppedText();
    }
  };

  /** Why the runner keeps stopping, as far as its last output shows; the output itself is kept in the log file, not shown. */
  const stoppedText = (): string => {
    const tail = logTail.toLowerCase();
    if (/out of memory|failed to allocate|bad_alloc|not enough memory|insufficient memory/.test(tail)) {
      return 'The model runner ran out of memory and stopped. Choose a smaller amount to keep in mind or a smaller model, then start it again.';
    }
    if (/failed to load model|error loading model|unable to load model|invalid magic|no such file/.test(tail)) {
      return 'The model runner could not load the model file. Check that it is a complete .gguf model file, choose it again, then start it.';
    }
    return 'The model runner kept stopping by itself, so it was not started again. Check that the model file is a .gguf file this runner can load, or choose a smaller amount to keep in mind, then start it again. Its own messages are saved in the runtime folder under logs.';
  };

  const fail = (fault: Fault): ManagedRuntimeStatus => {
    readySince = null;
    emit({ state: 'failed', error: faultText(fault), restarts: state.restarts });
    audit('start', 'failed', fault);
    return state;
  };

  // ----- The process ----------------------------------------------------------

  const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const probe = createServer();
      probe.unref();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        probe.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))));
      });
    });

  /**
   * The runner's whole environment: the base names from the host (never a
   * name that looks like a credential), a home and temp folder of its own,
   * and the folder of its program on the library path, because builds of
   * llama.cpp ship their libraries beside the program.
   */
  const runnerEnv = (binary: string, standIn: boolean): Record<string, string> => {
    const env: Record<string, string> = {};
    const host = deps.hostEnv ?? {};
    const hostNames = Object.keys(host);
    for (const name of BASE_ENV_NAMES) {
      if (isSecretName(name)) continue;
      // Windows spells these in any case (Path, PATH).
      const found = hostNames.find((candidate) => candidate.toUpperCase() === name.toUpperCase());
      const value = found === undefined ? undefined : host[found];
      if (value !== undefined && !value.includes('\0')) env[name] = value;
    }
    if (deps.platform === 'win32') {
      // Untested: a Windows program cannot open a socket without SystemRoot. This is the usual place when the host's own is not known.
      env['SystemRoot'] ??= 'C:\\Windows';
      env['PATH'] ??= `${env['SystemRoot']}\\System32;${env['SystemRoot']}`;
    } else {
      env['PATH'] ??= '/usr/local/bin:/usr/bin:/bin';
    }
    const home = join(deps.dir, 'home');
    const temp = join(deps.dir, 'tmp');
    env['HOME'] = home;
    env['USERPROFILE'] = home;
    // Left out, Windows fills these two in from the app's own environment: the owner's real profile.
    if (deps.platform === 'win32') Object.assign(env, windowsHomeVars(home));
    env['APPDATA'] = join(home, 'AppData', 'Roaming');
    env['LOCALAPPDATA'] = join(home, 'AppData', 'Local');
    env['TMPDIR'] = temp;
    env['TEMP'] = temp;
    env['TMP'] = temp;
    const beside = dirname(binary);
    if (deps.platform === 'linux') env['LD_LIBRARY_PATH'] = beside;
    if (deps.platform === 'darwin') env['DYLD_LIBRARY_PATH'] = beside;
    if (standIn) {
      for (const [name, value] of Object.entries(deps.standInEnv ?? {})) env[name] = value;
      // The app's own executable runs a script as plain Node only when told to.
      env['ELECTRON_RUN_AS_NODE'] = '1';
    }
    return env;
  };

  const writeLog = (text: string): void => {
    logTail = (logTail + text).slice(-LOG_TAIL_CHARS);
    logWrites = logWrites.then(() => appendFile(logFile, text)).catch(() => undefined);
  };

  /** Starts a new log when the old one has grown past its bound; one earlier log is kept. */
  const rotateLog = async (): Promise<void> => {
    await mkdir(dirname(logFile), { recursive: true });
    await logWrites;
    try {
      if ((await stat(logFile)).size > tuning.maxLogBytes) await renameWithRetry(logFile, `${logFile}.1`);
    } catch {
      /* no log yet */
    }
  };

  const getJson = async (url: string): Promise<{ status: number; body: unknown } | null> => {
    try {
      const response = await deps.fetch(url, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      return { status: response.status, body };
    } catch {
      return null;
    }
  };

  const processMark = (pid: number): Promise<string | null> => (deps.processMark ?? ((id) => processStartMark(id, deps.platform)))(pid).catch(() => null);

  /** Whether an answer on the health address reads like this runner's: ready, or still loading its model. */
  const looksLikeRunner = (answer: { status: number; body: unknown }): boolean => {
    if (typeof answer.body !== 'object' || answer.body === null) return false;
    const body = answer.body as { status?: unknown; error?: unknown };
    if (answer.status === 200) return body.status === 'ok';
    return answer.status === 503 && typeof body.error === 'object' && body.error !== null;
  };

  /**
   * A runner left behind by a host that ended without stopping it would hold
   * the memory the next one needs. It is ended only when everything its note
   * says still holds: the process with that number is the very one that was
   * started (same start moment as written down then), and a model server
   * answers on the port it was given. A process id alone is not enough,
   * since ids are handed out again, and neither is "something answers on
   * that port": after a restart of the computer both can belong to programs
   * that have nothing to do with this app. When any of it cannot be
   * confirmed, the note is thrown away and nothing is ended.
   */
  const endLeftover = async (): Promise<void> => {
    const file = join(deps.dir, RUN_FILE);
    let note: unknown;
    try {
      note = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return;
    }
    await rm(file, { force: true });
    if (typeof note !== 'object' || note === null) return;
    const { pid, port, mark } = note as { pid?: unknown; port?: unknown; mark?: unknown };
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return;
    if (typeof mark !== 'string' || mark === '') return;
    if ((await processMark(pid)) !== mark) return;
    const answer = await getJson(`http://127.0.0.1:${String(port)}/health`);
    if (answer === null || !looksLikeRunner(answer)) return;
    deps.log('a model runner left over from an earlier run was ended');
    audit('leftover', 'stopped');
    await killTree(pid, deps.platform).catch(() => undefined);
  };

  const killProc = async (p: LongProcess): Promise<void> => {
    try {
      await p.stop(tuning.stopGraceMs);
    } catch (err) {
      deps.log('the model runner did not stop cleanly', err);
    }
    await rm(join(deps.dir, RUN_FILE), { force: true }).catch(() => undefined);
  };

  /** Settles when the entry last withdrawn is out of force in this process (or the wait was given up). */
  let withdrawn: Promise<void> = Promise.resolve();
  const withdrawProvider = (): void => {
    if (!providerReported) return;
    providerReported = false;
    withdrawn = Promise.resolve(deps.reportProvider({ remove: true })).catch(() => undefined);
  };

  /** Checks the files, then starts one process and watches it. `mine` is the session it belongs to. */
  const launch = async (mine: number): Promise<void> => {
    const s = deps.settings();
    const binary = binaryOf(s);
    const model = modelOf(s);
    if (binary === undefined) return void fail('no-binary');
    if (model === undefined) return void fail('no-model');
    if (!(await isFile(binary))) return void fail('binary-missing');
    if (!(await isFile(model))) return void fail('model-missing');

    let backend: ConcreteBackend;
    if (s.backend === 'auto') {
      const hw = await deps.hardware().catch(() => null);
      backend = hw === null ? 'cpu' : chooseBackend(hw, deps.platform, deps.arch);
    } else {
      backend = s.backend;
    }
    let port: number;
    try {
      port = await freePort();
      await rotateLog();
      await mkdir(join(deps.dir, 'home'), { recursive: true });
      await mkdir(join(deps.dir, 'tmp'), { recursive: true });
    } catch (err) {
      deps.log('the model runner could not be prepared', err);
      return void fail('not-started');
    }
    const standIn = deps.overrides?.nodeBinary === true && /\.mjs$/i.test(binary);
    // It runs outside every container, and Windows looks for its libraries on PATH as well.
    const env = await withoutBotFolders(runnerEnv(binary, standIn), deps.platform);
    if (mine !== session || disposed) return;

    // Each conversation gets the window the owner chose: the server divides what it is given over its slots.
    const args = llamaServerArgs({ modelPath: model, port, contextTokens: totalContext(s.contextTokens, s.parallel), parallel: s.parallel, backend });
    const spec: LongProcessSpec = {
      file: standIn ? deps.execPath : binary,
      args: standIn ? [binary, ...args] : args,
      cwd: deps.dir,
      env,
      maxLogBytes: tuning.maxLogBytes,
    };

    logTail = '';
    let started: LongProcess;
    try {
      started = deps.startProcess(spec);
    } catch (err) {
      deps.log('the model runner could not be started', err);
      return void fail('not-started');
    }
    proc = started;
    readySince = null;
    writeLog(`\n--- ${deps.now().toISOString()} starting (${backend}) ---\n`);
    started.onStderr(writeLog);
    started.onStdout(writeLog);
    emit({ state: 'starting', port, model: basename(model), restarts: state.restarts });
    audit('start', 'started', `${backend}, ${String(s.contextTokens)} tokens x ${String(s.parallel)}`);
    if (started.pid !== undefined) {
      // The start moment goes into the note so that a later run can tell this process from another one that
      // was given its number. Without it the note is still written, and a later run then ends nothing.
      const mark = await processMark(started.pid);
      await writeFile(join(deps.dir, RUN_FILE), JSON.stringify({ pid: started.pid, port, ...(mark !== null ? { mark } : {}) })).catch(() => undefined);
    }
    void started.exited.then(() => onExit(mine, started));
    void watchLoad(mine, started, port, s.parallel);
  };

  /** Polls the health check until the model is loaded, then reads what was really loaded. */
  const watchLoad = async (mine: number, p: LongProcess, port: number, parallel: number): Promise<void> => {
    const root = `http://127.0.0.1:${String(port)}`;
    const deadline = deps.timers.now() + tuning.loadDeadlineMs;
    const current = (): boolean => mine === session && proc === p && !disposed;
    for (;;) {
      if (!current()) return;
      const health = await getJson(`${root}/health`);
      if (!current()) return;
      // 503 is the server saying "still loading"; no answer is the server not listening yet.
      if (health !== null && health.status === 200) break;
      if (deps.timers.now() >= deadline) {
        session += 1;
        proc = null;
        await killProc(p);
        fail('load-timeout');
        return;
      }
      await sleep(tuning.healthPollMs);
    }

    const props = await getJson(`${root}/props`);
    if (!current()) return;
    const window = props !== null && props.status === 200 ? perSlotFromProps(props.body, parallel) : undefined;
    if (window === undefined || window.perSlot < MIN_REPORTED_CONTEXT) {
      // Without the figure the runner reports there is nothing honest to budget against.
      session += 1;
      proc = null;
      await killProc(p);
      fail('no-window');
      return;
    }
    const listed = await getJson(`${root}/v1/models`);
    if (!current()) return;
    const model = firstModelId(listed?.body) ?? state.model ?? 'model';

    readySince = deps.timers.now();
    providerReported = true;
    // "Ready" has to mean that a message can be answered. This process never writes settings: the runner's
    // provider entry is written by main and comes back from there, and until it has, a message for the runner's
    // model finds no provider. So the entry is waited for before anyone is told the runner is ready.
    try {
      await deps.reportProvider({ port, model, perSlotContext: window.perSlot });
    } catch {
      // Reporting never throws by contract; if it did, the runner is up all the same.
    }
    if (!current()) return;
    emit({ state: 'ready', port, model, loadedContext: window.loaded, perSlotContext: window.perSlot, restarts: state.restarts });
    audit('ready', 'ok', `${String(window.perSlot)} tokens per conversation`);
  };

  /** The runner ended without being asked to. */
  const onExit = async (mine: number, p: LongProcess): Promise<void> => {
    if (mine !== session || proc !== p || disposed) return;
    proc = null;
    await rm(join(deps.dir, RUN_FILE), { force: true }).catch(() => undefined);
    withdrawProvider();
    if (mine !== session || disposed) return;
    if (p.pid === undefined) return void fail('not-started');

    // A runner that had been up for a good while is a new problem, not the same one again.
    let restarts = state.restarts;
    if (readySince !== null && deps.timers.now() - readySince >= tuning.stableMs) restarts = 0;
    readySince = null;
    if (restarts >= tuning.backoffMs.length) {
      state = { ...state, restarts };
      session += 1;
      return void fail('stopped-itself');
    }
    const wait = tuning.backoffMs[restarts] ?? 0;
    restarts += 1;
    emit({ state: 'starting', restarts, ...(state.model !== undefined ? { model: state.model } : {}) });
    audit('restart', 'scheduled', `attempt ${String(restarts)}`);
    backoffTimer = deps.timers.setTimeout(() => {
      backoffTimer = null;
      if (mine !== session || disposed) return;
      void launch(mine).catch((err: unknown) => {
        deps.log('the model runner could not be restarted', err);
        if (mine === session) fail('not-started');
      });
    }, wait);
  };

  /** Ends whatever is running or waiting to restart. Does not touch the status. */
  const halt = async (): Promise<void> => {
    session += 1;
    if (backoffTimer !== null) {
      deps.timers.clearTimeout(backoffTimer);
      backoffTimer = null;
    }
    const p = proc;
    proc = null;
    readySince = null;
    withdrawProvider();
    if (p !== null) await killProc(p);
    await logWrites;
  };

  const settled = (): Promise<ManagedRuntimeStatus> => {
    if (!busy()) return Promise.resolve(state);
    return new Promise((resolve) => waiters.push(() => resolve(state)));
  };

  const withinReply = async (): Promise<ManagedRuntimeStatus> => {
    let timer: unknown = null;
    await Promise.race([
      settled(),
      new Promise<void>((resolve) => {
        timer = deps.timers.setTimeout(resolve, tuning.replyWaitMs);
      }),
    ]);
    if (timer !== null) deps.timers.clearTimeout(timer);
    return state;
  };

  const begin = async (): Promise<void> => {
    await loadRecord();
    await endLeftover();
    session += 1;
    // A start the owner asked for begins a new count of restarts.
    state = { ...state, restarts: 0 };
    await launch(session);
  };

  const start = async (): Promise<ManagedRuntimeStatus> => {
    if (disposed) return state;
    await serial(async () => {
      if (disposed || running() || state.state === 'downloading') return;
      await begin();
    });
    return state.state === 'downloading' ? state : withinReply();
  };

  const stop = (): Promise<ManagedRuntimeStatus> =>
    serial(async () => {
      const was = state.state;
      await halt();
      if (disposed) return state;
      // "Stopped" is said once a message for the runner's model would be told so: while the entry is still in
      // force such a message is sent to a runner that is no longer there.
      await withdrawn;
      if (disposed) return state;
      if (was === 'downloading') return state;
      if (was === 'starting' || was === 'ready' || was === 'failed' || was === 'stopped') {
        emit({ state: 'stopped', restarts: 0 });
        if (was === 'starting' || was === 'ready') audit('stop', 'ok');
      } else {
        emit(idle());
      }
      return state;
    });

  // ----- Catalogue and install --------------------------------------------------

  const source = async (): Promise<CatalogueSource> => {
    const path = deps.overrides?.cataloguePath;
    if (path !== undefined) return (await readCatalogueFile(path)) ?? { date: RUNTIME_CATALOGUE_DATE, builds: [], models: [] };
    return { date: RUNTIME_CATALOGUE_DATE, builds: runtimeBuilds(), models: modelCatalogue() };
  };

  const hardware = async (): Promise<HardwareInfo> =>
    (await deps.hardware().catch(() => null)) ?? { platform: deps.platform, arch: deps.arch, ramBytes: 0, cpuCores: 0, gpus: [] };

  /** Where a catalogue path is fetched from, and whether an address may be contacted at all. */
  const downloadRules = (): { resolve(path: string): string | null; allowed(url: URL): boolean } => {
    const base = deps.overrides?.downloadBase;
    if (base !== undefined) {
      // Test builds: everything comes from the one stand-in server, and nothing else is contacted.
      const origin = new URL(base).origin;
      return {
        resolve: (path) => {
          try {
            return new URL(path.replace(/^\/+/, ''), base.endsWith('/') ? base : `${base}/`).toString();
          } catch {
            return null;
          }
        },
        allowed: (url) => url.origin === origin,
      };
    }
    return {
      resolve: (path) => {
        try {
          return new URL(path).toString();
        } catch {
          return null;
        }
      },
      allowed: (url) => url.protocol === 'https:' && url.username === '' && url.password === '' && RUNTIME_DOWNLOAD_HOSTS.includes(url.hostname),
    };
  };

  const runInstall = async (req: RuntimeInstallReq, signal: AbortSignal): Promise<{ ok: boolean; message?: string }> => {
    await loadRecord();
    const catalogue = await source();
    const model = catalogue.models.find((entry) => entry.id === req.modelId);
    const file = model?.files.find((candidate) => candidate.quant === req.quant);
    if (model === undefined || file === undefined) return { ok: false, message: DOWNLOAD_OFF };

    const s = deps.settings();
    const hw = await hardware();
    const backend: ConcreteBackend = s.backend === 'auto' ? chooseBackend(hw, deps.platform, deps.arch) : s.backend;
    // A runner the owner chose themselves is used as it is; none is fetched over it.
    const build = s.binaryPath === undefined ? findBuild(catalogue.builds, deps.platform, deps.arch, backend) : undefined;
    if (s.binaryPath === undefined && build === undefined && record.runner === undefined) {
      return { ok: false, message: 'There is no model runner to download for this kind of computer. Choose a llama-server program you already have instead.' };
    }

    const rules = downloadRules();
    let lastProgress = 0;
    const fetchOne = async (what: 'runner' | 'model', path: string, dest: string, bytes: number, sha256: string): Promise<string | null> => {
      const url = rules.resolve(path);
      if (url === null) return downloadFailureText('refused-address', what);
      emit({ state: 'downloading', progress: { what, receivedBytes: 0, totalBytes: bytes }, restarts: 0 });
      const result = await downloadVerified({
        url,
        dest,
        bytes,
        sha256,
        allowed: rules.allowed,
        fetch: deps.fetch,
        signal,
        onProgress: (receivedBytes) => {
          const now = deps.timers.now();
          if (receivedBytes < bytes && now - lastProgress < tuning.progressEveryMs) return;
          lastProgress = now;
          emit({ state: 'downloading', progress: { what, receivedBytes, totalBytes: bytes }, restarts: 0 });
        },
      });
      if (result.ok) return null;
      audit('install', 'failed', `${what}: ${result.reason}`);
      return downloadFailureText(result.reason, what);
    };

    if (build !== undefined && record.runner?.sha256 !== build.sha256) {
      const archive = join(deps.dir, 'downloads', `runner-${build.version}-${build.backend}.zip`);
      const problem = await fetchOne('runner', build.path, archive, build.bytes, build.sha256);
      if (problem !== null) return { ok: false, message: problem };
      const folder = `bin/${build.version}-${build.backend}`;
      const target = insideDir(deps.dir, folder);
      if (target === null) return { ok: false, message: DOWNLOAD_OFF };
      const unpacked = await unpackRunner(archive, target, build.binary);
      await rm(archive, { force: true }).catch(() => undefined);
      if (!unpacked.ok) {
        audit('install', 'failed', 'runner: unpack');
        return { ok: false, message: unpacked.message };
      }
      const previous = record.runner?.folder;
      record = { ...record, runner: { version: build.version, backend: build.backend, sha256: build.sha256, folder, binary: build.binary } };
      await writeRecord(deps.dir, record);
      if (previous !== undefined && previous !== folder) {
        const old = insideDir(deps.dir, previous);
        if (old !== null) await rm(old, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (!record.models.some((installed) => installed.id === model.id && installed.quant === file.quant && installed.sha256 === file.sha256)) {
      const relative = `models/${model.id}-${file.quant}.gguf`;
      const dest = insideDir(deps.dir, relative);
      if (dest === null) return { ok: false, message: DOWNLOAD_OFF };
      const problem = await fetchOne('model', file.path, dest, file.bytes, file.sha256);
      if (problem !== null) return { ok: false, message: problem };
      record = {
        ...record,
        models: [...record.models.filter((installed) => !(installed.id === model.id && installed.quant === file.quant)), { id: model.id, quant: file.quant, file: relative, sha256: file.sha256, bytes: file.bytes }],
      };
      await writeRecord(deps.dir, record);
    }
    audit('install', 'ok', `${model.id} ${file.quant}`);
    return { ok: true };
  };

  const install = async (req: RuntimeInstallReq, signal?: AbortSignal): Promise<{ ok: boolean; message?: string }> => {
    if (disposed) return { ok: false, message: DOWNLOAD_OFF };
    if (installing !== null) return { ok: false, message: 'A download is already running. Wait for it to finish, or stop it first.' };
    if (running()) return { ok: false, message: 'Stop the model runner before downloading another one.' };
    const abort = new AbortController();
    const combined = signal !== undefined ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const outcome = runInstall(req, combined)
      .catch((err: unknown): { ok: boolean; message?: string } => {
        deps.log('the download failed', err);
        return { ok: false, message: 'The download could not be finished. Try again.' };
      })
      .then((result) => {
        installing = null;
        if (disposed) return result;
        if (state.state === 'downloading') {
          // A download the owner stopped is not a failure; a wrong or unreachable one is, and says what to do.
          emit(result.ok || combined.aborted ? idle() : { state: 'failed', error: result.message ?? DOWNLOAD_OFF, restarts: 0 });
        } else if (result.ok && !running()) {
          emit(idle());
        }
        return result;
      });
    installing = { outcome, abort };
    let timer: unknown = null;
    const answer = await Promise.race([
      outcome,
      new Promise<null>((resolve) => {
        timer = deps.timers.setTimeout(() => resolve(null), tuning.replyWaitMs);
      }),
    ]);
    if (timer !== null) deps.timers.clearTimeout(timer);
    return answer ?? { ok: true, message: 'The download is running. You can keep using the app; this page shows how far it is.' };
  };

  const remove = (): Promise<{ ok: boolean; message?: string }> =>
    serial(async () => {
      installing?.abort.abort();
      await installing?.outcome.catch(() => undefined);
      await loadRecord();
      const s = deps.settings();
      const had = record.runner !== undefined || record.models.length > 0;
      // The runner is stopped only when it runs something of the app's; the owner's own files are not this button's business.
      const usesInstalled = s.binaryPath === undefined || s.modelPath === undefined;
      let halted = false;
      if (had && usesInstalled && (running() || backoffTimer !== null)) {
        await halt();
        halted = true;
      }
      for (const name of ['bin', 'models', 'downloads', RECORD_FILE]) {
        await rm(join(deps.dir, name), { recursive: true, force: true }).catch(() => undefined);
      }
      record = emptyRecord();
      if (!had) return { ok: false, message: 'There is nothing the app downloaded to remove. Files you chose yourself are not touched.' };
      audit('remove', 'ok');
      if (halted || !running()) emit(idle());
      return { ok: true };
    });

  // ----- Settings -------------------------------------------------------------

  const onSettingsChanged = (settings: Settings): void => {
    if (disposed) return;
    const next = settings.runtime;
    const previous = known;
    known = next;
    inUse = usesManagedRunner(settings);

    // An entry left in settings by a host that ended without stopping its runner points at nothing.
    if (!providerReported && !running() && settings.providers.some((provider) => provider.id === MANAGED_PROVIDER_ID)) {
      void deps.reportProvider({ remove: true });
    }

    if (previous === undefined) {
      void loadRecord()
        .then(() => {
          if (disposed) return;
          if (state.state === 'not-set-up' || state.state === 'installed') {
            const now = idle();
            if (now.state !== state.state) emit(now);
            // Read again rather than remembered: main sends the settings a second time right after the host is ready.
            const current = deps.settings();
            // Started with the app when the owner ticked that, and also whenever something they set up (the everyday
            // model, a bot, a messaging bot) answers with this runner's model: without it running, every chat,
            // scheduled task and message would fail after each restart with nothing saying why.
            if (current.enabled && (current.autoStart || inUse) && now.state === 'installed') void start();
          }
        })
        .catch((err: unknown) => deps.log('the model runner record could not be read', err));
      return;
    }
    if (previous.enabled && !next.enabled) {
      if (running() || backoffTimer !== null) void stop();
      return;
    }
    if (launchKey(previous) === launchKey(next)) return;
    if (running() || backoffTimer !== null) {
      // The server takes its window, its slots and its model at start-up only.
      audit('restart', 'settings-changed');
      void serial(async () => {
        await halt();
        if (disposed) return;
        await begin();
      });
      return;
    }
    if (state.state !== 'downloading') emit(idle());
  };

  const catalogue = async (): Promise<RuntimeCatalogue> => {
    const [from, hw] = await Promise.all([source(), hardware()]);
    return {
      date: from.date,
      models: from.models.map((entry) => {
        const recommended = chooseQuant(entry, hw);
        return {
          id: entry.id,
          label: entry.label,
          note: entry.note,
          quants: entry.quants.map((quant) => ({ ...quant })),
          trainedContext: entry.trainedContext,
          ...(recommended !== undefined ? { recommendedQuant: recommended } : {}),
        };
      }),
      downloadHosts: [...RUNTIME_DOWNLOAD_HOSTS],
    };
  };

  return {
    status: () => ({ ...state }),
    hardware,
    catalogue,
    install,
    cancelInstall: () => installing?.abort.abort(),
    start,
    stop,
    remove,
    onSettingsChanged,
    settled,
    installOutcome: () => installing?.outcome ?? null,
    async shutdown() {
      if (disposed) return;
      installing?.abort.abort();
      // The provider entry is withdrawn before the status goes quiet: main must not keep pointing at a port nobody answers.
      await serial(() => halt());
      disposed = true;
      state = { state: 'stopped', restarts: 0 };
      const done = waiters;
      waiters = [];
      for (const wake of done) wake();
    },
  };
}

function firstModelId(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return undefined;
  for (const entry of data) {
    if (typeof entry === 'object' && entry !== null) {
      const id = (entry as { id?: unknown }).id;
      if (typeof id === 'string' && id !== '' && id.length <= 256) return id;
    }
  }
  return undefined;
}
