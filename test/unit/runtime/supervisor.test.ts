import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setBotFolders } from '../../../src/agent-host/sandbox/botFolders';
import { processStartMark } from '../../../src/agent-host/sandbox/proc';
import { alive, makeRig, MOCK_BINARY, until } from './harness';
import type { Rig } from './harness';
import { BASE_ENV_NAMES, WINDOWS_FORCED_ENV_NAMES } from '../../../src/shared/sandbox';
import { makeTempDir, removeTempDir, WINDOWS } from '../../fixtures/platform';
import { QUIET_MS, quiet } from '../../fixtures/waits';

/**
 * Everything here runs a real process: the stand-in runner
 * (test/fixtures/mockLlamaBinary.mjs) started by the real process starter.
 * No real llama-server, model or graphics card is involved.
 */
let rig: Rig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

const lastReport = (r: Rig): unknown => r.reported[r.reported.length - 1];

describe('managed model runner: start to ready (S1)', () => {
  it('starts the runner on this computer only, waits for it, and hands on the window it really loaded', async () => {
    rig = await makeRig({ settings: { contextTokens: 16_384 }, standInEnv: (dir) => ({ MOCK_LLAMA_ARGS_FILE: join(dir, 'args.json') }) });
    const argsFile = join(rig.dir, 'args.json');

    const status = await rig.runtime.start();
    expect(status.state).toBe('ready');
    expect(status.perSlotContext).toBe(16_384);
    expect(status.loadedContext).toBe(16_384);
    expect(status.model).toBe('stand-in-model.gguf');
    expect(status.restarts).toBe(0);
    expect(status.port).toBeGreaterThan(1023);

    // Main is told the port, the model and one conversation's window; never a host name or an address.
    expect(rig.reported).toEqual([{ port: status.port, model: 'stand-in-model.gguf', perSlotContext: 16_384 }]);
    expect(rig.statuses.map((s) => s.state).filter((state) => state !== 'installed')).toEqual(['starting', 'ready']);

    const seen = JSON.parse(await readFile(argsFile, 'utf8')) as { argv: string[]; envNames: string[] };
    const at = (flag: string): string | undefined => seen.argv[seen.argv.indexOf(flag) + 1];
    expect(at('--host')).toBe('127.0.0.1');
    expect(at('--port')).toBe(String(status.port));
    expect(at('--model')).toBe(rig.modelPath);
    expect(seen.argv).toContain('--jinja');
    // No graphics card was reported, so no layers are sent to one.
    expect(seen.argv).not.toContain('--n-gpu-layers');

    // It answers on loopback as a model server.
    const reply = await fetch(`http://127.0.0.1:${String(status.port)}/v1/chat/completions`, { method: 'POST', body: '{}' });
    expect(await reply.text()).toContain('[DONE]');
  });

  it('"ready" is said only once the entry main keeps for the runner is in force, and "stopped" only once it is out of force', async () => {
    // The host never writes settings: the entry is written by main and comes back. Until it has, a message for the
    // runner's model finds no provider; while it is still there after a stop, a message goes to a runner that is gone.
    const gates: { info: unknown; open: () => void }[] = [];
    rig = await makeRig({
      deps: {
        reportProvider: (info) =>
          new Promise<void>((resolve) => {
            gates.push({ info, open: resolve });
          }),
      },
    });
    const states = (): string[] => rig!.statuses.map((status) => status.state).filter((state) => state !== 'installed');

    const starting = rig.runtime.start();
    await until(() => gates.length === 1);
    // The runner itself answers by now. Nobody has been told it is ready.
    await quiet();
    expect(states()).toEqual(['starting']);
    gates[0]!.open();
    expect((await starting).state).toBe('ready');
    expect(states()).toEqual(['starting', 'ready']);

    const stopping = rig.runtime.stop();
    await until(() => gates.length === 2);
    expect(gates[1]!.info).toEqual({ remove: true });
    // The process is ended; "stopped" waits for the entry to be gone. What would be wrong: 'stopped' in the list.
    await quiet();
    expect(states()).toEqual(['starting', 'ready']);
    gates[1]!.open();
    expect((await stopping).state).toBe('stopped');
    expect(states()).toEqual(['starting', 'ready', 'stopped']);
  });

  it('no secret and nothing but the base names reaches the runner (the host had a key and a token set)', async () => {
    rig = await makeRig({ standInEnv: (dir) => ({ MOCK_LLAMA_ARGS_FILE: join(dir, 'args.json') }) });
    await rig.runtime.start();
    const seen = JSON.parse(await readFile(join(rig.dir, 'args.json'), 'utf8')) as { envNames: string[] };

    expect(seen.envNames).not.toContain('OPENAI_API_KEY');
    expect(seen.envNames).not.toContain('SECRET_TOKEN');
    const expected = [...BASE_ENV_NAMES, 'APPDATA', 'ELECTRON_RUN_AS_NODE', 'HOME', 'LOCALAPPDATA', 'MOCK_LLAMA_ARGS_FILE', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'];
    // Windows gives every process a few names whatever it was started with (the account, the machine, the system
    // drive). The two of them that say where home is are set by the app, to the runner's own folder (below).
    // The last one is the app's (cmd.exe is not to look for programs in the folder it stands in).
    if (WINDOWS) expected.push(...WINDOWS_FORCED_ENV_NAMES, 'NoDefaultCurrentDirectoryInExePath');
    // (Node itself may add a name of its own to a child; nothing of the host's is among them.) Names are compared
    // without case: Windows spells Path and PATH alike.
    const allowed = [...expected, '__CF_USER_TEXT_ENCODING'].map((name) => name.toUpperCase());
    for (const name of seen.envNames) expect(allowed, name).toContain(name.toUpperCase());
    const spec = rig.specs[0];
    expect(spec?.env['HOME']).toBe(join(rig.dir, 'runtime', 'home'));
    // Started directly, never through a shell.
    expect(spec?.file).toBe(process.execPath);
    expect(spec?.args[0]).toBe(MOCK_BINARY);
  });

  it('its PATH has no folder on it that a bot can change', async () => {
    const [bot, own] = [makeTempDir('wb-runner-bot-'), makeTempDir('wb-runner-own-')];
    try {
      setBotFolders(() => Promise.resolve([bot]));
      rig = await makeRig({ deps: { hostEnv: { PATH: [bot, own].join(delimiter) } } });
      await rig.runtime.start();
      expect(rig.specs[0]?.env['PATH']).toBe(own);
    } finally {
      setBotFolders(() => Promise.resolve([]));
      for (const dir of [bot, own]) removeTempDir(dir);
    }
  });

  it('P-341: with several conversations each one gets the window that was chosen, and the app budgets against what the runner reports per conversation', async () => {
    rig = await makeRig({ settings: { contextTokens: 16_384, parallel: 4 } });
    const status = await rig.runtime.start();
    expect(status.state).toBe('ready');
    // The runner was given four times the window and divided it itself.
    expect(rig.specs[0]?.args).toEqual(expect.arrayContaining(['--ctx-size', '65536', '--parallel', '4']));
    expect(status.loadedContext).toBe(65_536);
    expect(status.perSlotContext).toBe(16_384);
    expect(lastReport(rig)).toMatchObject({ perSlotContext: 16_384 });
  });

  it('P-341: the figure handed on is the one read back, not the one asked for', async () => {
    // A runner that loads less than it was asked to (as one does when the model was trained for less).
    rig = await makeRig({
      settings: { contextTokens: 32_768, parallel: 2 },
      deps: {
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          if (!String(input).endsWith('/props')) return response;
          const props = (await response.json()) as Record<string, unknown>;
          return Response.json({ ...props, default_generation_settings: { n_ctx: 8192 }, total_slots: 2 });
        },
      },
    });
    const status = await rig.runtime.start();
    expect(status).toMatchObject({ state: 'ready', perSlotContext: 8192, loadedContext: 16_384 });
    expect(lastReport(rig)).toMatchObject({ perSlotContext: 8192 });
  });

  it('a runner that does not say what it loaded is stopped: nothing is budgeted against a guess', async () => {
    rig = await makeRig({
      deps: {
        fetch: async (input, init) => (String(input).endsWith('/props') ? Response.json({ build_info: 'old' }) : fetch(input, init)),
      },
    });
    const status = await rig.runtime.start();
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(/did not say how much it can keep in mind/);
    expect(rig.reported).toEqual([]);
    const pid = rig.procs[0]?.pid;
    expect(pid).toBeDefined();
    await until(() => !alive(pid as number));
  });

  it('a second start while it runs starts nothing more: one instance only', async () => {
    rig = await makeRig();
    const [a, b] = await Promise.all([rig.runtime.start(), rig.runtime.start()]);
    expect(a.state).toBe('ready');
    expect(b.state).toBe('ready');
    await rig.runtime.start();
    expect(rig.specs).toHaveLength(1);
  });
});

