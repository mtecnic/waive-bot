import { describe, expect, it, vi } from 'vitest';
import type { DetectedRuntime } from '../../src/shared/models';
import { ProviderConfig, Settings } from '../../src/shared/settings';

// Stand-ins: the registry only hands adapters out, it never calls them.
const fakeOpenai = { stream: vi.fn(), listModels: vi.fn() };
const fakeAnthropic = { stream: vi.fn(), listModels: vi.fn() };
vi.mock('../../src/providers/adapters/openaiChat', () => ({ openaiChatAdapter: fakeOpenai }));
vi.mock('../../src/providers/adapters/anthropicMessages', () => ({ anthropicMessagesAdapter: fakeAnthropic }));

const { PRESETS, findProvider, getAdapter, providerFromDetected, providerFromPreset, uniqueProviderId } =
  await import('../../src/providers/registry');

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

function preset(name: string) {
  const p = PRESETS.find((x) => x.id === name);
  if (!p) throw new Error(`missing preset ${name}`);
  return p;
}

describe('PRESETS', () => {
  it('covers the expected providers, Google through its own protocol', () => {
    expect(PRESETS.map((p) => p.id)).toEqual([
      'ollama',
      'lmstudio',
      'llamacpp',
      'vllm',
      'openai',
      'anthropic',
      'google',
      'xai',
      'openrouter',
      'ollama-direct',
      'bedrock',
      'openai-responses',
      'custom',
    ]);
    // Never through the OpenAI-compatible endpoint, which is not suitable for tool use.
    expect(preset('google')).toMatchObject({ adapter: 'google-genai', auth: 'x-goog-api-key' });
  });

  it('has unique names that are valid provider ids', () => {
    const names = PRESETS.map((p) => p.id);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(ID);
  });

  it('every preset produces a config that parses with the schema', () => {
    for (const p of PRESETS) {
      const overrides = p.baseUrl === '' ? { baseUrl: 'http://127.0.0.1:5000/v1' } : undefined;
      const cfg = providerFromPreset(p.id, overrides);
      expect(ProviderConfig.parse(cfg)).toEqual(cfg);
      expect(cfg).toMatchObject({ id: p.id, preset: p.id, adapter: p.adapter, auth: p.auth, enabled: true });
      expect(cfg.baseUrl.endsWith('/')).toBe(false);
    }
  });

  it('carries the documented endpoints and quirks', () => {
    expect(preset('ollama')).toMatchObject({
      baseUrl: 'http://127.0.0.1:11434/v1',
      auth: 'none',
      local: true,
      compat: { supportsToolChoice: false },
    });
    expect(preset('lmstudio').baseUrl).toBe('http://127.0.0.1:1234/v1');
    expect(preset('llamacpp').baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(preset('vllm').baseUrl).toBe('http://127.0.0.1:8000/v1');
    expect(preset('openai')).toMatchObject({
      baseUrl: 'https://api.openai.com/v1',
      auth: 'bearer',
      local: false,
      compat: { maxTokensField: 'max_completion_tokens', supportsDeveloperRole: true },
    });
    expect(preset('anthropic')).toMatchObject({
      baseUrl: 'https://api.anthropic.com',
      auth: 'x-api-key',
      adapter: 'anthropic-messages',
    });
    expect(preset('xai')).toMatchObject({ baseUrl: 'https://api.x.ai/v1', auth: 'bearer' });
    expect(preset('openrouter')).toMatchObject({ baseUrl: 'https://openrouter.ai/api/v1', auth: 'bearer' });
    expect(preset('custom')).toMatchObject({ adapter: 'openai-chat', baseUrl: '' });
  });

  it('marks exactly the loopback presets as local', () => {
    for (const p of PRESETS) {
      if (p.baseUrl === '') continue;
      expect(p.local).toBe(new URL(p.baseUrl).hostname === '127.0.0.1');
      if (p.local) expect(p.auth).toBe('none');
    }
  });
});

describe('providerFromPreset', () => {
  it('applies overrides and merges compat flags', () => {
    const cfg = providerFromPreset('ollama', {
      id: 'ollama-2',
      label: 'Second Ollama',
      baseUrl: 'http://127.0.0.1:11500/v1/',
      compat: { parallelToolCalls: false },
    });
    expect(cfg.id).toBe('ollama-2');
    expect(cfg.label).toBe('Second Ollama');
    expect(cfg.baseUrl).toBe('http://127.0.0.1:11500/v1');
    expect(cfg.compat).toMatchObject({ supportsToolChoice: false, parallelToolCalls: false });
  });

  it('throws for an unknown preset, an invalid id, and custom without a URL', () => {
    expect(() => providerFromPreset('no-such-provider')).toThrow();
    expect(() => providerFromPreset('openai', { id: 'Not Valid' })).toThrow();
    expect(() => providerFromPreset('custom')).toThrow();
  });

  it('does not let callers mutate the preset table', () => {
    const cfg = providerFromPreset('ollama');
    cfg.compat.supportsToolChoice = true;
    expect(preset('ollama').compat.supportsToolChoice).toBe(false);
  });
});

describe('uniqueProviderId', () => {
  it('returns the base when free and numbers from 2 when taken', () => {
    expect(uniqueProviderId([], 'ollama')).toBe('ollama');
    expect(uniqueProviderId(['ollama'], 'ollama')).toBe('ollama-2');
    expect(uniqueProviderId(['ollama', 'ollama-2', 'ollama-3'], 'ollama')).toBe('ollama-4');
    expect(uniqueProviderId(['ollama', 'ollama-3'], 'ollama')).toBe('ollama-2');
  });

  it('normalizes free text into a valid id', () => {
    expect(uniqueProviderId([], 'My Server!')).toBe('my-server');
    expect(uniqueProviderId([], '---')).toBe('provider');
    expect(uniqueProviderId([], '')).toBe('provider');
  });

  it('stays within the length limit even with a suffix', () => {
    const long = 'a'.repeat(80);
    const first = uniqueProviderId([], long);
    expect(first).toMatch(ID);
    const second = uniqueProviderId([first], long);
    expect(second).toMatch(ID);
    expect(second).not.toBe(first);
    expect(second.endsWith('-2')).toBe(true);
  });
});

describe('getAdapter / findProvider', () => {
  it('maps adapter kinds to implementations', () => {
    expect(getAdapter('openai-chat')).toBe(fakeOpenai);
    expect(getAdapter('anthropic-messages')).toBe(fakeAnthropic);
  });

  it('finds providers by id', () => {
    const s = Settings.parse({ providers: [providerFromPreset('ollama'), providerFromPreset('openai')] });
    expect(findProvider(s, 'openai')?.label).toBe('OpenAI');
    expect(findProvider(s, 'missing')).toBeUndefined();
  });
});

describe('providerFromDetected', () => {
  const rt = (over: Partial<DetectedRuntime>): DetectedRuntime => ({
    kind: 'ollama',
    rootUrl: 'http://127.0.0.1:11434',
    openaiBaseUrl: 'http://127.0.0.1:11434/v1',
    host: '127.0.0.1',
    location: 'this-pc',
    models: [],
    contextSource: 'unknown',
    warnings: [],
    ...over,
  });

  it('maps each runtime kind to its preset', () => {
    expect(providerFromDetected(rt({}), [])).toMatchObject({
      id: 'ollama',
      preset: 'ollama',
      label: 'Ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      local: true,
      auth: 'none',
      compat: { supportsToolChoice: false },
    });
    expect(
      providerFromDetected(
        rt({ kind: 'lmstudio', rootUrl: 'http://127.0.0.1:1234', openaiBaseUrl: 'http://127.0.0.1:1234/v1' }),
        [],
      ),
    ).toMatchObject({ id: 'lmstudio', preset: 'lmstudio', label: 'LM Studio' });
    expect(
      providerFromDetected(
        rt({ kind: 'openai-compatible', rootUrl: 'http://127.0.0.1:8000', openaiBaseUrl: 'http://127.0.0.1:8000/v1' }),
        [],
      ),
    ).toMatchObject({ id: 'vllm', preset: 'vllm' });
  });

  it('labels a non-default port and keeps ids unique', () => {
    const cfg = providerFromDetected(
      rt({ kind: 'llamacpp', rootUrl: 'http://127.0.0.1:9931', openaiBaseUrl: 'http://127.0.0.1:9931/v1' }),
      ['llamacpp', 'ollama'],
    );
    expect(cfg).toMatchObject({
      id: 'llamacpp-2',
      preset: 'llamacpp',
      baseUrl: 'http://127.0.0.1:9931/v1',
      label: 'llama.cpp (llama-server) (port 9931)',
    });
  });

  it('turns an unrecognised local server into a keyless local custom provider', () => {
    const cfg = providerFromDetected(
      rt({
        kind: 'openai-compatible',
        rootUrl: 'http://127.0.0.1:13305',
        openaiBaseUrl: 'http://127.0.0.1:13305/api/v1',
      }),
      ['local'],
    );
    expect(cfg).toMatchObject({
      id: 'local-2',
      preset: 'custom',
      adapter: 'openai-chat',
      baseUrl: 'http://127.0.0.1:13305/api/v1',
      local: true,
      auth: 'none',
      label: 'Local server (port 13305)',
    });
    expect(ProviderConfig.parse(cfg)).toEqual(cfg);
  });
});
