import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LATE_MS, MIGRATIONS, openSchedulerStore, SCHEDULER_SCHEMA_VERSION, SchedulerSchemaError } from '../../src/agent-host/scheduler/store';
import { openSqlite as openSqliteFile } from '../../src/agent-host/storage/sqlite';
import { Routine } from '../../src/shared/routines';
import { makeTempDir, removeTempDir, trackOpened } from '../fixtures/platform';

// Every database this file opens is closed before its folder is removed: on Windows an open one cannot be deleted.
const opened = trackOpened(openSqliteFile);
const openSqlite = opened.open;
const dir = makeTempDir('wb-sched-store-');
afterAll(() => {
  opened.closeAll();
  removeTempDir(dir);
});

function routine(id: string, over: Record<string, unknown> = {}): Routine {
  return Routine.parse({
    id,
    botId: 'assistant',
    name: `Task ${id}`,
    enabled: true,
    trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
    prompt: 'Check the orders folder and write a short summary to summary.md.',
    ...over,
  });
}

const T0 = '2026-10-05T09:00:00.000Z';
const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const fresh = (): ReturnType<typeof openSchedulerStore> => openSchedulerStore(openSqlite(':memory:'));

describe('scheduler store: layout and migration (X-17)', () => {
  it('opens a file that holds event-started tasks of every kind, and takes a stray clock time off them', () => {
    const file = join(dir, 'events.sqlite');
    const old = openSqlite(file);
    old.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    for (const step of MIGRATIONS) old.exec(step);
    old.prepare('INSERT INTO schema_version (version) VALUES (?)').run(MIGRATIONS.length);
    const insert = old.prepare('INSERT INTO routines (id, bot_id, definition, enabled, next_run_at, running_run_id, updated_at) VALUES (?, ?, ?, 1, ?, NULL, ?)');
    const timed = routine('timed');
    const mail = routine('mail', { trigger: { kind: 'mail', mailboxId: 'shop', match: {} } });
    const hook = routine('hook', { trigger: { kind: 'webhook', hookId: 'hook-1' } });
    const folder = routine('folder', { trigger: { kind: 'folder', connectorId: 'invoices', suffixes: ['.csv'] } });
    // Each event task carries a time it should never have had: as if it had been a timed task once.
    for (const r of [timed, mail, hook, folder]) insert.run(r.id, r.botId, JSON.stringify(r), at(60), T0);
    // A trigger this build does not know (written by a newer one) and a row that is not JSON at all.
    insert.run('future', 'assistant', JSON.stringify({ ...timed, id: 'future', trigger: { kind: 'telepathy' } }), at(60), T0);
    insert.run('broken', 'assistant', '{not json', at(60), T0);
    old.close();

    const store = openSchedulerStore(openSqlite(file));
    const byId = new Map(store.list().map((stored) => [stored.routine.id, stored.nextRunAt]));
    expect(byId.get('timed')).toBe(at(60));
    expect([byId.get('mail'), byId.get('hook'), byId.get('folder')]).toEqual([null, null, null]);
    // What cannot be read is not listed and not run, and its row is left as it was for the build that can read it.
    expect(byId.has('future')).toBe(false);
    expect(byId.has('broken')).toBe(false);
    const raw = openSqlite(file);
    expect(raw.prepare("SELECT next_run_at FROM routines WHERE id = 'future'").get()?.['next_run_at']).toBe(at(60));
    raw.close();
    // Saving an event task with a time (a caller's mistake) stores none.
    store.upsert(hook, at(5));
    expect(store.list().find((stored) => stored.routine.id === 'hook')?.nextRunAt).toBeNull();
  });

  it('a new file is created at the current version', () => {
    const store = fresh();
    expect(store.schemaVersion()).toBe(SCHEDULER_SCHEMA_VERSION);
    expect(SCHEDULER_SCHEMA_VERSION).toBe(MIGRATIONS.length);
    expect(store.list()).toEqual([]);
  });

  it('a file from every earlier version is brought up to date with its rows intact', () => {
    for (let from = 1; from < MIGRATIONS.length; from += 1) {
      const file = join(dir, `v${from}.sqlite`);
      // Built the way that version built it: only the steps that existed then.
      const old = openSqlite(file);
      old.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
      for (let step = 0; step < from; step += 1) old.exec(MIGRATIONS[step] as string);
      old.prepare('INSERT INTO schema_version (version) VALUES (?)').run(from);
      const kept = routine('kept');
      old.prepare('INSERT INTO routines (id, bot_id, definition, enabled, next_run_at, running_run_id, updated_at) VALUES (?, ?, ?, 1, ?, NULL, ?)').run(kept.id, kept.botId, JSON.stringify(kept), at(60), T0);
      old.prepare("INSERT INTO runs (id, routine_id, scheduled_for, started_at, finished_at, status, summary, notified) VALUES ('r1', 'kept', ?, ?, ?, 'success', 'All fine', 1)").run(T0, T0, at(1));
      old.close();

      const store = openSchedulerStore(openSqlite(file));
      expect(store.schemaVersion(), `from v${from}`).toBe(SCHEDULER_SCHEMA_VERSION);
      expect(store.list()).toEqual([{ routine: kept, nextRunAt: at(60) }]);
      expect(store.history('kept', 5)).toEqual([{ id: 'r1', routineId: 'kept', scheduledFor: T0, startedAt: T0, finishedAt: at(1), status: 'success', summary: 'All fine', notified: true }]);
      // What the newer version added works on the migrated file.
      expect(store.takeRunSlots([{ key: 'routine:kept', max: 1, perMs: 60_000 }], T0)).toEqual({ ok: true });
      // Layout 3: an event can be claimed once on a file that began as an older one.
      const event = { key: 'shop:m1', label: 'Hello', promptBlock: 'x' };
      expect(store.claimEvent('kept', event, [], at(2)).state).toBe('started');
      expect(store.claimEvent('kept', event, [], at(3)).state).toBe('duplicate');
      expect(store.history('kept', 1)[0]).toMatchObject({ eventKey: 'shop:m1', eventLabel: 'Hello', status: 'running' });
    }
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(3);
  });

  it('opening twice changes nothing, and a file from a newer version is refused rather than written to', () => {
    const file = join(dir, 'twice.sqlite');
    const first = openSchedulerStore(openSqlite(file));
    first.upsert(routine('a'), at(5));
    const again = openSchedulerStore(openSqlite(file));
    expect(again.schemaVersion()).toBe(SCHEDULER_SCHEMA_VERSION);
    expect(again.list()).toHaveLength(1);

    const newer = openSqlite(join(dir, 'newer.sqlite'));
    newer.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    newer.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEDULER_SCHEMA_VERSION + 1);
    expect(() => openSchedulerStore(newer)).toThrow(SchedulerSchemaError);
  });
});

