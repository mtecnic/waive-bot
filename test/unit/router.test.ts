import { describe, expect, it, vi } from 'vitest';
import { defaultBot } from '../../src/shared/bots';
import { Settings } from '../../src/shared/settings';

// The router only needs findProvider; the real adapters are another module's concern.
vi.mock('../../src/providers/adapters/openaiChat', () => ({ openaiChatAdapter: {} }));
vi.mock('../../src/providers/adapters/anthropicMessages', () => ({ anthropicMessagesAdapter: {} }));

const { buildCompletionPlan, resolveModel, resolveRole } = await import('../../src/providers/router');

function settings(roles: Record<string, string>, enabled = true): Settings {
  return Settings.parse({
    providers: [
      {
        id: 'ollama',
        label: 'Ollama',
        adapter: 'openai-chat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        auth: 'none',
        local: true,
        enabled,
      },
      {
        id: 'openrouter',
        label: 'OpenRouter',
        adapter: 'openai-chat',
        baseUrl: 'https://openrouter.ai/api/v1',
        auth: 'bearer',
        local: false,
      },
    ],
    roles,
  });
}

describe('resolveRole', () => {
  it('returns the role when it is set', () => {
    const s = settings({ main: 'ollama/qwen3:14b', fast: 'ollama/llama3.2:3b' });
    expect(resolveRole(s, 'main')).toBe('ollama/qwen3:14b');
    expect(resolveRole(s, 'fast')).toBe('ollama/llama3.2:3b');
  });

  it('falls back to main for unset roles', () => {
    const s = settings({ main: 'ollama/qwen3:14b' });
    expect(resolveRole(s, 'planner')).toBe('ollama/qwen3:14b');
    expect(resolveRole(s, 'fast')).toBe('ollama/qwen3:14b');
    expect(resolveRole(s, 'vision')).toBe('ollama/qwen3:14b');
  });

  it('is undefined when neither the role nor main is set', () => {
    expect(resolveRole(settings({}), 'main')).toBeUndefined();
    expect(resolveRole(settings({}), 'planner')).toBeUndefined();
    expect(resolveRole(settings({ fast: 'ollama/x' }), 'vision')).toBeUndefined();
  });
});

describe('resolveModel', () => {
  it('resolves provider and model id', () => {
    const r = resolveModel(settings({}), 'ollama/qwen3:14b');
    expect(r?.provider.id).toBe('ollama');
    expect(r?.modelId).toBe('qwen3:14b');
  });

  it('keeps slashes inside the model id', () => {
    const r = resolveModel(settings({}), 'openrouter/vendor/some-model:free');
    expect(r?.provider.id).toBe('openrouter');
    expect(r?.modelId).toBe('vendor/some-model:free');
  });

  it('is undefined for a missing provider', () => {
    expect(resolveModel(settings({}), 'nope/model')).toBeUndefined();
  });

  it('is undefined for a disabled provider', () => {
    expect(resolveModel(settings({}, false), 'ollama/qwen3:14b')).toBeUndefined();
    expect(resolveModel(settings({}, false), 'openrouter/x')).toBeDefined();
  });
});

