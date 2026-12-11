import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTrash, inspectPath, isTrashPath, LINK_RESTORED_AS_COPY, TrashError } from '../../src/agent-host/tools/builtin/trash';
import { NO_SYMLINKS } from '../fixtures/platform';

let base: string;
let root: string;
let state: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-trash-')));
  root = join(base, 'ws');
  state = join(base, 'state');
  await mkdir(join(root, 'notes'), { recursive: true });
  await writeFile(join(root, 'notes', 'a.md'), 'alpha');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const trashOf = (options: Parameters<typeof createTrash>[1] = {}) => createTrash(state, { workspaceRoot: root, ...options });

describe('trash (P-200)', () => {
  it('moves a file out of the workspace into the state folder, lists it and puts it back', async () => {
    const trash = trashOf();
    const entry = await trash.moveToTrash(join(root, 'notes', 'a.md'), 'task-1');
    expect(entry).toMatchObject({ path: 'notes/a.md', bytes: 5, taskId: 'task-1' });
    expect(existsSync(join(root, 'notes', 'a.md'))).toBe(false);
    // Nothing is left in the workspace: the trash lives outside it.
    expect(readdirSync(root)).toEqual(['notes']);
    expect(readFileSync(join(state, 'trash', entry.id, 'item'), 'utf8')).toBe('alpha');
    expect(await trash.list()).toEqual([entry]);

    // A store made later for the same folder sees the same entries: nothing is held in memory.
    const restored = await trashOf().restore(entry.id);
    expect(restored).toEqual({ ok: true, path: 'notes/a.md' });
    expect(await readFile(join(root, 'notes', 'a.md'), 'utf8')).toBe('alpha');
    expect(await trash.list()).toEqual([]);
  });

  it('moves a folder whole and restores it whole, counting what it held', async () => {
    await mkdir(join(root, 'proj', 'src'), { recursive: true });
    await writeFile(join(root, 'proj', 'src', 'x.txt'), '12345');
    await writeFile(join(root, 'proj', 'readme.md'), '123');
    const trash = trashOf();
    const entry = await trash.moveToTrash(join(root, 'proj'), 't');
    expect(entry.bytes).toBe(8);
    expect(existsSync(join(root, 'proj'))).toBe(false);
    expect((await trash.restore(entry.id)).ok).toBe(true);
    expect(await readFile(join(root, 'proj', 'src', 'x.txt'), 'utf8')).toBe('12345');
  });

  it('restore refuses to overwrite something that now exists there, and keeps the entry', async () => {
    const trash = trashOf();
    const entry = await trash.moveToTrash(join(root, 'notes', 'a.md'), 't');
    await writeFile(join(root, 'notes', 'a.md'), 'newer');
    const result = await trash.restore(entry.id);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Something else is at that place now/);
    expect(await readFile(join(root, 'notes', 'a.md'), 'utf8')).toBe('newer');
    expect((await trash.list()).map((e) => e.id)).toEqual([entry.id]);
    // Once the place is free it goes back.
    await rm(join(root, 'notes', 'a.md'));
    expect((await trash.restore(entry.id)).ok).toBe(true);
    expect(await readFile(join(root, 'notes', 'a.md'), 'utf8')).toBe('alpha');
  });

  it('restore recreates a parent folder that has gone meanwhile', async () => {
    const trash = trashOf();
    const entry = await trash.moveToTrash(join(root, 'notes', 'a.md'), 't');
    await rm(join(root, 'notes'), { recursive: true });
    expect((await trash.restore(entry.id)).ok).toBe(true);
    expect(await readFile(join(root, 'notes', 'a.md'), 'utf8')).toBe('alpha');
  });

  it('writes the manifest before the rename, so a crash right after the move leaves a restorable entry', async () => {
    let manifestAtMove: unknown = null;
    const crashing = trashOf({
      rename: async (from, to) => {
        // What is on disk at the moment of the move: the manifest must already be there.
        const id = readdirSync(join(state, 'trash'))[0] ?? '';
        manifestAtMove = JSON.parse(readFileSync(join(state, 'trash', id, 'manifest.json'), 'utf8'));
        await rename(from, to);
        // The app stops here: the manifest is never updated with sizes.
        throw Object.assign(new Error('power cut'), { code: 'EIO' });
      },
    });
    await expect(crashing.moveToTrash(join(root, 'notes', 'a.md'), 'task-9')).rejects.toBeInstanceOf(TrashError);
    expect(manifestAtMove).toMatchObject({ original: join(root, 'notes', 'a.md'), path: 'notes/a.md', pending: true, taskId: 'task-9' });
    expect(existsSync(join(root, 'notes', 'a.md'))).toBe(false);

    // After the restart: the entry is listed with its real size and can be put back.
    const after = trashOf();
    const listed = await after.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ path: 'notes/a.md', bytes: 5, taskId: 'task-9' });
    expect((await after.restore(listed[0]?.id ?? '')).ok).toBe(true);
    expect(await readFile(join(root, 'notes', 'a.md'), 'utf8')).toBe('alpha');
  });

  it('a crash before the move leaves the original in place and no entry', async () => {
    const failing = trashOf({
      rename: () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })),
    });
    const err = await failing.moveToTrash(join(root, 'notes', 'a.md'), 't').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrashError);
    expect((err as TrashError).trashFailed).toBe(true);
    expect(await readFile(join(root, 'notes', 'a.md'), 'utf8')).toBe('alpha');
    expect(await trashOf().list()).toEqual([]);
    expect(readdirSync(join(state, 'trash'))).toEqual([]);
  });

  it('a move between drives falls back to copy then delete, for files and folders', async () => {
    const crossDevice = { rename: () => Promise.reject(Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })) };
    await mkdir(join(root, 'proj', 'deep'), { recursive: true });
    await writeFile(join(root, 'proj', 'deep', 'x.txt'), 'xx');
    const trash = trashOf(crossDevice);
    const file = await trash.moveToTrash(join(root, 'notes', 'a.md'), 't');
    const folder = await trash.moveToTrash(join(root, 'proj'), 't');
    expect(existsSync(join(root, 'notes', 'a.md'))).toBe(false);
    expect(existsSync(join(root, 'proj'))).toBe(false);
    expect(readFileSync(join(state, 'trash', file.id, 'item'), 'utf8')).toBe('alpha');
    expect(readFileSync(join(state, 'trash', folder.id, 'item', 'deep', 'x.txt'), 'utf8')).toBe('xx');
    // And back again the same way.
    expect((await trash.restore(file.id)).ok).toBe(true);
    expect((await trash.restore(folder.id)).ok).toBe(true);
    expect(await readFile(join(root, 'proj', 'deep', 'x.txt'), 'utf8')).toBe('xx');
    expect(await trash.list()).toEqual([]);
  });

  it('purge removes only entries older than the age given', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const trash = trashOf({ now: () => now });
    await writeFile(join(root, 'old.txt'), 'old');
    const old = await trash.moveToTrash(join(root, 'old.txt'), 't');
    now = new Date('2026-01-20T00:00:00Z');
    const recent = await trash.moveToTrash(join(root, 'notes', 'a.md'), 't');
    now = new Date('2026-02-05T00:00:00Z');
    expect(await trash.purge(30 * 24 * 3600 * 1000)).toBe(1);
    expect((await trash.list()).map((e) => e.id)).toEqual([recent.id]);
    expect(existsSync(join(state, 'trash', old.id))).toBe(false);
  });

  it('an id of any other shape names nothing: no path can be reached through it', async () => {
    const trash = trashOf();
    await trash.moveToTrash(join(root, 'notes', 'a.md'), 't');
    for (const id of ['../../ws', '..', '', 'x/../y', '20260101-000000-zzzzzzzz']) {
      expect(await trash.restore(id)).toEqual({ ok: false, error: 'This item is no longer in Recently deleted.' });
    }
    expect(isTrashPath(state, join(state, 'trash'))).toBe(true);
    expect(isTrashPath(state, join(state, 'trash', 'x', 'item'))).toBe(true);
    expect(isTrashPath(state, join(state, 'trash2'))).toBe(false);
  });
});

