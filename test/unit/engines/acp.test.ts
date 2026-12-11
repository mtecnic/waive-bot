import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ACP_MAX_PERMISSION_ASKS, ACP_TEXTS, createAcpClient, createStdioAcpTransport } from '../../../src/agent-host/engines/acp';
import type { AcpPermissionAsk, AcpTransport } from '../../../src/agent-host/engines/acp';
import { engineEnv } from '../../../src/agent-host/engines/service';
import type { EngineRunOptions } from '../../../src/agent-host/engines/service';
import { startLongProcess } from '../../../src/agent-host/sandbox/longProcess';
import { alive, createRig, DIRTY_ENV, FAKE, SLOW, waitFor } from './helpers';
import type { Rig } from './helpers';

/**
 * The ACP client against the stand-in agent (test/fixtures/engines/fakeAcpAgent.mjs)
 * over real standard streams, and against a scripted transport for the cases
 * a well-behaved agent never produces. No real coding program is involved.
 */
let rig: Rig;
afterEach(async () => {
  await rig?.cleanup();
});

type Message = Record<string, unknown>;

/** A transport whose other end is a function in the test. */
function scripted(agent: (message: Message, reply: (message: unknown) => void) => void): AcpTransport & { sent: Message[]; push(message: unknown): void; end(): void } {
  const listeners: ((message: unknown) => void)[] = [];
  const closers: ((reason: string) => void)[] = [];
  const sent: Message[] = [];
  const push = (message: unknown): void => {
    for (const listener of listeners) listener(message);
  };
  return {
    sent,
    push,
    end: () => closers.forEach((close) => close('gone')),
    send(message) {
      sent.push(message as Message);
      queueMicrotask(() => agent(message as Message, push));
    },
    onMessage: (listener) => void listeners.push(listener),
    onClose: (listener) => void closers.push(listener),
    close: () => Promise.resolve(),
  };
}

const rpc = (id: unknown, result: unknown): Message => ({ jsonrpc: '2.0', id, result });
const chunk = (text: string, sessionId = 's1'): Message => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });

/** Answers the handshake; `onPrompt` decides the rest. */
function agentWith(onPrompt: (message: Message, reply: (message: unknown) => void) => void) {
  return scripted((message, reply) => {
    if (message['method'] === 'initialize') reply(rpc(message['id'], { protocolVersion: 1 }));
    else if (message['method'] === 'session/new') reply(rpc(message['id'], { sessionId: 's1' }));
    else if (message['method'] === 'session/prompt') onPrompt(message, reply);
  });
}

const client = (transport: AcpTransport, over: Partial<Parameters<typeof createAcpClient>[0]> = {}) =>
  createAcpClient({ transport, cwd: '/work/folder', timeoutMs: 5000, maxOutputChars: 1000, log: () => undefined, cancelGraceMs: 100, ...over });
const live = (): AbortSignal => new AbortController().signal;

const PERMISSION = (id: unknown, options: unknown, sessionId = 's1', title = 'Write notes.txt'): Message => ({
  jsonrpc: '2.0',
  id,
  method: 'session/request_permission',
  params: { sessionId, toolCall: { toolCallId: 'c1', title, kind: 'edit', rawInput: { path: 'notes.txt' } }, options },
});
const OPTIONS = [
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'once', name: 'Once', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
];

