import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAgentHost } from '../../src/agent-host/index';
import type { AgentHost } from '../../src/agent-host/index';
import type { ClientPort, ParentPortLike } from '../../src/agent-host/mainLink';
import type { ChatHostMessage } from '../../src/shared/ipc';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer } from '../fixtures/mockLlmServer';
import { removeTempDirAsync } from '../fixtures/platform';
import { WAIT_MS } from '../fixtures/waits';

function testPolicy(root: string): unknown {
  return {
    botId: 'assistant',
    workspaceRoot: join(root, 'workspace'),
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(root, 'scratch'),
    stateDir: join(root, 'state'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 2_000_000, maxStderrBytes: 512_000 },
    preset: 'ask',
  };
}

class FakeParent implements ParentPortLike {
  sent: unknown[] = [];
  private listener: ((event: { data: unknown; ports: ClientPort[] }) => void) | null = null;
  on(_event: 'message', listener: (event: { data: unknown; ports: ClientPort[] }) => void): void {
    this.listener = listener;
  }
  /** Where the default bot may work; set by the test once its temporary folder exists. */
  workspace: string | null = null;
  /** Off for the test that answers control requests by hand. */
  autoAnswer = true;
  postMessage(message: unknown): void {
    this.sent.push(message);
    if (!this.autoAnswer) return;
    // The main process answers these at once in the app. A host left waiting would never reach its first model call.
    const m = message as { type?: string; requestId?: string };
    if (m.type === 'policy.sandbox') {
      const policy = this.workspace === null ? null : testPolicy(this.workspace);
      queueMicrotask(() => this.deliver({ type: 'policy.sandbox', requestId: m.requestId, policy }));
    } else if (m.type === 'audit.append') {
      queueMicrotask(() => this.deliver({ type: 'audit.appended', requestId: m.requestId, seq: 1 }));
    }
  }
  deliver(data: unknown, ports: ClientPort[] = []): void {
    this.listener?.({ data, ports });
  }
}

