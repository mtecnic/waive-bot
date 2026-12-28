import { afterEach, describe, expect, it } from 'vitest';
import { ENGINE_TEXTS } from '../../../src/agent-host/engines/service';
import type { EngineServiceDeps } from '../../../src/agent-host/engines/service';
import { runHostProgram } from '../../../src/agent-host/sandbox/hostProgram';
import type { HostProgramSpec } from '../../../src/agent-host/sandbox/hostProgram';
import type { ContainedProgramResult } from '../../../src/agent-host/sandbox/runner';
import type { EngineRunPayload } from '../../../src/shared/engines';
import { createRig, FAKE } from './helpers';
import type { Rig } from './helpers';

/**
 * A coding program and this computer's container for programs. The container is a stand-in here (the real one
 * exists only on Windows); what is checked is what the service does with its answers: it starts the program
 * inside when a container answers, never outside when the container refuses, and outside only on the owner's
 * own switch or where there is no container at all.
 */
let rig: Rig;
afterEach(async () => {
  await rig?.cleanup();
});

const opts = () => ({ botId: 'assistant', runId: 'run-1', signal: new AbortController().signal });
type Contain = NonNullable<EngineServiceDeps['contain']>;

async function planned(r: Rig): Promise<EngineRunPayload> {
  const plan = await r.service.plan({ engine: 'codex', task: 'Fix the failing test.', cwd: r.work, botId: 'assistant', runId: 'run-1' });
  if (!plan.ok) throw new Error(plan.message);
  return plan.payload;
}

/** Every start the service asked the process starter for, version looks left out. */
function recording(started: HostProgramSpec[], answer?: (spec: HostProgramSpec) => ReturnType<typeof runHostProgram>): EngineServiceDeps['runProgram'] {
  return (spec) => {
    if (spec.args[0] === '--version') return runHostProgram(spec);
    started.push(spec);
    return answer !== undefined ? answer(spec) : runHostProgram(spec);
  };
}

const wrap = (asked: Parameters<Contain>[0][], result: (start: Parameters<Contain>[0]) => ContainedProgramResult | null): Contain => (start) => {
  asked.push(start);
  return Promise.resolve(result(start));
};

const helper = (start: Parameters<Contain>[0], disposed: { count: number }, failure: string | null = null): ContainedProgramResult => ({
  ok: true,
  program: {
    file: '/opt/app/waivebot-run',
    args: ['/data/request.json'],
    env: { ...start.env, TEMP: '/data/tmp' },
    failure: () => failure,
    dispose: () => {
      disposed.count += 1;
      return Promise.resolve();
    },
  },
});

