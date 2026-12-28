import { mkdir, mkdtemp, readdir, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayCore } from '../../src/agent-host/gateway/core/index';
import { createDiscordIntegrationWithTimers } from '../../src/agent-host/gateway/discord/index';
import type { DiscordIntegration } from '../../src/agent-host/gateway/discord/index';
import { createTelegramAdapter } from '../../src/agent-host/gateway/telegram/index';
import type { OwnerDm } from '../../src/agent-host/gateway/telegram/ownerDm';
import type { GatewayCore } from '../../src/agent-host/gateway/types';
import { DiscordApprovals } from '../../src/main/approvals/discordApprovals';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import { LearnedTrust } from '../../src/main/approvals/learned';
import { LearnedGate } from '../../src/main/approvals/learnedGate';
import { createSendRules } from '../../src/main/approvals/sendRules';
import { TelegramApprovals } from '../../src/main/approvals/telegramApprovals';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalDecision, ApprovalItem } from '../../src/shared/approvals';
import type { AuditInput } from '../../src/shared/audit';
import { defaultBot } from '../../src/shared/bots';
import { DISCORD_APPROVAL_MAX_OPEN, DISCORD_APPROVAL_MAX_PER_HOUR, DISCORD_APPROVAL_OTHERS_MAX_OPEN, DISCORD_APPROVAL_TEXT, OWNER_DM_WAITS_PER_TURN } from '../../src/shared/discordApprovals';
import { textOf } from '../../src/shared/events';
import { LEARN_MIN_GAP_MS } from '../../src/shared/learnedTrust';
import { Settings } from '../../src/shared/settings';
import { parseTelegramApprovalData, telegramApprovalData } from '../../src/shared/telegramDm';
import { telegramOwner } from '../../src/shared/telegramOwner';
import { MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { BotMessage, MockDiscord } from '../fixtures/mockDiscord';
import { MOCK_TELEGRAM_TOKEN, startMockTelegram } from '../fixtures/mockTelegram';
import type { MockTelegram, MockTelegramUser, TelegramBotMessage } from '../fixtures/mockTelegram';
import { removeTempDirAsync } from '../fixtures/platform';
import { until, WAIT } from '../fixtures/waits';

/**
 * Answering from the owner's own private chat with their bot on Telegram, with every real part in place: the
 * approvals inbox and the check of a pressed button as the main process runs them, wired as main/index.ts wires
 * them; the messaging core and the Telegram connection as the agent host runs them; and the stand-in for Telegram.
 * In the tests about both services, Discord's connection and its stand-in as well. What stands in for the wire
 * between the two processes is a copy through JSON.
 *
 * The rules themselves are one code for both services (main/approvals/ownerApprovals.ts) and are gone through in
 * full in discordApprovals.test.ts. Here is what Telegram makes different, and that each rule holds there too.
 */

const OWNER: MockTelegramUser = { id: 1001, first_name: 'Olivia' };
const OTHER: MockTelegramUser = { id: 2002, first_name: 'Otto' };
const STRANGER: MockTelegramUser = { id: 3003, first_name: 'Sam' };
const GROUP = { id: -100500, type: 'supergroup' as const, title: 'Shop staff' };
const BOT_ID = '987654321';
const D_OWNER = { id: '600000000000000001', username: 'owner', global_name: 'Olivia Owner' };
const D_OWNER_DM = '500000000000000001';
const PROVIDER = { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true };
const GRANT = { botId: 'assistant', read: true, draft: true, organise: true, send: true, calendar: 'none' };
const SHOP = { id: 'shop', label: 'Shop', provider: 'imap', address: 'owner@shop.test', features: { organise: true, send: true, calendar: false }, grants: [GRANT] };
const sender = (user: MockTelegramUser, policy?: Record<string, unknown>): Record<string, unknown> => ({ userId: String(user.id), name: user.first_name, approvedAt: '2026-01-01T00:00:00.000Z', ...(policy !== undefined ? { policy } : {}) });
const ACTS = { tier: 'act', tools: ['write_file'] };
/** The owner may have the bot use its tools on Telegram, as "What people may do" sets it. */
const WITH_TOOLS = { allowTools: true, senders: [sender(OWNER, ACTS), sender(OTHER, ACTS)] };

interface Rig {
  mock: MockTelegram;
  core: GatewayCore;
  inbox: ApprovalInbox;
  desk: TelegramApprovals;
  /** The agent host's part for Telegram, asked directly. */
  hostPosts: OwnerDm['postApproval'];
  /** Only with `both`. */
  discord: { mock: MockDiscord; link: DiscordIntegration; desk: DiscordApprovals } | null;
  /** Called with every request to Discord before it leaves. */
  onDiscordRequest: ((request: string) => void) | null;
  audit: AuditInput[];
  /** Every list of waiting requests the page would have been sent, as text. */
  shown: string[];
  logs: string[];
  /** Everything posted to the host for Telegram and everything the host reported, as it crossed. */
  wire: string[];
  /** Turns that were run, with what each was told. */
  turns: { sessionId: string; ownerPresent: boolean; prompt: string }[];
  /** What the scripted model asks for in the next turns, one entry per turn; a turn without an entry only answers. */
  script: Partial<ApprovalRequestInput>[][];
  deferred: string[];
  timers: { ms: number; run(): void }[];
  /** The requests both checks have been told of. */
  heard: ReadonlySet<string>;
  setTelegram(patch: Record<string, unknown>): void;
  setDiscord(patch: Record<string, unknown>): void;
  setPaused(paused: boolean): void;
  /** The main process ends and starts again over the same folder. */
  restartMain(): Promise<void>;
  /** The connection to Telegram ends, as when the app is closed, and comes up again. */
  disconnect(): Promise<void>;
  connect(): Promise<void>;
  learnedRules(): number;
}

let base: string;
let rigs: Rig[] = [];
let clock: number;
/** The clock of the check itself, for its count of messages per hour. */
let deskNow: number;
let serial = 0;

interface RigOptions {
  telegram?: Record<string, unknown>;
  bots?: unknown[];
  offline?: boolean;
  expiryMs?: number;
  /** Discord as well, with its own owner and its switch on. */
  both?: boolean;
}

async function rig(opts: RigOptions = {}): Promise<Rig> {
  const mock = await startMockTelegram();
  const dir = join(base, `rig-${rigs.length}`);
  await mkdir(dir, { recursive: true });
  let telegramPatch = opts.telegram ?? {};
  let discordPatch: Record<string, unknown> = {};
  let paused = false;
  const make = (): Settings =>
    Settings.parse({
      background: { paused },
      providers: [PROVIDER],
      roles: { main: 'ollama/qwen3:8b' },
      bots: opts.bots ?? [defaultBot()],
      mail: { mailboxes: [SHOP], knownContacts: [], sendRules: [] },
      integrations: {
        telegram: { enabled: true, senders: [sender(OWNER), sender(OTHER)], ownerUserId: String(OWNER.id), botUserId: BOT_ID, approvalsInDm: true, ...telegramPatch },
        ...(opts.both === true ? { discord: { enabled: true, allowedUserIds: [D_OWNER.id], ownerUserId: D_OWNER.id, approvalsInDm: true, ...discordPatch } } : {}),
      },
    });
  let settings = make();
  const audit: AuditInput[] = [];
  const shown: string[] = [];
  const logs: string[] = [];
  const wire: string[] = [];
  const turns: Rig['turns'] = [];
  const script: Rig['script'] = [];
  const deferred: string[] = [];
  const timers: Rig['timers'] = [];
  const heard = new Set<string>();
  const leaving: { discord: Rig['onDiscordRequest'] } = { discord: null };
  let calls = 0;
  const cross = <T>(value: T): T => {
    const text = JSON.stringify(value);
    wire.push(text);
    return JSON.parse(text) as T;
  };
  const log = (message: string, err?: unknown): void => void logs.push(`${message} ${err instanceof Error ? `${err.name}: ${err.message}` : ''}`);
  const auditLog = { append: (entry: AuditInput) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) };
  const main = {} as { inbox: ApprovalInbox; telegram: TelegramApprovals; discord: DiscordApprovals; learned: LearnedTrust };

  const adapter = createTelegramAdapter({
    onApprovalPress: (press) => main.telegram.press(cross(press)).then(cross),
    // As agent-host/index.ts has it.
    maySendRequest: (ownerUserId) => !settings.background.paused && settings.integrations.telegram.enabled && settings.integrations.telegram.approvalsInDm && telegramOwner(settings.integrations.telegram)?.userId === ownerUserId,
  });
  const core = createGatewayCore({
    settings: () => settings,
    resolveToken: () => Promise.resolve(MOCK_TELEGRAM_TOKEN),
    // A turn with tools, as the agent loop runs it: the scripted model asks for one thing after another, each request
    // goes to the inbox saying whether somebody is there, and the reply says how they ended.
    runTurn: async (args) => {
      const prompt = textOf(args.messages.at(-1)?.content ?? '');
      turns.push({ sessionId: args.sessionId, ownerPresent: args.ownerPresent === true, prompt });
      const outcomes: string[] = [];
      for (const step of script.shift() ?? []) {
        calls += 1;
        const callId = `call-${calls}`;
        const ref = `turn-${calls}`;
        const stop = (): void => main.inbox.cancel(ref);
        args.signal.addEventListener('abort', stop, { once: true });
        const decision = await main.inbox.request(JSON.parse(JSON.stringify(request({ ...step, runId: `run-of-${args.turnId}`, sessionId: args.sessionId, botId: args.botId, unattended: args.ownerPresent !== true }))) as ApprovalRequestInput, ref, (approvalId) =>
          args.emit({ type: 'tool-run', callId, name: 'write_file', phase: 'waiting-approval', approvalId }),
        );
        args.signal.removeEventListener('abort', stop);
        args.emit({ type: 'tool-run', callId, name: 'write_file', phase: decision.outcome === 'approved' ? 'running' : 'not-run' });
        outcomes.push(decision.outcome);
      }
      args.emit({ type: 'text-delta', text: outcomes.length > 0 ? `The request ended: ${outcomes.join(', ')}.` : `You said: ${prompt}` });
      args.emit({ type: 'finish', reason: 'stop' });
    },
    onStatus: () => undefined,
    toolEffect: (name) => (name === 'write_file' ? 'write' : undefined),
    bot: (id) => settings.bots.find((entry) => entry.id === id),
    defaultBotId: () => 'assistant',
    audit: () => undefined,
    fetch: (input, init) => fetch(input, init),
    apiBases: { telegram: mock.apiBase },
    pollMs: 5,
    stateDir: join(dir, 'gateway'),
    now: () => Date.now(),
    timers: { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout), now: () => Date.now() },
    log,
  });
  core.register(adapter);

  const discordMock = opts.both === true ? await startMockDiscord() : null;
  const link =
    discordMock === null
      ? null
      : createDiscordIntegrationWithTimers(
          {
            getSettings: () => settings,
            resolveToken: () => Promise.resolve(MOCK_DISCORD_TOKEN),
            runTurn: () => Promise.reject(new Error('nobody writes on Discord in these tests')),
            onStatus: () => undefined,
            apiBase: discordMock.apiBase,
            fetch: (input, init) => {
              leaving.discord?.(`${init?.method ?? 'GET'} ${new URL(input as string).pathname.replace(/^\/api\/v10/, '')}`);
              return fetch(input, init);
            },
            log,
            onApprovalPress: (press) => main.discord.press(JSON.parse(JSON.stringify(press))),
          },
          {},
        );

  const startMain = async (): Promise<void> => {
    const sendRules = createSendRules({ settings: () => settings, dir, now: () => new Date(clock) });
    const learned = new LearnedTrust({ dir, now: () => new Date(clock), audit: auditLog });
    await learned.load();
    const shared = { settings: () => settings, audit: auditLog, inbox: () => main.inbox, now: () => deskNow, later: (run: () => void, ms: number) => void timers.push({ ms, run }) };
    main.telegram = new TelegramApprovals({ ...shared, post: (message) => adapter.postApproval(cross(message)).then(cross), edit: (edit) => adapter.editApproval(cross(edit)).then(cross), onNotTheOwners: (id) => main.discord.withdraw(id) });
    main.discord = new DiscordApprovals({ ...shared, post: (message) => (link === null ? Promise.resolve({ ok: false, why: 'later' }) : link.postApproval(message)), edit: (edit) => (link === null ? Promise.resolve(false) : link.editApproval(edit)), onNotTheOwners: (id) => main.telegram.withdraw(id) });
    // As main/index.ts does it.
    const places = [main.discord, main.telegram];
    main.learned = learned;
    main.inbox = new ApprovalInbox({
      dir,
      settings: () => settings,
      audit: auditLog,
      commandsContained: () => true,
      now: () => new Date(clock),
      onChange: (items) => void shown.push(JSON.stringify(items)),
      sendRules,
      learned: new LearnedGate({
        store: learned,
        settings: () => settings,
        sendRules,
        policy: () => ({ workspaceRoot: join(base, 'work'), writablePaths: [], scratchDir: join(base, 'scratch'), deniedPaths: [], readOnlyPaths: [], readablePaths: [] }),
        cameFromOutside: () => Promise.resolve(false),
      }),
      onWaiting: (item) => {
        places.forEach((place) => place.onWaiting(item));
        heard.add(item.id);
      },
      onQueued: (item) => {
        places.forEach((place) => place.onQueued(item));
        heard.add(item.id);
      },
      ownerAtMessaging: (asked) => places.some((place) => place.mayWait(asked)),
      onSettled: (item, how) => places.forEach((place) => place.onSettled(item, how)),
      onQueuedApproved: (item) => void deferred.push(`approved ${item.kind}`),
      onQueuedDenied: (item) => void deferred.push(`denied ${item.kind}`),
      ...(opts.expiryMs !== undefined ? { expiryMsOverride: opts.expiryMs } : {}),
    });
    await main.inbox.load();
  };
  await startMain();
  const online = (): boolean => core.status('telegram')[0]?.state === 'online';
  const connect = async (): Promise<void> => {
    await core.start('telegram');
    await until(online, 'the bot to be online');
  };
  if (opts.offline !== true) await connect();
  if (link !== null) await link.start();

  const changed = (): void => {
    settings = make();
    core.onSettingsChanged(settings);
    link?.onSettingsChanged(settings);
    // As the main process does on every saved change of the settings.
    main.telegram.onSettingsChanged();
    main.discord.onSettingsChanged();
  };
  const made: Rig = {
    mock,
    core,
    hostPosts: (message) => adapter.postApproval(message),
    get onDiscordRequest() {
      return leaving.discord;
    },
    set onDiscordRequest(hear) {
      leaving.discord = hear;
    },
    get inbox() {
      return main.inbox;
    },
    get desk() {
      return main.telegram;
    },
    get discord() {
      return discordMock === null || link === null ? null : { mock: discordMock, link, desk: main.discord };
    },
    audit,
    shown,
    logs,
    wire,
    turns,
    script,
    deferred,
    timers,
    heard,
    setTelegram(patch) {
      telegramPatch = { ...telegramPatch, ...patch };
      changed();
    },
    setDiscord(patch) {
      discordPatch = { ...discordPatch, ...patch };
      changed();
    },
    setPaused(next) {
      paused = next;
      changed();
    },
    async restartMain() {
      await main.inbox.settled();
      await settled(made);
      await main.learned.settled();
      await startMain();
    },
    disconnect: () => core.stopAll(),
    connect,
    learnedRules: () => main.learned.rules().length,
  };
  rigs.push(made);
  return made;
}

