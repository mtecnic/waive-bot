import { describe, expect, it } from 'vitest';
import {
  classifyHttpError,
  classifyStreamError,
  classifyThrown,
  isContextOverflow,
  NON_OVERFLOW_PATTERNS,
  OVERFLOW_PATTERNS,
  parseOverflowNumbers,
  parseRetryAfter,
  ProviderFailure,
} from '../../src/providers/errors';

const none = new Headers();
const kind = (status: number, body = ''): string => classifyHttpError(status, body, none).kind;

describe('parseRetryAfter', () => {
  it('reads seconds', () => {
    expect(parseRetryAfter('7')).toBe(7000);
    expect(parseRetryAfter(' 1.5 ')).toBe(1500);
    expect(parseRetryAfter('0')).toBe(0);
  });

  it('reads an HTTP date relative to now', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:00 GMT', now)).toBe(0);
  });

  it('returns undefined for missing or unparseable values', () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter('-5')).toBeUndefined();
  });
});

describe('classifyHttpError', () => {
  it('maps statuses to kinds', () => {
    expect(kind(401)).toBe('auth');
    expect(kind(403)).toBe('auth');
    expect(kind(402)).toBe('billing');
    expect(kind(404)).toBe('model_not_found');
    expect(kind(408)).toBe('timeout');
    expect(kind(504)).toBe('timeout');
    expect(kind(429)).toBe('rate_limit');
    for (const status of [502, 503, 529]) expect(kind(status)).toBe('overloaded');
    // A 500 is the server's own fault, with or without a body.
    expect(kind(500)).toBe('server_error');
    for (const status of [400, 422]) expect(kind(status)).toBe('bad_request');
    // An empty 413 can only be about the size of what was sent.
    expect(kind(413)).toBe('context_overflow');
    expect(kind(413, '   ')).toBe('context_overflow');
    expect(kind(413, '{"error":{"message":"upload rejected"}}')).toBe('bad_request');
    expect(kind(418)).toBe('unknown');
    expect(kind(409)).toBe('unknown');
  });

  it('treats an exhausted quota on 429 as billing', () => {
    const body = JSON.stringify({
      error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' },
    });
    expect(kind(429, body)).toBe('billing');
    expect(kind(429, '{"error":{"message":"Rate limit reached for requests","code":"rate_limit_exceeded"}}')).toBe(
      'rate_limit',
    );
  });

  it('keeps the real OpenAI per-minute rate-limit message as rate_limit despite its billing link', () => {
    const body = JSON.stringify({
      error: {
        message:
          'Rate limit reached for gpt-4o in organization org-abc on tokens per min (TPM): Limit 30000, Used 29500, ' +
          'Requested 900. Please try again in 2s. Visit https://platform.openai.com/account/rate-limits to learn more. ' +
          'You can increase your rate limit by adding a payment method to your account at ' +
          'https://platform.openai.com/account/billing.',
        type: 'tokens',
        param: null,
        code: 'rate_limit_exceeded',
      },
    });
    expect(kind(429, body)).toBe('rate_limit');
    // The same text without the structured code, and inside a stream.
    expect(kind(429, 'Rate limit reached. Add a payment method at https://platform.openai.com/account/billing.')).toBe(
      'rate_limit',
    );
    expect(classifyStreamError(JSON.parse(body)).kind).toBe('rate_limit');
    expect(kind(429, '{"error":{"type":"billing_error","message":"x"}}')).toBe('billing');
    expect(kind(429, 'You are out of credits')).toBe('billing');
  });

  it('treats an empty credit balance reported as 400 as billing', () => {
    const anthropic = {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message:
          'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
      },
    };
    expect(kind(400, JSON.stringify(anthropic))).toBe('billing');
    expect(classifyStreamError(anthropic).kind).toBe('billing');
    // A mention of billing alone is not enough.
    expect(kind(400, '{"error":{"message":"unknown field: billing"}}')).toBe('bad_request');
  });

  it('detects context overflow on 400, 413 and 422 only', () => {
    const bodies = [
      '{"error":{"message":"too big","code":"context_length_exceeded"}}',
      '{"error":{"message":"This model\'s maximum context length is 8192 tokens."}}',
      '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 250000 tokens > 200000 maximum"}}',
      '{"error":{"message":"the request exceeds the available context size, try increasing it"}}',
    ];
    for (const body of bodies) {
      expect(kind(400, body), body).toBe('context_overflow');
      expect(kind(413, body)).toBe('context_overflow');
      expect(kind(422, body)).toBe('context_overflow');
      expect(kind(500, body)).toBe('server_error');
    }
    expect(kind(400, '{"error":{"message":"messages: field required"}}')).toBe('bad_request');
  });

  it('keeps the status, a readable message and Retry-After', () => {
    const error = classifyHttpError(
      429,
      '{"error":{"message":"Slow down","type":"rate_limit_error"}}',
      new Headers({ 'retry-after': '12' }),
    );
    expect(error).toEqual({ kind: 'rate_limit', status: 429, retryAfterMs: 12_000, message: 'HTTP 429: Slow down' });
    expect(classifyHttpError(503, '', none)).toEqual({ kind: 'overloaded', status: 503, message: 'HTTP 503' });
    expect(classifyHttpError(502, '<html>Bad\n gateway</html>', none).message).toBe('HTTP 502: <html>Bad gateway</html>');
    expect(classifyHttpError(500, '{"error":"plain string"}', none).message).toBe('HTTP 500: plain string');
    expect(classifyHttpError(500, 'x'.repeat(5000), none).message.length).toBeLessThan(600);
  });

  it('prefers retry-after-ms when present', () => {
    const error = classifyHttpError(429, '', new Headers({ 'retry-after': '2', 'retry-after-ms': '1500' }));
    expect(error.retryAfterMs).toBe(1500);
  });
});

