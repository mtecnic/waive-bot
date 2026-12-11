import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTrash } from '../../src/agent-host/tools/builtin/trash';
import { createRevisionStore, undoTaskId, writeFileAtomic } from '../../src/agent-host/workspace/revisions';
import { heldFileLocks, withFileLock } from '../../src/agent-host/workspace/writeLock';

let base: string;
let root: string;
let state: string;
let clock: number;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-rev-')));
  root = join(base, 'ws');
  state = join(base, 'state');
  await mkdir(root, { recursive: true });
  clock = Date.parse('2026-03-01T10:00:00Z');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** Every call is a later moment, so "newest first" is well defined. */
const tick = (): Date => new Date((clock += 1000));
const storeOf = (options: Parameters<typeof createRevisionStore>[1] = {}) => createRevisionStore(state, { workspaceRoot: root, now: tick, ...options });
const file = (name: string): string => join(root, name);

/** What a write tool does: keep the old state, then change the file. */
async function change(store: ReturnType<typeof storeOf>, name: string, content: string, taskId: string): Promise<void> {
  await store.checkpoint(file(name), taskId);
  await mkdir(join(file(name), '..'), { recursive: true });
  await writeFile(file(name), content);
}

describe('revisions: undo per task (P-203, SEC14)', () => {
  it('records the prior content of every write and lists the changes of a task, newest first', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'a0');
    await change(store, 'a.txt', 'a1', 'task-1');
    await change(store, 'new.txt', 'n1', 'task-1');
    await change(store, 'other.txt', 'o1', 'task-2');
    const changes = await store.list({ taskId: 'task-1' });
    expect(changes.map((c) => [c.path, c.change])).toEqual([
      ['new.txt', 'created'],
      ['a.txt', 'modified'],
    ]);
    expect(changes.every((c) => c.taskId === 'task-1' && typeof c.revId === 'string')).toBe(true);
    expect(await store.list({})).toHaveLength(3);
    expect(await store.list({ limit: 1 })).toHaveLength(1);
    // Kept outside the workspace.
    expect(readdirSync(root).sort()).toEqual(['a.txt', 'new.txt', 'other.txt']);
    expect(existsSync(join(state, 'revisions', 'index.jsonl'))).toBe(true);
  });

  it('undoTask puts every file the task touched back as it was before the task', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'a0');
    await writeFile(file('b.txt'), 'b0');
    await change(store, 'a.txt', 'a1', 'task-1');
    await change(store, 'b.txt', 'b1', 'task-1');
    await change(store, 'a.txt', 'a2', 'task-1');
    await change(store, 'sub/new.txt', 'created by the task', 'task-1');
    // Another task's change is not this task's to undo.
    await change(store, 'c.txt', 'c1', 'task-2');

    // A fresh store object, as the app makes one per request.
    const result = await storeOf().undoTask('task-1');
    expect(result.failed).toEqual([]);
    expect(result.removed).toEqual(['sub/new.txt']);
    // Newest change first.
    expect(result.restored).toEqual(['a.txt', 'b.txt']);
    expect(await readFile(file('a.txt'), 'utf8')).toBe('a0');
    expect(await readFile(file('b.txt'), 'utf8')).toBe('b0');
    expect(existsSync(file('sub/new.txt'))).toBe(false);
    expect(await readFile(file('c.txt'), 'utf8')).toBe('c1');

    // Nothing of the task is left to undo, and asking again changes nothing.
    expect(await store.list({ taskId: 'task-1' })).toEqual([]);
    expect(await storeOf().undoTask('task-1')).toEqual({ restored: [], removed: [], failed: [] });
  });

  it('an undo is itself a new revision, so it can be undone', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'a0');
    await change(store, 'a.txt', 'a1', 'task-1');
    await change(store, 'new.txt', 'n1', 'task-1');
    await store.undoTask('task-1');
    const undoChanges = await store.list({ taskId: undoTaskId('task-1') });
    expect(undoChanges.map((c) => c.path).sort()).toEqual(['a.txt', 'new.txt']);

    // Undoing the undo brings the task's work back.
    const again = await store.undoTask(undoTaskId('task-1'));
    expect(again.failed).toEqual([]);
    expect(await readFile(file('a.txt'), 'utf8')).toBe('a1');
    expect(await readFile(file('new.txt'), 'utf8')).toBe('n1');
  });

  it('restore(revId) puts one file back to that point and records the state it replaced', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'a0');
    await change(store, 'a.txt', 'a1', 'task-1');
    await change(store, 'a.txt', 'a2', 'task-1');
    const [newest, oldest] = await store.list({ taskId: 'task-1' });
    expect(await store.restore(newest?.revId ?? '')).toEqual({ ok: true, path: 'a.txt' });
    expect(await readFile(file('a.txt'), 'utf8')).toBe('a1');
    expect(await store.restore(oldest?.revId ?? '')).toEqual({ ok: true, path: 'a.txt' });
    expect(await readFile(file('a.txt'), 'utf8')).toBe('a0');
    expect((await store.list({ taskId: undoTaskId('task-1') })).length).toBe(2);
    expect(await store.restore('no-such-revision')).toMatchObject({ ok: false });
  });

  it('a delete that went to the trash is undone by putting it back from there', async () => {
    const store = storeOf();
    const trash = createTrash(state, { workspaceRoot: root });
    await writeFile(file('gone.txt'), 'still wanted');
    const entry = await trash.moveToTrash(file('gone.txt'), 'task-1');
    await store.noteDeleted(file('gone.txt'), 'task-1', entry.id);
    expect((await store.list({ taskId: 'task-1' })).map((c) => [c.path, c.change])).toEqual([['gone.txt', 'deleted']]);

    const result = await store.undoTask('task-1');
    expect(result).toEqual({ restored: ['gone.txt'], removed: [], failed: [] });
    expect(await readFile(file('gone.txt'), 'utf8')).toBe('still wanted');
    expect(await trash.list()).toEqual([]);
  });

  it('a file that was edited, deleted and written again in one task still goes back to how it started', async () => {
    const store = storeOf();
    const trash = createTrash(state, { workspaceRoot: root });
    await writeFile(file('a.txt'), 'original');
    await change(store, 'a.txt', 'edited', 'task-1');
    const entry = await trash.moveToTrash(file('a.txt'), 'task-1');
    await store.noteDeleted(file('a.txt'), 'task-1', entry.id);
    await change(store, 'a.txt', 'written again', 'task-1');
    const result = await store.undoTask('task-1');
    expect(result).toEqual({ restored: ['a.txt'], removed: [], failed: [] });
    expect(await readFile(file('a.txt'), 'utf8')).toBe('original');
  });

  it('a deleted file the owner already put back by hand is left alone, counted as done, and not offered again', async () => {
    const store = storeOf();
    const trash = createTrash(state, { workspaceRoot: root });
    await writeFile(file('a.txt'), 'a0');
    await writeFile(file('b.txt'), 'wanted');
    await change(store, 'a.txt', 'a1', 'task-1');
    const entry = await trash.moveToTrash(file('b.txt'), 'task-1');
    await store.noteDeleted(file('b.txt'), 'task-1', entry.id);
    // The owner puts it back from Recently deleted before pressing Undo.
    expect((await trash.restore(entry.id)).ok).toBe(true);

    const result = await store.undoTask('task-1');
    expect(result).toEqual({ restored: ['a.txt'], removed: [], failed: [], alreadyBack: ['b.txt'] });
    // The file the owner restored is still there, untouched. (It used to be removed before the failed put-back.)
    expect(await readFile(file('b.txt'), 'utf8')).toBe('wanted');
    // Nothing is left to undo for this task, so the button has nothing to show.
    expect(await store.list({ taskId: 'task-1' })).toEqual([]);
  });

  it('a deleted file that is neither in Recently deleted nor in place says so, and what is at the place is not touched', async () => {
    const store = storeOf();
    const trash = createTrash(state, { workspaceRoot: root });
    await writeFile(file('b.txt'), 'wanted');
    const entry = await trash.moveToTrash(file('b.txt'), 'task-1');
    await store.noteDeleted(file('b.txt'), 'task-1', entry.id);
    // Cleared out of Recently deleted for good.
    expect(await trash.purge(-1)).toBe(1);
    expect(await store.undoTask('task-1')).toEqual({ restored: [], removed: [], failed: ['b.txt'], reasons: { 'b.txt': 'it is no longer in Recently deleted' } });
  });

  it('a file that cannot be put back is reported as failed, and the others are still undone', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'a0');
    await writeFile(file('b.txt'), 'b0');
    await change(store, 'a.txt', 'a1', 'task-1');
    await change(store, 'b.txt', 'b1', 'task-1');
    // Somebody replaced b.txt with a folder since.
    await rm(file('b.txt'));
    await mkdir(file('b.txt'));
    const result = await store.undoTask('task-1');
    expect(result).toEqual({ restored: ['a.txt'], removed: [], failed: ['b.txt'], reasons: { 'b.txt': 'a folder is at that place now' } });
    expect(await readFile(file('a.txt'), 'utf8')).toBe('a0');
    // What failed is still listed, so it can be tried again.
    expect((await store.list({ taskId: 'task-1' })).map((c) => c.path)).toEqual(['b.txt']);
  });

  it('keeps the file mode, so a script that was runnable is runnable after an undo', async () => {
    if (process.platform === 'win32') return;
    const store = storeOf();
    await writeFile(file('run.sh'), '#!/bin/sh\necho 1\n');
    await chmod(file('run.sh'), 0o755);
    await change(store, 'run.sh', 'broken', 'task-1');
    await chmod(file('run.sh'), 0o644);
    await store.undoTask('task-1');
    expect(statSync(file('run.sh')).mode & 0o777).toBe(0o755);
  });

  it('refuses to checkpoint what it cannot keep, so the caller does not go on to change it', async () => {
    const store = storeOf({ maxFileBytes: 10 });
    await writeFile(file('big.txt'), 'x'.repeat(11));
    await expect(store.checkpoint(file('big.txt'), 't')).rejects.toThrow(/too large/);
    await mkdir(file('dir'));
    await expect(store.checkpoint(file('dir'), 't')).rejects.toThrow();
    expect(await store.list({})).toEqual([]);
  });
});

