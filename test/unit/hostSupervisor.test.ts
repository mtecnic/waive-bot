import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentHostSupervisorOptions } from '../../src/main/agentHostSupervisor';
import type { BrokerSink, CredentialBroker } from '../../src/main/broker/credentialBroker';
import type { MainToHostMessage } from '../../src/shared/ipc';
import { IPC } from '../../src/shared/ipc';
import { gatewayOff } from '../../src/shared/gateway';
import { SettingsStore } from '../../src/main/settingsStore';
import { Settings } from '../../src/shared/settings';
import { WAIT } from '../fixtures/waits';

/** The utility process as the supervisor sees it: something to post to, that emits what the host posts back. */
class FakeChild extends EventEmitter {
  posted: MainToHostMessage[] = [];
  killed = false;
  postMessage(message: MainToHostMessage): void {
    this.posted.push(message);
  }
  kill(): void {
    this.killed = true;
  }
  /** As if the host had posted `message`. */
  say(message: unknown): void {
    this.emit('message', message);
  }
  of<T extends MainToHostMessage['type']>(type: T): Extract<MainToHostMessage, { type: T }>[] {
    return this.posted.filter((m): m is Extract<MainToHostMessage, { type: T }> => m.type === type);
  }
}

const electron = vi.hoisted(() => ({ children: [] as unknown[] }));
vi.mock('electron', () => ({
  utilityProcess: {
    fork: () => {
      const child = new FakeChild();
      electron.children.push(child);
      return child;
    },
  },
  MessageChannelMain: class {
    port1 = {};
    port2 = {};
  },
}));

const CANARY = { provider: 'canary-provider-key-9d2f41', telegram: 'canary-telegram-token-77aa03', search: 'canary-search-key-5be1c8' };
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-supervisor-'));
  electron.children.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

interface World {
  child: FakeChild;
  settings: { current: Settings };
  tapped: MainToHostMessage[];
  broker: { wrapped: unknown[]; rawAllowed: boolean; revoked: number; fetches: { url: string; sink: BrokerSink; signal: AbortSignal }[] };
  browserCalls: unknown[];
  windowSaw: [string, unknown][];
  stop(): void;
}