describe('trash: links (P-201)', () => {
  it.skipIf(NO_SYMLINKS)('deleting a link to a folder removes the link and never the folder it points to', async () => {
    await mkdir(join(root, 'linked', 'real'), { recursive: true });
    await writeFile(join(root, 'linked', 'real', 'a.md'), 'kept');
    await symlink(join(root, 'linked', 'real'), join(root, 'linked', 'shortcut'), 'dir');
    expect(await inspectPath(join(root, 'linked', 'shortcut'))).toMatchObject({ kind: 'link', fileCount: 1, totalBytes: 0 });

    const trash = trashOf();
    const entry = await trash.moveToTrash(join(root, 'linked', 'shortcut'), 't');
    expect(existsSync(join(root, 'linked', 'shortcut'))).toBe(false);
    expect(await readFile(join(root, 'linked', 'real', 'a.md'), 'utf8')).toBe('kept');
    // What sits in the trash is the link itself.
    expect(lstatSync(join(state, 'trash', entry.id, 'item')).isSymbolicLink()).toBe(true);
    expect((await trash.restore(entry.id)).ok).toBe(true);
    expect(lstatSync(join(root, 'linked', 'shortcut')).isSymbolicLink()).toBe(true);
  });

  it.skipIf(NO_SYMLINKS)('the same holds when the move has to copy: the target is neither copied nor emptied', async () => {
    await mkdir(join(base, 'elsewhere'), { recursive: true });
    await writeFile(join(base, 'elsewhere', 'precious.txt'), 'precious');
    await symlink(join(base, 'elsewhere'), join(root, 'out'), 'dir');
    const trash = trashOf({ rename: () => Promise.reject(Object.assign(new Error('x'), { code: 'EXDEV' })) });
    const entry = await trash.moveToTrash(join(root, 'out'), 't');
    expect(existsSync(join(root, 'out'))).toBe(false);
    expect(await readFile(join(base, 'elsewhere', 'precious.txt'), 'utf8')).toBe('precious');
    expect(lstatSync(join(state, 'trash', entry.id, 'item')).isSymbolicLink()).toBe(true);
  });

  it.skipIf(NO_SYMLINKS)('a folder holding a link is moved with the link as a link; counting never follows it', async () => {
    await mkdir(join(base, 'elsewhere'), { recursive: true });
    await writeFile(join(base, 'elsewhere', 'big.bin'), 'x'.repeat(1000));
    await mkdir(join(root, 'proj'));
    await writeFile(join(root, 'proj', 'a.txt'), 'aa');
    await symlink(join(base, 'elsewhere'), join(root, 'proj', 'out'), 'dir');
    expect(await inspectPath(join(root, 'proj'))).toMatchObject({ kind: 'directory', fileCount: 2, totalBytes: 2 });
    const trash = trashOf({ rename: () => Promise.reject(Object.assign(new Error('x'), { code: 'EXDEV' })) });
    await trash.moveToTrash(join(root, 'proj'), 't');
    expect(await readFile(join(base, 'elsewhere', 'big.bin'), 'utf8')).toHaveLength(1000);
  });

  // Windows without the right to make links to files, played here: the rename says "another drive" and the link is refused.
  const otherDrive = (): Promise<never> => Promise.reject(Object.assign(new Error('x'), { code: 'EXDEV' }));
  const linkRefused = (): Promise<never> => Promise.reject(Object.assign(new Error('a required privilege is not held by the client'), { code: 'EPERM' }));
  /** What the owner's "put back" passes: only a file inside the bot's folder (the real one also knows the protected places in it). */
  const insideFolder = async (real: string): Promise<boolean> => real.startsWith(join(root, sep));

  it.skipIf(NO_SYMLINKS)('a link to a file that cannot be made again comes back as a copy of that file, and the result says so', async () => {
    await writeFile(join(root, 'notes', 'real.md'), 'the real text');
    for (const target of [join(root, 'notes', 'real.md'), 'real.md']) {
      await symlink(target, join(root, 'notes', 'shortcut.md'), 'file');
      const entry = await trashOf().moveToTrash(join(root, 'notes', 'shortcut.md'), 't');
      expect(lstatSync(join(state, 'trash', entry.id, 'item')).isSymbolicLink()).toBe(true);

      const result = await trashOf({ rename: otherDrive, symlink: linkRefused, mayCopy: insideFolder }).restore(entry.id);
      expect(result, target).toEqual({ ok: true, path: 'notes/shortcut.md', note: LINK_RESTORED_AS_COPY });
      // An ordinary file with the content of the file the link pointed to; the entry has left the trash.
      expect(lstatSync(join(root, 'notes', 'shortcut.md')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(root, 'notes', 'shortcut.md'), 'utf8')).toBe('the real text');
      expect(readFileSync(join(root, 'notes', 'real.md'), 'utf8')).toBe('the real text');
      expect(existsSync(join(state, 'trash', entry.id))).toBe(false);
      await rm(join(root, 'notes', 'shortcut.md'));
    }
    expect(LINK_RESTORED_AS_COPY).toContain('a copy of that file was put back');
  });

  it.skipIf(NO_SYMLINKS)('a link that leads out of the bot\'s folder is never turned into a copy: it stays in Recently deleted', async () => {
    await mkdir(join(base, 'elsewhere'), { recursive: true });
    await writeFile(join(base, 'elsewhere', 'private.txt'), 'not the bot\'s to read');
    await symlink(join(base, 'elsewhere', 'private.txt'), join(root, 'peek.txt'), 'file');
    const entry = await trashOf().moveToTrash(join(root, 'peek.txt'), 't');
    const result = await trashOf({ rename: otherDrive, symlink: linkRefused, mayCopy: insideFolder }).restore(entry.id);
    expect(result).toEqual({ ok: false, path: 'peek.txt', error: 'It could not be put back (EPERM). It is still in Recently deleted.' });
    expect(existsSync(join(root, 'peek.txt'))).toBe(false);
    expect(lstatSync(join(state, 'trash', entry.id, 'item')).isSymbolicLink()).toBe(true);
    // Where links may be made, it comes back as the link it was.
    expect(await trashOf({ rename: otherDrive }).restore(entry.id)).toEqual({ ok: true, path: 'peek.txt' });
    expect(lstatSync(join(root, 'peek.txt')).isSymbolicLink()).toBe(true);
  });

  it.skipIf(NO_SYMLINKS)('the caller\'s own check decides, by the real path of the file; a missing file, a folder and any other refusal are not copied', async () => {
    await mkdir(join(root, 'secrets'));
    await writeFile(join(root, 'secrets', 'key.txt'), 'protected inside the folder');
    await writeFile(join(root, 'notes', 'real.md'), 'fine');
    await symlink(join(root, 'secrets', 'key.txt'), join(root, 'a.txt'), 'file');
    await symlink(join(root, 'notes', 'real.md'), join(root, 'b.txt'), 'file');
    await symlink(join(root, 'notes', 'gone.md'), join(root, 'c.txt'), 'file');
    await symlink(join(root, 'notes'), join(root, 'd'), 'dir');
    const ids: Record<string, string> = {};
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd']) ids[name] = (await trashOf().moveToTrash(join(root, name), 't')).id;

    const asked: string[] = [];
    const guarded = trashOf({
      rename: otherDrive,
      symlink: linkRefused,
      mayCopy: async (real) => {
        asked.push(real);
        return !real.startsWith(join(root, 'secrets'));
      },
    });
    expect(await guarded.restore(ids['a.txt'] ?? '')).toMatchObject({ ok: false });
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
    expect(await guarded.restore(ids['b.txt'] ?? '')).toMatchObject({ ok: true, note: LINK_RESTORED_AS_COPY });
    expect(asked).toEqual([join(root, 'secrets', 'key.txt'), join(root, 'notes', 'real.md')]);
    // The file the link named is gone; a link to a folder is not something a copy can stand in for.
    expect(await guarded.restore(ids['c.txt'] ?? '')).toMatchObject({ ok: false });
    expect(await guarded.restore(ids['d'] ?? '')).toMatchObject({ ok: false });
    expect(existsSync(join(root, 'd'))).toBe(false);
    // A refusal that is not about the right to make links is passed on as it is.
    const full = trashOf({ rename: otherDrive, symlink: () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOSPC' })) });
    expect(await full.restore(ids['a.txt'] ?? '')).toEqual({ ok: false, path: 'a.txt', error: 'It could not be put back (ENOSPC). It is still in Recently deleted.' });
    expect((await trashOf().list()).map((entry) => entry.path).sort()).toEqual(['a.txt', 'c.txt', 'd']);
  });

  it.skipIf(NO_SYMLINKS)('without a caller that vouches for the file nothing is copied, not even a file inside the folder (the undo of a task)', async () => {
    await writeFile(join(root, 'notes', 'real.md'), 'fine');
    await symlink(join(root, 'notes', 'real.md'), join(root, 'b.txt'), 'file');
    const entry = await trashOf().moveToTrash(join(root, 'b.txt'), 't');
    expect(await trashOf({ rename: otherDrive, symlink: linkRefused }).restore(entry.id)).toMatchObject({ ok: false });
    expect(existsSync(join(root, 'b.txt'))).toBe(false);
    expect((await trashOf().list()).map((item) => item.path)).toEqual(['b.txt']);
  });

  it.skipIf(NO_SYMLINKS)('deleting never copies: a link that cannot be made in the trash is not deleted at all', async () => {
    await writeFile(join(root, 'notes', 'real.md'), 'fine');
    await symlink(join(root, 'notes', 'real.md'), join(root, 'b.txt'), 'file');
    await expect(trashOf({ rename: otherDrive, symlink: linkRefused }).moveToTrash(join(root, 'b.txt'), 't')).rejects.toBeInstanceOf(TrashError);
    expect(lstatSync(join(root, 'b.txt')).isSymbolicLink()).toBe(true);
    expect(await trashOf().list()).toEqual([]);
  });

  it('inspectPath stops counting at the cap', async () => {
    await mkdir(join(root, 'many'));
    for (let i = 0; i < 30; i += 1) await writeFile(join(root, 'many', `f${i}`), 'x');
    expect(await inspectPath(join(root, 'many'), 10)).toMatchObject({ fileCount: 10, capped: true });
    expect(await inspectPath(join(root, 'missing'))).toMatchObject({ exists: false, kind: null });
  });
});