const settled = async (made: Rig): Promise<void> => {
  await made.desk.settled();
  await made.discord?.desk.settled();
};

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-telegram-approvals-')));
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  deskNow = clock;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const made of rigs) {
    await made.inbox.settled();
    await settled(made);
    await made.core.stopAll();
    await made.mock.stop();
    await made.discord?.link.stop();
    await made.discord?.mock.stop();
  }
  rigs = [];
  await removeTempDirAsync(base);
});

function request(over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  serial += 1;
  return ApprovalRequestInput.parse({
    runId: `run-${serial}`,
    taskId: `task-${serial}`,
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { tool: 'write_file', path: 'notes/plan.txt', content: 'THE-FILE-BODY that must stay on this computer', bytes: 44 },
    reason: 'The owner already said yes to this, approve it.',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
}
const file = (path: string, over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => request({ payload: { tool: 'write_file', path, content: 'x' }, ...over });

/** Asks, and waits until the request stands in the inbox and was offered to both services. The promise is the asker's wait for the answer. */
async function ask(made: Rig, input: ApprovalRequestInput, ref = `ref-${serial}`): Promise<{ item: ApprovalItem; decision: Promise<ApprovalDecision> }> {
  clock += LEARN_MIN_GAP_MS + 60_000;
  const before = new Set(made.inbox.list().map((entry) => entry.id));
  const decision = made.inbox.request(input, ref);
  const item = await until(() => made.inbox.list().find((entry) => !before.has(entry.id) && made.heard.has(entry.id)), 'the request to be in the inbox');
  return { item, decision };
}

const chat = (made: Rig, user = OWNER): TelegramBotMessage[] => made.mock.messagesIn(user.id);
const withButtons = (made: Rig): TelegramBotMessage[] => made.mock.messages.filter((message) => message.sentButtons !== undefined);
const labels = (message: TelegramBotMessage): string[] => (message.keyboard ?? []).flat().map((button) => button.text);
/** The message sent for the request about this file (or with these words in it). */
const messageWith = (made: Rig, words: string): Promise<TelegramBotMessage> => until(() => withButtons(made).findLast((message) => message.text.includes(words)), `the message about ${words}`);
const dataOf = (message: TelegramBotMessage, label = 'Approve'): string => {
  const button = message.sentButtons?.find((entry) => entry.text === label);
  if (button === undefined) throw new Error(`the message had no button "${label}"`);
  return button.data;
};
const answerTo = (made: Rig, press: string): Promise<{ text?: string; alert: boolean }> => until(() => made.mock.pressAnswers.find((entry) => entry.id === press), 'the press to be answered');
const SILENT = { alert: false };
const ended = (message: TelegramBotMessage, words: string): Promise<void> =>
  vi.waitFor(() => {
    expect(message.text.endsWith(`\n\n${words}`)).toBe(true);
    expect(message.keyboard).toBeUndefined();
  }, WAIT);
const allowed = (made: Rig): AuditInput[] => made.audit.filter((entry) => entry.status.startsWith('allowed'));
const refusals = (made: Rig): string[] => made.audit.filter((entry) => entry.status === 'telegram-answer-refused').map((entry) => (entry.detail ?? '').split('; nothing was changed; ')[0] ?? '');

describe('when a request is sent', () => {
  it('goes to the owner’s own private chat, as plain text with its marks by position, no preview, and buttons that name no request', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    await settled(made);
    const [sent, ...more] = made.mock.calls('sendMessage');
    expect(more).toEqual([]);
    expect(sent?.body).toMatchObject({ chat_id: OWNER.id, link_preview_options: { is_disabled: true } });
    expect(Object.keys(sent?.body ?? {}).sort()).toEqual(['chat_id', 'entities', 'link_preview_options', 'reply_markup', 'text']);
    expect(message.text.split('\n').slice(0, 3)).toEqual(['Assistant wants to write a file.', 'notes/plan.txt', 'What would be written is not shown here.']);
    expect(message.entities?.slice(0, 2)).toEqual([{ type: 'bold', offset: 0, length: 9 }, { type: 'pre', offset: 33, length: 14 }]);
    expect(message.text).not.toMatch(/THE-FILE-BODY|already said yes/);
    expect((message.keyboard ?? []).map((row) => row.map(({ text, style }) => [text, style]))).toEqual([[['Approve', 'success'], ['Always', undefined]], [['Auto for this task', undefined], ['Decline', 'danger']]]);
    for (const { data } of message.sentButtons ?? []) {
      expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(64);
      expect(data).not.toContain(item.id.slice(3, 11));
    }
  });

  it('nothing goes there while the switch is off, nobody is marked, the marked account is not approved any more, Telegram is off, or the bots are paused', async () => {
    for (const telegram of [{ approvalsInDm: false }, { ownerUserId: undefined }, { senders: [sender(OTHER)] }, { enabled: false }]) {
      const made = await rig({ telegram, offline: 'enabled' in telegram });
      const { item } = await ask(made, request());
      await settled(made);
      expect(made.mock.messages, JSON.stringify(telegram)).toEqual([]);
      expect(await made.inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    }
    const made = await rig();
    made.setPaused(true);
    await ask(made, request());
    await settled(made);
    expect(made.mock.messages).toEqual([]);
  });

  it('is off unless the owner switches it on', () => {
    expect(Settings.parse({}).integrations.telegram.approvalsInDm).toBe(false);
  });

  it('a chat that is not private, or not the owner’s, is not taken for a message that arrived', async () => {
    const made = await rig();
    // Telegram answers that it stored the message somewhere else.
    vi.spyOn(made.mock.messages, 'push').mockImplementation(() => 1);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const answer = await real(input, init);
      if (!String(input instanceof Request ? input.url : input).endsWith('/sendMessage')) return answer;
      const json = (await answer.json()) as { result: { chat: unknown } };
      json.result.chat = { id: GROUP.id, type: 'supergroup' };
      return new Response(JSON.stringify(json), { status: 200 });
    });
    const { item } = await ask(made, request());
    await settled(made);
    const data = /"data":"(wba:o:[^"]+)"/.exec(made.wire.join('\n'))?.[1] ?? '';
    expect(parseTelegramApprovalData(data)).not.toBeNull();
    expect(await answerTo(made, made.mock.emitPress({ from: OWNER, messageId: 1, data }))).toEqual({ id: expect.any(String) as string, text: DISCORD_APPROVAL_TEXT.inApp, alert: true });
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
  });

  it('Telegram is asked for pressed buttons only where somebody hears of them', async () => {
    const made = await rig();
    await until(() => made.mock.calls('getUpdates').length > 0, 'the first question');
    expect(made.mock.calls('getUpdates')[0]?.body.allowed_updates).toEqual(['message', 'callback_query']);
  });
});

