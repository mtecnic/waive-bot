import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CHARS_PER_TOKEN,
  createTokenCounter,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolsTokens,
  IMAGE_TOKENS,
  MAX_UNDERCOUNT_SHARE,
  MESSAGE_OVERHEAD_TOKENS,
  scaleUp,
} from '../../src/providers/tokens';
import type { AdapterContext } from '../../src/providers/types';
import type { ChatMessage, ToolDefinition } from '../../src/shared/events';
import { startMockRoutes } from '../fixtures/mockRuntimes';
import { loadTokenCountFixtures, parseTokenCountFixture } from '../fixtures/tokenCounts/loader';

const NATIVE = join(__dirname, '..', 'fixtures', 'native', 'anthropic');

describe('the one token estimator (P-041, X-36)', () => {
  it('counts about 3 characters a token for Latin text, rounding up', () => {
    expect(CHARS_PER_TOKEN).toBe(3);
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('a')).toBe(1);
    expect(estimateTextTokens('abc')).toBe(1);
    expect(estimateTextTokens('abcd')).toBe(2);
    expect(estimateTextTokens('x'.repeat(3000))).toBe(1000);
  });

  it('counts one token for each Chinese, Japanese or Korean character', () => {
    expect(estimateTextTokens('你好世界')).toBe(4);
    expect(estimateTextTokens('こんにちは')).toBe(5);
    expect(estimateTextTokens('안녕하세요')).toBe(5);
    // Mixed: the wide characters one each, the rest at three to a token.
    expect(estimateTextTokens('abcdef你好')).toBe(4);
    // At three characters a token the same text would be a quarter of that: a server that
    // drops old messages silently would lose the user's task while the estimate said there was room.
    const chinese = '请帮我总结这份文件的主要内容并列出三个要点。'.repeat(20);
    expect(estimateTextTokens(chinese)).toBe(chinese.length);
  });

  it('prices an image at a fixed cost, never by the length of its base64 text', () => {
    const tiny: ChatMessage = { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }] };
    const huge: ChatMessage = { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'A'.repeat(4_000_000) }] };
    expect(IMAGE_TOKENS).toBe(1600);
    expect(estimateMessageTokens([tiny])).toBe(IMAGE_TOKENS + MESSAGE_OVERHEAD_TOKENS);
    expect(estimateMessageTokens([huge])).toBe(estimateMessageTokens([tiny]));
    const withText: ChatMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'what is this?' },
        { type: 'image', mediaType: 'image/jpeg', data: 'BBBB' },
      ],
    };
    expect(estimateMessageTokens([withText])).toBe(IMAGE_TOKENS + MESSAGE_OVERHEAD_TOKENS + 5);
  });

  it('counts tool calls an assistant made, and a per-message overhead', () => {
    expect(estimateMessageTokens([])).toBe(0);
    expect(estimateMessageTokens([{ role: 'user', content: '' }])).toBe(MESSAGE_OVERHEAD_TOKENS);
    const plain = estimateMessageTokens([{ role: 'assistant', content: 'ok' }]);
    const withCall = estimateMessageTokens([
      { role: 'assistant', content: 'ok', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'notes/today.md' } }] },
    ]);
    expect(withCall).toBeGreaterThan(plain + 8);
  });

  it('scales up to a larger server count and never down to a smaller one', () => {
    expect(scaleUp(1000, 1400)).toBe(1400);
    // A server count can leave out cached tokens, so a smaller one proves nothing.
    expect(scaleUp(1000, 600)).toBe(1000);
  });

  it('does not undercount a recorded request for which the service stated its own count', () => {
    // The one recorded pair without tool definitions (those add a hidden instruction block the service counts too).
    const request = JSON.parse(readFileSync(join(NATIVE, 'streams-text.request.json'), 'utf8')) as {
      system: { text: string }[];
      messages: { role: 'user'; content: { text: string }[] }[];
    };
    const recorded = /"input_tokens":(\d+)/.exec(readFileSync(join(NATIVE, 'streams-text.sse'), 'utf8'));
    const serverCount = Number(recorded?.[1]);
    expect(serverCount).toBe(18);
    const messages: ChatMessage[] = [
      { role: 'system', content: request.system.map((b) => b.text).join('\n') },
      ...request.messages.map((m): ChatMessage => ({ role: m.role, content: m.content.map((b) => b.text).join('\n') })),
    ];
    const estimate = estimateMessageTokens(messages);
    expect(estimate).toBeGreaterThanOrEqual(serverCount);
    // Pessimistic, but not wildly so.
    expect(estimate).toBeLessThanOrEqual(serverCount * 2);
  });

  it('stays at or above common rules of thumb for prose and for code', () => {
    // English prose runs about four characters a token and code about three; the estimator must not sit below either.
    const prose = 'The quarterly report is due on Friday, and the figures for the northern region are still missing. '.repeat(10);
    expect(estimateTextTokens(prose)).toBeGreaterThanOrEqual(Math.ceil(prose.length / 4));
    const code = 'for (let i = 0; i < items.length; i++) {\n  total += items[i].price * items[i].qty;\n}\n'.repeat(10);
    expect(estimateTextTokens(code)).toBeGreaterThanOrEqual(Math.ceil(code.length / 3));
  });
});