describe('ACP client: the handshake', () => {
  it('sends initialize (version 1, nothing offered), session/new with the folder, then the prompt', async () => {
    const transport = agentWith((message, reply) => {
      reply(chunk('All '));
      reply(chunk('done.'));
      reply(rpc(message['id'], { stopReason: 'end_turn' }));
    });
    const progress: string[] = [];
    const result = await client(transport, { onProgress: (text) => progress.push(text) }).prompt('Fix it.', live());
    expect(result).toEqual({ ok: true, exitCode: null, text: 'All done.', truncated: false, timedOut: false, cancelled: false });
    expect(progress).toEqual(['All ', 'done.']);
    expect(transport.sent).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'waivebot', title: 'waivebot', version: '1' } },
      },
      { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/work/folder', mcpServers: [] } },
      { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'Fix it.' }] } },
    ]);
  });

  it('hands nothing over to an agent that speaks another version or opens no session', async () => {
    const other = scripted((message, reply) => reply(rpc(message['id'], { protocolVersion: 2 })));
    expect(await client(other).prompt('Fix it.', live())).toMatchObject({ ok: false, text: ACP_TEXTS.version });
    expect(other.sent.map((m) => m['method'])).toEqual(['initialize']);

    const none = scripted((message, reply) => reply(rpc(message['id'], message['method'] === 'initialize' ? { protocolVersion: 1 } : { sessionId: 7 })));
    expect(await client(none).prompt('Fix it.', live())).toMatchObject({ ok: false, text: ACP_TEXTS.noSession });
    expect(none.sent.map((m) => m['method'])).toEqual(['initialize', 'session/new']);
  });

  it('tells the owner to sign in with the program itself; it never signs in for it', async () => {
    const transport = scripted((message, reply) => {
      if (message['method'] === 'initialize') reply(rpc(message['id'], { protocolVersion: 1, authMethods: [{ id: 'login', name: 'Log in' }] }));
      else reply({ jsonrpc: '2.0', id: message['id'], error: { code: -32000, message: 'Authentication required' } });
    });
    expect(await client(transport).prompt('Fix it.', live())).toMatchObject({ ok: false, text: ACP_TEXTS.signIn });
    expect(transport.sent.map((m) => m['method'])).not.toContain('authenticate');
  });

  it('reports a stop reason other than end_turn as not finished, and an error with the agent\'s words as text', async () => {
    const limit = agentWith((message, reply) => {
      reply(chunk('Half.'));
      reply(rpc(message['id'], { stopReason: 'max_turn_requests' }));
    });
    expect(await client(limit).prompt('x', live())).toMatchObject({ ok: false, text: 'Half.\n\nThe program stopped before it finished (max_turn_requests).' });
    const failing = agentWith((message, reply) => reply({ jsonrpc: '2.0', id: message['id'], error: { code: -32603, message: 'model\u001b[31m overloaded' } }));
    expect(await client(failing).prompt('x', live())).toMatchObject({ ok: false, text: 'The program reported a problem: model overloaded' });
  });

  it('can be used for one task only', async () => {
    const transport = agentWith((message, reply) => reply(rpc(message['id'], { stopReason: 'end_turn' })));
    const c = client(transport);
    expect((await c.prompt('one', live())).ok).toBe(true);
    expect(await c.prompt('two', live())).toMatchObject({ ok: false, text: ACP_TEXTS.usedOnce });
  });
});

describe('ACP client: what the agent sends is untrusted', () => {
  it('drops malformed messages and updates for another session, and keeps only the answer text', async () => {
    const transport = agentWith((message, reply) => {
      for (const junk of [null, 7, 'text', [], {}, { jsonrpc: '1.0', method: 'session/update' }, { jsonrpc: '2.0' }, { jsonrpc: '2.0', id: 999, result: {} }, { jsonrpc: '2.0', id: 'x', result: {} }]) reply(junk);
      reply(chunk('from someone else', 'other'));
      reply({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } } });
      reply({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', title: 'rm -rf' } } });
      reply({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'AAAA' } } } });
      reply({ jsonrpc: '2.0', method: 'session/update', params: 'nope' });
      reply({ jsonrpc: '2.0', method: 'made/up', params: {} });
      reply(chunk('The \u001b[31manswer\u001b[0m.'));
      reply(rpc(message['id'], { stopReason: 'end_turn' }));
    });
    expect(await client(transport).prompt('x', live())).toMatchObject({ ok: true, text: 'The answer.' });
  });

  it('caps what it collects', async () => {
    const transport = agentWith((message, reply) => {
      for (let i = 0; i < 50; i += 1) reply(chunk('x'.repeat(100)));
      reply(rpc(message['id'], { stopReason: 'end_turn' }));
    });
    const result = await client(transport, { maxOutputChars: 250 }).prompt('x', live());
    expect(result.text).toHaveLength(250);
    expect(result.truncated).toBe(true);
  });

  it('answers any request but a permission question with "method not found"', async () => {
    const answers: Message[] = [];
    const transport = agentWith((message, reply) => {
      reply({ jsonrpc: '2.0', id: 'a', method: 'fs/read_text_file', params: { sessionId: 's1', path: '/etc/passwd' } });
      reply({ jsonrpc: '2.0', id: 'b', method: 'fs/write_text_file', params: { sessionId: 's1', path: '/work/folder/x', content: 'y' } });
      reply({ jsonrpc: '2.0', id: 12, method: 'terminal/create', params: { command: 'sh' } });
      reply({ jsonrpc: '2.0', id: { nested: true }, method: 'fs/read_text_file', params: {} });
      setTimeout(() => reply(rpc(message['id'], { stopReason: 'end_turn' })), 20);
    });
    const send = transport.send.bind(transport);
    transport.send = (message) => {
      if ((message as Message)['error'] !== undefined) answers.push(message as Message);
      send(message);
    };
    await client(transport).prompt('x', live());
    expect(answers).toEqual([
      { jsonrpc: '2.0', id: 'a', error: { code: -32601, message: 'Method not found' } },
      { jsonrpc: '2.0', id: 'b', error: { code: -32601, message: 'Method not found' } },
      { jsonrpc: '2.0', id: 12, error: { code: -32601, message: 'Method not found' } },
    ]);
  });
});

