import { describe, expect, it } from 'vitest';
import { alreadyLearned, applyLearned, learnFromError, mergeLearned, sentKeysOf } from '../../src/providers/compatLearning';
import type { ProviderError } from '../../src/shared/events';

const refusal = (message: string, status = 400): ProviderError => ({ kind: 'bad_request', status, message: `HTTP ${String(status)}: ${message}` });
const body = {
  model: 'm',
  messages: [],
  stream: true,
  stream_options: { include_usage: true },
  max_tokens: 100,
  temperature: 0.2,
  top_p: 0.9,
  top_k: 40,
  min_p: 0.05,
  tool_choice: 'auto',
  parallel_tool_calls: true,
  reasoning_effort: 'low',
  think: 'low',
  chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'low' },
};
const sent = sentKeysOf(body);
const learn = (message: string, modelId = 'some-model', status = 400): ReturnType<typeof learnFromError> =>
  learnFromError(refusal(message, status), { modelId, sentKeys: sent });

describe('learning from a refusal (P-019)', () => {
  it('lists template variables as keys of their own', () => {
    expect(sent).toContain('chat_template_kwargs');
    expect(sent).toContain('chat_template_kwargs.enable_thinking');
    expect(sent).toContain('chat_template_kwargs.reasoning_effort');
  });

  it.each([
    ['Unknown field: chat_template_kwargs', { drop: ['chat_template_kwargs'] }],
    ["Unsupported parameter: 'reasoning_effort' is not supported with this model.", { drop: ['reasoning_effort'] }],
    ['stream_options is not allowed', { drop: ['stream_options'] }],
    ['Extra inputs are not permitted: include_usage', { drop: ['stream_options'] }],
    ['top_k is not supported', { drop: ['top_k'] }],
    ['Unrecognized request argument supplied: min_p', { drop: ['min_p'] }],
    ['top_p must be 1 for this model', { drop: ['top_p'] }],
    ["Unsupported value: 'temperature' does not support 0.2 with this model.", { drop: ['temperature'] }],
    ['tool_choice is not supported by this endpoint', { drop: ['tool_choice'] }],
    ['parallel_tool_calls is not supported', { drop: ['parallel_tool_calls'] }],
    ['this model does not support think', { drop: ['think'] }],
  ])('%s', (message, expected) => {
    expect(learn(message)).toEqual(expected);
    expect(learn(message, 'some-model', 422)).toEqual(expected);
  });

  it('switches the spelling of the reply cap instead of dropping it', () => {
    const message = "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.";
    expect(learn(message)).toEqual({ drop: [], maxTokensField: 'max_completion_tokens' });
    expect(
      learnFromError(refusal('Unknown parameter: max_completion_tokens'), { modelId: 'm', sentKeys: ['model', 'max_completion_tokens'] }),
    ).toEqual({ drop: [], maxTokensField: 'max_tokens' });
  });

  it('learns that an older server wants think as true or false (P-023, table entry only)', () => {
    expect(learn('json: cannot unmarshal string into Go struct field ChatRequest.think of type bool')).toEqual({ drop: [], thinkBoolean: true });
  });

  it('learns nothing from other statuses, other kinds, or a field that was not sent', () => {
    expect(learnFromError({ kind: 'overloaded', status: 500, message: 'temperature sensor failed' }, { modelId: 'm', sentKeys: sent })).toBeNull();
    expect(learnFromError({ kind: 'bad_request', message: 'temperature is not supported' }, { modelId: 'm', sentKeys: sent })).toBeNull();
    expect(learnFromError({ kind: 'context_overflow', status: 400, message: 'too long; lower temperature?' }, { modelId: 'm', sentKeys: sent })).toBeNull();
    expect(learnFromError(refusal('temperature is not supported'), { modelId: 'm', sentKeys: ['model', 'messages'] })).toBeNull();
    expect(learn('the messages array must not be empty')).toBeNull();
  });
});