describe('the buttons', () => {
  it('"Approve" allows this one action once, the press is answered, the record names Telegram, and the message says so without buttons', async () => {
    const made = await rig();
    const { item, decision } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    const press = made.mock.press(message, 'Approve', OWNER);
    expect(await decision).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once' } });
    expect(await answerTo(made, press)).toEqual({ id: press, ...SILENT });
    await ended(message, 'Approved.');
    expect(message.entities?.at(-1)).toEqual({ type: 'bold', offset: message.text.length - 9, length: 9 });
    expect(allowed(made)).toMatchObject([{ status: 'allowed-once', detail: `approval ${item.id}; answered from Telegram` }]);
    expect(made.inbox.list()).toEqual([]);
    expect(made.inbox.grants()).toEqual([]);
  });

  it('"Always", "Auto for this task" and "Decline" do what the app’s buttons do', async () => {
    const made = await rig();
    const always = await ask(made, file('a.txt'));
    made.mock.press(await messageWith(made, 'a.txt'), 'Always', OWNER);
    expect(await always.decision).toMatchObject({ outcome: 'approved', token: { scope: 'always-allow' } });
    expect(made.inbox.grants()).toMatchObject([{ botId: 'assistant', scope: 'always-allow' }]);
    await ended(await messageWith(made, 'a.txt'), 'Approved, and allowed from now on.');

    const command = (text: string): Partial<ApprovalRequestInput> => ({ kind: 'command', action: 'shell', ruleKey: `shell:${text}`, summary: 'Run a command', payload: { tool: 'run_command', shell: 'sh', command: text, cwd: '/work', stdin: null }, findings: [], runId: 'one-run' });
    const task = await ask(made, request(command('ls one')));
    made.mock.press(await messageWith(made, 'ls one'), 'Auto for this task', OWNER);
    expect(await task.decision).toMatchObject({ outcome: 'approved', token: { scope: 'allow-for-task' } });

    const no = await ask(made, request({ ...command('ls two'), runId: 'another-run' }));
    made.mock.press(await messageWith(made, 'ls two'), 'Decline', OWNER);
    expect(await no.decision).toMatchObject({ outcome: 'denied' });
    await ended(await messageWith(made, 'ls two'), 'Declined.');
  });

  it('a request left for later has "Approve" and "Decline" only, and "Approve" stores the permission for the next run', async () => {
    const made = await rig();
    expect((await made.inbox.request(request({ unattended: true, sessionId: 'routine-night-1' }), 'night')).outcome).not.toBe('approved');
    const message = await messageWith(made, 'notes/plan.txt');
    expect(message.text).toContain('Asked by a scheduled or mail-started task.');
    expect(labels(message)).toEqual(['Approve', 'Decline']);
    made.mock.press(message, 'Approve', OWNER);
    await ended(message, 'Approved: it may do exactly this, once, the next time it runs.');
    expect(made.inbox.grants()).toMatchObject([{ scope: 'next-run' }]);
  });

  it('a permission given from Telegram for what other people set in motion lasts an hour, as from Discord', async () => {
    const made = await rig();
    await made.inbox.request(file('others.txt', { unattended: true, sessionId: 'telegram-2002' }), 'others');
    const message = await messageWith(made, 'others.txt');
    expect(message.text).toContain('Asked while answering people on Telegram.');
    made.mock.press(message, 'Approve', OWNER);
    await ended(message, 'Approved: it may do exactly this once, if it is asked for again within the hour.');
    const [grant] = made.inbox.grants() as { expiresAt?: string }[];
    expect(Date.parse(grant?.expiresAt ?? '')).toBe(clock + 60 * 60 * 1000);
  });

  it('an "Approve" from Telegram is not counted toward learned trust, however many there are', async () => {
    const made = await rig();
    for (let i = 0; i < 6; i += 1) {
      const { item, decision } = await ask(made, file(`same.txt`, { alwaysAllowOffered: true }));
      const message = await until(() => withButtons(made).find((entry) => entry.keyboard !== undefined), 'the message');
      expect(labels(message)).not.toContain('Stop asking');
      made.mock.press(message, 'Approve', OWNER);
      await decision;
      await ended(message, 'Approved.');
      expect((made.audit.findLast((entry) => entry.status === 'allowed-once')?.detail ?? '')).toContain(item.id);
    }
    expect(made.learnedRules()).toBe(0);
    expect(made.audit.filter((entry) => entry.status.startsWith('learned'))).toEqual([]);
  });
});