class FakeClient implements ClientPort {
  received: ChatHostMessage[] = [];
  started = false;
  private onMessage: ((event: { data: unknown }) => void) | null = null;
  private onClose: (() => void) | null = null;
  on(event: 'message' | 'close', listener: ((event: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.onMessage = listener as (event: { data: unknown }) => void;
    else this.onClose = listener as () => void;
  }
  postMessage(message: unknown): void {
    this.received.push(message as ChatHostMessage);
  }
  start(): void {
    this.started = true;
  }
  close(): void {
    this.onClose?.();
  }
  send(data: unknown): void {
    this.onMessage?.({ data });
  }
  finishes(turnId: string): ChatHostMessage[] {
    return this.received.filter((m) => m.turnId === turnId && m.event.type === 'finish');
  }
  errors(turnId: string): string[] {
    return this.received.flatMap((m) => (m.turnId === turnId && m.event.type === 'error' ? [m.event.error.message] : []));
  }
  text(turnId: string): string {
    return this.received.map((m) => (m.turnId === turnId && m.event.type === 'text-delta' ? m.event.text : '')).join('');
  }
}

async function until(check: () => boolean, timeoutMs = WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('startAgentHost', () => {
  let server: MockLlmServer;
  let dir: string;
  let parent: FakeParent;
  let host: AgentHost;
  /** Further hosts a test started on the same profile; shut down with the first. */
  const restarted: AgentHost[] = [];

  const start = (turnId: string, text = 'hello') => ({
    type: 'chat.start',
    turnId,
    sessionId: 'session-1',
    model: 'mock/mock-model',
    text,
  });

  function connect(): FakeClient {
    const client = new FakeClient();
    parent.deliver({ type: 'client.port' }, [client]);
    return client;
  }

  beforeEach(async () => {
    server = await startMockLlmServer();
    dir = await mkdtemp(join(tmpdir(), 'waivebot-host-'));
    parent = new FakeParent();
    parent.workspace = dir;
    host = startAgentHost(parent);
    parent.deliver({
      type: 'init',
      userDataDir: dir,
      settings: {
        providers: [
          { id: 'mock', label: 'Mock', adapter: 'openai-chat', baseUrl: `${server.url}/v1`, auth: 'none', local: true },
        ],
      },
      // Loopback only: a unit test must never sweep the developer's own network.
      testOverrides: { scanTargets: { subnets: [], extraHosts: [], ports: [server.port], localPorts: [] } },
    });
  });

  afterEach(async () => {
    // The host closes its databases when it is shut down; until then Windows will not delete them.
    await host.shutdown();
    for (const other of restarted.splice(0)) await other.shutdown();
    await server.close();
    await removeTempDirAsync(dir);
  });

  it('announces readiness and streams a turn to the port that asked', async () => {
    expect(parent.sent).toEqual([{ type: 'ready' }]);
    const client = connect();
    const other = connect();
    expect(client.started).toBe(true);
    client.send(start('t1'));
    await until(() => client.finishes('t1').length === 1);
    expect(client.text('t1')).toBe('You said: hello');
    expect(client.received[0]).toMatchObject({ turnId: 't1', event: { type: 'start', turnId: 't1', provider: 'mock', model: 'mock-model' } });
    expect(other.received).toEqual([]);
    await until(() => host.activeTurns().length === 0);
  });

  it('rejects a second turn with an id that is already running, without ending the first', async () => {
    server.setScenario({ name: 'slow', delayMs: 100 });
    const client = connect();
    const other = connect();
    client.send(start('t1'));
    await until(() => client.text('t1') !== '');
    other.send(start('t1', 'intruder'));
    expect(other.errors('t1')).toEqual(['A turn with this id is already running.']);
    expect(other.finishes('t1')).toEqual([]);
    expect(host.activeTurns()).toEqual(['t1']);
    await until(() => client.finishes('t1').length === 1);
    expect(client.finishes('t1')[0]?.event).toEqual({ type: 'finish', reason: 'stop' });
    expect(client.text('t1')).toBe('You said: hello');
  });

  it('lets only the port that started a turn abort it', async () => {
    server.setScenario({ name: 'slow', delayMs: 100, text: 'one two three four five six seven eight nine ten' });
    const client = connect();
    const other = connect();
    client.send(start('t1'));
    await until(() => client.text('t1') !== '');
    const pieces = (): number => client.received.filter((m) => m.turnId === 't1' && m.event.type === 'text-delta').length;
    const before = pieces();
    other.send({ type: 'chat.abort', turnId: 't1' });
    // Not a length of time: two more pieces of the answer, which the server sends a tenth of a second apart.
    // A turn that had been stopped would be sent none, so their arrival is what shows it was left running.
    await until(() => pieces() >= before + 2);
    expect(host.activeTurns()).toEqual(['t1']);
    expect(client.finishes('t1')).toEqual([]);

    client.send({ type: 'chat.abort', turnId: 't1' });
    await until(() => client.finishes('t1').length === 1);
    expect(client.finishes('t1')[0]?.event).toEqual({ type: 'finish', reason: 'aborted' });
    await until(() => host.activeTurns().length === 0);
  });

  it('aborts the turns of a port that closes and still records them', async () => {
    server.setScenario({ name: 'slow', delayMs: 100, text: 'one two three four five six seven eight nine ten' });
    const client = connect();
    client.send(start('t1'));
    await until(() => client.text('t1') !== '');
    const seen = client.received.length;
    client.close();
    await until(() => host.activeTurns().length === 0);
    // Nothing is posted to a closed port.
    expect(client.received).toHaveLength(seen);
    await until(() => server.requests.some((r) => r.clientDisconnected));
    const file = join(dir, 'sessions', 'session-1.jsonl');
    let records: { kind: string; aborted?: boolean }[] = [];
    await until(() => {
      void readFile(file, 'utf8').then(
        (raw) => {
          records = raw.trim().split('\n').map((line) => JSON.parse(line) as { kind: string; aborted?: boolean });
        },
        () => undefined,
      );
      return records.length === 3;
    });
    // What was asked, what had been shown when the window went away, and how the turn ended.
    expect(records.map((r) => r.kind)).toEqual(['user', 'assistant', 'turn-end']);
    expect(records[1]?.aborted).toBe(true);
  });

  it('answers a malformed start that names a turn, and ignores other junk', async () => {
    const client = connect();
    client.send({ type: 'chat.start', turnId: 't1', sessionId: '../escape', model: 'mock/mock-model', text: 'hi' });
    expect(client.errors('t1')).toEqual(['The chat request was malformed and was not sent.']);
    expect(client.finishes('t1')).toHaveLength(1);
    client.send('junk');
    client.send({ type: 'unknown' });
    expect(client.received).toHaveLength(2);
    expect(host.activeTurns()).toEqual([]);
    expect(server.requests).toEqual([]);
  });

  type Sent = Record<string, unknown>;
  const sentOf = (type: string): Sent[] => (parent.sent as Sent[]).filter((m) => m.type === type);
  async function rpc(call: Record<string, unknown>): Promise<Sent> {
    const requestId = `r-${String(parent.sent.length)}-${String(call.method)}`;
    parent.deliver({ type: 'rpc', requestId, ...call });
    await until(() => sentOf('rpc.result').some((m) => m.requestId === requestId));
    const found = sentOf('rpc.result').find((m) => m.requestId === requestId);
    if (found === undefined) throw new Error('no result');
    return found;
  }

  it('runs a network scan with the test targets and reports progress as events', async () => {
    const result = await rpc({ method: 'providers.scanNetwork' });
    expect(result.ok).toBe(true);
    expect(Array.isArray(result.value)).toBe(true);
    const progress = sentOf('event').filter((m) => m.event === 'providers.scanProgress');
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)?.progress).toMatchObject({ phase: 'done' });
    expect(result.value).toMatchObject([{ kind: 'openai-compatible', location: 'this-pc' }]);

    // What was found is remembered in the profile, with when it was seen.
    const cache = JSON.parse(await readFile(join(dir, 'scan-cache.json'), 'utf8')) as { version: number; servers: unknown[] };
    expect(cache.version).toBe(2);
    expect(cache.servers).toEqual([
      { host: '127.0.0.1', port: server.port, kind: 'openai-compatible', seenAt: expect.any(Number) as number },
    ]);
    // The scan has just asked it, so remembering costs no second visit.
    const before = server.requests.length;
    expect((await rpc({ method: 'providers.revalidate' })).value).toMatchObject([{ rootUrl: server.url }]);
    expect(server.requests.length).toBe(before);
  });

  it('detects a server saved as a provider by asking that server directly', async () => {
    expect((await rpc({ method: 'providers.detect' })).value).toMatchObject([{ rootUrl: server.url, location: 'this-pc' }]);
  });

  it('never contacts a merely remembered server from the instant detection', async () => {
    const other = await startMockLlmServer();
    try {
      await writeFile(
        join(dir, 'scan-cache.json'),
        JSON.stringify({
          version: 2,
          servers: [{ host: '127.0.0.1', port: other.port, kind: 'openai-compatible', seenAt: Date.now() }],
        }),
      );
      // Runs without a click, many times over: it must leave remembered addresses alone.
      for (let i = 0; i < 3; i++) {
        const detected = (await rpc({ method: 'providers.detect' })).value as { rootUrl: string }[];
        expect(detected.map((rt) => rt.rootUrl)).toEqual([server.url]);
      }
      expect(other.requests).toEqual([]);

      // The separate call asks them, once per launch.
      expect((await rpc({ method: 'providers.revalidate' })).value).toMatchObject([{ rootUrl: other.url }]);
      const asked = other.requests.length;
      expect(asked).toBeGreaterThan(0);
      expect((await rpc({ method: 'providers.revalidate' })).value).toMatchObject([{ rootUrl: other.url }]);
      expect(other.requests.length).toBe(asked);
    } finally {
      await other.close();
    }
  });

  it('leaves a remembered server alone when it is too old or was found on another network', async () => {
    const other = await startMockLlmServer();
    try {
      const longAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
      await writeFile(
        join(dir, 'scan-cache.json'),
        JSON.stringify({
          version: 2,
          servers: [
            { host: '127.0.0.1', port: other.port, kind: 'openai-compatible', seenAt: longAgo },
            // This machine does not hold 192.168.213.77, so it is not on the network this was found on.
            { host: '192.168.213.50', port: 11434, kind: 'ollama', self: '192.168.213.77', seenAt: Date.now() },
          ],
        }),
      );
      expect((await rpc({ method: 'providers.revalidate' })).value).toEqual([]);
      expect(other.requests).toEqual([]);
    } finally {
      await other.close();
    }
  });

  it('forgets remembered servers when asked', async () => {
    await rpc({ method: 'providers.scanNetwork' });
    expect((await rpc({ method: 'providers.forgetScan' })).ok).toBe(true);
    await expect(readFile(join(dir, 'scan-cache.json'), 'utf8')).rejects.toThrow();
    expect((await rpc({ method: 'providers.revalidate' })).value).toEqual([]);
  });

  it('gives a too-small context the fix for the kind of server it is', async () => {
    await server.close();
    server = await startMockLlmServer({ models: [{ id: 'mock-model', contextLength: 4096 }] });
    parent.deliver({
      type: 'settings.changed',
      settings: {
        providers: [
          { id: 'mock', label: 'Mock', adapter: 'openai-chat', baseUrl: `${server.url}/v1`, auth: 'none', local: true },
        ],
      },
    });
    const report = (await rpc({ method: 'providers.healthCheck', model: 'mock/mock-model' })).value as {
      ok: boolean;
      contextLength?: number;
      problems: { code: string; fix?: string }[];
    };
    expect(report.contextLength).toBe(4096);
    expect(report.problems.find((p) => p.code === 'context-too-small')?.fix).toContain('--max-model-len');
  });

  it('answers a health check with a report, and with plain problems when it cannot run', async () => {
    const ok = await rpc({ method: 'providers.healthCheck', model: 'mock/mock-model' });
    expect(ok.ok).toBe(true);
    expect(ok.value).toMatchObject({ problems: expect.any(Array) as unknown });

    const gone = await rpc({ method: 'providers.healthCheck', model: 'removed/model' });
    expect(gone.value).toMatchObject({ ok: false, reachable: false, problems: [{ code: 'model-unavailable' }] });

    const bad = await rpc({ method: 'providers.healthCheck', model: 'not a model ref' });
    expect(bad).toMatchObject({ ok: false, error: 'Unknown agent host request.' });
  });

  it('asks for the Discord token in the integration scope, never as a provider key', async () => {
    const status = await rpc({ method: 'discord.status' });
    expect(status.value).toMatchObject({ state: 'off', guilds: [], pendingPairings: [] });

    const pending = host.link.resolveIntegrationSecret('discord');
    const request = sentOf('secret.resolve').at(-1);
    expect(request).toMatchObject({ key: 'discord', scope: 'integration' });
    parent.deliver({ type: 'secret.resolved', requestId: request?.requestId, value: 'bot.token' });
    expect(await pending).toBe('bot.token');

    const providerKey = host.link.resolveSecret('mock');
    const plain = sentOf('secret.resolve').at(-1);
    expect(plain).toMatchObject({ key: 'mock' });
    expect(plain?.scope).toBeUndefined();
    parent.deliver({ type: 'secret.resolved', requestId: plain?.requestId, value: null });
    expect(await providerKey).toBeNull();
  });

  it('routes the Discord calls and refuses malformed ones without echoing the payload', async () => {
    // Starting asks main for the token; none is saved, so the bot reports that instead of connecting.
    const asked = sentOf('secret.resolve').length;
    const starting = rpc({ method: 'discord.start' });
    await until(() => sentOf('secret.resolve').length > asked);
    const request = sentOf('secret.resolve').at(-1);
    expect(request).toMatchObject({ key: 'discord', scope: 'integration' });
    parent.deliver({ type: 'secret.resolved', requestId: request?.requestId, value: null });
    const started = await starting;
    expect(started.ok).toBe(true);
    expect(started.value).toMatchObject({ state: 'error' });
    expect((await rpc({ method: 'discord.stop' })).value).toMatchObject({ state: 'off' });
    expect((await rpc({ method: 'discord.approvePairing', code: 'ABCD-1234' })).value).toBe(false);
    expect((await rpc({ method: 'discord.denyPairing', code: 'ABCD-1234' })).ok).toBe(true);
    // Status changes reach main as events.
    expect(sentOf('event').some((m) => m.event === 'discord.status')).toBe(true);

    const secret = 'short';
    const refused = await rpc({ method: 'discord.checkToken', token: secret });
    expect(refused).toMatchObject({ ok: false, error: 'Unknown agent host request.' });
    expect(JSON.stringify(refused)).not.toContain(secret);
    expect((await rpc({ method: 'discord.checkToken', token: 'a'.repeat(24) + '.bbbbbb.' + 'c'.repeat(27) })).value).toMatchObject({
      ok: false,
    });
    expect(await rpc({ method: 'no.such.method' })).toMatchObject({ ok: false });
  });

  it('carries an approval message for main only while the bot is online, and refuses a malformed one without echoing it', async () => {
    const message = { ownerUserId: '600000000000000001', content: 'Assistant wants to run a command.', buttons: [{ label: 'Decline', style: 'danger', customId: 'wba:d:ap-00000000-0000-4000-8000-000000000000:abcdefghijklmnopqrstuvwxyzABCDEF' }] };
    // No bot is connected in this test: nothing is posted and nothing is edited.
    expect((await rpc({ method: 'discord.approvalPost', message })).value).toEqual({ ok: false, why: 'later' });
    expect((await rpc({ method: 'discord.approvalEdit', edit: { channelId: '500000000000000001', messageId: '900000000000000001' } })).value).toEqual({ ok: false });
    // Not the direct messages of an account, more text than a message holds, more buttons than a row holds.
    const marker = 'SHOULD-NOT-COME-BACK';
    for (const bad of [
      { ...message, ownerUserId: '#general' },
      { ...message, content: `${marker}${'x'.repeat(2001)}` },
      { ...message, buttons: Array.from({ length: 6 }, (_, i) => ({ label: marker, style: 'danger', customId: `wba:d:${i}` })) },
      { ...message, channelId: '200000000000000001', ownerUserId: undefined },
    ]) {
      const refused = await rpc({ method: 'discord.approvalPost', message: bad });
      expect(refused).toMatchObject({ ok: false, error: 'Unknown agent host request.' });
      expect(JSON.stringify(refused)).not.toContain(marker);
    }
  });

  it('carries a scheduled task\'s result for main: "not now" while the bot is offline, and a malformed one is refused without echoing it', async () => {
    const message = { ownerUserId: '600000000000000001', content: 'Result of a scheduled task' };
    expect((await rpc({ method: 'discord.resultPost', message })).value).toEqual({ ok: false, why: 'later' });
    // Not an account, more text than a message holds, a channel instead of a person, something to press or to attach.
    const marker = 'SHOULD-NOT-COME-BACK';
    for (const bad of [
      { ...message, ownerUserId: '#general' },
      { ...message, content: `${marker}${'x'.repeat(2001)}` },
      { ...message, content: '' },
      { ...message, channelId: '200000000000000001' },
      { ...message, buttons: [{ label: marker, style: 'success', customId: 'wba:o:1' }] },
      { ...message, attachments: [{ filename: marker }] },
    ]) {
      const refused = await rpc({ method: 'discord.resultPost', message: bad });
      expect(refused).toMatchObject({ ok: false, error: 'Unknown agent host request.' });
      expect(JSON.stringify(refused)).not.toContain(marker);
    }
  });

  it('takes the word that a result is not wanted any more, also when nothing is on its way', async () => {
    expect(await rpc({ method: 'discord.resultWithdraw' })).toMatchObject({ ok: true, value: null });
  });

  it('marks what a scheduled task\'s bot answered as its own words, and a report of the app\'s about a run without an answer not', async () => {
    const task = { id: 'brief', botId: 'assistant', name: 'Morning briefing', enabled: true, trigger: { kind: 'cron', expression: '0 9 1 1 *', timezone: 'UTC' }, prompt: 'Look at the orders of today and say what is new.', heartbeat: false };
    parent.deliver({
      type: 'settings.changed',
      settings: { providers: [{ id: 'mock', label: 'Mock', adapter: 'openai-chat', baseUrl: `${server.url}/v1`, auth: 'none', local: true }], roles: { main: 'mock/mock-model' } },
    });
    expect(await rpc({ method: 'routines.save', routine: task })).toMatchObject({ ok: true });
    const ended = async (nth: number): Promise<Record<string, unknown>> => {
      expect((await rpc({ method: 'routines.runNow', id: 'brief' })).value).toMatchObject({ started: true });
      const events = (): Sent[] => sentOf('event').filter((m) => m.event === 'routines.runFinished');
      await until(() => events().length === nth);
      return events()[nth - 1]?.run as Record<string, unknown>;
    };
    server.setScript([{ text: 'Three orders came in.' }]);
    expect(await ended(1)).toMatchObject({ status: 'success', summary: 'Three orders came in.', answered: true });
    // It thinks and thinks and never answers. The app stops it and writes down itself what happened.
    server.setScript([{ reasoning: 'thinking about thinking. '.repeat(4000), finish: 'length', repeat: 20 }]);
    const run = await ended(2);
    expect(run.status).toBe('partial');
    expect(run.summary).toMatch(/\S/);
    expect(run).not.toHaveProperty('answered');
  });

  const chatBodies = (): { messages: { role: string; content: unknown }[] }[] =>
    server.requests
      .filter((r) => r.method === 'POST' && r.path.endsWith('/chat/completions'))
      .map((r) => r.body as { messages: { role: string; content: unknown }[] })
      // The conversation itself; whatever the app adds around it (a system prompt, later) is not the point here.
      .map((body) => ({ messages: body.messages.filter((m) => m.role !== 'system') }));

  it('rebuilds the history from its own transcript: the page sends only the new text', async () => {
    const client = connect();
    client.send(start('t1', 'first'));
    await until(() => client.finishes('t1').length === 1);
    client.send(start('t2', 'second'));
    await until(() => client.finishes('t2').length === 1);
    client.send(start('t3', 'third'));
    await until(() => client.finishes('t3').length === 1);

    expect(chatBodies().map((b) => b.messages)).toEqual([
      [{ role: 'user', content: 'first' }],
      [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'You said: first' },
        { role: 'user', content: 'second' },
      ],
      [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'You said: first' },
        { role: 'user', content: 'second' },
        { role: 'assistant', content: 'You said: second' },
        { role: 'user', content: 'third' },
      ],
    ]);
  });