describe('the model name teaches nothing (P-020)', () => {
  it.each([
    'phi4-mini-reasoning_effort',
    'my-temperature-test',
    'org/top_p-tuned',
    'top_k',
    'think',
    'tool_choice-v2',
    'stream_options',
    'chat_template_kwargs-7b',
    'max_tokens',
    'min_p',
    'parallel_tool_calls',
  ])('a model called %s refused for another reason teaches nothing', (modelId) => {
    expect(learn(`The model \`${modelId}\` does not support tools.`, modelId)).toBeNull();
    expect(learn(`model ${modelId.toUpperCase()} is not available: unsupported`, modelId)).toBeNull();
  });

  it('also ignores the short name when the id is a path', () => {
    expect(learn('model `top_p-tuned` does not support tools', 'org/top_p-tuned')).toBeNull();
  });

  it('still learns when the refusal names both the model and a field', () => {
    expect(learn('phi4-mini-reasoning does not support temperature', 'phi4-mini-reasoning')).toEqual({ drop: ['temperature'] });
  });

  it('does not match a field name inside a longer word', () => {
    expect(learn('invalid value for max_temperature_delta')).toBeNull();
    expect(learn('rethink your request')).toBeNull();
  });
});

describe('order of the checks (P-021)', () => {
  it('treats "temperature and top_p cannot both be set" as a top_p problem', () => {
    expect(learn('temperature and top_p cannot both be specified for this model')).toEqual({ drop: ['top_p'] });
    expect(learn('`top_p` and `temperature` cannot both be set')).toEqual({ drop: ['top_p'] });
  });

  it('falls through to temperature when top_p was not sent', () => {
    expect(
      learnFromError(refusal('temperature and top_p cannot both be set'), { modelId: 'm', sentKeys: ['model', 'temperature'] }),
    ).toEqual({ drop: ['temperature'] });
  });

  it('looks at template variables before the top-level effort field', () => {
    expect(learn('chat_template_kwargs: unexpected key reasoning_effort')).toEqual({ drop: ['chat_template_kwargs'] });
    expect(
      learnFromError(refusal('reasoning_effort is not a valid template variable'), {
        modelId: 'm',
        sentKeys: ['model', 'chat_template_kwargs', 'chat_template_kwargs.reasoning_effort'],
      }),
    ).toEqual({ drop: ['chat_template_kwargs.reasoning_effort'] });
  });
});

describe('applying what was learned', () => {
  it('returns the body untouched when nothing was learned', () => {
    expect(applyLearned(body, undefined)).toBe(body);
  });

  it('removes dropped fields, including one template variable, without changing the original', () => {
    const out = applyLearned(body, { drop: ['top_k', 'stream_options', 'chat_template_kwargs.reasoning_effort'] });
    expect(out).not.toHaveProperty('top_k');
    expect(out).not.toHaveProperty('stream_options');
    expect(out['chat_template_kwargs']).toEqual({ enable_thinking: false });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false, reasoning_effort: 'low' });
    expect(body.top_k).toBe(40);
    // Dropping the last variable drops the container too.
    expect(applyLearned({ chat_template_kwargs: { reasoning_effort: 'low' } }, { drop: ['chat_template_kwargs.reasoning_effort'] })).toEqual({});
  });

  it('renames the reply cap and turns think into a boolean', () => {
    expect(applyLearned({ max_tokens: 9 }, { drop: [], maxTokensField: 'max_completion_tokens' })).toEqual({ max_completion_tokens: 9 });
    expect(applyLearned({ max_completion_tokens: 9 }, { drop: [], maxTokensField: 'max_tokens' })).toEqual({ max_tokens: 9 });
    expect(applyLearned({ think: 'high' }, { drop: [], thinkBoolean: true })).toEqual({ think: true });
    expect(applyLearned({ think: 'none' }, { drop: [], thinkBoolean: true })).toEqual({ think: false });
  });

  it('makes a lesson unlearnable twice: the field is no longer sent', () => {
    const lesson = learn('top_k is not supported');
    expect(lesson).not.toBeNull();
    const next = applyLearned(body, lesson ?? undefined);
    expect(learnFromError(refusal('top_k is not supported'), { modelId: 'm', sentKeys: sentKeysOf(next) })).toBeNull();
  });

  it('knows what it already knows', () => {
    expect(alreadyLearned(undefined, { drop: ['top_k'] })).toBe(false);
    expect(alreadyLearned({ drop: ['top_k'] }, { drop: ['top_k'] })).toBe(true);
    expect(alreadyLearned({ drop: ['top_k'] }, { drop: ['min_p'] })).toBe(false);
    expect(alreadyLearned({ drop: [] }, { drop: [], maxTokensField: 'max_tokens' })).toBe(false);
    expect(alreadyLearned(mergeLearned({ drop: ['a'] }, { drop: [], thinkBoolean: true }), { drop: ['a'], thinkBoolean: true })).toBe(true);
  });
});