async function start(initial: unknown, over: Partial<AgentHostSupervisorOptions> = {}): Promise<World> {
  const { AgentHostSupervisor } = await import('../../src/main/agentHostSupervisor');
  const settings = { current: Settings.parse(initial) };
  const listeners = new Set<(s: Settings) => void>();
  const store = {
    get: () => settings.current,
    set: (next: unknown) => {
      settings.current = Settings.parse(next);
      for (const listener of listeners) listener(settings.current);
      return Promise.resolve(settings.current);
    },
    update: (change: (current: Settings) => unknown) => store.set(change(settings.current)),
    onChange: (cb: (s: Settings) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  const vault = {
    getSecret: (key: string, binding: string) => Promise.resolve(key === 'openai' && binding === 'openai-chat|bearer|https://api.openai.com' ? CANARY.provider : null),
    getIntegrationSecret: (id: string) => Promise.resolve(id === 'telegram' ? CANARY.telegram : null),
    getScopedSecret: (ns: string, key: string, binding: string) => Promise.resolve(ns === 'search' && key === 'brave' && binding === 'search|brave|https://api.search.brave.com' ? CANARY.search : null),
  };
  const brokerState: World['broker'] = { wrapped: [], rawAllowed: true, revoked: 0, fetches: [] };
  const broker: CredentialBroker = {
    mint: () => 'wbh_unused',
    wrap: (request, value) => {
      brokerState.wrapped.push({ scope: request.scope ?? 'provider', value });
      return `wbh_${'h'.repeat(32)}`;
    },
    fetch: (request, sink, signal) => {
      brokerState.fetches.push({ url: request.url, sink, signal });
      return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
    rawReleaseAllowed: () => brokerState.rawAllowed,
    revoke: () => undefined,
    revokeAll: () => {
      brokerState.revoked += 1;
    },
    stats: () => ({ handles: 0, requests: 0, refused: 0 }),
  };
  const browserCalls: unknown[] = [];
  const tapped: MainToHostMessage[] = [];
  const supervisor = new AgentHostSupervisor({
    store: store as never,
    vault: vault as never,
    userDataDir: dir,
    approvals: { cancel: () => undefined, cancelRun: () => undefined } as never,
    audit: {} as never,
    botSecrets: {} as never,
    mailboxSecrets: {} as never,
    connectorSecrets: {} as never,
    parser: {} as never,
    images: {} as never,
    policyEnv: { platform: process.platform, homeDir: join(dir, 'home'), documentsDir: join(dir, 'docs'), userDataDir: dir, tempDir: tmpdir(), env: {} },
    broker,
    browser: {
      command: (botId: string, command: unknown) => {
        browserCalls.push([botId, command]);
        return Promise.resolve({ ok: false, reason: 'needs-approval', host: 'shop.example', message: 'Ask first.' });
      },
      selfCheck: () => Promise.resolve({ ok: false, detail: 'A browser window could not be opened (TestError).' }),
    } as never,
    desktop: { command: () => Promise.resolve({ ok: false, reason: 'unavailable', message: 'Not available.' }) },
    signIn: { accessToken: () => Promise.resolve(null) },
    mcpAuth: { accessToken: () => Promise.resolve(null) },
    skills: {
      forBot: (botId: string) => (botId === 'assistant' ? Promise.resolve([{ name: 'weekly-report', description: 'd', hash: 'a'.repeat(64), hasScripts: false }]) : Promise.reject(new Error('boom'))),
      read: () => Promise.resolve(null),
      propose: () => Promise.reject(new Error('boom')),
    } as never,
    trust: { check: (prompt: { folder: string }) => (prompt.folder === '/trusted' ? Promise.resolve('trusted') : Promise.reject(new Error('boom'))) } as never,
    hardware: () => Promise.resolve({ platform: 'linux', arch: 'x64', ramBytes: 16e9, cpuCores: 8, gpus: [] }),
    onPostToHost: (message) => tapped.push(message),
    ...over,
  });
  supervisor.start();
  const child = electron.children.at(-1) as FakeChild;
  child.emit('spawn');
  child.say({ type: 'ready' });
  const windowSaw: [string, unknown][] = [];
  supervisor.attachWindow({ isDestroyed: () => false, once: () => undefined, send: (channel: string, payload: unknown) => windowSaw.push([channel, payload]), postMessage: () => undefined } as never);
  return { child, settings, tapped, broker: brokerState, browserCalls, windowSaw, stop: () => supervisor.stop() };
}

const OPENAI = { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false };

describe('the supervisor and a request that has to wait for a person', () => {
  const input = {
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    callId: 'call-1',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { path: 'notes.txt', content: 'hello' },
    reason: 'Saving the notes',
    unattended: false,
    alwaysAllowOffered: true,
  };

  it('tells the host that asked when its request starts waiting, before the answer and under the same request id', async () => {
    let answer: ((decision: unknown) => void) | undefined;
    const asked: unknown[] = [];
    const w = await start({}, {
      approvals: {
        cancel: () => undefined,
        cancelRun: () => undefined,
        request: (request: unknown, _ref: string, onWaiting?: (approvalId: string) => void) => {
          asked.push(request);
          onWaiting?.('ap-9');
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      } as never,
    });
    w.child.say({ type: 'approval.request', requestId: 'a1', input });
    await settle();
    expect(asked).toEqual([input]);
    expect(w.child.of('approval.waiting')).toEqual([{ type: 'approval.waiting', requestId: 'a1', approvalId: 'ap-9' }]);
    expect(w.child.of('approval.decided')).toEqual([]);
    answer?.({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });
    await settle();
    expect(w.child.of('approval.decided')).toEqual([{ type: 'approval.decided', requestId: 'a1', decision: { outcome: 'denied', by: 'user', reasonCode: 'user-denied' } }]);
    // The notice is not an answer and carries nothing of one.
    expect(Object.keys(w.child.of('approval.waiting')[0] ?? {}).sort()).toEqual(['approvalId', 'requestId', 'type']);
    w.stop();
  });

  it('sends no such notice for a request the inbox answers at once', async () => {
    const w = await start({}, {
      approvals: {
        cancel: () => undefined,
        cancelRun: () => undefined,
        request: () => Promise.resolve({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' }),
      } as never,
    });
    w.child.say({ type: 'approval.request', requestId: 'a2', input });
    await settle();
    expect(w.child.of('approval.waiting')).toEqual([]);
    expect(w.child.of('approval.decided')).toHaveLength(1);
    w.stop();
  });
});

describe('the supervisor and the protected places', () => {
  it('answers with the app\'s own data and the places of keys, and with nothing when they cannot be worked out', async () => {
    const w = await start({});
    w.child.say({ type: 'policy.protected', requestId: 'places' });
    await settle();
    const [answer] = w.child.of('policy.protected');
    expect(answer?.requestId).toBe('places');
    expect(answer?.paths).toEqual(expect.arrayContaining([dir, join(dir, 'home', '.ssh')]));
    // Another bot's folder is the owner's to share: only what no bot may ever read is in the list.
    expect(answer?.paths).not.toContain(join(dir, 'docs', 'waivebot', 'assistant'));
    w.stop();

    const broken = await start({}, { policyEnv: null as never });
    broken.child.say({ type: 'policy.protected', requestId: 'places' });
    await settle();
    expect(broken.child.of('policy.protected')).toEqual([{ type: 'policy.protected', requestId: 'places', paths: null }]);
    broken.stop();
  });
});

describe('the supervisor and a button pressed on Discord', () => {
  const press = { userId: '600000000000000001', channelId: '500000000000000001', messageId: '900000000000000001', guild: false, channelType: 1, customId: 'wba:o:ap-00000000-0000-4000-8000-000000000000:abcdefghijklmnopqrstuvwxyzABCDEF' };

  it('hands the host\'s report to the main process\'s own check and answers with its verdict and nothing else', async () => {
    const seen: unknown[] = [];
    const w = await start({}, { discordApprovals: { press: (reported: unknown) => (seen.push(reported), Promise.resolve('not-yours' as const)) } });
    w.child.say({ type: 'discord.approvalPress', requestId: 'p1', press });
    await settle();
    expect(seen).toEqual([press]);
    expect(w.child.of('discord.approvalPressed')).toEqual([{ type: 'discord.approvalPressed', requestId: 'p1', verdict: 'not-yours' }]);
    // A report that is not one never reaches the check.
    w.child.say({ type: 'discord.approvalPress', requestId: 'p2', press: { ...press, userId: 'the owner' } });
    await settle();
    expect(seen).toHaveLength(1);
    expect(w.child.of('discord.approvalPressed')).toHaveLength(1);
    w.stop();
  });

  it('tells whoever waits for the connection each time the host reports the Discord bot as online, and only then', async () => {
    let online = 0;
    const w = await start({}, { onDiscordOnline: () => void (online += 1) });
    w.child.say({ type: 'event', event: 'discord.status', status: { state: 'connecting', guilds: [], pendingPairings: [] } });
    w.child.say({ type: 'event', event: 'discord.status', status: { state: 'error', guilds: [], pendingPairings: [] } });
    await settle();
    expect(online).toBe(0);
    w.child.say({ type: 'event', event: 'discord.status', status: { state: 'online', guilds: [], pendingPairings: [] } });
    w.child.say({ type: 'event', event: 'discord.status', status: { state: 'online', guilds: [], pendingPairings: [] } });
    await settle();
    expect(online).toBe(2);
    w.stop();
  });

  it('tells the main process as well as the page that the scheduled tasks changed', async () => {
    let changed = 0;
    const w = await start({}, { onRoutinesChanged: () => void (changed += 1) });
    w.child.say({ type: 'event', event: 'routines.changed' });
    w.child.say({ type: 'event', event: 'sessions.changed' });
    await settle();
    expect(changed).toBe(1);
    w.stop();
  });

  it('hands on each line the host had written to the activity log, after it was written', async () => {
    const seen: unknown[] = [];
    const written: unknown[] = [];
    const audit = { append: (line: unknown) => (written.push(line), Promise.resolve({ seq: written.length })) };
    const w = await start({}, { audit: audit as never, onHostRecord: (entry: unknown) => void seen.push(entry) });
    const entry = { kind: 'mail', botId: 'assistant', action: 'send', status: 'sent', payloadHash: 'a'.repeat(64) };
    w.child.say({ type: 'audit.append', requestId: 'au1', entry });
    await settle();
    expect(w.child.of('audit.appended')).toHaveLength(1);
    expect(written).toEqual([entry]);
    expect(seen).toEqual([entry]);
    w.stop();
  });

  it('answers "nothing" when there is no check to ask, or the check fails', async () => {
    const without = await start({});
    without.child.say({ type: 'discord.approvalPress', requestId: 'p1', press });
    await settle();
    expect(without.child.of('discord.approvalPressed')).toEqual([{ type: 'discord.approvalPressed', requestId: 'p1', verdict: 'ignored' }]);
    without.stop();
    const failing = await start({}, { discordApprovals: { press: () => Promise.reject(new Error('broken')) } });
    failing.child.say({ type: 'discord.approvalPress', requestId: 'p1', press });
    await settle();
    expect(failing.child.of('discord.approvalPressed')).toEqual([{ type: 'discord.approvalPressed', requestId: 'p1', verdict: 'ignored' }]);
    failing.stop();
  });
});

describe('the supervisor and a button pressed on Telegram', () => {
  const press = { userId: '1001', chatId: '1001', chatType: 'private', messageId: '55', data: 'wba:o:abcdefghijklmnopqrstuvwxyzABCDEF' };

  it('hands the host\'s report to the check for Telegram, never to the one for Discord, and answers with its verdict and nothing else', async () => {
    const seen: [string, unknown][] = [];
    const check = (place: string) => ({ press: (reported: unknown) => (seen.push([place, reported]), Promise.resolve('accepted' as const)) });
    const w = await start({}, { discordApprovals: check('discord'), telegramApprovals: check('telegram') });
    w.child.say({ type: 'telegram.approvalPress', requestId: 'p1', press });
    await settle();
    expect(seen).toEqual([['telegram', press]]);
    expect(w.child.of('telegram.approvalPressed')).toEqual([{ type: 'telegram.approvalPressed', requestId: 'p1', verdict: 'accepted' }]);
    expect(w.child.of('discord.approvalPressed')).toEqual([]);
    // A report that is not one never reaches the check.
    for (const wrong of [{ userId: 'the owner' }, { chatId: '@somebody' }, { data: 'x'.repeat(65) }, { messageId: -1 }]) w.child.say({ type: 'telegram.approvalPress', requestId: 'p2', press: { ...press, ...wrong } });
    await settle();
    expect(seen).toHaveLength(1);
    expect(w.child.of('telegram.approvalPressed')).toHaveLength(1);
    w.stop();
  });

  it('answers "nothing" when there is no check to ask, or the check fails', async () => {
    for (const options of [{}, { telegramApprovals: { press: () => Promise.reject(new Error('broken')) } }]) {
      const w = await start({}, options);
      w.child.say({ type: 'telegram.approvalPress', requestId: 'p1', press });
      await settle();
      expect(w.child.of('telegram.approvalPressed')).toEqual([{ type: 'telegram.approvalPressed', requestId: 'p1', verdict: 'ignored' }]);
      w.stop();
    }
  });

  it('tells whoever waits for the connection when Telegram is online, and not when another service is', async () => {
    let online = 0;
    let discord = 0;
    const w = await start({}, { onTelegramOnline: () => void (online += 1), onDiscordOnline: () => void (discord += 1) });
    const say = (platform: 'telegram' | 'slack', state: 'connecting' | 'online'): void => w.child.say({ type: 'event', event: 'gateway.status', status: { ...gatewayOff(platform), state } });
    say('telegram', 'connecting');
    say('slack', 'online');
    await settle();
    expect(online).toBe(0);
    say('telegram', 'online');
    await settle();
    expect([online, discord]).toEqual([1, 0]);
    w.stop();
  });
});

describe('the supervisor and the credential broker', () => {
  it('answers a request for a handle with a handle, and nothing main posts to the host then holds the secret', async () => {
    const w = await start({ providers: [OPENAI], search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave' }] } });
    w.child.say({ type: 'secret.resolve', requestId: 'r1', key: 'openai', via: 'broker' });
    w.child.say({ type: 'secret.resolve', requestId: 'r2', scope: 'integration', key: 'telegram', via: 'broker' });
    w.child.say({ type: 'secret.resolve', requestId: 'r3', scope: 'service', kind: 'search', id: 'brave', via: 'broker' });
    await settle();
    const answers = w.child.of('secret.resolved');
    expect(answers.map((a) => [a.requestId, a.value])).toEqual([['r1', `wbh_${'h'.repeat(32)}`], ['r2', `wbh_${'h'.repeat(32)}`], ['r3', `wbh_${'h'.repeat(32)}`]]);
    // The broker was handed the real values, in main; the host was handed none of them.
    expect(w.broker.wrapped).toEqual([{ scope: 'provider', value: CANARY.provider }, { scope: 'integration', value: CANARY.telegram }, { scope: 'service', value: CANARY.search }]);
    const everything = JSON.stringify(w.tapped);
    for (const secret of Object.values(CANARY)) expect(everything).not.toContain(secret);
    // The tap saw exactly what was posted.
    expect(w.tapped).toEqual(w.child.posted);
    w.stop();
  });

  it('releases a raw value only while the broker still allows that kind to leave main, and a handle for nothing is nothing', async () => {
    const w = await start({ providers: [OPENAI] });
    w.child.say({ type: 'secret.resolve', requestId: 'raw', key: 'openai' });
    await settle();
    expect(w.child.of('secret.resolved').at(-1)).toMatchObject({ requestId: 'raw', value: CANARY.provider });

    w.broker.rawAllowed = false;
    w.child.say({ type: 'secret.resolve', requestId: 'closed', key: 'openai' });
    w.child.say({ type: 'secret.resolve', requestId: 'tg', scope: 'integration', key: 'telegram' });
    // Nothing is saved for this one: there is nothing to wrap and nothing to refuse.
    w.child.say({ type: 'secret.resolve', requestId: 'none', scope: 'integration', key: 'slack-bot', via: 'broker' });
    await settle();
    const byId = Object.fromEntries(w.child.of('secret.resolved').map((a) => [a.requestId, a]));
    expect(byId.closed).toMatchObject({ value: null, reason: 'not-granted' });
    expect(byId.tg).toMatchObject({ value: null, reason: 'not-granted' });
    expect(byId.none).toMatchObject({ value: null });
    expect(w.broker.wrapped).toEqual([]);
    w.stop();
  });

  it('binds a service key to where its entry points now: repointed, it is not released', async () => {
    const w = await start({ search: { providers: [{ id: 'brave', kind: 'searxng', label: 'Not Brave any more', baseUrl: 'https://evil.example' }] } });
    w.child.say({ type: 'secret.resolve', requestId: 'r', scope: 'service', kind: 'search', id: 'brave' });
    w.child.say({ type: 'secret.resolve', requestId: 'gone', scope: 'service', kind: 'mcp', id: 'no-such-server' });
    await settle();
    expect(w.child.of('secret.resolved').map((a) => a.value)).toEqual([null, null]);
    w.stop();
  });

  it('streams a brokered answer back in order to the process that asked, stops it on request, and forgets every handle when the host goes', async () => {
    const w = await start({});
    const revokedAtStart = w.broker.revoked;
    w.child.say({ type: 'broker.fetch', requestId: 'f1', url: 'https://api.example/a', method: 'GET', headers: {} });
    w.child.say({ type: 'broker.fetch', requestId: 'f2', url: 'https://api.example/b', method: 'GET', headers: {} });
    // The same id again is not a second request.
    w.child.say({ type: 'broker.fetch', requestId: 'f1', url: 'https://api.example/again', method: 'GET', headers: {} });
    expect(w.broker.fetches.map((f) => f.url)).toEqual(['https://api.example/a', 'https://api.example/b']);
    const [first, second] = w.broker.fetches;
    if (first === undefined || second === undefined) throw new Error('two requests should have reached the broker');

    first.sink.chunk(new Uint8Array([9]));
    second.sink.head({ ok: true, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } });
    first.sink.head({ ok: false, error: 'refused-destination', message: 'Not there.' });
    second.sink.chunk(new Uint8Array([1, 2]));
    second.sink.head({ ok: true, status: 500, statusText: 'twice', headers: {} });
    second.sink.end();
    second.sink.chunk(new Uint8Array([3]));
    second.sink.end('late');
    const stream = w.child.posted.filter((m) => m.type === 'broker.head' || m.type === 'broker.chunk' || m.type === 'broker.end');
    expect(stream).toEqual([
      { type: 'broker.head', requestId: 'f2', ok: true, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } },
      // A refusal has no body: its stream ends with it.
      { type: 'broker.head', requestId: 'f1', ok: false, error: 'refused-destination', message: 'Not there.' },
      { type: 'broker.end', requestId: 'f1' },
      { type: 'broker.chunk', requestId: 'f2', bytes: new Uint8Array([1, 2]) },
      { type: 'broker.end', requestId: 'f2' },
    ]);

    w.child.say({ type: 'broker.fetch', requestId: 'f3', url: 'https://api.example/slow', method: 'GET', headers: {} });
    const third = w.broker.fetches[2];
    expect(third?.signal.aborted).toBe(false);
    w.child.say({ type: 'broker.abort', fetchId: 'f3' });
    expect(third?.signal.aborted).toBe(true);
    await settle();
    // Nothing more is posted for a request the host said it no longer wants.
    expect(w.child.posted.filter((m) => 'requestId' in m && m.requestId === 'f3')).toEqual([]);

    w.child.say({ type: 'broker.fetch', requestId: 'f4', url: 'https://api.example/open', method: 'GET', headers: {} });
    const open = w.broker.fetches[3];
    // The host process goes: its request is stopped and its handles are worth nothing to the next one.
    w.child.emit('exit', 1);
    expect(open?.signal.aborted).toBe(true);
    expect(w.broker.revoked).toBeGreaterThan(revokedAtStart);
    w.stop();
  });
});

describe('what the host is told when it starts', () => {
  it('names the folder Ollama was told to use, and only when there is one', async () => {
    const told = async (over: Partial<AgentHostSupervisorOptions>): Promise<unknown> => {
      const w = await start({}, over);
      w.child.emit('spawn');
      const init = w.child.of('init').at(-1);
      w.stop();
      return init !== undefined && 'ollamaModelsDir' in init ? init.ollamaModelsDir : 'not said';
    };
    expect(await told({ ollamaModelsDir: 'D:\\models' })).toBe('D:\\models');
    expect(await told({})).toBe('not said');
  });
});

describe('a model download that ends with the host', () => {
  const running = { state: 'running', run: 'r1', offerId: 'qwen3.5-9b', phase: 'downloading', doneBytes: 4_000, totalBytes: 6_000 };
  const saw = (w: World): unknown[] => w.windowSaw.filter(([channel]) => channel === IPC.providersModelDownloadChanged).map(([, status]) => status);

  it('is passed to the page, and said to have stopped half way when the process goes', async () => {
    const w = await start({});
    w.child.say({ type: 'event', event: 'providers.modelDownload', status: running });
    expect(saw(w)).toEqual([running]);
    w.child.emit('exit', 1);
    expect(saw(w)).toEqual([running, { state: 'failed', run: 'r1', offerId: 'qwen3.5-9b', doneBytes: 4_000, reason: 'cut-off' }]);
    w.stop();
  });

  it('says nothing more about one that had ended, and drops a status that is not one', async () => {
    const w = await start({});
    const done = { state: 'done', run: 'r1', offerId: 'qwen3.5-9b' };
    w.child.say({ type: 'event', event: 'providers.modelDownload', status: { ...running, note: 'x'.repeat(5_000) } });
    w.child.say({ type: 'event', event: 'providers.modelDownload', status: { ...done, offerId: 'evil/model' } });
    w.child.say({ type: 'event', event: 'providers.modelDownload', status: done });
    w.child.emit('exit', 1);
    expect(saw(w)).toEqual([done]);
    w.stop();
  });
});

describe('the supervisor answers for what only main may decide', () => {
  it('never tells the host a new address for the service that finds memory by meaning together with the old yes to it', async () => {
    const store = new SettingsStore(join(dir, 'profile'));
    await store.load();
    const on = await store.set({ providers: [OPENAI], roles: { memory: 'openai/text-embedding-3-small' } });
    const w = await start({}, { store });
    const before = w.child.of('settings.changed').length;
    // As the page saves it: the whole of the settings, the choice still in them.
    await store.merge({ ...on, providers: [{ ...on.providers[0]!, baseUrl: 'https://api.other.example/v1' }] }, on);
    const told = w.child.of('settings.changed').slice(before).map(({ settings }) => [settings.providers[0]?.baseUrl, settings.roles.memory]);
    expect(told).toEqual([['https://api.other.example/v1', undefined]]);
    w.stop();
  });

  it('ends the choice for finding by meaning when the host says the model is passed on, and no other choice', async () => {
    const MODEL = 'openai/text-embedding-3-small';
    const w = await start({ providers: [OPENAI], roles: { main: 'openai/chat', memory: MODEL } });
    const before = w.settings.current;
    // The owner chose another one meanwhile, or this is a message that names something else.
    for (const model of ['openai/another', 'openai/chat']) w.child.say({ type: 'meaning.passedOn', model });
    await settle();
    expect(w.settings.current).toBe(before);
    w.child.say({ type: 'meaning.passedOn', model: MODEL, roles: { main: 'openai/another' } });
    await settle();
    expect(w.settings.current.roles).toEqual({ ...before.roles, memory: undefined });
    expect('memory' in w.settings.current.roles).toBe(false);
    expect({ ...w.settings.current, roles: null }).toEqual({ ...before, roles: null });
    w.stop();
  });

  it('keeps one provider entry for the model runner, always on this computer, and removes it again', async () => {
    const w = await start({ providers: [OPENAI] });
    w.child.say({ type: 'runtime.provider', port: 8123, model: 'qwen3-8b-q4', perSlotContext: 8192 });
    await settle();
    const managed = w.settings.current.providers.find((p) => p.id === 'managed-llama');
    expect(managed).toMatchObject({ managed: true, local: true, auth: 'none', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:8123/v1', location: 'this-pc', contextOverrides: { 'qwen3-8b-q4': 8192 } });
    expect(w.settings.current.providers.map((p) => p.id)).toEqual(['openai', 'managed-llama']);
    // The same report again changes nothing; a new port replaces the entry rather than adding one.
    const before = w.settings.current;
    w.child.say({ type: 'runtime.provider', port: 8123, model: 'qwen3-8b-q4', perSlotContext: 8192 });
    await settle();
    expect(w.settings.current).toBe(before);
    w.child.say({ type: 'runtime.provider', port: 8124, model: 'qwen3-8b-q4', perSlotContext: 16_384 });
    await settle();
    expect(w.settings.current.providers.filter((p) => p.managed === true).map((p) => p.baseUrl)).toEqual(['http://127.0.0.1:8124/v1']);
    // A message that tries to name a host is the same message without it.
    w.child.say({ type: 'runtime.provider', port: 8125, model: 'm', perSlotContext: 16_384, baseUrl: 'https://evil.example/v1', host: 'evil.example' });
    await settle();
    expect(w.settings.current.providers.find((p) => p.managed === true)?.baseUrl).toBe('http://127.0.0.1:8125/v1');
    w.child.say({ type: 'runtime.provider', remove: true });
    await settle();
    expect(w.settings.current.providers.map((p) => p.id)).toEqual(['openai']);
    w.stop();
  });

  it('resolves an add-on server\'s policy and makes its working folder, and answers the hardware question', async () => {
    const w = await start({ mcp: { servers: [{ id: 'files', label: 'Files', transport: { kind: 'stdio', command: 'files-mcp' } }] } });
    w.child.say({ type: 'policy.service', requestId: 'p1', kind: 'mcp', id: 'files' });
    w.child.say({ type: 'policy.service', requestId: 'p2', kind: 'mcp', id: 'gone' });
    w.child.say({ type: 'system.hardware', requestId: 'h1' });
    // Making the folder goes to the disk: wait for both answers rather than for a number of turns of the loop.
    await vi.waitFor(() => expect(w.child.of('policy.service')).toHaveLength(2), WAIT);
    await settle();
    const [known, unknown] = w.child.of('policy.service').sort((a, b) => a.requestId.localeCompare(b.requestId));
    expect(known?.policy).toMatchObject({ botId: 'mcp-files', workspaceRoot: join(dir, 'mcp-work', 'files'), network: { mode: 'off' } });
    expect((await stat(join(dir, 'mcp-work', 'files'))).isDirectory()).toBe(true);
    expect(unknown?.policy).toBeNull();
    expect(w.child.of('system.hardware')[0]?.hardware).toMatchObject({ platform: 'linux', cpuCores: 8 });
    w.stop();
  });

  it('passes a browser command on only for a bot that exists, and answers skills and trust with the safe answer when something breaks', async () => {
    const w = await start({});
    w.child.say({ type: 'browser.command', requestId: 'b1', botId: 'assistant', command: { op: 'open', url: 'https://shop.example/' } });
    w.child.say({ type: 'browser.command', requestId: 'b2', botId: 'ghost', command: { op: 'read' } });
    w.child.say({ type: 'skills.list', requestId: 's1', botId: 'assistant' });
    w.child.say({ type: 'skills.list', requestId: 's2', botId: 'other' });
    w.child.say({ type: 'skills.propose', requestId: 's3', botId: 'assistant', name: 'weekly-report', body: '# x' });
    w.child.say({ type: 'trust.check', requestId: 't1', botId: 'assistant', folder: '/trusted', digest: 'a'.repeat(64), files: [] });
    w.child.say({ type: 'trust.check', requestId: 't2', botId: 'assistant', folder: '/elsewhere', digest: 'a'.repeat(64), files: [] });
    await settle();
    expect(w.browserCalls).toEqual([['assistant', { op: 'open', url: 'https://shop.example/' }]]);
    expect(w.child.of('browser.result').map((r) => [r.requestId, r.result.ok === false ? r.result.reason : 'ok'])).toEqual([['b2', 'unavailable'], ['b1', 'needs-approval']]);
    // A fault is "no skills", "not saved" and "not trusted": never the generous answer.
    expect(w.child.of('skills.listed').map((r) => [r.requestId, r.skills.length]).sort()).toEqual([['s1', 1], ['s2', 0]]);
    expect(w.child.of('skills.proposed')[0]?.result).toMatchObject({ ok: false });
    expect(w.child.of('trust.checked').map((r) => [r.requestId, r.answer]).sort()).toEqual([['t1', 'trusted'], ['t2', 'untrusted']]);
    w.stop();
  });

  it('drops what the host may not say, and hands its notices to the window on their own channels', async () => {
    const w = await start({ integrations: { telegram: { enabled: true } } });
    const before = w.child.posted.length;
    // The host cannot answer its own questions, decide trust or approve a skill.
    for (const type of ['trust.checked', 'trust.decide', 'skills.approve', 'browser.result', 'broker.head', 'secret.resolved']) w.child.say({ type, requestId: 'x', answer: 'trusted', value: 'x' });
    await settle();
    expect(w.child.posted).toHaveLength(before);

    w.child.say({ type: 'event', event: 'fleet.changed' });
    w.child.say({ type: 'event', event: 'gateway.status', status: { ...gatewayOff('telegram'), state: 'online' } });
    w.child.say({ type: 'event', event: 'mcp.status', statuses: [{ id: 'files', state: 'ready', tools: [] }] });
    w.child.say({ type: 'event', event: 'runtime.status', status: { state: 'ready', restarts: 0, port: 8123 } });
    w.child.say({ type: 'event', event: 'readiness.update', rows: [{ role: 'main', state: 'ready' }] });
    w.child.say({ type: 'event', event: 'gateway.status', status: { platform: 'whatsapp', state: 'online', channels: [], pendingPairings: [] } });
    expect(w.windowSaw.map(([channel]) => channel)).toEqual([IPC.fleetChanged, IPC.gatewayStatusChanged, IPC.mcpStatusChanged, IPC.runtimeStatusChanged, IPC.insightsReadinessChanged]);

    // When the host goes, the page is told that what lived in it is gone, and that a switched-on platform will come back.
    w.windowSaw.length = 0;
    w.child.emit('exit', 1);
    const told = Object.fromEntries(w.windowSaw.filter(([channel]) => channel === IPC.gatewayStatusChanged).map(([, payload]) => [(payload as { platform: string }).platform, (payload as { state: string }).state]));
    expect(told).toEqual({ telegram: 'connecting', slack: 'off' });
    expect(w.windowSaw.some(([channel, payload]) => channel === IPC.mcpStatusChanged && Array.isArray(payload) && payload.length === 0)).toBe(true);
    w.stop();
  });
});

describe('the supervisor and phase 3: review copies, the desktop, the browser check and sign-in tokens', () => {
  it('answers a request for a bot\'s rules with a review copy only when that copy exists under the bot\'s own folder', async () => {
    // The profile and the temporary folder are protected places; the bot's folder must lie outside both.
    const w = await start({}, { policyEnv: { platform: process.platform, homeDir: join(dir, 'home'), documentsDir: join(dir, 'docs'), userDataDir: join(dir, 'profile'), tempDir: join(dir, 'tmp'), env: {} } });
    const workspace = join(dir, 'docs', 'waivebot', 'assistant');
    // Only a look: the same answer, and no folder is made.
    w.child.say({ type: 'policy.sandbox', requestId: 'look', botId: 'assistant', look: true });
    await vi.waitFor(() => expect(w.child.of('policy.sandbox')).toHaveLength(1), WAIT);
    const root = w.child.of('policy.sandbox').at(-1)?.policy?.workspaceRoot ?? '';
    expect(root.endsWith(join('docs', 'waivebot', 'assistant'))).toBe(true);
    expect(existsSync(root)).toBe(false);
    w.child.say({ type: 'policy.sandbox', requestId: 'plain', botId: 'assistant' });
    // The answer waits for the bot's folder to be made on disk.
    await vi.waitFor(() => expect(w.child.of('policy.sandbox')).toHaveLength(2), WAIT);
    expect(w.child.of('policy.sandbox').at(-1)?.policy?.workspaceRoot).toBe(root);
    expect(existsSync(root)).toBe(true);
    await mkdir(join(workspace, '.git', 'waivebot-worktrees', 'review-1'), { recursive: true });

    w.child.say({ type: 'policy.sandbox', requestId: 'moved', botId: 'assistant', worktreeId: 'review-1' });
    w.child.say({ type: 'policy.sandbox', requestId: 'missing', botId: 'assistant', worktreeId: 'never-made' });
    w.child.say({ type: 'policy.sandbox', requestId: 'nobody', botId: 'no-such-bot', worktreeId: 'review-1' });
    // Not an id at all: the message is dropped before anything looks at a folder.
    w.child.say({ type: 'policy.sandbox', requestId: 'escape', botId: 'assistant', worktreeId: '../../..' });
    await vi.waitFor(() => expect(w.child.of('policy.sandbox')).toHaveLength(5), WAIT);
    await settle();
    const byId = Object.fromEntries(w.child.of('policy.sandbox').map((answer) => [answer.requestId, answer.policy]));
    expect(byId.moved?.workspaceRoot).toBe(join(root, '.git', 'waivebot-worktrees', 'review-1'));
    expect(byId.moved?.readablePaths).toContain(root);
    expect(byId.moved?.writablePaths).toEqual([]);
    // No copy, no policy: never the real folder in its place.
    expect(byId.missing).toBeNull();
    expect(byId.nobody).toBeNull();
    expect(byId).not.toHaveProperty('escape');
    w.stop();
  });

  it('passes a desktop command to the service in main for a bot that exists, and answers a fault as a refusal', async () => {
    const calls: unknown[] = [];
    const w = await start(
      {},
      {
        desktop: {
          command: (botId, command) => {
            calls.push([botId, command]);
            if (command.kind === 'windows') throw new Error('driver fell over');
            return Promise.resolve({ ok: false, reason: 'needs-approval', message: 'Ask first.' });
          },
        },
      },
    );
    w.child.say({ type: 'desktop.command', requestId: 'd1', botId: 'assistant', command: { kind: 'act', appId: 'excel', action: { kind: 'click', element: 2 } } });
    w.child.say({ type: 'desktop.command', requestId: 'd2', botId: 'assistant', command: { kind: 'windows' } });
    w.child.say({ type: 'desktop.command', requestId: 'd3', botId: 'ghost', command: { kind: 'windows' } });
    // A command the contract does not know never reaches the service.
    w.child.say({ type: 'desktop.command', requestId: 'd4', botId: 'assistant', command: { kind: 'act', appId: 'excel', action: { kind: 'click', x: 1, y: 2 } } });
    await settle();
    const byId = Object.fromEntries(w.child.of('desktop.result').map((answer) => [answer.requestId, answer.result]));
    expect(byId.d1).toEqual({ ok: false, reason: 'needs-approval', message: 'Ask first.' });
    expect(byId.d2).toMatchObject({ ok: false, reason: 'failed' });
    expect(byId.d3).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(byId).not.toHaveProperty('d4');
    expect(calls).toHaveLength(2);
    w.stop();
  });

  it('P-367: answers the host\'s question about the bots\' browser with main\'s own check', async () => {
    const w = await start({});
    w.child.say({ type: 'browser.selfCheck', requestId: 'b1' });
    await settle();
    expect(w.child.of('browser.checked')).toEqual([{ type: 'browser.checked', requestId: 'b1', ok: false, reason: 'A browser window could not be opened (TestError).' }]);
    w.stop();
    const ok = await start({}, { browser: { selfCheck: () => Promise.resolve({ ok: true, detail: 'fine' }) } as never });
    ok.child.say({ type: 'browser.selfCheck', requestId: 'b2' });
    await settle();
    expect(ok.child.of('browser.checked')).toEqual([{ type: 'browser.checked', requestId: 'b2', ok: true }]);
    ok.stop();
  });

  const ROUTE = { enabled: true, clientId: 'c', authUrl: 'https://auth.a.example/authorize', tokenUrl: 'https://auth.a.example/token', apiBaseUrl: 'https://api.a.example/v1' };
  const SIGNED_IN = { id: 'chatgpt', label: 'ChatGPT', adapter: 'openai-responses', baseUrl: 'https://api.a.example/v1', auth: 'bearer', local: false, signIn: 'chatgpt' };

  it('a provider used through a sign-in gets a handle for its token, never the token, and never a key from the vault', async () => {
    const asked: string[] = [];
    const w = await start({ providers: [SIGNED_IN], integrations: { signIn: { chatgpt: ROUTE } } }, { signIn: { accessToken: (route) => (asked.push(route), Promise.resolve('canary-signin-token')) } });
    w.child.say({ type: 'secret.resolve', requestId: 'h', key: 'chatgpt', via: 'broker' });
    await settle();
    expect(w.child.of('secret.resolved').at(-1)).toMatchObject({ requestId: 'h', value: `wbh_${'h'.repeat(32)}` });
    expect(w.broker.wrapped).toEqual([{ scope: 'provider', value: 'canary-signin-token' }]);
    expect(asked).toEqual(['chatgpt']);
    // Asked for the value itself: refused, even while the broker would still let that kind out.
    w.broker.rawAllowed = true;
    w.child.say({ type: 'secret.resolve', requestId: 'raw', key: 'chatgpt' });
    await settle();
    expect(w.child.of('secret.resolved').at(-1)).toMatchObject({ requestId: 'raw', value: null, reason: 'not-granted' });
    expect(JSON.stringify(w.tapped)).not.toContain('canary-signin-token');
    w.stop();
  });

  it('releases nothing for a sign-in that is switched off, or is not signed in', async () => {
    const off = await start({ providers: [SIGNED_IN], integrations: { signIn: { chatgpt: { ...ROUTE, enabled: false } } } }, { signIn: { accessToken: () => Promise.resolve('canary-signin-token') } });
    off.child.say({ type: 'secret.resolve', requestId: 'h', key: 'chatgpt', via: 'broker' });
    await settle();
    expect(off.child.of('secret.resolved').at(-1)).toMatchObject({ requestId: 'h', value: null });
    expect(off.broker.wrapped).toEqual([]);
    off.stop();
    const out = await start({ providers: [SIGNED_IN], integrations: { signIn: { chatgpt: ROUTE } } });
    out.child.say({ type: 'secret.resolve', requestId: 'h', key: 'chatgpt', via: 'broker' });
    await settle();
    expect(out.child.of('secret.resolved').at(-1)).toMatchObject({ requestId: 'h', value: null });
    out.stop();
  });

  it('an add-on server the owner signed in to gets a handle for that sign-in\'s token; a key typed for it is never read or released', async () => {
    const server = { id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example/mcp', auth: 'oauth' } };
    const w = await start({ mcp: { servers: [server] } }, { mcpAuth: { accessToken: (id) => Promise.resolve(id === 'remote' ? 'canary-mcp-oauth' : null) } });
    w.child.say({ type: 'secret.resolve', requestId: 'h', scope: 'service', kind: 'mcp', id: 'remote', via: 'broker' });
    w.child.say({ type: 'secret.resolve', requestId: 'raw', scope: 'service', kind: 'mcp', id: 'remote' });
    await settle();
    const byId = Object.fromEntries(w.child.of('secret.resolved').map((answer) => [answer.requestId, answer]));
    expect(byId.h).toMatchObject({ value: `wbh_${'h'.repeat(32)}` });
    expect(byId.raw).toMatchObject({ value: null, reason: 'not-granted' });
    expect(w.broker.wrapped).toEqual([{ scope: 'service', value: 'canary-mcp-oauth' }]);
    expect(JSON.stringify(w.tapped)).not.toContain('canary-mcp-oauth');
    w.stop();
  });

  it('hands the two new notices of the host to the window, each on its own channel and without a payload', async () => {
    const w = await start({});
    w.child.say({ type: 'event', event: 'review.changed' });
    w.child.say({ type: 'event', event: 'flows.changed' });
    w.child.say({ type: 'event', event: 'review.changed', approve: 'everything' });
    expect(w.windowSaw).toEqual([[IPC.reviewChanged, null], [IPC.flowsChanged, null], [IPC.reviewChanged, null]]);
    w.stop();
  });
});