describe('script-aware estimating (X-36)', () => {
  const tokens = estimateTextTokens;
  const perChar = (text: string): number => tokens(text) / text.length;

  it('is never a word count and never length / 4', () => {
    const prose = 'The quarterly report is due on Friday and the figures for the northern region are still missing '.repeat(20);
    expect(tokens(prose)).toBeGreaterThan(prose.split(/\s+/).length);
    expect(tokens(prose)).toBeGreaterThan(Math.ceil(prose.length / 4));
  });

  it('counts code and data more densely than prose of the same length', () => {
    const prose = 'the total for each item is its price times how many of it there are and that is all '.repeat(12);
    const code = 'for (let i = 0; i < items.length; i++) {\n  total += items[i].price * items[i].qty;\n}\n'.repeat(12).slice(0, prose.length);
    const json = '{"id":10432,"qty":3,"price":19.99,"tags":["a","b"],"ok":true},'.repeat(20).slice(0, prose.length);
    expect(code.length).toBe(prose.length);
    expect(tokens(code)).toBeGreaterThan(tokens(prose) * 1.1);
    expect(tokens(json)).toBeGreaterThan(tokens(code));
    // Still within reason: not more than a token for every two characters.
    expect(tokens(json)).toBeLessThanOrEqual(Math.ceil(json.length / 2));
  });

  const scripts: { name: string; text: string; least: number; most: number }[] = [
    { name: 'English letters and spaces', text: 'the quick brown fox jumps over the lazy dog', least: 1 / 3, most: 0.35 },
    { name: 'digits', text: '31415926535897932384626433832795', least: 0.5, most: 0.5 },
    { name: 'punctuation', text: '{}[]();:,.<>!=+-*/&|^%$#@~', least: 0.5, most: 0.55 },
    { name: 'accented Latin', text: 'éèêëàâäôöûüçñáíóúãõ', least: 0.5, most: 0.55 },
    { name: 'Cyrillic', text: 'Привет как дела сегодня', least: 0.4, most: 0.55 },
    { name: 'Greek', text: 'Καλημέρα κόσμε', least: 0.4, most: 0.55 },
    { name: 'Arabic', text: 'مرحبا بالعالم', least: 0.4, most: 0.55 },
    { name: 'Hebrew', text: 'שלום עולם', least: 0.4, most: 0.55 },
    { name: 'Devanagari', text: 'नमस्ते दुनिया', least: 0.4, most: 0.55 },
    { name: 'Thai', text: 'สวัสดีชาวโลก', least: 0.5, most: 0.55 },
    { name: 'Chinese', text: '请帮我总结这份文件的主要内容', least: 1, most: 1 },
    { name: 'Japanese kana and kanji', text: 'この書類の要点をまとめてください', least: 1, most: 1 },
    { name: 'Korean', text: '이문서의요점을정리해주세요', least: 1, most: 1 },
    { name: 'full-width forms', text: 'ＡＢＣ１２３！？', least: 1, most: 1 },
    { name: 'CJK punctuation', text: '「」、。・〜', least: 1, most: 1 },
    // Outside the basic plane a character is two code units, and costs two tokens.
    { name: 'emoji', text: '😀🎉🚀👍', least: 1, most: 1 },
    { name: 'rare ideographs', text: '𠀋𡈽𡌛𡑮', least: 1, most: 1 },
  ];
  it.each(scripts)('$name: between $least and $most tokens a code unit', ({ text, least, most }) => {
    expect(perChar(text)).toBeGreaterThanOrEqual(least - 1e-9);
    // Rounding up adds at most one token to the whole text.
    expect(tokens(text)).toBeLessThanOrEqual(Math.ceil(text.length * most) + 1);
  });

  it('adds up a mixed text by its parts', () => {
    // Six letters at three to a token, two ideographs at one each.
    expect(tokens('abcdef你好')).toBe(4);
    // Six letters (2), four punctuation marks and digits (2), three ideographs (3).
    expect(tokens('abcdef{1};你好吗')).toBe(7);
  });

  it('never returns less for a longer text', () => {
    const sample = 'Summe: 42,50 € für 3 Stück – 请确认。 let x = [1, 2];\n';
    let last = 0;
    for (let n = 0; n <= sample.length; n += 1) {
      const now = tokens(sample.slice(0, n));
      expect(now).toBeGreaterThanOrEqual(last);
      last = now;
    }
  });
});

