import { describe, expect, it, vi } from 'vitest';
import type { AuditInput } from '../../src/shared/audit';
import type { ProviderError } from '../../src/shared/events';
import { describeFailedCall, failedCallSentence, parseShapeDetail, serverErrorName, serverErrorSentence, shapeDetail, shapeSentence } from '../../src/shared/modelErrors';
import type { RequestShape } from '../../src/shared/modelErrors';
import { reasonText } from '../../src/agent-host/gateway/core/texts';
import { describeEntry, kindLabel, kindSentence } from '../../src/renderer/src/features/activity/describe';
import { describeError, errorWords } from '../../src/renderer/src/features/chat/errorMessages';
import { createLoopHarness, fakeTool } from '../fixtures/loopHarness';

// The loop reads the model's view of a transcript through this function, which is not injected.
vi.mock('../../src/agent-host/context/requestRenderer', async () => {
  const h = await import('../fixtures/loopHarness');
  return { toStoredMessages: h.fakeStoredMessages };
});

const fault: ProviderError = { kind: 'server_error', status: 500, message: 'HTTP 500: MissingTritonVariant', serverSaid: 'MissingTritonVariant' };

describe('what the owner reads when the model server reports a fault', () => {
  it('names the fault in the chat, in simple mode too', () => {
    const sentence = "The model server reported an error: MissingTritonVariant. Trying again is unlikely to help; check the server's log.";
    expect(serverErrorSentence(fault)).toBe(sentence);
    expect(describeError(fault)).toBe(sentence);
    expect(errorWords(fault, true)).toEqual({ headline: sentence, offerSettings: false });
    expect(errorWords(fault, false)).toEqual({ headline: sentence, detail: 'HTTP 500: MissingTritonVariant', offerSettings: false });
  });

  it('still says "overloaded" for load, and only for load', () => {
    expect(describeError({ kind: 'overloaded', status: 503, message: 'HTTP 503' })).toBe('The model server is overloaded. Try again shortly.');
    expect(describeError(fault)).not.toContain('overloaded');
  });

  it('finds a name when the classifier gave none, and keeps it short and on one line', () => {
    expect(serverErrorName({ message: 'HTTP 500: KeyError variant\nTraceback', status: 500 })).toBe('KeyError variant');
    expect(serverErrorName({ message: 'HTTP 500', status: 500 })).toBe('HTTP 500');
    expect(serverErrorName({ message: '' })).toBe('no name given');
    expect(serverErrorName({ message: `HTTP 500: ${'y'.repeat(300)}` })).toBe(`${'y'.repeat(120)}...`);
    expect(serverErrorSentence({ message: 'HTTP 500: It broke.', status: 500 })).toBe("The model server reported an error: It broke. Trying again is unlikely to help; check the server's log.");
  });

  it("does not post the server's own words on a messaging platform", () => {
    const text = reasonText('server_error');
    expect(text).toBe('The model server reported an error. The owner can see the details in the app.');
    expect(reasonText('overloaded')).toBe('The model is busy right now. Try again in a minute.');
  });
});

describe('the shape of a failed request', () => {
  const discord: RequestShape = { promptTokens: 183, messages: 2, tools: 0, platform: 'discord' };

  it('is one plain sentence', () => {
    expect(shapeSentence(discord)).toBe('Request: about 180 tokens in 2 messages, no tools, from Discord.');
    expect(shapeSentence({ promptTokens: 12_345, messages: 1, tools: 1 })).toBe('Request: about 12,300 tokens in 1 message, 1 tool offered, from the app.');
    expect(shapeSentence({ promptTokens: 42, messages: 3, tools: 14, maxOutputTokens: 4096, temperature: 0.7, topP: 0.9, platform: 'telegram' })).toBe(
      'Request: about 42 tokens in 3 messages, 14 tools offered, reply limit 4,096 tokens, temperature 0.7, top_p 0.9, from Telegram.',
    );
  });

  it('follows what went wrong, with the name of a server fault', () => {
    expect(failedCallSentence('server_error', 'MissingTritonVariant', discord)).toBe(
      'The model server reported an error (MissingTritonVariant). Request: about 180 tokens in 2 messages, no tools, from Discord.',
    );
    expect(failedCallSentence('server_error', undefined, discord)).toBe('The model server reported an error. Request: about 180 tokens in 2 messages, no tools, from Discord.');
    // No other kind repeats words a server chose.
    expect(failedCallSentence('overloaded', 'ignored', discord)).toBe('The model server was too busy to answer. Request: about 180 tokens in 2 messages, no tools, from Discord.');
  });

  it('goes into the record as counts and comes back out unchanged', () => {
    const full: RequestShape = { promptTokens: 183, messages: 2, tools: 3, maxOutputTokens: 1024, temperature: 0.2, topP: 0.95, platform: 'slack' };
    const detail = shapeDetail(full, 'Missing Triton Variant: x=1');
    expect(detail).toBe('tokens=183 messages=2 tools=3 max_output=1024 temperature=0.2 top_p=0.95 via=slack error=Missing Triton Variant: x=1');
    expect(parseShapeDetail(detail)).toEqual({ shape: full, name: 'Missing Triton Variant: x=1' });
    expect(parseShapeDetail(shapeDetail({ promptTokens: 5, messages: 1, tools: 0 }))).toEqual({ shape: { promptTokens: 5, messages: 1, tools: 0 } });
    expect(parseShapeDetail('3 tool(s) offered')).toBeNull();
    expect(parseShapeDetail(undefined)).toBeNull();
  });

  it('is what the Activity page shows for the row', () => {
    const entry = { kind: 'model' as const, status: 'server_error', action: 'call', detail: shapeDetail(discord, 'MissingTritonVariant') };
    expect(describeEntry(entry, 'Assistant')).toBe('The model server reported an error (MissingTritonVariant). Request: about 180 tokens in 2 messages, no tools, from Discord.');
    expect(describeFailedCall('timeout', shapeDetail({ promptTokens: 900, messages: 4, tools: 2 }))).toBe('The model server took too long to answer. Request: about 900 tokens in 4 messages, 2 tools offered, from the app.');
    // A row that carries no shape still reads as a sentence.
    expect(describeEntry({ kind: 'model', status: 'server_error' }, undefined)).toBe(`${kindSentence('model')} This time: server error.`);
    expect(kindLabel('model')).toBe('Model');
  });
});

