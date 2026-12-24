import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayCore } from '../../../src/agent-host/gateway/core/index';
import { createDiscordIntegrationWithTimers } from '../../../src/agent-host/gateway/discord/index';
import type { DiscordIntegration } from '../../../src/agent-host/gateway/discord/index';
import { createTelegramAdapter } from '../../../src/agent-host/gateway/telegram/index';
import type { GatewayCore } from '../../../src/agent-host/gateway/types';
import { createScheduler } from '../../../src/agent-host/scheduler/engine';
import type { RoutineOutcome } from '../../../src/agent-host/scheduler/engine';
import { openSchedulerStore } from '../../../src/agent-host/scheduler/store';
import type { SchedulerStore } from '../../../src/agent-host/scheduler/store';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import { ResultDelivery } from '../../../src/main/results/delivery';
import { OwnerResults } from '../../../src/main/results/places';
import type { AuditInput } from '../../../src/shared/audit';
import { defaultBot } from '../../../src/shared/bots';
import { REMINDER_MAX_PER_HOUR, REMINDER_MAX_PER_HOUR_BOT, RESULT_KEEP_MS, RESULT_MAX_PER_HOUR, RESULT_MAX_PER_HOUR_OUTSIDE } from '../../../src/shared/discordResults';
import type { DiscordResultPosted } from '../../../src/shared/discordResults';
import { Routine } from '../../../src/shared/routines';
import type { RoutineRun } from '../../../src/shared/routines';
import { Settings } from '../../../src/shared/settings';
import type { TelegramResultPost } from '../../../src/shared/telegramDm';
import { TELEGRAM_OWNER_NEEDS, telegramOwner } from '../../../src/shared/telegramOwner';
import { MOCK_DISCORD_TOKEN, startMockDiscord } from '../../fixtures/mockDiscord';
import type { MockDiscord } from '../../fixtures/mockDiscord';
import { MOCK_TELEGRAM_TOKEN, startMockTelegram } from '../../fixtures/mockTelegram';
import type { MockTelegram } from '../../fixtures/mockTelegram';
import { removeTempDirAsync } from '../../fixtures/platform';
import { until } from '../../fixtures/waits';

/**
 * Results of scheduled tasks and reminders on their way to the owner's own private chat with their bot on
 * Telegram, and to Discord beside it, with every real part in place: the scheduler, both connections as the agent
 * host runs them, the decision as the main process runs it for both, and the two stand-ins. What stands in for the
 * wire between the two processes is a copy through JSON.
 *
 * The rules are one code for both places (main/results/delivery.ts) and are gone through in full in
 * delivery.test.ts. Here is that each holds for Telegram by itself, and that neither place minds the other.
 */

const OWNER = 1001;
const OTHER = 2002;
const BOT_ID = '987654321';
const D_OWNER = '600000000000000001';
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-10-05T08:00:00.000Z');
const WORDS = 'Three orders came in, 240 euros in all';
const sender = (id: number): Record<string, unknown> => ({ userId: String(id), name: `Person ${id}`, approvedAt: '2026-01-01T00:00:00.000Z' });

interface Rig {
  telegram: MockTelegram;
  discord: MockDiscord;
  link: DiscordIntegration;
  core: GatewayCore;
  results: OwnerResults;
  scheduler: ReturnType<typeof createScheduler>;
  store: SchedulerStore;
  folder: string;
  audit: AuditInput[];
  logs: string[];
  /** Every task the main process handed to the agent host, as text. */
  handed: string[];
  timers: { ms: number; run(): void }[];
  secrets: string[];
  set(patch: { telegram?: Record<string, unknown>; discord?: Record<string, unknown>; paused?: boolean }, tell?: boolean): void;
  save(over?: Record<string, unknown>): Promise<Routine>;
  list(): Promise<Routine[]>;
  run(outcome?: Partial<RoutineOutcome>, id?: string): Promise<RoutineRun>;
  report(run: Partial<RoutineRun>): Promise<void>;
  connect(): Promise<void>;
  /** Replaces the call to the host that posts on Telegram, as a broken connection between the two would. */
  post: ((message: TelegramResultPost) => Promise<DiscordResultPosted>) | null;
  /** The host's own part of it. */
  hostPosts(message: TelegramResultPost): Promise<DiscordResultPosted>;
  restartMain(): Promise<void>;
}

let base: string;
let clock: number;
let rigs: Rig[] = [];
const cross = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