describe('recorded server counts (X-36)', () => {
  const fixtures = loadTokenCountFixtures();
  const estimateOf = (fixture: (typeof fixtures)[number]): number => (fixture.counts === 'text' ? estimateTextTokens(fixture.text) : estimateMessageTokens(fixture.messages));

  it('the margin is set, and small', () => {
    expect(MAX_UNDERCOUNT_SHARE).toBeGreaterThan(0);
    expect(MAX_UNDERCOUNT_SHARE).toBeLessThanOrEqual(0.1);
  });

  it('there is at least the one real recording, and every file says where its count came from', () => {
    expect(fixtures.map((fixture) => fixture.id)).toContain('latin-prose');
    for (const fixture of fixtures) expect(fixture.source.kind, fixture.id).toBe('recorded');
  });

  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))('%s: the estimate is not below the server\'s count by more than the margin', (_id, fixture) => {
    const estimate = estimateOf(fixture);
    expect(estimate).toBeGreaterThanOrEqual(Math.floor(fixture.serverTokens * (1 - MAX_UNDERCOUNT_SHARE)));
    // Pessimistic, but not wildly so: an estimate three times the truth would summarise far too early.
    expect(estimate).toBeLessThanOrEqual(fixture.serverTokens * 3);
  });

  it('the Latin recording is the one in the recorded traffic, not a retyped number', () => {
    const latin = fixtures.find((fixture) => fixture.id === 'latin-prose');
    const recorded = /"input_tokens":(\d+)/.exec(readFileSync(join(NATIVE, 'streams-text.sse'), 'utf8'));
    expect(latin?.serverTokens).toBe(Number(recorded?.[1]));
    const request = JSON.parse(readFileSync(join(NATIVE, 'streams-text.request.json'), 'utf8')) as { model: string; system: { text: string }[]; messages: { content: { text: string }[] }[] };
    expect(latin?.source.model).toBe(request.model);
    expect(latin?.counts === 'messages' ? latin.messages.map((message) => message.content) : []).toEqual([request.system[0]?.text, request.messages[0]?.content[0]?.text]);
  });

  // No server was reachable where this was built. These stay outstanding until someone records them: see
  // test/fixtures/tokenCounts/README.md. A made-up count would be worse than none.
  const have = new Set(fixtures.map((fixture) => fixture.script));
  if (!have.has('cjk')) it.todo('a recording for Chinese, Japanese or Korean text, taken on a real server');
  if (!have.has('code')) it.todo('a recording for code, taken on a real server');

  describe('the loader refuses what is not a recording', () => {
    const good = { id: 'sample', script: 'cjk', source: { kind: 'recorded', service: 'a server', model: 'm', recordedOn: '2027-01-15', how: 'usage.input_tokens' }, counts: 'text', text: '你好', serverTokens: 2 };
    const parse = (value: unknown, name = 'sample.json') => parseTokenCountFixture(name, JSON.stringify(value));

    it('accepts the documented shape', () => {
      expect(parse(good)).toMatchObject({ id: 'sample', serverTokens: 2 });
    });

    const bad: [string, unknown][] = [
      ['no source', { ...good, source: undefined }],
      ['a source that is an estimate', { ...good, source: { ...good.source, kind: 'estimated' } }],
      ['a source with no date', { ...good, source: { ...good.source, recordedOn: undefined } }],
      ['no count', { ...good, serverTokens: undefined }],
      ['a count of zero', { ...good, serverTokens: 0 }],
      ['no text', { ...good, text: '' }],
      ['an unknown script', { ...good, script: 'klingon' }],
      ['an extra field', { ...good, note: 'roughly' }],
    ];
    it.each(bad)('%s', (_name, value) => {
      expect(() => parse(value)).toThrow(/sample\.json/);
    });

    it('a file whose name is not its id, and a file that is not JSON', () => {
      expect(() => parse(good, 'other.json')).toThrow(/id must be the file/);
      expect(() => parseTokenCountFixture('sample.json', '{')).toThrow(/not JSON/);
    });
  });
});

