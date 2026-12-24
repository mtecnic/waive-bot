import { describe, expect, it } from 'vitest';
import { createFolderTurns } from '../../src/agent-host/tools/folderTurns';
import type { FolderUser } from '../../src/agent-host/tools/folderTurns';
import { drained } from '../fixtures/waits';

const never = new AbortController().signal;
/** Folders as they are written here; `/link/…` leads to `/shop/…`, and nothing is known about what lies under `/far`. */
const turns = (): ReturnType<typeof createFolderTurns> =>
  createFolderTurns((path) => {
    if (path.startsWith('/far')) return Promise.reject(Object.assign(new Error('gone'), { code: 'EIO' }));
    if (path.startsWith('/new/')) return Promise.reject(Object.assign(new Error('not there'), { code: 'ENOENT' }));
    return Promise.resolve(path.replace(/^\/link(?=\/|$)/, '/shop'));
  });
const user = (botId: string, ...folders: string[]): { botId: string; folders: string[] } => ({ botId, folders });
/** Whether it has come true yet, once everything that is already on its way has run. */
async function settled(work: Promise<unknown>): Promise<boolean> {
  let done = false;
  void work.then(() => (done = true));
  await drained(20);
  return done;
}

describe('who is at work in which folders', () => {
  it('any number of calls work side by side, and a command that needs the folder to itself waits for the last of them', async () => {
    const t = turns();
    const [one, two] = [await t.writing(user('a', '/shop'), 60_000, never), await t.writing(user('b', '/shop'), 60_000, never)];
    const alone = t.alone(user('c', '/shop'), 60_000, never);
    one?.();
    expect(await settled(alone)).toBe(false);
    two?.();
    expect(await settled(alone)).toBe(true);
  });

  it('while a command has it, nothing else begins there: no call that writes, and no second such command', async () => {
    const t = turns();
    const leave = await t.alone(user('a', '/shop'), 0, never);
    const writing = t.writing(user('b', '/shop/src'), 60_000, never);
    const second = t.alone(user('c', '/shop'), 60_000, never);
    expect(await settled(writing)).toBe(false);
    expect(await settled(second)).toBe(false);
    leave?.();
    (await writing)?.();
    expect(await settled(second)).toBe(true);
    // Leaving twice frees nobody else's place.
    leave?.();
    expect(await t.alone(user('d', '/shop'), 0, never)).toBeNull();
  });

  it('gives up after the time it was given, and stops with the run', async () => {
    const t = turns();
    const leave = await t.writing(user('a', '/shop'), 60_000, never);
    expect(await t.alone(user('b', '/shop'), 20, never)).toBeNull();
    const stop = new AbortController();
    const waiting = t.alone(user('b', '/shop'), 60_000, stop.signal);
    stop.abort();
    await expect(waiting).rejects.toThrow('stopped');
    leave?.();
    const held = await t.alone(user('b', '/shop'), 0, never);
    const stopped = new AbortController();
    stopped.abort();
    await expect(t.writing(user('c', '/shop'), 60_000, stopped.signal)).rejects.toThrow('stopped');
    held?.();
    expect(await t.alone(user('d', '/shop'), 0, never)).not.toBeNull();
  });

  it('the same place is: the same bot, a folder in another, two names for one folder, and one that cannot be looked up', async () => {
    const same: [FolderUser, FolderUser][] = [
      [user('a', '/one'), user('a', '/two')],
      [user('a', '/shop'), user('b', '/shop/deep/er')],
      [user('a', '/shop/deep/er'), user('b', '/shop')],
      [user('a', '/one', '/shop'), user('b', '/two', '/shop')],
      [user('a', '/link/src'), user('b', '/shop')],
      [user('a', '/far/away'), user('b', '/shop')],
      [user('a', '/shop'), user('b', '/far/away')],
      [user('a', '/new/x'), user('b', '/new')],
      [user('a', '/shop'), user('b', '/shop/..x')],
      [{ botId: 'a', folders: null }, user('b', '/shop')],
      [user('a', 'C:\\Users\\Test\\Shop'), user('b', 'c:\\users\\test\\shop\\src')],
      [user('a', '\\drive\\less\\x'), user('b', '/drive/less')],
      [user('a', '/drive/less'), user('b', '\\drive\\less\\x')],
      [user('a', '\\\\pc\\share\\x'), user('b', '\\\\PC\\share')],
    ];
    for (const [first, second] of same) {
      const t = turns();
      await t.writing(first, 60_000, never);
      expect(await t.alone(second, 0, never), `${JSON.stringify(first)} ${JSON.stringify(second)}`).toBeNull();
    }
    const other: [ReturnType<typeof user>, ReturnType<typeof user>][] = [
      [user('a', '/shop'), user('b', '/shop2')],
      [user('a', '/shop/one'), user('b', '/shop/two')],
      [user('a', '/new/x'), user('b', '/new/y')],
      [user('a', 'C:\\one'), user('b', 'D:\\one')],
    ];
    for (const [first, second] of other) {
      const t = turns();
      await t.writing(first, 60_000, never);
      expect(await t.alone(second, 0, never), `${JSON.stringify(first)} ${JSON.stringify(second)}`).not.toBeNull();
    }
  });
});
