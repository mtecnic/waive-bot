import { describe, expect, it } from 'vitest';
import { createReadTracker } from '../../src/agent-host/loop/readTracker';

function setup(): { disk: Map<string, string>; hashed: string[]; tracker: ReturnType<typeof createReadTracker>; read: (abs: string, id: string, range?: { startLine?: number; endLine?: number }) => void } {
  const disk = new Map<string, string>();
  const hashed: string[] = [];
  const tracker = createReadTracker({
    hashFile: (abs) => {
      hashed.push(abs);
      const content = disk.get(abs);
      return Promise.resolve(content === undefined ? null : `h:${content}`);
    },
  });
  return {
    disk,
    hashed,
    tracker,
    read: (abs, id, range = {}) => tracker.afterRead(abs, range, `h:${disk.get(abs) ?? ''}`, id),
  };
}

const A = '/ws/notes/a.md';
const B = '/ws/notes/b.md';

describe('read tracker: repeated reads (P-148)', () => {
  it('skips an unchanged read still in view once, after hashing the file again; asked again, it runs', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    expect(await t.tracker.beforeRead(A, {})).toEqual({ skip: false });
    t.read(A, 'm1');
    t.hashed.length = 0;
    const second = await t.tracker.beforeRead(A, {});
    expect(second.skip).toBe(true);
    expect(second.text).toMatch(/^NOT DONE: this file has not changed since you read it/);
    expect(second.text).toContain('still in your context');
    // "Unchanged" was checked, never assumed.
    expect(t.hashed).toEqual([A]);
    // Skipped once only.
    expect(await t.tracker.beforeRead(A, {})).toEqual({ skip: false });
    t.read(A, 'm2');
    expect((await t.tracker.beforeRead(A, {})).skip).toBe(true);
  });

  it('runs the read when the file changed on disk, however recently it was read', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.read(A, 'm1');
    t.disk.set(A, 'two');
    expect(await t.tracker.beforeRead(A, {})).toEqual({ skip: false });
  });

  it('counts overlapping line ranges of one file as repeats', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.read(A, 'm1', { startLine: 1, endLine: 100 });
    // A range inside the copy in view: an exact-match check would have missed it.
    expect((await t.tracker.beforeRead(A, { startLine: 20, endLine: 60 })).skip).toBe(true);
    expect((await t.tracker.beforeRead(A, { startLine: 1, endLine: 100 })).skip).toBe(true);
    // A range that reaches past what is in view has something new in it.
    expect((await t.tracker.beforeRead(A, { startLine: 90, endLine: 140 })).skip).toBe(false);
    expect((await t.tracker.beforeRead(A, {})).skip).toBe(false);
    // Two partial reads that together cover a range count as covering it.
    t.read(A, 'm2', { startLine: 101, endLine: 200 });
    expect((await t.tracker.beforeRead(A, { startLine: 90, endLine: 140 })).skip).toBe(true);
    // A whole-file read covers every range.
    t.read(B, 'm3');
    t.disk.set(B, '');
    t.read(B, 'm4');
    expect((await t.tracker.beforeRead(B, { startLine: 5, endLine: 9 })).skip).toBe(true);
    expect((await t.tracker.beforeRead(B, { startLine: 500 })).skip).toBe(true);
  });

  it('treats line numbers that are not line numbers as not given', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.read(A, 'm1', { startLine: 0, endLine: -3 });
    expect((await t.tracker.beforeRead(A, {})).skip).toBe(true);
    t.read(A, 'm2', { startLine: 50, endLine: 10 });
    expect((await t.tracker.beforeRead(A, { startLine: 10, endLine: 50 })).skip).toBe(true);
  });

  it('runs a read whose earlier copy was removed from view', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.read(A, 'm1');
    t.tracker.markEvicted('m1');
    expect(await t.tracker.beforeRead(A, {})).toEqual({ skip: false });
    // The other file's copy is untouched.
    t.disk.set(B, 'bee');
    t.read(B, 'm2');
    t.tracker.markEvicted('m1');
    expect((await t.tracker.beforeRead(B, {})).skip).toBe(true);
  });

  it('keeps files apart', async () => {
    const t = setup();
    t.disk.set(A, 'same');
    t.disk.set(B, 'same');
    t.read(A, 'm1');
    expect((await t.tracker.beforeRead(B, {})).skip).toBe(false);
  });
});

