import { mkdir, mkdtemp, readdir, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDiscordIntegrationWithTimers } from '../../src/agent-host/gateway/discord/index';
import type { DiscordIntegration, DiscordTurnArgs } from '../../src/agent-host/gateway/discord/index';
import { DiscordApprovals } from '../../src/main/approvals/discordApprovals';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import { LearnedTrust } from '../../src/main/approvals/learned';
import { LearnedGate } from '../../src/main/approvals/learnedGate';
import { createSendRules } from '../../src/main/approvals/sendRules';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalDecision, ApprovalItem } from '../../src/shared/approvals';
import type { AuditInput } from '../../src/shared/audit';
import { defaultBot } from '../../src/shared/bots';
import { DISCORD_APPROVAL_MAX_OPEN, DISCORD_APPROVAL_MAX_PER_HOUR, DISCORD_APPROVAL_TEXT, discordApprovalCustomId, parseDiscordApprovalCustomId } from '../../src/shared/discordApprovals';
import { textOf } from '../../src/shared/events';
import { LEARN_MIN_GAP_MS } from '../../src/shared/learnedTrust';
import type { MailSendPayload } from '../../src/shared/mail';
import { Settings } from '../../src/shared/settings';
import { MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { BotMessage, MockDiscord, MockUser } from '../fixtures/mockDiscord';
import { removeTempDirAsync } from '../fixtures/platform';
import { WAIT, quiet } from '../fixtures/waits';

/**
 * Answering from the owner's direct messages on Discord, with every real part in place: the approvals inbox
 * and the check of a pressed button as the main process runs them, the Discord integration as the agent host
 * runs it, and the stand-in Discord service between them. What stands in for the wire between the two
 * processes is a copy through JSON, so nothing crosses that could not cross the real one.
 */

const GUILD = '300000000000000001';
const GUILD_CHANNEL = '200000000000000001';
const OWNER: MockUser = { id: '600000000000000001', username: 'owner', global_name: 'Olivia Owner' };
const OWNER_DM = '500000000000000001';
const OTHER: MockUser = { id: '600000000000000002', username: 'other', global_name: 'Otto Other' };
const OTHER_DM = '500000000000000002';
const STRANGER: MockUser = { id: '600000000000000003', username: 'stranger' };
const PROVIDER = { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true };
const GRANT = { botId: 'assistant', read: true, draft: true, organise: true, send: true, calendar: 'none' };
const SHOP = { id: 'shop', label: 'Shop', provider: 'imap', address: 'owner@shop.test', features: { organise: true, send: true, calendar: false }, grants: [GRANT] };
const MAIL_BODY = 'Dear Dana, the secret price is 4711 euros. Kind regards.';

interface Rig {
  mock: MockDiscord;
  discord: DiscordIntegration;
  inbox: ApprovalInbox;
  desk: DiscordApprovals;
  learned: LearnedTrust;
  audit: AuditInput[];
  /** Every list of waiting requests the page would have been sent, as text. */
  shown: string[];
  /** Every line the agent host's part logged. */
  logs: string[];
  /** Every turn a model was asked for, with all it was given. */
  turns: DiscordTurnArgs[];
  /** Everything posted to the host and everything the host reported, as it crossed. */
  wire: string[];
  /** Turns that were run with tools (somebody the owner gave tools to wrote on Discord), with what each was told. */
  toolTurns: { sessionId: string; ownerPresent: boolean; prompt: string }[];
  /** What the scripted model asks for in the next turns with tools, one entry per turn (a list: one after another in that turn); a turn without an entry only answers. */
  script: (Partial<ApprovalRequestInput> | Partial<ApprovalRequestInput>[])[];
  /** Requests left for later that were allowed or dismissed, as the agent host would be told. */
  deferred: string[];
  /** Background tasks the main process was asked to start again, and what it answers. */
  restarts: string[];
  restartAnswer: 'started' | 'more-waiting' | 'failed';
  setDiscord(patch: Record<string, unknown>): void;
  /** Replaces the app's bots. `tell: false` leaves the check untold, as in the moment before a saved change reaches it. */
  setBots(bots: unknown[], tell?: boolean): void;
  /** "Pause all bots", as the tray menu and the page switch it. */
  setPaused(paused: boolean): void;
  /** Timers the check asked for (the look again when the hour's limit frees up): how long, and the call to make. */
  timers: { ms: number; run(): void }[];
  /** Starts the main process's part afresh over the same folder, as closing and opening the app does. */
  restartMain(): Promise<void>;
}

let base: string;
let rigs: Rig[] = [];
let clock: number;
/** The clock of the check itself, for its count of messages per hour. */
let deskNow: number;
let serial = 0;

function settingsWith(discord: Record<string, unknown>, bots: unknown[] = [defaultBot()], paused = false): Settings {
  return Settings.parse({
    background: { paused },
    providers: [PROVIDER],
    roles: { main: 'ollama/qwen3:8b' },
    bots,
    mail: { mailboxes: [SHOP], knownContacts: [], sendRules: [] },
    integrations: { discord: { enabled: true, allowedUserIds: [OWNER.id, OTHER.id], ownerUserId: OWNER.id, approvalsInDm: true, ...discord } },
  });
}

interface RigOptions {
  discord?: Record<string, unknown>;
  bots?: unknown[];
  /** Leave the bot off Discord: nothing can be posted. */
  offline?: boolean;
  expiryMs?: number;
}

async function rig(opts: RigOptions = {}): Promise<Rig> {
  const mock = await startMockDiscord({ guilds: [{ id: GUILD, name: 'Corner Shop', channels: [{ id: GUILD_CHANNEL, name: 'general' }] }] });
  const dir = join(base, `approvals-${rigs.length}`);
  await mkdir(dir, { recursive: true });
  let discordPatch = opts.discord ?? {};
  let botList = opts.bots;
  let pausedNow = false;
  let settings = settingsWith(discordPatch, botList);
  const timers: Rig['timers'] = [];
  const audit: AuditInput[] = [];
  const shown: string[] = [];
  const logs: string[] = [];
  const turns: DiscordTurnArgs[] = [];
  const wire: string[] = [];
  const toolTurns: Rig['toolTurns'] = [];
  const script: Rig['script'] = [];
  const deferred: string[] = [];
  const restarts: string[] = [];
  const answers = { restart: 'started' as Rig['restartAnswer'] };
  let turnSerial = 0;
  const cross = <T>(value: T): T => {
    const text = JSON.stringify(value);
    wire.push(text);
    return JSON.parse(text) as T;
  };
  const auditLog = { append: (entry: AuditInput) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) };

  const made = {} as { inbox: ApprovalInbox; desk: DiscordApprovals; learned: LearnedTrust };
  const discord = createDiscordIntegrationWithTimers(
    {
      getSettings: () => settings,
      resolveToken: () => Promise.resolve(MOCK_DISCORD_TOKEN),
      runTurn: (args) => {
        turns.push(args);
        args.emit({ type: 'start', turnId: args.turnId, provider: 'ollama', model: 'qwen3:8b' });
        args.emit({ type: 'text-delta', text: `You said: ${textOf(args.messages.at(-1)?.content ?? '')}` });
        args.emit({ type: 'finish', reason: 'stop' });
        return Promise.resolve();
      },
      onStatus: () => undefined,
      // A turn with tools, as the agent loop runs it: the scripted model asks for one action, the request goes to
      // the main process's inbox saying whether somebody is there, and the reply says how it ended.
      gateway: {
        runTurn: async (args) => {
          const prompt = textOf(args.messages.at(-1)?.content ?? '');
          toolTurns.push({ sessionId: args.sessionId, ownerPresent: args.ownerPresent === true, prompt });
          args.emit({ type: 'start', turnId: args.turnId, provider: 'ollama', model: 'qwen3:8b' });
          const entry = script.shift();
          const steps = entry === undefined ? [] : Array.isArray(entry) ? entry : [entry];
          let said = `You said: ${prompt}`;
          const outcomes: string[] = [];
          // One run for the whole turn, as the agent loop has it.
          const runId = `run-of-${args.turnId}`;
          for (const step of steps) {
            turnSerial += 1;
            const callId = `call-${turnSerial}`;
            const ref = `turn-${turnSerial}`;
            const stop = (): void => made.inbox.cancel(ref);
            args.signal.addEventListener('abort', stop, { once: true });
            const decision = await made.inbox.request(cross(request({ ...step, runId, sessionId: args.sessionId, botId: args.botId, unattended: args.ownerPresent !== true })), ref, (approvalId) =>
              args.emit({ type: 'tool-run', callId, name: 'write_file', phase: 'waiting-approval', approvalId }),
            );
            args.signal.removeEventListener('abort', stop);
            args.emit({ type: 'tool-run', callId, name: 'write_file', phase: decision.outcome === 'approved' ? 'running' : 'not-run' });
            outcomes.push(decision.outcome);
          }
          if (outcomes.length > 0) said = `The request ended: ${outcomes.join(', ')}.`;
          args.emit({ type: 'text-delta', text: said });
          args.emit({ type: 'finish', reason: 'stop' });
        },
        toolEffect: (name) => (name === 'write_file' ? 'write' : name === 'read_file' ? 'read' : undefined),
        bot: (id) => settings.bots.find((entry) => entry.id === id),
        defaultBotId: () => 'assistant',
        audit: () => undefined,
      },
      apiBase: mock.apiBase,
      log: (message, err) => logs.push(`${message} ${err instanceof Error ? `${err.name}: ${err.message}` : ''}`),
      // The host's only way to say a button was pressed: the report crosses to the main process's check.
      onApprovalPress: (press) => made.desk.press(cross(press)).then(cross),
    },
    {},
  );

  const startMain = async (): Promise<void> => {
    const sendRules = createSendRules({ settings: () => settings, dir, now: () => new Date(clock) });
    const learned = new LearnedTrust({ dir, now: () => new Date(clock), audit: auditLog });
    await learned.load();
    const desk = new DiscordApprovals({
      settings: () => settings,
      audit: auditLog,
      inbox: () => made.inbox,
      post: (message) => discord.postApproval(cross(message)).then(cross),
      edit: (edit) => discord.editApproval(cross(edit)).then(cross),
      restartTask: (item) => (restarts.push(item.sessionId ?? ''), Promise.resolve(answers.restart)),
      now: () => deskNow,
      later: (run, ms) => void timers.push({ ms, run }),
    });
    const inbox = new ApprovalInbox({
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
        policy: (botId) => (settings.bots.some((entry) => entry.id === botId) ? { workspaceRoot: join(base, 'work'), writablePaths: [], scratchDir: join(base, 'scratch'), deniedPaths: [], readOnlyPaths: [], readablePaths: [] } : null),
        cameFromOutside: () => Promise.resolve(false),
      }),
      onWaiting: (item) => desk.onWaiting(item),
      onQueued: (item) => desk.onQueued(item),
      ownerAtMessaging: (asked) => desk.mayWait(asked),
      onSettled: (item, how) => desk.onSettled(item, how),
      onQueuedApproved: (item) => void deferred.push(`approved ${item.kind}`),
      onQueuedDenied: (item) => void deferred.push(`denied ${item.kind}`),
      ...(opts.expiryMs !== undefined ? { expiryMsOverride: opts.expiryMs } : {}),
    });
    await inbox.load();
    Object.assign(made, { inbox, desk, learned });
  };
  await startMain();
  if (opts.offline !== true) {
    await discord.start();
    expect(discord.status().state).toBe('online');
  }

  const made_: Rig = {
    mock,
    discord,
    get inbox() {
      return made.inbox;
    },
    get desk() {
      return made.desk;
    },
    get learned() {
      return made.learned;
    },
    audit,
    shown,
    logs,
    turns,
    wire,
    toolTurns,
    script,
    deferred,
    restarts,
    get restartAnswer() {
      return answers.restart;
    },
    set restartAnswer(value) {
      answers.restart = value;
    },
    setDiscord(patch) {
      discordPatch = { ...discordPatch, ...patch };
      settings = settingsWith(discordPatch, botList, pausedNow);
      discord.onSettingsChanged(settings);
      // As the main process does on every saved change of the settings.
      made.desk.onSettingsChanged();
    },
    setBots(bots, tell = true) {
      botList = bots;
      settings = settingsWith(discordPatch, botList, pausedNow);
      discord.onSettingsChanged(settings);
      if (tell) made.desk.onSettingsChanged();
    },
    setPaused(paused) {
      pausedNow = paused;
      settings = settingsWith(discordPatch, botList, pausedNow);
      discord.onSettingsChanged(settings);
      made.desk.onSettingsChanged();
    },
    timers,
    async restartMain() {
      await made.inbox.settled();
      await made.desk.settled();
      await made.learned.settled();
      await startMain();
    },
  };
  rigs.push(made_);
  return made_;
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-discord-approvals-')));
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  deskNow = clock;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const made of rigs) {
    await made.inbox.settled();
    await made.desk.settled();
    await made.learned.settled();
    await made.discord.stop();
    await made.mock.stop();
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

const command = (text: string, over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput =>
  request({ kind: 'command', action: 'shell', ruleKey: `shell:${text.split(' ').slice(0, 2).join(' ').slice(0, 80)}`, summary: `Run a command: ${text.slice(0, 100)}`, payload: { tool: 'run_command', shell: 'sh', command: text, cwd: '/work/site', stdin: null }, findings: [], ...over });

function mail(over: Partial<MailSendPayload> = {}, facts: Record<string, unknown> = {}): ApprovalRequestInput {
  const payload: MailSendPayload = { mailboxId: 'shop', from: 'owner@shop.test', to: ['dana@supplier.test'], cc: [], bcc: [], subject: 'Re: Delivery in June', text: MAIL_BODY, inReplyTo: 'm1@supplier.test', attachments: [], ...over };
  return request({
    kind: 'mail-send',
    action: 'send',
    ruleKey: 'mail:send:shop',
    summary: `Send "${payload.subject}" to 1 recipient from ${payload.from}`,
    payload,
    alwaysAllowOffered: false,
    facts: { mail: { replyInThread: true, autoSubmittedThread: false, latestInboundFrom: null }, untrusted: { other: false, mailFrom: [] }, ...facts },
  });
}

/** Asks, and waits until the request stands in the inbox. The promise is the asker's wait for the answer. */
async function ask(made: Rig, input: ApprovalRequestInput, ref = `ref-${serial}`): Promise<{ item: ApprovalItem; decision: Promise<ApprovalDecision> }> {
  clock += LEARN_MIN_GAP_MS + 60_000;
  const before = new Set(made.inbox.list().map((entry) => entry.id));
  const decision = made.inbox.request(input, ref);
  const item = await vi.waitFor(() => {
    const fresh = made.inbox.list().find((entry) => !before.has(entry.id));
    if (fresh === undefined) throw new Error('the request is not in the inbox yet');
    return fresh;
  }, WAIT);
  return { item, decision };
}

const latest = (message: BotMessage): string => message.edits.at(-1) ?? message.content;
const dms = (made: Rig, channel = OWNER_DM): BotMessage[] => made.mock.messagesIn(channel);
const withButtons = (made: Rig): BotMessage[] => dms(made).filter((message) => message.sentButtons !== undefined);

/** Waits for the message with buttons that was sent for this request. */
function messageFor(made: Rig, item: ApprovalItem): Promise<BotMessage> {
  return made.mock.waitFor(() => withButtons(made).find((message) => message.sentButtons?.some((button) => button.customId.includes(item.id))), undefined, `the direct message for ${item.summary}`);
}

/** The single-use code of a message, read from its buttons as the stand-in service received them. */
function codeOf(message: BotMessage): string {
  const code = parseDiscordApprovalCustomId(message.sentButtons?.[0]?.customId ?? '')?.code;
  if (code === undefined) throw new Error('the message carries no code');
  return code;
}

const labels = (message: BotMessage): string[] => message.buttons.map((button) => button.label);
const refusals = (made: Rig): AuditInput[] => made.audit.filter((entry) => entry.status === 'discord-answer-refused');
/** Waits until a refused press is in the activity log: the press has then been judged, and nothing more follows from it. */
const refused = (made: Rig, count = 1): Promise<void> => vi.waitFor(() => expect(refusals(made).length).toBe(count), WAIT);
/** Waits for the sentence only the presser sees. */
const whispered = (made: Rig, press: { token: string }): Promise<BotMessage> => made.mock.waitFor(() => made.mock.messagesIn(`interaction:${press.token}`)[0], undefined, 'the answer to the presser');
const ended = (made: Rig, message: BotMessage, words: string): Promise<void> =>
  vi.waitFor(() => {
    expect(latest(message)).toContain(words);
    expect(message.buttons).toEqual([]);
  }, WAIT);

describe('when a message is sent', () => {
  it('sends one direct message to the owner, and only when a person is really asked', async () => {
    const made = await rig();
    // Reading is allowed by the level: nobody is asked, nothing is sent.
    expect((await made.inbox.request(request({ action: 'read', ruleKey: 'tool:read_file', payload: { tool: 'read_file', path: 'a.txt' } }), 'r1')).outcome).toBe('approved');
    await made.desk.settled();
    expect(made.mock.messages).toEqual([]);

    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    expect(message.channelId).toBe(OWNER_DM);
    expect(message.allowedMentions).toEqual({ parse: [] });
    // The conversation was opened with the configured account, and that is the only place anything went.
    expect(made.mock.requests.filter((r) => r.method === 'POST' && r.path === '/users/@me/channels').map((r) => r.body)).toEqual([{ recipient_id: OWNER.id }]);
    expect(made.mock.messages.every((m) => m.channelId === OWNER_DM)).toBe(true);
    expect(made.mock.messages).toHaveLength(1);

    // "Always" in the app: from now on the same kind of action is let through by that permission, and sends nothing.
    expect(await made.inbox.decide(item.id, { decision: 'allow', scope: 'always-allow' })).toBe(true);
    expect((await decision).outcome).toBe('approved');
    const again = await made.inbox.request(request(), 'r3');
    expect(again).toMatchObject({ outcome: 'approved', via: 'grant' });
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(1);
  });

  it('sends nothing while the switch is off, nobody is marked as the owner, the marked account is no longer approved, or Discord is off', async () => {
    for (const discord of [{ approvalsInDm: false }, { ownerUserId: undefined }, { allowedUserIds: [OTHER.id] }, { enabled: false }]) {
      const made = await rig({ discord, offline: discord.enabled === false });
      const { item } = await ask(made, request());
      await made.desk.settled();
      expect(made.mock.messages, JSON.stringify(discord)).toEqual([]);
      expect(await made.inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    }
  });

  it('sends the request of any bot of the app through the one connection, names the bot that asks, and says that the bot on Discord only passes it on', async () => {
    const made = await rig({ bots: [defaultBot(), { ...defaultBot(), id: 'helper', name: 'Inbox helper' }] });
    // A chat in the app with a bot that is not the one on Discord.
    const chat = await ask(made, request({ botId: 'helper', sessionId: 'chat-with-helper' }));
    const message = await messageFor(made, chat.item);
    expect(message.channelId).toBe(OWNER_DM);
    expect(message.content.split('\n').slice(0, 2)).toEqual(['**Inbox helper** wants to write a file.', 'Passed on by Assistant, your bot on Discord.']);
    expect(message.content).toContain('"Always" gives Inbox helper this standing permission');
    expect(message.content.match(/Assistant/g)).toHaveLength(1);
    expect(labels(message)).toEqual(['Approve', 'Always', 'Auto for this task', 'Decline']);
    made.mock.pressButton(message, 'Always', OWNER);
    expect(await chat.decision).toMatchObject({ outcome: 'approved', token: { botId: 'helper', scope: 'always-allow' } });
    // The permission is the helper's, not the carrier's.
    expect(made.inbox.grants()).toMatchObject([{ botId: 'helper', scope: 'always-allow' }]);
    expect(made.audit.find((entry) => entry.status === 'allowed-always')).toMatchObject({ botId: 'helper' });
    expect((await ask(made, request())).item.state).toBe('pending');

    // The bot on Discord itself reads as before, and a helper on work for a goal names the goal.
    const own = await messageFor(made, made.inbox.list()[0] as ApprovalItem);
    expect(own.content.split('\n')[0]).toBe('**Assistant** wants to write a file.');
    const task = await ask(made, request({ botId: 'helper', sessionId: 'goal-1-task-1', payload: { tool: 'write_file', path: 'notes/goal.txt', content: 'x' }, delegated: { goalId: 'goal-1', goalTitle: 'Order', taskId: 'task-1', taskTitle: 'Write', chain: ['assistant'] } }));
    expect((await messageFor(made, task.item)).content).toContain('This is work on the goal `Order`.');
  });

  it('a scheduled mail of a bot that is not the one on Discord arrives with that bot\'s name, and "Approve" sends it', async () => {
    const made = await rig({ bots: [defaultBot(), { ...defaultBot(), id: 'helper', name: 'Inbox helper' }] });
    await made.inbox.request(ApprovalRequestInput.parse({ ...mail({ subject: 'Your invoice' }), botId: 'helper', unattended: true, sessionId: 'routine-night-1' }), 'night');
    const item = await theRequest(made, 'queued');
    const message = await messageFor(made, item);
    expect(message.content.split('\n').slice(0, 3)).toEqual(['**Inbox helper** wants to send a mail.', 'Passed on by Assistant, your bot on Discord.', 'Asked by a scheduled or mail-started task.']);
    expect(message.content).toContain('Your invoice');
    expect(labels(message)).toEqual(['Approve', 'Decline']);
    made.mock.pressButton(message, 'Approve', OWNER);
    // "Approved", and no more than that until the app knows what became of the message.
    await ended(made, message, '**Approved.**');
    expect(made.deferred).toEqual(['approved mail-send']);
    // The agent host asks again, is let through and sends; its line in the activity log is what the message's last line is written from.
    made.desk.onHostRecord({ kind: 'mail', botId: 'helper', action: 'send', status: 'sent', payloadHash: item.payloadHash });
    await ended(made, message, '**Approved: it was sent.**');
    expect(made.inbox.grants()).toMatchObject([{ botId: 'helper', scope: 'next-run', payloadHash: item.payloadHash }]);
    expect(made.audit.find((entry) => entry.status === 'allowed-next-run')).toMatchObject({ botId: 'helper' });
  });

  it('a request of a bot that no longer exists is not sent, its open message is withdrawn, and a press for it is refused', async () => {
    const helper = { ...defaultBot(), id: 'helper', name: 'Inbox helper' };
    const made = await rig({ bots: [defaultBot(), helper] });
    const first = await ask(made, request({ botId: 'helper', sessionId: 'chat-with-helper' }));
    const message = await messageFor(made, first.item);
    const customId = message.buttons[0]?.customId ?? '';
    // The bot is removed, and a press arrives before the main process's check was told of the change: refused on the settings as they are.
    made.setBots([defaultBot()], false);
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId });
    await refused(made);
    expect(refusals(made)[0]?.detail).toContain('the bot that asked was removed');
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([first.item.id]);
    // Told of the change, it withdraws the message, and leaves the Discord bot's own untouched.
    made.setBots([defaultBot(), helper]);
    const own = await ask(made, request());
    const ownMessage = await messageFor(made, own.item);
    made.setBots([defaultBot()]);
    await ended(made, message, '**This request has to be answered in waivebot.**');
    await made.desk.settled();
    expect(ownMessage.buttons).toHaveLength(4);
    made.mock.pressButton(ownMessage, 'Approve', OWNER);
    expect((await own.decision).outcome).toBe('approved');
  });

  it('the limits count across all bots together', async () => {
    const made = await rig({ bots: [defaultBot(), { ...defaultBot(), id: 'helper', name: 'Inbox helper' }, { ...defaultBot(), id: 'paper', name: 'Paperwork helper' }] });
    const bots = ['assistant', 'helper', 'paper'];
    for (let i = 0; i < DISCORD_APPROVAL_MAX_OPEN + 2; i += 1) await ask(made, request({ botId: bots[i % 3] as string, sessionId: `chat-${i}`, payload: { tool: 'write_file', path: `notes/${i}.txt`, content: 'x' } }));
    await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '2 more are waiting in waivebot.'), undefined, 'the line that counts the rest');
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);
  });

  it('sends nothing for a request the owner started themselves in the app: a draft sent from the Mail page waits there and nowhere else', async () => {
    const made = await rig();
    // As the agent host raises it for "Send" on the Drafts page: filed under the bot whose permission to send it uses, with no conversation.
    const fromMailPage = ApprovalRequestInput.parse({ ...mail(), sessionId: undefined, runId: 'mail-send:draft-1', taskId: 'mail-send:draft-1', reason: '' });
    expect(fromMailPage.sessionId).toBeUndefined();
    const own = await ask(made, fromMailPage);
    expect(own.item.state).toBe('pending');
    await made.desk.settled();
    expect(made.mock.messages).toEqual([]);
    // The same message asked for by the bot in a conversation is sent: the difference is who started it, not what it is.
    const asked = await ask(made, mail());
    await messageFor(made, asked.item);
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(1);
    // The owner's own request is answered in the app, and ending it touches nothing on Discord.
    expect(await made.inbox.decide(own.item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    expect((await own.decision).outcome).toBe('approved');
    await made.desk.settled();
    expect(made.mock.messages).toHaveLength(1);
    expect(made.mock.messages[0]?.edits).toEqual([]);
    // Nothing on Discord can answer it either: a made-up button for it is a button of a request that is not open there.
    const again = await ask(made, ApprovalRequestInput.parse({ ...mail(), sessionId: undefined, runId: 'mail-send:draft-2', taskId: 'mail-send:draft-2' }));
    const forged = made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: made.mock.messages[0]?.id ?? '', customId: discordApprovalCustomId('once', again.item.id, 'A'.repeat(32)) });
    expect(await whispered(made, forged)).toMatchObject({ content: DISCORD_APPROVAL_TEXT.inApp });
    expect(made.inbox.list().map((entry) => entry.id)).toContain(again.item.id);
    // The message it was pressed under belongs to a request that is still open, so it keeps its buttons and still answers.
    await made.desk.settled();
    expect(made.mock.messages[0]?.buttons).toHaveLength(2);
    made.mock.pressButton(made.mock.messages[0] as BotMessage, 'Approve', OWNER);
    expect((await asked.decision).outcome).toBe('approved');
  });

  it('sends nothing while the bot is not online, and the request is answered in the app as always', async () => {
    const made = await rig({ offline: true });
    const { item, decision } = await ask(made, request());
    await made.desk.settled();
    expect(made.mock.messages).toEqual([]);
    expect(await made.inbox.decide(item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    expect((await decision).outcome).toBe('approved');
  });
});

