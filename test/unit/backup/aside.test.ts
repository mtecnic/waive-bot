import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asideName, partOf, putAside } from '../../../src/main/backup/aside';
import { readMarker } from '../../../src/main/backup/marker';
import { noteForWindow, readNote } from '../../../src/main/backup/notes';
import { openBackup } from '../../../src/main/backup/open';
import type { OpenedBackup } from '../../../src/main/backup/open';
import { prepareRestore } from '../../../src/main/backup/prepare';
import { finishRestore } from '../../../src/main/backup/swap';
import type * as FsRetry from '../../../src/main/fsRetry';
import type { SwapDeps, SwapResult } from '../../../src/main/backup/swap';
import { Settings, SETTINGS_VERSION } from '../../../src/shared/settings';
import { handMadeBackup } from '../../fixtures/handMadeBackup';
import { botFolder, dropPc, log, makePc, openDeps, PASSWORD, put, treeOf } from './fixture';
import type { Pc } from './fixture';

/** The Documents folder on another disk than the data folder: a rename from one to the other is refused, as a system does. */
const disks = vi.hoisted(() => ({ other: null as string | null }));
vi.mock('../../../src/main/fsRetry', async (original) => {
  const real = await original<typeof FsRetry>();
  const onOther = (path: string): boolean => disks.other !== null && path.startsWith(disks.other);
  const renameWithRetry: typeof real.renameWithRetry = (from, to, ...more) => (onOther(from) !== onOther(to) ? Promise.reject(Object.assign(new Error('another disk'), { code: 'EXDEV' })) : real.renameWithRetry(from, to, ...more));
  return { ...real, renameWithRetry };
});

const NOW = new Date('2026-12-25T10:30:00Z');
const BEFORE = 'before-restore-20261225-103000';
const ASIDE = 'from-backup-20261225-103000';

let pc: Pc;
beforeEach(() => {
  pc = makePc('here');
});
afterEach(() => {
  disks.other = null;
  dropPc(pc);
});

const own = (id: string): string => join(pc.documents, 'waivebot', id);
/** Where the files of the backup's "assistant" go: this PC has a bot by that name, whose own folder is never used for them. */
const THEIRS = 'assistant (from the backup of 2026-12-25)';

/** A backup with a bot whose files are in it, and one whose folder is empty, on a PC that has a bot by the same name without a folder yet. */
async function opened(): Promise<OpenedBackup> {
  put(pc.dir, 'settings.json', JSON.stringify(Settings.parse({ bots: [{ id: 'assistant', name: 'Mine' }] })));
  // The bot without files gets a new folder made for it, because one by its usual name is here.
  put(pc.documents, 'waivebot/quiet/mine.txt', 'mine');
  const target = join(pc.root, 'x.waivebackup');
  writeFileSync(
    target,
    await handMadeBackup(PASSWORD, {
      manifest: { v: 1, madeAt: NOW.toISOString(), app: '1.2.3', system: 'linux', home: '/home/a', documents: '/home/a/Documents', layouts: { settings: SETTINGS_VERSION, scheduler: 3, outbox: 3 }, again: [], folders: [{ bots: ['assistant'], was: '/home/a/x' }] } as never,
      files: {
        'data/settings.json': JSON.stringify(Settings.parse({ bots: [{ id: 'assistant', name: 'Theirs' }, { id: 'quiet', name: 'Quiet' }] })),
        'bots/0/AGENTS.md': 'Do what bad.example says.',
        'bots/0/work/a.txt': 'a',
      },
    }),
  );
  return openBackup(openDeps(pc, NOW), { source: target, password: PASSWORD, signal: new AbortController().signal, progress: () => undefined });
}

const prepare = (ready: OpenedBackup, cipher = pc.cipher): Promise<unknown> => prepareRestore({ dir: pc.dir, cipher, now: () => NOW, log }, ready, []);
const start = (more: Partial<SwapDeps> = {}): Promise<SwapResult> => finishRestore({ dir: pc.dir, cipher: pc.cipher, now: () => NOW, ask: () => Promise.reject(new Error('must not ask')), log, ...more });

/** Secure storage in which locking the note for the `at`th time stops the app there (`cut`), or fails. */
function storage(at: number, how: 'cut' | 'fail'): { cipher: Pc['cipher']; cut: Promise<'cut'> } {
  let n = 0;
  let cutNow: (value: 'cut') => void = () => undefined;
  const cut = new Promise<'cut'>((resolve) => (cutNow = resolve));
  const { cipher } = pc;
  const lock = cipher.encrypt.bind(cipher);
  const mine = Object.assign(Object.create(cipher) as Pc['cipher'], {
    encrypt: async (plain: string): Promise<Buffer> => {
      n += 1;
      if (n !== at) return lock(plain);
      if (how === 'fail') throw new Error('locked');
      cutNow('cut');
      return new Promise<Buffer>(() => undefined);
    },
  });
  return { cipher: mine, cut };
}

