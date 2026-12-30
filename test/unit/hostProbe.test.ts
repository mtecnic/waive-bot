import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBotFolders, RULES_FRESH_MS, setBotFolders, SILENT_MS } from '../../src/agent-host/sandbox/botFolders';
import type { BotFolderSources } from '../../src/agent-host/sandbox/botFolders';
import { createHostProbe, liesOutside, outsideBotFolders, withoutBotFolders } from '../../src/agent-host/sandbox/hostProbe';
import { findProgram, runHostProgram } from '../../src/agent-host/sandbox/hostProgram';
import { createCommandRunner, linuxNamespaceRunner, prepareServiceLaunch, restrictedProcessRunner, RUNNER_TEXTS, SERVICE_TEXTS } from '../../src/agent-host/sandbox/runner';
import { createProbe } from '../../src/agent-host/sandbox/interpreters';
import { processStartMark, spawnBounded } from '../../src/agent-host/sandbox/proc';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { makeTempDir, NO_SYMLINKS, removeTempDir, WINDOWS } from '../fixtures/platform';
import { pathNow, plantedPrograms, withPath } from '../fixtures/plantedPrograms';
import type { Planted } from '../fixtures/plantedPrograms';
import { drained, quiet, until } from '../fixtures/waits';

/**
 * What the app starts outside every container never lies in a folder a bot can change. These tests put real
 * programs on a real PATH, one of them in a bot's folder and in front of the others, and look at which were
 * started. The callers that exist only on Windows are in hostProbeWindows.test.ts, the ones inside the agent host
 * in hostProbeHost.test.ts.
 */
const log = (): void => undefined;
const never = (): AbortSignal => new AbortController().signal;

let dir: string;
let bot: string;
let tools: string;
let planted: Planted;
let restorePath: () => void;

/** The bot's folder first, then one of the owner's, then what this computer has. */
const usePath = (...dirs: string[]): void => {
  restorePath();
  restorePath = withPath([...dirs, pathNow()].join(delimiter));
};
const bots = (...dirs: string[]): void => setBotFolders(() => Promise.resolve(dirs));

function policy(over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  mkdirSync(join(bot), { recursive: true });
  return {
    botId: 'assistant',
    workspaceRoot: bot,
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(dir, 'scratch'),
    stateDir: join(dir, 'state'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 30_000, maxTimeoutMs: 60_000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 1024 * 1024 },
    preset: 'ask',
    ...over,
  };
}

/** Every program the Linux container is set up with. Each works, so that one that was started shows. */
const plantSetUp = async (where: string): Promise<void> => {
  for (const name of ['unshare', 'sh', 'setpriv', 'mount', 'umount', 'mkdir', 'cat']) planted.plant(where, name, { then: (await createHostProbe('linux')(name)) ?? `/usr/bin/${name}` });
};

beforeEach(() => {
  dir = makeTempDir('wb-host-probe-');
  [bot, tools] = [join(dir, 'bot'), join(dir, 'tools')];
  planted = plantedPrograms(join(dir, 'started.txt'));
  restorePath = () => undefined;
});

afterEach(() => {
  restorePath();
  vi.unstubAllEnvs();
  setBotFolders(() => Promise.resolve([]));
  removeTempDir(dir);
});