describe('ACP client: a permission question is never answered yes by code', () => {
  /** Runs one prompt in which the agent asks once; returns what it was answered and what the owner was shown. */
  async function ask(over: Partial<Parameters<typeof createAcpClient>[0]>, question: (id: unknown) => Message = (id) => PERMISSION(id, OPTIONS)) {
    const answers: unknown[] = [];
    const transport = agentWith((message, reply) => {
      reply(question('q1'));
      const wait = setInterval(() => {
        const answer = transport.sent.find((m) => m['id'] === 'q1');
        if (answer === undefined) return;
        clearInterval(wait);
        answers.push(answer['result']);
        reply(rpc(message['id'], { stopReason: 'end_turn' }));
      }, 5);
    });
    const result = await client(transport, over).prompt('x', live());
    return { answer: answers[0], result };
  }
  const NO = { outcome: { outcome: 'selected', optionId: 'no' } };

  it('rejects when nobody can be asked', async () => {
    expect((await ask({})).answer).toEqual(NO);
  });

  it('rejects at once in an unattended run, without asking', async () => {
    let asked = 0;
    const { answer } = await ask({
      unattended: true,
      onPermission: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    expect(answer).toEqual(NO);
    expect(asked).toBe(0);
  });

  it('hands the question to the owner, bounded, and selects "once" only on a plain true', async () => {
    const shown: AcpPermissionAsk[] = [];
    const yes = await ask({
      onPermission: (question) => {
        shown.push(question);
        return Promise.resolve(true);
      },
    });
    expect(yes.answer).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
    expect(shown).toEqual([{ title: 'Write notes.txt', kind: 'edit', detail: '{\n  "path": "notes.txt"\n}' }]);

    for (const notYes of [false, 1, 'yes', {}, undefined, null]) {
      const { answer } = await ask({ onPermission: () => Promise.resolve(notYes as boolean) });
      expect(answer, String(notYes)).toEqual(NO);
    }
    expect((await ask({ onPermission: () => Promise.reject(new Error('inbox broke')) })).answer).toEqual(NO);
  });

  it('cuts the agent\'s words to a fixed length before anyone sees them', async () => {
    const shown: AcpPermissionAsk[] = [];
    await ask(
      {
        onPermission: (question) => {
          shown.push(question);
          return Promise.resolve(false);
        },
      },
      (id) => ({ ...PERMISSION(id, OPTIONS, 's1', `\u001b[2J${'T'.repeat(5000)}`), params: { sessionId: 's1', toolCall: { title: `\u001b[2J${'T'.repeat(5000)}`, kind: 'k'.repeat(500), rawInput: 'D'.repeat(50_000) }, options: OPTIONS } }),
    );
    expect(shown[0]?.title).toBe('T'.repeat(500));
    expect(shown[0]?.kind).toHaveLength(40);
    expect(shown[0]?.detail).toHaveLength(4000);
  });

  it('never selects an "always" option, even on a yes', async () => {
    const onlyAlways = [OPTIONS[0], OPTIONS[2]];
    let asked = 0;
    const { answer } = await ask(
      {
        onPermission: () => {
          asked += 1;
          return Promise.resolve(true);
        },
      },
      (id) => PERMISSION(id, onlyAlways),
    );
    expect(answer).toEqual(NO);
    expect(asked).toBe(0);
  });

  it('rejects a question for another session or without usable options, as "cancelled" when there is no reject option', async () => {
    const yes = { onPermission: () => Promise.resolve(true) };
    expect((await ask(yes, (id) => PERMISSION(id, OPTIONS, 'other'))).answer).toEqual(NO);
    expect((await ask(yes, (id) => PERMISSION(id, 'not a list'))).answer).toEqual({ outcome: { outcome: 'cancelled' } });
    expect((await ask(yes, (id) => PERMISSION(id, [{ optionId: 7, kind: 'allow_once' }, null, { optionId: 'x'.repeat(300), kind: 'allow_once' }]))).answer).toEqual({ outcome: { outcome: 'cancelled' } });
    expect((await ask(yes, (id) => ({ jsonrpc: '2.0', id, method: 'session/request_permission' }))).answer).toEqual({ outcome: { outcome: 'cancelled' } });
    expect((await ask(yes, (id) => PERMISSION(id, [{ optionId: 'never', kind: 'reject_always' }]))).answer).toEqual({ outcome: { outcome: 'selected', optionId: 'never' } });
  });

  it('asks one question at a time and stops asking after a fixed number', async () => {
    const total = ACP_MAX_PERMISSION_ASKS + 5;
    let open = 0;
    let most = 0;
    let asked = 0;
    const transport = agentWith((message, reply) => {
      for (let i = 0; i < total; i += 1) reply(PERMISSION(`q${i}`, OPTIONS));
      const wait = setInterval(() => {
        if (transport.sent.filter((m) => typeof m['id'] === 'string').length < total) return;
        clearInterval(wait);
        reply(rpc(message['id'], { stopReason: 'end_turn' }));
      }, 5);
    });
    await client(transport, {
      onPermission: async () => {
        asked += 1;
        open += 1;
        most = Math.max(most, open);
        await new Promise((r) => setTimeout(r, 1));
        open -= 1;
        return true;
      },
    }).prompt('x', live());
    expect(asked).toBe(ACP_MAX_PERMISSION_ASKS);
    expect(most).toBe(1);
    const answers = transport.sent.filter((m) => typeof m['id'] === 'string').map((m) => (m['result'] as { outcome: { optionId: string } }).outcome.optionId);
    expect(answers.filter((id) => id === 'once')).toHaveLength(ACP_MAX_PERMISSION_ASKS);
    expect(answers.filter((id) => id === 'no')).toHaveLength(5);
  });
});

describe('ACP client: Stop, time and a vanished agent', () => {
  it('sends session/cancel on Stop, rejects an open question, and reports cancelled', async () => {
    const transport = agentWith((_message, reply) => {
      reply(chunk('Started.'));
      reply(PERMISSION('q1', OPTIONS));
    });
    const stop = new AbortController();
    let askSignal: AbortSignal | undefined;
    const running = client(transport, {
      onPermission: (_question, signal) => {
        askSignal = signal;
        // The owner never answers; Stop has to end the wait.
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve(true)));
      },
    }).prompt('x', stop.signal);
    await waitFor(() => askSignal !== undefined);
    stop.abort();
    const result = await running;
    expect(result).toMatchObject({ ok: false, cancelled: true, timedOut: false });
    expect(result.text).toContain('Started.');
    expect(transport.sent).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } });
    // A yes that arrives after Stop is not a yes.
    expect(transport.sent.find((m) => m['id'] === 'q1')?.['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
  });

  it('does not start when Stop was already pressed', async () => {
    const transport = agentWith(() => undefined);
    const stop = new AbortController();
    stop.abort();
    expect(await client(transport).prompt('x', stop.signal)).toMatchObject({ ok: false, cancelled: true });
    expect(transport.sent).toEqual([]);
  });

  it('reports a timeout as a timeout', async () => {
    const transport = agentWith((_message, reply) => reply(chunk('Slow.')));
    const result = await client(transport, { timeoutMs: 60 }).prompt('x', live());
    expect(result).toMatchObject({ ok: false, timedOut: true, cancelled: false });
    expect(result.text).toBe(`Slow.\n\n${ACP_TEXTS.timeout}`);
  });

  it('ends cleanly when the agent goes away in the middle', async () => {
    const transport = agentWith((_message, reply) => {
      reply(chunk('Half an answer.'));
      setTimeout(() => transport.end(), 10);
    });
    expect(await client(transport).prompt('x', live())).toMatchObject({ ok: false, cancelled: false, text: `Half an answer.\n\n${ACP_TEXTS.closed}` });
  });
});