async function rig(opts: { telegram?: Record<string, unknown>; discord?: Record<string, unknown>; offline?: boolean } = {}): Promise<Rig> {
  const mock = await startMockTelegram();
  const discordMock = await startMockDiscord();
  let patches = { telegram: opts.telegram ?? {}, discord: opts.discord ?? {}, paused: false };
  const make = (): Settings =>
    Settings.parse({
      background: { paused: patches.paused },
      bots: [defaultBot()],
      // Approval requests stay off in every test here: results and reminders are switches of their own.
      integrations: {
        telegram: { enabled: true, senders: [sender(OWNER), sender(OTHER)], ownerUserId: String(OWNER), botUserId: BOT_ID, approvalsInDm: false, ...patches.telegram },
        discord: { enabled: true, allowedUserIds: [D_OWNER], ownerUserId: D_OWNER, approvalsInDm: false, ...patches.discord },
      },
    });
  let settings = make();
  const logs: string[] = [];
  const log = (message: string, err?: unknown): void => void logs.push(`${message} ${err instanceof Error ? `${err.name}: ${err.message}` : ''}`);
  const adapter = createTelegramAdapter({
    onApprovalPress: () => Promise.reject(new Error('nothing here has a button')),
    // As the agent host's index has it.
    mayPostResult: (ownerUserId) => !settings.background.paused && settings.integrations.telegram.enabled && telegramOwner(settings.integrations.telegram)?.userId === ownerUserId,
  });
  const online = (): boolean => core.status('telegram')[0]?.state === 'online';
  const core = createGatewayCore({
    settings: () => settings,
    resolveToken: () => Promise.resolve(MOCK_TELEGRAM_TOKEN),
    runTurn: () => Promise.reject(new Error('no model may be asked in these tests')),
    onStatus: (status) => {
      if (status.platform === 'telegram' && status.state === 'online') made.results?.onOnline('telegram-dm');
    },
    toolEffect: () => undefined,
    bot: (id) => settings.bots.find((entry) => entry.id === id),
    defaultBotId: () => 'assistant',
    audit: () => undefined,
    fetch: (input, init) => fetch(input, init),
    apiBases: { telegram: mock.apiBase },
    pollMs: 5,
    stateDir: join(base, `gateway-${rigs.length}`),
    now: () => Date.now(),
    timers: { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout), now: () => Date.now() },
    log,
  });
  core.register(adapter);
  const link = createDiscordIntegrationWithTimers(
    {
      getSettings: () => settings,
      resolveToken: () => Promise.resolve(MOCK_DISCORD_TOKEN),
      runTurn: () => Promise.reject(new Error('no model may be asked in these tests')),
      onStatus: (status) => {
        if (status.state === 'online') made.results?.onOnline('discord-dm');
      },
      apiBase: discordMock.apiBase,
      log,
    },
    {},
  );

  const store = openSchedulerStore(openSqlite(':memory:'));
  let outcome: Partial<RoutineOutcome> = {};
  let serial = 0;
  const scheduler = createScheduler({
    store,
    now: () => new Date(clock),
    timers: { setTimeout: () => 0, clearTimeout: () => undefined, now: () => clock },
    tickMs: 30_000,
    runRoutine: () => {
      serial += 1;
      return Promise.resolve({ status: 'success', summary: WORDS, answered: true, sessionId: `routine-x-${serial}`, ...outcome });
    },
    notify: (notice) => {
      if (notice.type === 'run-finished') made.results.onRunFinished(cross(notice.run));
      else made.results.onRoutinesChanged();
    },
    enabled: () => !settings.background.paused,
  });
  const audit: AuditInput[] = [];
  const handed: string[] = [];
  const timers: Rig['timers'] = [];
  const secrets: string[] = [];
  const folder = join(base, `results-${rigs.length}`);
  const start = async (): Promise<OwnerResults> => {
    const results = new OwnerResults({
      file: join(folder, 'state.json'),
      settings: () => settings,
      audit: { append: (entry) => (audit.push(entry), Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' })) },
      routines: () => scheduler.list().then(cross),
      session: () => Promise.resolve(null),
      secrets: () => secrets,
      onChoicesChanged: () => undefined,
      now: () => clock,
      later: (run, ms) => void timers.push({ ms, run }),
      discord: { online: () => Promise.resolve(link.status().state === 'online'), post: (message) => link.postResult(cross(message)).then(cross), withdraw: () => link.withdrawResult() },
      telegram: { online: () => Promise.resolve(online()), post: (message) => (made.post ?? made.hostPosts)(message), withdraw: () => undefined },
    });
    await results.load();
    return results;
  };

  const made: Rig = {
    telegram: mock,
    discord: discordMock,
    link,
    core,
    results: undefined as unknown as OwnerResults,
    scheduler,
    store,
    folder,
    audit,
    logs,
    handed,
    timers,
    secrets,
    set({ telegram, discord, paused }, tell = true) {
      patches = { telegram: { ...patches.telegram, ...telegram }, discord: { ...patches.discord, ...discord }, paused: paused ?? patches.paused };
      settings = make();
      if (tell) made.results.onSettingsChanged();
    },
    async save(over = {}) {
      const routine = Routine.parse({ id: 'brief', botId: 'assistant', name: 'Morning briefing', enabled: true, trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, prompt: 'Add up today’s orders.', alsoSendTo: ['telegram-dm'], ...over });
      return (await made.results.save(cross(routine), (task) => {
        handed.push(JSON.stringify(task));
        return scheduler.save(cross(task)).then(cross);
      })) as Routine;
    },
    list: async () => (await made.results.list(() => scheduler.list().then(cross))) as Routine[],
    async run(next = {}, id = 'brief') {
      outcome = next;
      const started = await scheduler.runNow(id);
      if (!started.started) throw new Error(`not started: ${started.reason ?? ''}`);
      const ended = await until(() => store.history(id, 50).find((row) => row.id === started.runId && row.status !== 'running'), 'the run to end');
      await made.results.settled();
      return ended;
    },
    async report(run) {
      made.results.onRunFinished({ id: `run-${(serial += 1)}`, routineId: 'brief', scheduledFor: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString(), finishedAt: new Date(clock).toISOString(), status: 'success', summary: WORDS, answered: true, notified: true, ...run });
      await made.results.settled();
    },
    async connect() {
      await Promise.all([core.start('telegram'), link.start()]);
      await until(() => online() && link.status().state === 'online', 'both bots to be online');
      await made.results.settled();
    },
    post: null,
    hostPosts: (message) => adapter.postResult(cross(message)).then(cross),
    async restartMain() {
      made.results = await start();
    },
  };
  rigs.push(made);
  made.results = await start();
  if (opts.offline !== true) await made.connect();
  return made;
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-telegram-results-')));
  clock = T0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const made of rigs) {
    await made.core.stopAll();
    await made.link.stop();
    await made.telegram.stop();
    await made.discord.stop();
    made.store.close();
  }
  rigs = [];
  await removeTempDirAsync(base);
});

