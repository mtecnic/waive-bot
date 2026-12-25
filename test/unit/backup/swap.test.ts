import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeWithRetry, renameWithRetry } from '../../../src/main/fsRetry';
import { digestOf } from '../../../src/main/backup/digest';
import { readMarker, writeMarker } from '../../../src/main/backup/marker';
import type { RestorePlan } from '../../../src/main/backup/marker';
import { noteForWindow, readNote, writeNote } from '../../../src/main/backup/notes';
import { finishRestore } from '../../../src/main/backup/swap';
import type { SwapDeps, SwapOps, SwapResult } from '../../../src/main/backup/swap';
import { restoredEntries } from '../../../src/main/backup/table';
import { dropPc, makePc, PcCipher, put, treeOf } from './fixture';
import type { Pc } from './fixture';

const NOW = new Date('2026-12-25T10:30:00Z');
const ID = '0123456789abcdef';
const BEFORE = 'before-restore-20261225-103000';

let pc: Pc;
beforeEach(() => {
  pc = makePc('here');
});
afterEach(() => dropPc(pc));

/** What this PC has, and what is prepared: some entries on both sides, some on one only. */
async function prepared(change: Partial<RestorePlan> = {}): Promise<RestorePlan> {
  put(pc.dir, 'settings.json', 'old settings');
  put(pc.dir, 'vault.json', 'old vault');
  put(pc.dir, 'sessions/a.jsonl', 'old conversation');
  put(pc.dir, 'approvals/grants.json', 'old grants');
  put(pc.dir, 'goals/goals.json', 'old goals');
  put(pc.dir, 'runtime/model', 'stays');
  put(pc.dir, 'audit/audit.jsonl', 'stays');
  const at = `restore/${ID}/new`;
  put(pc.dir, `${at}/settings.json`, 'new settings');
  put(pc.dir, `${at}/vault.json`, 'new vault');
  put(pc.dir, `${at}/sessions/b.jsonl`, 'new conversation');
  put(pc.dir, `${at}/memory/books/MEMORY.md`, 'new memory');
  await writeNote(join(pc.dir, ...at.split('/')), { v: 1, outcome: 'done', madeAt: NOW.toISOString(), before: BEFORE, again: [], seen: false, logged: false });
  const entries: RestorePlan['entries'] = [];
  for (const { name } of restoredEntries()) {
    const path = join(pc.dir, 'restore', ID, 'new', name);
    entries.push({ name, digest: existsSync(path) ? await digestOf(path) : null });
  }
  const plan: RestorePlan = { v: 1, id: ID, before: BEFORE, madeAt: NOW.toISOString(), preparedAt: NOW.toISOString(), direction: 'forward', entries, ...change };
  await writeMarker(pc.dir, plan, pc.cipher);
  return plan;
}

const deps = (more: Partial<SwapDeps> = {}): SwapDeps => ({ dir: pc.dir, cipher: pc.cipher, now: () => NOW, ask: () => Promise.reject(new Error('must not ask')), log: () => undefined, ...more });

const HERE = { 'runtime/model': 'stays', 'audit/audit.jsonl': 'stays' };
const OLD = { ...HERE, 'settings.json': 'old settings', 'vault.json': 'old vault', 'sessions/a.jsonl': 'old conversation', 'approvals/grants.json': 'old grants', 'goals/goals.json': 'old goals' };
const NEW = { ...HERE, 'settings.json': 'new settings', 'vault.json': 'new vault', 'sessions/b.jsonl': 'new conversation', 'memory/books/MEMORY.md': 'new memory' };

/** What the app would find, without the note about the restore. */
function found(): Record<string, string> {
  return Object.fromEntries(
    Object.keys(treeOf(pc.dir))
      .filter((path) => !path.startsWith('before-restore-') && path !== 'backup/state.json')
      .map((path) => [path, readFileSync(join(pc.dir, path), 'utf8')]),
  );
}
const kept = (): Record<string, string> => Object.fromEntries(Object.keys(treeOf(join(pc.dir, BEFORE))).map((path) => [path, readFileSync(join(pc.dir, BEFORE, path), 'utf8')]));