describe('what the message shows', () => {
  it('a mail: the mailbox, every recipient, the subject and whether files are attached, never its text', async () => {
    const made = await rig();
    const { item } = await ask(made, mail({ cc: ['boss@shop.test'], attachments: [{ name: 'offer.pdf', sizeBytes: 1200, sha256: 'a'.repeat(64) }] }));
    const message = await messageFor(made, item);
    expect(message.content).toContain('**Assistant** wants to send a mail.');
    expect(message.content).toContain('owner@shop.test');
    expect(message.content).toContain('dana@supplier.test');
    expect(message.content).toContain('boss@shop.test');
    expect(message.content).toContain('Re: Delivery in June');
    expect(message.content).toContain('Files attached: 1');
    expect(message.content).toContain('The text of the message is not shown here.');
    expect(message.content).not.toContain('4711');
    expect(message.content).not.toContain('Dear Dana');
    // Nothing a model wrote as its reason is repeated.
    expect(message.content).not.toContain('already said yes');
    // Sending is asked every time: no "Always", no "Auto for this task".
    expect(labels(message)).toEqual(['Approve', 'Decline']);
  });

  it('a command: the exact command line; a file: its path and never what would be written; a web request: host and path, never what follows the ?', async () => {
    const made = await rig();
    const run = await messageFor(made, (await ask(made, command('git status --short'))).item);
    expect(run.content).toContain('wants to run a command.');
    expect(run.content).toContain('```\ngit status --short\n```');
    expect(run.content).toContain('/work/site');

    const write = await messageFor(made, (await ask(made, request())).item);
    expect(write.content).toContain('wants to write a file.');
    expect(write.content).toContain('notes/plan.txt');
    expect(write.content).not.toContain('THE-FILE-BODY');

    const fetch = await messageFor(
      made,
      (await ask(made, request({ kind: 'network-request', action: 'network', ruleKey: 'net:example.test', summary: 'Open example.test', payload: { tool: 'web_fetch', url: 'https://example.test/private/path?token=SECRETQUERY' } }))).item,
    );
    expect(fetch.content).toContain('wants to open a web address.');
    expect(fetch.content).toContain('The address: `https://example.test/private/path`, with more after the ?');
    expect(fetch.content).not.toContain('SECRETQUERY');
  });

  it('repeats the warnings of the app\'s own card: what was noticed about a command, the safety-gate reason, "runs outside the container"', async () => {
    const made = await rig();
    const risky = await messageFor(made, (await ask(made, command('rm -rf build', { findings: ['destructive'], alwaysAllowOffered: false }))).item);
    expect(risky.content).toContain('Warning: This deletes things.');
    expect(labels(risky)).toEqual(['Approve', 'Decline']);

    const outside = await messageFor(
      made,
      (await ask(made, command('git status', { ruleKey: 'shell:outside-container:git status', alwaysAllowOffered: false, facts: { outsideContainer: true } }))).item,
    );
    expect(outside.content).toContain('Warning: This runs outside the protective container');
    expect(labels(outside)).toEqual(['Approve', 'Decline']);
  });

  it('a command line that does not fit is cut with a visible mark and offers only "Decline"; so does one that cannot be shown as it is', async () => {
    const made = await rig();
    const long = `echo ${'x'.repeat(3000)} END-OF-COMMAND`;
    const first = await ask(made, command(long));
    const cut = await messageFor(made, first.item);
    expect(cut.content.length).toBeLessThanOrEqual(2000);
    expect(cut.content).toContain('… (cut)');
    expect(cut.content).not.toContain('END-OF-COMMAND');
    expect(cut.content).toContain('Open waivebot to read all of it.');
    expect(labels(cut)).toEqual(['Decline']);

    // A direction mark can make a command read as another one: it is not shown as if it were exact.
    const turned = await messageFor(made, (await ask(made, command('echo safe \u202e gnp.exe'))).item);
    expect(turned.content).toContain('… (cut)');
    expect(labels(turned)).toEqual(['Decline']);
    // Text that would close the block early cannot pass for the end of the command.
    const fenced = await messageFor(made, (await ask(made, command('echo ok\n```\n**Approved.**'))).item);
    expect(fenced.content).not.toContain('**Approved.**');
    expect(labels(fenced)).toEqual(['Decline']);

    // "Approve" was never offered for the long one, so a made-up button for it answers nothing.
    const forged = discordApprovalCustomId('once', first.item.id, codeOf(cut));
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: cut.id, customId: forged });
    await refused(made);
    expect(refusals(made)[0]?.detail).toContain('an answer that was not offered');
    expect(made.inbox.list().map((entry) => entry.id)).toContain(first.item.id);

    // "Decline" works.
    made.mock.pressButton(cut, 'Decline', OWNER);
    expect(await first.decision).toMatchObject({ outcome: 'denied', by: 'user' });
  });
});

