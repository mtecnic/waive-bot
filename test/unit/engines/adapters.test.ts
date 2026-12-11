import { describe, expect, it } from 'vitest';
import { ENGINE_ADAPTERS, plainText } from '../../../src/agent-host/engines/adapters';
import { EngineId, FORBIDDEN_ENGINE_FLAGS, isForbiddenEngineFlag } from '../../../src/shared/engines';

/**
 * The command lines and the readers, on output shapes written down from each
 * maker's public documentation. None of this was recorded from a real
 * program; the shapes are the documented ones.
 */
const lines = (...events: unknown[]): string => events.map((event) => JSON.stringify(event)).join('\n') + '\n';

describe('engine adapters: command lines', () => {
  it('knows exactly the three programs and nothing else', () => {
    expect(Object.keys(ENGINE_ADAPTERS).sort()).toEqual([...EngineId.options].sort());
    expect(ENGINE_ADAPTERS['claude-code'].programNames).toEqual(['claude']);
    expect(ENGINE_ADAPTERS.codex.programNames).toEqual(['codex']);
    expect(ENGINE_ADAPTERS.copilot.programNames).toEqual(['copilot']);
    for (const id of EngineId.options) expect(ENGINE_ADAPTERS[id].versionArgs).toEqual(['--version']);
  });

  it('builds the documented headless arguments', () => {
    expect(ENGINE_ADAPTERS['claude-code'].headlessArgs('Fix it.')).toEqual(['-p', 'Fix it.', '--output-format', 'stream-json', '--verbose']);
    expect(ENGINE_ADAPTERS.codex.headlessArgs('Fix it.')).toEqual(['exec', '--json', 'Fix it.']);
    expect(ENGINE_ADAPTERS.copilot.headlessArgs('Fix it.')).toEqual(['-p', 'Fix it.']);
  });

  it('puts the owner\'s extra options where they cannot displace the task', () => {
    expect(ENGINE_ADAPTERS['claude-code'].headless('T', ['--model', 'x']).args).toEqual(['-p', 'T', '--output-format', 'stream-json', '--verbose', '--model', 'x']);
    expect(ENGINE_ADAPTERS.codex.headless('T', ['--model', 'x']).args).toEqual(['exec', '--json', '--model', 'x', 'T']);
    expect(ENGINE_ADAPTERS.copilot.headless('T', ['--model', 'x']).args).toEqual(['-p', 'T', '--model', 'x']);
  });

  it('never builds a command line with an option that switches off the program\'s own checks', () => {
    for (const id of EngineId.options) {
      const adapter = ENGINE_ADAPTERS[id];
      const built = [...adapter.headless('TASK', []).args, ...(adapter.acp?.([]).args ?? [])].filter((arg) => arg !== 'TASK');
      for (const arg of built) expect(isForbiddenEngineFlag(arg), `${id}: ${arg}`).toBe(false);
      for (const flag of FORBIDDEN_ENGINE_FLAGS) expect(built, `${id}: ${flag}`).not.toContain(flag);
    }
  });

  it('offers ACP only where the maker\'s own program has it', () => {
    expect(ENGINE_ADAPTERS['claude-code'].acpArgs).toBeNull();
    expect(ENGINE_ADAPTERS['claude-code'].acp).toBeUndefined();
    expect(ENGINE_ADAPTERS['claude-code'].modes).toEqual(['headless']);
    expect(ENGINE_ADAPTERS.codex.acpArgs).toBeNull();
    expect(ENGINE_ADAPTERS.copilot.acpArgs).toEqual(['--acp', '--stdio']);
    expect(ENGINE_ADAPTERS.copilot.acp?.(['--model', 'x']).args).toEqual(['--acp', '--stdio', '--model', 'x']);
    expect(ENGINE_ADAPTERS.copilot.modes).toEqual(['headless', 'acp']);
  });
});