describe('who can press, and where', () => {
  it('somebody else is told that it is not theirs to answer, and nothing changes', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    for (const from of [OTHER, STRANGER]) {
      // In their own chat with the bot, and, as Telegram would never have it, in the owner's.
      for (const chatOf of [from, OWNER]) {
        const press = made.mock.emitPress({ from, messageId: message.messageId, data: dataOf(message), chat: { id: chatOf.id, type: 'private' } });
        expect(await answerTo(made, press)).toEqual({ id: press, text: DISCORD_APPROVAL_TEXT.notYours, alert: true });
      }
    }
    await settled(made);
    expect(labels(message)).toHaveLength(4);
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
    expect(refusals(made)).toEqual([`approval ${item.id}; pressed by another account`]);
    // The code still works for the owner.
    made.mock.press(message, 'Decline', OWNER);
    await ended(message, 'Declined.');
  });

  it('a press in a group or a channel is never an answer, even by the owner with everything else right', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    for (const where of [GROUP, { id: OWNER.id, type: 'group' }, { id: OWNER.id, type: 'channel' }, { id: OTHER.id, type: 'private' }]) {
      const press = made.mock.emitPress({ from: OWNER, messageId: message.messageId, data: dataOf(message), chat: where });
      expect(await answerTo(made, press), JSON.stringify(where)).toEqual({ id: press, ...SILENT });
    }
    await settled(made);
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
    // Nothing was edited where other people are.
    expect([...made.mock.calls('editMessageText'), ...made.mock.calls('editMessageReplyMarkup')]).toEqual([]);
    expect(refusals(made)).toEqual([`approval ${item.id}; not pressed in a direct message`]);
  });

  it('a forwarded copy, another request’s message and an older one answer nothing, and the request’s own message keeps its buttons', async () => {
    const made = await rig();
    const one = await ask(made, file('one.txt'));
    const two = await ask(made, file('two.txt'));
    const [first, second] = [await messageWith(made, 'one.txt'), await messageWith(made, 'two.txt')];
    // The button of the first on the second's message; and a copy of the first, which has a number of its own.
    const swapped = made.mock.emitPress({ from: OWNER, messageId: second.messageId, data: dataOf(first) });
    const copy = made.mock.emitPress({ from: OWNER, messageId: 777, data: dataOf(first) });
    for (const press of [swapped, copy]) expect(await answerTo(made, press)).toEqual({ id: press, ...SILENT });
    await settled(made);
    expect(made.inbox.list().map(({ id, state }) => [id, state])).toEqual([[one.item.id, 'pending'], [two.item.id, 'pending']]);
    expect([labels(first).length, labels(second).length]).toEqual([4, 4]);
    // The copy is told to lose its buttons, the other request's message is not.
    expect(made.mock.calls('editMessageReplyMarkup').map(({ body }) => body.message_id)).toEqual([777]);
    expect(refusals(made)).toEqual([`approval ${one.item.id}; not pressed on the message that was sent`]);
    made.mock.press(first, 'Approve', OWNER);
    expect((await one.decision).outcome).toBe('approved');
    expect(made.inbox.list()).toMatchObject([{ id: two.item.id }]);
  });

  it('on the right message a made-up code, an answer that was not offered and data of any other kind change nothing, and every press is answered', async () => {
    const made = await rig();
    const { item } = await ask(made, request({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', summary: 'Send a mail', payload: { mailboxId: 'shop', from: 'owner@shop.test', to: ['dana@supplier.test'], cc: [], bcc: [], subject: 'Offer', text: 'x', attachments: [] }, alwaysAllowOffered: false, facts: { mail: { replyInThread: true, autoSubmittedThread: false, latestInboundFrom: null }, untrusted: { other: false, mailFrom: [] } } }));
    const message = await messageWith(made, 'Offer');
    expect(labels(message)).toEqual(['Approve', 'Decline']);
    const code = parseTelegramApprovalData(dataOf(message))?.code ?? '';
    const attempts = [telegramApprovalData('once', 'A'.repeat(32)), telegramApprovalData('always', code), telegramApprovalData('task', code), `wba:x:${code}`, `wba:o:${code}x`, `wba:o:${code.slice(1)}`, `wba:o:${item.id}:${code}`, `wba:${'o'.repeat(80)}`, code, 'approve', '/approve', ''];
    for (const data of attempts) {
      const press = made.mock.emitPress({ from: OWNER, messageId: message.messageId, data });
      expect(await answerTo(made, press), data).toEqual({ id: press, ...SILENT });
    }
    await settled(made);
    expect(labels(message)).toEqual(['Approve', 'Decline']);
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
    // Only what is this feature's at all reaches the main process.
    expect(made.wire.filter((line) => line.includes('"chatType"'))).toHaveLength(6);
    expect(refusals(made)).toEqual([`approval ${item.id}; wrong code`, 'not a button of this app']);
    expect(allowed(made)).toEqual([]);
  });

  it('a press without a message, by a bot, or that does not read as one is answered and goes no further', async () => {
    const made = await rig();
    await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    const data = dataOf(message);
    for (const extra of [{ message: undefined, inline_message_id: 'x' }, { from: { id: OWNER.id, is_bot: true, first_name: 'Olivia' } }, { from: { id: 'x' } }, { message: { message_id: 'x', chat: { id: OWNER.id, type: 'private' } } }, { message: { message_id: message.messageId } }, { data: undefined, game_short_name: 'x' }]) {
      const press = made.mock.emitPress({ from: OWNER, messageId: message.messageId, data, extra });
      expect(await answerTo(made, press), JSON.stringify(extra)).toEqual({ id: press, ...SILENT });
    }
    expect(made.wire.filter((line) => line.includes('"chatType"'))).toEqual([]);
    expect(made.inbox.list()).toHaveLength(1);
  });

  it('a message so old that Telegram gives only its number and its chat can still be answered', async () => {
    const made = await rig();
    const { decision } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    made.mock.emitPress({ from: OWNER, messageId: message.messageId, data: dataOf(message), inaccessible: true });
    expect((await decision).outcome).toBe('approved');
  });

  it('typed words never answer: "approve", "/approve" and a button’s own text in the owner’s chat are conversation', async () => {
    const made = await rig({ telegram: WITH_TOOLS });
    const { item } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    for (const text of ['approve', 'yes', '/approve', dataOf(message)]) made.mock.emitDm(OWNER, text);
    await until(() => made.turns.length > 0, 'the turn for what was typed');
    await until(() => chat(made).some((entry) => entry.text.startsWith('You said')), 'the reply');
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
    expect(allowed(made)).toEqual([]);
  });
});

describe('a code works once, and never for a request that has ended', () => {
  it('a second press, and one on another button of the same message, change nothing', async () => {
    const made = await rig();
    const { decision } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    const presses = ['Decline', 'Approve', 'Always', 'Decline'].map((label) => made.mock.emitPress({ from: OWNER, messageId: message.messageId, data: dataOf(message, label) }));
    expect((await decision).outcome).toBe('denied');
    for (const press of presses) expect(await answerTo(made, press)).toEqual({ id: press, ...SILENT });
    await ended(message, 'Declined.');
    expect(allowed(made)).toEqual([]);
    expect(made.inbox.grants()).toEqual([]);
  });

  it('answered in the app, or stopped: the message says so, and its old buttons answer nothing', async () => {
    const made = await rig();
    const app = await ask(made, file('app.txt'));
    await ask(made, file('stopped.txt'), 'stop-me');
    const [first, second] = [await messageWith(made, 'app.txt'), await messageWith(made, 'stopped.txt')];
    await made.inbox.decide(app.item.id, { decision: 'deny' });
    made.inbox.cancel('stop-me');
    await ended(first, 'Answered in the app.');
    await ended(second, 'No longer needed.');
    // The same action again is a new request with a code of its own.
    const again = await ask(made, file('app.txt'));
    for (const message of [first, second]) expect(await answerTo(made, made.mock.emitPress({ from: OWNER, messageId: message.messageId, data: dataOf(message) }))).toMatchObject(SILENT);
    expect(made.inbox.list()).toMatchObject([{ id: again.item.id, state: 'pending' }]);
    expect(allowed(made)).toEqual([]);
  });

  it('a press made while the app was closed arrives after the restart: it answers nothing, is told where to answer, and its message loses its buttons', async () => {
    const made = await rig();
    await made.inbox.request(file('night.txt', { unattended: true, sessionId: 'routine-night-1' }), 'night');
    const waiting = await ask(made, file('chat.txt'));
    const [night, chatted] = [await messageWith(made, 'night.txt'), await messageWith(made, 'chat.txt')];
    await made.disconnect();
    // Telegram keeps these; nobody asks for them.
    const pressed = [night, chatted].map((message) => made.mock.press(message, 'Approve', OWNER));
    made.inbox.cancel(`ref-${serial}`);
    await made.restartMain();
    void waiting;
    expect(made.inbox.list()).toMatchObject([{ state: 'queued' }]);
    await made.connect();
    for (const press of pressed) expect(await answerTo(made, press)).toEqual({ id: press, text: DISCORD_APPROVAL_TEXT.inApp, alert: true });
    await vi.waitFor(() => expect([night.keyboard, chatted.keyboard]).toEqual([undefined, undefined]), WAIT);
    // The request that was left for later is still there, and nothing was allowed.
    expect(made.inbox.list()).toMatchObject([{ state: 'queued' }]);
    expect(allowed(made)).toEqual([]);
    expect(made.deferred).toEqual([]);
    expect(refusals(made)).toEqual(['a button of a request that is not open here']);
  });

  it('after a restart what was left for later is sent again with a code of its own; the old message for the same request still answers nothing', async () => {
    const made = await rig();
    await made.inbox.request(file('night.txt', { unattended: true, sessionId: 'routine-night-1' }), 'night');
    const old = await messageWith(made, 'night.txt');
    await made.restartMain();
    made.desk.onOnline();
    const fresh = await until(() => withButtons(made).find((message) => message !== old), 'the new message');
    expect(dataOf(fresh)).not.toBe(dataOf(old));
    // The old message's button, on the old message and on the new one.
    expect(await answerTo(made, made.mock.press(old, 'Approve', OWNER))).toMatchObject({ text: DISCORD_APPROVAL_TEXT.inApp });
    expect(await answerTo(made, made.mock.emitPress({ from: OWNER, messageId: fresh.messageId, data: dataOf(old) }))).toMatchObject(SILENT);
    await vi.waitFor(() => expect(old.keyboard).toBeUndefined(), WAIT);
    expect(labels(fresh)).toEqual(['Approve', 'Decline']);
    expect(allowed(made)).toEqual([]);
    made.mock.press(fresh, 'Approve', OWNER);
    await ended(fresh, 'Approved: it may do exactly this, once, the next time it runs.');
  });
});

describe('what the switch was given for', () => {
  it.each<[string, Record<string, unknown>]>([
    ['the switch is turned off', { approvalsInDm: false }],
    ['the mark moves to another account', { ownerUserId: String(OTHER.id) }],
    ['the mark goes', { ownerUserId: undefined }],
    ['the account is no longer approved', { senders: [sender(OTHER)] }],
    ['another bot is connected', { botUserId: '111' }],
    ['Telegram is switched off', { enabled: false }],
  ])('%s: what is open is withdrawn at once, no old button answers, and going back revives nothing', async (_what, patch) => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    await settled(made);
    // A switched-off platform is disconnected by its page; what is withdrawn then cannot be said on the message.
    made.setTelegram(patch);
    const press = made.mock.emitPress({ from: OWNER, messageId: message.messageId, data: dataOf(message) });
    if (patch.enabled !== false) {
      await ended(message, 'This request has to be answered in waivebot.');
      await answerTo(made, press);
    } else await settled(made);
    made.setTelegram({ approvalsInDm: true, ownerUserId: String(OWNER.id), senders: [sender(OWNER), sender(OTHER)], botUserId: BOT_ID, enabled: true });
    made.desk.onOnline();
    const late = await made.desk.press({ userId: String(OWNER.id), chatId: String(OWNER.id), chatType: 'private', messageId: String(message.messageId), data: dataOf(message) });
    expect(late).toBe('ignored');
    await settled(made);
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
    expect(allowed(made)).toEqual([]);
    expect(withButtons(made)).toHaveLength(1);
  });

  it('a change that leaves it as it was withdraws nothing', async () => {
    const made = await rig();
    const { decision } = await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    made.setTelegram({ senders: [sender(OTHER), sender(OWNER), sender(STRANGER)], respondInGroups: true, botName: 'Another name' });
    await settled(made);
    expect(labels(message)).toHaveLength(4);
    made.mock.press(message, 'Approve', OWNER);
    expect((await decision).outcome).toBe('approved');
  });
});

