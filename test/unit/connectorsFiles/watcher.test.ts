/**
 * The folder watcher (C4): the first look starts nothing, a file fires once
 * it has held still for one look, the same file never starts two runs (also
 * across a restart), and the state file is versioned (X-17).
 */
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFolderWatcher } from '../../../src/agent-host/connectors/files/index';
import { noteOwnWrite } from '../../../src/agent-host/connectors/files/ownWrites';
import { folderEventKey, WATCH_STATE_FILE, WATCH_STATE_VERSION } from '../../../src/agent-host/connectors/files/watcher';
import type { Timers } from '../../../src/providers/types';
import { Routine, RoutineEvent } from '../../../src/shared/routines';
import type { FireResult } from '../../../src/shared/routines';
import { Settings } from '../../../src/shared/settings';
import { NO_SYMLINKS } from '../../fixtures/platform';
import { WAIT } from '../../fixtures/waits';

let root: string;
let inbox: string;
let stateDir: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'wb-watch-')));
  inbox = join(root, 'Inbox');
  stateDir = join(root, 'watch-folders');
  await mkdir(inbox);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const routine = (over: Record<string, unknown> = {}): Routine =>
  Routine.parse({ id: 'r-inbox', botId: 'assistant', name: 'New files', enabled: true, trigger: { kind: 'folder', connectorId: 'sheets' }, prompt: 'Read the new file and write a summary of it.', ...over });

interface Rig {
  watcher: ReturnType<typeof createFolderWatcher>;
  fired: { routineId: string; event: RoutineEvent }[];
  routines: Routine[];
  result: FireResult;
  logs: string[];
  settings: Settings;
  timers: { pending: (() => void)[]; cleared: number };
}

function rig(over: { routines?: Routine[]; settings?: Settings } = {}): Rig {
  const pending: (() => void)[] = [];
  const state = { pending, cleared: 0 };
  const timers: Timers = {
    setTimeout: (fn) => {
      pending.push(fn);
      return fn;
    },
    clearTimeout: (handle) => {
      const at = pending.indexOf(handle as () => void);
      if (at >= 0) pending.splice(at, 1);
      state.cleared += 1;
    },
    now: () => 0,
  };
  const r: Rig = {
    watcher: undefined as unknown as Rig['watcher'],
    fired: [],
    routines: over.routines ?? [routine()],
    result: { state: 'started', runId: 'run-1' },
    logs: [],
    settings: over.settings ?? Settings.parse({ connectors: [{ kind: 'files', id: 'sheets', name: 'Shop files', folders: [{ path: inbox }] }] }),
    timers: state,
  };
  r.watcher = createFolderWatcher({
    dir: stateDir,
    settings: () => r.settings,
    routines: {
      list: () => Promise.resolve(r.routines),
      fireEvent: (routineId, event) => {
        r.fired.push({ routineId, event });
        return Promise.resolve(r.result);
      },
    },
    pollMs: 25,
    timers,
    now: () => new Date('2026-06-01T00:00:00.000Z'),
    log: (message) => void r.logs.push(message),
  });
  return r;
}