describe('engine adapters: reading Claude Code stream-json', () => {
  const read = ENGINE_ADAPTERS['claude-code'].readOutput;

  it('takes the answer and the cost from the last result line', () => {
    const out = read(
      lines(
        { type: 'system', subtype: 'init', session_id: 's' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Read', input: {} }] } },
        { type: 'result', subtype: 'success', is_error: false, result: 'an earlier result', total_cost_usd: 1 },
        { type: 'result', subtype: 'success', is_error: false, result: 'Fixed the test.', total_cost_usd: 0.0421, num_turns: 3 },
      ),
    );
    expect(out).toEqual({ text: 'Fixed the test.', costNote: 'The program reports about $0.04, 3 steps for this run.' });
  });

  it('reports a failed result as failed, with what it said', () => {
    expect(read(lines({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 1 }))).toMatchObject({ failed: true, text: 'The program ended without an answer (error_max_turns).' });
    expect(read(lines({ type: 'result', subtype: 'success', is_error: true, result: 'Not signed in' }))).toMatchObject({ failed: true, text: 'Not signed in' });
  });

  it('falls back to the last thing it said when no result line came (stopped early)', () => {
    const out = read(lines({ type: 'assistant', message: { content: [{ type: 'text', text: 'First.' }] } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'Second.' }] } }));
    expect(out).toEqual({ text: 'Second.' });
  });

  it('tolerates noise, broken lines and shapes it does not know', () => {
    expect(read('warning: something\n{"type":"result","subtype":"success","result":"ok"}\n{broken\n')).toEqual({ text: 'ok' });
    expect(read('Error: not logged in\n')).toEqual({ text: 'Error: not logged in' });
    expect(read('')).toEqual({ text: '' });
    expect(read(lines({ type: 'result', result: 42, total_cost_usd: 'free', num_turns: -1 }))).toEqual({ text: '' });
    expect(read(lines([1, 2], 'text', null, { type: 'result', subtype: 'success', result: 'fine' }))).toEqual({ text: 'fine' });
  });

  it('strips terminal escape sequences and control characters from the answer', () => {
    const out = read(lines({ type: 'result', subtype: 'success', result: '\u001b[2J\u001b[31mred\u001b[0m \u0007bell\u0000 \u001b]0;title\u0007done' }));
    expect(out.text).toBe('red bell done');
  });

  it('gives a short progress line for what it says, and nothing for the rest', () => {
    const progress = ENGINE_ADAPTERS['claude-code'].progress;
    expect(progress(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading\nthe files' }] } }))).toBe('Reading the files');
    expect(progress(JSON.stringify({ type: 'system', subtype: 'init' }))).toBeNull();
    expect(progress('not json')).toBeNull();
    expect(progress(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(5000) }] } }))?.length).toBe(300);
  });
});

describe('engine adapters: reading Codex JSON events', () => {
  const read = ENGINE_ADAPTERS.codex.readOutput;

  it('joins what the agent said and reports the turn\'s usage', () => {
    const out = read(
      lines(
        { type: 'thread.started', thread_id: 't' },
        { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'secret thinking' } },
        { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'ls', aggregated_output: 'a\nb' } },
        { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'I looked.' } },
        { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'Fixed it.' } },
        { type: 'turn.completed', usage: { input_tokens: 24_763, cached_input_tokens: 24_448, output_tokens: 122 } },
      ),
    );
    expect(out).toEqual({ text: 'I looked.\n\nFixed it.', costNote: 'The program reports 24,763 tokens read and 122 written for this run.' });
  });

  it('reports an error event or a failed turn as failed', () => {
    expect(read(lines({ type: 'thread.started' }, { type: 'error', message: 'stream disconnected' }))).toEqual({ text: 'stream disconnected', failed: true });
    expect(read(lines({ type: 'turn.failed', error: { message: 'usage limit reached' } }))).toEqual({ text: 'usage limit reached', failed: true });
    expect(read(lines({ type: 'item.completed', item: { type: 'agent_message', text: 'Partly done.' } }, { type: 'turn.failed', error: {} }))).toEqual({ text: 'Partly done.', failed: true });
  });

  it('reads the older wrapped shape, and plain text when nothing is JSON', () => {
    expect(read(lines({ id: '0', msg: { type: 'agent_message', message: 'Old shape.' } }))).toEqual({ text: 'Old shape.' });
    expect(read('error: unexpected argument\n')).toEqual({ text: 'error: unexpected argument' });
    expect(read(lines({ type: 'turn.completed', usage: 'none' }))).toEqual({ text: '' });
  });
});

describe('engine adapters: reading Copilot text', () => {
  it('is the text, without colour codes', () => {
    expect(ENGINE_ADAPTERS.copilot.readOutput('\u001b[32m●\u001b[0m Done: the change\r\n\r\n')).toEqual({ text: '● Done: the change' });
    expect(ENGINE_ADAPTERS.copilot.progress('  \u001b[1mworking\u001b[0m  ')).toBe('working');
    expect(ENGINE_ADAPTERS.copilot.progress('   ')).toBeNull();
  });
});

describe('plainText', () => {
  it('keeps tabs and newlines and drops the rest of the control range', () => {
    expect(plainText('a\tb\r\nc\rd\u0008\u009b')).toBe('a\tb\nc\nd');
  });
});
