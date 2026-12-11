import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { smallWindowAdvice, suggestedWindow, windowTooSmall } from '../../../src/agent-host/localProfile/advice';
import { createReadinessWatch } from '../../../src/agent-host/localProfile/readinessWatch';
import { createRepairStore } from '../../../src/agent-host/localProfile/repairStore';
import { wantsLocalProfile } from '../../../src/agent-host/localProfile/select';
import { checkReadiness, pendingReadiness } from '../../../src/providers/readiness';
import { smallWindowAdvice as pageAdvice } from '../../../src/renderer/src/features/chat/contextNotice';
import type { RoleReadiness } from '../../../src/shared/insights';
import { MIN_AGENT_CONTEXT, MIN_LOCAL_CONTEXT, Settings } from '../../../src/shared/settings';
import { manualTimers } from '../../fixtures/loopHarness';

describe('which turns use the local profile', () => {
  it.each([
    // setting, provider is local, usable window, expected
    ['on', false, undefined, true],
    ['on', false, 200_000, true],
    ['off', true, 4096, false],
    ['off', true, undefined, false],
    ['auto', false, 8192, false],
    ['auto', false, undefined, false],
    ['auto', true, 8192, true],
    ['auto', true, MIN_LOCAL_CONTEXT, true],
    ['auto', true, 32_768, true],
    ['auto', true, MIN_AGENT_CONTEXT - 1, true],
    ['auto', true, MIN_AGENT_CONTEXT, false],
    ['auto', true, 131_072, false],
    // A local server that does not say: the budget works with a guess, and so does the loop.
    ['auto', true, undefined, true],
    ['auto', true, 0, true],
    ['auto', true, Number.NaN, true],
  ] as const)('setting %s, local %s, window %s -> %s', (setting, providerLocal, usableWindow, expected) => {
    expect(wantsLocalProfile({ setting, providerLocal, usableWindow })).toBe(expected);
  });

  it('takes no model name at all, so it cannot decide by one (X-22)', () => {
    expect(Object.keys({ setting: 'auto', providerLocal: true, usableWindow: 1 } satisfies Parameters<typeof wantsLocalProfile>[0]).sort()).toEqual(['providerLocal', 'setting', 'usableWindow']);
    expect(wantsLocalProfile.length).toBe(1);
  });
});