describe('the look for a program on PATH', () => {
  it('passes over a file in a bot’s folder for the next one on PATH, never starts it, and starts nothing while standing in that folder', async () => {
    planted.plant(join(bot, 'bin'), 'wb-tool');
    const own = planted.plant(tools, 'wb-tool');
    usePath(join(bot, 'bin'), tools);
    bots(bot);
    expect(await createHostProbe(process.platform)('wb-tool')).toBe(own);
    expect(planted.started()).toEqual([own]);
    expect(planted.stoodIn()).toEqual([tools]);
  });

  it('gives no answer from before for a folder that has become a bot’s, and starts nothing twice', async () => {
    const first = planted.plant(join(bot, 'bin'), 'wb-tool');
    const second = planted.plant(tools, 'wb-tool');
    usePath(join(bot, 'bin'), tools);
    const probe = createHostProbe(process.platform);
    expect(await probe('wb-tool')).toBe(first);
    bots(bot);
    expect(await probe('wb-tool')).toBe(second);
    // The same probe for whoever asks next, with what was found by then.
    expect(await createHostProbe(process.platform)('wb-tool')).toBe(second);
    bots(bot, tools);
    expect(await probe('wb-tool')).toBeNull();
    bots(bot);
    expect(await probe('wb-tool')).toBe(second);
    expect(planted.started()).toEqual([first, second]);
  });

  it('starts nothing before anybody has said which folders are the bots’, and that is no lasting answer', async () => {
    const file = planted.plant(tools, 'wb-tool');
    usePath(tools);
    const probe = createHostProbe(process.platform);
    setBotFolders(null);
    expect(await probe('wb-tool')).toBeNull();
    setBotFolders(() => Promise.reject(new Error('main did not answer')));
    expect(await probe('wb-tool')).toBeNull();
    expect(planted.started()).toEqual([]);
    bots(bot);
    expect(await probe('wb-tool')).toBe(file);
  });

  it('a program that is started looks its own helpers up on a PATH without the bots’ folders', async () => {
    planted.plant(join(bot, 'bin'), 'wb-helper');
    const helper = planted.plant(join(dir, 'more'), 'wb-helper');
    const file = planted.plant(tools, 'wb-tool', { uses: 'wb-helper' });
    usePath(join(bot, 'bin'), tools, join(dir, 'more'));
    bots(bot);
    expect(await createHostProbe(process.platform)('wb-tool')).toBe(file);
    expect(planted.started()).toEqual([file, helper]);
    expect(await findProgram('wb-tool')).toBe(file);
    expect(planted.started().splice(2)).toEqual([file, helper]);
    // The same for a program the app starts by its full path (git, docker, a coding program). It stands in the
    // bot's folder, where Windows would look before PATH.
    planted.plant(bot, 'wb-helper');
    const result = await runHostProgram({ file, args: [], cwd: bot, env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), timeoutMs: 20_000 });
    expect(result.exitCode).toBe(0);
    expect(planted.started().splice(4)).toEqual([file, helper]);
  });

  it('an add-on program the owner lets run without the container is found past the bot’s folder, and is not started while the folders are not known', async () => {
    planted.plant(join(bot, 'bin'), 'wb-server');
    const own = planted.plant(tools, 'wb-server');
    usePath(join(bot, 'bin'), tools);
    bots(bot);
    const rules = policy({ workspaceRoot: join(dir, 'service') });
    const start = () => prepareServiceLaunch({ command: 'wb-server', args: [] }, rules, { platform: process.platform, log, uncontained: true });
    const service = await start();
    if (!service.ok) throw new Error(service.message);
    await spawnBounded({ ...service.launch, timeoutMs: 20_000, maxStdoutBytes: 4096, maxStderrBytes: 4096 }, never());
    expect(planted.started()).toEqual([own]);
    setBotFolders(null);
    expect(await start()).toEqual({ ok: false, message: SERVICE_TEXTS.notYet });
  });

  it.skipIf(WINDOWS)('the programs that read when a process began are not looked for on PATH', async () => {
    for (const name of ['ps', 'powershell.exe']) planted.plant(join(bot, 'bin'), name);
    usePath(join(bot, 'bin'));
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    for (const platform of ['darwin', 'win32'] as const) await processStartMark(process.pid, platform);
    expect(planted.started()).toEqual([]);
  });

  it('findProgram (coding programs) passes over it too', async () => {
    planted.plant(join(bot, 'bin'), 'wb-tool');
    const own = planted.plant(tools, 'wb-tool');
    usePath(join(bot, 'bin'), tools);
    bots(bot);
    expect(await findProgram('wb-tool')).toBe(own);
    expect(planted.started()).toEqual([own]);
  });
});