/** The steps of a swap, able to be cut off or to fail at any of them. `failed`: a step before that which fails as well. */
function steps(at: number, how: 'before' | 'after' | 'fail', failed = 0): { ops: SwapOps; cut: Promise<'cut'>; count(): number } {
  let n = 0;
  let cutNow: (value: 'cut') => void = () => undefined;
  const cut = new Promise<'cut'>((resolve) => (cutNow = resolve));
  const step = async (work: () => Promise<void>): Promise<void> => {
    const mine = ++n;
    if (mine === failed || (mine === at && how === 'fail')) throw Object.assign(new Error('no'), { code: 'EACCES' });
    if (mine === at && how === 'before') {
      cutNow('cut');
      // Killed: nothing after this ever happens.
      await new Promise(() => undefined);
    }
    await work();
    if (mine === at && how === 'after') {
      cutNow('cut');
      await new Promise(() => undefined);
    }
  };
  return {
    cut,
    count: () => n,
    ops: {
      move: (from, to) => step(() => renameWithRetry(from, to)),
      remove: (path) => step(() => removeWithRetry(path)),
      mark: (plan) => step(() => writeMarker(pc.dir, plan, pc.cipher)),
      makeFolder: (path) => step(() => Promise.resolve(void mkdirSync(path, { recursive: true }))),
      note: (outcome, plan, left) => step(() => writeNote(pc.dir, { v: 1, outcome, ...(plan !== null ? { madeAt: plan.madeAt } : {}), ...(left !== undefined ? { before: left } : {}), again: [], seen: false, logged: false })),
    },
  };
}

const run = async (at: number, how: 'before' | 'after' | 'fail'): Promise<{ result: SwapResult | 'cut'; count: number }> => {
  const driven = steps(at, how);
  const result = await Promise.race([finishRestore(deps({ ops: driven.ops })), driven.cut]);
  return { result, count: driven.count() };
};

/** Every start after the interrupted one is an ordinary one. */
const expectNew = async (): Promise<void> => {
  expect(found()).toEqual(NEW);
  expect(kept()).toEqual({ 'settings.json': 'old settings', 'vault.json': 'old vault', 'sessions/a.jsonl': 'old conversation', 'approvals/grants.json': 'old grants', 'goals/goals.json': 'old goals' });
  expect((await readNote(pc.dir))?.outcome).toBe('done');
  expect(await finishRestore(deps())).toBe('none');
  expect(found()).toEqual(NEW);
};
const expectOld = async (): Promise<void> => {
  expect(found()).toEqual(OLD);
  expect(existsSync(join(pc.dir, BEFORE))).toBe(false);
  expect((await readNote(pc.dir))?.outcome).toBe('put-back');
  expect(await finishRestore(deps())).toBe('none');
  expect(found()).toEqual(OLD);
};