describe('P-340 what the owner is told about a window that is too small', () => {
  it('is too small below 16,384 and only when the size is known', () => {
    expect(windowTooSmall(16_383)).toBe(true);
    expect(windowTooSmall(16_384)).toBe(false);
    expect(windowTooSmall(undefined)).toBe(false);
    expect(windowTooSmall(0)).toBe(false);
  });

  it('names the problem with both figures and gives the fix for the program that runs the model', () => {
    const ollama = smallWindowAdvice('ollama', 4096);
    expect(ollama.problem).toContain('4,096');
    expect(ollama.problem).toContain('16,384');
    expect(ollama.fix).toMatch(/Ollama.*Context length.*16,384.*OLLAMA_CONTEXT_LENGTH=16384/);
    expect(smallWindowAdvice('lmstudio', 8192).fix).toMatch(/LM Studio.*Context Length.*16,384/);
    expect(smallWindowAdvice('llamacpp', 8192).fix).toContain('-c 16384');
    expect(smallWindowAdvice('openai-compatible', 8192).fix).toContain('--max-model-len');
    expect(smallWindowAdvice('unknown', 8192).fix).toMatch(/context length/);
    // Plain words for an owner: no jargon the earlier project's text had.
    for (const kind of ['ollama', 'lmstudio', 'llamacpp', 'openai-compatible', 'unknown'] as const) {
      expect(smallWindowAdvice(kind, 2048).fix).not.toMatch(/num_ctx|Desktop Settings|agent's instructions/);
    }
  });

  it('suggests a window that leaves the conversation room beside the measured overhead', () => {
    expect(suggestedWindow()).toBe(16_384);
    expect(suggestedWindow(12_000)).toBe(24_576);
    expect(suggestedWindow(Number.NaN)).toBe(16_384);
    expect(smallWindowAdvice('lmstudio', 8192, 12_000).fix).toContain('24,576');
  });

  it('the page says the same words as the host (the page cannot import host code)', () => {
    for (const kind of ['ollama', 'lmstudio', 'llamacpp', 'openai-compatible', 'unknown'] as const) {
      expect(pageAdvice(kind, 4096)).toEqual(smallWindowAdvice(kind, 4096));
    }
  });
});

describe('P-332 counts per model that outlive a restart', () => {
  it('counts every kind, writes a versioned file, and a new store carries on from it', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'wb-repairs-')), 'local-profile');
    const first = createRepairStore(dir, () => new Date('2026-05-01T08:00:00Z'));
    for (let i = 0; i < 5; i += 1) first.record('ollama/qwen3:8b', 'call');
    first.record('ollama/qwen3:8b', 'promotion');
    first.record('ollama/qwen3:8b', 'json-repair');
    first.record('ollama/qwen3:8b', 'json-repair');
    first.record('ollama/qwen3:8b', 'shape-repair');
    first.record('lmstudio/other', 'call');
    first.record('   ', 'call');
    expect(first.rows()[0]).toEqual({ model: 'ollama/qwen3:8b', calls: 5, promotions: 1, jsonRepairs: 2, shapeRepairs: 1, since: '2026-05-01T08:00:00.000Z' });
    await first.flush();

    const stored = JSON.parse(await readFile(join(dir, 'repairs.json'), 'utf8')) as { version: number; models: unknown[] };
    expect(stored.version).toBe(1);
    expect(stored.models).toHaveLength(2);

    // "Restart": a new store over the same folder.
    const second = createRepairStore(dir, () => new Date('2026-05-02T08:00:00Z'));
    second.record('ollama/qwen3:8b', 'call');
    await second.flush();
    expect(second.rows().find((row) => row.model === 'ollama/qwen3:8b')).toEqual({ model: 'ollama/qwen3:8b', calls: 6, promotions: 1, jsonRepairs: 2, shapeRepairs: 1, since: '2026-05-01T08:00:00.000Z' });
    const third = createRepairStore(dir, () => new Date());
    await third.flush();
    expect(third.rows().map((row) => [row.model, row.calls])).toEqual([
      ['ollama/qwen3:8b', 6],
      ['lmstudio/other', 1],
    ]);
  });

  it('starts empty over a file that is damaged or from another version, and never throws', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-repairs-'));
    await writeFile(join(dir, 'repairs.json'), '{"version": 99, "models": [{"model": "x", "calls": 3}]}');
    const store = createRepairStore(dir, () => new Date());
    await store.flush();
    expect(store.rows()).toEqual([]);
    await writeFile(join(dir, 'repairs.json'), 'not json');
    const again = createRepairStore(dir, () => new Date());
    again.record('a/b', 'call');
    await again.flush();
    expect(again.rows()).toHaveLength(1);
    // A folder that cannot be written is the store's problem, not the caller's.
    const nowhere = createRepairStore(join(dir, 'repairs.json', 'not-a-folder'), () => new Date());
    nowhere.record('a/b', 'call');
    await expect(nowhere.flush()).resolves.toBeUndefined();
    expect(nowhere.rows()).toHaveLength(1);
  });

  it('holds counts and model names only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-repairs-'));
    const store = createRepairStore(dir, () => new Date());
    store.record('ollama/qwen3:8b', 'json-repair');
    await store.flush();
    const text = await readFile(join(dir, 'repairs.json'), 'utf8');
    expect(Object.keys((JSON.parse(text) as { models: Record<string, unknown>[] }).models[0] ?? {}).sort()).toEqual(['calls', 'jsonRepairs', 'model', 'promotions', 'shapeRepairs', 'since']);
  });
});

