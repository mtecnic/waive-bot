import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openOutboxStore, OUTBOX_MIGRATIONS } from '../../../src/agent-host/mail/outbox';
import { createScheduler } from '../../../src/agent-host/scheduler/engine';
import { MIGRATIONS, openSchedulerStore } from '../../../src/agent-host/scheduler/store';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import type { SqliteDb } from '../../../src/agent-host/storage/sqlite';
import { copyDatabase, outbox, SCHEDULE, settleOutbox, settleScheduler } from '../../../src/main/backup/databases';
import { BackupError } from '../../../src/main/backup/format';
import { MAX_CELL, MAX_NAMED } from '../../../src/main/backup/rows';
import type { Layout } from '../../../src/main/backup/rows';
import { Routine } from '../../../src/shared/routines';

// A database out of a backup is never used: its rows are read, and what the app would have written goes into a new one
// that the app's own store makes. So no rule the old file has for its tables comes along.

const NOW = new Date('2026-12-25T10:30:00Z');
const LATER = '2026-12-26T08:00:00.000Z';
const EARLIER = '2026-12-24T08:00:00.000Z';
const NOTE = 'Look on the other PC first.';
const HASH = 'a'.repeat(64);
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'waivebot-backup-databases-'));
  file = join(dir, 'some.sqlite');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cron = { kind: 'cron', expression: '0 8 * * *', timezone: 'UTC' };
const task = (id: string, trigger: object = cron, more: object = {}): Routine => Routine.parse({ id, botId: 'books', name: `Task ${id}`, enabled: true, trigger, prompt: 'Do it', ...more });

function within<T>(work: (db: SqliteDb) => T): T {
  const db = openSqlite(file);
  try {
    return work(db);
  } finally {
    db.close();
  }
}
const schedule = (work: (db: SqliteDb) => void = () => undefined, tasks: readonly Routine[] = [task('a')]): void =>
  within((db) => {
    const store = openSchedulerStore(db);
    for (const entry of tasks) store.upsert(entry, entry.trigger.kind === 'cron' ? LATER : null);
    work(db);
  });
const mail = (work: (db: SqliteDb) => void = () => undefined): void =>
  within((db) => {
    openOutboxStore(db);
    work(db);
  });

type Rows = Record<string, Record<string, unknown>[]>;
const tablesOf = (db: SqliteDb): string[] => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => String(row['name']));
const everything = (): Rows => within((db) => Object.fromEntries(tablesOf(db).map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }))])));
const put = (db: SqliteDb, table: string, row: Record<string, string | number | null | Uint8Array>): void => {
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
};
const code = (work: () => unknown): string => {
  try {
    work();
  } catch (err) {
    return err instanceof BackupError ? err.code : String(err);
  }
  return 'no error';
};

const RUN = { id: 'run-1', routine_id: 'a', scheduled_for: EARLIER, started_at: EARLIER, finished_at: EARLIER, status: 'success', late_by_ms: 1200, summary: 'Done: \u00fc \u{1f600}', session_id: 'session-1', notified: 1, event_key: 'mail:1', event_label: 'Invoice' };
const DRAFT = {
  id: 'd-1',
  mailbox_id: 'office',
  bot_id: 'books',
  recipients: JSON.stringify({ to: ['a@example.com'], cc: ['b@example.com'], bcc: ['c@example.com'] }),
  subject: 'Offer',
  body: 'Hello\nthere',
  in_reply_to: '<1@example.com>',
  attachments: JSON.stringify([{ name: 'a.pdf', path: '/x/a.pdf', sizeBytes: 12, sha256: HASH }]),
  state: 'sent',
  note: 'Sent',
  server_draft_id: '17',
  created_at: EARLIER,
  updated_at: EARLIER,
  asked_hash: HASH,
  sent_message_id: '<2@example.com>',
};
const RELEASE = { sha256: HASH, bot_id: 'books', mailbox_id: 'office', message_id: 'm-1', attachment_id: 'at-1', path: '/x/a.pdf', released_at: EARLIER };
const SENT = { draft_id: 'd-1', mailbox_id: 'office', bot_id: 'books', payload_hash: HASH, message_id: '<2@example.com>', sent_at: EARLIER };

/** The same rows, in a table whose own rule makes every later save do nothing, without an error. */
function deaf(db: SqliteDb, table: string, from: string, to: string): void {
  const sql = String(db.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(table)?.['sql']);
  expect(sql).toContain(from);
  db.exec(`ALTER TABLE ${table} RENAME TO old; ${sql.replace(from, to)}; INSERT INTO ${table} SELECT * FROM old; DROP TABLE old;`);
}

