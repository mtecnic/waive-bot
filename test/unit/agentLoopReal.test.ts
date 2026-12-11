import { describe, expect, it } from 'vitest';
import { renderRequest } from '../../src/agent-host/context/requestRenderer';
import { createCallGuard } from '../../src/agent-host/loop/callGuard';
import { createLoopHarness, fakeTool, TEST_MODEL } from '../fixtures/loopHarness';
import type { HarnessOptions, LoopHarness } from '../fixtures/loopHarness';

/**
 * The loop with the real request renderer and the real stored-message view (agentLoop.test.ts replaces both with
 * stand-ins). Rows whose behaviour only shows through the real ones are proved here.
 */
describe('the loop with the real request renderer', () => {
  it('P-095 with the real request renderer: the second try differs by leaving out the stored reasoning payload', async () => {
    const h = createLoopHarness({
      tools: [fakeTool('read_file', 'read')],
      script: [{ error: { kind: 'bad_request', status: 400, message: 'invalid thinking signature' } }, { text: 'Recovered.' }],
      context: { renderRequest },
    });
    h.records.set('session-1', [
      { kind: 'user', id: 'u0', turnId: 'old', at: 't', content: 'read it' },
      {
        kind: 'assistant',
        id: 'a0',
        turnId: 'old',
        at: 't',
        model: TEST_MODEL,
        content: '',
        finish: 'tool-calls',
        toolCalls: [{ id: 'c0', name: 'read_file', argsText: '{path: a.md}', argsError: 'Unexpected token p' }],
        opaque: { provider: 'p', model: 'm', payload: { signature: 'STALE' } },
      },
      { kind: 'tool', id: 't0', turnId: 'old', at: 't', callId: 'c0', name: 'read_file', ok: false, status: 'invalid_args', modelText: 'FAILED: bad arguments', summary: 'bad' },
      { kind: 'assistant', id: 'a1', turnId: 'old', at: 't', model: TEST_MODEL, content: 'Could not read it.', finish: 'stop' },
    ]);
    const result = await h.run({ input: { text: 'go on' } });
    expect(result).toMatchObject({ exit: 'completed', finalText: 'Recovered.' });
    expect(h.requests).toHaveLength(2);
    const withCalls = (index: number) => h.requests[index]?.req.messages.find((m) => m.toolCalls !== undefined);
    // The real renderer never sends unparsed argument text, on the first request or the second (P-096).
    expect(withCalls(0)?.toolCalls).toEqual([{ id: 'c0', name: 'read_file', args: {} }]);
    expect(withCalls(1)?.toolCalls).toEqual([{ id: 'c0', name: 'read_file', args: {} }]);
    // What the second try changes: the reasoning payload is not replayed.
    expect(withCalls(0)?.reasoning).toEqual({ provider: 'p', model: 'm', payload: { signature: 'STALE' } });
    expect(withCalls(1)?.reasoning).toBeUndefined();
    expect(JSON.stringify(h.requests[1]?.req.messages)).not.toContain('STALE');
  });
});

describe('the loop with the real call guard (P-134, P-135)', () => {
  const pathKeys = { sequenceKeys: (args: { path?: string }) => (args.path === undefined ? [] : [args.path]) };
  const tools = [
    fakeTool('run_command', 'write', { category: 'shell', sequenceKeys: () => ['shell'] }),
    fakeTool('edit_file', 'write', pathKeys),
    fakeTool('write_file', 'write', pathKeys),
    fakeTool('search_files', 'read'),
  ];
  const handlers: HarnessOptions['handlers'] = {
    run_command: () => ({ meta: { exitCode: 1 }, modelText: 'FAILED: 1 test failed' }),
    edit_file: (call) => ({ meta: { written: [`/w/${(call.args as { path: string }).path}`] } }),
    write_file: (call) => ({ meta: { written: [`/w/${(call.args as { path: string }).path}`] } }),
    search_files: () => ({ modelText: 'a.ts:1: q' }),
  };
  const withRealGuard = (options: HarnessOptions): LoopHarness => {
    const h = createLoopHarness({ tools, handlers, ...options });
    h.deps.createGuard = (config, saved) => createCallGuard(config, saved);
    return h;
  };
  const names = (h: LoopHarness): string[] => h.executed.map((entry) => entry.call.name);
  const test = { name: 'run_command', args: { command: 'npm test' } };
  const search = { name: 'search_files', args: { query: 'q' } };

  it('runs a repeated command again when an edit comes before it in the same reply', async () => {
    const h = withRealGuard({
      script: [{ calls: [test] }, { calls: [test] }, { calls: [{ name: 'edit_file', args: { path: 'a.ts', old: 'x', new: 'y' } }, test] }, { text: 'Fixed.' }],
    });
    await h.run();
    expect(names(h)).toEqual(['run_command', 'run_command', 'edit_file', 'run_command']);
    expect(h.recordsOf().filter((record) => record.kind === 'tool').map((record) => (record.kind === 'tool' ? record.status : ''))).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('runs an identical search again when a write comes before it in the same reply, and still skips a plain repeat before any change', async () => {
    const h = withRealGuard({
      script: [{ calls: [search] }, { calls: [search] }, { calls: [{ name: 'write_file', args: { path: 'b.ts', content: 'q' } }, search] }, { text: 'Found.' }],
    });
    await h.run();
    // The plain repeat was answered from the copy above; the search written after the write ran.
    expect(names(h)).toEqual(['search_files', 'write_file', 'search_files']);
  });
});

describe('the owner\'s own files reach the model verbatim (P-172)', () => {
  it('does not redact a file read that holds a value another tool noted earlier in the turn', async () => {
    const secret = 'hunter2-db-password';
    const h = createLoopHarness({
      tools: [fakeTool('db_query', 'read', { category: 'connector' }), fakeTool('read_file', 'read', { contentKind: 'own-file' }), fakeTool('web_fetch', 'read', { contentKind: 'external' })],
      handlers: {
        db_query: (_call, ctx) => {
          ctx.noteSecret(secret);
          return { modelText: `rows from a server whose error echoed ${secret}` };
        },
        read_file: () => ({ modelText: `   1| DB_PASSWORD=${secret}`, preview: `DB_PASSWORD=${secret}` }),
        web_fetch: () => ({ modelText: `a page that prints ${secret}` }),
      },
      script: [{ calls: [{ name: 'db_query', args: {} }] }, { calls: [{ name: 'read_file', args: { path: 'config.env' } }, { name: 'web_fetch', args: { url: 'https://example.com' } }] }, { text: 'Done.' }],
    });
    await h.run();
    const results = h.recordsOf().flatMap((record) => (record.kind === 'tool' ? [record] : []));
    expect(results.map((record) => record.name)).toEqual(['db_query', 'read_file', 'web_fetch']);
    expect(results[0]?.modelText).toBe('rows from a server whose error echoed [redacted]');
    // The read is exactly what is on disk; anything else is still scrubbed.
    expect(results[1]?.modelText).toBe(`   1| DB_PASSWORD=${secret}`);
    expect(results[1]?.preview).toBe(`DB_PASSWORD=${secret}`);
    expect(results[2]?.modelText).toBe('a page that prints [redacted]');
  });
});