describe('the shell and the tools of a command', () => {
  const [shell, names] = WINDOWS ? (['powershell', ['pwsh', 'powershell']] as const) : (['sh', ['sh']] as const);

  it('the plain runner finds its shell past the bot’s folder', async () => {
    for (const name of names) planted.plant(join(bot, 'bin'), name);
    usePath(join(bot, 'bin'));
    bots(bot);
    const runner = createCommandRunner({ platform: process.platform, force: 'restricted-process', log });
    expect(await runner.capabilities()).toMatchObject({ kind: 'restricted-process', available: true });
    const result = await runner.run({ shell, command: 'echo it-ran' }, policy(), never());
    expect(result).toMatchObject({ exitCode: 0 });
    expect(result.stdout.trim()).toBe('it-ran');
    expect(planted.started()).toEqual([]);
  }, 60_000);

  it('the plain runner looks for another shell once the folder of the one it found has become a bot’s', async () => {
    const [first] = names.map((name) => planted.plant(join(bot, 'bin'), name));
    usePath(join(bot, 'bin'));
    const runner = restrictedProcessRunner(log);
    expect(await runner.capabilities()).toMatchObject({ available: true });
    expect(planted.started()).toEqual([first]);
    bots(bot);
    expect((await runner.run({ shell, command: 'echo it-ran' }, policy(), never())).stdout.trim()).toBe('it-ran');
    expect(planted.started()).toEqual([first]);
  }, 60_000);

  it('the plain runner says it has no shell while the only one lies in a bot’s folder', async () => {
    for (const name of names) planted.plant(join(bot, 'bin'), name);
    restorePath = withPath(join(bot, 'bin'));
    const runner = createCommandRunner({ platform: process.platform, force: 'restricted-process', log });
    bots(bot);
    expect(await runner.capabilities()).toMatchObject({ available: false });
    expect(await runner.run({ shell, command: 'echo it-ran' }, policy(), never())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.noShell });
    expect(planted.started()).toEqual([]);
  });

  it('the plain runner answers in the order it was asked, also when a later look is done first', async () => {
    const runner = restrictedProcessRunner(log);
    await runner.capabilities();
    let goOn = (): void => undefined;
    const held = new Promise<void>((resolve) => (goOn = resolve));
    let looks = 0;
    setBotFolders(async () => {
      looks += 1;
      if (looks === 1) await held;
      return [];
    });
    const answered: string[] = [];
    const asked = ['first', 'second'].map((name) => runner.capabilities().then(() => answered.push(name)));
    await until(() => looks === 2, 'the second look');
    // Out of turn, the second answer would be there by now.
    await quiet();
    goOn();
    await Promise.all(asked);
    expect(answered).toEqual(['first', 'second']);
  }, 60_000);

  it('the Linux container is set up without anything of the bot’s, and its command still has the whole PATH', async (ctx) => {
    if (process.platform !== 'linux' || !(await linuxNamespaceRunner(log).capabilities()).available) return ctx.skip();
    // Written down where the container can write too: its last program starts when most of the disk is closed already.
    planted = plantedPrograms(join(bot, 'started.txt'));
    await plantSetUp(join(bot, 'bin'));
    // One that only says yes: if the self-test asked it, the container would seem to have a hole, and not be used.
    planted.plant(join(bot, 'bin'), 'mount');
    usePath(join(bot, 'bin'));
    bots(bot);
    const runner = linuxNamespaceRunner(log);
    expect(await runner.capabilities()).toMatchObject({ available: true });
    const rules = policy();
    const result = await runner.run({ shell: 'sh', command: 'echo "$PATH"' }, rules, never());
    expect(result).toMatchObject({ exitCode: 0 });
    expect(result.stdout.trim()).toBe(pathNow());
    expect(planted.started()).toEqual([]);

    // An add-on program, which stays inside the same container for as long as it runs.
    const service = await prepareServiceLaunch({ command: '/bin/sh', args: ['-c', 'echo "$PATH"'] }, { ...rules, workspaceRoot: join(dir, 'service'), writablePaths: [bot] }, { platform: 'linux', log });
    if (!service.ok) throw new Error(service.message);
    expect(service.launch.contained).toBe(true);
    const ran = await spawnBounded({ ...service.launch, timeoutMs: 20_000, maxStdoutBytes: 4096, maxStderrBytes: 4096 }, never());
    expect(ran.stdout.trim()).toBe(pathNow());
    expect(ran.stderr).toContain(service.launch.markers?.ready);
    expect(planted.started()).toEqual([]);
  }, 60_000);

  it('the Linux container refuses a command, and never runs it uncontained, once a tool it needs can only be had from a bot', async (ctx) => {
    if (process.platform !== 'linux' || !(await linuxNamespaceRunner(log).capabilities()).available) return ctx.skip();
    await plantSetUp(tools);
    restorePath = withPath(tools);
    bots(bot);
    const runner = createCommandRunner({ platform: 'linux', log });
    expect(await runner.capabilities()).toMatchObject({ kind: 'linux-namespaces', available: true });
    const before = planted.started().length;
    bots(bot, tools);
    expect(await runner.run({ shell: 'sh', command: 'echo it-ran > it-ran.txt' }, policy(), never())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.notContained });
    // Main decides by this answer whether a command has to ask: it stays the same one.
    expect(await runner.capabilities()).toMatchObject({ kind: 'linux-namespaces', available: true });
    expect(planted.started()).toHaveLength(before);
  }, 60_000);
});