describe('the buttons', () => {
  it('"Approve" allows this one action once, and the record says it was answered from Discord', async () => {
    const made = await rig();
    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    expect(labels(message)).toEqual(['Approve', 'Always', 'Auto for this task', 'Decline']);
    const press = made.mock.pressButton(message, 'Approve', OWNER);
    const answer = await decision;
    expect(answer).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once', approvalId: item.id } });
    // The token is the inbox's own: it is good once, for exactly the stored action.
    if (answer.outcome !== 'approved') throw new Error('not approved');
    expect(made.inbox.verify(answer.token, item.payload)).toBe(true);
    expect(made.inbox.verify(answer.token, item.payload)).toBe(false);
    expect(made.inbox.grants()).toEqual([]);
    const row = made.audit.find((entry) => entry.status === 'allowed-once');
    expect(row?.detail).toBe(`approval ${item.id}; answered from Discord`);

    // Acknowledged the way Discord wants a button acknowledged (a deferred update), then the message is edited.
    await ended(made, message, '**Approved.**');
    expect(made.mock.interactionCallbacks.filter((cb) => cb.interactionId === press.id)).toEqual([{ interactionId: press.id, token: press.token, type: 6, ephemeral: false }]);
    expect(made.mock.messagesIn(`interaction:${press.token}`)).toEqual([]);
    // The same kind of action asks again next time.
    const next = await ask(made, request());
    expect(next.item.state).toBe('pending');
  });

  it('"Always" makes the same standing permission the app\'s button makes', async () => {
    const made = await rig();
    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    made.mock.pressButton(message, 'Always', OWNER);
    expect(await decision).toMatchObject({ outcome: 'approved', token: { scope: 'always-allow' } });
    expect(made.inbox.grants()).toMatchObject([{ botId: 'assistant', ruleKey: 'tool:write_file', scope: 'always-allow' }]);
    expect(made.audit.find((entry) => entry.status === 'allowed-always')?.detail).toContain('answered from Discord');
    await ended(made, message, '**Approved, and allowed from now on.**');
    expect(await made.inbox.request(request(), 'next')).toMatchObject({ outcome: 'approved', via: 'grant' });
  });

  it('"Auto for this task" covers the same kind of action in the same run, and the run\'s other waiting request says so', async () => {
    const made = await rig();
    const first = await ask(made, request({ runId: 'run-a', taskId: 'task-a' }));
    const second = await ask(made, request({ runId: 'run-a', taskId: 'task-a', payload: { tool: 'write_file', path: 'notes/two.txt', content: 'two' } }));
    const firstMessage = await messageFor(made, first.item);
    const secondMessage = await messageFor(made, second.item);
    made.mock.pressButton(firstMessage, 'Auto for this task', OWNER);
    expect(await first.decision).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-for-task' } });
    expect(await second.decision).toMatchObject({ outcome: 'approved', via: 'grant' });
    await ended(made, firstMessage, '**Approved for this task.**');
    await ended(made, secondMessage, '**Approved for this task.**');
    // The same task goes on without asking; another task asks.
    expect(await made.inbox.request(request({ runId: 'run-a', taskId: 'task-a' }), 'same')).toMatchObject({ outcome: 'approved', via: 'grant' });
    expect((await ask(made, request({ runId: 'run-b', taskId: 'task-b' }))).item.state).toBe('pending');
  });

  it('"Decline" refuses the action', async () => {
    const made = await rig();
    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    made.mock.pressButton(message, 'Decline', OWNER);
    expect(await decision).toEqual({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });
    expect(made.audit.find((entry) => entry.status === 'denied-by-user')?.detail).toBe(`approval ${item.id}; answered from Discord`);
    await ended(made, message, '**Declined.**');
  });

  it('never offers the learned-trust answer, and a word to that effect from the main process\'s own caller is dropped', async () => {
    const made = await rig();
    // Three allows in the app: the next card offers "Allow and stop asking for this".
    for (let i = 0; i < 3; i += 1) {
      const { item, decision } = await ask(made, mail());
      expect(await made.inbox.decide(item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
      await decision;
    }
    const fourth = await ask(made, mail());
    expect(fourth.item.learn).toMatchObject({ count: 3, offered: true });
    const message = await messageFor(made, fourth.item);
    expect(labels(message)).toEqual(['Approve', 'Decline']);
    expect(latest(message)).not.toContain('stop asking');
    // Even an answer marked as coming from Discord that asks for the rule makes none.
    expect(await made.inbox.decide(fourth.item.id, { decision: 'allow', scope: 'allow-once', learn: 'exact' }, 'discord')).toBe(true);
    await fourth.decision;
    expect(made.learned.rules()).toEqual([]);
  });
});

describe('learned trust', () => {
  it('an "Approve" from Discord is not counted, however many there are; an allow in the app is', async () => {
    const made = await rig();
    for (let i = 0; i < 4; i += 1) {
      const { item, decision } = await ask(made, mail());
      expect(item.learn?.count ?? 0).toBe(0);
      made.mock.pressButton(await messageFor(made, item), 'Approve', OWNER);
      expect((await decision).outcome).toBe('approved');
    }
    const afterDiscord = await ask(made, mail());
    expect(afterDiscord.item.learn).toMatchObject({ count: 0, offered: false });
    expect(await made.inbox.decide(afterDiscord.item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    await afterDiscord.decision;
    expect((await ask(made, mail())).item.learn).toMatchObject({ count: 1, offered: false });
    expect(made.learned.rules()).toEqual([]);
  });

  it('at Full auto, where the app makes the rule by itself at the third allow, three approvals from Discord make none', async () => {
    const made = await rig({ bots: [{ ...defaultBot(), preset: 'full', trustConfirmed: ['full'] }] });
    for (let i = 0; i < 4; i += 1) {
      const { item, decision } = await ask(made, mail());
      made.mock.pressButton(await messageFor(made, item), 'Approve', OWNER);
      expect((await decision).outcome).toBe('approved');
    }
    expect(made.learned.rules()).toEqual([]);
    expect((await ask(made, mail())).item.state).toBe('pending');
  });

  it('a "Decline" from Discord unlearns as one in the app does: the count starts again, and a rule that covers the request is gone', async () => {
    const made = await rig({ bots: [{ ...defaultBot(), preset: 'trusted', trustConfirmed: ['trusted'] }] });
    const allowInApp = async (choice: { decision: 'allow'; scope: 'allow-once'; learn?: 'exact' }): Promise<void> => {
      const { item, decision } = await ask(made, mail());
      expect(await made.inbox.decide(item.id, choice)).toBe(true);
      await decision;
    };
    await allowInApp({ decision: 'allow', scope: 'allow-once' });
    await allowInApp({ decision: 'allow', scope: 'allow-once' });
    const third = await ask(made, mail());
    expect(third.item.learn).toMatchObject({ count: 2 });
    made.mock.pressButton(await messageFor(made, third.item), 'Decline', OWNER);
    expect((await third.decision).outcome).toBe('denied');
    expect((await ask(made, mail())).item.learn?.count ?? 0).toBe(0);

    // Now a rule: three allows and the extra answer, all in the app.
    for (const entry of made.inbox.list()) await made.inbox.decide(entry.id, { decision: 'allow', scope: 'allow-once' });
    await allowInApp({ decision: 'allow', scope: 'allow-once' });
    await allowInApp({ decision: 'allow', scope: 'allow-once' });
    await allowInApp({ decision: 'allow', scope: 'allow-once', learn: 'exact' });
    expect(made.learned.rules()).toHaveLength(1);
    expect(await made.inbox.request(mail(), 'by-rule')).toMatchObject({ outcome: 'approved', via: 'rule' });
    // The run has read a web page, so this one asks although the rule covers it; the owner declines on Discord.
    const held = await ask(made, mail({}, { untrusted: { other: true, mailFrom: [] } }));
    made.mock.pressButton(await messageFor(made, held.item), 'Decline', OWNER);
    expect((await held.decision).outcome).toBe('denied');
    expect(made.learned.rules()).toEqual([]);
  });
});

describe('who can press, and where', () => {
  it('somebody else is told "This is not yours to answer", only they see it, and nothing changes', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageFor(made, item);
    const press = made.mock.pressButton(message, 'Approve', STRANGER);
    const whisper = await whispered(made, press);
    expect(whisper).toMatchObject({ content: DISCORD_APPROVAL_TEXT.notYours, ephemeral: true });
    // An account the owner approved for chatting is no more the owner than a stranger is.
    await whispered(made, made.mock.pressButton(message, 'Always', OTHER));
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id]);
    expect(made.inbox.grants()).toEqual([]);
    expect(message.buttons).toHaveLength(4);
    expect(message.edits).toEqual([]);
    // Two presses, one line in the activity log.
    expect(refusals(made)).toHaveLength(1);
    expect(refusals(made)[0]).toMatchObject({ kind: 'approval', botId: 'assistant' });
    expect(refusals(made)[0]?.detail).toContain('pressed by another account');
  });

  it('a press from a server is never an answer, even by the owner with everything else right', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageFor(made, item);
    const customId = message.buttons[0]?.customId ?? '';
    made.mock.emitButton({ channelId: GUILD_CHANNEL, guildId: GUILD, user: OWNER, messageId: message.id, customId });
    await refused(made);
    expect(refusals(made)[0]?.detail).toContain('not pressed in a direct message');
    // The same from the owner's own channel but reported with a server's id, and from a group conversation.
    made.mock.emitButton({ channelId: OWNER_DM, guildId: GUILD, user: OWNER, messageId: message.id, customId });
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId, channelType: 3 });
    // Nothing more is recorded for this request, so there is nothing to wait for but the presses to have been heard.
    await vi.waitFor(() => expect(made.mock.interactionCallbacks).toHaveLength(3), WAIT);
    await quiet();
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id]);
    expect(refusals(made)).toHaveLength(1);
  });

  it('another channel, another message, a wrong code and a made-up request change nothing', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const other = await ask(made, request({ payload: { tool: 'write_file', path: 'notes/other.txt', content: 'x' } }));
    const message = await messageFor(made, item);
    const otherMessage = await messageFor(made, other.item);
    const customId = message.buttons[0]?.customId ?? '';

    made.mock.emitButton({ channelId: OTHER_DM, user: OWNER, messageId: message.id, customId });
    await refused(made, 1);
    expect(refusals(made)[0]?.detail).toContain('not pressed on the message that was sent');

    // The right button under another of the bot's own messages: one line for that other request is not written, the first has its line already.
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: otherMessage.id, customId });
    // A code of the right shape that is not the code, tried on the request that has no line yet.
    const wrong = discordApprovalCustomId('once', other.item.id, `${codeOf(otherMessage).slice(0, -4)}${codeOf(otherMessage).endsWith('AAAA') ? 'BBBB' : 'AAAA'}`);
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: otherMessage.id, customId: wrong });
    await refused(made, 2);
    expect(refusals(made)[1]?.detail).toContain('wrong code');
    // The first message's code on the second request, and the other way round.
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: otherMessage.id, customId: discordApprovalCustomId('once', other.item.id, codeOf(message)) });
    // A request that never existed, and a button that is not this app's shape at all.
    const madeUp = made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: discordApprovalCustomId('once', 'ap-00000000-0000-4000-8000-000000000000', codeOf(message)) });
    expect(await whispered(made, madeUp)).toMatchObject({ content: DISCORD_APPROVAL_TEXT.inApp, ephemeral: true });
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: otherMessage.id, customId: 'wba:x:nonsense' });
    await vi.waitFor(() => expect(made.mock.interactionCallbacks).toHaveLength(6), WAIT);
    await made.desk.settled();
    // Nothing a wrongly judged press would have started is left to wait for: the inbox answers at once when it is asked.
    await quiet();

    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id, other.item.id]);
    expect(made.inbox.grants()).toEqual([]);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed') || entry.status.startsWith('denied'))).toEqual([]);
    // One line per request, and one for everything that named no open request: no more, however many presses.
    expect(refusals(made)).toHaveLength(3);
    // The second request's message is untouched and still answers.
    expect(otherMessage.buttons).toHaveLength(4);
    made.mock.pressButton(otherMessage, 'Approve', OWNER);
    expect((await other.decision).outcome).toBe('approved');
  });

  it('a code works once: a second press, and a press on another button of the same message, change nothing', async () => {
    const made = await rig();
    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    const sent = message.sentButtons ?? [];
    made.mock.pressButton(message, 'Decline', OWNER);
    expect((await decision).outcome).toBe('denied');
    await ended(made, message, '**Declined.**');
    for (const button of sent) made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: button.customId });
    await refused(made);
    await vi.waitFor(() => expect(made.mock.interactionCallbacks).toHaveLength(5), WAIT);
    // A second answer would be a second decision in the log at once; there is nothing later to wait for.
    await quiet();
    expect(made.audit.filter((entry) => entry.status === 'denied-by-user')).toHaveLength(1);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed'))).toEqual([]);
    expect(made.inbox.grants()).toEqual([]);
    expect(refusals(made)).toHaveLength(1);
    expect(latest(message)).toContain('**Declined.**');
  });

  it('an expired request cannot be answered, and its message says it is no longer needed', async () => {
    const made = await rig({ expiryMs: 250 });
    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    expect((await decision).outcome).toBe('expired');
    await ended(made, message, '**No longer needed.**');
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: message.sentButtons?.[0]?.customId ?? '' });
    await refused(made);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed'))).toEqual([]);
  });

  it('a lock nobody answered in time is said to be too late, not to be no longer needed', async () => {
    const made = await rig({ expiryMs: 250 });
    const { item, decision } = await ask(made, request({ kind: 'connector-call', action: 'home-secure', ruleKey: 'connector:home:set_lock', summary: 'Home: UNLOCK lock.front_door', payload: { connectorId: 'home' }, alwaysAllowOffered: false }));
    const message = await messageFor(made, item);
    expect((await decision).outcome).toBe('expired');
    await ended(made, message, '**The time to answer is up. Nothing was done.**');
  });

  it('a request that is withdrawn, or whose run stops, has its message say so and its buttons taken off', async () => {
    const made = await rig();
    const first = await ask(made, request(), 'ref-withdrawn');
    const second = await ask(made, request({ runId: 'run-stopped' }));
    const firstMessage = await messageFor(made, first.item);
    const secondMessage = await messageFor(made, second.item);
    made.inbox.cancel('ref-withdrawn');
    made.inbox.cancelRun('run-stopped');
    expect((await first.decision).outcome).toBe('cancelled');
    expect((await second.decision).outcome).toBe('cancelled');
    await ended(made, firstMessage, '**No longer needed.**');
    await ended(made, secondMessage, '**No longer needed.**');
  });

  it('switched off after the message was sent: the message is withdrawn at once, its button answers "in waivebot", and switching on again revives nothing', async () => {
    const made = await rig();
    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    const sent = message.sentButtons ?? [];
    made.setDiscord({ approvalsInDm: false });
    // Nobody pressed anything: the change of the setting alone takes the buttons off and says where to answer.
    await ended(made, message, '**This request has to be answered in waivebot.**');
    const press = made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: sent[0]?.customId ?? '' });
    expect(await whispered(made, press)).toMatchObject({ content: DISCORD_APPROVAL_TEXT.inApp, ephemeral: true });
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id]);
    expect(refusals(made)[0]?.detail).toContain('switched off');

    // On again: the old message stays withdrawn, its code is gone for good, and the waiting request is not sent again.
    made.setDiscord({ approvalsInDm: true });
    for (const button of sent) made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: button.customId });
    await vi.waitFor(() => expect(made.mock.interactionCallbacks).toHaveLength(1 + sent.length), WAIT);
    await made.desk.settled();
    // An answer would show in the inbox at once; nothing later would.
    await quiet();
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id]);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed') || entry.status.startsWith('denied'))).toEqual([]);
    expect(withButtons(made)).toHaveLength(1);
    expect(message.buttons).toEqual([]);
    // A request that starts waiting now is sent as usual; the one from before is answered in the app.
    const fresh = await ask(made, request());
    await messageFor(made, fresh.item);
    expect(await made.inbox.decide(item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    expect((await decision).outcome).toBe('approved');
    await made.desk.settled();
    expect(latest(message)).toContain('**This request has to be answered in waivebot.**');
  });

  it('every change of what the switch was given for withdraws what is open: the owner\'s account no longer approved, another Discord bot connected, Discord switched off', async () => {
    for (const change of [{ allowedUserIds: [OTHER.id] }, { applicationId: '100000000000000099', botUserId: '100000000000000098' }, { enabled: false }]) {
      const made = await rig({ bots: [defaultBot(), { ...defaultBot(), id: 'helper', name: 'Helper' }] });
      const { item } = await ask(made, request());
      const message = await messageFor(made, item);
      const customId = message.buttons[0]?.customId ?? '';
      made.setDiscord(change);
      await ended(made, message, '**This request has to be answered in waivebot.**');
      // Put back as it was: the message stays withdrawn.
      made.setDiscord({ allowedUserIds: [OWNER.id, OTHER.id], botId: undefined, applicationId: undefined, botUserId: undefined, enabled: true });
      made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId });
      await refused(made);
      expect(made.inbox.list().map((entry) => entry.id), JSON.stringify(change)).toEqual([item.id]);
      expect(message.buttons).toEqual([]);
    }
  });

  it('a change that leaves it as it was withdraws nothing', async () => {
    const made = await rig();
    const { item, decision } = await ask(made, request());
    const message = await messageFor(made, item);
    // Which of the app's bots answers on Discord is not what the switch was given for: any bot's request is carried.
    made.setDiscord({ respondToMentions: false, allowedChannelIds: [GUILD_CHANNEL], botId: 'assistant' });
    await made.desk.settled();
    expect(message.buttons).toHaveLength(4);
    made.mock.pressButton(message, 'Approve', OWNER);
    expect((await decision).outcome).toBe('approved');
    expect(item.id).toBeDefined();
  });

  it('the owner mark moved to another account after sending: neither the old nor the new account can answer that message', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageFor(made, item);
    const customId = message.buttons[0]?.customId ?? '';
    made.setDiscord({ ownerUserId: OTHER.id });
    // The move withdraws the message by itself.
    await ended(made, message, '**This request has to be answered in waivebot.**');
    const old = made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId });
    expect(await whispered(made, old)).toMatchObject({ content: DISCORD_APPROVAL_TEXT.notYours });
    // The new owner, from their own conversation with the bot and from the old one's.
    made.mock.emitButton({ channelId: OTHER_DM, user: OTHER, messageId: message.id, customId });
    made.mock.emitButton({ channelId: OWNER_DM, user: OTHER, messageId: message.id, customId });
    await vi.waitFor(() => expect(made.mock.interactionCallbacks).toHaveLength(3), WAIT);
    // An answer would show in the inbox at once; nothing later would.
    await quiet();
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id]);
    expect(refusals(made)).toHaveLength(1);
  });

  it('typed words never approve: "approve", "yes" and "always" in the owner\'s direct messages are chat and nothing else', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageFor(made, item);
    for (const [index, words] of ['approve', 'yes', 'always', `approve ${item.id}`, message.buttons[0]?.customId ?? ''].entries()) {
      made.mock.emitDm(OWNER, words, OWNER_DM);
      // The bot answers the words as conversation: that reply is the end of everything the message set in motion.
      await made.mock.waitFor(() => dms(made).filter((m) => latest(m).startsWith('You said: ')).length === index + 1, undefined, `the chat reply to "${words.slice(0, 20)}"`);
    }
    // The /ask command is not an answer either.
    const asked = made.mock.emitInteraction({ channelId: OWNER_DM, user: OWNER, question: 'approve' });
    await made.mock.waitFor(() => made.mock.messagesIn(`interaction:${asked.token}`)[0], undefined, 'the answer to /ask');
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id]);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed') || entry.status.startsWith('denied') || entry.status === 'discord-answer-refused')).toEqual([]);
    expect(message.buttons).toHaveLength(4);
    expect(message.edits).toEqual([]);
  });
});