describe('managed model runner: what can go wrong at start', () => {
  it('a missing model file fails at once with a plain sentence and starts no process', async () => {
    rig = await makeRig();
    await rm(rig.modelPath);
    const status = await rig.runtime.start();
    expect(status.state).toBe('failed');
    expect(status.error).toBe('The model file is not where it was. Choose the model file again, then start it.');
    expect(rig.specs).toHaveLength(0);
    expect(rig.reported).toEqual([]);
  });

  it('a folder in place of the model file, a missing runner, and nothing chosen are each refused in words', async () => {
    rig = await makeRig();
    rig.set({ modelPath: rig.dir });
    expect((await rig.runtime.start()).error).toMatch(/model file is not where it was/);
    rig.set({ modelPath: rig.modelPath, binaryPath: join(rig.dir, 'no-such-program') });
    expect((await rig.runtime.start()).error).toMatch(/model runner program is not where it was/);
    await rig.cleanup();

    rig = await makeRig({ announce: false });
    rig.set({ binaryPath: undefined });
    expect(rig.runtime.status().state).toBe('not-set-up');
    expect((await rig.runtime.start()).error).toMatch(/No model runner has been chosen yet/);
    expect(rig.specs).toHaveLength(0);
  });

  it('a program that cannot be started at all is reported once, without restarts', async () => {
    rig = await makeRig({ announce: false });
    const notAProgram = join(rig.dir, 'not-a-program');
    await writeFile(notAProgram, 'just text', { mode: 0o644 });
    rig.set({ binaryPath: notAProgram });
    const status = await rig.runtime.start();
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(/could not be started/);
    expect(status.restarts).toBe(0);
    expect(rig.specs).toHaveLength(1);
  });

  it('a slow load is waited for: "starting" while the runner answers 503, then ready', async () => {
    rig = await makeRig({ standInEnv: { MOCK_LLAMA_LOAD_MS: '500' } });
    const started = Date.now();
    const pending = rig.runtime.start();
    await until(() => rig?.runtime.status().state === 'starting');
    expect(rig.reported).toEqual([]);
    const status = await pending;
    expect(status.state).toBe('ready');
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    expect(status.restarts).toBe(0);
  });

  it('a load that outlasts the deadline ends the runner and says what to do, without a number code', async () => {
    rig = await makeRig({ standInEnv: { MOCK_LLAMA_LOAD_MS: '60000' }, deps: { tuning: { loadDeadlineMs: 300, healthPollMs: 25, backoffMs: [20, 20, 20], stopGraceMs: 20, replyWaitMs: 8000 } } });
    const status = await rig.runtime.start();
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(/did not finish loading/);
    expect(status.error).toMatch(/Choose a smaller model/);
    expect(status.error).not.toMatch(/\b(503|exit|code|signal|SIG[A-Z]+)\b/);
    const pid = rig.procs[0]?.pid as number;
    await until(() => !alive(pid));
    expect(rig.specs).toHaveLength(1);
  });

  it('an answer is given within the reply window even when loading goes on; the rest arrives as status', async () => {
    rig = await makeRig({ standInEnv: { MOCK_LLAMA_LOAD_MS: '600' }, deps: { tuning: { loadDeadlineMs: 8000, healthPollMs: 25, backoffMs: [20], stopGraceMs: 20, replyWaitMs: 100 } } });
    const status = await rig.runtime.start();
    expect(status.state).toBe('starting');
    expect((await rig.runtime.settled()).state).toBe('ready');
  });
});