describe('P-044 every role says whether its model can be reached, without anyone asking', () => {
  const settings = (roles: Record<string, string> = { main: 'ollama/qwen3:8b', fast: 'openai/small' }): Settings =>
    Settings.parse({
      providers: [
        { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true },
        { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false },
      ],
      roles,
    });
  const now = (): Date => new Date('2026-05-01T08:00:00Z');

  it('checks each distinct model once, with a listing and no prompt, and gives a line per role', async () => {
    const asked: string[] = [];
    const rows = await checkReadiness({
      settings: settings(),
      reach: (ref) => {
        asked.push(ref);
        return Promise.resolve(ref.startsWith('ollama/') ? { reachable: true, detail: 'Ollama answers.' } : { reachable: false, detail: 'OpenAI did not answer.' });
      },
      now,
    });
    expect(asked.sort()).toEqual(['ollama/qwen3:8b', 'openai/small']);
    expect(rows).toEqual([
      { role: 'main', model: 'ollama/qwen3:8b', state: 'ready', detail: 'Ollama answers.', checkedAt: '2026-05-01T08:00:00.000Z' },
      { role: 'planner', model: 'ollama/qwen3:8b', state: 'ready', detail: 'Ollama answers.', checkedAt: '2026-05-01T08:00:00.000Z' },
      { role: 'fast', model: 'openai/small', state: 'unreachable', detail: 'OpenAI did not answer.', checkedAt: '2026-05-01T08:00:00.000Z' },
      { role: 'vision', model: 'ollama/qwen3:8b', state: 'ready', detail: 'Ollama answers.', checkedAt: '2026-05-01T08:00:00.000Z' },
    ]);
  });

  it('gives a server a short time only, and reads a rejection or a removed provider as unreachable', async () => {
    const slow = await checkReadiness({ settings: settings({ main: 'ollama/qwen3:8b' }), reach: () => new Promise(() => undefined), timeoutMs: 20, now });
    expect(slow[0]).toMatchObject({ state: 'unreachable', detail: 'It did not answer in time.' });
    const throwing = await checkReadiness({ settings: settings({ main: 'ollama/qwen3:8b' }), reach: () => Promise.reject(new Error('sk-secret in an error')), now });
    expect(throwing[0]?.state).toBe('unreachable');
    expect(JSON.stringify(throwing)).not.toContain('sk-secret');
    const gone = await checkReadiness({ settings: settings({ main: 'removed/model' }), reach: () => Promise.resolve({ reachable: true, detail: '' }), now });
    expect(gone[0]?.state).toBe('unreachable');
    const none = await checkReadiness({ settings: settings({}), reach: () => Promise.resolve({ reachable: true, detail: '' }), now });
    expect(none.every((row) => row.state === 'not-set')).toBe(true);
    expect(pendingReadiness(settings()).map((row) => row.state)).toEqual(['checking', 'checking', 'checking', 'checking']);
  });

  it('the watch checks after start and again when a provider or a role changes, and not for other settings', async () => {
    const timers = manualTimers();
    let current = settings();
    let reachable = true;
    let checks = 0;
    const updates: RoleReadiness[][] = [];
    const watch = createReadinessWatch({
      settings: () => current,
      reach: () => {
        checks += 1;
        return Promise.resolve({ reachable, detail: reachable ? 'answers' : 'does not answer' });
      },
      onUpdate: (rows) => void updates.push(rows),
      delayMs: 100,
      timers,
      now,
      log: () => undefined,
    });
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    // Nothing before start, and nothing claimed right after it.
    expect(watch.rows()).toEqual([]);
    watch.start();
    expect(watch.rows().map((row) => row.state)).toEqual(['checking', 'checking', 'checking', 'checking']);
    expect(checks).toBe(0);
    timers.advance(100);
    await settle();
    expect(checks).toBe(2);
    expect(updates[updates.length - 1]?.map((row) => row.state)).toEqual(['ready', 'ready', 'ready', 'ready']);

    // A setting that has nothing to do with reachability starts no check.
    current = Settings.parse({ ...current, ui: { ...current.ui, simpleMode: !current.ui.simpleMode } });
    watch.onSettingsChanged(current);
    timers.advance(5000);
    await settle();
    expect(checks).toBe(2);

    // A changed role does; until it is checked the line reads "checking", not the old answer.
    reachable = false;
    current = Settings.parse({ ...current, roles: { main: 'openai/small' } });
    watch.onSettingsChanged(current);
    expect(watch.rows()[0]).toMatchObject({ model: 'openai/small', state: 'checking' });
    timers.advance(1000);
    await settle();
    expect(checks).toBe(3);
    expect(watch.rows()[0]).toMatchObject({ model: 'openai/small', state: 'unreachable' });

    // While it is down the app looks again by itself, so starting the server is noticed.
    reachable = true;
    timers.advance(60_000);
    await settle();
    expect(checks).toBe(4);
    expect(watch.rows()[0]?.state).toBe('ready');
    const after = checks;
    timers.advance(600_000);
    await settle();
    expect(checks).toBe(after);

    watch.stop();
    watch.onSettingsChanged(Settings.parse({ ...current, roles: { main: 'ollama/qwen3:8b' } }));
    timers.advance(600_000);
    await settle();
    expect(checks).toBe(after);
  });
});
