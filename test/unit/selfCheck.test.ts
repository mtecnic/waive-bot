import { describe, expect, it } from 'vitest';
import { runSelfCheck } from '../../src/providers/health';
import type { HealthReport } from '../../src/shared/models';
import { Settings } from '../../src/shared/settings';

const ok: HealthReport = { ok: true, reachable: true, speed: 'fast', toolCalls: 'yes', problems: [] };
const down: HealthReport = {
  ok: false,
  reachable: false,
  problems: [{ code: 'unreachable', message: 'waivebot could not reach Local.', fix: 'Check that the model server is running, then check again.' }],
};

function settings(roles: Record<string, string>): Settings {
  return Settings.parse({
    providers: [{ id: 'local', label: 'Local', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true }],
    roles,
  });
}

describe('self-check: one live call per configured service (P-043)', () => {
  it('gives one row per role: pass, fail or skip', async () => {
    const checked: string[] = [];
    const rows = await runSelfCheck({
      settings: settings({ main: 'local/big', fast: 'local/small' }),
      checkModel: (ref) => {
        checked.push(ref);
        return Promise.resolve(ref === 'local/big' ? ok : down);
      },
      signal: new AbortController().signal,
    });
    expect(rows).toEqual([
      { service: 'role:main', label: 'Everyday model', state: 'pass', detail: 'local/big answered. It answers quickly.' },
      { service: 'role:planner', label: 'Planning model', state: 'skip', detail: 'It has no model of its own, so the everyday model does this work. Nothing needs setting up.', inherits: true },
      {
        service: 'role:fast',
        label: 'Quick-job model',
        state: 'fail',
        detail: 'waivebot could not reach Local.',
        fix: 'Check that the model server is running, then check again.',
      },
      { service: 'role:vision', label: 'Picture model', state: 'skip', detail: 'It has no model of its own, so the everyday model does this work. Nothing needs setting up.', inherits: true },
    ]);
    expect(checked.sort()).toEqual(['local/big', 'local/small']);
  });

  it('makes one call for roles that share a model, and each configured role still gets its own row', async () => {
    let calls = 0;
    const rows = await runSelfCheck({
      settings: settings({ main: 'local/big', planner: 'local/big', vision: 'local/big' }),
      checkModel: () => {
        calls += 1;
        return Promise.resolve(ok);
      },
      signal: new AbortController().signal,
    });
    expect(calls).toBe(1);
    expect(rows.filter((r) => r.state === 'pass').map((r) => r.service)).toEqual(['role:main', 'role:planner', 'role:vision']);
  });

  it('passes a model that works with a limit worth knowing, and says the limit', async () => {
    const limited: HealthReport = {
      ok: true,
      reachable: true,
      speed: 'slow',
      problems: [{ code: 'no-tool-calls', message: 'This model can chat but cannot use tools.', fix: 'Choose a model trained for tool use.' }],
    };
    const rows = await runSelfCheck({ settings: settings({ main: 'local/big' }), checkModel: () => Promise.resolve(limited), signal: new AbortController().signal });
    expect(rows[0]).toEqual({
      service: 'role:main',
      label: 'Everyday model',
      state: 'pass',
      detail: 'local/big answered. It answers slowly. This model can chat but cannot use tools.',
      fix: 'Choose a model trained for tool use.',
    });
  });

  it('skips everything, with a pointer, when no main model is chosen', async () => {
    const rows = await runSelfCheck({ settings: settings({}), checkModel: () => Promise.reject(new Error('must not be called')), signal: new AbortController().signal });
    expect(rows.map((r) => r.state)).toEqual(['skip', 'skip', 'skip', 'skip']);
    expect(rows[0]).toMatchObject({ detail: 'No everyday model has been chosen yet.', fix: 'Choose a model at the top of the chat.' });
    // Nothing to fall back on yet, so the other roles are not said to be using it.
    expect(rows.slice(1).every((row) => row.inherits !== true)).toBe(true);
  });

  it('appends the rows other parts contribute, and turns one that throws into a failed row', async () => {
    const rows = await runSelfCheck({
      settings: settings({ main: 'local/big' }),
      checkModel: () => Promise.resolve(ok),
      extra: [
        () => Promise.resolve({ service: 'runner', label: 'Running commands', state: 'skip' as const, detail: 'Not available here.' }),
        () => Promise.reject(new Error('probe crashed')),
      ],
      signal: new AbortController().signal,
    });
    expect(rows.slice(4)).toEqual([
      { service: 'runner', label: 'Running commands', state: 'skip', detail: 'Not available here.' },
      { service: 'extra:1', label: 'Other check', state: 'fail', detail: 'The check could not be run: probe crashed' },
    ]);
  });

  it('never rejects: a check that throws is a failed row, and a stopped check is a skip', async () => {
    const thrown = await runSelfCheck({ settings: settings({ main: 'local/big' }), checkModel: () => Promise.reject(new Error('socket hang up')), signal: new AbortController().signal });
    expect(thrown[0]).toMatchObject({ state: 'fail', detail: 'The check could not be run: socket hang up' });
    const abort = new AbortController();
    abort.abort();
    const stopped = await runSelfCheck({ settings: settings({ main: 'local/big' }), checkModel: () => Promise.resolve(ok), signal: abort.signal });
    expect(stopped[0]).toMatchObject({ state: 'skip', detail: 'The check was stopped before this was tried.' });
  });
});