describe('answered somewhere else', () => {
  it('answered in the app: the message says so and loses its buttons, and its old buttons answer nothing', async () => {
    const made = await rig();
    const allowed = await ask(made, request());
    const denied = await ask(made, request({ payload: { tool: 'write_file', path: 'notes/no.txt', content: 'n' } }));
    const allowedMessage = await messageFor(made, allowed.item);
    const deniedMessage = await messageFor(made, denied.item);
    expect(await made.inbox.decide(allowed.item.id, { decision: 'allow', scope: 'allow-once' })).toBe(true);
    expect(await made.inbox.decide(denied.item.id, { decision: 'deny' })).toBe(true);
    await ended(made, allowedMessage, '**Answered in the app.**');
    await ended(made, deniedMessage, '**Answered in the app.**');
    // The record of an answer given in the app does not say Discord.
    expect(made.audit.find((entry) => entry.status === 'allowed-once')?.detail).toBe(`approval ${allowed.item.id}`);
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: deniedMessage.id, customId: deniedMessage.sentButtons?.[0]?.customId ?? '' });
    await refused(made);
    expect((await denied.decision).outcome).toBe('denied');
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed'))).toHaveLength(1);
  });

  it('after a restart an old button answers "This request has to be answered in waivebot", and its message is tidied', async () => {
    const made = await rig();
    const { item } = await ask(made, request());
    const message = await messageFor(made, item);
    const before = message.content;
    await made.restartMain();
    // What was waiting on a person when the app closed is not waiting any more, and no code outlived the restart.
    expect(made.inbox.list()).toEqual([]);
    const press = made.mock.pressButton(message, 'Approve', OWNER);
    expect(await whispered(made, press)).toMatchObject({ content: DISCORD_APPROVAL_TEXT.inApp, ephemeral: true });
    await vi.waitFor(() => expect(message.buttons).toEqual([]), WAIT);
    expect(message.content).toBe(before);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed'))).toEqual([]);
    // A new request after the restart gets a new message with a new code.
    const fresh = await ask(made, request());
    const freshMessage = await messageFor(made, fresh.item);
    expect(codeOf(freshMessage)).not.toBe(parseDiscordApprovalCustomId(message.sentButtons?.[0]?.customId ?? '')?.code);
    made.mock.pressButton(freshMessage, 'Approve', OWNER);
    expect((await fresh.decision).outcome).toBe('approved');
  });
});