describe('revisions: no Git needed (X-23)', () => {
  it('undo works in a folder that is not a repository, with no git on the machine', async () => {
    // Not a repository: there is no .git here or in any folder above the workspace that this test made.
    expect(existsSync(join(root, '.git'))).toBe(false);
    // And nothing can be started: a store that reached for git would have nothing to reach with.
    const savedPath = process.env['PATH'];
    process.env['PATH'] = join(base, 'empty-bin');
    try {
      const store = storeOf();
      await writeFile(file('prices.csv'), 'item,price\ntea,3\n');
      await change(store, 'prices.csv', 'item,price\ntea,300\n', 'task-1');
      await change(store, 'report.md', '# Report', 'task-1');
      const result = await store.undoTask('task-1');
      expect(result).toEqual({ restored: ['prices.csv'], removed: ['report.md'], failed: [] });
      expect(await readFile(file('prices.csv'), 'utf8')).toBe('item,price\ntea,3\n');
    } finally {
      process.env['PATH'] = savedPath;
    }
    expect(existsSync(join(root, '.git'))).toBe(false);
  });

  it('the store starts no process at all: its source imports nothing that could', () => {
    for (const source of ['src/agent-host/workspace/revisions.ts', 'src/agent-host/tools/builtin/trash.ts', 'src/agent-host/workspace/writeLock.ts']) {
      const code = readFileSync(join(__dirname, '..', '..', source), 'utf8');
      expect(code, source).not.toMatch(/child_process|execFile|spawn\(/);
    }
  });
});

describe('revisions: bounded by size and age', () => {
  it('drops the oldest records once the kept contents pass the size bound', async () => {
    const store = storeOf({ maxBytes: 250 });
    for (let i = 0; i < 5; i += 1) {
      await writeFile(file('a.txt'), `${i}`.repeat(100));
      await store.checkpoint(file('a.txt'), `task-${i}`);
    }
    expect(await store.prune()).toBe(3);
    const left = await store.list({});
    expect(left.map((c) => c.taskId)).toEqual(['task-4', 'task-3']);
    // The contents of the dropped records are gone from disk too.
    expect(readdirSync(join(state, 'revisions', 'blobs'))).toHaveLength(2);
  });

  it('drops records older than the age bound', async () => {
    const store = storeOf({ maxAgeMs: 10_000 });
    await writeFile(file('a.txt'), 'old');
    await store.checkpoint(file('a.txt'), 'old-task');
    clock += 60_000;
    await writeFile(file('a.txt'), 'new');
    await store.checkpoint(file('a.txt'), 'new-task');
    await store.prune();
    expect((await store.list({})).map((c) => c.taskId)).toEqual(['new-task']);
  });

  it('stores identical content once', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'same');
    await store.checkpoint(file('a.txt'), 't1');
    await store.checkpoint(file('a.txt'), 't2');
    await writeFile(file('b.txt'), 'same');
    await store.checkpoint(file('b.txt'), 't3');
    expect(readdirSync(join(state, 'revisions', 'blobs'))).toHaveLength(1);
  });

  it('a torn last line of the index does not lose the records before it', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'a0');
    await change(store, 'a.txt', 'a1', 'task-1');
    const index = join(state, 'revisions', 'index.jsonl');
    await writeFile(index, `${readFileSync(index, 'utf8')}{"id":"torn","taskId":"task-1","abs":`);
    expect(await storeOf().list({ taskId: 'task-1' })).toHaveLength(1);
    expect((await storeOf().undoTask('task-1')).restored).toEqual(['a.txt']);
  });
});