describe('classifyStreamError', () => {
  it('maps Anthropic and OpenAI error payloads', () => {
    expect(classifyStreamError({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })).toEqual({
      kind: 'overloaded',
      message: 'Overloaded',
    });
    expect(classifyStreamError({ error: { type: 'rate_limit_error', message: 'x' } }).kind).toBe('rate_limit');
    expect(classifyStreamError({ error: { type: 'authentication_error', message: 'x' } }).kind).toBe('auth');
    expect(classifyStreamError({ error: { code: 'insufficient_quota', message: 'x' } }).kind).toBe('billing');
    expect(classifyStreamError({ error: { type: 'invalid_request_error', message: 'prompt is too long' } }).kind).toBe(
      'context_overflow',
    );
    expect(classifyStreamError({ error: { code: 429, message: 'upstream limit' } })).toEqual({
      kind: 'rate_limit',
      status: 429,
      message: 'upstream limit',
    });
    expect(classifyStreamError({ error: 'boom' })).toEqual({ kind: 'unknown', message: 'boom' });
    expect(classifyStreamError({ error: {} }).kind).toBe('unknown');
  });
});

describe('classifyThrown', () => {
  it('classifies transport failures as network', () => {
    const refused = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }),
    });
    const error = classifyThrown(refused);
    expect(error.kind).toBe('network');
    expect(error.message).toContain('ECONNREFUSED');
    expect(classifyThrown(new TypeError('terminated')).kind).toBe('network');
    expect(classifyThrown(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })).kind).toBe('network');
  });

  it('classifies deadlines as timeout', () => {
    expect(classifyThrown(new DOMException('The operation timed out', 'TimeoutError')).kind).toBe('timeout');
    const headers = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    });
    expect(classifyThrown(headers).kind).toBe('timeout');
    expect(classifyThrown(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })).kind).toBe('timeout');
  });

  it('falls back to unknown and unwraps ProviderFailure', () => {
    expect(classifyThrown(new Error('surprise'))).toEqual({ kind: 'unknown', message: 'surprise' });
    expect(classifyThrown('text').kind).toBe('unknown');
    const detail = { kind: 'auth' as const, status: 401, message: 'no' };
    expect(classifyThrown(new ProviderFailure(detail))).toBe(detail);
  });
});

describe('ProviderFailure', () => {
  it('is an Error that is also shaped like a ProviderError', () => {
    const failure = new ProviderFailure({ kind: 'rate_limit', status: 429, retryAfterMs: 1000, message: 'slow down' });
    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).toBe('ProviderFailure');
    expect(failure.message).toBe('slow down');
    expect(failure.kind).toBe('rate_limit');
    expect(failure.status).toBe(429);
    expect(failure.retryAfterMs).toBe(1000);
    expect(failure.detail).toEqual({ kind: 'rate_limit', status: 429, retryAfterMs: 1000, message: 'slow down' });
  });
});