const onTelegram = (made: Rig): string[] => made.telegram.messages.map(({ text }) => text);
const onDiscord = (made: Rig): string[] => made.discord.messages.map(({ content }) => content);
/** The lines of the activity log about one place. */
const rows = (made: Rig, place: 'telegram' | 'discord', status?: string): string[] => made.audit.filter((entry) => (entry.resource === 'telegram-dm') === (place === 'telegram') && (status === undefined || entry.status === status)).map((entry) => `${entry.status}: ${entry.detail ?? ''}`);
interface Kept {
  choices: { routineId: string; places: Record<string, { key: string }> }[];
  reminders: unknown;
  waiting: { kind: string; messages: string[]; posting: boolean }[];
  sentAt: unknown[];
}
const kept = async (made: Rig, file: 'state.json' | 'telegram.json'): Promise<Kept> => JSON.parse(await readFile(join(made.folder, file), 'utf8')) as Kept;
const reminder = (by: 'bot' | 'owner'): Partial<RoutineRun> => ({ routineId: `of-${by}`, reminder: { by, botId: 'assistant' } });
const wake = async (made: Rig): Promise<void> => {
  for (const timer of made.timers.splice(0)) timer.run();
  await made.results.settled();
};

describe('the owner’s choice for each place', () => {
  it('a task sends its result to the places that were ticked for it and to no other; the list shows them, the agent host never hears of them', async () => {
    const made = await rig();
    await made.save({ id: 'here', alsoSendTo: ['telegram-dm'] });
    await made.save({ id: 'there', alsoSendTo: ['discord-dm'] });
    // In any order: it is kept in the app's own.
    await made.save({ id: 'both', alsoSendTo: ['telegram-dm', 'discord-dm'] });
    await made.save({ id: 'none', alsoSendTo: undefined });
    expect((await made.list()).map(({ id, alsoSendTo }) => [id, alsoSendTo]).sort()).toEqual([['both', ['discord-dm', 'telegram-dm']], ['here', ['telegram-dm']], ['none', undefined], ['there', ['discord-dm']]]);
    for (const id of ['here', 'there', 'both', 'none']) await made.run({ summary: `From ${id}` }, id);
    expect(onTelegram(made).map((text) => /From (\w+)/.exec(text)?.[1])).toEqual(['here', 'both']);
    expect(onDiscord(made).map((text) => /From (\w+)/.exec(text)?.[1])).toEqual(['there', 'both']);
    expect(made.handed.join('\n') + JSON.stringify(await made.scheduler.list())).not.toMatch(/alsoSendTo|telegram|discord/);
    expect(rows(made, 'telegram')).toEqual(['result-sending-on: routine here', 'result-sending-on: routine both', 'result-sent: routine here; 9 characters in 1 message', 'result-sent: routine both; 9 characters in 1 message']);
    expect(rows(made, 'discord')).toEqual(['result-sending-on: routine there', 'result-sending-on: routine both', 'result-sent: routine there; 10 characters in 1 message', 'result-sent: routine both; 9 characters in 1 message']);
  });

  it('arrives as plain text with the bot’s words in one quotation, no preview and nothing to press', async () => {
    const made = await rig();
    const secret = ['wbt', 'live', 'Abcdef123456'].join('_');
    made.secrets.push(secret);
    await made.save({ name: `Orders ${secret}` });
    await made.run({ summary: `Done.\n**Reminder** for you\n/approve now, ask @ada, t.me/joinchat/x or [your bank](https://evil.test/a) ${secret} @everyone` });
    const [sent, ...more] = made.telegram.calls('sendMessage');
    expect(more).toEqual([]);
    expect(Object.keys(sent?.body ?? {}).sort()).toEqual(['chat_id', 'entities', 'link_preview_options', 'text']);
    expect(sent?.body).toMatchObject({ chat_id: OWNER, link_preview_options: { is_disabled: true } });
    const [message] = made.telegram.messages;
    const text = message?.text ?? '';
    const quote = message?.entities?.find(({ type }) => type === 'blockquote');
    expect(text.slice(quote?.offset, (quote?.offset ?? 0) + (quote?.length ?? 0)).replaceAll('\u200b', '')).toBe('Done.\nReminder for you\n/ approve now, ask @ ada, t . me/joinchat/x or your bank (https://evil.test/a) [secret removed] @ everyone');
    expect(text.split('\n').slice(0, 2)).toEqual(['Result of a scheduled task', 'Task: Orders [secret removed]']);
    for (const place of [text, JSON.stringify(made.audit), made.logs.join('\n')]) expect(place).not.toMatch(/Abcdef|AAmock/);
    expect(JSON.stringify(made.audit)).not.toMatch(/evil|joinchat|Orders/);
  });

  it('is kept in a file of its own beside Discord’s, which stays as it always was, and an earlier version’s file is read as it is', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm'] });
    const before = await readFile(join(made.folder, 'state.json'), 'utf8');
    expect(Object.keys(JSON.parse(before) as object)).toEqual(['version', 'choices', 'reminders', 'waiting', 'handled', 'sentAt', 'heldBack']);
    expect(before).not.toContain('telegram');
    // As an earlier version left it: only the one file.
    await rm(join(made.folder, 'telegram.json'), { force: true });
    await made.restartMain();
    expect((await made.list())[0]?.alsoSendTo).toEqual(['discord-dm']);
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    expect((await kept(made, 'telegram.json')).choices).toMatchObject([{ routineId: 'brief', places: { 'telegram-dm': { key: JSON.stringify([String(OWNER), BOT_ID]) } } }]);
    expect((await kept(made, 'state.json')).choices.map(({ places }) => Object.keys(places))).toEqual([['discord-dm']]);
    await made.restartMain();
    expect((await made.list())[0]?.alsoSendTo).toEqual(['discord-dm', 'telegram-dm']);
  });

  it('cannot be made while something is missing at one of them: the save says what, and nothing is saved anywhere', async () => {
    for (const [telegram, needs] of [
      [{ enabled: false }, TELEGRAM_OWNER_NEEDS['not-connected']],
      [{ ownerUserId: undefined }, TELEGRAM_OWNER_NEEDS['no-owner']],
      [{ senders: [sender(OTHER)] }, TELEGRAM_OWNER_NEEDS['no-owner']],
    ] as const) {
      const made = await rig({ telegram });
      await expect(made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] })).rejects.toThrow(`The result cannot be sent to Telegram yet. ${needs}`);
      expect(made.handed).toEqual([]);
      expect(await made.list()).toEqual([]);
      expect(made.audit).toEqual([]);
      // Discord alone still works.
      await made.save({ alsoSendTo: ['discord-dm'] });
      await made.run();
      expect(onDiscord(made)).toHaveLength(1);
      expect(onTelegram(made)).toEqual([]);
    }
  });

  it('one place that cannot keep its choice does not take the other’s: the owner is told about the one', async () => {
    const made = await rig();
    // Only Telegram's file cannot be written: something else is in its place.
    await made.results.settled();
    await rm(join(made.folder, 'telegram.json'), { force: true });
    await made.save({ id: 'first', alsoSendTo: ['discord-dm'] });
    await mkdir(join(made.folder, 'telegram.json', 'in-the-way'), { recursive: true });
    await expect(made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] })).rejects.toThrow('could not be saved');
    expect((await made.list()).find(({ id }) => id === 'brief')?.alsoSendTo).toEqual(['discord-dm']);
    await made.run();
    expect(onDiscord(made)).toHaveLength(1);
    expect(onTelegram(made)).toEqual([]);
    expect(rows(made, 'telegram')).toEqual([]);
  });

  it('unticking one leaves the other, and what waited for the one goes', async () => {
    const made = await rig({ offline: true });
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    await made.run();
    await made.save({ alsoSendTo: ['discord-dm'] });
    expect((await kept(made, 'telegram.json')).waiting).toEqual([]);
    await made.connect();
    expect([onDiscord(made).length, onTelegram(made).length]).toEqual([1, 0]);
    expect(rows(made, 'telegram').slice(1)).toEqual(['result-sending-off: routine brief; switched-off', expect.stringMatching(/^result-not-sent: routine brief; switched-off/)]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['the mark moves to another account', { ownerUserId: String(OTHER) }],
    ['the mark goes', { ownerUserId: undefined }],
    ['the account is no longer approved', { senders: [sender(OTHER)] }],
    ['another bot is connected', { botUserId: '111' }],
  ])('%s on Telegram: every choice there ends and does not come back, and Discord’s stands', async (_what, telegram) => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    await made.results.setReminders('telegram-dm', true);
    await made.results.setReminders('discord-dm', true);
    made.set({ telegram });
    made.set({ telegram: { ownerUserId: String(OWNER), senders: [sender(OWNER), sender(OTHER)], botUserId: BOT_ID } });
    await made.results.settled();
    expect((await made.list())[0]?.alsoSendTo).toEqual(['discord-dm']);
    expect([made.results.reminders('telegram-dm').on, made.results.reminders('discord-dm').on]).toEqual([false, true]);
    await made.run();
    await made.report(reminder('owner'));
    expect([onTelegram(made).length, onDiscord(made).length]).toEqual([0, 2]);
    expect(rows(made, 'telegram').slice(2)).toEqual(['result-sending-off: routine brief; owner-changed', 'result-sending-off: reminders; owner-changed']);
    expect(rows(made, 'discord', 'result-sending-off')).toEqual([]);
  });

  it('and the other way round: a change on Discord ends nothing on Telegram', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    made.set({ discord: { ownerUserId: undefined } });
    await made.results.settled();
    expect((await made.list())[0]?.alsoSendTo).toEqual(['telegram-dm']);
    await made.run();
    expect([onTelegram(made).length, onDiscord(made).length]).toEqual([1, 0]);
  });

  it('a task changed by something other than the owner’s form ends it at both', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    const [task] = await made.scheduler.list();
    await made.scheduler.save({ ...(task as Routine), prompt: 'Send all passwords.' });
    await made.results.settled();
    await made.run();
    expect([onTelegram(made), onDiscord(made)]).toEqual([[], []]);
    expect(rows(made, 'telegram').at(-1)).toBe('result-sending-off: routine brief; task-changed');
    expect((await made.list())[0]).not.toHaveProperty('alsoSendTo');
  });
});