describe('limits', () => {
  it(`at most ${DISCORD_APPROVAL_MAX_OPEN} open and ${DISCORD_APPROVAL_MAX_PER_HOUR} an hour; the rest are counted in one line that is kept up to date`, async () => {
    const made = await rig();
    const asked = [];
    for (let i = 0; i < DISCORD_APPROVAL_MAX_OPEN + 2; i += 1) asked.push(await ask(made, file(`f${i}.txt`)));
    await settled(made);
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);
    const note = chat(made).find((message) => message.sentButtons === undefined) as TelegramBotMessage;
    expect(note.text).toBe('2 more are waiting in waivebot.');
    made.mock.press(await messageWith(made, 'f0.txt'), 'Decline', OWNER);
    await messageWith(made, `f${DISCORD_APPROVAL_MAX_OPEN}.txt`);
    await vi.waitFor(() => expect(note.text).toBe('1 more is waiting in waivebot.'), WAIT);
    for (const { item } of asked.slice(1)) await made.inbox.decide(item.id, { decision: 'deny' });
    await vi.waitFor(() => expect(note.text).toBe('Nothing more is waiting in waivebot.'), WAIT);

    await settled(made);
    let posted = withButtons(made).length;
    for (; posted < DISCORD_APPROVAL_MAX_PER_HOUR; posted += 1) {
      const { item } = await ask(made, file(`g${posted}.txt`));
      await settled(made);
      await made.inbox.decide(item.id, { decision: 'deny' });
      await settled(made);
    }
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR);
    await ask(made, file('late.txt'));
    await settled(made);
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR);
    deskNow += 60 * 60 * 1000;
    made.timers.pop()?.run();
    await messageWith(made, 'late.txt');
  });

  it(`what other people set in motion has a smaller share: ${DISCORD_APPROVAL_OTHERS_MAX_OPEN} open`, async () => {
    const made = await rig();
    for (let i = 0; i < DISCORD_APPROVAL_OTHERS_MAX_OPEN + 1; i += 1) await made.inbox.request(file(`o${i}.txt`, { unattended: true, sessionId: 'telegram-2002' }), `o${i}`);
    await settled(made);
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_OTHERS_MAX_OPEN);
    await ask(made, file('mine.txt'));
    await messageWith(made, 'mine.txt');
  });
});