describe('putting a restore in place', () => {
  it('does nothing without a note, and clears away what was opened and never restored', async () => {
    put(pc.dir, 'settings.json', 'old settings');
    put(pc.dir, `restore/${ID}/new/settings.json`, 'left behind');
    expect(await finishRestore(deps())).toBe('none');
    expect(found()).toEqual({ 'settings.json': 'old settings' });
  });

  it('puts in what was prepared and keeps what was there', async () => {
    await prepared();
    expect(await finishRestore(deps())).toBe('done');
    await expectNew();
  });

  it('finishes at the next start wherever it was cut off', async () => {
    let total = 0;
    for (let at = 1; at === 1 || at <= total; at += 1) {
      for (const how of ['before', 'after'] as const) {
        dropPc(pc);
        pc = makePc('here');
        await prepared();
        const cut = await run(at, how);
        if (at === 1 && how === 'before') {
          // Counts the steps of a whole run once.
          dropPc(pc);
          pc = makePc('here');
          await prepared();
          total = (await run(0, 'fail')).count;
          expect(total).toBeGreaterThan(12);
          continue;
        }
        expect(cut.result).toBe('cut');
        // Cut off after the note was gone, it was done already.
        expect(['done', 'none']).toContain(await finishRestore(deps()));
        await expectNew();
      }
    }
  }, 120_000);

  it('survives being cut off again and again', async () => {
    await prepared();
    let result: SwapResult | 'cut' = 'cut';
    for (let round = 0; round < 60 && result === 'cut'; round += 1) result = (await run(2, 'after')).result;
    expect(['done', 'none']).toContain(result);
    await expectNew();
  });

  it('puts everything back when a step fails for good, also when that is cut off at any step', async () => {
    await prepared();
    const whole = (await run(0, 'fail')).count;
    // The first step is the note with the list, the last two take away the note and the prepared folder.
    for (let at = 1; at <= whole - 2; at += 1) {
      dropPc(pc);
      pc = makePc('here');
      await prepared();
      expect([at, (await run(at, 'fail')).result]).toEqual([at, 'put-back']);
      await expectOld();
    }
    // One failure in the middle, and then the way back cut off at each of its steps.
    const middle = Math.floor(whole / 2);
    for (let back = 1; back <= middle + 8; back += 1) {
      dropPc(pc);
      pc = makePc('here');
      await prepared();
      const driven = steps(middle + back, 'after', middle);
      const result = await Promise.race([finishRestore(deps({ ops: driven.ops })), driven.cut]);
      expect(['cut', 'put-back']).toContain(result);
      if (result === 'cut') expect(['put-back', 'none']).toContain(await finishRestore(deps()));
      await expectOld();
    }
  }, 120_000);

  it('does not start with a mixture when neither way works, and goes on at the next start', async () => {
    await prepared();
    let n = 0;
    const move: SwapOps['move'] = (from, to) => {
      n += 1;
      return n > 3 ? Promise.reject(Object.assign(new Error('held'), { code: 'EPERM' })) : renameWithRetry(from, to);
    };
    expect(await finishRestore(deps({ ops: { move } }))).toBe('stuck');
    expect(existsSync(join(pc.dir, 'restore.json'))).toBe(true);
    expect(await finishRestore(deps())).toBe('put-back');
    await expectOld();
  });
});

describe('the new folders for the bots\' files', () => {
  const own = (id: string): string => join(pc.documents, 'waivebot', id);
  const aside = (): string[] => Object.keys(treeOf(join(pc.dir, 'from-backup-20261225-103000'))).sort();
  /** Two with files in them, and an empty one. */
  async function withFolders(change: Partial<RestorePlan> = {}): Promise<void> {
    dropPc(pc);
    pc = makePc('here');
    put(own('books'), 'AGENTS.md', 'out of the backup');
    put(own('mail'), 'deep/a.txt', 'out of the backup');
    mkdirSync(own('empty'), { recursive: true });
    await prepared({ folders: [own('books'), own('mail'), own('empty')], ...change });
  }
  const gone = (): void => {
    expect(readdirSync(join(pc.documents, 'waivebot'))).toEqual([]);
    expect(aside()).toEqual(['books/AGENTS.md', 'mail/deep/a.txt']);
  };

  it('are out of the way after a restore that was never ready, wherever putting them away is cut off', async () => {
    // As the running app leaves it when it ends before everything is prepared: nothing is to be put in place yet.
    const placing = { direction: 'placing', entries: restoredEntries().map(({ name }) => ({ name, digest: null })) } as const;
    await withFolders(placing);
    const { result, count } = await run(0, 'fail');
    expect(result).toBe('put-back');
    gone();
    expect(count).toBeGreaterThan(5);
    for (let at = 1; at <= count; at += 1) {
      for (const how of ['before', 'after'] as const) {
        await withFolders(placing);
        expect((await run(at, how)).result).toBe('cut');
        expect(['put-back', 'none']).toContain(await finishRestore(deps()));
        gone();
        expect(Object.fromEntries(Object.entries(found()).filter(([path]) => !path.startsWith('from-backup-')))).toEqual(OLD);
      }
    }
  }, 120_000);

  it('are out of the way after one that is put back half way, wherever that is cut off', async () => {
    await withFolders();
    const middle = Math.floor((await run(0, 'fail')).count / 2);
    let cuts = 0;
    for (let back = 1; back <= middle + 14; back += 1) {
      await withFolders();
      const driven = steps(middle + back, 'after', middle);
      const result = await Promise.race([finishRestore(deps({ ops: driven.ops })), driven.cut]);
      if (result === 'cut') {
        cuts += 1;
        expect(['put-back', 'none']).toContain(await finishRestore(deps()));
      }
      gone();
      expect(readFileSync(join(pc.dir, 'settings.json'), 'utf8')).toBe('old settings');
    }
    // The way back moved the folders, and was cut off there too.
    expect(cuts).toBeGreaterThan(middle + 4);
  }, 120_000);

  it('are out of the way after one that was prepared too long ago', async () => {
    await withFolders({ preparedAt: '2026-12-24T09:00:00.000Z' });
    expect(await finishRestore(deps())).toBe('put-back');
    gone();
    expect((await readNote(pc.dir))?.files).toEqual([join(pc.dir, 'from-backup-20261225-103000')]);
  });

  it('are out of the way after one that cannot begin, because something is missing or in the way', async () => {
    await withFolders();
    rmSync(join(pc.dir, 'restore', ID, 'new', 'settings.json'));
    expect(await finishRestore(deps())).toBe('put-back');
    gone();
    await withFolders();
    mkdirSync(join(pc.dir, BEFORE));
    expect(await finishRestore(deps())).toBe('put-back');
    gone();
  });

  it('are nothing else than a folder below another one', async () => {
    const plan = await prepared();
    for (const folder of ['waivebot/books', '../books', '/', '/home', `${pc.documents}/../x`]) await expect(writeMarker(pc.dir, { ...plan, folders: [folder] }, pc.cipher), folder).rejects.toThrow();
  });
});

