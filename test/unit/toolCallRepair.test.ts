import { beforeEach, describe, expect, it } from 'vitest';
import {
  countRepair,
  createCallTagFilter,
  promoteTextCalls,
  repairCounts,
  repairJsonArgs,
  resetRepairCounts,
  splitCutToolCall,
} from '../../src/agent-host/loop/toolCallRepair';

const KNOWN = ['calculate', 'read_file', 'write_file', 'list_dir'];
const argsOf = (text: string, known = KNOWN): [string, unknown][] | null =>
  promoteTextCalls(text, known)?.calls.map((call) => [call.name, call.args]) ?? null;

beforeEach(() => resetRepairCounts());

describe('P-327 promotion formats, in order', () => {
  it('reads <tool_call> JSON blocks and removes them from the text', () => {
    const out = promoteTextCalls('Reading it.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "a.py"}}\n</tool_call>', KNOWN);
    expect(out?.cleanedText).toBe('Reading it.');
    expect(out?.calls.map((c) => [c.name, c.args])).toEqual([['read_file', { path: 'a.py' }]]);
    expect(out?.calls[0]?.argsText).toBe('{"path":"a.py"}');
  });

  it('reads <function=name><parameter=…> blocks', () => {
    const out = promoteTextCalls('<function=write_file><parameter=path>a.md</parameter><parameter=content>hi\nthere</parameter></function>', KNOWN);
    expect(out?.cleanedText).toBe('');
    expect(out?.calls.map((c) => [c.name, c.args])).toEqual([['write_file', { path: 'a.md', content: 'hi\nthere' }]]);
  });

  it('reads a fenced JSON object only when it has nothing but call keys', () => {
    expect(argsOf('I will do it:\n```json\n{"name": "calculate", "arguments": {"expression": "1+1"}}\n```')).toEqual([['calculate', { expression: '1+1' }]]);
    // An example of data in a fence is not a call.
    expect(argsOf('```json\n{"name": "calculate", "description": "adds", "arguments": {}}\n```')).toBeNull();
  });

  it('reads a whole reply that is a call written as JSON: bare, [TOOL_CALLS] array, <|python_tag|>', () => {
    expect(promoteTextCalls('{"name": "calculate", "arguments": {"expression": "6*7"}}', KNOWN)?.cleanedText).toBe('');
    expect(argsOf('{"name": "calculate", "arguments": {"expression": "6*7"}}')).toEqual([['calculate', { expression: '6*7' }]]);
    // Arguments as a JSON string, surrounding white space.
    expect(argsOf('\n {"name": "read_file", "arguments": "{\\"path\\": \\"a.md\\"}", "id": "x"}\n')).toEqual([['read_file', { path: 'a.md' }]]);
    expect(
      argsOf('[TOOL_CALLS][{"name": "calculate", "arguments": {"expression": "1+1"}}, {"name": "read_file", "arguments": {"path": "b.md"}}]'),
    ).toEqual([
      ['calculate', { expression: '1+1' }],
      ['read_file', { path: 'b.md' }],
    ]);
    expect(argsOf('<|python_tag|>{"name": "calculate", "parameters": {"expression": "2*3"}}<|eom_id|>')).toEqual([['calculate', { expression: '2*3' }]]);
    expect(argsOf('[TOOL_CALLS][{"name": "list_dir", "arguments": "{\\"path\\": \\".\\"}"}]')).toEqual([['list_dir', { path: '.' }]]);
    // The tag formats still work after a marker.
    expect(argsOf('<|python_tag|><tool_call>{"name": "calculate", "arguments": {"expression": "3"}}</tool_call>')).toEqual([['calculate', { expression: '3' }]]);
  });

  it('leaves JSON that is data, and prose, alone', () => {
    const keep = [
      '{"name": "Alice", "arguments": {"age": 3}}',
      '{"name": "calculate", "description": "a tool", "arguments": {}}',
      '{"name": "calculate"}',
      '[{"name": "calculate", "arguments": {}}, {"name": "Bob", "arguments": {}}]',
      '[]',
      '[1, 2, 3]',
      '{"results": [{"name": "calculate", "arguments": {}}]}',
      '{"name": "calculate", "arguments": {}} and then some text',
      '[Note] this answer starts with a bracket.',
      'Use <tool_call> tags to call tools.',
      '<tool_call>{"arguments": {}}</tool_call>',
      'plain answer',
    ];
    for (const text of keep) expect(promoteTextCalls(text, KNOWN), text).toBeNull();
  });
});