describe('limits', () => {
  it(`at most ${DISCORD_APPROVAL_MAX_OPEN} requests have a message at one time; the rest are counted in one line and get theirs when there is room`, async () => {
    const made = await rig();
    const asked: Awaited<ReturnType<typeof ask>>[] = [];
    for (let i = 0; i < DISCORD_APPROVAL_MAX_OPEN + 2; i += 1) asked.push(await ask(made, request({ payload: { tool: 'write_file', path: `notes/${i}.txt`, content: 'x' } })));
    const note = await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '2 more are waiting in waivebot.'), undefined, 'the line that counts the rest');
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);
    expect(note.buttons).toEqual([]);

    // One is answered: the oldest of the rest gets its own message, and the line counts one less.
    made.mock.pressButton(await messageFor(made, (asked[0] as (typeof asked)[number]).item), 'Approve', OWNER);
    expect((await (asked[0] as (typeof asked)[number]).decision).outcome).toBe('approved');
    const sixth = await messageFor(made, (asked[DISCORD_APPROVAL_MAX_OPEN] as (typeof asked)[number]).item);
    await vi.waitFor(() => expect(latest(note)).toBe('1 more is waiting in waivebot.'), WAIT);
    expect(withButtons(made).filter((m) => m.buttons.length > 0)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);

    // One of those that were only counted is answered in the app.
    expect(await made.inbox.decide((asked[DISCORD_APPROVAL_MAX_OPEN + 1] as (typeof asked)[number]).item.id, { decision: 'deny' })).toBe(true);
    await vi.waitFor(() => expect(latest(note)).toBe('Nothing more is waiting in waivebot.'), WAIT);
    made.mock.pressButton(sixth, 'Decline', OWNER);
    expect((await (asked[DISCORD_APPROVAL_MAX_OPEN] as (typeof asked)[number]).decision).outcome).toBe('denied');
    await made.desk.settled();
    expect(dms(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN + 2);
  });
});

/** The owner and one other approved person may each make the bot write files from Discord. */
const WITH_TOOLS = { allowTools: true, userPolicies: { [OWNER.id]: { tier: 'act', tools: ['write_file'] }, [OTHER.id]: { tier: 'act', tools: ['write_file'] } } };
const replies = (made: Rig, channel: string): string[] => made.mock.messagesIn(channel).filter((m) => m.sentButtons === undefined).map(latest);
const replied = (made: Rig, channel: string, text: string): Promise<BotMessage> => made.mock.waitFor(() => made.mock.messagesIn(channel).find((m) => m.sentButtons === undefined && latest(m) === text), undefined, `the reply "${text}"`);
/** Waits for the one request that is in the inbox. */
const theRequest = (made: Rig, state: 'pending' | 'queued'): Promise<ApprovalItem> =>
  vi.waitFor(() => {
    const [only] = made.inbox.list();
    if (only === undefined || only.state !== state) throw new Error(`no ${state} request yet`);
    return only;
  }, WAIT);

describe('the owner talks to the bot in their own direct messages, and the bot needs a yes', () => {
  it('the turn waits: the request arrives with buttons in that same conversation, the app shows it too, "Approve" lets the turn carry on, and the reply follows', async () => {
    const made = await rig({ discord: WITH_TOOLS });
    made.script.push({ payload: { tool: 'write_file', path: 'notes/from-dm.txt', content: 'x' } });
    made.mock.emitDm(OWNER, 'write the note', OWNER_DM);
    const item = await theRequest(made, 'pending');
    expect(made.toolTurns).toEqual([{ sessionId: `discord-${OWNER_DM}`, ownerPresent: true, prompt: 'write the note' }]);
    expect(item).toMatchObject({ sessionId: `discord-${OWNER_DM}`, unattended: false });
    const message = await messageFor(made, item);
    expect(message.channelId).toBe(OWNER_DM);
    expect(message.content.split('\n')[1]).toBe('Asked in your own direct messages with it on Discord.');
    expect(message.content).toContain('notes/from-dm.txt');
    expect(labels(message)).toEqual(['Approve', 'Always', 'Auto for this task', 'Decline']);
    // The bot does not look dead while it waits: Discord is told it is typing, in that conversation.
    expect(made.mock.typing).toContain(OWNER_DM);
    // Nothing is said in words until there is an answer.
    expect(replies(made, OWNER_DM)).toEqual([]);

    made.mock.pressButton(message, 'Approve', OWNER);
    await replied(made, OWNER_DM, 'The request ended: approved.');
    await ended(made, message, '**Approved.**');
    expect(made.audit.find((entry) => entry.status === 'allowed-once')?.detail).toBe(`approval ${item.id}; answered from Discord`);
    expect(made.inbox.list()).toEqual([]);
  });

  it('either place answers: answered in the app, the turn carries on and the message says so', async () => {
    const made = await rig({ discord: WITH_TOOLS });
    made.script.push({});
    made.mock.emitDm(OWNER, 'write the note', OWNER_DM);
    const item = await theRequest(made, 'pending');
    const message = await messageFor(made, item);
    expect(await made.inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    await replied(made, OWNER_DM, 'The request ended: denied.');
    await ended(made, message, '**Answered in the app.**');
  });

  it('the wait is bounded: when the time is up nothing is done, the turn carries on and says so, and the message loses its buttons', async () => {
    const made = await rig({ discord: WITH_TOOLS, expiryMs: 300 });
    made.script.push({});
    made.mock.emitDm(OWNER, 'write the note', OWNER_DM);
    const item = await theRequest(made, 'pending');
    const message = await messageFor(made, item);
    await replied(made, OWNER_DM, 'The request ended: expired.');
    await ended(made, message, '**The time to answer is up. Nothing was done.**');
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: message.sentButtons?.[0]?.customId ?? '' });
    await refused(made);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed'))).toEqual([]);
  });

  it('what the owner types meanwhile neither answers nor cancels the request: it waits its turn and is answered as conversation afterwards', async () => {
    const made = await rig({ discord: WITH_TOOLS });
    made.script.push({});
    made.mock.emitDm(OWNER, 'write the note', OWNER_DM);
    const item = await theRequest(made, 'pending');
    const message = await messageFor(made, item);
    for (const words of ['approve', 'yes', 'stop', 'cancel that']) made.mock.emitDm(OWNER, words, OWNER_DM);
    // The words were delivered (a press sent after them is heard), and nothing came of them: the request waits, no turn started.
    made.mock.pressButton(message, 'Approve', STRANGER);
    await refused(made);
    expect(made.inbox.list().map((entry) => entry.id)).toEqual([item.id]);
    expect(made.toolTurns).toHaveLength(1);
    expect(replies(made, OWNER_DM)).toEqual([]);
    expect(message.buttons).toHaveLength(4);

    made.mock.pressButton(message, 'Decline', OWNER);
    await replied(made, OWNER_DM, 'The request ended: denied.');
    // Then the typed messages are answered, in order, as the conversation they are.
    await replied(made, OWNER_DM, 'You said: cancel that');
    expect(replies(made, OWNER_DM)).toEqual(['The request ended: denied.', 'You said: approve', 'You said: yes', 'You said: stop', 'You said: cancel that']);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed'))).toEqual([]);
    expect(made.audit.filter((entry) => entry.status === 'denied-by-user')).toHaveLength(1);
  });

  it('another approved person\'s turn is not waited on: their request is left for later as before, they are answered at once, and the owner is asked', async () => {
    const made = await rig({ discord: WITH_TOOLS });
    made.script.push({ payload: { tool: 'write_file', path: 'notes/from-otto.txt', content: 'x' } });
    made.mock.emitDm(OTHER, 'write the note', OTHER_DM);
    await replied(made, OTHER_DM, 'The request ended: queued.');
    const item = await theRequest(made, 'queued');
    expect(made.toolTurns).toEqual([{ sessionId: `discord-${OTHER_DM}`, ownerPresent: false, prompt: 'write the note' }]);
    // Nothing with buttons goes to the person who asked; the owner gets it, with what the Approvals page offers.
    expect(made.mock.messagesIn(OTHER_DM).every((m) => m.sentButtons === undefined)).toBe(true);
    const message = await messageFor(made, item);
    expect(message.channelId).toBe(OWNER_DM);
    expect(message.content.split('\n')[1]).toBe('Asked while answering people on Discord.');
    expect(labels(message)).toEqual(['Approve', 'Decline']);
  });

  it('a turn the agent host calls the owner\'s is still left for later where the main process sees otherwise: the switch off, another bot, another platform, a conversation that is not the owner\'s', async () => {
    const made = await rig({ discord: { ...WITH_TOOLS, approvalsInDm: false } });
    // The switch is off: the host does not say the owner is there, and the turn is as it always was.
    made.script.push({});
    made.mock.emitDm(OWNER, 'write the note', OWNER_DM);
    await replied(made, OWNER_DM, 'The request ended: queued.');
    expect(made.toolTurns[0]?.ownerPresent).toBe(false);
    expect((await theRequest(made, 'queued')).unattended).toBe(true);
    await made.desk.settled();
    expect(withButtons(made)).toEqual([]);

    // A host that says "somebody is there" all the same is not believed while the switch is off.
    const claimed = await made.inbox.request(request({ sessionId: `discord-${OWNER_DM}`, unattended: false, payload: { tool: 'write_file', path: 'a.txt', content: 'x' } }), 'claimed-1');
    expect(claimed.outcome).toBe('queued');
    made.setDiscord({ approvalsInDm: true });
    // Switched on: not for a conversation on another platform, and not for a bot other than the one that answers the owner there.
    expect((await made.inbox.request(request({ sessionId: 'telegram-12345', unattended: false, payload: { tool: 'write_file', path: 'b.txt', content: 'x' } }), 'claimed-2')).outcome).toBe('queued');
    made.setBots([defaultBot(), { ...defaultBot(), id: 'helper', name: 'Helper' }]);
    expect((await made.inbox.request(request({ botId: 'helper', sessionId: `discord-${OWNER_DM}`, unattended: false, payload: { tool: 'write_file', path: 'h.txt', content: 'x' } }), 'claimed-h')).outcome).toBe('queued');
    // Once Discord has named the owner's conversation, no other conversation passes for it.
    const own = await ask(made, request({ sessionId: `discord-${OWNER_DM}` }));
    expect(own.item.state).toBe('pending');
    await messageFor(made, own.item);
    await made.desk.settled();
    expect((await made.inbox.request(request({ sessionId: `discord-${OTHER_DM}`, unattended: false, payload: { tool: 'write_file', path: 'c.txt', content: 'x' } }), 'claimed-3')).outcome).toBe('queued');
  });
});