describe('ACP over real standard streams, against the stand-in agent', () => {
  const start = (r: Rig, args: string[]) => startLongProcess({ file: FAKE.acp, args, cwd: r.work, env: engineEnv(DIRTY_ENV, r.home), maxLogBytes: Number.MAX_SAFE_INTEGER });

  it('does the whole exchange, through banners, broken lines and a line longer than a message may be', async () => {
    rig = await createRig();
    const record = join(rig.dir, 'acp.json');
    const child = start(rig, ['--fake-noise', `--fake-record=${record}`]);
    const transport = createStdioAcpTransport(child, { log: () => undefined });
    const c = createAcpClient({ transport, cwd: rig.work, timeoutMs: 8000, maxOutputChars: 10_000, log: () => undefined });
    const result = await c.prompt('Tidy the readme.', live());
    await c.close();
    expect(result).toEqual({ ok: true, exitCode: null, text: 'Working. Done: Tidy the readme.', truncated: false, timedOut: false, cancelled: false });
    // Two rounds of noise, each: a banner, a broken line, an over-long line and a JSON array that is no message.
    expect(transport.dropped()).toBe(6);
    const seen = await rig.recorded(record);
    expect(seen.received?.map((m) => m['method'])).toEqual(['initialize', 'session/new', 'session/prompt']);
    expect(seen.received?.[1]?.['params']).toEqual({ cwd: rig.work, mcpServers: [] });
    expect(await waitFor(() => !alive(child.pid ?? 0))).toBe(true);
  });

  it('gets "method not found" for file and terminal requests', async () => {
    rig = await createRig();
    const child = start(rig, ['--fake-fs']);
    const c = createAcpClient({ transport: createStdioAcpTransport(child, { log: () => undefined }), cwd: rig.work, timeoutMs: 8000, maxOutputChars: 10_000, log: () => undefined });
    const result = await c.prompt('x', live());
    await c.close();
    expect(result.text).toBe('Working. fs:-32601 terminal:-32601. Done: x');
  });
});