describe('scheduler store: routines', () => {
  it('saves, replaces, lists and removes; a disabled routine has no next time', () => {
    const store = fresh();
    store.upsert(routine('a'), at(10));
    store.upsert(routine('b', { enabled: false }), at(10));
    expect(store.list().map((s) => [s.routine.id, s.nextRunAt])).toEqual([
      ['a', at(10)],
      ['b', null],
    ]);
    store.upsert(routine('a', { name: 'Renamed' }), at(20));
    expect(store.list()[0]).toMatchObject({ routine: { name: 'Renamed' }, nextRunAt: at(20) });
    store.remove('a');
    expect(store.list().map((s) => s.routine.id)).toEqual(['b']);
  });
});

describe('scheduler store: claiming (P-291)', () => {
  it('claims what is due, oldest first, up to the limit, and records a running run for each', () => {
    const store = fresh();
    store.upsert(routine('late'), at(-30));
    store.upsert(routine('now'), at(0));
    store.upsert(routine('later'), at(30));
    store.upsert(routine('off', { enabled: false }), at(-5));
    const first = store.claimDue(at(0), 1);
    expect(first.map((c) => c.routine.id)).toEqual(['late']);
    expect(first[0]?.run).toMatchObject({ routineId: 'late', scheduledFor: at(-30), startedAt: at(0), status: 'running', lateByMs: 30 * 60_000, notified: false });
    const second = store.claimDue(at(0), 5);
    expect(second.map((c) => c.routine.id)).toEqual(['now']);
    // On time: no lateness is recorded.
    expect(second[0]?.run.lateByMs).toBeUndefined();
    expect(store.claimDue(at(0), 5)).toEqual([]);
    expect(store.claimDue(at(0), 0)).toEqual([]);
    expect(LATE_MS).toBe(600_000);
  });

  it('a claimed routine cannot be claimed again until its run has ended, even when it is due again', () => {
    const store = fresh();
    store.upsert(routine('a'), at(0));
    const [claim] = store.claimDue(at(0), 5);
    expect(claim).toBeDefined();
    expect(store.claimDue(at(999), 5)).toEqual([]);
    expect(store.claimNow('a', at(1))).toBeNull();
    store.finishRun(claim!.run.id, { status: 'success', finishedAt: at(2), nextRunAt: at(60) });
    expect(store.claimDue(at(30), 5)).toEqual([]);
    expect(store.claimDue(at(60), 5).map((c) => c.routine.id)).toEqual(['a']);
  });

  it('two connections to the same file never both get the same run', () => {
    const file = join(dir, 'race.sqlite');
    const a = openSchedulerStore(openSqlite(file));
    const b = openSchedulerStore(openSqlite(file));
    for (let i = 0; i < 20; i += 1) a.upsert(routine(`r${i}`), at(-1));
    const seen: string[] = [];
    // Alternating small claims from both sides, as two ticks would.
    for (let round = 0; round < 20; round += 1) {
      for (const store of [a, b]) seen.push(...store.claimDue(at(0), 3).map((c) => c.routine.id));
    }
    expect(seen).toHaveLength(20);
    expect(new Set(seen).size).toBe(20);
    expect(a.claimDue(at(0), 50)).toEqual([]);
    expect(b.claimDue(at(0), 50)).toEqual([]);
  });

  it('a run started by hand is claimed whatever the schedule says, and leaves the schedule alone', () => {
    const store = fresh();
    store.upsert(routine('a'), at(600));
    const claim = store.claimNow('a', at(0));
    expect(claim?.run).toMatchObject({ status: 'running', scheduledFor: at(0), startedAt: at(0) });
    expect(store.claimNow('a', at(0))).toBeNull();
    expect(store.claimNow('nope', at(0))).toBeNull();
    store.finishRun(claim!.run.id, { status: 'success', finishedAt: at(1), summary: 'done' });
    expect(store.list()[0]?.nextRunAt).toBe(at(600));
  });
});