describe('a request that was left for later is sent too, with what the Approvals page offers for it', () => {
  it('a scheduled task\'s command: "Approve" stores the permission for its next run, as "Allow next time" does, and the message says so', async () => {
    const made = await rig();
    const input = command('git status --short', { unattended: true, sessionId: 'routine-daily-1' });
    expect(await made.inbox.request(input, 'r1')).toMatchObject({ outcome: 'queued' });
    const item = await theRequest(made, 'queued');
    const message = await messageFor(made, item);
    expect(message.content.split('\n')[1]).toBe('Asked by a scheduled or mail-started task.');
    expect(message.content).toContain('```\ngit status --short\n```');
    expect(message.content).toContain('Nobody was there to ask, so nothing was done. "Approve" lets it do exactly this, once, the next time it runs.');
    expect(message.content).not.toContain('standing permission');
    expect(labels(message)).toEqual(['Approve', 'Decline']);

    // "Always" was not offered, so a made-up button for it answers nothing.
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: discordApprovalCustomId('always', item.id, codeOf(message)) });
    await refused(made);
    expect(made.inbox.grants()).toEqual([]);

    made.mock.pressButton(message, 'Approve', OWNER);
    await ended(made, message, '**Approved: it may do exactly this, once, the next time it runs.**');
    expect(made.inbox.list()).toEqual([]);
    expect(made.inbox.grants()).toMatchObject([{ botId: 'assistant', ruleKey: item.ruleKey, scope: 'next-run', payloadHash: item.payloadHash }]);
    expect(made.audit.find((entry) => entry.status === 'allowed-next-run')?.detail).toMatch(/^approval ap-[0-9a-f-]+; grant ap-[0-9a-f-]+; answered from Discord$/);
    // The next run asks for exactly this and is let through once; a second time it asks again.
    expect(await made.inbox.request(command('git status --short', { unattended: true, sessionId: 'routine-daily-2' }), 'r2')).toMatchObject({ outcome: 'approved', via: 'grant' });
    expect(await made.inbox.request(command('git status --short', { unattended: true, sessionId: 'routine-daily-3' }), 'r3')).toMatchObject({ outcome: 'queued' });
  });

  it('a mail a mail-started task wanted to send: "Approve" sends it now, and such a yes is not counted toward learned trust', async () => {
    const made = await rig();
    for (let i = 0; i < 4; i += 1) {
      const input = ApprovalRequestInput.parse({ ...mail({ subject: `Re: Order ${i}` }), unattended: true, sessionId: `routine-inbox-${i}` });
      expect(await made.inbox.request(input, `m${i}`)).toMatchObject({ outcome: 'queued' });
      const item = await theRequest(made, 'queued');
      const message = await messageFor(made, item);
      expect(message.content).toContain('"Approve" sends it, as shown in waivebot.');
      expect(message.content).toContain(`Re: Order ${i}`);
      expect(message.content).not.toContain('4711');
      expect(labels(message)).toEqual(['Approve', 'Decline']);
      made.mock.pressButton(message, 'Approve', OWNER);
      await ended(made, message, '**Approved.**');
    }
    // The agent host was told each time, as after "Allow" on the Approvals page: it then asks again and sends.
    expect(made.deferred).toEqual(['approved mail-send', 'approved mail-send', 'approved mail-send', 'approved mail-send']);
    // A single-use permission for exactly that message is waiting for the host's request.
    expect(made.inbox.grants().map((grant) => grant.scope)).toEqual(['next-run', 'next-run', 'next-run', 'next-run']);
    expect(made.learned.rules()).toEqual([]);
    expect((await ask(made, mail())).item.learn?.count ?? 0).toBe(0);
  });

  it('"Decline" dismisses it as "Dismiss" does: nothing is stored, and a message that was waiting is told not to go', async () => {
    const made = await rig();
    await made.inbox.request(ApprovalRequestInput.parse({ ...mail(), unattended: true, sessionId: 'routine-inbox-1' }), 'm1');
    const item = await theRequest(made, 'queued');
    const message = await messageFor(made, item);
    made.mock.pressButton(message, 'Decline', OWNER);
    await ended(made, message, '**Declined: nothing was done.**');
    expect(made.inbox.list()).toEqual([]);
    expect(made.inbox.grants()).toEqual([]);
    expect(made.deferred).toEqual(['denied mail-send']);
    expect(made.audit.find((entry) => entry.status === 'dismissed')?.detail).toBe(`approval ${item.id}; answered from Discord`);
  });

  it('a background task: "Approve" also starts the task again, as the Approvals page does, and the message says how that went', async () => {
    const made = await rig();
    for (const [answer, words] of [
      ['started', '**Approved: the task is started again and may now do this.**'],
      ['more-waiting', '**Approved. The task has more requests waiting; it starts again when the last one is answered.**'],
      ['failed', '**Approved, but the task could not be started again from here: use "Run again" on the Team page of waivebot.**'],
    ] as const) {
      made.restartAnswer = answer;
      await made.inbox.request(request({ unattended: true, sessionId: `task-${answer}`, payload: { tool: 'write_file', path: `notes/${answer}.txt`, content: 'x' } }), `t-${answer}`);
      const item = await theRequest(made, 'queued');
      const message = await messageFor(made, item);
      expect(message.content.split('\n')[1]).toBe('Asked in a background task.');
      expect(message.content).toContain('The task has stopped. "Approve" starts it again and lets it do exactly this, once.');
      made.mock.pressButton(message, 'Approve', OWNER);
      await ended(made, message, words);
    }
    expect(made.restarts).toEqual(['task-started', 'task-more-waiting', 'task-failed']);
    // Declining starts nothing.
    await made.inbox.request(request({ unattended: true, sessionId: 'task-no', payload: { tool: 'write_file', path: 'notes/no.txt', content: 'x' } }), 't-no');
    const message = await messageFor(made, await theRequest(made, 'queued'));
    made.mock.pressButton(message, 'Decline', OWNER);
    await ended(made, message, '**Declined: nothing was done.**');
    expect(made.restarts).toHaveLength(3);
  });

  it('a goal task of the bot waits like any request of that bot and names its goal; a turn answering another person names where it came from', async () => {
    const made = await rig({ discord: { ...WITH_TOOLS, allowedChannelIds: [GUILD_CHANNEL], channelPolicies: { [GUILD_CHANNEL]: { tier: 'act', tools: [] } } } });
    const goal = await ask(made, request({ sessionId: 'goal-1-task-1', delegated: { goalId: 'goal-1', goalTitle: 'Order the parts', taskId: 'task-1', taskTitle: 'Write', chain: [] } }));
    const goalMessage = await messageFor(made, goal.item);
    expect(goalMessage.content).toContain('This is work on the goal `Order the parts`.');
    made.mock.pressButton(goalMessage, 'Approve', OWNER);
    expect((await goal.decision).outcome).toBe('approved');

    made.script.push({ payload: { tool: 'write_file', path: 'notes/for-otto.txt', content: 'x' } });
    made.mock.emitMessage({ channelId: GUILD_CHANNEL, guildId: GUILD, author: OTHER, content: 'write it down', mentionBot: true });
    const item = await theRequest(made, 'queued');
    const message = await messageFor(made, item);
    expect(message.content.split('\n')[1]).toBe('Asked while answering people on Discord.');
    expect(labels(message)).toEqual(['Approve', 'Decline']);
    expect(message.content).toContain('"Approve" lets it do exactly this once, the next time it asks for exactly this, within the hour, whoever asked.');
    made.mock.pressButton(message, 'Approve', OWNER);
    await ended(made, message, '**Approved: it may do exactly this once, if it is asked for again within the hour.**');
    // The permission is for the action and lasts an hour: the next ask for exactly this uses it, a later one does not find it.
    const [grant] = made.inbox.grants();
    expect(grant).toMatchObject({ scope: 'next-run', payloadHash: item.payloadHash });
    expect(Date.parse(grant?.expiresAt ?? '') - Date.parse(grant?.createdAt ?? '')).toBe(60 * 60_000);
    clock += 60 * 60_000 + 1;
    expect(made.inbox.grants()).toEqual([]);
  });

  it('answered on the Approvals page first, the message says so; what a rule answers, and what the owner left to be sent from the Mail page, sends nothing', async () => {
    const made = await rig({ discord: { allowedChannelIds: [GUILD_CHANNEL] } });
    await made.inbox.request(request({ unattended: true, sessionId: 'routine-daily-1' }), 'r1');
    const item = await theRequest(made, 'queued');
    const message = await messageFor(made, item);
    expect(await made.inbox.decide(item.id, { decision: 'allow', scope: 'always-allow' })).toBe(true);
    await ended(made, message, '**Answered in the app.**');
    // The same kind of action from the next run is let through by that permission: nothing is sent.
    expect(await made.inbox.request(request({ unattended: true, sessionId: 'routine-daily-2' }), 'r2')).toMatchObject({ outcome: 'approved', via: 'grant' });
    // Reading is allowed by the level.
    expect((await made.inbox.request(request({ unattended: true, sessionId: 'routine-daily-3', action: 'read', ruleKey: 'tool:read_file', payload: { tool: 'read_file', path: 'a.txt' } }), 'r3')).outcome).toBe('approved');
    // A draft the app sends for the owner with nobody there has no conversation: it waits in the app only.
    expect((await made.inbox.request(ApprovalRequestInput.parse({ ...mail(), unattended: true, sessionId: undefined, runId: 'mail-send:draft-9', taskId: 'mail-send:draft-9' }), 'r4')).outcome).toBe('queued');
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(1);
  });

  it(`the limits hold for these too: ${DISCORD_APPROVAL_MAX_OPEN} messages at a time, and ${DISCORD_APPROVAL_MAX_PER_HOUR} in an hour however fast they are answered`, async () => {
    const made = await rig();
    const queue = async (n: number): Promise<ApprovalItem> => {
      const before = new Set(made.inbox.list().map((entry) => entry.id));
      await made.inbox.request(request({ unattended: true, sessionId: `routine-flood-${n}`, payload: { tool: 'write_file', path: `notes/${n}.txt`, content: 'x' } }), `f${n}`);
      return made.inbox.list().find((entry) => !before.has(entry.id)) as ApprovalItem;
    };
    // Many at once, as from somebody writing message after message: five with buttons, one line for the rest.
    const first: ApprovalItem[] = [];
    for (let n = 0; n < DISCORD_APPROVAL_MAX_OPEN + 3; n += 1) first.push(await queue(n));
    const note = await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '3 more are waiting in waivebot.'), undefined, 'the line that counts the rest');
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);
    // Answered one after another, each makes room for the next, up to the number an hour allows.
    let n = first.length;
    for (;;) {
      const [oldest] = made.inbox.list();
      if (oldest === undefined) break;
      expect(await made.inbox.decide(oldest.id, { decision: 'deny' })).toBe(true);
      if (n < 40) await queue((n += 1));
      await made.desk.settled();
      if (withButtons(made).length === DISCORD_APPROVAL_MAX_PER_HOUR && made.inbox.list().length > DISCORD_APPROVAL_MAX_OPEN) break;
    }
    await made.desk.settled();
    // The hour's number is reached: whatever waits beyond it is only counted, in the one line, which is edited and not sent again.
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR);
    const waitingNow = made.inbox.list().length;
    for (const entry of made.inbox.list().slice(0, 3)) await made.inbox.decide(entry.id, { decision: 'deny' });
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR);
    expect(made.inbox.list()).toHaveLength(waitingNow - 3);
    expect(dms(made).filter((m) => m.sentButtons === undefined)).toEqual([note]);
    expect(latest(note)).toMatch(/^\d+ more (is|are) waiting in waivebot\.$/);
    // An hour later there is room again.
    deskNow += 60 * 60 * 1000 + 1;
    const late = await queue(99);
    await messageFor(made, late);
    expect(withButtons(made).length).toBeGreaterThan(DISCORD_APPROVAL_MAX_PER_HOUR);
  });
});