describe('P-328 promotion rules', () => {
  it('takes at most five calls', () => {
    const many = JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ name: 'calculate', arguments: { expression: `${i}` } })));
    expect(promoteTextCalls(many, KNOWN)?.calls).toHaveLength(5);
  });

  it('is all or nothing: one item that is malformed or names a tool not offered leaves the text untouched', () => {
    const good = '<tool_call>{"name": "calculate", "arguments": {"expression": "1"}}</tool_call>';
    expect(promoteTextCalls(`${good}<tool_call>{"name": "delete_everything", "arguments": {}}</tool_call>`, KNOWN)).toBeNull();
    expect(promoteTextCalls(`${good}<tool_call>{"name": "calculate", "arguments": "{not json"}</tool_call>`, KNOWN)).toBeNull();
    // The same text is fine once only the good call is there.
    expect(promoteTextCalls(good, KNOWN)?.calls).toHaveLength(1);
    // A tool that exists but was not offered in this run is the same as an unknown one.
    expect(promoteTextCalls(good, ['read_file'])).toBeNull();
    expect(promoteTextCalls(good, [])).toBeNull();
  });

  it('gives every promoted call an id that never repeats', () => {
    const body = '<tool_call>{"name": "calculate", "arguments": {}}</tool_call>';
    const ids = new Set(Array.from({ length: 5 }, () => promoteTextCalls(body, KNOWN)?.calls[0]?.id));
    expect(ids.size).toBe(5);
  });
});

describe('P-331 JSON repair, X-42 no closing repairs', () => {
  it.each([
    ['{"a": 1,}', { a: 1 }],
    ['{"a": [1, 2,],}', { a: [1, 2] }],
    ['```json\n{"a": 1}\n```', { a: 1 }],
    ['{"content": "line one\nline two\tend"}', { content: 'line one\nline two\tend' }],
    ['{"a": "a comma, } in a string"}', { a: 'a comma, } in a string' }],
    ['{"a": "x" "b": 2 "c": true "d": [1] "e": "y"}', { a: 'x', b: 2, c: true, d: [1], e: 'y' }],
  ])('repairs %j', (raw, expected) => {
    expect(repairJsonArgs(raw, { truncated: false })).toEqual({ ok: true, value: expected });
  });

  it('leaves valid JSON untouched and unwraps arguments encoded twice', () => {
    expect(repairJsonArgs('{"a": "x\\ny"}', { truncated: false })).toEqual({ ok: true, value: { a: 'x\ny' } });
    expect(repairJsonArgs('"{\\"path\\": \\"a.md\\"}"', { truncated: false })).toEqual({ ok: true, value: { path: 'a.md' } });
  });

  it('never closes an open string or bracket, so a cut-off payload stays an error', () => {
    expect(repairJsonArgs('{"content": "half a fi', { truncated: false })).toEqual({ ok: false });
    expect(repairJsonArgs('{"path": "a.md", "content": "x"', { truncated: false })).toEqual({ ok: false });
    expect(repairJsonArgs('{"items": [1, 2', { truncated: false })).toEqual({ ok: false });
    expect(repairJsonArgs('', { truncated: false })).toEqual({ ok: false });
  });

  it('never touches a call flagged truncated, even when its text would parse', () => {
    expect(repairJsonArgs('{"a": 1}', { truncated: true })).toEqual({ ok: false });
    expect(repairJsonArgs('{"a": 1,}', { truncated: true })).toEqual({ ok: false });
  });
});