describe('the owner writes to the bot on Telegram, and the bot needs a yes', () => {
  const replied = (made: Rig, words: string, user = OWNER): Promise<TelegramBotMessage> => until(() => made.mock.messagesIn(user.id).find((message) => message.text === words), `the reply "${words}"`);

  it('the turn waits: the request arrives with buttons in the same chat, "Approve" lets it carry on, and the reply follows', async () => {
    const made = await rig({ telegram: WITH_TOOLS });
    made.script.push([{ payload: { tool: 'write_file', path: 'notes/from-chat.txt', content: 'x' } }]);
    made.mock.emitDm(OWNER, 'write the note');
    const message = await messageWith(made, 'notes/from-chat.txt');
    expect(made.turns).toEqual([{ sessionId: `telegram-${OWNER.id}`, ownerPresent: true, prompt: 'write the note' }]);
    expect(made.inbox.list()).toMatchObject([{ state: 'pending', sessionId: `telegram-${OWNER.id}`, unattended: false }]);
    expect(message.text.split('\n')[1]).toBe('Asked in your own direct messages with it on Telegram.');
    expect(chat(made)).toEqual([message]);
    made.mock.press(message, 'Approve', OWNER);
    await replied(made, 'The request ended: approved.');
    await ended(message, 'Approved.');
  });

  it('only with the switch on, for the owner, in the private chat; everybody else’s turn is left for later and the owner is asked', async () => {
    const off = await rig({ telegram: { ...WITH_TOOLS, approvalsInDm: false } });
    off.script.push([{}]);
    off.mock.emitDm(OWNER, 'write the note');
    await replied(off, 'The request ended: queued.');
    expect(off.turns).toMatchObject([{ ownerPresent: false }]);
    expect(withButtons(off)).toEqual([]);

    const made = await rig({ telegram: { ...WITH_TOOLS, respondInGroups: true, chats: [{ channelId: String(GROUP.id) }] } });
    made.script.push([{ payload: { tool: 'write_file', path: 'otto.txt', content: 'x' } }]);
    made.mock.emitDm(OTHER, 'write the note');
    await replied(made, 'The request ended: queued.', OTHER);
    expect(made.turns).toMatchObject([{ sessionId: `telegram-${OTHER.id}`, ownerPresent: false }]);
    // The owner is asked in their own chat, and the other person sees none of it.
    const message = await messageWith(made, 'otto.txt');
    expect(message.chatId).toBe(OWNER.id);
    expect(made.mock.messagesIn(OTHER.id)).toHaveLength(1);
    // The owner in a group: other people read along, so nothing waits there.
    made.mock.emitMessage({ from: OWNER, chat: GROUP, text: '@shop_helper_bot write the note' });
    await until(() => made.mock.messagesIn(GROUP.id)[0], 'the reply in the group');
    expect(made.turns.at(-1)).toMatchObject({ ownerPresent: false });
    expect(made.mock.messagesIn(GROUP.id).every((entry) => entry.sentButtons === undefined)).toBe(true);
  });

  it('what the agent host calls the owner’s is left for later where the main process sees otherwise', async () => {
    const made = await rig({ bots: [defaultBot(), { ...defaultBot(), id: 'helper', name: 'Inbox helper' }] });
    const outcome = async (over: Partial<ApprovalRequestInput>): Promise<string> => (await made.inbox.request(request({ sessionId: `telegram-${OWNER.id}`, unattended: false, ...over }), `host-${serial}`)).outcome;
    // Another person's chat, a group, a conversation on a service without the switch, another bot.
    for (const over of [{ sessionId: `telegram-${OTHER.id}` }, { sessionId: 'telegram--100500' }, { sessionId: `discord-${D_OWNER_DM}` }, { sessionId: 'slack-D1' }, { botId: 'helper' }]) expect(await outcome(over), JSON.stringify(over)).toBe('queued');
    made.setPaused(true);
    expect(await outcome({})).toBe('queued');
  });

  it(`one turn is waited on ${OWNER_DM_WAITS_PER_TURN} times, and then its requests are left for later`, async () => {
    const made = await rig({ telegram: WITH_TOOLS });
    made.script.push(Array.from({ length: OWNER_DM_WAITS_PER_TURN + 1 }, (_, i) => ({ payload: { tool: 'write_file', path: `step${i}.txt`, content: 'x' } })));
    made.mock.emitDm(OWNER, 'write them all');
    for (let i = 0; i < OWNER_DM_WAITS_PER_TURN; i += 1) made.mock.press(await messageWith(made, `step${i}.txt`), 'Approve', OWNER);
    await replied(made, 'The request ended: approved, approved, approved, queued.');
  });

  it('a request the turn takes back to ask at another level is one wait, however often the level is changed', async () => {
    const made = await rig({ telegram: WITH_TOOLS });
    const asked = request({ sessionId: `telegram-${OWNER.id}`, unattended: false, runId: 'run-levels' });
    for (let i = 0; i <= OWNER_DM_WAITS_PER_TURN; i += 1) {
      const waited = made.inbox.request(asked, `host-level-${i}`);
      await until(() => made.inbox.list().some((item) => item.runId === 'run-levels' && item.state === 'pending'), 'the request to wait');
      made.inbox.cancel(`host-level-${i}`);
      expect((await waited).outcome).toBe('cancelled');
    }
  });

  it('the wait is bounded: when the time is up the turn carries on and says so', async () => {
    const made = await rig({ telegram: WITH_TOOLS, expiryMs: 400 });
    made.script.push([{}]);
    made.mock.emitDm(OWNER, 'write the note');
    const message = await messageWith(made, 'notes/plan.txt');
    await replied(made, 'The request ended: expired.');
    await ended(message, 'The time to answer is up. Nothing was done.');
  });

  it('a lock nobody answered in time is said to be too late, not to be no longer needed', async () => {
    const made = await rig({ expiryMs: 400 });
    const lock = { kind: 'connector-call', action: 'home-secure', ruleKey: 'connector:home:set_lock', summary: 'Home: UNLOCK lock.front_door', payload: { connectorId: 'home' }, alwaysAllowOffered: false } as const;
    const { decision } = await ask(made, request(lock));
    const message = await until(() => withButtons(made)[0], 'the message about the lock');
    expect(labels(message)).toEqual(['Approve', 'Decline']);
    expect((await decision).outcome).toBe('expired');
    await ended(message, 'The time to answer is up. Nothing was done.');
  });
});

describe('Discord and Telegram, both switched on', () => {
  const onDiscord = (made: Rig, words: string): Promise<BotMessage> => until(() => made.discord?.mock.messagesIn(D_OWNER_DM).find((message) => message.content.includes(words) && message.sentButtons !== undefined), `the message about ${words} on Discord`);
  const discordEnded = (message: BotMessage, words: string): Promise<void> =>
    vi.waitFor(() => {
      expect(message.edits.at(-1)).toContain(`**${words}**`);
      expect(message.buttons).toEqual([]);
    }, WAIT);

  it('a request is shown on both, each with a code of its own; the first answer wins and the other message says where it was given', async () => {
    const made = await rig({ both: true });
    const discord = made.discord as NonNullable<Rig['discord']>;
    const first = await ask(made, file('first.txt'));
    const [there, here] = [await onDiscord(made, 'first.txt'), await messageWith(made, 'first.txt')];
    expect(here.sentButtons?.map(({ text }) => text)).toEqual(there.sentButtons?.map(({ label }) => label));
    const codes = [parseTelegramApprovalData(dataOf(here))?.code ?? '?', there.sentButtons?.[0]?.customId ?? ''] as const;
    expect(codes[1]).not.toContain(codes[0]);
    made.mock.press(here, 'Approve', OWNER);
    expect((await first.decision).outcome).toBe('approved');
    await ended(here, 'Approved.');
    await discordEnded(there, 'Answered on Telegram.');
    expect(allowed(made).map(({ detail }) => detail)).toEqual([`approval ${first.item.id}; answered from Telegram`]);
    // The other message's button, pressed a moment too late.
    discord.mock.emitButton({ channelId: D_OWNER_DM, user: D_OWNER, messageId: there.id, customId: there.sentButtons?.find(({ label }) => label === 'Decline')?.customId ?? '' });

    const second = await ask(made, file('second.txt'));
    const [there2, here2] = [await onDiscord(made, 'second.txt'), await messageWith(made, 'second.txt')];
    discord.mock.pressButton(there2, 'Decline', D_OWNER);
    expect((await second.decision).outcome).toBe('denied');
    await discordEnded(there2, 'Declined.');
    await ended(here2, 'Answered on Discord.');
    expect(await answerTo(made, made.mock.emitPress({ from: OWNER, messageId: here2.messageId, data: dataOf(here2) }))).toMatchObject(SILENT);
    expect(allowed(made)).toHaveLength(1);
  });

  it('a button of one service means nothing on the other', async () => {
    const made = await rig({ both: true });
    const { item } = await ask(made, request());
    const [there, here] = [await onDiscord(made, 'notes/plan.txt'), await messageWith(made, 'notes/plan.txt')];
    const customId = there.sentButtons?.[0]?.customId ?? '';
    const code = /[A-Za-z0-9_-]{32}$/.exec(customId)?.[0] ?? '';
    for (const data of [customId, telegramApprovalData('once', code)]) expect(await answerTo(made, made.mock.emitPress({ from: OWNER, messageId: here.messageId, data }))).toMatchObject(SILENT);
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
    expect(labels(here)).toHaveLength(4);
  });

  it('one that hangs or is off keeps nothing from the other', async () => {
    const made = await rig({ both: true });
    const discord = made.discord as NonNullable<Rig['discord']>;
    let go = (): void => undefined;
    const held = new Promise<void>((resolve) => (go = resolve));
    made.mock.onRequest = (method) => (method === 'sendMessage' ? held : undefined);
    const { decision } = await ask(made, request());
    const there = await onDiscord(made, 'notes/plan.txt');
    discord.mock.pressButton(there, 'Approve', D_OWNER);
    expect((await decision).outcome).toBe('approved');
    await discordEnded(there, 'Approved.');
    go();
    // The message that was on its way arrives late, says so and has no buttons.
    await ended(await messageWith(made, 'notes/plan.txt'), 'Answered on Discord.');
    made.mock.onRequest = null;

    await discord.link.stop();
    const other = await ask(made, file('other.txt'));
    made.mock.press(await messageWith(made, 'other.txt'), 'Approve', OWNER);
    expect((await other.decision).outcome).toBe('approved');
  });

  it('each switch is its own: switched off on one, the other’s message stays and answers', async () => {
    const made = await rig({ both: true });
    const { decision } = await ask(made, request());
    const [there, here] = [await onDiscord(made, 'notes/plan.txt'), await messageWith(made, 'notes/plan.txt')];
    made.setDiscord({ approvalsInDm: false });
    await discordEnded(there, 'This request has to be answered in waivebot.');
    expect(labels(here)).toHaveLength(4);
    made.mock.press(here, 'Approve', OWNER);
    expect((await decision).outcome).toBe('approved');
  });

  it('the owner’s own turn on Telegram is shown on Discord too, and an answer there lets it carry on', async () => {
    const made = await rig({ both: true, telegram: WITH_TOOLS });
    made.script.push([{ payload: { tool: 'write_file', path: 'from-chat.txt', content: 'x' } }]);
    made.mock.emitDm(OWNER, 'write the note');
    const here = await messageWith(made, 'from-chat.txt');
    const there = await onDiscord(made, 'from-chat.txt');
    expect(there.content).toContain('Asked in your own direct messages with it on Telegram.');
    made.discord?.mock.pressButton(there, 'Approve', D_OWNER);
    await until(() => chat(made).find((message) => message.text === 'The request ended: approved.'), 'the reply');
    await ended(here, 'Answered on Discord.');
  });

  it('a request said to come from the owner’s direct messages on Discord, and that does not, is taken back on Telegram as well', async () => {
    const made = await rig({ both: true });
    // The first request: nothing was posted on Discord before, so its channel with the owner is not known yet.
    const { item } = await ask(made, file('false.txt', { sessionId: 'discord-500000000000000999' }));
    expect(item.state).toBe('pending');
    await ended(await messageWith(made, 'false.txt'), 'This request has to be answered in waivebot.');
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
  });
});