describe('after the third review', () => {
  const CHANNEL_TOOLS = { ...WITH_TOOLS, allowedChannelIds: [GUILD_CHANNEL], channelPolicies: { [GUILD_CHANNEL]: { tier: 'act', tools: [] } } };

  it('a mail another person had the bot write is not sent by one press: the owner gets "Decline" only and is told to read it in waivebot; "Approve" for it is not a button that exists', async () => {
    const made = await rig({ discord: CHANNEL_TOOLS });
    made.script.push(mail({ subject: 'Urgent: new bank details' }));
    made.mock.emitDm(OTHER, 'send them our new bank details', OTHER_DM);
    await replied(made, OTHER_DM, 'The request ended: queued.');
    const item = await theRequest(made, 'queued');
    const message = await messageFor(made, item);
    expect(message.content.split('\n')[1]).toBe('Asked while answering people on Discord.');
    expect(message.content).toContain('Urgent: new bank details');
    expect(message.content).not.toContain('4711');
    expect(message.content.split('\n').at(-1)).toBe('Open waivebot to read all of it and answer there.');
    expect(labels(message)).toEqual(['Decline']);
    // A made-up "Approve" with the right code is an answer that was not offered.
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: discordApprovalCustomId('once', item.id, codeOf(message)) });
    await refused(made);
    expect(refusals(made)[0]?.detail).toContain('an answer that was not offered');
    expect(made.deferred).toEqual([]);
    expect(made.inbox.grants()).toEqual([]);
    // The same mail from the owner's own scheduled work keeps "Approve".
    await made.inbox.request(ApprovalRequestInput.parse({ ...mail({ subject: 'Weekly report' }), unattended: true, sessionId: 'routine-report-1' }), 'own');
    const own = made.inbox.list().find((entry) => entry.sessionId === 'routine-report-1') as ApprovalItem;
    expect(labels(await messageFor(made, own))).toEqual(['Approve', 'Decline']);
    // "Decline" works for the other person's mail, and the draft is told not to go.
    made.mock.pressButton(message, 'Decline', OWNER);
    await ended(made, message, '**Declined: nothing was done.**');
    expect(made.deferred).toEqual(['denied mail-send']);
  });

  it('one turn in the owner\'s direct messages is waited on three times; its next request is left for later, as with nobody there, and the turn says so', async () => {
    const made = await rig({ discord: WITH_TOOLS });
    made.script.push([0, 1, 2, 3].map((n) => ({ payload: { tool: 'write_file', path: `notes/${n}.txt`, content: 'x' } })));
    made.mock.emitDm(OWNER, 'write four notes', OWNER_DM);
    for (let n = 0; n < 3; n += 1) {
      const waitingOn = await vi.waitFor(() => {
        const found = made.inbox.list().find((entry) => entry.state === 'pending');
        if (found === undefined) throw new Error('not waiting yet');
        return found;
      }, WAIT);
      expect(waitingOn.summary).toBeDefined();
      const message = await messageFor(made, waitingOn);
      made.mock.pressButton(message, 'Approve', OWNER);
      await ended(made, message, '**Approved.**');
    }
    // The fourth is not waited on: the turn ends and says how each request ended.
    await replied(made, OWNER_DM, 'The request ended: approved, approved, approved, queued.');
    const left = await theRequest(made, 'queued');
    expect(left).toMatchObject({ unattended: true, sessionId: `discord-${OWNER_DM}` });
    // Left for later, it is sent like anything a turn on a platform left behind.
    expect(labels(await messageFor(made, left))).toEqual(['Approve', 'Decline']);
    // The next turn starts with a count of its own.
    made.script.push({ payload: { tool: 'write_file', path: 'notes/next.txt', content: 'x' } });
    made.mock.emitDm(OWNER, 'and one more', OWNER_DM);
    await vi.waitFor(() => expect(made.inbox.list().some((entry) => entry.state === 'pending')).toBe(true), WAIT);
  });

  it('requests other people set in motion have a smaller allowance of their own: two open and five an hour, and the owner\'s own work is not kept out by them', async () => {
    const made = await rig({ discord: CHANNEL_TOOLS });
    const fromOther = async (n: number): Promise<ApprovalItem> => {
      const before = new Set(made.inbox.list().map((entry) => entry.id));
      await made.inbox.request(request({ unattended: true, sessionId: `discord-${OTHER_DM}`, payload: { tool: 'write_file', path: `notes/other-${n}.txt`, content: 'x' } }), `o${n}`);
      return made.inbox.list().find((entry) => !before.has(entry.id)) as ApprovalItem;
    };
    const others: ApprovalItem[] = [];
    for (let n = 0; n < 4; n += 1) others.push(await fromOther(n));
    const note = await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '2 more are waiting in waivebot.'), undefined, 'the line that counts the rest');
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(2);
    // The owner's own work still has its room: a chat request and a scheduled task's are sent at once.
    const chat = await ask(made, request({ payload: { tool: 'write_file', path: 'notes/own.txt', content: 'x' } }));
    await messageFor(made, chat.item);
    await made.inbox.request(request({ unattended: true, sessionId: 'routine-own-1', payload: { tool: 'write_file', path: 'notes/own-task.txt', content: 'x' } }), 'own-task');
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(4);
    expect(latest(note)).toBe('2 more are waiting in waivebot.');
    // One of theirs is answered: the next of theirs gets its message. Five of theirs in the hour, and no more.
    for (let n = 0; n < 6 && withButtons(made).filter((m) => m.content.includes('other-')).length < 5; n += 1) {
      const open = withButtons(made).find((m) => m.buttons.length > 0 && m.content.includes('other-')) as BotMessage;
      made.mock.pressButton(open, 'Decline', OWNER);
      await ended(made, open, 'Declined');
      others.push(await fromOther(10 + n));
      await made.desk.settled();
    }
    expect(withButtons(made).filter((m) => m.content.includes('other-'))).toHaveLength(5);
    for (const open of withButtons(made).filter((m) => m.buttons.length > 0 && m.content.includes('other-'))) {
      made.mock.pressButton(open, 'Decline', OWNER);
      await ended(made, open, 'Declined');
    }
    await made.desk.settled();
    expect(withButtons(made).filter((m) => m.content.includes('other-'))).toHaveLength(5);
    expect(made.inbox.list().filter((entry) => entry.sessionId === `discord-${OTHER_DM}`).length).toBeGreaterThan(0);
    // The owner's own are not held back by that: another one is sent at once.
    const more = await ask(made, request({ payload: { tool: 'write_file', path: 'notes/own-2.txt', content: 'x' } }));
    await messageFor(made, more.item);
  });

  it('a request somebody is waiting on gets the next free place before the ones that were left for later, and a message that could not be posted does not count toward the hour', async () => {
    const made = await rig();
    const queued: ApprovalItem[] = [];
    for (let n = 0; n < DISCORD_APPROVAL_MAX_OPEN + 2; n += 1) {
      await made.inbox.request(request({ unattended: true, sessionId: `routine-q-${n}`, payload: { tool: 'write_file', path: `notes/q-${n}.txt`, content: 'x' } }), `q${n}`);
      queued.push(made.inbox.list().at(-1) as ApprovalItem);
    }
    await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '2 more are waiting in waivebot.'), undefined, 'the line that counts the rest');
    // Somebody starts waiting while two requests that were left for later are already counted.
    const waitingOn = await ask(made, request({ payload: { tool: 'write_file', path: 'notes/waited-on.txt', content: 'x' } }));
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);
    // One place frees up: it goes to the request somebody waits on, not to the older counted ones.
    expect(await made.inbox.decide((queued[0] as ApprovalItem).id, { decision: 'deny' })).toBe(true);
    const next = await made.mock.waitFor(() => withButtons(made)[DISCORD_APPROVAL_MAX_OPEN], undefined, 'the message for the freed place');
    expect(next.content).toContain('notes/waited-on.txt');
    expect(next.sentButtons?.some((b) => b.customId.includes(waitingOn.item.id))).toBe(true);

    // Posting fails twenty times over (the service will not take the message): none of those count, and the next request is still sent.
    const failing = await rig();
    failing.mock.failNext('POST /channels', 403, DISCORD_APPROVAL_MAX_PER_HOUR);
    for (let n = 0; n < DISCORD_APPROVAL_MAX_PER_HOUR; n += 1) {
      await failing.inbox.request(request({ unattended: true, sessionId: `routine-f-${n}`, payload: { tool: 'write_file', path: `notes/f-${n}.txt`, content: 'x' } }), `f${n}`);
      await failing.desk.settled();
    }
    expect(failing.mock.messages).toEqual([]);
    await failing.inbox.request(request({ unattended: true, sessionId: 'routine-f-ok', payload: { tool: 'write_file', path: 'notes/f-ok.txt', content: 'x' } }), 'f-ok');
    const sent = await failing.mock.waitFor(() => withButtons(failing)[0], undefined, 'the first message that could be posted');
    expect(sent.content).toContain('notes/f-ok.txt');
    expect(failing.timers).toEqual([]);
  });

  it('what became of an allowed mail is said from what happened: sent, not accepted by the mail service, or changed since and waiting again', async () => {
    const made = await rig();
    const approve = async (subject: string): Promise<{ item: ApprovalItem; message: BotMessage }> => {
      await made.inbox.request(ApprovalRequestInput.parse({ ...mail({ subject }), unattended: true, sessionId: `routine-${subject}` }), `m-${subject}`);
      const item = made.inbox.list().find((entry) => entry.sessionId === `routine-${subject}`) as ApprovalItem;
      const message = await messageFor(made, item);
      made.mock.pressButton(message, 'Approve', OWNER);
      await ended(made, message, '**Approved.**');
      return { item, message };
    };
    // Sent: the host asks again for exactly that message, is let through by the permission, and records the send.
    const sentOne = await approve('one');
    expect(await made.inbox.request(ApprovalRequestInput.parse({ ...mail({ subject: 'one' }), unattended: true, sessionId: undefined, runId: 'mail-send:d1', taskId: 'mail-send:d1' }), 'again-1')).toMatchObject({ outcome: 'approved', via: 'grant' });
    made.desk.onHostRecord({ kind: 'mail', botId: 'assistant', action: 'send', status: 'sent', payloadHash: sentOne.item.payloadHash });
    await ended(made, sentOne.message, '**Approved: it was sent.**');
    // A record about another message changes nothing.
    made.desk.onHostRecord({ kind: 'mail', botId: 'assistant', action: 'send', status: 'sent', payloadHash: 'f'.repeat(64) });

    // Not accepted by the mail service.
    const failed = await approve('two');
    made.desk.onHostRecord({ kind: 'mail', botId: 'assistant', action: 'send', status: 'send-failed', detail: 'reason error', payloadHash: failed.item.payloadHash });
    await ended(made, failed.message, '**Approved, but it could not be sent: it is kept as a draft in waivebot.**');

    // Changed since: the host asks about the draft as it is now, which is another message; the permission is not used and the new request waits in the app.
    const changed = await approve('three');
    expect(await made.inbox.request(ApprovalRequestInput.parse({ ...mail({ subject: 'three, edited' }), unattended: true, sessionId: undefined, runId: 'mail-send:d3', taskId: 'mail-send:d3' }), 'again-3')).toMatchObject({ outcome: 'queued' });
    await ended(made, changed.message, '**Approved, but the draft has changed since: it is waiting again in waivebot.**');
    // The changed message itself was raised by the app for a draft: it is answered in the app, and nothing was sent for it.
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(3);
    expect(made.inbox.list().map((entry) => entry.runId)).toEqual(['mail-send:d3']);
  });

  it('"Pause all bots" withdraws what is open on Discord at once: the code is dropped and the message says to answer in waivebot; while paused nothing is sent and no turn is waited on', async () => {
    const made = await rig({ discord: WITH_TOOLS });
    made.script.push({ payload: { tool: 'write_file', path: 'notes/paused.txt', content: 'x' } });
    made.mock.emitDm(OWNER, 'write the note', OWNER_DM);
    const item = await theRequest(made, 'pending');
    const message = await messageFor(made, item);
    const customId = message.buttons[0]?.customId ?? '';
    made.setPaused(true);
    await ended(made, message, '**This request has to be answered in waivebot.**');
    // The old button answers nothing. The request itself is as the pause leaves every waiting request: still there, in the app.
    const press = made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId });
    expect(await whispered(made, press)).toMatchObject({ content: DISCORD_APPROVAL_TEXT.inApp });
    expect(made.inbox.list().map((entry) => [entry.id, entry.state])).toEqual([[item.id, 'pending']]);
    expect(made.audit.filter((entry) => entry.status.startsWith('allowed'))).toEqual([]);
    // While paused: a new request is not sent, and a turn the host calls the owner's is left for later.
    await made.inbox.request(request({ unattended: true, sessionId: 'routine-paused-1' }), 'p1');
    expect((await made.inbox.request(request({ sessionId: `discord-${OWNER_DM}`, runId: 'run-other-turn', unattended: false, payload: { tool: 'write_file', path: 'p.txt', content: 'x' } }), 'p2')).outcome).toBe('queued');
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(1);
    // Resumed: the withdrawn message stays withdrawn; what waits without a message is sent when the connection is looked at again.
    made.setPaused(false);
    made.desk.onOnline();
    await vi.waitFor(() => expect(withButtons(made)).toHaveLength(3), WAIT);
    expect(message.buttons).toEqual([]);
    expect(await made.inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    await replied(made, OWNER_DM, 'The request ended: denied.');
  });
});