describe('P-330 a reply cut inside a text-form call', () => {
  const known = ['write_file', 'calculate'];
  it('keeps the text before the unfinished call', () => {
    expect(splitCutToolCall('Writing it.\n<tool_call>\n{"name": "write_file", "arguments": {"content": "# Re', known)).toEqual({
      before: 'Writing it.\n',
      cut: true,
      name: 'write_file',
    });
    const done = '<tool_call>{"name": "calculate", "arguments": {"expression": "1"}}</tool_call>\n';
    expect(splitCutToolCall(`${done}<tool_call>{"name": "write_file", "arguments": {"pa`, known)).toEqual({ before: done, cut: true, name: 'write_file' });
    expect(splitCutToolCall('<function=write_file><parameter=path>a.md</parameter><parameter=content>lo', known)).toEqual({
      before: '',
      cut: true,
      name: 'write_file',
    });
    expect(splitCutToolCall('[TOOL_CALLS][{"name": "write_file", "arguments": {"path": "a', known)).toMatchObject({ before: '', cut: true, name: 'write_file' });
    expect(splitCutToolCall('<|python_tag|>{"name": "calculate", "parameters": {', known)).toMatchObject({ before: '', cut: true });
    expect(splitCutToolCall('```json\n{"name": "write_file", "arguments": {', known)).toMatchObject({ before: '', cut: true });
    expect(splitCutToolCall('<tool_call>{"na', known)).toEqual({ before: '', cut: true });
  });

  it('is not cut when the call is whole after all, or the text is an ordinary answer', () => {
    for (const text of [
      '<tool_call>{"name": "calculate", "arguments": {"expression": "1"}}',
      '{"name": "calculate", "arguments": {"expression": "1"}}',
      '```json\n{"name": "calculate", "arguments": {"expression": "1"}}\n```',
      'Here is the report you asked for. It covers',
      '<tool_call>{"name": "calculate", "arguments": {}}</tool_call> and the essay goes on and o',
      '<function=calculate><parameter=expression>1</parameter></function> then text',
      '{"name": "Alice", "age": 3, "bio": "a long',
      '',
    ]) {
      expect(splitCutToolCall(text, known), text).toEqual({ before: text, cut: false });
    }
  });
});

describe('P-329 holding call tags back while streaming', () => {
  const stream = (chunks: string[]): { shown: string; held: string } => {
    const filter = createCallTagFilter();
    let shown = '';
    for (const chunk of chunks) shown += filter.push(chunk);
    return { shown, held: filter.flush() };
  };

  it('passes ordinary text through at once', () => {
    expect(stream(['Hello ', 'there, 2 < 3 and a <b> tag.'])).toEqual({ shown: 'Hello there, 2 < 3 and a <b> tag.', held: '' });
  });

  it('never shows a call block, even when the tag arrives in pieces', () => {
    const out = stream(['Reading it.\n<to', 'ol_ca', 'll>{"name": "read_file", "argu', 'ments": {}}</tool_', 'call> Done.']);
    expect(out.shown).toBe('Reading it.\n Done.');
    expect(out.held).toBe('<tool_call>{"name": "read_file", "arguments": {}}</tool_call>');
  });

  it('holds a possible tag start only until it is clear it is not one', () => {
    const filter = createCallTagFilter();
    expect(filter.push('a <tool')).toBe('a ');
    expect(filter.push('box> b')).toBe('<toolbox> b');
  });

  it('holds everything after a marker that has no closing tag, and an unfinished block', () => {
    expect(stream(['[TOOL_CALLS][{"name": "x"}]'])).toEqual({ shown: '', held: '[TOOL_CALLS][{"name": "x"}]' });
    expect(stream(['Text <function=write_file><parameter=path>a'])).toEqual({ shown: 'Text ', held: '<function=write_file><parameter=path>a' });
  });
});

describe('P-332 repairs and promotions are counted', () => {
  it('counts totals, and per model when the loop reports one', () => {
    promoteTextCalls('<tool_call>{"name": "calculate", "arguments": {}}</tool_call>', KNOWN);
    repairJsonArgs('{"a": 1,}', { truncated: false });
    countRepair('local/qwen', 'promoted', 2);
    countRepair('local/qwen', 'promoted');
    countRepair('local/qwen', 'cut-call');
    expect(repairCounts()).toMatchObject({ promoted: 1, repaired: 1, 'local/qwen promoted': 3, 'local/qwen cut-call': 1 });
  });
});