describe('managed model runner: crashes', () => {
  it('a runner that stops by itself once is started again and is ready, with the restart counted', async () => {
    rig = await makeRig({ standInEnv: (dir) => ({ MOCK_LLAMA_CRASH_AFTER_MS: '150', MOCK_LLAMA_CRASH_ONCE_FILE: join(dir, 'crashed-once') }) });
    const before = await rig.runtime.start();
    expect(before.state).toBe('ready');
    const firstPort = before.port;
    await until(() => rig?.specs.length === 2);
    await until(() => rig?.runtime.status().state === 'ready');

    const after = rig.runtime.status();
    expect(after.restarts).toBe(1);
    // The entry main keeps was withdrawn when the runner went, and given again with the new port.
    expect(rig.reported).toEqual([
      { port: firstPort, model: 'stand-in-model.gguf', perSlotContext: 16_384 },
      { remove: true },
      { port: after.port, model: 'stand-in-model.gguf', perSlotContext: 16_384 },
    ]);
    expect(rig.statuses.map((s) => s.state).filter((state) => state !== 'installed')).toEqual(['starting', 'ready', 'starting', 'starting', 'ready']);
  });

  it('a runner that keeps stopping is restarted three times, then failed with one plain sentence and the next step', async () => {
    rig = await makeRig({ standInEnv: { MOCK_LLAMA_CRASH_AFTER_MS: '60' } });
    await rig.runtime.start();
    const status = await (async () => {
      await until(() => rig?.runtime.status().state === 'failed', 15_000);
      return (rig as Rig).runtime.status();
    })();
    // One start and three restarts, no more.
    expect(rig.specs).toHaveLength(4);
    expect(status.restarts).toBe(3);
    // The stand-in wrote "out of memory" before it went; the owner gets the meaning and the remedy, not the output.
    expect(status.error).toBe('The model runner ran out of memory and stopped. Choose a smaller amount to keep in mind or a smaller model, then start it again.');
    expect(status.error).not.toMatch(/\b(exit|code 3|signal|stand-in)\b/i);
    expect(lastReport(rig)).toEqual({ remove: true });
    for (const proc of rig.procs) expect(alive(proc.pid as number)).toBe(false);

    // Its own output went to the log file, which stays bounded.
    const log = await readFile(join(rig.dir, 'runtime', 'logs', 'runner.log'), 'utf8');
    expect(log).toContain('stand-in crash');
    expect(log.length).toBeLessThan(1024 * 1024);

    // Nothing more happens by itself. A real wait: one more restart would start a program, and a runner that has
    // failed offers nothing later to wait for that would show none was started.
    await quiet(Math.max(150, QUIET_MS));
    expect(rig.specs).toHaveLength(4);

    // Starting again by hand begins a new count.
    void rig.runtime.start();
    await until(() => rig?.specs.length === 5);
    expect(rig.runtime.status().restarts).toBe(0);
  }, 20_000);

  it('a runner that exits at once because it cannot load the model says so after the restarts', async () => {
    rig = await makeRig({ standInEnv: { MOCK_LLAMA_REFUSE_MODEL: '1' } });
    await rig.runtime.start();
    await until(() => rig?.runtime.status().state === 'failed', 15_000);
    expect(rig.specs).toHaveLength(4);
    expect(rig.runtime.status().error).toBe('The model runner could not load the model file. Check that it is a complete .gguf model file, choose it again, then start it.');
    expect(rig.reported).toEqual([]);
  }, 20_000);
});