  it('starts later turns from the window a refusal stated, not from the listing; for a local server only for ten minutes (P-034)', async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    try {
      const maxTokens = (): number[] =>
        server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/chat/completions')).map((r) => Number((r.body as { max_tokens?: unknown }).max_tokens));
      const client = connect();
      client.send(start('t0', 'zero'));
      await until(() => client.finishes('t0').length === 1);
      // The listing says 131,072 tokens, and the reply room was sized from that.
      const fromListing = maxTokens()[0] ?? 0;
      expect(fromListing).toBeGreaterThan(4096);

      server.setScript([
        { status: 400, errorBody: { error: { message: "This model's maximum context length is 6000 tokens. However, your messages resulted in 9000 tokens.", type: 'invalid_request_error' } } },
        { text: 'after the refusal' },
        { text: 'next turn' },
        { text: 'much later' },
      ]);
      client.send(start('t1', 'first'));
      await until(() => client.finishes('t1').length === 1);
      client.send(start('t2', 'second'));
      await until(() => client.finishes('t2').length === 1);
      const sizes = maxTokens();
      // The turn after the refused one is budgeted from the 6,000 the server stated.
      const afterRefusal = sizes[sizes.length - 1] ?? 0;
      expect(afterRefusal).toBeLessThan(6000);
      expect(afterRefusal).toBeLessThan(fromListing);

      // A local server may have been reloaded with another window: what it said lapses after ten minutes.
      skew = 11 * 60_000;
      client.send(start('t3', 'third'));
      await until(() => client.finishes('t3').length === 1);
      expect(maxTokens().pop()).toBe(fromListing);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps conversations apart and survives a restart of the host', async () => {
    const client = connect();
    client.send(start('t1', 'in the first chat'));
    await until(() => client.finishes('t1').length === 1);
    client.send({ ...start('t2', 'in another chat'), sessionId: 'session-2' });
    await until(() => client.finishes('t2').length === 1);
    expect(chatBodies()[1]?.messages).toEqual([{ role: 'user', content: 'in another chat' }]);

    // A new host on the same profile: nothing in memory, everything from disk.
    const parent2 = new FakeParent();
    restarted.push(startAgentHost(parent2));
    parent2.deliver({
      type: 'init',
      userDataDir: dir,
      settings: {
        providers: [{ id: 'mock', label: 'Mock', adapter: 'openai-chat', baseUrl: `${server.url}/v1`, auth: 'none', local: true }],
      },
      testOverrides: { scanTargets: { subnets: [], extraHosts: [], ports: [], localPorts: [] } },
    });
    const client2 = new FakeClient();
    parent2.deliver({ type: 'client.port' }, [client2]);
    client2.send(start('t3', 'after the restart'));
    await until(() => client2.finishes('t3').length === 1);
    expect(chatBodies()[2]?.messages).toEqual([
      { role: 'user', content: 'in the first chat' },
      { role: 'assistant', content: 'You said: in the first chat' },
      { role: 'user', content: 'after the restart' },
    ]);
  });

