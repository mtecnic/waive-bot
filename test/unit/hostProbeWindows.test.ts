import { mkdirSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setBotFolders } from '../../src/agent-host/sandbox/botFolders';
import { findProgram } from '../../src/agent-host/sandbox/hostProgram';
import { outsideBotFolders } from '../../src/agent-host/sandbox/hostProbe';
import type * as Proc from '../../src/agent-host/sandbox/proc';
import { containProgram, createCommandRunner, createHostWindowsContainer, prepareServiceLaunch, RUNNER_TEXTS, SERVICE_TEXTS, windowsSandboxRunner } from '../../src/agent-host/sandbox/runner';
import { CONTAINER_LATE } from '../../src/agent-host/sandbox/winContainer';
import type * as WinContainer from '../../src/agent-host/sandbox/winContainer';
import type { ContainedStart, WindowsContainer } from '../../src/agent-host/sandbox/winContainer';
import type { RunnerCapabilities, SandboxPolicy } from '../../src/shared/sandbox';
import { makeTempDir, removeTempDir } from '../fixtures/platform';
import { withPath } from '../fixtures/plantedPrograms';
import { drained, WAIT } from '../fixtures/waits';

/**
 * The look for programs that only Windows does: the PowerShells for the container, and the tools whose folders a
 * contained start may read. Here the disk is made up and nothing is started, so that this runs on every system:
 * what would have been started, outside any container, is written down. With real programs it is in
 * hostProbe.test.ts, for what every system does.
 */
const BOT = 'C:\\Bots\\one';
const TOOLS = 'C:\\Owner\\Tools';
const PYTHON = 'C:\\Owner\\Python';

const world = vi.hoisted(() => ({
  files: new Set<string>(),
  /** Every start outside a container: the program, and the PATH it was given. */
  started: [] as { file: string; path: string; env: Record<string, string>; args: readonly string[]; cwd: string }[],
  /** How each start ends. Null: it was stopped, because it took too long. */
  exitCode: 0 as number | null,
  shells: [] as (() => Promise<{ file: string } | null>)[],
  /** Folders on a network drive that gives no answer for now. */
  silent: new Set<string>(),
  /** Folders that say only after a while that they are not there, and how often each was asked. */
  slow: new Map<string, number>(),
  /** Folders that are links, and where each leads. Null: it cannot be looked up now. */
  links: new Map<string, string | null>(),
}));
/** Only the folders these tests make up: on a real Windows PC the temporary folder is on C: as well. */
const madeUp = (path: unknown): path is string => typeof path === 'string' && /^(?:C:\\(?:$|(?:Bots|Owner|Turn\d+|app)(?:\\|$))|\\\\server\\)/i.test(path);
const notThereAfterAWhile = (path: string): Promise<never> => {
  world.slow.set(path, (world.slow.get(path) ?? 0) + 1);
  return new Promise((_, reject) => setTimeout(() => reject(missing()), 700));
};
const missing = (): Error => Object.assign(new Error('not there'), { code: 'ENOENT' });

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof FsPromises>();
  const isDir = (path: string): boolean => [...world.files].some((file) => file.toLowerCase().startsWith(`${path.toLowerCase().replace(/\\+$/, '')}\\`));
  const there = (path: string): boolean => isDir(path) || [...world.files].some((file) => file.toLowerCase() === path.toLowerCase());
  return {
    ...real,
    stat: (path: string, ...rest: []) => (!madeUp(path) ? real.stat(path, ...rest) : there(path) ? Promise.resolve({ isFile: () => !isDir(path), isDirectory: () => isDir(path) }) : Promise.reject(missing())),
    realpath: (path: string, ...rest: []) => (world.silent.has(path) ? new Promise(() => undefined) : world.slow.has(path) ? notThereAfterAWhile(path) : world.links.has(path) ? (world.links.get(path) === null ? Promise.reject(missing()) : Promise.resolve(world.links.get(path))) : !madeUp(path) ? real.realpath(path, ...rest) : there(path) ? Promise.resolve(path) : Promise.reject(missing())),
    readlink: (path: string, ...rest: []) => (madeUp(path) ? Promise.reject(missing()) : real.readlink(path, ...rest)),
  };
});

