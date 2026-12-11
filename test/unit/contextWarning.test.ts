import { describe, expect, it } from 'vitest';
import { contextWarningText } from '../../src/renderer/src/features/chat/contextNotice';
import type { DetectedRuntime } from '../../src/shared/models';
import { Settings } from '../../src/shared/settings';

function settings(main: string | null = 'ollama/qwen3:14b'): Settings {
  return Settings.parse({
    providers: [
      { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://localhost:11434/v1/', auth: 'none', local: true },
      { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false },
    ],
    roles: main === null ? {} : { main },
  });
}

function runtime(overrides: Partial<DetectedRuntime> = {}): DetectedRuntime {
  return {
    kind: 'ollama',
    rootUrl: 'http://127.0.0.1:11434',
    openaiBaseUrl: 'http://127.0.0.1:11434/v1',
    host: '127.0.0.1',
    location: 'this-pc',
    models: [],
    contextSource: 'unknown',
    warnings: [],
    ...overrides,
  };
}

describe('contextWarningText', () => {
  it('is silent without a main model, for a hosted provider and for an undetected runtime', () => {
    const low = runtime({ loadedContext: 4096, warnings: ['too small'] });
    expect(contextWarningText(settings(null), [low])).toBeNull();
    expect(contextWarningText(settings('openai/gpt-4o'), [low])).toBeNull();
    expect(contextWarningText(settings(), [])).toBeNull();
    expect(contextWarningText(settings(), [runtime({ openaiBaseUrl: 'http://127.0.0.1:1234/v1', loadedContext: 4096 })])).toBeNull();
  });

  it('shows the runtime warning when the loaded context is below the minimum', () => {
    expect(contextWarningText(settings(), [runtime({ loadedContext: 4096, warnings: ['too small.', 'fix it.'] })])).toBe(
      'too small. fix it.',
    );
    const own = contextWarningText(settings(), [runtime({ loadedContext: 4096 })]);
    expect(own).toContain('Ollama');
    expect(own).toContain((4096).toLocaleString());
    expect(own).toContain((64000).toLocaleString());
  });

  it('is silent when the loaded context is large enough', () => {
    expect(contextWarningText(settings(), [runtime({ loadedContext: 64_000, warnings: ['unrelated'] })])).toBeNull();
  });

  it('passes on why the context cannot be read when no model is loaded', () => {
    expect(contextWarningText(settings(), [runtime({ warnings: ['No model is loaded in Ollama.'] })])).toBe(
      'No model is loaded in Ollama.',
    );
    // Unknown with no explanation is not evidence of a small context.
    expect(contextWarningText(settings(), [runtime()])).toBeNull();
  });
});