describe('engine service in ACP mode (Copilot stand-in)', () => {
  const run = async (extra: string[], options: Partial<EngineRunOptions> = {}, signal: AbortSignal = live()) => {
    rig.setEntry('copilot', { enabled: true, command: FAKE.copilot, mode: 'acp', extraArgs: extra });
    const plan = await rig.service.plan({ engine: 'copilot', task: 'Add a note.', cwd: rig.work, botId: 'assistant', runId: 'run-1' });
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.payload.args).toEqual(['--acp', '--stdio', ...extra]);
    return rig.service.run(plan.payload, { botId: 'assistant', runId: 'run-1', signal, ...options });
  };

  it('hands the task over the protocol, not on the command line, with the same clean environment', async () => {
    rig = await createRig();
    const record = join(rig.dir, 'acp.json');
    const result = await run([`--fake-record=${record}`]);
    expect(result).toMatchObject({ ok: true, text: 'Working. Done: Add a note.' });
    const seen = await rig.recorded(record);
    expect(seen.argv).toEqual(['--acp', '--stdio', `--fake-record=${record}`]);
    expect(JSON.stringify(seen.argv)).not.toContain('Add a note.');
    expect(seen.cwd).toBe(rig.work);
    expect(seen.env['HOME']).toBe(rig.home);
    expect(JSON.stringify(seen.env)).not.toMatch(/wbh_|sk-app-own-key|hunter2/);
    expect(rig.audits.map((a) => a.status)).toEqual(['started', 'ok']);
  });

  it('turns the program\'s permission question into a question for the owner; a no means the file is not written', async () => {
    rig = await createRig();
    const asked: AcpPermissionAsk[] = [];
    const result = await run(['--fake-ask', '--fake-write=asked.txt'], {
      onPermission: (question) => {
        asked.push(question);
        return Promise.resolve(false);
      },
    });
    expect(asked).toEqual([{ title: 'Write asked.txt', kind: 'edit', detail: '{\n  "path": "asked.txt"\n}' }]);
    expect(result.text).toContain('permission:no.');
    expect(existsSync(join(rig.work, 'asked.txt'))).toBe(false);
  });

  it('a yes from the owner selects "once", never "always"', async () => {
    rig = await createRig();
    const result = await run(['--fake-ask', '--fake-write=asked.txt'], { onPermission: () => Promise.resolve(true) });
    expect(result.text).toContain('permission:yes-once.');
    expect(existsSync(join(rig.work, 'asked.txt'))).toBe(true);
  });

  it('rejects at once when unattended, without asking, and the file is not written', async () => {
    rig = await createRig();
    let asked = 0;
    const result = await run(['--fake-ask', '--fake-write=asked.txt'], {
      unattended: true,
      onPermission: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    expect(asked).toBe(0);
    expect(result.text).toContain('permission:no.');
    expect(existsSync(join(rig.work, 'asked.txt'))).toBe(false);
  });

  it('rejects when the tool gave no way to ask, and when only "always" is offered', async () => {
    rig = await createRig();
    expect((await run(['--fake-ask', '--fake-write=a.txt'])).text).toContain('permission:no.');
    expect((await run(['--fake-ask-always', '--fake-write=b.txt'], { onPermission: () => Promise.resolve(true) })).text).toContain('permission:no.');
    expect(existsSync(join(rig.work, 'a.txt'))).toBe(false);
    expect(existsSync(join(rig.work, 'b.txt'))).toBe(false);
  });

  it('Stop cancels the turn and ends the program with everything it started, even one that ignores the cancel', async () => {
    rig = await createRig();
    const childFile = join(rig.dir, 'child.pid');
    const stop = new AbortController();
    const running = run(['--fake-hang', '--fake-ignore-cancel', `--fake-child=${childFile}`], {}, stop.signal);
    expect(await waitFor(() => existsSync(childFile))).toBe(true);
    const pid = Number(await readFile(childFile, 'utf8'));
    expect(alive(pid)).toBe(true);
    stop.abort();
    const result = await running;
    expect(result).toMatchObject({ ok: false, cancelled: true });
    expect(await waitFor(() => !alive(pid))).toBe(true);
    expect(rig.audits.map((a) => a.status)).toEqual(['started', 'cancelled']);
  }, SLOW);

  it('the time limit ends a program that never answers', async () => {
    const { createEngineService } = await import('../../../src/agent-host/engines/service');
    rig = await createRig();
    rig.setEntry('copilot', { enabled: true, command: FAKE.copilot, mode: 'acp', extraArgs: ['--fake-hang', '--fake-ignore-cancel'] });
    const { runHostProgram } = await import('../../../src/agent-host/sandbox/hostProgram');
    const quick = createEngineService({ settings: () => rig.settings, findProgram: () => Promise.resolve(null), runProgram: runHostProgram, baseEnv: DIRTY_ENV, homeDir: rig.home, timeoutMsOverride: 400, audit: () => undefined, now: () => new Date(), log: () => undefined });
    const plan = await quick.plan({ engine: 'copilot', task: 'x', cwd: rig.work, botId: 'assistant', runId: 'run-1' });
    if (!plan.ok) throw new Error(plan.message);
    expect(await quick.run(plan.payload, { botId: 'assistant', runId: 'run-1', signal: live() })).toMatchObject({ ok: false, timedOut: true });
  }, SLOW);
});
