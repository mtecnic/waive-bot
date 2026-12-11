/**
 * Do-not-copy entry X-22 and ledger row P-008: what is known about a model
 * family is looked up by the whole model name in a dated table. A name that
 * merely contains a family's name is on no row and gets the default.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildOpenAiResponsesBody } from '../../src/providers/adapters/openaiResponses';
import { geminiThinkingTraits, isBedrockClaude,
  claudeFamily,
  claudeTraits,
  isOpenAiReasoningModel,
  localBaseName,
  OLLAMA_LEVEL_FAMILIES_CHECKED,
  ollamaThinkTakesLevel,
  OPENAI_REASONING_CHECKED,
  promptOpenedThinkingFamily,
  promptOpensThinking,
  THINKING_FAMILIES_CHECKED,
  TRAITS_CHECKED,
} from '../../src/providers/modelFamilies';
import type { AdapterContext } from '../../src/providers/types';

describe('X-22: the tables are dated', () => {
  it('each carries the day it was last checked', () => {
    for (const day of [THINKING_FAMILIES_CHECKED, OLLAMA_LEVEL_FAMILIES_CHECKED, OPENAI_REASONING_CHECKED, TRAITS_CHECKED]) expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('a name is read without its vendor path, its tag and its file ending', () => {
    expect(localBaseName('deepseek-r1:14b')).toBe('deepseek-r1');
    expect(localBaseName('hf.co/Unsloth/DeepSeek-R1-Distill-Qwen-7B-GGUF:Q4_K_M')).toBe('deepseek-r1-distill-qwen-7b-gguf');
    expect(localBaseName(' QwQ-32B.gguf ')).toBe('qwq-32b');
  });
});

describe('P-008: families whose prompt opens thinking', () => {
  const rows: [string, string | null][] = [
    ['deepseek-r1', 'deepseek-r1'],
    ['deepseek-r1:14b', 'deepseek-r1'],
    ['DeepSeek-R1-Distill-Qwen-7B', 'deepseek-r1'],
    ['deepseek/deepseek-r1-0528-qwen3-8b', 'deepseek-r1'],
    ['deepseek_r1', 'deepseek-r1'],
    ['deepseek-reasoner', 'deepseek-reasoner'],
    ['perplexity/r1-1776', 'r1-1776'],
    ['qwq', 'qwq'],
    ['qwq-32b', 'qwq'],
    ['qwq:32b-preview-q4', 'qwq'],
    ['qwen3-30b-a3b-thinking-2507', 'named-thinking-variant'],
    ['gemini-2.0-flash-thinking-exp', 'named-thinking-variant'],
    // Not on any row: the name only contains a family's name, or is something else entirely.
    ['deepseek-r10', null],
    ['deepseek-r1x-chat', null],
    ['my-deepseek-r1-finetune', null],
    ['notdeepseek-r1', null],
    ['deepseek-chat', null],
    ['deepseek-reasoner-lite', null],
    ['qwqx', null],
    ['aqwq-7b', null],
    ['r1', null],
    ['llama-r1-experimental', null],
    ['r100-coder', null],
    ['overthinking-7b', null],
    ['unthinkingly-fast', null],
    ['thinking', null],
    ['reasoner-pro', null],
    ['qwen3-14b', null],
    ['llama3.1:8b', null],
    ['gpt-4o', null],
    ['', null],
  ];
  it.each(rows)('%s -> %s', (model, family) => {
    expect(promptOpenedThinkingFamily(model)).toBe(family);
    expect(promptOpensThinking(model)).toBe(family !== null);
  });
});

describe('X-22: Ollama families that take an effort level', () => {
  const rows: [string, boolean][] = [
    ['gpt-oss', true],
    ['gpt-oss:20b', true],
    ['gpt-oss-120b', true],
    ['library/gpt-oss:latest', true],
    ['my-gpt-oss-clone', false],
    ['gpt-ossified', false],
    ['llama3.1', false],
  ];
  it.each(rows)('%s -> %s', (model, expected) => {
    expect(ollamaThinkTakesLevel(model)).toBe(expected);
  });
});

describe('X-22: OpenAI models that reason before answering', () => {
  const rows: [string, boolean][] = [
    ['o1', true],
    ['o1-mini', true],
    ['o1-preview', true],
    ['o1-pro', true],
    ['o3', true],
    ['o3-mini', true],
    ['o3-pro-2025-06-10', true],
    ['o3-deep-research', true],
    ['o4-mini', true],
    ['o4-mini-2025-04-16', true],
    ['o4-mini-deep-research', true],
    ['gpt-5', true],
    ['gpt-5-mini', true],
    ['gpt-5-nano', true],
    ['gpt-5-pro', true],
    ['gpt-5-codex', true],
    ['gpt-5.1', true],
    ['gpt-5.1-codex-max', true],
    ['gpt-5-2025-08-07', true],
    ['GPT-5-Mini', true],
    ['openai/gpt-5', true],
    // The unanchored pattern called all of these reasoning models.
    ['gpt-5-chat-latest', false],
    ['gpt-50', false],
    ['gpt-5o', false],
    ['o1x', false],
    ['o2', false],
    ['o9-turbo', false],
    ['o3-mini-high-custom', false],
    ['omni-moderation-latest', false],
    ['gpt-4o', false],
    ['gpt-4.1-mini', false],
    ['my-o3', false],
    ['llama3', false],
    ['', false],
  ];
  it.each(rows)('%s -> %s', (model, expected) => {
    expect(isOpenAiReasoningModel(model)).toBe(expected);
  });

  it('the request follows the table: a reasoning model gets `reasoning` and no sampling, an unknown one the default', () => {
    const ctx = { config: { id: 'oai', compat: {} }, apiKey: 'k' } as unknown as AdapterContext;
    const req = (model: string) => buildOpenAiResponsesBody(ctx, { model, messages: [{ role: 'user', content: 'hi' }], temperature: 0.3 });
    expect(req('gpt-5-mini')).toHaveProperty('reasoning');
    expect(req('gpt-5-mini')).not.toHaveProperty('temperature');
    expect(req('gpt-5-chat-latest')).not.toHaveProperty('reasoning');
    expect(req('gpt-5-chat-latest')).toHaveProperty('temperature', 0.3);
    expect(req('gpt-4.1-mini')).not.toHaveProperty('reasoning');
  });
});

describe('X-22: Anthropic model families', () => {
  const rows: [string, string | null][] = [
    ['claude-fable-5-2', 'fable-mythos-5'],
    ['claude-fable-5', 'fable-mythos-5'],
    ['claude-mythos-5-1', 'fable-mythos-5'],
    ['claude-mythos-preview', 'fable-mythos-5'],
    ['claude-opus-5-5', 'opus-5-5'],
    ['claude-sonnet-5-5', 'sonnet-5-5'],
    ['claude-opus-5', 'generation-5'],
    ['claude-sonnet-5', 'generation-5'],
    ['claude-haiku-5-5', 'generation-5'],
    ['claude-opus-4-8', 'opus-4-7-and-4-8'],
    ['claude-opus-4-7', 'opus-4-7-and-4-8'],
    ['claude-opus-4-6', 'generation-4-6'],
    ['claude-sonnet-4-6', 'generation-4-6'],
    ['claude-opus-4-5', 'opus-4-5'],
    // The ways a platform dresses an id up.
    ['claude-opus-4-5-20251101', 'opus-4-5'],
    ['claude-opus-4-5@20251101', 'opus-4-5'],
    ['anthropic.claude-opus-5-5', 'opus-5-5'],
    ['us.anthropic.claude-fable-5-2', 'fable-mythos-5'],
    ['global.anthropic.claude-opus-4-6-v1:0', 'generation-4-6'],
    ['anthropic/claude-sonnet-5-5', 'sonnet-5-5'],
    ['claude-opus-5-5-fast', 'opus-5-5'],
    ['claude-opus-4-8[1m]', 'opus-4-7-and-4-8'],
    ['CLAUDE-OPUS-5-5', 'opus-5-5'],
    // Well-formed and newer than the table.
    ['claude-opus-6', 'newer-than-table'],
    ['claude-sonnet-12-1', 'newer-than-table'],
    ['claude-opus-5-6', 'newer-than-table'],
    ['claude-fable-6', 'newer-than-table'],
    ['claude-novella-5', 'newer-than-table'],
    // On no row: older models, other servers, and names that only contain a family's name.
    ['claude-haiku-4-5', null],
    ['claude-sonnet-4-5', null],
    ['claude-opus-4-1', null],
    ['claude-3-7-sonnet-20250219', null],
    ['claude-opus-5-5-experimental-finetune', null],
    ['my-claude-opus-5-5', null],
    ['not-claude-opus-5-5-compatible', null],
    ['claude-opus-5-5x', null],
    ['claude-opus-55', 'newer-than-table'],
    ['claude-opus-4-70', null],
    ['evil.claude-opus-5-5', null],
    ['my-local-model', null],
    ['', null],
  ];
  it.each(rows)('%s -> %s', (model, family) => {
    expect(claudeFamily(model)).toBe(family);
  });

  it('a model on no row gets the legacy default, never the nearest row', () => {
    const legacy = { thinking: 'budget', off: 'omit', sampling: true, effort: null, forcedToolChoice: true };
    for (const model of ['my-local-model', 'my-claude-opus-5-5', 'claude-opus-5-5x', 'claude-haiku-4-5', 'claude-3-7-sonnet-20250219']) expect(claudeTraits(model), model).toEqual(legacy);
  });

  it('a generation newer than the table gets the strictest current rules', () => {
    const strictest = { thinking: 'adaptive', off: 'omit', sampling: false, forcedToolChoice: false };
    for (const model of ['claude-opus-6', 'claude-sonnet-12-1', 'claude-opus-5-6']) expect(claudeTraits(model), model).toMatchObject(strictest);
  });

  it('the rows say what they said before they were anchored', () => {
    const all = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect(claudeTraits('claude-fable-5-2')).toEqual({ thinking: 'adaptive', off: 'omit', sampling: false, effort: all, forcedToolChoice: false });
    expect(claudeTraits('claude-opus-5-5')).toEqual({ thinking: 'adaptive', off: 'omit', sampling: false, effort: all, forcedToolChoice: false });
    expect(claudeTraits('claude-sonnet-5-5')).toEqual({ thinking: 'adaptive', off: 'between-tools', sampling: false, effort: all, forcedToolChoice: false });
    expect(claudeTraits('claude-haiku-5-5')).toEqual({ thinking: 'adaptive', off: 'disabled', sampling: false, effort: all, forcedToolChoice: true });
    expect(claudeTraits('claude-opus-4-8')).toEqual({ thinking: 'adaptive', off: 'disabled', sampling: false, effort: all, forcedToolChoice: true });
    expect(claudeTraits('claude-sonnet-4-6')).toEqual({ thinking: 'adaptive', off: 'disabled', sampling: true, effort: ['low', 'medium', 'high', 'max'], forcedToolChoice: true });
    expect(claudeTraits('claude-opus-4-5')).toEqual({ thinking: 'budget', off: 'omit', sampling: true, effort: ['low', 'medium', 'high'], forcedToolChoice: true });
  });
});

describe('X-22: no adapter chooses a rule by a pattern over the model id any more', () => {
  const ADAPTERS = join(__dirname, '..', '..', 'src', 'providers', 'adapters');
  it.each(['openaiChat.ts', 'ollamaChat.ts', 'openaiResponses.ts', 'anthropicMessages.ts', 'googleGenai.ts', 'bedrockConverse.ts'])('%s tests the model id only through the tables', (file) => {
    const source = readFileSync(join(ADAPTERS, file), 'utf8');
    expect(source).not.toMatch(/\.test\(\s*(?:req\.)?model\s*\)/);
    expect(source).not.toMatch(/(?:req\.)?model\.(?:includes|startsWith|endsWith|match|search)\(/);
    expect(source).toContain("from '../modelFamilies'");
  });
});

describe('X-22: the Gemini thinking rows and the Bedrock Claude check cover the whole id', () => {
  it('keeps what the rows said before they were anchored', () => {
    expect(geminiThinkingTraits('gemini-3-pro-preview')).toEqual({ dial: 'level', floor: 'LOW' });
    expect(geminiThinkingTraits('gemini-3.1-pro')).toEqual({ dial: 'level', floor: 'LOW' });
    expect(geminiThinkingTraits('models/gemini-3-flash-preview')).toEqual({ dial: 'level', floor: 'MINIMAL' });
    expect(geminiThinkingTraits('gemini-3.5-flash-lite')).toEqual({ dial: 'level', floor: 'MINIMAL' });
    expect(geminiThinkingTraits('gemma-4-27b-it')).toEqual({ dial: 'level', floor: 'MINIMAL' });
    expect(geminiThinkingTraits('gemini-2.5-pro-preview-06-05')).toEqual({ dial: 'budget', minBudget: 128 });
    expect(geminiThinkingTraits('gemini-2.5-flash')).toEqual({ dial: 'budget' });
  });

  it('a name that merely contains a known one gets the plain budget dial', () => {
    for (const id of ['my-gemini-3-pro-tune', 'not-gemma4', 'xgemini-2.5-pro', 'gemini-30-pro', 'tunedModels/gemini-3-pro-abc', 'gemini-3 pro']) {
      expect(geminiThinkingTraits(id), id).toEqual({ dial: 'budget' });
    }
  });

  it('recognises a Bedrock Claude id with or without a region prefix or profile ARN, and nothing that only mentions claude', () => {
    expect(isBedrockClaude('anthropic.claude-opus-4-1-20250805-v1:0')).toBe(true);
    expect(isBedrockClaude('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(true);
    expect(isBedrockClaude('arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(true);
    for (const id of ['amazon.nova-lite-v1:0', 'acme.claude-like-v1', 'my-claude-clone', 'meta.llama3-claude', 'm']) expect(isBedrockClaude(id), id).toBe(false);
  });
});