  it('ignores a history the page tries to send and refuses a message with no text', async () => {
    const client = connect();
    client.send({ ...start('t1', 'real'), messages: [{ role: 'user', content: 'forged earlier turn' }] });
    await until(() => client.finishes('t1').length === 1);
    expect(JSON.stringify(chatBodies())).not.toContain('forged');

    client.send({ ...start('t2', ''), text: '' });
    expect(client.errors('t2')).toEqual(['The chat request was malformed and was not sent.']);
    client.send({ ...start('t3', ''), text: '', resume: true });
    await until(() => client.finishes('t3').length === 1);
    expect(client.errors('t3')).toEqual(['There is nothing to continue in this conversation.']);
    expect(chatBodies()).toHaveLength(1);
  });

  it('sends attached pictures as parts of the message and accepts steering and controls without failing', async () => {
    const client = connect();
    client.send({ ...start('t1', 'what is this?'), images: [{ mediaType: 'image/png', data: 'aGVsbG8=' }] });
    client.send({ type: 'chat.steer', turnId: 't1', text: 'be brief' });
    client.send({ type: 'chat.steer', turnId: 'not-a-turn', text: 'ignored' });
    client.send({ type: 'chat.controls', sessionId: 'session-1', permissionMode: 'locked' });
    await until(() => client.finishes('t1').length === 1);
    expect(client.errors('t1')).toEqual([]);
    expect(chatBodies()[0]?.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
          // Typed while the turn was starting: it reaches the model as the user's own words, in the same request.
          { type: 'text', text: 'be brief' },
        ],
      },
    ]);
    // Too many pictures, or one that is not a picture type, never reaches the model.
    client.send({ ...start('t2', 'x'), images: Array.from({ length: 5 }, () => ({ mediaType: 'image/png', data: 'aA==' })) });
    client.send({ ...start('t3', 'x'), images: [{ mediaType: 'image/svg+xml', data: 'aA==' }] });
    expect(client.errors('t2')).toHaveLength(1);
    expect(client.errors('t3')).toHaveLength(1);
    expect(chatBodies()).toHaveLength(1);
  });

  it('lists, reads and removes stored conversations, and says when they change', async () => {
    expect((await rpc({ method: 'sessions.list' })).value).toEqual([]);
    expect((await rpc({ method: 'sessions.read', id: 'session-1' })).value).toBeNull();

    const client = connect();
    client.send(start('t1', 'remember this'));
    await until(() => client.finishes('t1').length === 1);
    await until(() => sentOf('event').some((m) => m.event === 'sessions.changed'));

    const list = (await rpc({ method: 'sessions.list' })).value as { id: string; title: string; messageCount: number; kind: string }[];
    expect(list).toMatchObject([{ id: 'session-1', title: 'remember this', kind: 'chat', botId: 'assistant' }]);
    expect(list[0]?.messageCount).toBeGreaterThanOrEqual(2);

    const view = (await rpc({ method: 'sessions.read', id: 'session-1' })).value as { items: Record<string, unknown>[]; controls: unknown };
    expect(view.items.filter((item) => item.type === 'user' || item.type === 'assistant')).toMatchObject([
      { type: 'user', text: 'remember this' },
      { type: 'assistant', turnId: 't1', text: 'You said: remember this', finishReason: 'stop', toolCalls: [] },
    ]);
    expect(view.controls).toEqual({ permissionMode: 'ask', thinking: 'auto' });

    expect(await rpc({ method: 'sessions.read', id: '../escape' })).toMatchObject({ ok: false });
    expect((await rpc({ method: 'sessions.remove', id: 'session-1' })).ok).toBe(true);
    expect((await rpc({ method: 'sessions.list' })).value).toEqual([]);
  });

  it('answers the status calls, whether or not the part behind them is built yet', async () => {
    // The schedule's database opens with the Node that runs this test.
    expect((await rpc({ method: 'routines.status' })).value).toMatchObject({ available: true, onlyWhileOpen: true });
    expect((await rpc({ method: 'routines.list' })).value).toEqual([]);
    expect((await rpc({ method: 'runs.list' })).value).toEqual([]);
    const runner = (await rpc({ method: 'exec.status' })).value as Record<string, unknown>;
    expect(typeof runner.available).toBe('boolean');
    expect(typeof runner.note).toBe('string');
    expect(Array.isArray((await rpc({ method: 'memory.list', scope: 'shared' })).value)).toBe(true);
    expect((await rpc({ method: 'memory.proposals' })).value).toEqual([]);
    expect((await rpc({ method: 'usage.summary' })).value).toMatchObject({ byBot: {} });
    expect(await rpc({ method: 'memory.read', scope: 'shared', path: '../../vault.json' })).toMatchObject({ ok: false });
    expect(await rpc({ method: 'memory.list', scope: 'Not A Scope' })).toMatchObject({ ok: false });
  });

  it('reports the schedule as unavailable when there is no database, instead of failing to start', async () => {
    const parent2 = new FakeParent();
    restarted.push(startAgentHost(parent2));
    parent2.deliver({ type: 'init', userDataDir: dir, settings: {}, testOverrides: { disableSqlite: true } });
    parent2.deliver({ type: 'rpc', requestId: 'r1', method: 'routines.status' });
    const results = (): Sent[] => (parent2.sent as Sent[]).filter((m) => m.type === 'rpc.result');
    await until(() => results().length === 1);
    expect(results()[0]?.value).toMatchObject({ available: false, onlyWhileOpen: true });
    expect(typeof (results()[0]?.value as { reason?: unknown }).reason).toBe('string');
  });

  it('asks main for approvals, policy, audit lines and bot secrets, and never decides itself', async () => {
    const { link } = host;
    const answered = new Set<unknown>(sentOf('secret.resolve').map((m) => m.requestId));
    const deliverNext = async (type: string, reply: (request: Sent) => Record<string, unknown>): Promise<Sent> => {
      // The request was posted when the call was made; answer the newest one not yet answered.
      const pending = (): Sent | undefined => sentOf(type).findLast((m) => !answered.has(m.requestId));
      await until(() => pending() !== undefined);
      const request = pending() as Sent;
      answered.add(request.requestId);
      parent.deliver({ requestId: request.requestId, ...reply(request) });
      return request;
    };
    const input = {
      runId: 'run-1',
      taskId: 'task-1',
      botId: 'assistant',
      kind: 'tool-call' as const,
      action: 'write' as const,
      ruleKey: 'write_file',
      summary: 'Write notes.txt',
      payload: { path: 'notes.txt', content: 'hi' },
      reason: 'The user asked for it.',
      unattended: false,
      alwaysAllowOffered: true,
    };

    const denied = link.requestApproval(input, new AbortController().signal);
    const asked = await deliverNext('approval.request', () => ({
      type: 'approval.decided',
      decision: { outcome: 'denied', by: 'user', reasonCode: 'user-denied' },
    }));
    expect(asked.input).toEqual(input);
    expect(await denied).toEqual({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });

    // Main says the request is waiting for a person: the asker hears it once, with the id, and it is not an answer.
    const heard: string[] = [];
    let settledEarly = false;
    const waited = link.requestApproval(input, new AbortController().signal, (approvalId) => heard.push(approvalId));
    void waited.then(() => {
      settledEarly = true;
    });
    await until(() => sentOf('approval.request').length === 2);
    const waitingId = sentOf('approval.request').at(-1)?.requestId;
    // Not a notice at all, then one for a request nobody made: both dropped.
    parent.deliver({ type: 'approval.waiting', requestId: waitingId, approvalId: '' });
    parent.deliver({ type: 'approval.waiting', requestId: 'host-not-asked', approvalId: 'ap-0' });
    expect(heard).toEqual([]);
    parent.deliver({ type: 'approval.waiting', requestId: waitingId, approvalId: 'ap-42' });
    parent.deliver({ type: 'approval.waiting', requestId: waitingId, approvalId: 'ap-43' });
    expect(heard).toEqual(['ap-42']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settledEarly).toBe(false);
    await deliverNext('approval.request', () => ({ type: 'approval.decided', decision: { outcome: 'expired' } }));
    expect(await waited).toEqual({ outcome: 'expired' });
    // Once answered, a late notice for the same request is nobody's.
    parent.deliver({ type: 'approval.waiting', requestId: waitingId, approvalId: 'ap-44' });
    expect(heard).toEqual(['ap-42']);
    // A listener that throws does not break the request it belongs to.
    const fragile = link.requestApproval(input, new AbortController().signal, () => {
      throw new Error('the conversation is gone');
    });
    await until(() => sentOf('approval.request').length === 3);
    parent.deliver({ type: 'approval.waiting', requestId: sentOf('approval.request').at(-1)?.requestId, approvalId: 'ap-45' });
    await deliverNext('approval.request', () => ({ type: 'approval.decided', decision: { outcome: 'denied', by: 'user', reasonCode: 'user-denied' } }));
    expect(await fragile).toEqual({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });

    // An answer that does not parse is a refusal, never an approval.
    const garbled = link.requestApproval(input, new AbortController().signal);
    await deliverNext('approval.request', () => ({ type: 'approval.decided', decision: { outcome: 'approved' } }));
    expect(await garbled).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'malformed-decision' });

    // Stopping the turn withdraws the request.
    const controller = new AbortController();
    const withdrawn = link.requestApproval(input, controller.signal);
    await until(() => sentOf('approval.request').length === 5);
    controller.abort();
    expect(await withdrawn).toEqual({ outcome: 'cancelled' });
    expect(sentOf('approval.cancel').at(-1)).toEqual({
      type: 'approval.cancel',
      approvalRequestId: sentOf('approval.request').at(-1)?.requestId,
    });
    // Taking it back to ask anew is not a stop: the link waits for main's word, which may be the owner's answer.
    for (const decision of [{ outcome: 'cancelled' }, { outcome: 'denied', by: 'user', reasonCode: 'user-denied' }] as const) {
      const recall = new AbortController();
      const before = sentOf('approval.request').length;
      const recalled = link.requestApproval(input, new AbortController().signal, undefined, recall.signal);
      await until(() => sentOf('approval.request').length === before + 1);
      recall.abort();
      expect(sentOf('approval.cancel').at(-1)?.approvalRequestId).toBe(sentOf('approval.request').at(-1)?.requestId);
      await deliverNext('approval.request', () => ({ type: 'approval.decided', decision }));
      expect(await recalled).toEqual(decision);
    }
    link.cancelApprovalsForRun('run-1');
    expect(sentOf('approval.cancelRun').at(-1)).toEqual({ type: 'approval.cancelRun', runId: 'run-1' });

    // Handing an approval back: only main's literal yes counts; a no, a garbled answer or silence is a no.
    const token = { approvalId: 'ap-1', payloadHash: 'h', scope: 'allow-once' as const, botId: 'assistant', grantedAt: '2026-01-01T00:00:00.000Z' };
    const yes = link.redeemApproval(token, input.payload);
    const presented = await deliverNext('approval.redeem', () => ({ type: 'approval.redeemed', ok: true }));
    expect([presented.token, presented.payload]).toEqual([token, input.payload]);
    expect(await yes).toBe(true);
    const no = link.redeemApproval(token, input.payload);
    await deliverNext('approval.redeem', () => ({ type: 'approval.redeemed', ok: false }));
    expect(await no).toBe(false);
    const odd = link.redeemApproval(token, input.payload);
    await deliverNext('approval.redeem', () => ({ type: 'approval.redeemed', ok: 'yes' }));
    expect(await odd).toBe(false);

    parent.autoAnswer = false;
    const policy = link.sandboxPolicy('assistant');
    await deliverNext('policy.sandbox', () => ({ type: 'policy.sandbox', policy: { workspaceRoot: 'incomplete' } }));
    // A policy that does not parse is no policy.
    expect(await policy).toBeNull();

    const seq = link.appendAudit({ kind: 'tool', status: 'ok', tool: 'read_file' });
    await deliverNext('audit.append', () => ({ type: 'audit.appended', seq: 7 }));
    expect(await seq).toBe(7);

    const secret = link.resolveBotSecret('assistant', 'crm', 'https://crm.example.com');
    const lookup = await deliverNext('secret.resolve', () => ({ type: 'secret.resolved', value: null }));
    expect(lookup).toMatchObject({ scope: 'bot', botId: 'assistant', name: 'crm', origin: 'https://crm.example.com' });
    expect(await secret).toBeNull();

    link.reportLearned('mock', 'mock-model', { drop: ['top_k'] });
    expect(sentOf('compat.learned').at(-1)).toEqual({
      type: 'compat.learned',
      providerId: 'mock',
      modelId: 'mock-model',
      learned: { drop: ['top_k'] },
    });
  });
});