describe('tool schema cost', () => {
  const tools: ToolDefinition[] = [
    { name: 'read_file', description: 'Reads a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  ];

  it('is zero without tools and grows with the schema text', () => {
    expect(estimateToolsTokens([])).toBe(0);
    const one = estimateToolsTokens(tools);
    expect(one).toBe(estimateTextTokens(JSON.stringify(tools)));
    expect(estimateToolsTokens([...tools, { name: 'b', description: 'x'.repeat(300), parameters: {} }])).toBeGreaterThan(one + 100);
  });

  it('is answered from a cache keyed by the serialised payload (P-244)', () => {
    let serialised = 0;
    const spied: ToolDefinition = {
      name: 'spy',
      description: 'd',
      parameters: {
        toJSON() {
          serialised += 1;
          return { type: 'object' };
        },
      } as unknown as Record<string, unknown>,
    };
    const first = estimateToolsTokens([spied]);
    expect(serialised).toBe(1);
    // An equal payload in a new array: serialised once more to find the key, never counted again.
    expect(estimateToolsTokens([{ ...spied }])).toBe(first);
    expect(estimateToolsTokens([spied])).toBe(first);
    // Many other tool sets do not grow the cache without bound or break earlier answers.
    for (let i = 0; i < 100; i++) estimateToolsTokens([{ name: `t${String(i)}`, description: '', parameters: {} }]);
    expect(estimateToolsTokens([spied])).toBe(first);
  });
});

describe('exact counting where the server offers it (P-244)', () => {
  const ctxFor = (rootUrl: string, over: Partial<AdapterContext['config']> = {}): AdapterContext => ({
    config: { id: 'srv', label: 'Server', adapter: 'openai-chat', baseUrl: `${rootUrl}/v1`, auth: 'none', local: true, compat: {}, enabled: true, extraKeyIds: [], ...over },
    apiKey: null,
  });
  const signal = new AbortController().signal;

  it('reads a count field, or the length of a token list', async () => {
    const counting = await startMockRoutes({ 'POST /tokenize': { body: { count: 42, max_model_len: 65536, tokens: [1, 2] } } });
    const listing = await startMockRoutes({ 'POST /tokenize': { body: { tokens: [5, 6, 7] } } });
    try {
      expect(await createTokenCounter(ctxFor(counting.rootUrl)).count('hello there', signal)).toBe(42);
      expect(counting.posted[0]).toMatchObject({ prompt: 'hello there', content: 'hello there' });
      expect(await createTokenCounter(ctxFor(listing.rootUrl)).count('hello', signal)).toBe(3);
    } finally {
      await counting.close();
      await listing.close();
    }
  });

  it.each([404, 405, 501])('remembers that a server has no tokenizer route after one %i', async (status) => {
    const server = await startMockRoutes({ 'POST /tokenize': { status, body: { error: 'no' } } });
    try {
      const counter = createTokenCounter(ctxFor(server.rootUrl));
      expect(await counter.count('a', signal)).toBeUndefined();
      expect(await counter.count('b', signal)).toBeUndefined();
      expect(await counter.count('c', signal)).toBeUndefined();
      expect(server.calls).toEqual(['POST /tokenize']);
    } finally {
      await server.close();
    }
  });

  it('asks again after a failure that may pass', async () => {
    const server = await startMockRoutes({ 'POST /tokenize': { status: 500, body: 'busy' } });
    try {
      const counter = createTokenCounter(ctxFor(server.rootUrl));
      expect(await counter.count('a', signal)).toBeUndefined();
      expect(await counter.count('b', signal)).toBeUndefined();
      expect(server.calls).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('never asks a hosted provider or the other protocol', async () => {
    const server = await startMockRoutes({ 'POST /tokenize': { body: { count: 1 } } });
    try {
      expect(await createTokenCounter(ctxFor(server.rootUrl, { local: false })).count('a', signal)).toBeUndefined();
      expect(await createTokenCounter(ctxFor(server.rootUrl, { adapter: 'anthropic-messages' })).count('a', signal)).toBeUndefined();
      expect(server.calls).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