describe('scheduler store: outcomes (P-292)', () => {
  it('records success, partial, error, interrupted and over-budget, and moves the routine to its next time', () => {
    for (const status of ['success', 'partial', 'error', 'interrupted', 'over-budget'] as const) {
      const store = fresh();
      store.upsert(routine('a'), at(0));
      const [claim] = store.claimDue(at(0), 1);
      const finished = store.finishRun(claim!.run.id, { status, finishedAt: at(3), summary: `ended ${status}`, sessionId: 'routine-1', nextRunAt: at(1440) });
      expect(finished, status).toMatchObject({ status, finishedAt: at(3), summary: `ended ${status}`, sessionId: 'routine-1' });
      expect(store.list()[0]?.nextRunAt, status).toBe(at(1440));
      expect(store.history('a', 5).map((r) => r.status), status).toEqual([status]);
    }
  });

  it('an interrupted one-shot is switched off: nothing half-done repeats', () => {
    const store = fresh();
    store.upsert(routine('once', { trigger: { kind: 'once', at: at(0) } }), at(0));
    const [claim] = store.claimDue(at(0), 1);
    store.finishRun(claim!.run.id, { status: 'interrupted', finishedAt: at(1), nextRunAt: null, disable: true });
    expect(store.list()[0]).toMatchObject({ routine: { enabled: false }, nextRunAt: null });
    expect(store.claimDue(at(9999), 5)).toEqual([]);
  });

  it('a run that has already ended is not rewritten by a late second result', () => {
    const store = fresh();
    store.upsert(routine('a'), at(0));
    const [claim] = store.claimDue(at(0), 1);
    expect(store.finishRun(claim!.run.id, { status: 'interrupted', finishedAt: at(1), nextRunAt: at(60) })?.status).toBe('interrupted');
    expect(store.finishRun(claim!.run.id, { status: 'success', finishedAt: at(2), nextRunAt: at(5) })).toBeNull();
    expect(store.history('a', 5)[0]).toMatchObject({ status: 'interrupted', finishedAt: at(1) });
    expect(store.list()[0]?.nextRunAt).toBe(at(60));
    expect(store.finishRun('no-such-run', { status: 'success', finishedAt: at(2) })).toBeNull();
  });

  it('keeps a long summary to a bounded size', () => {
    const store = fresh();
    store.upsert(routine('a'), at(0));
    const [claim] = store.claimDue(at(0), 1);
    expect(store.finishRun(claim!.run.id, { status: 'success', finishedAt: at(1), summary: 'x'.repeat(50_000) })?.summary).toHaveLength(5000);
  });
});