describe('engine service: the container for programs', () => {
  it('starts the program through the container when one answers, with the folder of the run', async () => {
    const started: HostProgramSpec[] = [];
    const asked: Parameters<Contain>[0][] = [];
    const disposed = { count: 0 };
    rig = await createRig({ codex: { enabled: true, command: FAKE.codex } }, {
      runProgram: recording(started, () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: 1 })),
      contain: wrap(asked, (start) => helper(start, disposed)),
    });
    await rig.service.status();
    const payload = await planned(rig);
    await rig.service.run(payload, opts());
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ owner: 'engine-codex', file: payload.program, args: payload.args, folder: payload.folder });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ file: '/opt/app/waivebot-run', args: ['/data/request.json'], cwd: payload.folder });
    expect(started[0]?.env['TEMP']).toBe('/data/tmp');
    expect(disposed.count).toBe(1);
  });

  it('a container that refuses means the program is not started at all, and the owner is told about the switch', async () => {
    const started: HostProgramSpec[] = [];
    rig = await createRig({ codex: { enabled: true, command: FAKE.codex } }, { runProgram: recording(started), contain: wrap([], () => ({ ok: false, reason: 'the folder is on a network share' })) });
    await rig.service.status();
    const result = await rig.service.run(await planned(rig), opts());
    expect(result).toMatchObject({ ok: false, exitCode: null });
    expect(result.text).toBe(ENGINE_TEXTS.containerFailed('Codex CLI'));
    expect(result.text).toContain('Run without the container');
    expect(started).toHaveLength(0);
  });

  it('while it is not known yet whether there is a container, the program is not started, and nobody is told to switch it off', async () => {
    const started: HostProgramSpec[] = [];
    rig = await createRig({ codex: { enabled: true, command: FAKE.codex } }, { runProgram: recording(started), contain: wrap([], () => ({ ok: false, reason: 'still being checked', later: true })) });
    await rig.service.status();
    const result = await rig.service.run(await planned(rig), opts());
    expect(result).toMatchObject({ ok: false, exitCode: null });
    expect(result.text).toBe(ENGINE_TEXTS.notYet('Codex CLI'));
    expect(result.text).not.toContain('Run without the container');
    expect(started).toHaveLength(0);
  });

  it('the helper failing is reported as the container failing, not as the program’s answer', async () => {
    const started: HostProgramSpec[] = [];
    const disposed = { count: 0 };
    rig = await createRig({ codex: { enabled: true, command: FAKE.codex } }, {
      runProgram: recording(started, () => Promise.resolve({ exitCode: 0x7f06, stdout: '', stderr: 'waivebot-run:abc:start: no', truncated: false, timedOut: false, cancelled: false, durationMs: 1 })),
      contain: wrap([], (start) => helper(start, disposed, 'start: no')),
    });
    await rig.service.status();
    const result = await rig.service.run(await planned(rig), opts());
    expect(result).toMatchObject({ ok: false, text: ENGINE_TEXTS.containerFailed('Codex CLI') });
    expect(started).toHaveLength(1);
  });

  it('a run that failed inside the container says that it ran there, since that is the likeliest cause', async () => {
    const disposed = { count: 0 };
    rig = await createRig({ codex: { enabled: true, command: FAKE.codex } }, {
      runProgram: recording([], () => Promise.resolve({ exitCode: 1, stdout: '', stderr: 'not signed in', truncated: false, timedOut: false, cancelled: false, durationMs: 1 })),
      contain: wrap([], (start) => helper(start, disposed)),
    });
    await rig.service.status();
    const result = await rig.service.run(await planned(rig), opts());
    expect(result.ok).toBe(false);
    expect(result.text).toContain('not signed in');
    expect(result.text).toContain(ENGINE_TEXTS.containedNote('Codex CLI'));
  });

  it('starts the program as an ordinary one on the owner’s own switch, and where this computer has no container', async () => {
    const started: HostProgramSpec[] = [];
    const asked: Parameters<Contain>[0][] = [];
    rig = await createRig({ codex: { enabled: true, command: FAKE.codex, runUncontained: true } }, { runProgram: recording(started), contain: wrap(asked, () => ({ ok: false, reason: 'never asked' })) });
    await rig.service.status();
    const payload = await planned(rig);
    await rig.service.run(payload, opts());
    // The owner's switch: the container is not even asked.
    expect(asked).toHaveLength(0);
    expect(started[0]).toMatchObject({ file: payload.program, args: payload.args });

    rig.setEntry('codex', { runUncontained: false });
    const none: Parameters<Contain>[0][] = [];
    const startedPlain: HostProgramSpec[] = [];
    const again = (await import('../../../src/agent-host/engines/service')).createEngineService({
      settings: () => rig.settings,
      findProgram: () => Promise.resolve(null),
      runProgram: recording(startedPlain),
      contain: wrap(none, () => null),
      baseEnv: { PATH: process.env['PATH'] },
      homeDir: rig.home,
      audit: () => undefined,
      now: () => new Date(),
      log: () => undefined,
    });
    await again.status();
    const result = await again.run(payload, opts());
    expect(none).toHaveLength(1);
    expect(startedPlain[0]).toMatchObject({ file: payload.program, args: payload.args });
    expect(result.text).not.toContain('protective container');
  });
});