describe('read tracker: writes and stale reads (P-134, P-198)', () => {
  it('a write makes only that file out of date', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.disk.set(B, 'bee');
    t.read(A, 'm1');
    t.read(B, 'm2');
    t.disk.set(A, 'one, edited');
    t.tracker.onWrite(A);
    expect(await t.tracker.beforeRead(A, {})).toEqual({ skip: false });
    expect((await t.tracker.beforeRead(B, {})).skip).toBe(true);
  });

  it('reports a file that changed on disk since it was read, with the hash it had then', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    // Never read: there is nothing to rely on.
    expect(await t.tracker.staleSince(A)).toBe(true);
    expect(t.tracker.hashAtRead(A)).toBeUndefined();
    t.read(A, 'm1');
    expect(t.tracker.hashAtRead(A)).toBe('h:one');
    expect(await t.tracker.staleSince(A)).toBe(false);
    // Somebody else changes it.
    t.disk.set(A, 'changed by the user');
    expect(await t.tracker.staleSince(A)).toBe(true);
    expect(t.tracker.hashAtRead(A)).toBe('h:one');
    // Read again: fresh.
    t.read(A, 'm2');
    expect(await t.tracker.staleSince(A)).toBe(false);
    // Deleted: stale.
    t.disk.delete(A);
    expect(await t.tracker.staleSince(A)).toBe(true);
  });

  it("does not make a bot re-read its own write, and still notices a later change by someone else", async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.read(A, 'm1');
    t.disk.set(A, 'written by the bot');
    t.tracker.onWrite(A);
    expect(await t.tracker.staleSince(A)).toBe(false);
    expect(t.tracker.hashAtRead(A)).toBe('h:written by the bot');
    t.disk.set(A, 'then changed by the user');
    expect(await t.tracker.staleSince(A)).toBe(true);
    // A file the bot created without reading it first is known the same way.
    t.disk.set(B, 'new file');
    t.tracker.onWrite(B);
    expect(await t.tracker.staleSince(B)).toBe(false);
  });

  it('takes the hash the tool gives for its own write and does not read the disk back, so a change that lands right after is still somebody else\'s', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.read(A, 'm1');
    // The bot writes, and before anything else can run the owner saves the file from their editor.
    t.disk.set(A, 'saved by the owner a moment later');
    t.tracker.onWrite(A, 'h:written by the bot');
    expect(t.tracker.hashAtRead(A)).toBe('h:written by the bot');
    expect(await t.tracker.staleSince(A)).toBe(true);
    // The copy read before the write answers nothing any more: a read runs.
    expect(await t.tracker.beforeRead(A, {})).toEqual({ skip: false });
    // And with nothing in between, the bot's own write is not stale.
    t.disk.set(B, 'bee');
    t.tracker.onWrite(B, 'h:bee');
    expect(await t.tracker.staleSince(B)).toBe(false);
  });

  it('an unreadable file is never treated as unchanged', async () => {
    const tracker = createReadTracker({ hashFile: () => Promise.reject(new Error('EACCES')) });
    tracker.afterRead(A, {}, 'h:one', 'm1');
    expect(await tracker.beforeRead(A, {})).toEqual({ skip: false });
    tracker.afterRead(A, {}, 'h:one', 'm2');
    expect(await tracker.staleSince(A)).toBe(true);
  });
});

describe('read tracker: placeholders (P-251)', () => {
  it('says how to get the content back and whether the file changed; never "read it again" for an unchanged file', async () => {
    const t = setup();
    t.disk.set(A, 'one');
    t.read(A, 'm1', { startLine: 10, endLine: 40 });
    t.tracker.markEvicted('m1');
    const unchanged = await t.tracker.placeholder('m1');
    expect(unchanged).toContain(`${A} lines 10 to 40`);
    expect(unchanged).toContain('has not changed since');
    expect(unchanged).not.toMatch(/read it again before/i);

    t.disk.set(A, 'two');
    const changed = await t.tracker.placeholder('m1');
    expect(changed).toContain('has CHANGED since');
    expect(changed).toContain('read it again before relying');

    t.disk.delete(A);
    expect(await t.tracker.placeholder('m1')).toContain('can no longer be read');
    // A read it never recorded: nothing to say, so the caller keeps the wording it has.
    expect(await t.tracker.placeholder('unknown-message')).toBe('');
  });
});