describe('scheduler store: after a crash (P-293)', () => {
  it('rows left running become stale at start, their routines can be claimed again, and a second start finds nothing', () => {
    const file = join(dir, 'crash.sqlite');
    const before = openSchedulerStore(openSqlite(file));
    before.upsert(routine('a'), at(0));
    before.upsert(routine('b'), at(0));
    const claims = before.claimDue(at(0), 5);
    before.finishRun(claims[1]!.run.id, { status: 'success', finishedAt: at(1), nextRunAt: at(60) });
    // The host dies here: 'a' is still running in the file.

    const after = openSchedulerStore(openSqlite(file));
    expect(after.markStaleOnStart(at(30))).toBe(1);
    expect(after.history('a', 5)).toMatchObject([{ status: 'stale', finishedAt: at(30) }]);
    expect(after.history('b', 5)).toMatchObject([{ status: 'success' }]);
    expect(after.markStaleOnStart(at(31))).toBe(0);
    // The claim is released: once it has a next time again, it can run.
    after.upsert(routine('a'), at(40));
    expect(after.claimDue(at(40), 5).map((c) => c.routine.id)).toEqual(['a']);
  });
});

describe('scheduler store: missed runs and history (P-295)', () => {
  it('every missed occurrence is its own row, newest first in the history, each told once', () => {
    const store = fresh();
    store.upsert(routine('a'), at(0));
    const first = store.recordMissed('a', at(-2880), 2880 * 60_000, 'Missed: the app was not open at this time.');
    store.recordMissed('a', at(-1440), 1440 * 60_000);
    const [claim] = store.claimDue(at(0), 1);
    store.finishRun(claim!.run.id, { status: 'success', finishedAt: at(1) });
    const history = store.history('a', 10);
    expect(history.map((r) => [r.status, r.scheduledFor])).toEqual([
      ['success', at(0)],
      ['missed', at(-1440)],
      ['missed', at(-2880)],
    ]);
    expect(history[2]).toMatchObject({ lateByMs: 2880 * 60_000, summary: 'Missed: the app was not open at this time.', notified: false });
    expect(history[2]?.startedAt).toBeUndefined();
    store.markNotified(first.id);
    expect(store.history('a', 10)[2]?.notified).toBe(true);
    expect(store.history('a', 1)).toHaveLength(1);
    // Missed rows are not runs that started.
    expect(store.recentRunCount('a', at(-9999))).toBe(1);
    expect(store.recentRunCount('a', at(5))).toBe(0);
  });
});