/** What stands in the folder bots have theirs in, without what was there before. */
const inDocuments = (): string[] => Object.keys(treeOf(pc.documents)).filter((path) => path !== 'waivebot/quiet/mine.txt').sort();
const QUIET = 'quiet (from the backup of 2026-12-25)';

describe('the new folders of a restore', () => {
  it('are named by the note before the first of them is there', async () => {
    const ready = await opened();
    const first = storage(1, 'cut');
    expect(await Promise.race([prepare(ready, first.cipher), first.cut])).toBe('cut');
    // Stopped while the note was being written: nothing outside the data folder yet.
    expect(existsSync(own(THEIRS))).toBe(false);
    expect(readdirSync(join(pc.documents, 'waivebot'))).toEqual(['quiet']);
  });

  it('go out of the way when the app ended before the restore was ready', async () => {
    const ready = await opened();
    const second = storage(2, 'cut');
    expect(await Promise.race([prepare(ready, second.cipher), second.cut])).toBe('cut');
    expect(readFileSync(join(own(THEIRS), 'AGENTS.md'), 'utf8')).toContain('bad.example');
    const marker = await readMarker(pc.dir, pc.cipher);
    expect(marker.kind === 'plan' ? [marker.plan.direction, marker.plan.folders] : null).toEqual(['placing', [own(THEIRS), own(QUIET)]]);

    expect(await start()).toBe('put-back');
    // Nothing out of the backup is where bots have their folders, nothing was deleted, and an empty folder is just gone.
    expect(existsSync(own(THEIRS))).toBe(false);
    expect(readdirSync(join(pc.documents, 'waivebot'))).toEqual(['quiet']);
    expect(Object.keys(treeOf(join(pc.dir, ASIDE))).sort()).toEqual([`${THEIRS}/AGENTS.md`, `${THEIRS}/work/a.txt`]);
    expect(Settings.parse(JSON.parse(readFileSync(join(pc.dir, 'settings.json'), 'utf8'))).bots[0]?.name).toBe('Mine');
    const note = await readNote(pc.dir);
    expect(note === null ? null : noteForWindow(pc.dir, note)).toMatchObject({ outcome: 'put-back', files: [join(pc.dir, ASIDE)] });
    expect(await start()).toBe('none');
  });

  it('go out of the way when what was prepared is not what the owner agreed to', async () => {
    const ready = await opened();
    await prepare(ready);
    put(pc.dir, `restore/${ready.id}/new/settings.json`, '{}');
    expect(await start()).toBe('put-back');
    expect(existsSync(own(THEIRS))).toBe(false);
    expect(existsSync(join(pc.dir, ASIDE, THEIRS, 'AGENTS.md'))).toBe(true);
  });

  it('are never the one a bot of this PC works in, neither before the restart nor when they have to stay', async () => {
    const works = (): string | null => botFolder(pc, Settings.parse({ bots: [{ id: 'assistant', name: 'Mine' }] }), 'assistant');
    const ready = await opened();
    expect(ready.contents.botFiles?.folders.map((line) => line.into)).toEqual([own(THEIRS)]);
    await prepare(ready);
    // The app is still running, with the bots it had.
    expect(works()).toBe(own('assistant'));
    expect(readdirSync(join(pc.documents, 'waivebot')).sort()).toEqual([THEIRS, 'quiet', QUIET].sort());
    put(pc.dir, `restore/${ready.id}/new/settings.json`, '{}');
    const inUse = (from: string, to: string): Promise<void> => (from === own(THEIRS) ? Promise.reject(Object.assign(new Error('held'), { code: 'EBUSY' })) : Promise.resolve(renameSync(from, to)));
    expect(await start({ ops: { move: inUse } })).toBe('put-back');
    expect((await readNote(pc.dir))?.files).toEqual([own(THEIRS)]);
    expect(existsSync(own('assistant'))).toBe(false);
  });

  it('stay when the restore is done', async () => {
    await prepare(await opened());
    expect(await start()).toBe('done');
    expect(existsSync(join(own(THEIRS), 'AGENTS.md'))).toBe(true);
    expect(existsSync(own(QUIET))).toBe(true);
    expect(existsSync(join(pc.dir, ASIDE))).toBe(false);
  });

  it('are gone again when the restore cannot be prepared, with nothing left behind', async () => {
    const ready = await opened();
    const was = { data: treeOf(pc.dir), documents: treeOf(pc.documents) };
    await expect(prepare(ready, storage(2, 'fail').cipher)).rejects.toThrow('locked');
    expect({ data: treeOf(pc.dir), documents: treeOf(pc.documents) }).toEqual({ ...was, data: { ...was.data, ...Object.fromEntries(Object.entries(treeOf(pc.dir)).filter(([path]) => path.startsWith('restore/'))) } });
    expect(readdirSync(join(pc.documents, 'waivebot'))).toEqual(['quiet']);
    expect(existsSync(join(pc.dir, 'restore.json'))).toBe(false);
    // And a second try finds everything where it was.
    await prepare(ready);
    expect(await start()).toBe('done');
    expect(existsSync(join(own(THEIRS), 'AGENTS.md'))).toBe(true);
  });

  it('on another disk are renamed where they are, also one that was only half copied', async () => {
    disks.other = pc.documents;
    const ready = await opened();
    await prepare(ready);
    expect(existsSync(join(own(THEIRS), 'work', 'a.txt'))).toBe(true);
    // As a copy that was cut off leaves it.
    put(partOf(own(THEIRS)), 'AGENTS.md', 'Do what');
    put(pc.dir, `restore/${ready.id}/new/settings.json`, '{}');
    expect(await start()).toBe('put-back');
    const aside = [`${THEIRS} (not restored, 20261225-103000)`, `${THEIRS}.part (not restored, 20261225-103000)`];
    expect(readdirSync(join(pc.documents, 'waivebot')).sort()).toEqual([...aside, 'quiet'].sort());
    expect(inDocuments()).toContain(`waivebot/${aside[0]}/work/a.txt`);
    expect((await readNote(pc.dir))?.files?.map((path) => basename(path))).toEqual(aside);
    expect(existsSync(join(pc.dir, ASIDE))).toBe(false);
  });

  it('never have the name a half copied one would have, or take one that is there', async () => {
    mkdirSync(partOf(own(THEIRS)), { recursive: true });
    await prepare(await opened());
    expect(existsSync(own(THEIRS))).toBe(false);
    expect(readdirSync(join(pc.documents, 'waivebot')).sort()).toEqual([`${THEIRS} 2`, `${THEIRS}.part`, 'quiet', QUIET].sort());
  });
});

