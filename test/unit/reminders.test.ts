import { mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OfferCtx, SchedulerApi, ToolOutput, ToolRunContext } from '../../src/agent-host/contracts';
import { createScheduler, REMINDER_KEEP_MS, REMINDER_ROWS, SCHEDULER_TEXTS } from '../../src/agent-host/scheduler/engine';
import type { RoutineOutcome, SchedulerNotice } from '../../src/agent-host/scheduler/engine';
import { openSchedulerStore } from '../../src/agent-host/scheduler/store';
import type { SchedulerStore } from '../../src/agent-host/scheduler/store';
import { openSqlite } from '../../src/agent-host/storage/sqlite';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { MAX_WAITING_REMINDERS, REMIND_REFUSALS, remindTool } from '../../src/agent-host/tools/builtin/remind';
import { NOTHING_CONFIGURED } from '../../src/agent-host/tools/offer';
import { RefusedBeforeAsking } from '../../src/agent-host/tools/refusals';
import { DueReminders } from '../../src/main/reminders/due';
import { AGAIN, dueWords, minutesUntil } from '../../src/renderer/src/features/reminders/copy';
import { onAfterSave, writtenBy } from '../../src/renderer/src/features/reminders/saved';
import { canonicalJson } from '../../src/shared/canonical';
import type { DueReminder } from '../../src/shared/reminders';
import { MAX_REMINDER_CHARS, reminderName, reminderText, Routine } from '../../src/shared/routines';
import type { RoutineRun, SchedulerStatus } from '../../src/shared/routines';
import { removeTempDirAsync } from '../fixtures/platform';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A Monday, 08:00 UTC.
const T0 = Date.parse('2026-10-05T08:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

const reminder = (id: string, over: Record<string, unknown> = {}): Routine =>
  Routine.parse({ id, botId: 'assistant', name: 'Call Ada', enabled: true, trigger: { kind: 'once', at: iso(T0 + HOUR) }, prompt: 'Call Ada about the invoice.', remind: 'bot', ...over });
const task = (id: string, over: Record<string, unknown> = {}): Routine =>
  Routine.parse({ id, botId: 'assistant', name: `Task ${id}`, enabled: true, trigger: { kind: 'once', at: iso(T0 + HOUR) }, prompt: 'Look in the orders folder and add up the orders.', ...over });

describe('the scheduler', () => {
  function rig(existing?: SchedulerStore) {
    const clock = { t: T0 };
    const store = existing ?? openSchedulerStore(openSqlite(':memory:'));
    const notices: SchedulerNotice[] = [];
    const asked: string[] = [];
    let on = true;
    const scheduler = createScheduler({
      store,
      now: () => new Date(clock.t),
      timers: { setTimeout: () => 0, clearTimeout: () => undefined, now: () => clock.t },
      tickMs: 30_000,
      // A task that is started here never comes to an end.
      runRoutine: (routine) => {
        asked.push(routine.id);
        return new Promise<RoutineOutcome>(() => undefined);
      },
      notify: (notice) => notices.push(notice),
      enabled: () => on,
      globalRateCap: { maxRuns: 3, perMs: HOUR },
      stopWaitMs: 1,
    });
    const told = (): RoutineRun[] => notices.flatMap((notice) => (notice.type === 'run-finished' ? [notice.run] : []));
    const tick = async (at: number): Promise<void> => {
      clock.t = at;
      await scheduler.tick();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };
    return { clock, store, scheduler, asked, told, tick, pause: (paused: boolean) => void (on = !paused) };
  }

  it('tells a reminder when it is due, as it stands, once, and starts no bot', async () => {
    const h = rig();
    await h.scheduler.save(reminder('r1'));
    await h.tick(T0 + HOUR - 1);
    expect(h.told()).toEqual([]);
    await h.tick(T0 + HOUR);
    await h.tick(T0 + 2 * HOUR);
    expect(h.told()).toHaveLength(1);
    expect(h.told()[0]).toMatchObject({ routineId: 'r1', status: 'success', summary: 'Call Ada about the invoice.', reminder: { by: 'bot', botId: 'assistant' } });
    expect(h.told()[0]).not.toHaveProperty('answered');
    expect(h.asked).toEqual([]);
    expect((await h.scheduler.list())[0]).toMatchObject({ id: 'r1', enabled: false });
  });

  it('is not held up by tasks that are still at work, nor by what all tasks may do in an hour', async () => {
    const h = rig();
    for (const id of ['t1', 't2', 't3', 't4']) await h.scheduler.save(task(id));
    await h.tick(T0 + HOUR);
    await h.tick(T0 + HOUR + 1);
    await h.tick(T0 + HOUR + 2);
    // Three are running, and nothing more of theirs starts.
    expect(h.asked).toHaveLength(3);
    for (let n = 0; n < 5; n += 1) await h.scheduler.save(reminder(`r${n}`, { trigger: { kind: 'once', at: iso(T0 + HOUR + 10) } }));
    await h.tick(T0 + HOUR + 10);
    expect(h.told().map((run) => [run.routineId, run.status])).toEqual([0, 1, 2, 3, 4].map((n) => [`r${n}`, 'success']));
    expect(h.asked).toHaveLength(3);
  });

  it('does not take the turn of a task: both that are due start', async () => {
    const h = rig();
    await h.scheduler.save(reminder('r1'));
    await h.scheduler.save(task('t1'));
    await h.tick(T0 + HOUR);
    expect(h.told().map((run) => run.routineId)).toEqual(['r1']);
    expect(h.asked).toEqual(['t1']);
  });

  it('tells one that came due while the app was closed, however long ago, and says how late', async () => {
    for (const away of [9 * DAY, 200 * DAY]) {
      const h = rig();
      await h.scheduler.save(reminder('r1'));
      await h.scheduler.save(reminder('yearly', { trigger: { kind: 'cron', expression: '0 9 5 10 *', timezone: 'UTC' } }));
      await h.tick(T0 + HOUR + away);
      expect(h.told().map((run) => run.routineId).sort()).toEqual(['r1', 'yearly']);
      for (const run of h.told()) expect(run).toMatchObject({ status: 'success', lateByMs: away, reminder: { by: 'bot' } });
    }
  });

  it('tells one again that was being told when the app stopped unexpectedly, once, repeating or not', async () => {
    const store = openSchedulerStore(openSqlite(':memory:'));
    const h = rig(store);
    await h.scheduler.save(reminder('once'));
    await h.scheduler.save(reminder('daily', { trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' } }));
    // Claimed, and nothing after that.
    expect(store.claimDue(iso(T0 + HOUR), 20, 'reminders')).toHaveLength(2);
    const after = rig(store);
    after.clock.t = T0 + 2 * HOUR;
    after.scheduler.start();
    await after.tick(T0 + 2 * HOUR);
    await after.tick(T0 + 3 * HOUR);
    expect(after.told().map((run) => [run.routineId, run.status, run.scheduledFor]).sort()).toEqual([
      ['daily', 'success', iso(T0 + HOUR)],
      ['once', 'success', iso(T0 + HOUR)],
    ]);
    expect((await after.scheduler.list()).map((entry) => [entry.id, entry.enabled])).toEqual([
      ['once', false],
      ['daily', true],
    ]);
    await after.scheduler.stop();
  });

  it('tells one that was written down as told when the app stopped before anybody heard of it', async () => {
    const store = openSchedulerStore(openSqlite(':memory:'));
    await rig(store).scheduler.save(reminder('r1'));
    const [claim] = store.claimDue(iso(T0 + HOUR), 20, 'reminders');
    store.finishRun(claim?.run.id ?? '', { status: 'success', finishedAt: iso(T0 + HOUR), summary: 'Call Ada about the invoice.', nextRunAt: null, disable: true });
    for (const heard of [1, 0]) {
      const after = rig(store);
      after.clock.t = T0 + 2 * HOUR;
      after.scheduler.start();
      expect(after.told()).toHaveLength(heard);
      if (heard === 1) expect(after.told()[0]).toMatchObject({ id: claim?.run.id, reminder: { by: 'bot', botId: 'assistant' } });
      await after.scheduler.stop();
    }
  });

  it('comes as often as it was set to, whatever a task may do in an hour', async () => {
    const h = rig();
    await h.scheduler.save(reminder('stretch', { remind: 'owner', trigger: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' } }));
    for (let at = 5 * MIN; at <= 2 * HOUR; at += 5 * MIN) await h.tick(T0 + at);
    expect(h.told().map((run) => run.status)).toEqual(Array.from({ length: 24 }, () => 'success'));
  });

  it('keeps a few of the times it was told, not all there ever were', async () => {
    const store = openSchedulerStore(openSqlite(':memory:'));
    const h = rig(store);
    await h.scheduler.save(reminder('stretch', { trigger: { kind: 'cron', expression: '*/15 * * * *', timezone: 'UTC' } }));
    for (let n = 1; n <= REMINDER_ROWS + 9; n += 1) await h.tick(T0 + n * 15 * MIN);
    const rows = store.history('stretch', 500);
    expect(rows).toHaveLength(REMINDER_ROWS);
    expect(rows[0]?.scheduledFor).toBe(iso(T0 + (REMINDER_ROWS + 9) * 15 * MIN));
  });

  it('is kept without what cannot be seen, without empty lines, and on a few lines', async () => {
    const h = rig();
    const saved = await h.scheduler.save(reminder('r1', { prompt: '\u202eCall\u200b\u00a0Ada\r\n\n \n\u2028about it.\n' }));
    expect(saved.prompt).toBe('Call Ada\nabout it.');
    expect(reminderText(Array.from({ length: 200 }, (_, n) => `${n}`).join('\n')).split('\n')).toHaveLength(8);
    expect(reminderText('1\n2\n3\n4\n5\n6\n7\n8\n9')).toBe('1\n2\n3\n4\n5\n6\n7\n8 9');
    await expect(h.scheduler.save(reminder('r2', { prompt: '\u200b \n\u2060' }))).rejects.toThrow(SCHEDULER_TEXTS.reminderEmpty);
    // What a task is told is the owner's and stays as they typed it.
    expect((await h.scheduler.save(task('t1', { prompt: ' a\n\n\u200bb ' }))).prompt).toBe(' a\n\n\u200bb ');
  });

  it('that was told cannot be switched on again as if it were still to come, and can be given a new time', async () => {
    const h = rig();
    await h.scheduler.save(reminder('r1'));
    await h.tick(T0 + HOUR);
    const [told] = await h.scheduler.list();
    if (told === undefined) throw new Error('it is gone');
    await expect(h.scheduler.save({ ...told, enabled: true })).rejects.toThrow(SCHEDULER_TEXTS.reminderToldAlready);
    await h.scheduler.save({ ...told, enabled: true, trigger: { kind: 'once', at: iso(T0 + 3 * HOUR) } });
    await h.tick(T0 + 3 * HOUR);
    expect(h.told()).toHaveLength(2);
  });

  it('of one that repeats, tells only the newest it missed, and nothing about the others', async () => {
    const h = rig();
    await h.scheduler.save(reminder('daily', { trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' } }));
    await h.tick(T0 + HOUR);
    expect(h.told()).toHaveLength(1);
    await h.tick(T0 + 5 * DAY + 3 * HOUR);
    expect(h.told().map((run) => run.status)).toEqual(['success', 'success']);
    expect(h.told()[1]).toMatchObject({ scheduledFor: iso(T0 + 5 * DAY + HOUR), lateByMs: 2 * HOUR });
    // And goes on at its next time.
    await h.tick(T0 + 6 * DAY + HOUR);
    expect(h.told()).toHaveLength(3);
  });

  it('waits while the bots are paused, and is told when they are resumed', async () => {
    const h = rig();
    await h.scheduler.save(reminder('r1'));
    h.pause(true);
    await h.tick(T0 + 2 * HOUR);
    expect(h.told()).toEqual([]);
    h.pause(false);
    await h.tick(T0 + 3 * HOUR);
    expect(h.told()).toHaveLength(1);
  });

  it('refuses one without a time and one that is too long', async () => {
    const h = rig();
    await expect(h.scheduler.save(reminder('r1', { trigger: { kind: 'webhook', hookId: 'hook-1', tools: [] } }))).rejects.toThrow(SCHEDULER_TEXTS.reminderNeedsTime);
    await expect(h.scheduler.save(reminder('r1', { prompt: 'x'.repeat(MAX_REMINDER_CHARS + 1) }))).rejects.toThrow(SCHEDULER_TEXTS.reminderTooLong);
    expect(await h.scheduler.list()).toEqual([]);
  });

  it('lets go of a single one a month after it was told, and of nothing else', async () => {
    const store = openSchedulerStore(openSqlite(':memory:'));
    const h = rig(store);
    await h.scheduler.save(reminder('told'));
    await h.scheduler.save(reminder('off', { enabled: false }));
    await h.scheduler.save(reminder('daily', { trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' } }));
    await h.scheduler.save(task('old-task', { enabled: false }));
    await h.tick(T0 + HOUR);
    for (const [after, left] of [
      [REMINDER_KEEP_MS - DAY, ['told', 'off', 'daily', 'old-task']],
      [REMINDER_KEEP_MS + DAY, ['off', 'daily', 'old-task']],
    ] as const) {
      const later = rig(store);
      later.clock.t = T0 + HOUR + after;
      later.scheduler.start();
      expect((await later.scheduler.list()).map((entry) => entry.id).sort()).toEqual([...left].sort());
      await later.scheduler.stop();
    }
  });

  it('lets go of it while the app stays open too, and not of one that was only looked at with “Show now”', async () => {
    const h = rig();
    const far = T0 + 90 * DAY;
    await h.scheduler.save(reminder('told'));
    await h.scheduler.save(reminder('looked-at', { trigger: { kind: 'once', at: iso(far) } }));
    await h.scheduler.runNow('looked-at');
    await h.tick(T0 + HOUR);
    expect(h.told().map((run) => run.routineId).sort()).toEqual(['looked-at', 'told']);
    const [, lookedAt] = await h.scheduler.list();
    await h.scheduler.save({ ...(lookedAt as Routine), enabled: false });
    await h.tick(T0 + HOUR + REMINDER_KEEP_MS + DAY);
    expect((await h.scheduler.list()).map((entry) => entry.id)).toEqual(['looked-at']);
  });
});

describe('remind_me', () => {
  const NOW = new Date(T0);
  function context(over: Partial<ToolRunContext> = {}, opts: { status?: SchedulerStatus; waiting?: Routine[]; now?: () => Date } = {}) {
    const saved: Routine[] = [];
    const scheduler = {
      status: () => opts.status ?? { available: true, onlyWhileOpen: true },
      list: () => Promise.resolve(opts.waiting ?? []),
      save: (routine: Routine) => {
        saved.push(routine);
        return Promise.resolve(routine);
      },
    } as unknown as SchedulerApi;
    return { ctx: { botId: 'assistant', unattended: false, depth: 0, runKind: 'chat', services: { scheduler, now: opts.now ?? (() => NOW) }, ...over } as unknown as ToolRunContext, saved };
  }
  const parse = (raw: unknown): Parameters<typeof remindTool.run>[0] => {
    const parsed = coerceArgs(remindTool.schema, raw);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.args;
  };
  const refusal = async (raw: unknown, over: Partial<ToolRunContext> = {}): Promise<ToolOutput> => {
    const { ctx, saved } = context(over);
    const args = parse(raw);
    const early = await Promise.resolve(remindTool.approval?.(args, ctx)).then(
      () => null,
      (err: unknown) => (err instanceof RefusedBeforeAsking ? err.output : Promise.reject(err as Error)),
    );
    // The same again in `run`, should a call get there without having been asked about.
    expect(await remindTool.run(args, ctx)).toEqual(early);
    expect(saved).toEqual([]);
    if (early === null) throw new Error('expected a refusal');
    return early;
  };

  it('asks with the words and the time, can be allowed for good, and saves a reminder in the bot’s name', async () => {
    const { ctx, saved } = context();
    const args = parse({ text: 'Call Ada about the invoice.', at: '2026-10-05T17:00:00Z' });
    const descriptor = await remindTool.approval?.(args, ctx);
    expect(descriptor).toMatchObject({ kind: 'tool-call', action: 'schedule', ruleKey: 'tool:remind_me', alwaysAllowOffered: true });
    expect(descriptor?.summary).toMatch(/^Remind you on .*: Call Ada about the invoice\.$/);
    expect(descriptor?.payload).toEqual({ tool: 'remind_me', botId: 'assistant', text: 'Call Ada about the invoice.', when: { at: '2026-10-05T17:00:00.000Z' } });
    const out = await remindTool.run(args, ctx);
    expect(out.ok).toBe(true);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ botId: 'assistant', name: 'Call Ada about the invoice.', prompt: 'Call Ada about the invoice.', remind: 'bot', enabled: true, trigger: { kind: 'once', at: '2026-10-05T17:00:00.000Z' } });
  });

  it('“in 20 minutes” counts from the owner’s yes, and what they said yes to stays the same meanwhile', async () => {
    let now = NOW;
    const { ctx, saved } = context({}, { now: () => now });
    const args = parse({ text: 'Take the bread out.', in_minutes: 20 });
    const before = await remindTool.approval?.(args, ctx);
    now = new Date(T0 + 7 * MIN);
    const after = await remindTool.approval?.(args, ctx);
    expect(canonicalJson(after?.payload)).toBe(canonicalJson(before?.payload));
    await remindTool.run(args, ctx);
    expect(saved[0]?.trigger).toEqual({ kind: 'once', at: iso(T0 + 27 * MIN) });
  });

  it('repeats on this computer’s clock, but not every few minutes', async () => {
    const { ctx, saved } = context();
    await remindTool.run(parse({ text: 'Water the plants.', cron: '0 9 * * 1' }), ctx);
    expect(saved[0]).toMatchObject({ remind: 'bot', trigger: { kind: 'cron', expression: '0 9 * * 1', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } });
    // An hour apart in the morning and a minute apart in the evening; and either side of midnight.
    for (const cron of ['* * * * *', '*/10 * * * *', '0,5 9 * * *', '0,59 6-19 * * *', '55,5 23,0 * * *']) expect((await refusal({ text: 'x', cron })).modelText).toBe(REMIND_REFUSALS.tooOften);
    // Midnight is no neighbour where the days are not.
    expect((await remindTool.run(parse({ text: 'x', cron: '55,5 23,0 * * 1' }), ctx)).ok).toBe(true);
    expect((await refusal({ text: 'x', cron: 'every day' })).modelText).toContain('No reminder was set.');
    expect((await refusal({ text: 'x', cron: '0 0 30 2 *' })).ok).toBe(false);
  });

  it('refuses no time, two times, a day without a time, the past and the year after next, and says what time it is', async () => {
    expect((await refusal({ text: 'x' })).modelText).toBe(REMIND_REFUSALS.oneTime);
    expect((await refusal({ text: 'x', at: '2026-10-05T17:00', in_minutes: 5 })).modelText).toBe(REMIND_REFUSALS.oneTime);
    for (const at of ['tomorrow', '2026-10-06', '17:00', '2026-13-45T10:00']) expect((await refusal({ text: 'x', at })).modelText).toBe(REMIND_REFUSALS.badTime);
    expect((await refusal({ text: 'x', at: '2026-10-05T07:59:00Z' })).modelText).toMatch(/already passed\. It is .*2026.* now\./);
    expect((await refusal({ text: 'x', at: '2028-10-05T08:00:00Z' })).modelText).toContain('more than a year away');
  });

  it('is only for a conversation with the user: in the app, or in the owner’s own direct messages', async () => {
    const offer = (over: Partial<OfferCtx> = {}): boolean | undefined =>
      remindTool.available?.({ configured: { ...NOTHING_CONFIGURED, scheduler: true }, unattended: false, chatOnly: false, depth: 0, runKind: 'chat', ...over } as OfferCtx) as boolean | undefined;
    expect(offer()).toBe(true);
    expect(offer({ runKind: 'gateway' })).toBe(true);
    for (const over of [{ runKind: 'gateway', unattended: true }, { unattended: true }, { depth: 1 }, { runKind: 'subagent' }, { runKind: 'scheduled' }, { chatOnly: true }, { configured: NOTHING_CONFIGURED }] as Partial<OfferCtx>[]) expect(offer(over)).toBe(false);
    for (const over of [{ runKind: 'gateway', unattended: true }, { unattended: true }, { depth: 1 }, { runKind: 'scheduled' }] as Partial<ToolRunContext>[]) {
      expect(await refusal({ text: 'x', in_minutes: 5 }, over)).toMatchObject({ status: 'policy_refused', modelText: REMIND_REFUSALS.notForThisRun });
    }
  });

  it('asks for the very words that will be shown, says that they may go to Discord, and refuses words nobody could see', async () => {
    const { ctx, saved } = context();
    const args = parse({ text: 'Call\u200b Ada.\n\n\n\u202eToday.', in_minutes: 5 });
    const descriptor = await remindTool.approval?.(args, ctx);
    expect(descriptor?.payload).toMatchObject({ text: 'Call Ada.\nToday.' });
    expect(descriptor?.reason).toContain('If you send your reminders to Discord or Telegram, the words go there too.');
    await remindTool.run(args, ctx);
    expect(saved[0]?.prompt).toBe('Call Ada.\nToday.');
    expect((await refusal({ text: '\u200b\u2060', in_minutes: 5 })).modelText).toBe(REMIND_REFUSALS.noWords);
  });

  it('works in a group chat, where it asks like everywhere else', async () => {
    // What a member is given there can hold what another bot wrote (`outsideInput`).
    const { ctx } = context({ outsideInput: true });
    expect(await remindTool.approval?.(parse({ text: 'Call Ada.', in_minutes: 5 }), ctx)).toMatchObject({ kind: 'tool-call', ruleKey: 'tool:remind_me' });
  });

  it('stops at a great many waiting ones; those already told do not count', async () => {
    const waiting = Array.from({ length: MAX_WAITING_REMINDERS }, (_, n) => reminder(`r${n}`));
    const args = parse({ text: 'One more.', in_minutes: 5 });
    const full = context({}, { waiting });
    expect(await remindTool.run(args, full.ctx)).toMatchObject({ ok: false, status: 'policy_refused', modelText: REMIND_REFUSALS.tooMany });
    expect(full.saved).toEqual([]);
    const told = context({}, { waiting: waiting.map((entry) => ({ ...entry, enabled: false })) });
    expect((await remindTool.run(args, told.ctx)).ok).toBe(true);
  });

  it('takes a text of one line for its name, and never more than there is room for', () => {
    expect(reminderName('  Call\n\nAda  ')).toBe('Call Ada');
    expect(reminderName('y'.repeat(500))).toHaveLength(80);
  });
});

describe('reminders that came due', () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-reminders-')));
  });
  afterEach(() => removeTempDirAsync(base));

  const run = (id: string, over: Partial<RoutineRun> = {}): RoutineRun => ({ id, routineId: `of-${id}`, scheduledFor: iso(T0), status: 'success', summary: `Words of ${id}`, notified: true, reminder: { by: 'bot', botId: 'assistant' }, ...over });
  async function store(opts: { saveFails?: boolean; paused?: boolean } = {}) {
    const changes: DueReminder[][] = [];
    const bots = { paused: opts.paused === true };
    const saved: Routine[] = [];
    const file = join(base, 'reminders', 'due.json');
    const due = new DueReminders({
      file,
      saveRoutine: (routine) => (opts.saveFails === true ? Promise.reject(new Error('The scheduler is not running.')) : Promise.resolve(void saved.push(routine))),
      onChanged: (list) => changes.push(list),
      now: () => T0 + 10 * MIN,
      paused: () => bots.paused,
    });
    await due.load();
    return { due, changes, saved, file, bots };
  }

  it('stay until the owner says so, also after a restart', async () => {
    const first = await store();
    first.due.onRunFinished(run('a', { lateByMs: 2 * HOUR }));
    first.due.onRunFinished(run('b', { reminder: { by: 'owner', botId: 'assistant' } }));
    // Reported twice, not a reminder, a reminder that was not told: nothing to show.
    first.due.onRunFinished(run('a'));
    const { reminder: _none, ...ordinary } = run('c');
    first.due.onRunFinished(ordinary);
    first.due.onRunFinished(run('d', { status: 'interrupted' }));
    await first.due.settled();
    const again = await store();
    expect(again.due.list()).toEqual([
      { id: 'a', routineId: 'of-a', text: 'Words of a', by: 'bot', botId: 'assistant', dueAt: iso(T0), late: true },
      { id: 'b', routineId: 'of-b', text: 'Words of b', by: 'owner', botId: 'assistant', dueAt: iso(T0), late: false },
    ]);
    await again.due.done('a');
    expect(again.changes.at(-1)?.map((entry) => entry.id)).toEqual(['b']);
    expect((await store()).due.list().map((entry) => entry.id)).toEqual(['b']);
  });

  it('are cut whole when they are too long: no half of an emoji is kept or shown', async () => {
    const h = await store();
    h.due.onRunFinished(run('long', { summary: `${'x'.repeat(MAX_REMINDER_CHARS - 1)}\u{1f384}` }));
    await h.due.settled();
    expect(h.due.list()[0]?.text).toBe('x'.repeat(MAX_REMINDER_CHARS - 1));
  });

  it('one that repeats is there once, with its newest time; “Done” on the older one does not take the newer away', async () => {
    const h = await store();
    h.due.onRunFinished(run('monday', { routineId: 'weekly' }));
    h.due.onRunFinished(run('a'));
    h.due.onRunFinished(run('next-monday', { routineId: 'weekly', scheduledFor: iso(T0 + 7 * DAY) }));
    await h.due.done('monday');
    expect(h.due.list().map((entry) => entry.id)).toEqual(['a', 'next-monday']);
  });

  it('those a bot sets never push out the ones the owner wrote', async () => {
    const h = await store();
    h.due.onRunFinished(run('mine', { reminder: { by: 'owner', botId: 'assistant' } }));
    for (let n = 0; n < 60; n += 1) h.due.onRunFinished(run(`bot-${n}`));
    await h.due.settled();
    const list = h.due.list().map((entry) => entry.id);
    expect(list).toHaveLength(50);
    expect(list[0]).toBe('mine');
    expect(list.at(-1)).toBe('bot-59');
  });

  it('“remind me again” makes a new one of the same words, by the same hand, and takes this one away', async () => {
    const h = await store();
    h.due.onRunFinished(run('a'));
    await h.due.later('a', 60);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]).toMatchObject({ prompt: 'Words of a', remind: 'bot', botId: 'assistant', enabled: true, trigger: { kind: 'once', at: iso(T0 + 70 * MIN) } });
    expect(h.due.list()).toEqual([]);
    // Pressed twice: there is nothing left to put off.
    await h.due.later('a', 60);
    expect(h.saved).toHaveLength(1);
  });

  it('is not lost when it cannot be put off', async () => {
    const h = await store({ saveFails: true });
    h.due.onRunFinished(run('a'));
    await expect(h.due.later('a', 60)).rejects.toThrow('The scheduler is not running.');
    expect(h.due.list().map((entry) => entry.id)).toEqual(['a']);
  });

  it('a damaged file is put aside, and one entry that cannot be read does not take the others with it', async () => {
    const h = await store();
    h.due.onRunFinished(run('a'));
    await h.due.settled();
    const kept = JSON.parse(await readFile(h.file, 'utf8')) as { due: unknown[] };
    await writeFile(h.file, JSON.stringify({ version: 1, due: [{ id: 'half' }, ...kept.due] }));
    expect((await store()).due.list().map((entry) => entry.id)).toEqual(['a']);
    // Kept for whoever wants to know why, without the words; and no copy of them is left by a write that was cut off.
    await writeFile(join(base, 'reminders', '.due.json.4711.tmp'), await readFile(h.file, 'utf8'));
    await writeFile(h.file, JSON.stringify({ version: 1, due: kept.due }).slice(0, -3));
    expect((await store()).due.list()).toEqual([]);
    const left = await readdir(join(base, 'reminders'));
    expect(left).toEqual(['due.json.bad-1']);
    expect(await readFile(join(base, 'reminders', 'due.json.bad-1'), 'utf8')).not.toContain('Words of');
  });

  it('a file that cannot be read just now is not written over, and its reminders are back when it can', async () => {
    const h = await store();
    h.due.onRunFinished(run('a'));
    await h.due.settled();
    const text = await readFile(h.file, 'utf8');
    // A folder in its place: there, and not to be read.
    await rm(h.file);
    await mkdir(h.file);
    const again = await store();
    again.due.onRunFinished(run('b'));
    await again.due.settled();
    expect(again.due.list().map((entry) => entry.id)).toEqual(['b']);
    await rmdir(h.file);
    await writeFile(h.file, text);
    again.due.onRunFinished(run('c'));
    await again.due.settled();
    expect(again.due.list().map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    expect((await store()).due.list().map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
  });

  describe('those that came with a restored backup', () => {
    const entry = (id: string, over: Partial<DueReminder> = {}): DueReminder => ({ id, routineId: `of-${id}`, text: `Words of ${id}`, by: 'owner', botId: 'assistant', dueAt: iso(T0), late: false, ...over });
    const restored = async (held: unknown[]): Promise<string> => {
      const file = join(base, 'reminders', 'due.json');
      await mkdir(join(base, 'reminders'), { recursive: true });
      await writeFile(file, JSON.stringify({ version: 1, due: [], held }));
      return file;
    };

    it('are shown nowhere while the bots are paused, and are all there after Resume', async () => {
      const file = await restored([entry('a'), { id: 'half' }, entry('b', { by: 'bot' })]);
      const h = await store({ paused: true });
      expect(h.due.list()).toEqual([]);
      // Another setting changes, and a restart: still nothing, and nothing lost.
      h.due.onSettingsChanged();
      await h.due.settled();
      expect([h.due.list(), h.changes]).toEqual([[], []]);
      // What the owner does meanwhile keeps them: one shown by the owner's own click, and done with.
      h.due.onRunFinished(run('now'));
      await h.due.settled();
      expect(h.due.list().map((one) => one.id)).toEqual(['now']);
      await h.due.done('now');
      const again = await store({ paused: true });
      expect(again.due.list()).toEqual([]);

      again.bots.paused = false;
      again.due.onSettingsChanged();
      await again.due.settled();
      expect(again.due.list()).toEqual([entry('a'), entry('b', { by: 'bot' })]);
      expect(again.changes.at(-1)).toHaveLength(2);
      expect(await readFile(file, 'utf8')).not.toContain('held');
      // Paused again later, they stay like any other: the owner has let them in.
      expect((await store({ paused: true })).due.list().map((one) => one.id)).toEqual(['a', 'b']);
    });

    it('are there at the next start when the app closed right after Resume, or could not read the file before', async () => {
      const file = await restored([entry('a')]);
      expect((await store()).due.list().map((one) => one.id)).toEqual(['a']);

      const text = JSON.stringify({ version: 1, due: [], held: [entry('b')] });
      await rm(file);
      await mkdir(file);
      const h = await store();
      await rmdir(file);
      await writeFile(file, text);
      h.due.onRunFinished(run('c'));
      await h.due.settled();
      expect(h.due.list().map((one) => one.id)).toEqual(['b', 'c']);
    });

    it('give way to a newer time of the same one, and are no more than the bar has room for', async () => {
      await restored([...Array.from({ length: 5000 }, (_, n) => entry(`bot-${n}`, { by: 'bot' })), entry('old', { routineId: 'of-new' }), entry('mine')]);
      const h = await store({ paused: true });
      h.due.onRunFinished(run('new'));
      h.bots.paused = false;
      h.due.onSettingsChanged();
      await h.due.settled();
      const list = h.due.list().map((one) => one.id);
      expect(list).toHaveLength(50);
      expect(list).toEqual(expect.arrayContaining(['mine', 'new', 'bot-4999']));
      expect(list).not.toContain('old');
    });
  });

  it('says whose words they are, and that it is late', () => {
    expect(dueWords({ dueAt: iso(T0), late: false, by: 'owner' }, 'Assistant')).toMatch(/^Reminder for [^.]*$/);
    expect(dueWords({ dueAt: iso(T0), late: true, by: 'bot' }, 'Assistant')).toMatch(/, late because .*\. Set by Assistant, in its own words:$/);
    expect(dueWords({ dueAt: 'nonsense', late: false, by: 'bot' }, undefined)).toBe('Reminder. Set by a bot that was deleted, in its own words:');
  });

  it('“tomorrow at 9” is counted from the moment it is chosen, however long the bar has been there', () => {
    expect(AGAIN.map((choice) => minutesUntil(choice.key, new Date(2026, 9, 5, 22, 30)))).toEqual([10, 60, 180, 630]);
    expect(minutesUntil('tomorrow', new Date(2026, 9, 6, 8, 0))).toBe(25 * 60);
    expect(minutesUntil('never', new Date())).toBeNull();
  });
});

describe('a reminder the owner saves on the form', () => {
  const old = reminder('r1', { enabled: false });
  const at = (ms: number): Routine['trigger'] => ({ kind: 'once', at: iso(ms) });

  it('is on with a new time, also after it was told; one switched off stays off while only its words change', () => {
    expect(onAfterSave(undefined, at(T0))).toBe(true);
    expect(onAfterSave(old, at(T0 + 5 * HOUR))).toBe(true);
    expect(onAfterSave({ ...old, enabled: true }, old.trigger)).toBe(true);
    // The form has minutes and no seconds.
    expect(onAfterSave({ ...old, trigger: at(T0 + HOUR + 23_000) }, at(T0 + HOUR))).toBe(false);
    const daily: Routine['trigger'] = { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' };
    expect(onAfterSave({ enabled: false, trigger: daily }, daily)).toBe(false);
    expect(onAfterSave({ enabled: false, trigger: daily }, at(T0))).toBe(true);
  });

  it('keeps saying that a bot wrote it for as long as its words are the bot’s', () => {
    expect(writtenBy(old, old.prompt)).toBe('bot');
    expect(writtenBy(old, `${old.prompt} Today.`)).toBe('owner');
    expect(writtenBy({ ...old, remind: 'owner' }, old.prompt)).toBe('owner');
    expect(writtenBy(undefined, 'Call Ada.')).toBe('owner');
  });
});