describe('scheduler store: run-rate windows (P-164)', () => {
  it('the window starts when its first run arrives and is never moved by later ones', () => {
    const store = fresh();
    const slot = [{ key: 'routine:a', max: 3, perMs: 60 * 60_000 }];
    expect(store.takeRunSlots(slot, at(0))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(20))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(40))).toEqual({ ok: true });
    // Full. Asking again and again must not push the end of the window away: it still ends 60 minutes after it opened.
    for (const minute of [45, 50, 55, 59]) expect(store.takeRunSlots(slot, at(minute))).toEqual({ ok: false, key: 'routine:a', retryAt: at(60) });
    // A window that slid with each call would still be closed here (59 + 60 minutes); a fixed one has ended.
    expect(store.takeRunSlots(slot, at(60))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(61))).toEqual({ ok: true });
  });

  it('several limits are taken together or not at all', () => {
    const store = fresh();
    const both = [
      { key: '*', max: 2, perMs: 3_600_000 },
      { key: 'routine:a', max: 5, perMs: 3_600_000 },
    ];
    expect(store.takeRunSlots(both, at(0))).toEqual({ ok: true });
    expect(store.takeRunSlots(both, at(1))).toEqual({ ok: true });
    expect(store.takeRunSlots(both, at(2))).toEqual({ ok: false, key: '*', retryAt: at(60) });
    // The refused start was not counted against the routine's own limit: it has used 2 of 5, so 3 are left.
    const own = [{ key: 'routine:a', max: 5, perMs: 3_600_000 }];
    for (let i = 0; i < 3; i += 1) expect(store.takeRunSlots(own, at(3))).toEqual({ ok: true });
    expect(store.takeRunSlots(own, at(3))).toMatchObject({ ok: false, key: 'routine:a' });
    expect(store.takeRunSlots([{ key: 'bad', max: 0, perMs: 1000 }], at(0))).toMatchObject({ ok: false, key: 'bad' });
  });

  it('survives a restart of the app', () => {
    const file = join(dir, 'rate.sqlite');
    const slot = [{ key: 'routine:a', max: 1, perMs: 3_600_000 }];
    expect(openSchedulerStore(openSqlite(file)).takeRunSlots(slot, at(0))).toEqual({ ok: true });
    expect(openSchedulerStore(openSqlite(file)).takeRunSlots(slot, at(10))).toEqual({ ok: false, key: 'routine:a', retryAt: at(60) });
  });
});