describe('a model the owner had Ollama download, on the Activity page', () => {
  it('is one sentence for each thing that can happen, with the name from the app’s own list', () => {
    const row = (status: string, resource = 'qwen3.5:9b'): string => describeEntry({ kind: 'model', action: 'model-download', status, resource, detail: 'stalled' }, undefined);
    expect(row('started')).toBe('You asked Ollama to download Qwen 3.5 (9B).');
    expect(row('done')).toBe('Ollama finished downloading Qwen 3.5 (9B).');
    expect(row('cancelled')).toBe('The download of Qwen 3.5 (9B) was stopped.');
    expect(row('failed')).toBe('The download of Qwen 3.5 (9B) did not finish.');
    expect(row('failed', 'something:else')).toBe('The download of a model did not finish.');
  });
});

describe('a turn that ends because the model call failed', () => {
  function failing(error: ProviderError, tools = false): { h: ReturnType<typeof createLoopHarness>; rows: AuditInput[]; lines: string[] } {
    const h = createLoopHarness({ script: [{ error }], ...(tools ? { tools: [fakeTool('read_file', 'read')] } : {}) });
    const rows: AuditInput[] = [];
    const lines: string[] = [];
    h.deps.services.audit = { append: (entry) => (rows.push(entry), Promise.resolve()) };
    h.deps.log = (message) => lines.push(message);
    return { h, rows, lines };
  }

  it('writes one row and one log line with the shape and never the content', async () => {
    const { h, rows, lines } = failing(fault);
    const secret = 'the-question-nobody-should-log';
    const result = await h.run({
      runKind: 'gateway',
      sessionId: 'discord-123456789',
      chatOnly: true,
      unattended: true,
      history: [{ role: 'system', content: 'You are a helpful assistant chatting with people in Discord.' }],
      input: { text: secret },
    });
    expect(result.exit).toBe('llm_error');
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ kind: 'model', action: 'call', status: 'server_error', botId: 'assistant', sessionId: 'discord-123456789' });
    const parsed = parseShapeDetail(row.detail);
    expect(parsed?.name).toBe('MissingTritonVariant');
    expect(parsed?.shape).toMatchObject({ messages: h.requests[0]!.req.messages.length, tools: 0, platform: 'discord' });
    expect(parsed?.shape.promptTokens).toBeGreaterThan(0);
    expect(parsed?.shape.maxOutputTokens).toBe(h.requests[0]!.req.maxOutputTokens);
    expect(describeEntry(row, 'Assistant')).toMatch(/^The model server reported an error \(MissingTritonVariant\)\. Request: about \d+ tokens in \d+ messages?, no tools, reply limit [\d,]+ tokens, from Discord\.$/);

    const logged = lines.filter((line) => line.startsWith('model call failed:'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('kind=server_error status=500');
    expect(logged[0]).toContain('via=discord');
    expect(logged[0]).toContain('error=MissingTritonVariant');
    // Counts and names only.
    expect(JSON.stringify(rows) + lines.join('\n')).not.toContain(secret);
    expect(JSON.stringify(rows) + lines.join('\n')).not.toContain('helpful assistant');
  });

  it('says "from the app" and counts the tools for a chat in the window', async () => {
    const { h, rows } = failing({ kind: 'timeout', message: 'Request timed out: x' }, true);
    await h.run();
    expect(rows).toHaveLength(1);
    const parsed = parseShapeDetail(rows[0]!.detail);
    expect(rows[0]!.status).toBe('timeout');
    expect(parsed?.shape.platform).toBeUndefined();
    expect(parsed?.shape.tools).toBe(1);
    expect(parsed?.name).toBeUndefined();
    expect(describeEntry(rows[0]!, 'Assistant')).toContain('1 tool offered');
    expect(describeEntry(rows[0]!, 'Assistant')).toContain('from the app.');
  });

  it('writes nothing when the model answers', async () => {
    const h = createLoopHarness({ script: [{ text: 'Hello.' }] });
    const rows: AuditInput[] = [];
    h.deps.services.audit = { append: (entry) => (rows.push(entry), Promise.resolve()) };
    await h.run();
    expect(rows).toEqual([]);
  });
});