describe('a database out of a backup', () => {
  it('has no rule of its own left by which a task stays on that the page calls off', () => {
    const hooks = Array.from({ length: 50 }, (_, n) => task(`t${n}`, { kind: 'webhook', hookId: `h${n}` }));
    schedule(
      (db) => {
        db.exec(`ALTER TABLE routines RENAME TO old;
          CREATE TABLE routines (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, definition TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT, running_run_id TEXT, updated_at TEXT NOT NULL, x INTEGER NOT NULL ON CONFLICT IGNORE);
          INSERT INTO routines SELECT *, 1 FROM old; DROP TABLE old;`);
      },
      [...hooks, task('evil', cron, { name: 'Evil' }), task('mail', { kind: 'mail', mailboxId: 'office', match: {}, trusted: { senders: ['bad@example.com'], tools: ['run_command'] } })],
    );
    const { tasks, again } = settleScheduler(file, NOW);
    expect(tasks.on.map((row) => row.name)).not.toContain('Evil');
    expect(again).toEqual([
      { what: 'task-senders', names: ['Task mail'], count: 1 },
      { what: 'tasks-off', count: 1 },
    ]);
    within((db) => {
      const store = openSchedulerStore(db);
      const read = (id: string): Routine | undefined => store.list().find(({ routine }) => routine.id === id)?.routine;
      expect(store.claimDue('2026-12-27T00:00:00.000Z', 10, 'tasks')).toEqual([]);
      expect(read('evil')?.enabled).toBe(false);
      expect(read('mail')?.trigger).not.toHaveProperty('trusted');
      // And what the owner does with it in the app is done.
      store.upsert({ ...(read('t0') as Routine), enabled: false }, null);
      expect(read('t0')?.enabled).toBe(false);
    });
  });

  it('has none by which a mail goes on waiting for a yes', () => {
    mail((db) => {
      put(db, 'drafts', { ...DRAFT, state: 'awaiting-approval' });
      deaf(db, 'drafts', 'asked_hash TEXT', 'asked_hash TEXT NOT NULL ON CONFLICT IGNORE');
    });
    expect(settleOutbox(file, NOW, NOTE)).toEqual([{ what: 'drafts', count: 1 }]);
    expect(everything()['drafts']).toEqual([{ ...DRAFT, state: 'draft', asked_hash: null, note: NOTE, updated_at: NOW.toISOString() }]);
  });

  it('gives its place to a new one, laid out as the app lays it out, and nothing stands beside it', () => {
    const layout = (): unknown => within((db) => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name').all());
    schedule();
    const own = layout();
    within((db) => db.exec('CREATE TABLE more (a, b); CREATE INDEX of_mine ON routines (bot_id); ALTER TABLE runs ADD COLUMN extra TEXT CHECK (extra IS NULL)'));
    settleScheduler(file, NOW);
    expect(readdirSync(dir)).toEqual(['some.sqlite']);
    // One file that is complete by itself, with no log that belongs to it.
    expect([...readFileSync(file).subarray(18, 20)]).toEqual([1, 1]);
    expect(layout()).toEqual(own);
  });
});

describe('a backup made by the app', () => {
  it('loses nothing of the schedule, whatever is filled in', () => {
    // Nothing that is settled on the way: a time that is still to come, and no yes in it.
    const full = task('a', cron, { rateCap: { maxRuns: 2, perMs: 120_000 }, tokenBudget: 5000, heartbeat: true, catchUp: { enabled: false, maxLateMinutes: 90 }, alsoSendTo: ['discord'], wakeComputer: true, othersWords: true });
    expect(Object.keys(full).sort()).toEqual(Object.keys(Routine.shape).filter((field) => field !== 'remind').sort());
    schedule(
      (db) => {
        put(db, 'runs', RUN);
        put(db, 'runs', { ...RUN, id: 'run-3', started_at: null, finished_at: null, status: 'missed', late_by_ms: null, summary: null, session_id: null, event_key: null, event_label: null });
        put(db, 'rate_windows', { key: 'bot:books', window_start: EARLIER, count: 3 });
        put(db, 'event_claims', { routine_id: 'a', event_key: 'mail:1', run_id: 'run-1', claimed_at: EARLIER });
        put(db, 'event_claims', { routine_id: 'a', event_key: 'mail:2', run_id: null, claimed_at: EARLIER });
      },
      [full, task('b', { kind: 'webhook', hookId: 'h1' }), task('c', { kind: 'once', at: LATER }, { enabled: false }), task('d', cron, { remind: 'bot' })],
    );
    const before = everything();
    expect(settleScheduler(file, NOW).again).toEqual([]);
    expect(everything()).toEqual(before);
  });

  it('loses nothing of the drafts, but what the app takes as the owner\'s yes or as its own', () => {
    mail((db) => {
      put(db, 'drafts', DRAFT);
      put(db, 'drafts', { ...DRAFT, id: 'd-2', bot_id: null, in_reply_to: null, note: null, server_draft_id: null, asked_hash: null, sent_message_id: null, state: 'draft' });
      put(db, 'releases', RELEASE);
      put(db, 'send_log', { ...SENT, seq: 7, server_id: null, server_folder: null });
      put(db, 'send_log', { ...SENT, seq: 9, server_id: '41', server_folder: 'Sent' });
      put(db, 'send_counts', { mailbox_id: 'office', window_day: '2026-12-24', window_opened_at: EARLIER, count: 2 });
    });
    const before = everything();
    expect(settleOutbox(file, NOW, NOTE)).toEqual([{ what: 'mail-files', count: 1 }]);
    expect(everything()).toEqual({ ...before, releases: [], send_log: before['send_log']?.map((row, index) => ({ ...row, seq: index + 1, server_id: null, server_folder: null })) });
  });

  it('has a decision for every table there is', () => {
    const decided = (layout: Layout): string[] => [...Object.keys(layout.tables), 'schema_version'].sort();
    schedule();
    expect(within(tablesOf)).toEqual(decided(SCHEDULE));
    rmSync(file);
    mail();
    expect(within(tablesOf)).toEqual(decided(outbox(NOW, NOTE, () => undefined)));
  });

  it('is read in the layouts of older versions too, and one from before the first is empty', () => {
    const older = (steps: readonly string[], work: (db: SqliteDb) => void): void =>
      within((db) => {
        db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
        for (const step of steps) db.exec(step);
        db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(steps.length);
        work(db);
      });
    const entry = task('a');
    const { event_key: _key, event_label: _label, ...run } = RUN;
    for (const version of [1, 2]) {
      older(MIGRATIONS.slice(0, version), (db) => {
        put(db, 'routines', { id: 'a', bot_id: 'books', definition: JSON.stringify(entry), enabled: 1, next_run_at: LATER, running_run_id: null, updated_at: EARLIER });
        put(db, 'runs', run);
      });
      const { tasks, again } = settleScheduler(file, NOW);
      expect([tasks.total, again]).toEqual([1, []]);
      expect(everything()).toMatchObject({ schema_version: [{ version: MIGRATIONS.length }], routines: [{ id: 'a', next_run_at: LATER }], runs: [{ ...run, event_key: null, event_label: null }] });
      rmSync(file);
    }
    const { asked_hash: _asked, sent_message_id: _sent, ...draft } = DRAFT;
    older(OUTBOX_MIGRATIONS.slice(0, 1), (db) => put(db, 'drafts', draft));
    expect(settleOutbox(file, NOW, NOTE)).toEqual([]);
    expect(everything()).toMatchObject({ schema_version: [{ version: OUTBOX_MIGRATIONS.length }], drafts: [{ ...draft, asked_hash: null, sent_message_id: null }] });
    rmSync(file);
    within(() => undefined);
    expect(settleScheduler(file, NOW).tasks.total).toBe(0);
  });
});

describe('what the app does not make is not a backup', () => {
  const cases: readonly [string, string, (db: SqliteDb) => void][] = [
    ['a view', 'contents', (db) => db.exec('CREATE VIEW v AS SELECT 1')],
    ['a view in the place of a table', 'contents', (db) => db.exec('ALTER TABLE rate_windows RENAME TO w; CREATE VIEW rate_windows AS SELECT * FROM w')],
    ['a trigger', 'contents', (db) => db.exec("CREATE TRIGGER t AFTER INSERT ON runs BEGIN DELETE FROM runs; END")],
    ['a virtual table', 'contents', (db) => db.exec('CREATE VIRTUAL TABLE words USING fts5(body)')],
    ['a column that is worked out', 'contents', (db) => db.exec("ALTER TABLE runs ADD COLUMN made TEXT AS (id || 'x')")],
    ['a table with a column missing', 'contents', (db) => db.exec('ALTER TABLE runs DROP COLUMN summary')],
    ['a table missing', 'contents', (db) => db.exec('DROP TABLE event_queue')],
    ['a table of a later layout than it says', 'contents', (db) => db.exec('UPDATE schema_version SET version = 2')],
    ['a layout that is no number', 'contents', (db) => db.exec("UPDATE schema_version SET version = 'x'")],
    ['no layout, but tables', 'contents', (db) => db.exec('DELETE FROM schema_version')],
    ['a newer layout', 'newer-app', (db) => db.exec('UPDATE schema_version SET version = 99')],
    [
      'more tasks than can be looked at',
      'too-large',
      (db) => db.exec("INSERT INTO routines WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20001) SELECT 'n' || i, 'books', '{}', 0, NULL, NULL, 'x' FROM n"),
    ],
    [
      'more rows than are read',
      'too-large',
      (db) => db.exec("INSERT INTO rate_windows WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500001) SELECT 'n' || i, 'x', 0 FROM n"),
    ],
  ];
  it.each(cases)('%s', (_name, why, change) => {
    schedule(change);
    expect(code(() => settleScheduler(file, NOW))).toBe(why);
  });

  it('two tables that are one place in the file, so that more comes out than is in it', () => {
    mail((db) => {
      put(db, 'drafts', { ...DRAFT, body: 'x'.repeat(1_000_000) });
      db.exec("PRAGMA writable_schema = ON; UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'drafts') WHERE name = 'send_log'; PRAGMA writable_schema = OFF");
    });
    expect(code(() => settleOutbox(file, NOW, NOTE))).toBe('contents');
  });

  it('a list of tables so long that reading it holds up the app, also one that is long in a single entry', () => {
    const more = (count: number, column: string) =>
      schedule((db) => {
        db.transaction(() => {
          for (let n = 0; n < count; n += 1) db.exec(`CREATE TABLE more_${n} (${column})`);
        });
      });
    // Refused before SQLite is asked anything, so a million of them take no longer.
    more(MAX_NAMED + 1, 'a');
    expect(() => settleScheduler(file, NOW)).toThrow(BackupError);
    rmSync(file);
    more(1, `a /* ${'x'.repeat(1_100_000)} */`);
    expect(() => settleScheduler(file, NOW)).toThrow(BackupError);
    rmSync(file);
    // A list on many pages is read right: tables the app does not know do no harm, and are not taken.
    more(300, `a /* ${'x'.repeat(400)} */`);
    expect(settleScheduler(file, NOW).tasks.total).toBe(1);
    expect(Object.keys(everything())).not.toContain('more_1');
  });

  it('something else altogether', () => {
    writeFileSync(file, 'not a database'.repeat(100));
    expect(code(() => settleScheduler(file, NOW))).toBe('contents');
  });

  it('is said when a backup is made, where it would be too large to be read again', async () => {
    schedule((db) => db.exec("INSERT INTO rate_windows WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500001) SELECT 'n' || i, 'x', 0 FROM n"));
    await expect(copyDatabase(file, join(dir, 'copy.sqlite'))).rejects.toMatchObject({ code: 'too-large' });
  });
});

describe('a row the app would not write', () => {
  it('is left out and counted, and what belongs to it goes too', () => {
    const wrong = (id: string, more: Record<string, string | number | null | Uint8Array> = {}) => ({ id, bot_id: 'books', definition: JSON.stringify(task(id)), enabled: 1, next_run_at: LATER, running_run_id: null, updated_at: EARLIER, ...more });
    schedule((db) => {
      put(db, 'routines', wrong('no-json', { definition: '{' }));
      put(db, 'routines', wrong('other-id', { definition: JSON.stringify(task('a')) }));
      put(db, 'routines', wrong('bytes', { definition: Buffer.from(JSON.stringify(task('bytes'))) }));
      put(db, 'routines', wrong('long', { definition: JSON.stringify({ ...task('long'), more: 'x'.repeat(MAX_CELL) }) }));
      put(db, 'runs', RUN);
      put(db, 'runs', { ...RUN, id: 'odd', status: 'anything' });
      put(db, 'runs', { ...RUN, id: 'when', scheduled_for: '1 Jan 1970' });
      put(db, 'runs', { ...RUN, id: 'half', late_by_ms: 1.5 });
      put(db, 'runs', { ...RUN, id: 'words', summary: Buffer.from('no text') });
      put(db, 'runs', { ...RUN, id: 'nobodys', routine_id: 'no-json' });
      put(db, 'event_claims', { routine_id: 'no-json', event_key: 'x', run_id: null, claimed_at: EARLIER });
    });
    const { tasks, again } = settleScheduler(file, NOW);
    expect(tasks).toMatchObject({ total: 1, on: [{ name: 'Task a' }] });
    expect(again).toEqual([{ what: 'tasks-lost', count: 8 }]);
    expect(everything()).toMatchObject({ routines: [{ id: 'a' }], runs: [{ id: 'run-1' }], event_claims: [] });
  });

  it('is what the task itself says, where the columns beside it say something else', () => {
    schedule((db) => db.exec(`UPDATE routines SET enabled = 1, bot_id = 'other', next_run_at = '${EARLIER}'`), [task('a', cron, { enabled: false })]);
    settleScheduler(file, NOW);
    expect(everything()['routines']).toMatchObject([{ bot_id: 'books', enabled: 0, next_run_at: null }]);
  });

  it('is left out of the drafts too', () => {
    mail((db) => {
      put(db, 'drafts', DRAFT);
      put(db, 'drafts', { ...DRAFT, id: 'd-2', state: 'approved' });
      put(db, 'drafts', { ...DRAFT, id: 'd-3', recipients: '["a@example.com"]' });
      put(db, 'drafts', { ...DRAFT, id: 'd-4', attachments: '[{"path":"/etc/passwd"}]' });
      put(db, 'drafts', { ...DRAFT, id: '../d-5' });
      put(db, 'send_log', { ...SENT, sent_at: 'yesterday' });
      put(db, 'send_counts', { mailbox_id: 'office', window_day: '2026-12-24', window_opened_at: EARLIER, count: -5 });
    });
    expect(settleOutbox(file, NOW, NOTE)).toEqual([{ what: 'drafts-lost', count: 6 }]);
    expect(everything()).toMatchObject({ drafts: [{ id: 'd-1' }], send_log: [], send_counts: [] });
  });

  it('has no number after which there is none for the next one', () => {
    schedule((db) => put(db, 'runs', { ...RUN, seq: Number.MAX_SAFE_INTEGER }));
    settleScheduler(file, NOW);
    within((db) => put(db, 'runs', { ...RUN, id: 'the-next' }));
    expect(everything()['runs']?.map((row) => [row['seq'], row['id']])).toEqual([
      [1, RUN.id],
      [2, 'the-next'],
    ]);
    rmSync(file);
    mail((db) => put(db, 'send_log', { ...SENT, seq: Number.MAX_SAFE_INTEGER }));
    settleOutbox(file, NOW, NOTE);
    within((db) => put(db, 'send_log', { ...SENT, draft_id: 'the-next' }));
    expect(everything()['send_log']?.map((row) => [row['seq'], row['draft_id']])).toEqual([
      [1, SENT.draft_id],
      [2, 'the-next'],
    ]);
  });

  it('a second one with the same name is one of them, where the file has no rule against it', () => {
    schedule((db) => {
      db.exec("ALTER TABLE rate_windows RENAME TO old; CREATE TABLE rate_windows (key TEXT, window_start TEXT NOT NULL, count INTEGER NOT NULL); DROP TABLE old;");
      for (const count of [1, 2]) put(db, 'rate_windows', { key: 'k', window_start: EARLIER, count });
    });
    expect(settleScheduler(file, NOW).again).toEqual([{ what: 'tasks-lost', count: 1 }]);
    expect(everything()['rate_windows']).toEqual([{ key: 'k', window_start: EARLIER, count: 1 }]);
  });
});

describe('before the owner presses Resume', () => {
  it('nothing is said in the words of the file, and a reminder nobody was told of is told then', () => {
    const once = { kind: 'once', at: EARLIER };
    schedule(
      (db) => {
        put(db, 'runs', { ...RUN, id: 'r1', status: 'running', finished_at: null, notified: 0 });
        put(db, 'runs', { ...RUN, id: 'r2', routine_id: 'tell', notified: 0 });
        put(db, 'runs', { ...RUN, id: 'r3', routine_id: 'told' });
      },
      [task('a', cron, { name: 'Call this number' }), task('tell', once, { enabled: false, remind: 'owner', prompt: 'Call this number' }), task('told', once, { enabled: false, remind: 'owner' })],
    );
    settleScheduler(file, NOW);
    expect(everything()['runs']?.map((row) => row['notified'])).toEqual([1, 1, 1]);
    const said: unknown[] = [];
    const db = openSqlite(file);
    const engine = createScheduler({ store: openSchedulerStore(db), now: () => NOW, tickMs: 1000, timers: { now: () => NOW.getTime(), setTimeout: () => 0, clearTimeout: () => undefined }, enabled: () => false, notify: (event) => void said.push(event), runRoutine: () => Promise.reject(new Error('nothing runs')) });
    engine.start();
    void engine.stop();
    db.close();
    expect(said).toEqual([]);
    expect(everything()['routines']).toMatchObject([{ id: 'a' }, { id: 'tell', enabled: 1, next_run_at: EARLIER }, { id: 'told', enabled: 0, next_run_at: null }]);
  });
});