describe('buildCompletionPlan', () => {
  function withFailover(roles: Record<string, string>, fallbacks: string[] = [], extra: Record<string, unknown> = {}): Settings {
    return Settings.parse({
      providers: [
        { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true, extraKeyIds: ['never-used'] },
        {
          id: 'openrouter',
          label: 'OpenRouter',
          adapter: 'openai-chat',
          baseUrl: 'https://openrouter.ai/api/v1',
          auth: 'bearer',
          local: false,
          extraKeyIds: ['openrouter-2', 'openrouter-3'],
        },
        { id: 'off', label: 'Off', adapter: 'openai-chat', baseUrl: 'https://example.com/v1', auth: 'bearer', local: false, enabled: false },
      ],
      roles,
      failover: { fallbacks },
      ...extra,
    });
  }
  const shape = (plan: ReturnType<typeof buildCompletionPlan>): string[] => (plan?.candidates ?? []).map((c) => `${c.ref}#${c.keyId}`);

  it('resolves the role, else the main model (all four roles are usable)', () => {
    const s = withFailover({ main: 'ollama/qwen3:14b', fast: 'ollama/llama3.2:3b', vision: 'openrouter/vendor/vision-model' });
    expect(shape(buildCompletionPlan(s, { role: 'main' }))).toEqual(['ollama/qwen3:14b#ollama']);
    expect(shape(buildCompletionPlan(s, { role: 'fast' }))).toEqual(['ollama/llama3.2:3b#ollama']);
    expect(shape(buildCompletionPlan(s, { role: 'planner' }))).toEqual(['ollama/qwen3:14b#ollama']);
    expect(buildCompletionPlan(s, { role: 'vision' })?.candidates[0]).toMatchObject({ modelId: 'vendor/vision-model', keyId: 'openrouter' });
    expect(buildCompletionPlan(s, { role: 'planner' })).toMatchObject({ role: 'planner', pinned: false });
  });

  it('expands every credential of a provider before the next model, and none for a provider without keys', () => {
    const s = withFailover({ main: 'openrouter/model-x' }, ['ollama/qwen3:14b']);
    expect(shape(buildCompletionPlan(s, { role: 'main' }))).toEqual([
      'openrouter/model-x#openrouter',
      'openrouter/model-x#openrouter-2',
      'openrouter/model-x#openrouter-3',
      'ollama/qwen3:14b#ollama',
    ]);
  });

  it('gives each entry its own model id (P-120)', () => {
    const s = withFailover({ main: 'ollama/qwen3:14b' }, ['openrouter/vendor/other-model']);
    const plan = buildCompletionPlan(s, { role: 'main' });
    expect(plan?.candidates.map((c) => [c.provider.id, c.modelId])).toEqual([
      ['ollama', 'qwen3:14b'],
      ['openrouter', 'vendor/other-model'],
      ['openrouter', 'vendor/other-model'],
      ['openrouter', 'vendor/other-model'],
    ]);
  });

  it('has no fallbacks when the user chose the model by hand (P-123)', () => {
    const s = withFailover({ main: 'ollama/qwen3:14b' }, ['openrouter/model-x']);
    const plan = buildCompletionPlan(s, { role: 'main', model: 'openrouter/picked', pinned: true });
    expect(plan?.pinned).toBe(true);
    expect(shape(plan)).toEqual(['openrouter/picked#openrouter', 'openrouter/picked#openrouter-2', 'openrouter/picked#openrouter-3']);
  });

  it('lets an explicit model win, then the bot\'s own model for its main work', () => {
    const s = withFailover({ main: 'ollama/qwen3:14b', fast: 'ollama/llama3.2:3b' });
    const bot = { ...defaultBot(), model: 'openrouter/bot-model' };
    expect(shape(buildCompletionPlan(s, { role: 'main', bot }))[0]).toBe('openrouter/bot-model#openrouter');
    expect(shape(buildCompletionPlan(s, { role: 'main', bot, model: 'ollama/explicit' }))).toEqual(['ollama/explicit#ollama']);
    // A role with a model of its own keeps it; one without falls to the bot's model before the global main.
    expect(shape(buildCompletionPlan(s, { role: 'fast', bot }))).toEqual(['ollama/llama3.2:3b#ollama']);
    expect(shape(buildCompletionPlan(s, { role: 'planner', bot }))[0]).toBe('openrouter/bot-model#openrouter');
  });

  it('skips a fallback that repeats the chosen model or names a provider that is gone or off', () => {
    const s = withFailover({ main: 'ollama/qwen3:14b' }, ['ollama/qwen3:14b', 'off/model', 'nowhere/model', 'ollama/second']);
    expect(shape(buildCompletionPlan(s, { role: 'main' }))).toEqual(['ollama/qwen3:14b#ollama', 'ollama/second#ollama']);
  });

  it('still answers from a fallback when the chosen provider was switched off, unless the model is pinned', () => {
    const s = withFailover({ main: 'off/model' }, ['ollama/qwen3:14b']);
    expect(shape(buildCompletionPlan(s, { role: 'main' }))).toEqual(['ollama/qwen3:14b#ollama']);
    expect(buildCompletionPlan(s, { role: 'main', model: 'off/model', pinned: true })).toBeUndefined();
  });

  it('is undefined when nothing usable is configured', () => {
    expect(buildCompletionPlan(withFailover({}), { role: 'main' })).toBeUndefined();
    expect(buildCompletionPlan(withFailover({ fast: 'ollama/x' }), { role: 'vision' })).toBeUndefined();
    expect(buildCompletionPlan(withFailover({ main: 'nowhere/x' }), { role: 'main' })).toBeUndefined();
  });
});