describe('while nobody can say which folders are the bots’', () => {
  it('no add-on program is started without the container, and the container is used once the folders are known', async (ctx) => {
    if (process.platform !== 'linux' || !(await linuxNamespaceRunner(log).capabilities()).available) return ctx.skip();
    const rules = policy({ workspaceRoot: join(dir, 'service') });
    const addOn = () => prepareServiceLaunch({ command: '/bin/sh', args: [] }, rules, { platform: 'linux', log });
    const runner = createCommandRunner({ platform: 'linux', log });
    let changed = 0;
    runner.onChange?.(() => (changed += 1));
    setBotFolders(() => Promise.reject(new Error('main did not answer')));
    expect(await addOn()).toEqual({ ok: false, message: SERVICE_TEXTS.notYet });
    // Main asks the owner about every command by this answer, until it hears of another.
    expect(await runner.capabilities()).toMatchObject({ kind: 'restricted-process' });
    expect(changed).toBe(0);
    bots(bot);
    expect(await addOn()).toMatchObject({ ok: true, launch: { contained: true } });
    expect(await runner.capabilities()).toMatchObject({ kind: 'linux-namespaces', available: true });
    expect(changed).toBe(1);
    expect(await runner.capabilities()).toMatchObject({ kind: 'linux-namespaces', available: true });
    expect(changed).toBe(1);
  }, 60_000);
});

describe('a look that somebody else began', () => {
  it('and that passed a file over for a reason that is gone now is no "there is none"', async () => {
    let known = false;
    let answer: () => void = () => undefined;
    const slowFolder = new Promise<void>((resolve) => (answer = resolve));
    const probe = createProbe({
      platform: 'linux',
      env: { PATH: '/owner/bin:/far/bin' },
      isFile: async (file) => (file.startsWith('/far') ? slowFolder.then(() => false) : true),
      run: () => Promise.resolve({ exitCode: 0 }),
      trusted: () => Promise.resolve(known),
    });
    const first = probe('git');
    await drained();
    known = true;
    const second = probe('git');
    answer();
    expect(await first).toBeNull();
    expect(await second).toBe('/owner/bin/git');
  });
});

describe('a short silence of main in the middle of the check of the Linux container', () => {
  it('leaves no "there is no container" behind, and no add-on program is started without one meanwhile', async (ctx) => {
    if (process.platform !== 'linux' || !(await linuxNamespaceRunner(log).capabilities()).available) return ctx.skip();
    // One folder on PATH: with a second one, a file passed over in the first would be found there.
    await plantSetUp(tools);
    restorePath();
    restorePath = withPath(tools);
    /** An app that has only just started, whose main process answers neither this question nor the two after it. */
    const freshApp = async (silent: number) => {
      vi.resetModules();
      const folders = await import('../../src/agent-host/sandbox/botFolders');
      const { prepareServiceLaunch: launch } = await import('../../src/agent-host/sandbox/runner');
      let [asked, over] = [0, false];
      const rules = policy({ workspaceRoot: join(dir, 'service') });
      const addOn = () => launch({ command: '/bin/sh', args: [] }, rules, { platform: 'linux', log });
      let joined: ReturnType<typeof addOn> | undefined;
      folders.setBotFolders(() => {
        asked += 1;
        if (asked >= silent && asked < silent + 3 && !over) return Promise.reject(new Error('main did not answer'));
        // As soon as main answers again another one wants to start, while the check that saw the silence still runs.
        if (asked === silent + 3) joined = addOn();
        return Promise.resolve([bot]);
      });
      return { asked: () => asked, answersAgain: () => (over = true), joined: () => joined, addOn };
    };
    const usual = await freshApp(Infinity);
    expect(await usual.addOn()).toMatchObject({ ok: true, launch: { contained: true } });
    const questions = usual.asked();
    expect(questions).toBeGreaterThan(5);
    let refused = 0;
    for (let silent = 1; silent <= questions; silent += 1) {
      const app = await freshApp(silent);
      const first = await app.addOn();
      if (!first.ok) refused += 1;
      expect(first, `from question ${String(silent)}`).toMatchObject(first.ok ? { launch: { contained: true } } : { message: SERVICE_TEXTS.notYet });
      const joined = await app.joined();
      if (joined?.ok === true) expect(joined, `joined after question ${String(silent + 2)}`).toMatchObject({ launch: { contained: true } });
      app.answersAgain();
      expect(await app.addOn(), `after question ${String(silent)}`).toMatchObject({ ok: true, launch: { contained: true } });
    }
    expect(refused).toBeGreaterThan(0);
  }, 60_000);
});

