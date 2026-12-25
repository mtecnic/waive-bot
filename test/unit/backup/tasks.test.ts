import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSchedulerStore } from '../../../src/agent-host/scheduler/store';
import type { StoredRoutine } from '../../../src/agent-host/scheduler/store';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import type { SqliteDb } from '../../../src/agent-host/storage/sqlite';
import { settleScheduler } from '../../../src/main/backup/databases';
import { ROOM } from '../../../src/main/backup/reach';
import { SHOWN_NAME } from '../../../src/shared/backup';
import { MAX_REMINDER_CHARS, Routine } from '../../../src/shared/routines';

// A scheduled task goes on by itself after Resume. So the owner sees each one that is on, and none of them brings a
// yes with it.

const NOW = new Date('2026-12-25T10:30:00Z');
const LATER = '2026-12-26T08:00:00.000Z';
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'waivebot-backup-tasks-'));
  file = join(dir, 'scheduler.sqlite');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cron = { kind: 'cron', expression: '0 8 * * *', timezone: 'UTC' };
const mail = (more: object = {}) => ({ kind: 'mail', mailboxId: 'office', match: {}, ...more });
const task = (id: string, trigger: object, more: object = {}): Routine => Routine.parse({ id, botId: 'books', name: `Task ${id}`, enabled: true, trigger, prompt: 'Do it', ...more });

function store(tasks: readonly Routine[], by: (db: SqliteDb) => void = () => undefined): void {
  const db = openSqlite(file);
  const scheduler = openSchedulerStore(db);
  for (const entry of tasks) scheduler.upsert(entry, entry.trigger.kind === 'cron' || entry.trigger.kind === 'once' ? LATER : null);
  by(db);
  db.close();
}
function stored(): StoredRoutine[] {
  const db = openSqlite(file);
  try {
    return openSchedulerStore(db).list();
  } finally {
    db.close();
  }
}
/** What the scheduler goes by when it looks for something to start, whatever the task itself says. */
function columns(): Record<string, unknown> {
  const db = openSqlite(file);
  try {
    return Object.fromEntries(db.prepare('SELECT id, enabled FROM routines').all().map((row) => [String(row['id']), row['enabled']]));
  } finally {
    db.close();
  }
}

describe('the scheduled tasks of a backup', () => {
  it('lose the senders whose mail may do more, are off until somebody names them again, and are named', () => {
    store([task('a', mail({ trusted: { senders: ['somebody@example.com'], tools: ['read_file', 'send_mail'] } })), task('b', mail({ match: { from: 'x' } })), task('c', mail({ trusted: { senders: ['x@example.com'], tools: [] } }), { enabled: false })]);
    const { again, tasks } = settleScheduler(file, NOW);
    expect(tasks.on.map((row) => row.name)).toEqual(['Task b']);
    expect(again).toEqual([{ what: 'task-senders', names: ['Task a', 'Task c'], count: 2 }]);
    // Without the list any mail would start such a task. Nothing else about them is changed.
    expect(stored().map(({ routine }) => [routine.id, routine.enabled, routine.trigger])).toEqual([
      ['a', false, mail()],
      ['b', true, mail({ match: { from: 'x' } })],
      ['c', false, mail()],
    ]);
  });

  it('are shown when they are on, with what starts them; those somebody else can start come first', () => {
    store([
      task('clock', cron),
      task('once', { kind: 'once', at: LATER }),
      task('mail', mail()),
      task('file', { kind: 'folder', connectorId: 'shared' }),
      task('web', { kind: 'webhook', hookId: 'hook' }),
      task('off', mail(), { enabled: false }),
      task('tell', { kind: 'once', at: LATER }, { remind: 'owner' }),
      task('told', { kind: 'once', at: LATER }, { remind: 'owner', enabled: false }),
    ]);
    const { tasks, names, again } = settleScheduler(file, NOW);
    expect(tasks.on.map(({ name, starts }) => [name, starts]).sort()).toEqual([['Task clock', 'time'], ['Task file', 'file'], ['Task mail', 'mail'], ['Task once', 'time'], ['Task web', 'web']]);
    expect(tasks.on.slice(0, 3).map((row) => row.starts)).not.toContain('time');
    expect([tasks.total, tasks.reminders]).toEqual([6, 1]);
    expect(names.get('off')).toBe('Task off');
    expect(again).toEqual([]);
  });

  it('that call themselves a reminder and are none are shown as well', () => {
    // The scheduler refuses to tell these, and a later version might run them.
    store([task('mail', mail(), { remind: 'owner' }), task('long', cron, { remind: 'bot', prompt: 'x'.repeat(MAX_REMINDER_CHARS + 1) })]);
    const { tasks } = settleScheduler(file, NOW);
    expect(tasks).toMatchObject({ total: 2, reminders: 0, on: [{ name: 'Task mail' }, { name: 'Task long' }] });
  });

  it('that have no room on the page are switched off, and counted', () => {
    store([...Array.from({ length: 70 }, (_, n) => task(`t${n}`, cron, { name: `${n} ${'x'.repeat(100)}` })), task('mail', mail(), { name: 'Started by a stranger' })]);
    const { tasks, again } = settleScheduler(file, NOW);
    expect(tasks.on).toHaveLength(ROOM);
    // Seventy made-up ones cannot push it out.
    expect(tasks.on[0]).toEqual({ name: 'Started by a stranger', starts: 'mail' });
    expect(tasks.on.every((row) => row.name.length <= SHOWN_NAME)).toBe(true);
    expect(tasks.total).toBe(71);
    expect(again).toEqual([{ what: 'tasks-off', count: 71 - ROOM }]);
    const on = stored().filter(({ routine }) => routine.enabled);
    expect(on.map(({ routine }) => routine.name.slice(0, 10)).sort()).toEqual(tasks.on.map((row) => row.name.slice(0, 10)).sort());
    expect(Object.values(columns()).filter((enabled) => Number(enabled) !== 0)).toHaveLength(ROOM);
    expect(stored().filter(({ routine, nextRunAt }) => !routine.enabled && nextRunAt !== null)).toEqual([]);
  });

  it('say the same in both places they stand in, and one that cannot be read is taken out', () => {
    store([task('hides', cron, { enabled: false }), task('odd', cron)], (db) => {
      // On for the scheduler, off for everybody who reads the task.
      db.exec("UPDATE routines SET enabled = 1 WHERE id = 'hides'");
      db.exec(`UPDATE routines SET definition = '{"id":"odd","remind":true}' WHERE id = 'odd'`);
    });
    const { tasks } = settleScheduler(file, NOW);
    expect(tasks).toEqual({ total: 1, reminders: 0, on: [] });
    expect(Object.entries(columns()).map(([id, enabled]) => [id, Number(enabled)])).toEqual([['hides', 0]]);
  });
});
