import { describe, expect, it } from 'vitest';
import { CATALOG_DATE, catalogDateFor, lookupModel } from '../../src/providers/catalog';

describe('dated table of hosted model limits (P-308)', () => {
  it('carries the day its figures were read', () => {
    expect(CATALOG_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(catalogDateFor('anthropic', 'claude-opus-5-5')).toBe(CATALOG_DATE);
    // Rows carried over from the earlier project keep that project's date.
    expect(catalogDateFor('anthropic', 'claude-3-5-haiku-20241022')).toBe('2026-09-07');
    expect(catalogDateFor('anthropic', 'made-up')).toBeUndefined();
  });

  it.each([
    ['claude-fable-5-2', 1_000_000, 128_000],
    ['claude-opus-5-5', 1_000_000, 128_000],
    ['claude-sonnet-5', 1_000_000, 128_000],
    ['claude-haiku-5-5', 1_000_000, 128_000],
    ['claude-opus-4-8', 1_000_000, 128_000],
    ['claude-sonnet-4-6', 1_000_000, 128_000],
    ['claude-haiku-4-5-20251001', 200_000, 64_000],
    ['claude-opus-4-5-20251101', 200_000, 32_000],
    ['claude-sonnet-4-5-20250929', 200_000, 64_000],
    ['claude-3-7-sonnet-20250219', 200_000, 64_000],
    ['claude-3-5-sonnet-20241022', 200_000, 8_192],
    ['claude-3-haiku-20240307', 200_000, 4_096],
  ])('%s: window %i, largest reply %i', (id, contextWindow, maxOutput) => {
    expect(lookupModel('anthropic', id)).toEqual({ contextWindow, maxOutput });
  });

  it.each([
    ['anthropic.claude-opus-4-1-20250805-v1:0', 200_000, 32_000],
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 200_000, 64_000],
    ['eu.amazon.nova-pro-v1:0', 300_000, 5_000],
    ['amazon.nova-micro-v1:0', 128_000, 5_000],
    ['meta.llama3-3-70b-instruct-v1:0', 128_000, 4_096],
    ['mistral.mistral-large-2407-v1:0', 128_000, 8_192],
    ['deepseek.r1-v1:0', 128_000, 8_192],
  ])('bedrock %s: window %i, largest reply %i', (id, contextWindow, maxOutput) => {
    expect(lookupModel('bedrock', id)).toEqual({ contextWindow, maxOutput });
    expect(catalogDateFor('bedrock', id)).toBe('2026-09-07');
  });

  it('bedrock rows are anchored too: a vendor name somewhere inside another id is not a match', () => {
    expect(lookupModel('bedrock', 'my.custom.anthropic.claude-opus-4-clone')).toBeUndefined();
    expect(lookupModel('bedrock', 'acme-deepseek.wrapper')).toBeUndefined();
    expect(lookupModel('bedrock', 'xmeta.llama4-maverick')).toBeUndefined();
    expect(lookupModel('bedrock', 'claude-opus-4-1')).toBeUndefined();
  });

  it('prefers the more specific row', () => {
    expect(lookupModel('anthropic', 'claude-opus-4-7')?.maxOutput).toBe(128_000);
    expect(lookupModel('anthropic', 'claude-opus-4-1')?.maxOutput).toBe(32_000);
  });

  it('gives nothing for an unknown model, an unknown preset or no preset: never a guess', () => {
    expect(lookupModel('anthropic', 'claude-instant')).toBeUndefined();
    expect(lookupModel('anthropic', 'my-claude-opus-5-clone')).toBeUndefined();
    expect(lookupModel('openai', 'gpt-5')).toBeUndefined();
    expect(lookupModel('ollama', 'claude-opus-5-5')).toBeUndefined();
    expect(lookupModel(undefined, 'claude-opus-5-5')).toBeUndefined();
    expect(lookupModel('constructor', 'claude-opus-5-5')).toBeUndefined();
  });

  it('holds no prices', () => {
    const entry = lookupModel('anthropic', 'claude-opus-5-5') ?? {};
    expect(Object.keys(entry).sort()).toEqual(['contextWindow', 'maxOutput']);
  });
});

describe('sampling recommendations come from the same dated lookup (P-338, X-22)', () => {
  it('a known family on a server the owner runs gets its makers\' values', async () => {
    const { samplingFor } = await import('../../src/providers/catalog');
    expect(samplingFor('ollama', 'qwen3:14b')).toEqual({ temperature: 0.6, topP: 0.95, topK: 20 });
  });

  it('an unknown model, a look-alike name and a hosted service get nothing', async () => {
    const { samplingFor } = await import('../../src/providers/catalog');
    expect(samplingFor('ollama', 'llama3.2')).toBeUndefined();
    expect(samplingFor('ollama', 'my-qwen3-clone')).toBeUndefined();
    expect(samplingFor('openai', 'qwen3:14b')).toBeUndefined();
    expect(samplingFor(undefined, 'qwen3:14b')).toBeUndefined();
  });
});
