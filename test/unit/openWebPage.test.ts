import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setBotFolders } from '../../src/agent-host/sandbox/botFolders';
import { LOOK_MS, openWebPage } from '../../src/main/openWebPage';
import { makeTempDir, removeTempDir, WINDOWS } from '../fixtures/platform';
import { drained, until } from '../fixtures/waits';
import { plantedPrograms, withPath } from '../fixtures/plantedPrograms';
import type { Planted } from '../fixtures/plantedPrograms';

/**
 * Electron opens a page on Linux by starting `xdg-open` by its bare name, with the PATH the main process has at
 * that moment. The stand-in here does the same with a real program; Electron itself is asked in
 * test/e2e/contract.spec.ts.
 */
const world = vi.hoisted(() => ({ open: (_url: string): Promise<void> => Promise.resolve() }));
vi.mock('electron', () => ({ shell: { openExternal: (url: string) => world.open(url) } }));

const PAGE = 'https://discord.com/developers/applications';

let dir: string;
let bot: string;
let tools: string;
let planted: Planted;
let restorePath: () => void;
/** The PATH the main process had at each start. */
let paths: (string | undefined)[];

beforeEach(() => {
  dir = makeTempDir('wb-open-page-');
  [bot, tools] = [join(dir, 'bot'), join(dir, 'tools')];
  planted = plantedPrograms(join(dir, 'started.txt'));
  restorePath = () => undefined;
  paths = [];
  world.open = (url) => {
    paths.push(process.env['PATH']);
    // A missing PATH is left out for the program too: then the system looks in places of its own.
    if (process.env['PATH'] !== undefined) spawnSync('xdg-open', [url]);
    return Promise.resolve();
  };
  setBotFolders(() => Promise.resolve([bot]));
});
afterEach(() => {
  restorePath();
  setBotFolders(() => Promise.resolve([]));
  removeTempDir(dir);
});

describe.skipIf(WINDOWS)('opening a web page on Linux', () => {
  it('starts the owner’s xdg-open and not the one in a bot’s folder, which also finds no program there itself', async () => {
    for (const name of ['xdg-open', 'wb-browser']) planted.plant(join(bot, 'bin'), name);
    const browser = planted.plant(tools, 'wb-browser');
    const opener = planted.plant(tools, 'xdg-open', { uses: 'wb-browser' });
    // A folder of the owner's by its name that leads into the bot's, and the folder the app stands in.
    symlinkSync(join(bot, 'bin'), join(dir, 'link'));
    const own = [join(bot, 'bin'), join(dir, 'link'), '.', '', tools].join(':');
    restorePath = withPath(own);
    await openWebPage(PAGE, 'linux');
    expect(planted.started()).toEqual([opener, browser]);
    expect(paths).toEqual([tools]);
    // For everything else PATH is what it was.
    expect(process.env['PATH']).toBe(own);
  });

  it('keeps the owner’s whole PATH where no bot can change a folder on it', async () => {
    mkdirSync(join(dir, 'more'));
    planted.plant(tools, 'xdg-open');
    restorePath = withPath([join(dir, 'more'), tools].join(':'));
    await openWebPage(PAGE, 'linux');
    expect(paths).toEqual([[join(dir, 'more'), tools].join(':')]);
  });

  it('leaves the look to the system’s own places while it is not known which folders are the bots’', async () => {
    setBotFolders(null);
    planted.plant(tools, 'xdg-open');
    restorePath = withPath(tools);
    await openWebPage(PAGE, 'linux');
    expect(paths).toEqual([undefined]);
    expect(planted.started()).toEqual([]);
    expect(process.env['PATH']).toBe(tools);
  });

  it('does not wait for a folder that never answers: the page opens from the system’s own places, and the look is not made again until it has ended', async () => {
    const answers: ((dirs: string[]) => void)[] = [];
    setBotFolders(() => new Promise((resolve) => answers.push(resolve)));
    restorePath = withPath(tools);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const opened = [openWebPage(PAGE, 'linux'), openWebPage(PAGE, 'linux')];
      await vi.advanceTimersByTimeAsync(LOOK_MS);
      await Promise.all(opened);
      await openWebPage(PAGE, 'linux');
      expect(paths).toEqual([undefined, undefined, undefined]);
      expect(answers).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
    // The drive is back. A look that is made now is waited for again.
    answers[0]?.([bot]);
    setBotFolders(() => Promise.resolve([bot]));
    planted.plant(tools, 'xdg-open');
    await until(async () => {
      await openWebPage(PAGE, 'linux');
      return paths.at(-1) === tools;
    }, 'a page that is opened with the owner’s PATH');
    expect(process.env['PATH']).toBe(tools);
  });

  it('pages open in the order they were asked for, also when the look for the first takes longer', async () => {
    const opened: string[] = [];
    world.open = (url) => {
      opened.push(url);
      return Promise.resolve();
    };
    let answer: (dirs: string[]) => void = () => undefined;
    let asked = 0;
    setBotFolders(() => ((asked += 1) === 1 ? new Promise((resolve) => (answer = resolve)) : Promise.resolve([])));
    const pages = ['https://one.example/', 'https://two.example/', 'https://three.example/'];
    const all = Promise.all(pages.map((page) => openWebPage(page, 'linux')));
    await until(() => asked > 0, 'the first look');
    await drained();
    expect(opened).toEqual([]);
    answer([bot]);
    await all;
    expect(opened).toEqual(pages);
  });

  it('two pages at once, and a page that cannot be opened all leave PATH as it was', async () => {
    planted.plant(tools, 'xdg-open');
    const own = [join(bot, 'bin'), tools].join(':');
    restorePath = withPath(own);
    await Promise.all([openWebPage(PAGE, 'linux'), openWebPage(PAGE, 'linux')]);
    expect(paths).toEqual([tools, tools]);
    expect(process.env['PATH']).toBe(own);
    world.open = () => Promise.reject(new Error('Failed to open path'));
    await expect(openWebPage(PAGE, 'linux')).rejects.toThrow('Failed to open path');
    expect(process.env['PATH']).toBe(own);
    world.open = () => {
      throw new Error('not an address');
    };
    await expect(openWebPage(PAGE, 'linux')).rejects.toThrow('not an address');
    expect(process.env['PATH']).toBe(own);
  });
});

it('Windows and macOS open a page without PATH, so it is not touched there', async () => {
  let asked = 0;
  setBotFolders(() => {
    asked += 1;
    return Promise.resolve([bot]);
  });
  const opened: string[] = [];
  world.open = (url) => {
    opened.push(url);
    paths.push(process.env['PATH']);
    return Promise.resolve();
  };
  restorePath = withPath(join(bot, 'bin'));
  await openWebPage(PAGE, 'win32');
  await openWebPage(PAGE, 'darwin');
  expect(opened).toEqual([PAGE, PAGE]);
  expect(paths).toEqual([join(bot, 'bin'), join(bot, 'bin')]);
  expect(asked).toBe(0);
});