vi.mock('../../src/agent-host/sandbox/proc', async (original) => ({
  ...(await original<typeof Proc>()),
  spawnBounded: (spec: { file: string; args: string[]; cwd: string; env: Record<string, string> }) => {
    world.started.push({ file: spec.file, path: spec.env['PATH'] ?? spec.env['Path'] ?? '', env: spec.env, args: spec.args, cwd: spec.cwd });
    const stdout = spec.args.some((arg) => arg.includes('sys.base_prefix')) ? `${PYTHON}\r\n` : '';
    return Promise.resolve({ exitCode: world.exitCode, stdout, stderr: '', truncated: false, timedOut: world.exitCode === null, cancelled: false, durationMs: 1 });
  },
}));

vi.mock('../../src/agent-host/sandbox/winContainer', async (original) => ({
  ...(await original<typeof WinContainer>()),
  createWindowsContainer: (_options: unknown, shells: typeof world.shells) => {
    world.shells = shells;
    return {};
  },
}));

const log = (): void => undefined;
const IN_FORCE: RunnerCapabilities = { kind: 'windows-sandbox', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, nulDeviceClosed: true, note: '' };

/** A container that takes every start and writes down which programs it was told of. */
function container(shell = `${TOOLS}\\pwsh.exe`): WindowsContainer & { told: string[]; starts: ContainedStart[] } {
  const told: string[] = [];
  const starts: ContainedStart[] = [];
  return {
    told,
    starts,
    helperPath: 'C:\\app\\waivebot-run.exe',
    probe: () => Promise.resolve(IN_FORCE),
    decided: () => Promise.resolve(IN_FORCE),
    peek: () => Promise.resolve(IN_FORCE),
    checked: () => Promise.resolve(IN_FORCE),
    shell: () => Promise.resolve({ name: 'pwsh', file: shell }),
    onChange: () => () => undefined,
    prepare(start, tools) {
      starts.push(start);
      told.push(...tools);
      return Promise.resolve({ ok: false, reason: 'not in this test' });
    },
    botFolders: () => Promise.resolve([]),
    revokeOwner: () => Promise.resolve(),
    reconcile: () => Promise.resolve(),
  };
}

let dir: string;
let restorePath: () => void;
/** A PATH of its own for each test: what was found is remembered for each. */
let turn = 0;
const bots = (...dirs: string[]): void => setBotFolders(() => Promise.resolve(dirs));
const startedFiles = (): string[] => world.started.map((start) => start.file).sort();
const inBotFolder = (path: string): boolean => path.toLowerCase().startsWith(BOT.toLowerCase());

function policy(): SandboxPolicy {
  mkdirSync(join(dir, 'workspace'), { recursive: true });
  return {
    botId: 'assistant',
    workspaceRoot: join(dir, 'workspace'),
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(dir, 'scratch'),
    stateDir: join(dir, 'state'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 30_000, maxTimeoutMs: 60_000, maxStdoutBytes: 4096, maxStderrBytes: 4096 },
    preset: 'ask',
  };
}

beforeEach(() => {
  dir = makeTempDir('wb-host-probe-win-');
  world.started.length = 0;
  world.exitCode = 0;
  const names = ['pwsh', 'powershell', 'git', 'node', 'python3', 'python', 'py'];
  world.files = new Set([...names.map((name) => `${BOT}\\bin\\${name}.exe`), ...names.filter((name) => name !== 'py').map((name) => `${TOOLS}\\${name}.exe`), `${PYTHON}\\Lib\\os.py`, `${PYTHON}\\python.exe`]);
  world.silent.clear();
  world.links.clear();
  world.slow.clear();
  turn += 1;
  vi.stubEnv('PATHEXT', '.exe');
  restorePath = withPath([`${BOT}\\bin`, TOOLS, `C:\\Turn${String(turn)}`].join(';'));
  bots(BOT);
});

