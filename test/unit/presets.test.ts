import { describe, expect, it } from 'vitest';
import { DISCORD_DEVELOPER_PORTAL_URL } from '../../src/shared/discord';
import { EXTERNAL_ORIGIN_ALLOWLIST, isAllowedExternalUrl } from '../../src/shared/externalLinks';
import type { DetectedRuntime } from '../../src/shared/models';
import {
  isChatModelId,
  isEmbeddingModelId,
  isLoopbackUrl,
  normalizeBaseUrl,
  rankModelIds,
  PRESETS,
  CUSTOM_PRESET_ID,
  providerFromDetected,
  providerFromPreset,
  providerFromRuntime,
  runtimeLabel,
  sameEndpoint,
  uniqueProviderId,
} from '../../src/shared/presets';
import { ProviderConfig, providerLocation } from '../../src/shared/settings';
import { draftFor, providerFromDraft } from '../../src/renderer/src/features/settings/presets';

describe('shared presets', () => {
  it('sorts every preset into local, online or custom', () => {
    expect(Object.fromEntries(PRESETS.map((p) => [p.id, p.kind]))).toEqual({
      ollama: 'local',
      lmstudio: 'local',
      llamacpp: 'local',
      vllm: 'local',
      openai: 'online',
      anthropic: 'online',
      google: 'online',
      xai: 'online',
      openrouter: 'online',
      'ollama-direct': 'local',
      bedrock: 'online',
      'openai-responses': 'online',
      custom: 'custom',
    });
    for (const p of PRESETS) expect(p.local).toBe(p.kind === 'local');
  });

  it('gives key pages only to online providers, all https and all openable', () => {
    for (const p of PRESETS) {
      if (p.kind !== 'online') {
        expect(p.keyPageUrl).toBeUndefined();
        continue;
      }
      expect(p.keyPageUrl).toMatch(/^https:\/\//);
      expect(isAllowedExternalUrl(p.keyPageUrl)).toBe(true);
    }
  });

  it('gives every online provider a plain description and a recommended model', () => {
    for (const p of PRESETS.filter((x) => x.kind === 'online')) {
      expect(p.blurb, p.id).toBeTruthy();
      expect(p.recommendedModels?.length, p.id).toBeGreaterThan(0);
    }
  });

  it('connects a chat model by default, never whatever the provider happens to list first', () => {
    // Shaped like a real model list: non-chat models first, dated variants mixed in.
    const listed = [
      'text-embedding-3-small',
      'dall-e-3',
      'whisper-1',
      'tts-1',
      'omni-moderation-latest',
      'gpt-4o-audio-preview',
      'gpt-old-22',
      'gpt-5-mini-2025-08-07',
      'gpt-5-mini',
      'gpt-4o',
      'gpt-5',
    ];
    const ranked = rankModelIds('openai', listed);
    expect(ranked.ids.slice(0, ranked.recommended)).toEqual(['gpt-5-mini', 'gpt-5', 'gpt-4o']);
    expect(ranked.ids.slice(ranked.recommended)).toEqual(['gpt-old-22', 'gpt-5-mini-2025-08-07']);
    for (const id of ['text-embedding-3-small', 'dall-e-3', 'whisper-1', 'tts-1', 'omni-moderation-latest']) {
      expect(isChatModelId(id), id).toBe(false);
      expect(ranked.ids).not.toContain(id);
    }
    expect(isChatModelId('gpt-5-mini')).toBe(true);
    // The words are whole parts of a name: other listings' non-chat models are left out too...
    for (const id of ['nomic-embed-text', 'gpt-image-1', 'gpt-4o-transcribe', 'gpt-realtime', 'meta/llama-guard-3-8b', 'bge-reranker-v2', 'imagen-4', 'sora-2', 'gemini-2.5-flash-image', 'tts-1-hd']) {
      expect(isChatModelId(id), id).toBe(false);
    }
    // ...and so are the ones that only turn text into numbers, which find by meaning needs (all of them names from listings).
    for (const id of ['all-minilm', 'snowflake-arctic-embed2', 'embeddinggemma-2:270m', 'bge-m3', 'qwen3-embedding:0.6b', 'intfloat/multilingual-e5-large', 'mxbai-embed-large:latest', 'text-embedding-nomic-embed-text-v1.5']) {
      expect(isEmbeddingModelId(id), id).toBe(true);
      expect(isChatModelId(id), id).toBe(false);
    }
    for (const id of ['bge-reranker-v2', 'whisper-1', 'gpt-5-mini', 'gemma4:12b', 'embedded-systems-coder', 'phi-e5x']) expect(isEmbeddingModelId(id), id).toBe(false);
    // ...and a chat model that only contains one of them inside a longer word is not skipped (X-22).
    for (const id of ['vanguard-7b-chat', 'imageworks-chat', 'safeguarded-llm', 'audiophile-7b', 'davincix-chat', 'embedded-systems-coder', 'speechless-llama']) {
      expect(isChatModelId(id), id).toBe(true);
    }
  });

  it('falls back sensibly when no recommended model is listed', () => {
    // A family prefix takes the first listed variant.
    expect(rankModelIds('anthropic', ['claude-opus-9-1', 'claude-sonnet-9-2', 'claude-sonnet-9-1']).ids[0]).toBe('claude-sonnet-9-2');
    // Nothing recommended: the first chat model, in the provider's order.
    expect(rankModelIds('openai', ['text-embedding-9', 'brand-new-chat', 'other'])).toEqual({
      ids: ['brand-new-chat', 'other'],
      recommended: 0,
    });
    // Nothing that looks like chat at all: better some list than none.
    expect(rankModelIds('openai', ['text-embedding-9'])).toEqual({ ids: ['text-embedding-9'], recommended: 0 });
    expect(rankModelIds('no-such-preset', ['a', 'b'])).toEqual({ ids: ['a', 'b'], recommended: 0 });
  });

  it('names a server of no known kind by where it is when asked for plain labels', () => {
    const here: DetectedRuntime = {
      kind: 'openai-compatible',
      rootUrl: 'http://127.0.0.1:39279',
      openaiBaseUrl: 'http://127.0.0.1:39279/v1',
      host: '127.0.0.1',
      location: 'this-pc',
      models: [],
      contextSource: 'unknown',
      warnings: [],
    };
    const there: DetectedRuntime = { ...here, rootUrl: 'http://192.168.1.20:5000', openaiBaseUrl: 'http://192.168.1.20:5000/v1', host: '192.168.1.20', location: 'network' };
    expect(providerFromDetected(here, []).label).toBe('Local server (port 39279)');
    expect(providerFromDetected(here, [], { plain: true }).label).toBe('This PC');
    expect(providerFromDetected(there, [], { plain: true }).label).toBe('Another computer on your network');
    // A second one needs telling apart from the first.
    expect(providerFromDetected(here, ['local'], { plain: true, existingLabels: ['This PC'] }).label).toBe('This PC (port 39279)');
    expect(providerFromDetected(there, [], { plain: true, existingLabels: ['Another computer on your network'] }).label).toBe(
      'Another computer on your network (192.168.1.20)',
    );
    // A named runtime keeps its name either way.
    expect(providerFromDetected({ ...here, kind: 'ollama' }, [], { plain: true }).label).toBe('Ollama (port 39279)');
  });

  it('takes existing ids first, then the base', () => {
    expect(uniqueProviderId(['openai'], 'openai')).toBe('openai-2');
    expect(uniqueProviderId([], 'OpenAI')).toBe('openai');
  });

  it('compares endpoints across loopback spellings and trailing slashes', () => {
    expect(normalizeBaseUrl(' http://127.0.0.1:1234/v1// ')).toBe('http://127.0.0.1:1234/v1');
    expect(sameEndpoint('http://localhost:11434/v1/', 'http://127.0.0.1:11434/v1')).toBe(true);
    expect(sameEndpoint('http://192.168.1.20:11434/v1', 'http://127.0.0.1:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://127.0.0.1:1/v1')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:1/v1')).toBe(true);
    expect(isLoopbackUrl('http://192.168.1.20:1/v1')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
  });

  it('names every runtime kind', () => {
    expect(runtimeLabel('ollama')).toBe('Ollama');
    expect(runtimeLabel('openai-compatible')).not.toBe('');
  });
});

describe('providerFromDetected for a server on the network', () => {
  const found: DetectedRuntime = {
    kind: 'ollama',
    rootUrl: 'http://192.168.1.20:11434',
    openaiBaseUrl: 'http://192.168.1.20:11434/v1',
    host: '192.168.1.20',
    location: 'network',
    models: [],
    contextSource: 'unknown',
    warnings: [],
  };

  it('keeps it keyless and local, marks it as on the network and says where it is', () => {
    const cfg = providerFromDetected(found, ['ollama']);
    expect(cfg).toMatchObject({
      id: 'ollama-2',
      preset: 'ollama',
      baseUrl: 'http://192.168.1.20:11434/v1',
      local: true,
      auth: 'none',
      location: 'network',
      label: 'Ollama (192.168.1.20:11434)',
      compat: { supportsToolChoice: false },
    });
    expect(providerLocation(cfg)).toBe('network');
  });

  it('is the same function under both names', () => {
    expect(providerFromRuntime).toBe(providerFromDetected);
  });

  it('marks a server on this PC as such', () => {
    const local = { ...found, rootUrl: 'http://127.0.0.1:11434', openaiBaseUrl: 'http://127.0.0.1:11434/v1', host: '127.0.0.1', location: 'this-pc' as const };
    expect(providerFromDetected(local, [])).toMatchObject({ id: 'ollama', label: 'Ollama', location: 'this-pc' });
  });
});

describe('providerFromDraft (settings form)', () => {
  it('takes adapter and quirks from the shared table and the location from the address', () => {
    const online = providerFromDraft(
      { presetId: 'openai', label: ' OpenAI ', baseUrl: 'https://api.openai.com/v1/', auth: 'bearer' },
      [],
    );
    expect(online).toMatchObject({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      local: false,
      location: 'online',
      compat: { maxTokensField: 'max_completion_tokens', supportsUsageInStreaming: true },
    });
    const moved = providerFromDraft(
      { presetId: 'ollama', label: 'Ollama', baseUrl: 'http://10.0.0.5:11434/v1', auth: 'none' },
      [online],
    );
    expect(moved).toMatchObject({ id: 'ollama', local: false, location: 'online' });
    const here = providerFromDraft({ presetId: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', auth: 'none' }, [moved]);
    expect(here).toMatchObject({ id: 'ollama-2', local: true, location: 'this-pc' });
  });
});

describe('P-049: one preset table for the form and the registry', () => {
  const presets = PRESETS.filter((p) => p.id !== CUSTOM_PRESET_ID);

  it('covers every preset the form offers', () => {
    expect(presets.length).toBeGreaterThanOrEqual(8);
  });

  it.each(presets.map((p) => p.id))('a provider created by the form from "%s" equals the preset, field for field', (id) => {
    // What Add provider saves when the user picks the type and changes nothing.
    const fromForm = ProviderConfig.parse(providerFromDraft(draftFor(id), []));
    const fromTable = providerFromPreset(id);
    // The form also records where the address is; everything the preset defines must be identical.
    const { location, ...rest } = fromForm;
    expect(rest).toEqual(fromTable);
    expect(fromForm.compat).toEqual(fromTable.compat);
    expect(location).toBe(fromTable.local ? 'this-pc' : 'online');
  });

  it('copies the quirks instead of sharing them, so editing one provider cannot change the table', () => {
    const made = providerFromDraft(draftFor('openai'), []);
    made.compat.maxTokensField = 'max_tokens';
    expect(providerFromPreset('openai').compat.maxTokensField).toBe('max_completion_tokens');
  });
});

describe('external link allowlist', () => {
  it('lists the key pages, Discord, the runtime sites and the sign-in and registration pages for mail and QuickBooks', () => {
    expect([...EXTERNAL_ORIGIN_ALLOWLIST].sort()).toEqual(
      [
        'https://accounts.google.com',
        'https://appcenter.intuit.com',
        'https://developer.intuit.com',
        'https://aistudio.google.com',
        'https://console.cloud.google.com',
        'https://entra.microsoft.com',
        'https://login.microsoftonline.com',
        'https://console.anthropic.com',
        'https://console.aws.amazon.com',
        'https://console.x.ai',
        'https://discord.com',
        'https://lmstudio.ai',
        'https://ollama.com',
        'https://openrouter.ai',
        'https://platform.openai.com',
      ].sort(),
    );
  });

  it('opens allowlisted https pages', () => {
    expect(isAllowedExternalUrl(DISCORD_DEVELOPER_PORTAL_URL)).toBe(true);
    expect(isAllowedExternalUrl('https://discord.com/oauth2/authorize?client_id=1&scope=bot')).toBe(true);
    expect(isAllowedExternalUrl('https://ollama.com/download')).toBe(true);
  });

  it('refuses everything else', () => {
    for (const url of [
      'http://discord.com/developers',
      'https://discord.com.evil.example/',
      'https://evil.example/?next=https://discord.com',
      'https://user:pass@discord.com/',
      'https://discord.com:8443/',
      'https://sub.discord.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ms-settings:privacy',
      'discord.com',
      '',
      `https://discord.com/${'a'.repeat(3000)}`,
    ]) {
      expect(isAllowedExternalUrl(url), url).toBe(false);
    }
    expect(isAllowedExternalUrl(undefined)).toBe(false);
    expect(isAllowedExternalUrl({ toString: () => 'https://discord.com/' })).toBe(false);
  });
});