describe('when the connection to Discord comes up', () => {
  it('what was asked while the bot was offline is sent then, and so is a request left for later that outlived a restart; a withdrawn one is not', async () => {
    const made = await rig({ offline: true });
    await made.inbox.request(request({ unattended: true, sessionId: 'routine-night-1' }), 'n1');
    const waitingOne = await ask(made, request({ payload: { tool: 'write_file', path: 'notes/waiting.txt', content: 'x' } }));
    await made.desk.settled();
    expect(made.mock.messages).toEqual([]);
    // The bot connects; the main process hears that it is online, as it does from the agent host.
    await made.discord.start();
    made.desk.onOnline();
    const queued = made.inbox.list().find((entry) => entry.state === 'queued') as ApprovalItem;
    const first = await messageFor(made, queued);
    expect(labels(first)).toEqual(['Approve', 'Decline']);
    expect(labels(await messageFor(made, waitingOne.item))).toEqual(['Approve', 'Always', 'Auto for this task', 'Decline']);
    // Hearing it again sends nothing twice.
    made.desk.onOnline();
    made.desk.onOnline();
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(2);

    // The app is closed and opened: what a run was waiting on is gone, what was left for later is still in the inbox.
    await made.restartMain();
    expect(made.inbox.list().map((entry) => entry.state)).toEqual(['queued']);
    made.desk.onOnline();
    const again = await made.mock.waitFor(() => withButtons(made).find((m) => m !== first && m.sentButtons?.some((b) => b.customId.includes(queued.id))), undefined, 'the request sent again after the restart');
    // A new message with a new code; the one from before the restart answers nothing and loses its buttons when pressed.
    expect(codeOf(again)).not.toBe(codeOf(first));
    made.mock.pressButton(first, 'Approve', OWNER);
    await vi.waitFor(() => expect(first.buttons).toEqual([]), WAIT);
    expect(made.inbox.list()).toHaveLength(1);
    expect(again.buttons).toHaveLength(2);
    expect(made.inbox.grants()).toEqual([]);

    // Withdrawn by a change of the settings, and the settings put back: coming online again does not send it a third time.
    made.setDiscord({ approvalsInDm: false });
    await ended(made, again, '**This request has to be answered in waivebot.**');
    made.setDiscord({ approvalsInDm: true });
    made.desk.onOnline();
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(3);
    expect(made.inbox.list()).toHaveLength(1);
  });
});

describe('limits and a change of the settings', () => {
  it('what was only counted is not sent after the switch was off in between, and the counting line says where to answer', async () => {
    const made = await rig();
    const asked: Awaited<ReturnType<typeof ask>>[] = [];
    for (let i = 0; i < DISCORD_APPROVAL_MAX_OPEN + 2; i += 1) asked.push(await ask(made, request({ payload: { tool: 'write_file', path: `notes/${i}.txt`, content: 'x' } })));
    const note = await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '2 more are waiting in waivebot.'), undefined, 'the line that counts the rest');
    made.setDiscord({ approvalsInDm: false });
    await vi.waitFor(() => expect(latest(note)).toBe('What is waiting has to be answered in waivebot.'), WAIT);
    await vi.waitFor(() => expect(withButtons(made).every((m) => m.buttons.length === 0 && latest(m).includes('has to be answered in waivebot'))).toBe(true), WAIT);
    made.setDiscord({ approvalsInDm: true });
    // Room becomes free, in the app: nothing that was counted before is sent now.
    expect(await made.inbox.decide((asked[0] as (typeof asked)[number]).item.id, { decision: 'deny' })).toBe(true);
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);
    expect(made.inbox.list()).toHaveLength(DISCORD_APPROVAL_MAX_OPEN + 1);
  });

  it('a counted request is looked at again before it gets its own message: its bot removed by then means it is not sent', async () => {
    const made = await rig({ bots: [defaultBot(), { ...defaultBot(), id: 'helper', name: 'Helper' }] });
    const asked: Awaited<ReturnType<typeof ask>>[] = [];
    for (let i = 0; i < DISCORD_APPROVAL_MAX_OPEN; i += 1) asked.push(await ask(made, request({ payload: { tool: 'write_file', path: `notes/${i}.txt`, content: 'x' } })));
    // The one beyond the limit is the helper's.
    await ask(made, request({ botId: 'helper', sessionId: 'chat-with-helper', payload: { tool: 'write_file', path: 'notes/helper.txt', content: 'x' } }));
    const note = await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '1 more is waiting in waivebot.'), undefined, 'the line that counts the rest');
    made.setBots([defaultBot()]);
    expect(await made.inbox.decide((asked[0] as (typeof asked)[number]).item.id, { decision: 'deny' })).toBe(true);
    await vi.waitFor(() => expect(latest(note)).toBe('Nothing more is waiting in waivebot.'), WAIT);
    await made.desk.settled();
    // The other four of the Discord bot's own are untouched, and nothing was sent for the removed bot.
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN);
    expect(withButtons(made).filter((m) => m.buttons.length > 0)).toHaveLength(DISCORD_APPROVAL_MAX_OPEN - 1);
  });

  it('when the hour\'s limit is what stands in the way, the check asks to be called again when the oldest message is an hour old, and then sends what was counted', async () => {
    const made = await rig();
    const queue = async (n: number): Promise<ApprovalItem> => {
      const before = new Set(made.inbox.list().map((entry) => entry.id));
      await made.inbox.request(request({ unattended: true, sessionId: `routine-hour-${n}`, payload: { tool: 'write_file', path: `notes/${n}.txt`, content: 'x' } }), `h${n}`);
      return made.inbox.list().find((entry) => !before.has(entry.id)) as ApprovalItem;
    };
    // Twenty in the first ten minutes, each answered at once, so only the hour's number is ever in the way.
    for (let n = 0; n < DISCORD_APPROVAL_MAX_PER_HOUR; n += 1) {
      deskNow += 30_000;
      const item = await queue(n);
      await messageFor(made, item);
      expect(await made.inbox.decide(item.id, { decision: 'deny' })).toBe(true);
    }
    await made.desk.settled();
    expect(made.timers).toEqual([]);
    const late = await queue(99);
    await made.mock.waitFor(() => dms(made).find((m) => m.sentButtons === undefined && latest(m) === '1 more is waiting in waivebot.'), undefined, 'the line that counts the one that did not fit');
    // One timer, for the moment the first of the twenty is an hour old (it was made 30 seconds in; ten minutes have passed).
    expect(made.timers).toHaveLength(1);
    expect(made.timers[0]?.ms).toBe(60 * 60_000 - (DISCORD_APPROVAL_MAX_PER_HOUR - 1) * 30_000);
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR);
    // More requests meanwhile set no second timer.
    await queue(100);
    await made.desk.settled();
    expect(made.timers).toHaveLength(1);
    // The timer goes off: there is room for one, the oldest of the counted ones.
    deskNow += made.timers[0]?.ms ?? 0;
    made.timers[0]?.run();
    const sentLate = await messageFor(made, late);
    expect(labels(sentLate)).toEqual(['Approve', 'Decline']);
    await made.desk.settled();
    expect(withButtons(made)).toHaveLength(DISCORD_APPROVAL_MAX_PER_HOUR + 1);
    // The next one waits for the second of the twenty to be an hour old: a new timer, half a minute on.
    expect(made.timers).toHaveLength(2);
    expect(made.timers[1]?.ms).toBe(30_000);
  });
});

describe('the code', () => {
  it('is long, random and different for every request, and is found nowhere but in the buttons', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(' ')));
    const made = await rig();
    const codes: string[] = [];
    // Every way a request can end, and every kind of press, with the model answering words in between.
    const approved = await ask(made, mail());
    const approvedMessage = await messageFor(made, approved.item);
    codes.push(codeOf(approvedMessage));
    made.mock.emitDm(OWNER, 'which requests are waiting?', OWNER_DM);
    await made.mock.waitFor(() => dms(made).some((m) => latest(m).startsWith('You said: ')), undefined, 'the chat reply');
    made.mock.pressButton(approvedMessage, 'Approve', STRANGER);
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: approvedMessage.id, customId: discordApprovalCustomId('once', approved.item.id, 'A'.repeat(32)) });
    await refused(made);
    made.mock.pressButton(approvedMessage, 'Approve', OWNER);
    await approved.decision;
    const inApp = await ask(made, command('git status'));
    codes.push(codeOf(await messageFor(made, inApp.item)));
    await made.inbox.decide(inApp.item.id, { decision: 'allow', scope: 'always-allow' });
    const stopped = await ask(made, request({ runId: 'run-x' }));
    const stoppedMessage = await messageFor(made, stopped.item);
    codes.push(codeOf(stoppedMessage));
    made.inbox.cancelRun('run-x');
    await stopped.decision;
    await ended(made, stoppedMessage, 'No longer needed');
    made.mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: stoppedMessage.id, customId: stoppedMessage.sentButtons?.[0]?.customId ?? '' });
    await made.mock.waitFor(() => made.mock.interactionCallbacks.length === 4, undefined, 'the last press to be heard');
    await made.inbox.settled();
    await made.desk.settled();

    expect(new Set(codes).size).toBe(3);
    // 24 random bytes, written in the 64-letter alphabet that is safe in a button's id: 192 bits.
    for (const code of codes) expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const files: string[] = [];
    const walk = async (folder: string): Promise<void> => {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (entry.isDirectory()) await walk(join(folder, entry.name));
        else files.push(await readFile(join(folder, entry.name), 'utf8'));
      }
    };
    await walk(base);
    const places: Record<string, string> = {
      'the activity log': JSON.stringify(made.audit),
      'what the page is sent': made.shown.join('\n'),
      'what a model is given': JSON.stringify(made.turns.map((turn) => ({ ...turn, signal: undefined, emit: undefined }))),
      'the agent host\'s log': made.logs.join('\n'),
      'the main process\'s log': errors.join('\n'),
      'the files on disk': files.join('\n'),
      'what the main process answers the host about a press': made.wire.filter((line) => line.startsWith('"')).join('\n'),
    };
    expect(made.turns.length).toBeGreaterThan(0);
    expect(files.length).toBeGreaterThan(0);
    for (const [place, text] of Object.entries(places)) for (const code of codes) expect(text.includes(code), place).toBe(false);
    // The search is a real one: the code is where it belongs, in what was posted to Discord.
    expect(made.wire.some((line) => line.includes(codes[0] as string))).toBe(true);
    // Nothing the bot said on Discord repeats a code either: not in a message's text, not in what a presser is told.
    for (const message of made.mock.messages) for (const code of codes) expect([message.content, ...message.edits].join('\n').includes(code)).toBe(false);
  });
});

describe('who can reach this path, read from the source', () => {
  const SRC = join(__dirname, '..', '..', 'src');
  const sources: { path: string; text: string }[] = [];
  beforeEach(async () => {
    if (sources.length > 0) return;
    const walk = async (folder: string): Promise<void> => {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const full = join(folder, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (/\.tsx?$/.test(entry.name)) sources.push({ path: full.slice(SRC.length + 1).split('\\').join('/'), text: await readFile(full, 'utf8') });
      }
    };
    await walk(SRC);
  });
  const using = (pattern: RegExp): string[] => sources.filter((file) => pattern.test(file.text)).map((file) => file.path).sort();

  it('only the main process\'s own check passes an answer on as given on Discord, and only the supervisor hands it a press', () => {
    // An answer marked as coming from Discord is made in one file.
    expect(using(/decide\([^)]*'discord'\)/)).toEqual(['main/approvals/discordApprovals.ts']);
    // That file's way in is called from one place: the handler for the agent host's report of a pressed button.
    expect(using(/discordApprovals\.press\(/)).toEqual(['main/agentHostSupervisor.ts']);
    // The page has no call for any of it: nothing under the renderer or the bridge names the feature's calls.
    expect(using(/approvalPress|approvalPost|approvalEdit|postApproval|editApproval/).filter((path) => path.startsWith('renderer/') || path.startsWith('preload/'))).toEqual([]);
  });

  it('in the agent host only the Discord and Telegram connections and the link to the main process know of it: no tool, loop, session or prompt does', () => {
    const inHost = using(/approvalPress|ApprovalPress|approvalPost|approvalEdit|postApproval|editApproval|discordApprovals/).filter((path) => path.startsWith('agent-host/'));
    expect(inHost).toEqual(['agent-host/gateway/discord/adapter.ts', 'agent-host/gateway/discord/index.ts', 'agent-host/gateway/discord/types.ts', 'agent-host/gateway/telegram/index.ts', 'agent-host/gateway/telegram/ownerDm.ts', 'agent-host/index.ts', 'agent-host/mainLink.ts']);
    // In the host's own index it appears, for each of the two, as the two calls from main and the one report to main, and nowhere near a tool.
    const index = sources.find((file) => file.path === 'agent-host/index.ts')?.text ?? '';
    expect(index.match(/\w*approval(?:Press|Post|Edit)\w*|(?:post|edit)Approval\w*/gi)).toEqual(['onApprovalPress', 'telegramApprovalPress', 'onApprovalPress', 'discordApprovalPress', 'approvalPost', 'postApproval', 'approvalEdit', 'editApproval', 'approvalPost', 'postApproval', 'approvalEdit', 'editApproval']);
  });
});