describe('context-overflow patterns as data (P-032)', () => {
  it('covers the wordings of at least 27 kinds of server, each with a sample', () => {
    expect(OVERFLOW_PATTERNS.length).toBeGreaterThanOrEqual(27);
    for (const entry of OVERFLOW_PATTERNS) {
      expect(entry.seenOn.length, entry.sample).toBeGreaterThan(2);
      expect(entry.sample.length).toBeGreaterThan(5);
    }
  });

  it.each(OVERFLOW_PATTERNS.map((entry) => [entry.seenOn, entry.sample, entry.pattern] as const))(
    '%s: "%s"',
    (_seenOn, sample, pattern) => {
      // The sample belongs to its own pattern, and the one predicate agrees on every path.
      expect(pattern.test(sample)).toBe(true);
      expect(isContextOverflow(sample)).toBe(true);
      expect(classifyHttpError(400, JSON.stringify({ error: { message: sample } }), none).kind).toBe('context_overflow');
      expect(classifyHttpError(400, sample, none).kind).toBe('context_overflow');
      expect(classifyStreamError({ error: { message: sample } }).kind).toBe('context_overflow');
      expect(classifyStreamError({ error: { message: sample, type: 'invalid_request_error' } }).kind).toBe('context_overflow');
      // Whatever type the envelope carries: the reference applies the predicate to the message alone.
      for (const type of ['api_error', 'server_error', 'overloaded_error']) {
        expect(classifyStreamError({ error: { message: sample, type } }).kind, type).toBe('context_overflow');
      }
    },
  );

  it('matches whatever the numbers are', () => {
    expect(isContextOverflow("This model's maximum context length is 8192 tokens.")).toBe(true);
    expect(isContextOverflow("This model's maximum context length is 1,048,576 tokens.")).toBe(true);
  });

  it('treats an empty 413 as overflow, on any path that has a status', () => {
    expect(kind(413, '')).toBe('context_overflow');
    expect(classifyStreamError({ error: { message: 'Request Entity Too Large', code: 413 } }).kind).toBe('context_overflow');
  });

  it('does not see overflow in ordinary refusals', () => {
    expect(isContextOverflow('Invalid API key')).toBe(false);
    expect(isContextOverflow('The messages array must not be empty')).toBe(false);
    expect(kind(400, '{"error":{"message":"tools[0].name: string too long"}}')).toBe('bad_request');
  });
});

describe('throttling that mentions tokens is not overflow (P-033)', () => {
  it.each(NON_OVERFLOW_PATTERNS.map((entry) => [entry.seenOn, entry.sample] as const))('%s: "%s"', (_seenOn, sample) => {
    expect(isContextOverflow(sample)).toBe(false);
    expect(classifyHttpError(400, sample, none).kind).not.toBe('context_overflow');
    expect(classifyStreamError({ error: { message: sample } }).kind).not.toBe('context_overflow');
  });

  it('checks the exclusions first: each of these also matches an overflow pattern', () => {
    const both = [
      'ThrottlingException: Too many tokens, please wait before trying again.',
      'Rate limit reached: token limit exceeded for this minute',
      'Too many requests; you sent too many tokens',
    ];
    for (const text of both) {
      expect(OVERFLOW_PATTERNS.some((entry) => entry.pattern.test(text)), text).toBe(true);
      expect(isContextOverflow(text), text).toBe(false);
    }
  });

  it('keeps a 429 whose body talks about tokens a rate limit', () => {
    const body = JSON.stringify({ error: { message: 'Rate limit reached for model: too many tokens per minute. Limit 30000 tokens, context length irrelevant.' } });
    expect(kind(429, body)).toBe('rate_limit');
    expect(classifyStreamError({ error: { message: 'rate limit: too many tokens this minute' } }).kind).toBe('unknown');
  });

  it('does not take a reply cap that is too large for a prompt that is too long', () => {
    const body = JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens for this model' },
    });
    expect(kind(400, body)).toBe('bad_request');
  });
});

describe('the window and prompt size a refusal states (P-034)', () => {
  it.each([
    [
      'vLLM',
      "This model's maximum context length is 65536 tokens. However, you requested 100120 tokens (96120 in the messages, 4000 in the completion). Please reduce the length of the messages or completion.",
      65536,
      96120,
    ],
    ['vLLM with separators', "This model's maximum context length is 1,048,576 tokens.", 1048576, undefined],
    ['Mistral', 'Prompt contains 140000 tokens, too large for model with 131072 maximum context length', 131072, 140000],
    ['Together', "The input (150000 tokens) is longer than the model's context length (131072 tokens).", 131072, 150000],
    [
      'llama.cpp',
      '{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error","n_prompt_tokens":9123,"n_ctx":8192}}',
      8192,
      9123,
    ],
    ['SGLang', 'The input (70123 tokens) is too long: maximum context length is 65536 tokens; 70123 tokens from the input messages.', 65536, 70123],
    ['LM Studio', 'The model has been loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length.', 4096, undefined],
    ['Anthropic, prompt', 'prompt is too long: 213456 tokens > 200000 maximum', 200000, 213456],
    ['Anthropic, prompt plus reply', 'input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again', 200000, 188240],
    ['a server that renders the prompt', 'the rendered prompt has 31 tokens but the context length is only 16 tokens', 16, 31],
  ])('%s', (_name, text, window, prompt) => {
    expect(parseOverflowNumbers(text)).toEqual({
      statedWindow: window,
      ...(prompt !== undefined ? { promptTokens: prompt } : {}),
    });
    const error = classifyHttpError(400, text, none);
    expect(error.kind).toBe('context_overflow');
    expect(error.statedWindow).toBe(window);
    expect(error.promptTokens).toBe(prompt);
  });

  it('reads the numbers from an error inside a stream too', () => {
    const error = classifyStreamError({
      error: { message: 'the request exceeds the available context size', type: 'exceed_context_size_error', n_prompt_tokens: 5000, n_ctx: 4096 },
    });
    expect(error).toMatchObject({ kind: 'context_overflow', statedWindow: 4096, promptTokens: 5000 });
  });

  it('adds no numbers to other kinds of error, or when none is stated', () => {
    expect(classifyHttpError(429, 'maximum context length is 5 tokens', none)).not.toHaveProperty('statedWindow');
    const vague = classifyHttpError(400, 'prompt too long; exceeded max context length', none);
    expect(vague.kind).toBe('context_overflow');
    expect(vague).not.toHaveProperty('statedWindow');
    expect(vague).not.toHaveProperty('promptTokens');
  });
});