describe('whether a place lies outside the bots’ folders', () => {
  const file = (...parts: string[]): string => {
    mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...parts), 'x');
    return join(dir, ...parts);
  };

  it('a link that only passes through a bot’s folder counts as in it: the bot can turn it', async () => {
    file('real', 'python');
    mkdirSync(bot, { recursive: true });
    mkdirSync(tools, { recursive: true });
    symlinkSync(join(dir, 'real'), join(bot, 'hop'), 'junction');
    symlinkSync(join(bot, 'hop'), join(tools, 'bin'), 'junction');
    symlinkSync(join(dir, 'real'), join(tools, 'direct'), 'junction');
    expect(await liesOutside(join(tools, 'bin', 'python'), [bot])).toBe(false);
    expect(await liesOutside(join(tools, 'direct', 'python'), [bot])).toBe(true);
  });

  it('a bot’s folder that is itself reached by a link counts under both names', async () => {
    const inside = file('disk', 'project', 'git');
    symlinkSync(join(dir, 'disk', 'project'), join(dir, 'shortcut'), 'junction');
    expect(await liesOutside(inside, [join(dir, 'shortcut')])).toBe(false);
    expect(await liesOutside(join(dir, 'shortcut', 'git'), [join(dir, 'disk', 'project')])).toBe(false);
  });

  it('a bot’s folder that is a link is looked up each time: it can lead elsewhere a moment later', async () => {
    const [first, second] = [file('first', 'git'), file('second', 'git')];
    const linked = join(dir, 'folder');
    symlinkSync(join(dir, 'first'), linked, 'junction');
    expect(await liesOutside(first, [linked])).toBe(false);
    expect(await liesOutside(second, [linked])).toBe(true);
    rmSync(linked);
    symlinkSync(join(dir, 'second'), linked, 'junction');
    expect(await liesOutside(first, [linked])).toBe(true);
    expect(await liesOutside(second, [linked])).toBe(false);
  });

  it.skipIf(NO_SYMLINKS)('links that lead in a circle, and a file that is not there, are not outside', async () => {
    mkdirSync(tools, { recursive: true });
    symlinkSync(join(tools, 'b'), join(tools, 'a'));
    symlinkSync(join(tools, 'a'), join(tools, 'b'));
    expect(await liesOutside(join(tools, 'a'), [bot])).toBe(false);
    expect(await liesOutside(join(tools, 'none'), [bot])).toBe(false);
  });

  it.skipIf(WINDOWS)('a backslash is a letter like any other outside Windows, not a way out of the folder', async () => {
    expect(await liesOutside(file('bot', 'x\\..\\..\\..\\y', 'git'), [bot])).toBe(false);
    expect(await liesOutside(file('bot-of-mine', 'git'), [bot])).toBe(true);
    expect(await liesOutside(file('..bot', 'git'), [bot])).toBe(true);
    // Read by the rules of Windows this bot's folder would be the owner's one beside it.
    expect(await liesOutside(file('plain', 'git'), [join(dir, 'odd\\..\\plain')])).toBe(true);
  });

  it('PATH for what the app starts: without the bots’ folders, and without what is no full path', async () => {
    file('tools', 'x');
    file('bot', 'bin', 'x');
    bots(bot);
    const env = { Path: [join(bot, 'bin'), tools, '.', '', join(dir, 'gone')].join(delimiter), OTHER: join(bot, 'bin') };
    expect(await withoutBotFolders(env)).toMatchObject({ Path: tools, OTHER: join(bot, 'bin') });
    // With nothing left there is no PATH, which is not the same as an empty one: that would mean "where it stands".
    expect(await withoutBotFolders({ PATH: join(bot, 'bin') }, 'linux')).toEqual({});
    // Windows would fill a missing one in with the app's own.
    expect(await withoutBotFolders({ PATH: join(bot, 'bin') }, 'win32')).toEqual({ PATH: '', NoDefaultCurrentDirectoryInExePath: '1' });
    setBotFolders(null);
    expect(await withoutBotFolders({ PATH: tools }, 'linux')).toEqual({});
    expect(await outsideBotFolders(tools)).toBe(false);
  });
});