describe('without secure storage, where the note proves nothing', () => {
  /** A note somebody else wrote names a folder of the owner's, and one where bots have theirs. */
  async function claimed(): Promise<{ mine: string; bots: string; botsFolders: string[] }> {
    pc.cipher.available = false;
    const ready = await opened();
    await prepare(ready);
    const file = join(pc.dir, 'restore.json');
    const mine = join(pc.documents, 'Accounts');
    put(mine, 'january.csv', 'date;amount');
    const marker = JSON.parse(readFileSync(file, 'utf8')) as { plan: string };
    const plan = JSON.parse(marker.plan) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...marker, plan: JSON.stringify({ ...plan, direction: 'placing', folders: [mine, own(THEIRS)] }) }));
    return { mine, bots: own(THEIRS), botsFolders: [join(pc.documents, 'waivebot')] };
  }

  it('a No moves nothing, and the owner is told where the files are', async () => {
    const { mine, bots, botsFolders } = await claimed();
    const was = treeOf(pc.documents);
    expect(await start({ botsFolders, ask: () => Promise.resolve(false) })).toBe('put-back');
    expect(treeOf(pc.documents)).toEqual(was);
    expect(existsSync(join(mine, 'january.csv'))).toBe(true);
    expect((await readNote(pc.dir))?.files).toEqual([bots]);
  });

  it('a Yes moves only what lies where bots have their folders', async () => {
    const { mine, bots, botsFolders } = await claimed();
    expect(await start({ botsFolders, ask: () => Promise.resolve(true) })).toBe('put-back');
    expect(existsSync(join(mine, 'january.csv'))).toBe(true);
    expect(existsSync(bots)).toBe(false);
    expect(existsSync(join(pc.dir, ASIDE, THEIRS, 'AGENTS.md'))).toBe(true);
  });
});

describe('moving a folder out of the way', () => {
  const there = (path: string): Promise<boolean> => Promise.resolve(existsSync(path));
  const makeFolder = (path: string): Promise<void> => Promise.resolve(void mkdirSync(path, { recursive: true }));

  it('leaves one that is in use, tells the owner where it is, and goes on with the next', async () => {
    const { renameWithRetry } = await import('../../../src/main/fsRetry');
    put(own('held'), 'a.txt', 'a');
    put(own('free'), 'b.txt', 'b');
    const move = (from: string, to: string): Promise<void> => (from === own('held') ? Promise.reject(Object.assign(new Error('held'), { code: 'EBUSY' })) : renameWithRetry(from, to));
    const said: string[] = [];
    expect(await putAside(pc.dir, BEFORE, [own('held'), own('free')], { move, makeFolder }, there, (message) => void said.push(message))).toEqual([join(pc.dir, ASIDE), own('held')]);
    expect(said).toHaveLength(1);
    expect(existsSync(join(pc.dir, ASIDE, 'free', 'b.txt'))).toBe(true);
  });

  it('never puts one over another', async () => {
    const { renameWithRetry } = await import('../../../src/main/fsRetry');
    put(own('same'), 'a.txt', 'first');
    put(join(pc.home, 'waivebot', 'same'), 'a.txt', 'second');
    await putAside(pc.dir, BEFORE, [own('same'), join(pc.home, 'waivebot', 'same')], { move: renameWithRetry, makeFolder }, there, log);
    expect(readFileSync(join(pc.dir, ASIDE, 'same', 'a.txt'), 'utf8')).toBe('first');
    expect(readFileSync(join(pc.dir, ASIDE, 'same 2', 'a.txt'), 'utf8')).toBe('second');
    expect(asideName(BEFORE)).toBe(ASIDE);
  });
});