afterEach(() => {
  restorePath();
  vi.unstubAllEnvs();
  setBotFolders(() => Promise.resolve([]));
  removeTempDir(dir);
});

describe('what Windows starts outside the container to find out what works', () => {
  it('the PowerShells for the container: none in a bot’s folder is started, the next one on PATH is', async () => {
    createHostWindowsContainer({ helperPath: 'C:\\app\\waivebot-run.exe', dataDir: dir, homeDir: dir, log });
    expect((await Promise.all(world.shells.map((find) => find()))).map((shell) => shell?.file)).toEqual([`${TOOLS}\\pwsh.exe`, `${TOOLS}\\powershell.exe`]);
    expect(startedFiles()).toEqual([`${TOOLS}\\powershell.exe`, `${TOOLS}\\pwsh.exe`]);
    // Nor does what is started find anything of the bot's on its own PATH.
    expect(world.started.filter((start) => /Bots/i.test(start.path))).toEqual([]);
  });

  it('the PowerShells are looked for before the bots are known: then none is started, and the look waits', async () => {
    let known: ((dirs: string[]) => void) | undefined;
    setBotFolders(() => new Promise((resolve) => (known = resolve)));
    createHostWindowsContainer({ helperPath: 'C:\\app\\waivebot-run.exe', dataDir: dir, homeDir: dir, log }, ['pwsh']);
    const found = world.shells[0]?.();
    await vi.waitFor(() => expect(known).toBeDefined(), WAIT);
    // The made-up disk answers at once: a look that did not wait would have started the first file by now.
    await drained();
    expect(world.started).toEqual([]);
    bots(BOT);
    known?.([BOT]);
    expect((await found)?.file).toBe(`${TOOLS}\\pwsh.exe`);
    expect(startedFiles()).toEqual([`${TOOLS}\\pwsh.exe`]);
  });

  it('a PowerShell that took too long to start is told apart from one that is not there', async () => {
    const look = (): Promise<unknown> | undefined => {
      createHostWindowsContainer({ helperPath: 'C:\\app\\waivebot-run.exe', dataDir: dir, homeDir: dir, log }, ['pwsh']);
      return world.shells[0]?.();
    };
    world.exitCode = null;
    expect(await look()).toBe('cut');
    expect(startedFiles()).toEqual([`${TOOLS}\\pwsh.exe`]);
    world.files.delete(`${TOOLS}\\pwsh.exe`);
    vi.stubEnv('PATHEXT', '.exe;.com');
    expect(await look()).toBeNull();
  });

  it('an answer that main never gives is no "there is no PowerShell": the look goes on until the folders are known', async () => {
    let asked = 0;
    setBotFolders(() => {
      asked += 1;
      return Promise.reject(new Error('main did not answer'));
    });
    createHostWindowsContainer({ helperPath: 'C:\\app\\waivebot-run.exe', dataDir: dir, homeDir: dir, log }, ['pwsh']);
    let ended = false;
    const found = world.shells[0]?.().finally(() => (ended = true));
    await vi.waitFor(() => expect(asked).toBeGreaterThan(1), WAIT);
    expect(ended).toBe(false);
    expect(world.started).toEqual([]);
    bots(BOT);
    expect((await found)?.file).toBe(`${TOOLS}\\pwsh.exe`);
  });

  it('a program that may not run in the container is not started without it while the folders are not known', async () => {
    const off = { ...container(), decided: () => Promise.resolve({ ...IN_FORCE, available: false }) };
    const coding = () => containProgram({ owner: 'engine-codex', file: `${TOOLS}\\codex.exe`, args: [], folder: policy().workspaceRoot, scratchDir: join(dir, 'work'), env: {}, network: true, timeoutMs: 1000 }, { log, windowsContainer: off });
    const addOn = () => prepareServiceLaunch({ command: 'node', args: [] }, policy(), { platform: 'win32', log, windowsContainer: off });
    setBotFolders(null);
    expect(await coding()).toMatchObject({ ok: false, later: true });
    expect(await addOn()).toEqual({ ok: false, message: SERVICE_TEXTS.notYet });
    bots(BOT);
    // Nor while the check of the container is late: it may still say that there is one.
    off.decided = () => Promise.resolve(CONTAINER_LATE);
    expect(await coding()).toMatchObject({ ok: false, later: true });
    expect(await addOn()).toEqual({ ok: false, message: SERVICE_TEXTS.notYet });
    off.decided = () => Promise.resolve({ ...IN_FORCE, available: false });
    expect(await coding()).toBeNull();
    // Known again, it starts as before, past the bots' folders. cmd.exe is told not to look where the program stands.
    const service = await addOn();
    expect(service).toMatchObject({ ok: true, launch: { contained: false, env: { NoDefaultCurrentDirectoryInExePath: '1' } } });
    expect(service.ok && Object.entries(service.launch.env).filter(([name, value]) => name.toUpperCase() === 'PATH' && /Bots/i.test(value))).toEqual([]);
  });

  it('a program is tried in its own folder, and one on a network share, where cmd.exe cannot stand, in the one of Windows', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    world.files.add('\\\\server\\home\\npm\\claude.exe');
    const env = { ...process.env, PATH: ['\\\\server\\home\\npm', TOOLS].join(';'), Path: undefined };
    expect(await findProgram('claude', { platform: 'win32', env })).toBe('\\\\server\\home\\npm\\claude.exe');
    expect(await findProgram('git', { platform: 'win32', env })).toBe(`${TOOLS}\\git.exe`);
    expect(world.started.map((start) => start.cwd)).toEqual(['C:\\Windows', TOOLS]);
  });

  it('the tools a contained start may read, for a command, an add-on program and a coding program', async () => {
    const command = container();
    await windowsSandboxRunner(log, command).run({ shell: 'none', command: 'git', args: ['status'] }, policy(), new AbortController().signal);
    expect(command.told).toEqual([`${TOOLS}\\git.exe`, `${TOOLS}\\node.exe`, `${TOOLS}\\pwsh.exe`]);

    const addOn = container();
    await prepareServiceLaunch({ command: 'node', args: [] }, policy(), { platform: 'win32', log, windowsContainer: addOn });
    expect(addOn.told).toEqual([`${TOOLS}\\git.exe`, `${TOOLS}\\node.exe`]);

    const coding = container();
    await containProgram({ owner: 'engine-codex', file: `${TOOLS}\\codex.exe`, args: [], folder: policy().workspaceRoot, scratchDir: join(dir, 'work'), env: {}, network: true, timeoutMs: 1000 }, { log, windowsContainer: coding });
    expect(coding.told).toEqual([`${TOOLS}\\git.exe`, `${TOOLS}\\node.exe`]);

    expect(world.started.length).toBeGreaterThan(0);
    expect(world.started.filter((start) => inBotFolder(start.file) || /Bots/i.test(start.path))).toEqual([]);
  });

  it('the tools are looked for again once the folder of one has become a bot’s', async () => {
    bots();
    const start = { owner: 'engine-codex', file: `${TOOLS}\\codex.exe`, args: [], folder: policy().workspaceRoot, scratchDir: join(dir, 'work'), env: {}, network: true, timeoutMs: 1000 };
    const before = container();
    await containProgram(start, { log, windowsContainer: before });
    expect(before.told).toEqual([`${BOT}\\bin\\git.exe`, `${BOT}\\bin\\node.exe`]);
    bots(BOT);
    world.started.length = 0;
    const after = container();
    await containProgram(start, { log, windowsContainer: after });
    expect(after.told).toEqual([`${TOOLS}\\git.exe`, `${TOOLS}\\node.exe`]);
    expect(startedFiles().filter(inBotFolder)).toEqual([]);
  });

  it('one bot’s folder on a drive that stopped answering holds nobody up, and still counts where it was last', async () => {
    // A folder of its own in each of these two: what was seen of one is remembered.
    const far = 'C:\\Bots\\far';
    bots(far);
    expect(await outsideBotFolders(`${far}\\bin\\git.exe`, 'win32')).toBe(false);
    world.silent.add(far);
    const began = Date.now();
    for (let look = 0; look < 20; look += 1) expect(await outsideBotFolders(`${TOOLS}\\git.exe`, 'win32')).toBe(true);
    // The first look waits half a second for it, the others not at all.
    expect(Date.now() - began).toBeLessThan(5000);
    expect(await outsideBotFolders(`${far}\\bin\\git.exe`, 'win32')).toBe(false);
  });

  it('one that answers only after a while is not asked again at every look', async () => {
    const far = 'C:\\Bots\\slow';
    bots(far);
    expect(await outsideBotFolders(`${TOOLS}\\git.exe`, 'win32')).toBe(true);
    world.slow.set(far, 0);
    const until = Date.now() + 1000;
    while (Date.now() < until) {
      expect(await outsideBotFolders(`${TOOLS}\\git.exe`, 'win32')).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(world.slow.get(far)).toBe(1);
    expect(await outsideBotFolders(`${far}\\git.exe`, 'win32')).toBe(false);
  });

  it('a bot’s folder that is a link and cannot be looked up for a moment still counts where it was last', async () => {
    const linked = 'C:\\Bots\\linked';
    bots(linked);
    world.links.set(linked, 'C:\\Owner');
    const git = `${TOOLS}\\git.exe`;
    expect(await outsideBotFolders(git, 'win32')).toBe(false);
    world.links.set(linked, null);
    for (let look = 0; look < 3; look += 1) expect(await outsideBotFolders(git, 'win32')).toBe(false);
    // It answers again, and is an ordinary folder now.
    world.links.set(linked, linked);
    expect(await outsideBotFolders(git, 'win32')).toBe(true);
  });

  it('Python is looked for outside the folders of all bots, also of one the container has no record of', async () => {
    const seen = container();
    await windowsSandboxRunner(log, seen).run({ shell: 'none', command: 'python', args: ['x.py'] }, policy(), new AbortController().signal);
    expect(seen.told).toContain(`${PYTHON}\\python.exe`);
    expect(startedFiles().filter(inBotFolder)).toEqual([]);
    // Nobody can say which folders are the bots': no Python is started, or opened to the container.
    setBotFolders(null);
    world.started.length = 0;
    const blind = container();
    await prepareServiceLaunch({ command: 'python', args: ['x.py'] }, policy(), { platform: 'win32', log, windowsContainer: blind });
    expect(blind.starts).toHaveLength(1);
    expect(blind.told).toEqual([]);
    expect(world.started).toEqual([]);
  });

  it('a PowerShell the container was seen to run is used no more once it lies in a bot’s folder', async () => {
    const runner = windowsSandboxRunner(log, container(`${BOT}\\bin\\pwsh.exe`));
    expect(await runner.run({ shell: 'powershell', command: 'Get-Date' }, policy(), new AbortController().signal)).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.noShell });
    expect(startedFiles().filter(inBotFolder)).toEqual([]);
  });

  it('a Git command that runs outside the container finds its Git past the bots’ folders', async () => {
    const runner = createCommandRunner({ platform: 'win32', windowsContainer: container(), gitNoHooksDir: join(dir, 'no-hooks'), log });
    for (const byRule of [undefined, { repository: join(dir, 'workspace') }]) {
      world.started.length = 0;
      expect(await runner.runOutside?.({ shell: 'powershell', command: 'git status' }, policy(), new AbortController().signal, undefined, byRule)).toMatchObject({ exitCode: 0 });
      const command = world.started.at(-1);
      expect(command?.file).toBe(`${TOOLS}\\pwsh.exe`);
      expect(command?.path).toBe(TOOLS);
      expect(command?.env['GIT_CONFIG_KEY_0']).toBe('core.hooksPath');
      expect(startedFiles().filter(inBotFolder)).toEqual([]);
    }
  });
});