describe('what the note has to prove', () => {
  const refused = async (): Promise<void> => {
    expect(await finishRestore(deps())).toBe('put-back');
    await expectOld();
  };

  it('is refused when it was written by hand', async () => {
    const plan = await prepared();
    writeFileSync(join(pc.dir, 'restore.json'), JSON.stringify({ plan: JSON.stringify(plan), key: null, mac: null }));
    await refused();
  });

  it('is refused with a code made with a key of somebody\'s own', async () => {
    const plan = JSON.stringify(await prepared());
    const key = Buffer.alloc(32, 7);
    const mac = createHmac('sha256', key).update('waivebot restore 1\n').update(plan).digest('hex');
    writeFileSync(join(pc.dir, 'restore.json'), JSON.stringify({ plan, key: key.toString('base64'), mac }));
    await refused();
  });

  it('is refused with a key taken from another secret the secure storage locked', async () => {
    const plan = JSON.stringify(await prepared());
    // Somebody who can read the vault's file and knows one of the secrets in it.
    const known = '07'.repeat(32);
    const mac = createHmac('sha256', Buffer.from(known, 'hex')).update('waivebot restore 1\n').update(plan).digest('hex');
    writeFileSync(join(pc.dir, 'restore.json'), JSON.stringify({ plan, key: (await pc.cipher.encrypt(known)).toString('base64'), mac }));
    await refused();
  });

  it('is refused when it was changed, or comes from another PC', async () => {
    await prepared();
    const file = join(pc.dir, 'restore.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace(BEFORE, 'before-restore-20261225-103001'));
    expect((await readMarker(pc.dir, pc.cipher)).kind).toBe('refused');
    await prepared();
    expect((await readMarker(pc.dir, new PcCipher('other'))).kind).toBe('refused');
    expect((await readMarker(pc.dir, pc.cipher)).kind).toBe('plan');
  });

  it('is refused when what was prepared is not what the owner agreed to', async () => {
    await prepared();
    put(pc.dir, `restore/${ID}/new/settings.json`, 'other settings');
    await refused();
    dropPc(pc);
    pc = makePc('here');
    await prepared();
    put(pc.dir, `restore/${ID}/new/sessions/more.jsonl`, 'one more file');
    await refused();
    dropPc(pc);
    pc = makePc('here');
    await prepared();
    rmSync(join(pc.dir, `restore/${ID}/new/memory`), { recursive: true });
    await refused();
  });

  it('is refused a day later, and for a time that has not come', async () => {
    await prepared({ preparedAt: '2026-12-24T09:00:00.000Z' });
    await refused();
    await prepared({ preparedAt: '2026-12-25T12:00:00.000Z' });
    rmSync(join(pc.dir, 'backup'), { recursive: true, force: true });
    await refused();
  });

  it('can only name what a restore may move', async () => {
    const plan = await prepared();
    for (const name of ['runtime', 'audit', 'win-container', '..', '../elsewhere', 'Local State', 'before-restore-20261225-103000', 'approvals']) {
      const entries = [{ name, digest: 'a'.repeat(64) }];
      await expect(writeMarker(pc.dir, { ...plan, entries }, pc.cipher)).rejects.toThrow();
    }
    await expect(writeMarker(pc.dir, { ...plan, before: '../out' }, pc.cipher)).rejects.toThrow();
    await expect(writeMarker(pc.dir, { ...plan, id: '../../aaaaaaaaaa' }, pc.cipher)).rejects.toThrow();
  });

  it('asks in the system\'s own window where there is no secure storage, and takes No for No', async () => {
    pc.cipher.available = false;
    await prepared();
    let asked = 0;
    expect(await finishRestore(deps({ ask: () => Promise.resolve((asked += 1) < 0) }))).toBe('put-back');
    expect(asked).toBe(1);
    await expectOld();
    dropPc(pc);
    pc = makePc('here');
    pc.cipher.available = false;
    await prepared();
    expect(await finishRestore(deps({ ask: () => Promise.resolve(true) }))).toBe('done');
    await expectNew();
  });

  it('moves nothing on a No, also when the note says that a restore was cut off half way', async () => {
    pc.cipher.available = false;
    // Written by somebody else: "put back" would bring their settings in from the folder they made.
    for (const direction of ['forward', 'back'] as const) {
      await prepared({ direction, had: ['settings.json'] });
      put(pc.dir, `${BEFORE}/settings.json`, 'somebody else\'s settings');
      const asked: string[] = [];
      expect(await finishRestore(deps({ ask: (what) => Promise.resolve(asked.push(what) < 0) }))).toBe('put-back');
      expect(asked).toEqual(direction === 'forward' ? ['restore', 'put-back'] : ['put-back']);
      expect(readFileSync(join(pc.dir, 'settings.json'), 'utf8')).toBe('old settings');
    }
  });

  it('moves nothing when it was cut off and its code cannot be checked any more, and says where the rest is', async () => {
    await prepared();
    const driven = steps(4, 'after');
    await Promise.race([finishRestore(deps({ ops: driven.ops })), driven.cut]);
    // What was only prepared is in the backup still, so that is all that goes.
    const inPlace = (): Record<string, string> => Object.fromEntries(Object.entries(found()).filter(([path]) => !/^restore[./]/.test(path)));
    const half = { found: inPlace(), kept: kept() };
    expect(Object.keys(half.kept).length).toBeGreaterThan(0);
    expect(await finishRestore(deps({ cipher: new PcCipher('other') }))).toBe('put-back');
    expect({ found: inPlace(), kept: kept() }).toEqual(half);
    const note = await readNote(pc.dir);
    expect(note).toMatchObject({ outcome: 'put-back', before: BEFORE });
    expect(note === null ? null : noteForWindow(pc.dir, note).before).toBe(join(pc.dir, BEFORE));
  });

  it('never asks where there is secure storage: a note without a code is no note', async () => {
    pc.cipher.available = false;
    await prepared();
    pc.cipher.available = true;
    await refused();
  });
});

it('keeps what somebody else put in the way', async () => {
  await prepared();
  const driven = steps(8, 'after');
  await Promise.race([finishRestore(deps({ ops: driven.ops })), driven.cut]);
  // Another program makes a folder where one is about to be put.
  const missing = readdirSync(join(pc.dir, 'restore', ID, 'new')).find((name) => !existsSync(join(pc.dir, name)) && !existsSync(join(pc.dir, BEFORE, name)));
  expect(missing).toBeDefined();
  put(pc.dir, `${missing ?? ''}/surprise.txt`, 'surprise');
  expect(await finishRestore(deps())).toBe('put-back');
  expect(found()).toEqual({ ...OLD });
});