describe('scheduler store: event claims (P-323)', () => {
  const event = (n: number) => ({ key: `shop:m${n}`, label: `Message\n ${n}`, promptBlock: 'block' });
  const slots = (max: number) => [{ key: 'routine:a', max, perMs: 3_600_000 }];

  it('writes the claim, the slot, the running mark and the run together, and refuses the same event for good', () => {
    const store = fresh();
    store.upsert(routine('a'), null);
    const first = store.claimEvent('a', event(1), slots(5), T0);
    expect(first.state).toBe('started');
    if (first.state !== 'started') return;
    expect(first.claim.run).toMatchObject({ status: 'running', eventKey: 'shop:m1', eventLabel: 'Message 1', scheduledFor: T0 });
    expect(store.hasEventClaim('a', 'shop:m1')).toBe(true);
    // Running: a different event waits, the same one is a duplicate.
    expect(store.claimEvent('a', event(2), slots(5), at(1)).state).toBe('busy');
    expect(store.claimEvent('a', event(1), slots(5), at(1)).state).toBe('duplicate');
    store.finishRun(first.claim.run.id, { status: 'success', finishedAt: at(2) });
    expect(store.claimEvent('a', event(1), slots(5), at(3)).state).toBe('duplicate');
    expect(store.history('a', 10)).toHaveLength(1);
  });

  it('a full cap claims nothing and counts nothing, so the event can start later', () => {
    const store = fresh();
    store.upsert(routine('a'), null);
    const first = store.claimEvent('a', event(1), slots(1), T0);
    if (first.state !== 'started') throw new Error('expected a start');
    store.finishRun(first.claim.run.id, { status: 'success', finishedAt: at(1) });
    expect(store.claimEvent('a', event(2), slots(1), at(2))).toEqual({ state: 'rate-limited', key: 'routine:a', retryAt: at(60) });
    expect(store.hasEventClaim('a', 'shop:m2')).toBe(false);
    expect(store.history('a', 10)).toHaveLength(1);
    expect(store.claimEvent('a', event(2), slots(1), at(61)).state).toBe('started');
  });

  it('two connections to the same file never both start the same event', () => {
    const file = join(dir, 'events.sqlite');
    const one = openSchedulerStore(openSqlite(file));
    const two = openSchedulerStore(openSqlite(file));
    one.upsert(routine('a'), null);
    one.upsert(routine('b'), null);
    const results = [one.claimEvent('a', event(1), [], T0).state, two.claimEvent('a', event(1), [], T0).state];
    expect(results).toEqual(['started', 'duplicate']);
    expect(two.claimEvent('b', event(1), [], T0).state).toBe('started');
  });

  it('a routine that is off, gone or unreadable starts nothing', () => {
    const store = fresh();
    store.upsert(routine('off', { enabled: false }), null);
    expect(store.claimEvent('off', event(1), [], T0).state).toBe('missing');
    expect(store.claimEvent('gone', event(1), [], T0).state).toBe('missing');
  });

  it('the queue keeps order, refuses duplicates, holds at most 200 per routine, and survives a restart', () => {
    const file = join(dir, 'queue.sqlite');
    let store = openSchedulerStore(openSqlite(file));
    store.upsert(routine('a'), null);
    store.upsert(routine('b'), null);
    expect(store.enqueueEvent('a', event(1), T0)).toBe('queued');
    expect(store.enqueueEvent('a', event(1), T0)).toBe('duplicate');
    expect(store.enqueueEvent('b', event(7), T0)).toBe('queued');
    for (let n = 2; n <= 200; n += 1) expect(store.enqueueEvent('a', event(n), T0)).toBe('queued');
    expect(store.enqueueEvent('a', event(201), T0)).toBe('full');
    store = openSchedulerStore(openSqlite(file));
    expect(store.queuedCount('a')).toBe(200);
    expect(store.queuedHeads().map((head) => `${head.routineId}:${head.event.key}`)).toEqual(['a:shop:m1', 'b:shop:m7']);
    // Claiming takes it off the queue; an event already claimed cannot be queued again.
    expect(store.claimEvent('a', event(1), [], at(1)).state).toBe('started');
    expect(store.queuedCount('a')).toBe(199);
    expect(store.enqueueEvent('a', event(1), at(2))).toBe('duplicate');
    expect(store.clearQueue('a')).toBe(199);
    store.remove('b');
    expect(store.queuedHeads()).toEqual([]);
    // Hundreds of rows written one by one: 2 to 4.5 seconds on the hosted Windows machine, close to half of the usual 10.
  }, 30_000);

  it('old claims are forgotten only after the longest retention window', () => {
    const store = fresh();
    store.upsert(routine('a'), null);
    store.claimEvent('a', event(1), [], T0);
    expect(store.pruneEventClaims(new Date(Date.parse(T0) + 366 * 86_400_000).toISOString())).toBe(0);
    expect(store.pruneEventClaims(new Date(Date.parse(T0) + 401 * 86_400_000).toISOString())).toBe(1);
  });
});

describe('scheduler store: a window opens on first use and is never slid (P-322)', () => {
  it('steady use inside a window does not push its end forward, and the count resets on the first use after it', () => {
    const store = fresh();
    const slot = [{ key: 'routine:a', max: 3, perMs: 60 * 60_000 }];
    // Nothing is written until the first use: an idle hour before it does not count against the window.
    expect(store.takeRunSlots(slot, at(50))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(80))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(105))).toEqual({ ok: true });
    // Full. The window ends an hour after its FIRST use (50 + 60), not an hour after the latest one.
    expect(store.takeRunSlots(slot, at(109))).toEqual({ ok: false, key: 'routine:a', retryAt: at(110) });
    // A refusal moves nothing either.
    expect(store.takeRunSlots(slot, at(109))).toEqual({ ok: false, key: 'routine:a', retryAt: at(110) });
    // First use after the boundary opens a new window that starts then.
    expect(store.takeRunSlots(slot, at(130))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(131))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(132))).toEqual({ ok: true });
    expect(store.takeRunSlots(slot, at(133))).toEqual({ ok: false, key: 'routine:a', retryAt: at(190) });
  });
});
