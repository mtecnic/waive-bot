import { describe, expect, it } from 'vitest';
import { canonicalBaseUrl, chatCompletionsUrl, normalizeBaseUrl } from '../../src/shared/url';

/** What people type or paste when asked for a server address, and the one URL each must become. */
const TYPED: [typed: string, base: string][] = [
  ['http://localhost:11434', 'http://localhost:11434/v1'],
  ['http://localhost:11434/', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1/', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1///', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1/chat/completions', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1/chat/completions/', 'http://localhost:11434/v1'],
  ['http://localhost:11434/chat/completions', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1/models', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1/v1', 'http://localhost:11434/v1'],
  ['http://localhost:11434/v1/v1/chat/completions', 'http://localhost:11434/v1'],
  ['  http://localhost:11434/v1  ', 'http://localhost:11434/v1'],
  ['localhost:1234', 'http://localhost:1234/v1'],
  ['192.168.1.20:8000/v1', 'http://192.168.1.20:8000/v1'],
  ['HTTP://LocalHost:8080/V1', 'http://localhost:8080/V1'],
  ['https://api.openai.com/v1', 'https://api.openai.com/v1'],
  ['https://api.openai.com', 'https://api.openai.com/v1'],
  ['https://openrouter.ai/api/v1', 'https://openrouter.ai/api/v1'],
  ['https://openrouter.ai/api/v1/chat/completions', 'https://openrouter.ai/api/v1'],
  // A path chosen on purpose is kept: these servers do not live under /v1.
  ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://generativelanguage.googleapis.com/v1beta/openai'],
  ['https://generativelanguage.googleapis.com/v1beta/openai/', 'https://generativelanguage.googleapis.com/v1beta/openai'],
  ['https://api.z.ai/api/paas/v4', 'https://api.z.ai/api/paas/v4'],
  ['http://proxy.internal:9000/llm', 'http://proxy.internal:9000/llm'],
  ['http://[::1]:11434/v1', 'http://[::1]:11434/v1'],
];

describe('canonicalBaseUrl', () => {
  it.each(TYPED)('%s becomes %s', (typed, base) => {
    expect(canonicalBaseUrl(typed)).toBe(base);
  });

  it('is idempotent: a stored address never drifts', () => {
    for (const [, base] of TYPED) expect(canonicalBaseUrl(base)).toBe(base);
  });

  it('never produces /v1/v1', () => {
    for (const [typed] of TYPED) expect(chatCompletionsUrl(typed)).not.toMatch(/\/v1\/v1(\/|$)/);
  });

  it('keeps the origin, so a saved key stays bound to the same place', () => {
    for (const [typed, base] of TYPED) {
      const withScheme = /^[a-z]+:\/\//i.test(typed.trim()) ? typed.trim() : `http://${typed.trim()}`;
      expect(new URL(base).origin).toBe(new URL(withScheme).origin);
    }
  });

  it('leaves blank and unreadable input for the schema to reject', () => {
    expect(canonicalBaseUrl('')).toBe('');
    expect(canonicalBaseUrl('   ')).toBe('');
    expect(canonicalBaseUrl('http://')).toBe(normalizeBaseUrl('http://'));
  });
});

describe('chatCompletionsUrl', () => {
  it.each(TYPED)('%s posts to one URL', (typed, base) => {
    expect(chatCompletionsUrl(typed)).toBe(`${base}/chat/completions`);
  });
});