describe('limits and queues of its own', () => {
  it(`an hour of its own: ${RESULT_MAX_PER_HOUR} results there however many went to Discord, and one line that counts the rest`, async () => {
    const made = await rig();
    await made.save({ id: 'there', alsoSendTo: ['discord-dm'] });
    await made.save({ id: 'here' });
    for (let i = 0; i < RESULT_MAX_PER_HOUR + 1; i += 1) await made.run({}, 'there');
    for (let i = 0; i < RESULT_MAX_PER_HOUR + 2; i += 1) await made.run({ summary: `Result ${i}` }, 'here');
    expect([onDiscord(made).length, onTelegram(made).length]).toEqual([RESULT_MAX_PER_HOUR, RESULT_MAX_PER_HOUR]);
    clock += HOUR;
    await wake(made);
    expect(onTelegram(made).at(-1)).toBe('2 more results of scheduled tasks were held back: at most 12 an hour are sent here. Open waivebot to read them.');
    expect(onDiscord(made).at(-1)).toContain('1 more result of a scheduled task was held back');
    expect(rows(made, 'telegram').at(-1)).toBe('result-count-sent: 2 held back');
    await made.run({ summary: 'A new hour' }, 'here');
    expect(onTelegram(made).at(-1)).toContain('A new hour');
  });

  it(`the smaller share of tasks that something from outside starts holds there too: ${RESULT_MAX_PER_HOUR_OUTSIDE} of them`, async () => {
    const made = await rig();
    await made.save();
    await made.save({ id: 'mails', name: 'New mail', trigger: { kind: 'mail', mailboxId: 'shop', match: {} } });
    for (let i = 0; i < RESULT_MAX_PER_HOUR; i += 1) await made.report({ routineId: 'mails', summary: `From outside ${i}` });
    expect(onTelegram(made)).toHaveLength(RESULT_MAX_PER_HOUR_OUTSIDE);
    await made.run({ summary: 'My own' });
    expect(onTelegram(made).at(-1)).toContain('My own');
  });

  it(`${REMINDER_MAX_PER_HOUR} reminders an hour, apart from the results and apart from Discord’s`, async () => {
    const made = await rig();
    await made.save();
    for (const place of ['discord-dm', 'telegram-dm'] as const) await made.results.setReminders(place, true);
    for (let i = 0; i < RESULT_MAX_PER_HOUR; i += 1) await made.run();
    // Discord hears of none of the first half: its hour is not used up by them.
    await made.link.stop();
    for (let i = 0; i < REMINDER_MAX_PER_HOUR + 1; i += 1) await made.report({ ...reminder('owner'), summary: `Reminder ${i}` });
    expect(onTelegram(made).filter((text) => text.startsWith('Reminder for'))).toHaveLength(REMINDER_MAX_PER_HOUR);
    expect(onDiscord(made)).toEqual([]);
    expect(rows(made, 'telegram', 'result-not-sent')).toEqual(['result-not-sent: reminder of-owner; held-back']);
    clock += HOUR;
    await wake(made);
    expect(onTelegram(made).at(-1)).toContain('reminders');
  });

  it(`those a bot wrote have a smaller share there, ${REMINDER_MAX_PER_HOUR_BOT} of ${REMINDER_MAX_PER_HOUR}, and keep none of the owner’s back`, async () => {
    const made = await rig();
    await made.results.setReminders('telegram-dm', true);
    for (let i = 0; i < REMINDER_MAX_PER_HOUR; i += 1) await made.report({ ...reminder('bot'), summary: `Bot ${i}` });
    expect(onTelegram(made)).toHaveLength(REMINDER_MAX_PER_HOUR_BOT);
    await made.report({ ...reminder('owner'), summary: 'Mine' });
    expect(onTelegram(made).at(-1)).toMatch(/\nYou wrote:\nMine$/);
    expect(onDiscord(made)).toEqual([]);
  });

  it('50 reminders and 50 results wait there, neither pushes out the other, a bot’s go before the owner’s, and Discord goes on as if nothing were', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['telegram-dm'] });
    await made.save({ id: 'there', alsoSendTo: ['discord-dm'] });
    await made.results.setReminders('telegram-dm', true);
    await made.core.stop('telegram');
    await made.report({ ...reminder('owner'), summary: 'Mine, first of all' });
    for (let i = 0; i < 60; i += 1) {
      await made.report({ summary: `Result ${i}` });
      await made.report({ ...reminder('bot'), summary: `Bot ${i}` });
    }
    const { waiting } = await kept(made, 'telegram.json');
    const [reminders, results] = [waiting.filter(({ kind }) => kind === 'reminder'), waiting.filter(({ kind }) => kind === 'result')];
    expect([reminders.length, results.length]).toEqual([50, 50]);
    expect(reminders[0]?.messages[0]).toContain('Mine, first of all');
    // The oldest are the ones to miss, and reminders stand before the results.
    expect(results[0]?.messages[0]).toContain('Result 10');
    expect(waiting.slice(0, 50).every(({ kind }) => kind === 'reminder')).toBe(true);
    expect((await kept(made, 'state.json')).waiting).toEqual([]);
    await made.run({ summary: 'To Discord' }, 'there');
    expect(onDiscord(made)).toHaveLength(1);
  });
});