describe('the folders of all bots', () => {
  const SETTINGS = Settings.parse({ bots: [{ id: 'helper', name: 'Helper' }] });
  const rules = (id: string): SandboxPolicy => ({ ...policy(), botId: id, workspaceRoot: join(dir, id), writablePaths: [join(dir, `${id}-more`)], readablePaths: [join(dir, `${id}-read`)], scratchDir: join(dir, 'data', 'scratch', id) });
  const sources = (over: Partial<BotFolderSources> = {}): BotFolderSources => ({
    settings: () => SETTINGS,
    policy: (id) => Promise.resolve(rules(id)),
    dataDir: join(dir, 'data'),
    homeDir: join(dir, 'home'),
    recorded: () => Promise.resolve([join(dir, 'recorded')]),
    // Not the containers of the computer the tests run on.
    packagesDir: null,
    pause: () => Promise.resolve(),
    ...over,
  });
  const at = (...names: string[]): string[] => names.map((name) => join(dir, name)).sort();

  it('are not known, instead of being asked for without an end, while the settings are other ones at every look', async () => {
    await expect(createBotFolders(sources({ settings: () => ({ ...SETTINGS }) }))()).rejects.toThrow();
  });

  it('and the folder Windows keeps for each container of the app, in which what runs there may write', async () => {
    const packagesDir = join(dir, 'Packages');
    const ask = createBotFolders(sources({ packagesDir }));
    const none = await ask();
    // Made since: the answer is always the one that holds now.
    for (const name of ['waivebot.0123abc', 'WAIVEBOT.selftest-1', 'Python.3.12_x', 'waivebotish_y']) mkdirSync(join(packagesDir, name), { recursive: true });
    expect((await ask()).filter((folder) => !none.includes(folder)).sort()).toEqual([join(packagesDir, 'WAIVEBOT.selftest-1'), join(packagesDir, 'waivebot.0123abc')]);
    // A place that is there and cannot be listed: any of it may be a container's.
    writeFileSync(join(dir, 'no-folder'), '');
    expect(await createBotFolders(sources({ packagesDir: join(dir, 'no-folder') }))()).toContain(join(dir, 'no-folder'));
  });

  it('are the workspace, the scratch folder and the further writable ones of each, the app’s own data and what the container has a record of; not what a bot may only read', async () => {
    const all = await createBotFolders(sources())();
    expect(SETTINGS.bots.map((entry) => entry.id).sort()).toEqual(['assistant', 'helper']);
    expect([...all].sort()).toEqual(at('data', 'recorded', 'assistant', 'assistant-more', 'data/scratch/assistant', 'helper', 'helper-more', 'data/scratch/helper'));
  });

  it('are waited for at the start of the app: until main has answered nothing on PATH is started, and then the look goes on', async () => {
    planted.plant(join(dir, 'helper', 'bin'), 'wb-tool');
    const own = planted.plant(tools, 'wb-tool');
    usePath(join(dir, 'helper', 'bin'), tools);
    let answer: () => void = () => undefined;
    const main = new Promise<void>((resolve) => (answer = resolve));
    let asked = 0;
    // Main is too busy for the first few questions about both bots, and takes its time for the next.
    setBotFolders(createBotFolders(sources({ policy: (id) => ((asked += 1) <= 6 ? Promise.reject(new Error('no answer in time')) : main.then(() => rules(id))) })));
    const found = createHostProbe(process.platform)('wb-tool');
    // A look that did not wait would have started the first file on PATH by now.
    await quiet();
    expect(planted.started()).toEqual([]);
    answer();
    expect(await found).toBe(own);
    expect(planted.started()).toEqual([own]);
  });

  it('are asked for anew when the settings changed, also while main is being asked, and after a while', async () => {
    let settings = SETTINGS;
    let now = 0;
    let asked = 0;
    let folder = 'first';
    let during: () => void = () => undefined;
    const ask = createBotFolders(
      sources({
        settings: () => settings,
        now: () => now,
        recorded: () => Promise.resolve([]),
        policy: (id) => {
          asked += 1;
          const said = { ...rules(id), workspaceRoot: join(dir, folder), writablePaths: [], scratchDir: join(dir, 'data') };
          during();
          return Promise.resolve(said);
        },
      }),
    );
    const workspaces = async (): Promise<string[]> => [...new Set(await ask())].filter((path) => path !== join(dir, 'data'));
    expect(await workspaces()).toEqual([join(dir, 'first')]);
    expect(await workspaces()).toEqual([join(dir, 'first')]);
    expect(asked).toBe(2);
    folder = 'second';
    settings = Settings.parse({ bots: [{ id: 'helper', name: 'Helper' }] });
    expect(await workspaces()).toEqual([join(dir, 'second')]);
    // A default folder can move without the settings saying so.
    folder = 'third';
    now += RULES_FRESH_MS;
    expect(await workspaces()).toEqual([join(dir, 'third')]);
    now += RULES_FRESH_MS;
    during = () => {
      during = () => undefined;
      folder = 'fourth';
      settings = Settings.parse({});
    };
    expect(await workspaces()).toEqual([join(dir, 'fourth')]);
  });

  it('are not known without an answer from main; one from a moment ago about the same settings still counts', async () => {
    let silent = true;
    let now = 0;
    let asked = 0;
    const ask = createBotFolders(
      sources({
        now: () => now,
        policy: (id) => {
          asked += 1;
          return silent ? Promise.reject(new Error('no answer in time')) : Promise.resolve(rules(id));
        },
      }),
    );
    await expect(ask()).rejects.toThrow('no answer in time');
    // A look asks once for every file it comes across: it does not wait for all the tries each time.
    const before = asked;
    await expect(ask()).rejects.toThrow('no answer in time');
    expect(asked).toBe(before);
    silent = false;
    now += SILENT_MS;
    const known = await ask();
    silent = true;
    now += RULES_FRESH_MS;
    expect(await ask()).toEqual(known);
    // And without waiting for main again at every look.
    const then = asked;
    expect(await ask()).toEqual(known);
    expect(asked).toBe(then);
    now += SILENT_MS;
    expect(await ask()).toEqual(known);
    expect(asked).toBeGreaterThan(then);
    await expect(createBotFolders(sources({ settings: () => null }))()).rejects.toThrow();
  });

  it('a bot keeps the ones its settings name where main gives it none now, or not that one, but not a whole drive or the home folder', async () => {
    const named = Settings.parse({
      bots: [
        { id: 'away', name: 'Away', workspaceRoot: join(dir, 'away'), extraFolders: [{ path: join(dir, 'away-more'), write: true }, { path: join(dir, 'away-read'), write: false }] },
        { id: 'wide', name: 'Wide', workspaceRoot: join(dir, 'home') },
        { id: 'wider', name: 'Wider', workspaceRoot: WINDOWS ? 'C:\\' : '/' },
      ],
    });
    const all = await createBotFolders(sources({ settings: () => named, policy: () => Promise.resolve(null), recorded: () => Promise.resolve([]) }))();
    expect([...all].sort()).toEqual(at('data', 'away', 'away-more'));
    // Main can leave out one further folder that it cannot look up at that moment.
    const some = await createBotFolders(sources({ settings: () => named, policy: (id) => Promise.resolve({ ...rules(id), writablePaths: [] }), recorded: () => Promise.resolve([]) }))();
    expect(some).toContain(join(dir, 'away-more'));
  });
});