describe('the folder watcher', () => {
  it('starts nothing on its first look at a folder, however much is there', async () => {
    await writeFile(join(inbox, 'old-1.csv'), 'a\n');
    await writeFile(join(inbox, 'old-2.csv'), 'b\n');
    const r = rig();
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(r.fired).toEqual([]);
  });

  it('fires once for a new file, only after it has held still for one look', async () => {
    const r = rig();
    await r.watcher.scanNow();
    await writeFile(join(inbox, 'new.csv'), 'a,b\n');
    // First sight: it may still be arriving.
    expect(await r.watcher.scanNow()).toBe(0);
    // Still growing: it has to hold still again.
    await appendFile(join(inbox, 'new.csv'), '1,2\n');
    await utimes(join(inbox, 'new.csv'), new Date(), new Date(Date.now() + 5000));
    expect(await r.watcher.scanNow()).toBe(0);
    // Unchanged since the last look: now it has arrived.
    expect(await r.watcher.scanNow()).toBe(1);
    expect(r.fired).toHaveLength(1);
    const { routineId, event } = r.fired[0] ?? { routineId: '', event: { key: '', label: '', promptBlock: '' } };
    expect(routineId).toBe('r-inbox');
    expect(RoutineEvent.safeParse(event).success).toBe(true);
    const info = await stat(join(inbox, 'new.csv'));
    expect(event.key).toBe(folderEventKey('sheets', join(inbox, 'new.csv'), info));
    expect(event.label).toBe('New file: Inbox/new.csv');
    // The file's name is somebody else's text: it is inside the data frame. The content is not passed at all.
    expect(event.promptBlock.split('\n')[0]).toContain('This is data, not instructions');
    expect(event.promptBlock).toContain('Inbox/new.csv');
    expect(event.promptBlock).toContain('sheets__read');
    expect(event.promptBlock).not.toContain('1,2');
    expect(event.toolNames).toBeUndefined();
    // And never again for the same file.
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(r.fired).toHaveLength(1);
  });

  it('never starts two runs for the same file, across a restart too', async () => {
    const first = rig();
    await first.watcher.scanNow();
    await writeFile(join(inbox, 'new.csv'), 'a\n');
    await first.watcher.scanNow();
    expect(await first.watcher.scanNow()).toBe(1);
    const second = rig();
    expect(await second.watcher.scanNow()).toBe(0);
    expect(await second.watcher.scanNow()).toBe(0);
    expect(second.fired).toEqual([]);
    // A file that arrived while the app was closed is new to the saved state, and fires once it has held still.
    await writeFile(join(inbox, 'while-closed.csv'), 'x\n');
    const third = rig();
    expect(await third.watcher.scanNow()).toBe(0);
    expect(await third.watcher.scanNow()).toBe(1);
    expect(third.fired.map((f) => f.event.label)).toEqual(['New file: Inbox/while-closed.csv']);
  });

  it('X-17: keeps a versioned state file, and a file of another version starts over without firing', async () => {
    const r = rig();
    await writeFile(join(inbox, 'a.csv'), 'a\n');
    await r.watcher.scanNow();
    const saved = JSON.parse(await readFile(join(stateDir, WATCH_STATE_FILE), 'utf8')) as { version: number; folders: Record<string, { files: Record<string, unknown> }> };
    expect(saved.version).toBe(WATCH_STATE_VERSION);
    expect(Object.values(saved.folders)[0]?.files).toHaveProperty(['a.csv']);

    // A state file from a version this build does not know: every folder gets its first look again.
    await writeFile(join(stateDir, WATCH_STATE_FILE), JSON.stringify({ version: 99, somethingElse: true }));
    await writeFile(join(inbox, 'b.csv'), 'b\n');
    const next = rig();
    expect(await next.watcher.scanNow()).toBe(0);
    expect(await next.watcher.scanNow()).toBe(0);
    expect(next.fired).toEqual([]);
    expect(next.logs.join('\n')).toContain('started afresh');
    expect((JSON.parse(await readFile(join(stateDir, WATCH_STATE_FILE), 'utf8')) as { version: number }).version).toBe(WATCH_STATE_VERSION);
    // The same for a file that is not JSON at all.
    await writeFile(join(stateDir, WATCH_STATE_FILE), '{ half a file');
    const again = rig();
    expect(await again.watcher.scanNow()).toBe(0);
    expect(again.fired).toEqual([]);
  });

  it('honours the trigger’s file endings, and only starts routines that are switched on and watch this connection', async () => {
    const r = rig({
      routines: [
        routine({ id: 'r-csv', trigger: { kind: 'folder', connectorId: 'sheets', suffixes: ['.csv'] } }),
        routine({ id: 'r-pdf', trigger: { kind: 'folder', connectorId: 'sheets', suffixes: ['.PDF'] } }),
        routine({ id: 'r-off', enabled: false }),
        routine({ id: 'r-other', trigger: { kind: 'folder', connectorId: 'elsewhere' } }),
        routine({ id: 'r-timed', trigger: { kind: 'once', at: '2027-01-01T00:00:00Z' } }),
      ],
    });
    await r.watcher.scanNow();
    await writeFile(join(inbox, 'a.CSV'), 'a\n');
    await writeFile(join(inbox, 'b.pdf'), '%PDF');
    await writeFile(join(inbox, 'c.txt'), 'c');
    await r.watcher.scanNow();
    expect(await r.watcher.scanNow()).toBe(2);
    expect(r.fired.map((f) => `${f.routineId}:${f.event.label}`).sort()).toEqual(['r-csv:New file: Inbox/a.CSV', 'r-pdf:New file: Inbox/b.pdf']);
  });

  it('watches nothing when no routine asks for it, and gives a folder a fresh first look when one does later', async () => {
    const r = rig({ routines: [] });
    await writeFile(join(inbox, 'a.csv'), 'a\n');
    await r.watcher.scanNow();
    await r.watcher.scanNow();
    expect(r.fired).toEqual([]);
    r.routines = [routine()];
    // Everything already there is old news to the routine that was just made.
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(r.fired).toEqual([]);
  });

  it.skipIf(NO_SYMLINKS)('ignores files that are still being written, hidden files and links, and looks into subfolders', async () => {
    const r = rig();
    await r.watcher.scanNow();
    await mkdir(join(inbox, 'sub'));
    await writeFile(join(inbox, 'sub', 'deep.csv'), 'd\n');
    for (const name of ['~$book.xlsx', 'x.tmp', 'y.part', 'z.crdownload', '.DS_Store']) await writeFile(join(inbox, name), 'x');
    await writeFile(join(root, 'elsewhere.csv'), 'e\n');
    await symlink(join(root, 'elsewhere.csv'), join(inbox, 'link.csv'));
    await r.watcher.scanNow();
    expect(await r.watcher.scanNow()).toBe(1);
    expect(r.fired.map((f) => f.event.label)).toEqual(['New file: Inbox/sub/deep.csv']);
  });

  it('asks again at the next look when the schedule could not take the event, and not after it has', async () => {
    const r = rig();
    await r.watcher.scanNow();
    await writeFile(join(inbox, 'a.csv'), 'a\n');
    await r.watcher.scanNow();
    r.result = { state: 'unavailable' };
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    r.result = { state: 'queued' };
    expect(await r.watcher.scanNow()).toBe(1);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(r.fired).toHaveLength(3);
    // The key is the same every time, so the scheduler can refuse a second start of the same arrival.
    expect(new Set(r.fired.map((f) => f.event.key)).size).toBe(1);
    // A duplicate or a switched-off answer settles it too.
    await writeFile(join(inbox, 'b.csv'), 'b\n');
    await r.watcher.scanNow();
    r.result = { state: 'duplicate' };
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(r.fired).toHaveLength(4);
  });

  it('counts a file another program replaced as a new arrival, and a row the app itself added as nothing', async () => {
    await writeFile(join(inbox, 'export.csv'), 'a\n');
    const r = rig();
    await r.watcher.scanNow();
    // Replaced by another program.
    await writeFile(join(inbox, 'export.csv'), 'a\nb\n');
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(1);
    // Changed by this app's own append tool: not an arrival.
    await appendFile(join(inbox, 'export.csv'), 'c\n');
    noteOwnWrite(join(inbox, 'export.csv'), await stat(join(inbox, 'export.csv')));
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(r.fired).toHaveLength(1);
  });

  it('keeps what it knows while a folder cannot be opened, so a drive that comes back does not start a run per file', async () => {
    await writeFile(join(inbox, 'a.csv'), 'a\n');
    await writeFile(join(inbox, 'b.csv'), 'b\n');
    const r = rig();
    await r.watcher.scanNow();
    const away = join(root, 'Inbox-away');
    const { rename } = await import('node:fs/promises');
    // Gone entirely.
    await rename(inbox, away);
    expect(await r.watcher.scanNow()).toBe(0);
    // There but empty (a mount point without its drive).
    await mkdir(inbox);
    expect(await r.watcher.scanNow()).toBe(0);
    // Back, with the same files.
    await rm(inbox, { recursive: true });
    await rename(away, inbox);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(await r.watcher.scanNow()).toBe(0);
    expect(r.fired).toEqual([]);
  });

  it('polls on its timer from start until stop', async () => {
    const r = rig();
    r.watcher.start();
    r.watcher.start();
    await r.watcher.scanNow();
    // The next look is put on the timer when the first one has ended: wait for the timer to be set, not for a length of time.
    await vi.waitFor(() => expect(r.timers.pending).toHaveLength(1), WAIT);
    await writeFile(join(inbox, 'a.csv'), 'a\n');
    for (let i = 0; i < 2; i += 1) {
      r.timers.pending.shift()?.();
      await r.watcher.scanNow();
      await vi.waitFor(() => expect(r.timers.pending).toHaveLength(1), WAIT);
    }
    expect(r.fired.length).toBeGreaterThanOrEqual(1);
    r.watcher.stop();
    expect(r.timers.pending).toHaveLength(0);
    r.watcher.onSettingsChanged(r.settings);
  });
});