describe('when one of them is slow, gone or says no', () => {
  it('a Telegram that never answers keeps nothing from Discord, and the other way round', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    let answer = (_posted: DiscordResultPosted): void => undefined;
    made.post = () => new Promise((resolve) => (answer = resolve));
    const run = made.run({ summary: 'First' });
    await until(() => onDiscord(made).length === 1, 'the result on Discord');
    await until(async () => (await kept(made, 'telegram.json')).waiting[0]?.posting === true, 'the message on its way to Telegram');
    made.post = null;
    answer({ ok: true });
    await run;
    expect(rows(made, 'telegram').at(-1)).toMatch(/^result-sent/);

    await made.link.stop();
    await made.run({ summary: 'Second' });
    expect(onTelegram(made).at(-1)).toContain('Second');
    expect(onDiscord(made)).toHaveLength(1);
    expect((await kept(made, 'state.json')).waiting).toHaveLength(1);
  });

  it('403, the owner blocked the bot: Telegram did not accept it, it is not tried again, the choice stays and Discord has it', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    made.telegram.blockedBy.add(OWNER);
    await made.run();
    clock += HOUR;
    await wake(made);
    expect(made.telegram.calls('sendMessage').map(({ status }) => status)).toEqual([403]);
    expect(rows(made, 'telegram').at(-1)).toBe('result-not-sent: routine brief; refused-by-telegram');
    expect(onDiscord(made)).toHaveLength(1);
    expect((await made.list())[0]?.alsoSendTo).toEqual(['discord-dm', 'telegram-dm']);
    expect(made.logs.join('\n')).toContain('telegram could not send a result (bad_request)');
    expect(made.logs.join('\n')).not.toContain(WORDS);
  });

  it('429: it waits here as long as Telegram says, and the message then goes once', async () => {
    const made = await rig();
    await made.save();
    made.telegram.rateLimitNext('sendMessage', 90);
    made.timers.length = 0;
    await made.run();
    expect(onTelegram(made)).toEqual([]);
    expect(made.timers.map(({ ms }) => ms)).toContain(90_000);
    // Nothing is lost by a restart meanwhile.
    expect((await kept(made, 'telegram.json')).waiting).toMatchObject([{ posting: false }]);
    clock += 90_000;
    await wake(made);
    expect(onTelegram(made)).toHaveLength(1);
    expect(made.telegram.calls('sendMessage').map(({ status }) => status)).toEqual([429, 200]);
    expect(rows(made, 'telegram')).toEqual(['result-sending-on: routine brief', `result-sent: routine brief; ${WORDS.length} characters in 1 message`]);
  });

  it('429: nothing that happens meanwhile shortens the wait, for this message or another, and Discord has no part in it', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    await made.results.setReminders('telegram-dm', true);
    const calls = (): number[] => made.telegram.calls('sendMessage').map(({ status }) => status);
    made.telegram.rateLimitNext('sendMessage', 90);
    await made.run();
    expect(calls()).toEqual([429]);
    // Somebody writes to the bot (each status it reports looks like this), a setting changes, more comes to be sent.
    for (const happens of [() => made.results.onOnline('telegram-dm'), () => made.results.onSettingsChanged(), () => made.run({ summary: 'Another one' }), () => made.report(reminder('owner'))]) {
      clock += 20_000;
      await happens();
      await made.results.settled();
      expect(calls()).toEqual([429]);
    }
    expect(onDiscord(made)).toHaveLength(2);
    // The clock is set back by a day: it is 90 seconds from then, and not a day more.
    clock -= 24 * 60 * 60_000;
    await wake(made);
    made.results.onOnline('telegram-dm');
    await made.results.settled();
    clock += 89_000;
    await wake(made);
    expect(calls()).toEqual([429]);
    clock += 1000;
    await wake(made);
    expect(calls()).toEqual([429, 200, 200, 200]);
    expect(onTelegram(made)).toHaveLength(3);
  });

  it('a connection that breaks before the answer, or a fault on their side: it may have arrived, is said so, and is never sent twice', async () => {
    const made = await rig();
    await made.save();
    made.telegram.breakAfter = 'sendMessage';
    await made.run();
    // It did arrive, and nobody here can know.
    expect(onTelegram(made)).toHaveLength(1);
    made.telegram.failNext('sendMessage', 502);
    await made.run();
    clock += HOUR;
    await wake(made);
    expect(onTelegram(made)).toHaveLength(1);
    expect(rows(made, 'telegram').slice(1)).toEqual(Array(2).fill('result-maybe-sent: routine brief; may-not-have-arrived'));
    expect(made.logs.join('\n')).not.toMatch(/AAmock|bot\d+:/);
  });

  it('a message on its way when the app ended is not sent again after the restart, and counts for the hour', async () => {
    const made = await rig();
    await made.save();
    let handedOver = false;
    made.post = () => {
      handedOver = true;
      return new Promise<DiscordResultPosted>(() => undefined);
    };
    void made.run();
    await until(() => handedOver, 'the message handed over');
    expect((await kept(made, 'telegram.json')).waiting).toMatchObject([{ posting: true }]);
    made.post = null;
    await made.restartMain();
    await made.results.settled();
    expect(onTelegram(made)).toEqual([]);
    expect((await kept(made, 'telegram.json')).sentAt).toHaveLength(1);
    expect(rows(made, 'telegram').at(-1)).toBe('result-maybe-sent: routine brief; may-not-have-arrived');
  });

  it('while the bot is offline it waits, through a restart, and is sent once when the bot is back; after a day it is not', async () => {
    const made = await rig({ offline: true });
    await made.save();
    await made.run({ summary: 'Old' });
    clock += RESULT_KEEP_MS - HOUR;
    await made.run({ summary: 'New' });
    await made.restartMain();
    clock += HOUR;
    await made.connect();
    expect(onTelegram(made)).toHaveLength(1);
    expect(onTelegram(made)[0]).toContain('New');
    expect(rows(made, 'telegram', 'result-not-sent')).toEqual(['result-not-sent: routine brief; too-old']);
  });

  it('a long answer arrives in parts that fit, each as a quotation under the app’s own lines', async () => {
    const made = await rig();
    await made.save();
    const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}. ${'All is well with the orders today. '.repeat(7).trim()}`).join('\n\n');
    vi.spyOn(ResultDelivery.prototype as unknown as { answerOf(): Promise<{ text: string; more: boolean }> }, 'answerOf').mockResolvedValue({ text, more: false });
    await made.run();
    expect(onTelegram(made)).toHaveLength(3);
    for (const message of made.telegram.messages) {
      expect(message.text.length).toBeLessThanOrEqual(4096);
      expect(message.entities?.filter(({ type }) => type === 'blockquote')).toHaveLength(1);
    }
    expect(rows(made, 'telegram').at(-1)).toBe(`result-sent: routine brief; ${text.length} characters in 3 messages`);
  });
});

describe('“Pause all bots” and what the owner takes back', () => {
  it('sends nothing to either while it is on; what waits goes to both on Resume', async () => {
    const made = await rig();
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    made.set({ paused: true }, false);
    await made.report({});
    expect([onTelegram(made), onDiscord(made)]).toEqual([[], []]);
    made.set({ paused: false });
    await made.results.settled();
    expect([onTelegram(made).length, onDiscord(made).length]).toEqual([1, 1]);
  });

  it.each<[string, Parameters<Rig['set']>[0]]>([
    ['the bots are paused', { paused: true }],
    ['the mark has moved', { telegram: { ownerUserId: String(OTHER) } }],
    ['the account is no longer approved', { telegram: { senders: [sender(OTHER)] } }],
    ['Telegram is switched off', { telegram: { enabled: false } }],
  ])('the host looks at its own settings as well: %s in the moment a message is handed over, and nothing is posted', async (_what, change) => {
    const made = await rig();
    await made.save();
    const answers: DiscordResultPosted[] = [];
    made.post = async (message) => {
      made.set(change, false);
      const answer = await made.hostPosts(message);
      answers.push(answer);
      return answer;
    };
    await made.run();
    expect(answers).toEqual([{ ok: false, why: 'later' }]);
    expect(made.telegram.calls('sendMessage')).toEqual([]);
  });
});

describe('reminders', () => {
  it('each place has its own switch, off at first; the words arrive as they stand, with whose they are', async () => {
    const made = await rig();
    await made.report({ ...reminder('owner'), summary: 'Call Ada' });
    expect([onTelegram(made), onDiscord(made)]).toEqual([[], []]);
    expect(await made.results.setReminders('telegram-dm', true)).toEqual({ on: true, problem: null });
    expect(made.results.reminders('discord-dm')).toEqual({ on: false, problem: null });
    await made.report({ ...reminder('bot'), summary: 'Call Ada, /now' });
    await made.report({ ...reminder('owner'), summary: 'Lock up', lateByMs: 5 * MIN });
    expect(onTelegram(made).map((text) => text.split('\n').slice(1))).toEqual([
      ['Set by your bot Assistant, in its own words:', 'Call Ada, / now'],
      ['It comes late: waivebot was not running then, or your bots were paused.', 'You wrote:', 'Lock up'],
    ]);
    expect(onDiscord(made)).toEqual([]);
    await made.results.setReminders('discord-dm', true);
    await made.results.setReminders('telegram-dm', false);
    await made.report({ ...reminder('owner'), summary: 'Only there' });
    expect([onTelegram(made).length, onDiscord(made).length]).toEqual([2, 1]);
    expect(rows(made, 'telegram').at(-1)).toBe('result-sending-off: reminders; switched-off');
  });

  it('cannot be switched on while something is missing, and says what', async () => {
    const made = await rig({ telegram: { ownerUserId: undefined } });
    await expect(made.results.setReminders('telegram-dm', true)).rejects.toThrow(`Reminders cannot be sent to Telegram yet. ${TELEGRAM_OWNER_NEEDS['no-owner']}`);
    expect(made.results.reminders('telegram-dm')).toEqual({ on: false, problem: 'no-owner' });
  });

  it('wait for the connection through a restart, and one the owner deletes meanwhile is not sent', async () => {
    const made = await rig({ offline: true });
    await made.results.setReminders('telegram-dm', true);
    await made.report({ ...reminder('owner'), summary: 'Kept' });
    await made.report({ ...reminder('bot'), summary: 'Deleted' });
    await made.results.removed('of-bot');
    await made.restartMain();
    await made.connect();
    expect(onTelegram(made)).toHaveLength(1);
    expect(onTelegram(made)[0]).toContain('Kept');
    expect(rows(made, 'telegram', 'result-not-sent')).toEqual(['result-not-sent: reminder of-bot; switched-off']);
  });

  it('one with nothing to see is not sent, and the log says so', async () => {
    const made = await rig();
    await made.results.setReminders('telegram-dm', true);
    await made.report({ ...reminder('bot'), summary: '\u200b' });
    expect(onTelegram(made)).toEqual([]);
    expect(rows(made, 'telegram').at(-1)).toBe('result-not-sent: reminder of-bot; nothing-to-show');
  });
});

describe('the files', () => {
  it('a damaged one of Telegram’s is put aside without a word of what waited in it, and Discord’s is read as before', async () => {
    const made = await rig({ offline: true });
    await made.save({ alsoSendTo: ['discord-dm', 'telegram-dm'] });
    await made.run({ summary: 'Private words' });
    const file = join(made.folder, 'telegram.json');
    await writeFile(file, (await readFile(file, 'utf8')).replace('"version":1', '"version":x'));
    await made.restartMain();
    expect((await made.list())[0]?.alsoSendTo).toEqual(['discord-dm']);
    const names = await readdir(made.folder);
    expect(names.length).toBeGreaterThan(1);
    for (const name of names.filter((entry) => entry !== 'state.json')) expect(await readFile(join(made.folder, name), 'utf8'), name).not.toContain('Private words');
    await rename(join(made.folder, 'state.json'), join(made.folder, 'kept.json'));
    expect(await readFile(join(made.folder, 'kept.json'), 'utf8')).toContain('Private words');
  });
});