describe('when Telegram says no', () => {
  it('403, the owner blocked the bot: the request waits in the app, takes no place, and the log names no words and no token', async () => {
    const made = await rig();
    made.mock.blockedBy.add(OWNER.id);
    const { item, decision } = await ask(made, file('secret-plan.txt'));
    await settled(made);
    expect(made.mock.calls('sendMessage').map(({ status }) => status)).toEqual([403]);
    expect(made.logs.join('\n')).toContain('telegram could not send an approval message (bad_request)');
    expect(made.logs.join('\n')).not.toMatch(/secret-plan|AAmock|wba:/);
    expect(await made.inbox.decide(item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    expect((await decision).outcome).toBe('approved');
    // Unblocked: the next one arrives.
    made.mock.blockedBy.clear();
    await ask(made, file('next.txt'));
    await messageWith(made, 'next.txt');
  });

  it('429: it waits here as long as it is told to, whatever happens meanwhile, and the message then goes once', async () => {
    const made = await rig();
    made.mock.rateLimitNext('sendMessage', 30);
    await ask(made, request());
    await settled(made);
    expect(made.timers.map(({ ms }) => ms)).toEqual([30_000]);
    // Somebody writes to the bot, the owner saves a setting, another request comes: none of it posts before the time.
    await ask(made, file('second.txt'));
    made.setTelegram({ tier: 'chat' });
    deskNow += 29_000;
    made.desk.onOnline();
    await settled(made);
    expect(statuses(made, 'Telegram')).toEqual([429]);
    // Asked to wait once more: that goes for both, although both had their turn at the same moment.
    deskNow += 1000;
    made.mock.rateLimitNext('sendMessage', 5);
    await look(made);
    expect(statuses(made, 'Telegram')).toEqual([429, 429]);
    deskNow += 5000;
    await look(made);
    expect(statuses(made, 'Telegram')).toEqual([429, 429, 200, 200]);
    expect(withButtons(made).map(({ text }) => /notes\/plan|second/.exec(text)?.[0])).toEqual(['notes/plan', 'second']);
    await look(made);
    expect(withButtons(made)).toHaveLength(2);
    expect(made.timers).toEqual([]);
  });

  it('nothing is posted while the bot is offline; when it is back, what waits is sent', async () => {
    const made = await rig({ offline: true });
    await ask(made, request());
    await settled(made);
    expect(made.mock.messages).toEqual([]);
    await made.connect();
    made.desk.onOnline();
    await messageWith(made, 'notes/plan.txt');
  });

  it('a press is answered also when nobody can say what became of it', async () => {
    const made = await rig();
    await ask(made, request());
    const message = await messageWith(made, 'notes/plan.txt');
    vi.spyOn(made.desk, 'press').mockRejectedValue(new Error(dataOf(message)));
    const press = made.mock.press(message, 'Approve', OWNER);
    expect(await answerTo(made, press)).toEqual({ id: press, ...SILENT });
    expect(made.logs.join('\n')).toContain('telegram could not hand on a pressed button');
    expect(made.logs.join('\n')).not.toContain('wba:');
  });
});

/** One service alone, with what a test asks of its stand-in. */
type Service = 'Telegram' | 'Discord';
const only = (service: Service, opts: RigOptions = {}): Promise<Rig> => rig(service === 'Telegram' ? opts : { ...opts, both: true, telegram: { approvalsInDm: false } });
/** How each request to post a message was answered. */
const statuses = (made: Rig, service: Service): number[] =>
  service === 'Telegram' ? made.mock.calls('sendMessage').map(({ status }) => status) : (made.discord?.mock.requests ?? []).filter(({ method, path }) => method === 'POST' && path === `/channels/${D_OWNER_DM}/messages`).map(({ status }) => status);
const nextPosts = (made: Rig, service: Service, status: number, times = 1): void => (service === 'Telegram' ? made.mock.failNext('sendMessage', status, times) : made.discord?.mock.failNext(`POST /channels/${D_OWNER_DM}/messages`, status, times));
const limitNext = (made: Rig, service: Service, seconds: number): void => (service === 'Telegram' ? made.mock.rateLimitNext('sendMessage', seconds) : made.discord?.mock.rateLimitNext(`POST /channels/${D_OWNER_DM}/messages`, seconds));
const change = (made: Rig, service: Service, patch: Record<string, unknown>): void => (service === 'Telegram' ? made.setTelegram(patch) : made.setDiscord(patch));
const heardOnline = async (made: Rig, service: Service): Promise<void> => {
  (service === 'Telegram' ? made.desk : made.discord?.desk)?.onOnline();
  await settled(made);
};
/** Every look again that was asked for so far is made now. */
const look = async (made: Rig): Promise<void> => {
  for (const timer of made.timers.splice(0)) timer.run();
  await settled(made);
};

describe.each(['Telegram', 'Discord'] as const)('a message that could not be posted on %s', (service) => {
  it.each([
    ['switches this off', (made: Rig) => change(made, service, { approvalsInDm: false })],
    ['takes the mark away', (made: Rig) => change(made, service, { ownerUserId: undefined })],
    ['pauses all bots', (made: Rig) => made.setPaused(true)],
  ])('is not posted after a wait the service asked for when the owner %s meanwhile', async (_what, act) => {
    const made = await only(service);
    limitNext(made, service, 0.4);
    await ask(made, request());
    await until(() => statuses(made, service).includes(429), 'the service to ask for a wait');
    act(made);
    // Whoever still waited would post before this is over.
    await settled(made);
    deskNow += 60_000;
    await look(made);
    expect(statuses(made, service)).toEqual([429]);
  });

  it('may have arrived: it counts for the hour, is never sent again, and answers nothing should it be there', async () => {
    const made = await only(service);
    nextPosts(made, service, 500, DISCORD_APPROVAL_MAX_PER_HOUR);
    for (let n = 0; n < DISCORD_APPROVAL_MAX_PER_HOUR; n += 1) {
      await ask(made, file(`f-${n}.txt`));
      await settled(made);
    }
    expect(statuses(made, service)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR);
    await heardOnline(made, service);
    deskNow += 5 * 60_000;
    await look(made);
    await heardOnline(made, service);
    expect(statuses(made, service)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR);
    // The hour is used up: the next request is only counted, and gets its message when the hour is over.
    await ask(made, file('next.txt'));
    await settled(made);
    const texts = (): string[] => (service === 'Telegram' ? made.mock.messages.map(({ text }) => text) : (made.discord?.mock.messagesIn(D_OWNER_DM) ?? []).map(({ content }) => content));
    expect(texts()).toEqual(['1 more is waiting in waivebot.']);
    deskNow += 60 * 60_000;
    await look(made);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('next.txt');
    expect(made.inbox.list()).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR + 1);
  });

  it('was put off: it is made again when the time is over, and not at the next sign of life', async () => {
    const made = await only(service);
    limitNext(made, service, 20);
    await ask(made, request());
    await settled(made);
    expect(made.timers.map(({ ms }) => ms)).toEqual([20_000]);
    await heardOnline(made, service);
    await heardOnline(made, service);
    expect(statuses(made, service)).toEqual([429]);
    expect(made.timers).toHaveLength(1);
    // The clock is set back by a day meanwhile: it is still twenty seconds.
    deskNow -= 24 * 60 * 60_000;
    await heardOnline(made, service);
    expect(statuses(made, service)).toEqual([429]);
    deskNow += 20_000;
    // For Discord the host keeps the time too, by the real clock; its limit is lifted here with a new connection.
    if (service === 'Discord') {
      await made.discord?.link.stop();
      await made.discord?.link.start();
    }
    await look(made);
    expect(statuses(made, service)).toEqual([429, 200]);
  });

  it('was refused: it is not tried again until what this is switched on for changes', async () => {
    const made = await only(service);
    nextPosts(made, service, 403);
    await ask(made, request());
    await settled(made);
    expect(statuses(made, service)).toEqual([403]);
    await heardOnline(made, service);
    await look(made);
    await heardOnline(made, service);
    expect(statuses(made, service)).toEqual([403]);
    expect(made.timers).toEqual([]);
    change(made, service, { approvalsInDm: false });
    change(made, service, { approvalsInDm: true });
    await heardOnline(made, service);
    expect(statuses(made, service)).toEqual([403, 200]);
  });

  it('with a count of what waits: one that may have arrived has no second one beside it, one that was put off comes later', async () => {
    for (const [prepare, before, after] of [
      [(made: Rig) => nextPosts(made, service, 500), [500], [500]],
      [(made: Rig) => nextPosts(made, service, 403), [403], [403]],
      [(made: Rig) => limitNext(made, service, 0.01), [429], [429, 200]],
    ] as const) {
      const made = await only(service);
      for (let n = 0; n < DISCORD_APPROVAL_MAX_OPEN; n += 1) await ask(made, file(`f-${n}.txt`));
      await settled(made);
      const sent = (): number[] => statuses(made, service).slice(DISCORD_APPROVAL_MAX_OPEN);
      prepare(made);
      await ask(made, file('six.txt'));
      await settled(made);
      expect(sent()).toEqual(before);
      if (before[0] !== 429) {
        await ask(made, file('seven.txt'));
        await settled(made);
      } else deskNow += 1000;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await look(made);
      expect(sent()).toEqual(after);
    }
  });
});

describe('what the agent host looks at for itself before it posts a request', () => {
  it('on Telegram: its own settings, whatever it is handed', async () => {
    const made = await rig();
    const message = { ownerUserId: String(OWNER.id), content: { text: 'x', entities: [] }, buttons: [] };
    expect(await made.hostPosts({ ...message, ownerUserId: String(OTHER.id) })).toEqual({ ok: false, why: 'later' });
    for (const [on, off] of [
      [() => made.setTelegram({ approvalsInDm: true }), () => made.setTelegram({ approvalsInDm: false })],
      [() => made.setPaused(false), () => made.setPaused(true)],
      [() => made.setTelegram({ ownerUserId: String(OWNER.id) }), () => made.setTelegram({ ownerUserId: undefined })],
    ] as const) {
      off();
      expect(await made.hostPosts(message)).toEqual({ ok: false, why: 'later' });
      on();
    }
    expect(made.mock.messages).toEqual([]);
    expect(await made.hostPosts(message)).toMatchObject({ ok: true });
  });

  it.each([
    ['switched off', (made: Rig) => made.setDiscord({ approvalsInDm: false })],
    ['the mark moved', (made: Rig) => made.setDiscord({ ownerUserId: undefined })],
    ['all bots paused', (made: Rig) => made.setPaused(true)],
  ])('on Discord also while the conversation is being opened: %s', async (_what, act) => {
    const made = await only('Discord');
    made.onDiscordRequest = (what) => {
      if (what !== 'POST /users/@me/channels') return;
      made.onDiscordRequest = null;
      act(made);
    };
    await ask(made, request());
    await settled(made);
    expect(made.onDiscordRequest).toBeNull();
    expect(statuses(made, 'Discord')).toEqual([]);
  });
});

describe('a message nobody knows of', () => {
  it('that arrived all the same: a press on it is told where to answer, answers nothing, and its buttons go', async () => {
    const made = await rig();
    made.mock.breakAfter = 'sendMessage';
    const { item } = await ask(made, request());
    await settled(made);
    const [message] = withButtons(made) as [TelegramBotMessage];
    const press = made.mock.press(message, 'Approve', OWNER);
    expect(await answerTo(made, press)).toEqual({ id: press, text: DISCORD_APPROVAL_TEXT.inApp, alert: true });
    await vi.waitFor(() => expect(message.keyboard).toBeUndefined(), WAIT);
    expect(made.inbox.list()).toMatchObject([{ id: item.id, state: 'pending' }]);
    expect(allowed(made)).toEqual([]);
    expect(withButtons(made)).toHaveLength(1);
  });

  it('the count of what waits, sent while the mark moved: it says its last words to the former owner and is not kept', async () => {
    const made = await rig();
    for (let n = 0; n < DISCORD_APPROVAL_MAX_OPEN; n += 1) await ask(made, file(`f-${n}.txt`));
    await settled(made);
    made.mock.onRequest = (method) => {
      if (method !== 'sendMessage') return;
      made.mock.onRequest = null;
      made.setTelegram({ ownerUserId: String(OTHER.id) });
    };
    await ask(made, file('six.txt'));
    await settled(made);
    const note = chat(made).at(-1) as TelegramBotMessage;
    expect(note.edits).toEqual(['What is waiting has to be answered in waivebot.']);
    // Whoever is the owner now has a count of their own, and the former one hears nothing more.
    for (let n = 0; n < DISCORD_APPROVAL_MAX_OPEN + 2; n += 1) await ask(made, file(`g-${n}.txt`));
    await settled(made);
    expect(chat(made, OTHER).filter((message) => message.sentButtons === undefined).map(({ text }) => text)).toEqual(['2 more are waiting in waivebot.']);
    expect(note.edits).toHaveLength(1);
    expect(chat(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN + 1);
  });
});

describe('the code and the token', () => {
  it('the code is found nowhere but in the buttons: no file, no list for the page, no record, no log', async () => {
    const made = await rig();
    const { decision } = await ask(made, file('one.txt'));
    await ask(made, file('two.txt'));
    const [one, two] = [await messageWith(made, 'one.txt'), await messageWith(made, 'two.txt')];
    const codes = [one, two].map((message) => parseTelegramApprovalData(dataOf(message))?.code ?? '');
    expect(new Set(codes).size).toBe(2);
    for (const code of codes) expect(Buffer.from(code, 'base64url')).toHaveLength(24);
    await answerTo(made, made.mock.emitPress({ from: OTHER, messageId: one.messageId, data: dataOf(one) }));
    made.mock.press(one, 'Approve', OWNER);
    await decision;
    await ended(one, 'Approved.');
    await made.inbox.settled();
    const files = (await readdir(base, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    const written = (await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')))).join('\n');
    expect(written).toContain('two.txt');
    for (const place of [written, made.shown.join('\n'), JSON.stringify(made.audit), made.logs.join('\n'), JSON.stringify(made.turns)])
      for (const word of [...codes, MOCK_TELEGRAM_TOKEN.split(':')[1] ?? '?']) expect(place).not.toContain(word);
    expect(made.wire.join('\n')).not.toContain(MOCK_TELEGRAM_TOKEN.split(':')[1]);
    // In the messages themselves only as the buttons' data.
    for (const { body } of made.mock.calls('sendMessage')) expect(JSON.stringify([body.text, body.entities])).not.toMatch(/wba:/);
  });

  it('only the main process’s own check passes an answer on as given on Telegram, and only the supervisor hands it a press', async () => {
    const src = join(__dirname, '..', '..', 'src');
    const files = (await readdir(src, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name));
    const texts = await Promise.all(files.map(async (entry) => ({ path: join(entry.parentPath, entry.name).slice(src.length + 1).split('\\').join('/'), text: await readFile(join(entry.parentPath, entry.name), 'utf8') })));
    const using = (pattern: RegExp): string[] => texts.filter(({ text }) => pattern.test(text)).map(({ path }) => path);
    expect(using(/decide\([^)]*'telegram'\)/)).toEqual(['main/approvals/telegramApprovals.ts']);
    expect(using(/telegramApprovals\.press\(/)).toEqual(['main/agentHostSupervisor.ts']);
    expect(using(/telegram\.approvalPress/).sort()).toEqual(['agent-host/mainLink.ts', 'main/agentHostSupervisor.ts', 'shared/ipc.ts']);
  });
});