describe('load or a fault of the server (a 5xx)', () => {
  const cases: [number, string, string, string | undefined][] = [
    // The owner's server: chat works, a short request with no tools is answered with this.
    [500, '{"error":{"message":"MissingTritonVariant","type":"server_error"}}', 'server_error', 'MissingTritonVariant'],
    [500, 'MissingTritonVariant', 'server_error', 'MissingTritonVariant'],
    [500, '', 'server_error', 'HTTP 500'],
    [500, '{"error":{"name":"MissingTritonVariant","message":""}}', 'server_error', 'MissingTritonVariant'],
    [500, '{"error":{"code":"internal_error"}}', 'server_error', 'internal_error'],
    [500, 'Traceback (most recent call last):\n  File "server.py", line 12\nKeyError: variant', 'server_error', 'Traceback (most recent call last):'],
    [500, '{"error":{"message":"The server is overloaded, please try again later."}}', 'overloaded', undefined],
    [500, '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', 'overloaded', undefined],
    [500, '{"error":{"message":"Too many requests"}}', 'overloaded', undefined],
    [503, '', 'overloaded', undefined],
    [502, '', 'overloaded', undefined],
    [503, 'model is loading', 'overloaded', undefined],
    [503, '{"error":{"message":"Loading model","type":"unavailable_error","code":503}}', 'overloaded', undefined],
    [503, '{"error":{"message":"The engine is currently over capacity."}}', 'overloaded', undefined],
    [503, '{"error":{"message":"Service temporarily unavailable"}}', 'overloaded', undefined],
    // What a proxy says while the server behind it is away is not a structured error.
    [502, '<html><body>Bad Gateway</body></html>', 'overloaded', undefined],
    [503, 'upstream connect error', 'overloaded', undefined],
    [503, '{"error":{"message":"MissingTritonVariant","type":"server_error"}}', 'server_error', 'MissingTritonVariant'],
    [502, '{"error":{"code":"variant_missing","message":"no such variant"}}', 'server_error', 'no such variant'],
    [529, '', 'overloaded', undefined],
    [529, '{"error":{"message":"MissingTritonVariant"}}', 'overloaded', undefined],
  ];

  it.each(cases)('%i %s is %s', (status, body, expected, said) => {
    const error = classifyHttpError(status, body, none);
    expect(error.kind).toBe(expected);
    expect(error.status).toBe(status);
    expect(error.serverSaid).toBe(said);
  });

  it('keeps the name of the fault to one short line', () => {
    const long = classifyHttpError(500, `${'x'.repeat(400)}\nsecond line`, none);
    expect(long.serverSaid).toBe(`${'x'.repeat(120)}...`);
    expect(classifyHttpError(500, '{"error":{"message":"bad\\u0007 \\n thing"}}', none).serverSaid).toBe('bad');
  });

  it('applies the same rule to a status carried inside a stream', () => {
    expect(classifyStreamError({ error: { code: 500, message: 'MissingTritonVariant' } })).toEqual({ kind: 'server_error', status: 500, message: 'MissingTritonVariant', serverSaid: 'MissingTritonVariant' });
    expect(classifyStreamError({ error: { code: 503, message: 'The model is overloaded.' } }).kind).toBe('overloaded');
    // An envelope type alone does not decide: these have always meant "ask again".
    expect(classifyStreamError({ error: { type: 'server_error', message: 'boom' } }).kind).toBe('overloaded');
    expect(classifyStreamError({ error: { type: 'overloaded_error', message: 'Overloaded' } }).kind).toBe('overloaded');
  });
});