describe('withFileLock (P-189)', () => {
  it('serialises writers of one file through the whole operation, in the order they asked', async () => {
    const log: string[] = [];
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const writer = (name: string, ms: number) =>
      withFileLock('/x/one.txt', async () => {
        log.push(`${name} start`);
        await sleep(ms);
        log.push(`${name} end`);
        return name;
      });
    const other = withFileLock('/x/two.txt', async () => {
      log.push('other start');
      await sleep(5);
      log.push('other end');
    });
    const results = await Promise.all([writer('a', 30), writer('b', 1), writer('c', 1), other]);
    expect(results.slice(0, 3)).toEqual(['a', 'b', 'c']);
    // Never interleaved on one file, while another file ran alongside.
    expect(log.filter((line) => !line.startsWith('other'))).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
    expect(log.indexOf('other end')).toBeLessThan(log.indexOf('a end'));
  });

  it('a writer that throws releases the lock and does not fail the next', async () => {
    const failed = withFileLock('/x/f.txt', () => Promise.reject(new Error('boom')));
    const next = withFileLock('/x/f.txt', () => Promise.resolve('ok'));
    await expect(failed).rejects.toThrow('boom');
    expect(await next).toBe('ok');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heldFileLocks()).toBe(0);
  });

  it('parallel checkpoints of one file each record a state that was really on disk', async () => {
    const store = storeOf();
    await writeFile(file('a.txt'), 'v0');
    // Ten writers race. Each holds the file's lock across "keep the old state" and "write the new one".
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        withFileLock(file('a.txt'), async () => {
          await store.checkpoint(file('a.txt'), 'task-1');
          await writeFileAtomic(file('a.txt'), `v${i + 1}`);
        }),
      ),
    );
    expect(await store.list({ taskId: 'task-1' })).toHaveLength(10);
    // The first record is the state before the task, whichever writer won.
    await store.undoTask('task-1');
    expect(await readFile(file('a.txt'), 'utf8')).toBe('v0');
  });
});