describe('managed model runner: stop, shutdown and settings', () => {
  it('stop ends the process (checked by its id), withdraws the entry, and reads "stopped"', async () => {
    rig = await makeRig();
    await rig.runtime.start();
    const pid = rig.procs[0]?.pid as number;
    expect(alive(pid)).toBe(true);
    const status = await rig.runtime.stop();
    expect(status).toEqual({ state: 'stopped', restarts: 0 });
    expect(alive(pid)).toBe(false);
    expect(lastReport(rig)).toEqual({ remove: true });
    // Stopped means stopped: it is not brought back. A real wait, for the same reason as above.
    await quiet(Math.max(120, QUIET_MS));
    expect(rig.specs).toHaveLength(1);
  });

  it('stop reaches a runner that ignores the polite request', async () => {
    rig = await makeRig({ standInEnv: { MOCK_LLAMA_IGNORE_TERM: '1' } });
    await rig.runtime.start();
    const pid = rig.procs[0]?.pid as number;
    await rig.runtime.stop();
    await until(() => !alive(pid));
  });

  it('stop while it is still loading ends it too', async () => {
    rig = await makeRig({ standInEnv: { MOCK_LLAMA_LOAD_MS: '5000' } });
    void rig.runtime.start();
    await until(() => rig?.procs.length === 1 && rig.procs[0]?.pid !== undefined);
    const pid = rig.procs[0]?.pid as number;
    expect((await rig.runtime.stop()).state).toBe('stopped');
    expect(alive(pid)).toBe(false);
    expect(rig.reported).toEqual([]);
  });

  it('shutdown ends the process and withdraws the entry', async () => {
    rig = await makeRig();
    await rig.runtime.start();
    const pid = rig.procs[0]?.pid as number;
    await rig.runtime.shutdown();
    expect(alive(pid)).toBe(false);
    expect(lastReport(rig)).toEqual({ remove: true });
    expect((await rig.runtime.start()).state).not.toBe('ready');
    expect(rig.specs).toHaveLength(1);
  });

  it('a changed window restarts the runner with the new one; an unrelated settings change does not', async () => {
    rig = await makeRig({ settings: { contextTokens: 16_384 } });
    await rig.runtime.start();
    const firstPid = rig.procs[0]?.pid as number;

    // The provider entry main writes comes back as a settings change: the runner must not restart for it.
    rig.set({ autoStart: true });
    // A real wait: a restart would start a program, and nothing later shows that none was started.
    await quiet(Math.max(100, QUIET_MS));
    expect(rig.specs).toHaveLength(1);
    expect(alive(firstPid)).toBe(true);

    rig.set({ contextTokens: 32_768 });
    await until(() => rig?.specs.length === 2);
    await until(() => rig?.runtime.status().state === 'ready' && rig.runtime.status().perSlotContext === 32_768);
    expect(alive(firstPid)).toBe(false);
    expect(rig.specs[1]?.args).toEqual(expect.arrayContaining(['--ctx-size', '32768']));
    expect(lastReport(rig)).toMatchObject({ perSlotContext: 32_768 });
    expect(rig.procs.filter((p) => p.pid !== undefined && alive(p.pid))).toHaveLength(1);
  });

  it('switching the runner off in settings stops it', async () => {
    rig = await makeRig();
    await rig.runtime.start();
    const pid = rig.procs[0]?.pid as number;
    rig.set({ enabled: false });
    await until(() => !alive(pid));
    await until(() => rig?.runtime.status().state === 'stopped');
  });

  it('starts with the app only when that is switched on and there is something to start', async () => {
    rig = await makeRig({ settings: { autoStart: true } });
    // Main sends the settings again as soon as the host is ready; that must neither lose the start nor double it.
    rig.set({});
    await until(() => rig?.runtime.status().state === 'ready');
    expect(rig.specs).toHaveLength(1);
    await rig.cleanup();

    rig = await makeRig({ settings: { autoStart: false } });
    // What it says is waited for by name; that it started nothing needs a real wait (a start would be a program).
    await until(() => rig?.runtime.status().state === 'installed');
    await quiet(Math.max(100, QUIET_MS));
    expect(rig.runtime.status().state).toBe('installed');
    expect(rig.specs).toHaveLength(0);
    await rig.cleanup();

    rig = await makeRig({ settings: { autoStart: true, binaryPath: undefined } });
    await until(() => rig?.runtime.status().state === 'not-set-up');
    await quiet(Math.max(100, QUIET_MS));
    expect(rig.runtime.status().state).toBe('not-set-up');
    expect(rig.specs).toHaveLength(0);
  });

  it('starts with the app, ticked or not, when the everyday model, a bot or a messaging bot answers with its model', async () => {
    const { Settings, usesManagedRunner } = await import('../../../src/shared/settings');
    const using: Record<string, unknown>[] = [
      { roles: { main: 'managed-llama/stand-in-model.gguf' } },
      { bots: [{ id: 'assistant', name: 'Assistant', model: 'managed-llama/stand-in-model.gguf' }] },
      { integrations: { telegram: { model: 'managed-llama/stand-in-model.gguf' } } },
    ];
    for (const extra of using) {
      rig = await makeRig({ settings: { autoStart: false }, announce: false });
      const settings = Settings.parse({ runtime: rig.settings(), ...extra });
      expect(usesManagedRunner(settings), JSON.stringify(extra)).toBe(true);
      rig.runtime.onSettingsChanged(settings);
      await until(() => rig?.runtime.status().state === 'ready');
      expect(rig.specs).toHaveLength(1);
      await rig.cleanup();
      rig = undefined;
    }

    // Switched off by the owner stays off, whatever points at it; and another model in use starts nothing.
    rig = await makeRig({ settings: { autoStart: false, enabled: false }, announce: false });
    rig.runtime.onSettingsChanged(Settings.parse({ runtime: rig.settings(), roles: { main: 'managed-llama/stand-in-model.gguf' } }));
    // A real wait: a start would be a program, and a runner that is off offers nothing later to wait for.
    await quiet(Math.max(100, QUIET_MS));
    expect(rig.specs).toHaveLength(0);
    await rig.cleanup();
    rig = await makeRig({ settings: { autoStart: false }, announce: false });
    const other = Settings.parse({ runtime: rig.settings(), roles: { main: 'ollama/llama3.2' } });
    expect(usesManagedRunner(other)).toBe(false);
    rig.runtime.onSettingsChanged(other);
    await quiet(Math.max(100, QUIET_MS));
    expect(rig.specs).toHaveLength(0);
  });

  it('an entry left in settings by a host that ended badly is withdrawn; a runner left running is ended before a new one starts', async () => {
    const first = await makeRig();
    await first.runtime.start();
    const orphan = first.procs[0]?.pid as number;
    expect(alive(orphan)).toBe(true);

    // A second host over the same folder, as after a crash: the first never stopped its runner.
    const { createManagedRuntime } = await import('../../../src/agent-host/runtime/supervisor');
    const { startLongProcess } = await import('../../../src/agent-host/sandbox/longProcess');
    const { REAL_TIMERS } = await import('../../../src/providers/types');
    const { Settings } = await import('../../../src/shared/settings');
    const { FAST, NO_GPU } = await import('./harness');
    const reported: unknown[] = [];
    const procs: { pid: number | undefined; stop(ms: number): Promise<void> }[] = [];
    const second = createManagedRuntime({
      dir: join(first.dir, 'runtime'),
      settings: () => first.settings(),
      hardware: () => Promise.resolve(NO_GPU),
      startProcess: (spec) => {
        const p = startLongProcess(spec);
        procs.push(p);
        return p;
      },
      fetch: (input, init) => fetch(input, init),
      reportProvider: (info) => void reported.push(info),
      onStatus: () => undefined,
      audit: () => undefined,
      overrides: { nodeBinary: true },
      execPath: process.execPath,
      platform: process.platform,
      arch: process.arch,
      timers: REAL_TIMERS,
      now: () => new Date(),
      log: () => undefined,
      tuning: FAST,
    });
    try {
      second.onSettingsChanged(
        Settings.parse({
          runtime: first.settings(),
          providers: [{ id: 'managed-llama', label: 'Built-in model runner', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', auth: 'none', local: true, managed: true }],
        }),
      );
      expect(reported).toEqual([{ remove: true }]);
      expect((await second.start()).state).toBe('ready');
      expect(alive(orphan)).toBe(false);
      expect(procs.filter((p) => p.pid !== undefined && alive(p.pid))).toHaveLength(1);
    } finally {
      await second.shutdown();
      for (const p of procs) await p.stop(0);
      await first.cleanup();
    }
  });

  it('a note left behind never ends a process it cannot prove is the runner it started', async () => {
    // An unrelated program of the user that happens to have the number in the note, and an unrelated local
    // service that happens to answer on the port in the note, just as a model server would.
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { detached: true, stdio: 'ignore' });
    const pid = bystander.pid as number;
    const other = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const port = (other.address() as AddressInfo).port;
    try {
      await until(() => alive(pid));
      const notes: Record<string, unknown>[] = [
        // Written by an earlier version, or when the start moment could not be read: no proof at all.
        { pid, port },
        // The number was handed out again: the start moment does not match the one written down.
        { pid, port, mark: 'linux:1' },
      ];
      for (const note of notes) {
        rig = await makeRig({ announce: false });
        await mkdir(join(rig.dir, 'runtime'), { recursive: true });
        const file = join(rig.dir, 'runtime', 'running.json');
        await writeFile(file, JSON.stringify(note));
        expect((await rig.runtime.start()).state).toBe('ready');
        expect(alive(pid), JSON.stringify(note)).toBe(true);
        expect(rig.audits.some((entry) => entry.action === 'leftover')).toBe(false);
        // The stale note is gone; the one there now is this run's own, with its start moment.
        const own = JSON.parse(await readFile(file, 'utf8')) as { pid: number; mark?: string };
        expect(own.pid).toBe(rig.procs[0]?.pid);
        if (process.platform === 'linux') expect(own.mark).toBe(await processStartMark(own.pid, 'linux'));
        await rig.cleanup();
        rig = undefined;
      }

      // The right process, but what answers on the port is not a model server: still nothing is ended.
      const html = createServer((_req, res) => res.end('<html>hello</html>'));
      await new Promise<void>((resolve) => html.listen(0, '127.0.0.1', resolve));
      try {
        rig = await makeRig({ announce: false });
        await mkdir(join(rig.dir, 'runtime'), { recursive: true });
        await writeFile(join(rig.dir, 'runtime', 'running.json'), JSON.stringify({ pid, port: (html.address() as AddressInfo).port, mark: await processStartMark(pid, process.platform) }));
        expect((await rig.runtime.start()).state).toBe('ready');
        expect(alive(pid)).toBe(true);
      } finally {
        html.close();
      }
    } finally {
      other.close();
      try {
        // Its whole group where there are groups; on Windows a negative id means nothing, so the process itself.
        process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    // Real programs started and ended: 2.5 to 4.3 seconds on the hosted Windows machine, close to half of the usual 10.
  }, 30_000);
});
