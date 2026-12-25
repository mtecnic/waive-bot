import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyPlaces, foldersOf, NewFolders, offerPlaces, samePlaceHere } from '../../../src/main/backup/places';
import type { PcPlaces, PlaceWorld } from '../../../src/main/backup/places';
import { SHOWN_LINE } from '../../../src/shared/backup';
import { Settings } from '../../../src/shared/settings';
import { dropPc, makePc, placesOf, put, worldOf } from './fixture';

const WIN: PcPlaces = { platform: 'win32', home: 'C:\\Users\\old', documents: 'D:\\Docs' };
const WIN2: PcPlaces = { platform: 'win32', home: 'C:\\Users\\new', documents: 'C:\\Users\\new\\OneDrive\\Documents' };
const LINUX: PcPlaces = { platform: 'linux', home: '/home/new', documents: '/home/new/Documents' };

describe('a place on the other PC', () => {
  it('is offered under the new home and Documents folder', () => {
    expect(samePlaceHere('C:\\Users\\old\\Scans\\2026', WIN, WIN2)).toBe('C:\\Users\\new\\Scans\\2026');
    expect(samePlaceHere('d:\\docs\\Accounts', WIN, WIN2)).toBe('C:\\Users\\new\\OneDrive\\Documents\\Accounts');
    expect(samePlaceHere('C:\\Users\\old', WIN, WIN2)).toBe('C:\\Users\\new');
    expect(samePlaceHere('C:\\Users\\old\\Scans\\2026', WIN, LINUX)).toBe('/home/new/Scans/2026');
    expect(samePlaceHere('/home/new/Scans', LINUX, WIN2)).toBe('C:\\Users\\new\\Scans');
  });

  it('is looked for at the same path where paths are written alike: another disk, or a restore on the same PC', () => {
    expect(samePlaceHere('E:\\Accounts', WIN, WIN2)).toBe('E:\\Accounts');
    expect(samePlaceHere('e:/Accounts/../Other', WIN, WIN2)).toBe('e:\\Other');
    expect(samePlaceHere('C:\\Users\\old\\..\\other', WIN, WIN2)).toBe('C:\\Users\\other');
    expect(samePlaceHere('/srv/stock.sqlite', LINUX, { ...LINUX, home: '/home/other', documents: '/home/other/Documents' })).toBe('/srv/stock.sqlite');
    expect(samePlaceHere('E:\\Accounts', WIN, LINUX)).toBeNull();
    expect(samePlaceHere('/srv/stock.sqlite', LINUX, WIN2)).toBeNull();
    expect(samePlaceHere('/srv/x', { platform: 'darwin', home: '/Users/x', documents: '' }, LINUX)).toBeNull();
  });

  it('is never looked for on another computer: looking alone would sign in there', () => {
    for (const path of ['\\\\server\\share\\x', '//server/share/x', '\\\\?\\UNC\\server\\share', '\\\\.\\pipe\\x', '\\\\?\\C:\\x', '\\x']) expect([path, samePlaceHere(path, WIN, WIN2)]).toEqual([path, null]);
    for (const path of ['/net/server/x', '/Network/Servers/x', '/srv/../net/server']) expect([path, samePlaceHere(path, LINUX, LINUX)]).toEqual([path, null]);
    // Nor when the file says that the home or the Documents folder of the other PC was there.
    const elsewhere: PcPlaces = { platform: 'win32', home: '\\\\server\\home', documents: '\\\\server\\docs' };
    expect(samePlaceHere('\\\\server\\docs\\x', elsewhere, WIN2)).toBe('C:\\Users\\new\\OneDrive\\Documents\\x');
  });

  it('is not guessed anywhere else', () => {
    for (const path of ['relative', '', 'C:\\Users\\old\\a\0b']) expect([path, samePlaceHere(path, WIN, WIN2)]).toEqual([path, null]);
    expect(samePlaceHere('/home/new/what?', LINUX, WIN2)).toBeNull();
    expect(samePlaceHere('/anything', { platform: 'linux', home: '/', documents: '' }, WIN2)).toBeNull();
  });
});

const settings = Settings.parse({
  bots: [
    { id: 'a', name: 'A', workspaceRoot: 'C:\\Users\\old\\A', extraFolders: [{ path: 'E:\\x', write: true }, { path: 'C:\\Users\\old\\B', write: false }] },
    { id: 'b', name: 'B' },
  ],
  connectors: [
    { kind: 'files', id: 'f1', name: 'F1', folders: [{ path: 'E:\\one' }, { path: 'C:\\Users\\old\\two', append: true }] },
    { kind: 'database', id: 'db', name: 'DB', engine: 'sqlite', file: 'C:\\Users\\old\\db.sqlite' },
  ],
  mcp: {
    servers: [
      { id: 'one', label: 'One', transport: { kind: 'stdio', command: 'node', args: ['C:\\Users\\old\\one.js', '--port'] } },
      { id: 'two', label: 'Two', transport: { kind: 'stdio', command: 'C:\\Users\\old\\two.exe', args: ['E:\\data'] } },
      { id: 'pack', label: 'Pack', pluginName: 'pack', transport: { kind: 'stdio', command: 'C:\\app\\pack.exe' } },
      { id: 'bare', label: 'Bare', transport: { kind: 'stdio', command: 'npx', args: ['thing'] } },
    ],
  },
  runtime: { enabled: true, binaryPath: 'C:\\llama.exe' },
});

/** A PC with these folders and files on it, and no others. `links`: where some of them lead, or null for a place nothing is opened in. */
const world = (folders: string[] = [], files: string[] = [], links: Record<string, string | null> = {}): PlaceWorld => ({
  there: WIN,
  here: WIN2,
  kind: (path) => (folders.includes(path) ? 'folder' : files.includes(path) ? 'file' : null),
  taken: (path) => folders.includes(path) || files.includes(path),
  usable: (path) => path !== 'C:\\Users\\new',
  leadsTo: (path) => (Object.hasOwn(links, path) ? (links[path] ?? null) : path),
  defaultFolder: (id) => `C:\\Users\\new\\waivebot\\${id}`,
  foldersHere: () => [],
});

describe('the places in the settings', () => {
  it('are all shown, and offered only as what is there on this PC already', () => {
    const offers = offerPlaces(settings, world(['C:\\Users\\new\\B', 'E:\\x', 'C:\\Users\\new\\db.sqlite', 'C:\\Users\\new\\waivebot\\b'], ['C:\\Users\\new\\one.js', 'E:\\one']));
    expect(offers.map(({ what, owner, was, here, changes }) => [what, owner, was, here ?? null, changes ?? false])).toEqual([
      ['bot-folder', 'A', 'C:\\Users\\old\\A', null, false],
      // Whether a bot may change files in it is said as well.
      ['extra-folder', 'A', 'E:\\x', 'E:\\x', true],
      ['extra-folder', 'A', 'C:\\Users\\old\\B', 'C:\\Users\\new\\B', false],
      // The folder every bot has by default, which is there already on this PC.
      ['bot-folder', 'B', 'C:\\Users\\new\\waivebot\\b', 'C:\\Users\\new\\waivebot\\b', false],
      // A file where a folder should be, and the other way round further down, is something else.
      ['watched-folder', 'F1', 'E:\\one', null, false],
      ['watched-folder', 'F1', 'C:\\Users\\old\\two', null, true],
      ['database', 'DB', 'C:\\Users\\old\\db.sqlite', 'C:\\Users\\new\\db.sqlite', false],
      ['program', 'One', 'C:\\Users\\old\\one.js', 'C:\\Users\\new\\one.js', false],
      ['program', 'Two', 'C:\\Users\\old\\two.exe', null, false],
    ]);
  });

  it('are put in where the owner agreed, and taken out everywhere else', () => {
    const here = world(['A', 'B', 'two', 'waivebot\\b'].map((name) => `C:\\Users\\new\\${name}`), ['C:\\Users\\new\\one.js']);
    const offers = offerPlaces(settings, here);
    const all = applyPlaces(settings, offers, new Set(offers.map((offer) => offer.id)), here);
    expect(all.settings.bots.find((bot) => bot.id === 'a')).toMatchObject({ workspaceRoot: 'C:\\Users\\new\\A', extraFolders: [{ path: 'C:\\Users\\new\\B', write: false }] });
    expect(all.settings.bots.find((bot) => bot.id === 'b')?.workspaceRoot).toBe('C:\\Users\\new\\waivebot\\b');
    expect(all.settings.connectors).toMatchObject([
      { enabled: true, folders: [{ path: 'C:\\Users\\new\\two', append: true }] },
      { enabled: false },
    ]);
    expect(all.settings.mcp.servers.map((server) => [server.id, server.enabled, server.transport.kind === 'stdio' ? [server.transport.command, ...server.transport.args] : []])).toEqual([
      ['one', true, ['node', 'C:\\Users\\new\\one.js', '--port']],
      ['two', false, ['C:\\Users\\old\\two.exe', 'E:\\data']],
      ['pack', true, ['C:\\app\\pack.exe']],
      ['bare', true, ['npx', 'thing']],
    ]);
    expect(all.settings.runtime.binaryPath).toBeUndefined();
    expect(all.again.map((item) => [item.what, item.names])).toEqual([
      ['extra-folder', ['A: E:\\x']],
      ['watched-folder', ['F1: E:\\one']],
      ['database', ['DB: C:\\Users\\old\\db.sqlite']],
      ['program', ['Two: C:\\Users\\old\\two.exe']],
    ]);
    // What is stored is still settings.
    expect(Settings.parse(all.settings)).toEqual(all.settings);

    const none = applyPlaces(settings, offers, new Set(), here);
    expect(none.settings.bots.find((bot) => bot.id === 'a')?.extraFolders).toEqual([]);
    expect(none.settings.connectors.map((entry) => entry.enabled)).toEqual([false, false]);
    // A bot without a tick has no folder yet: it is given a new one of its own (prepare.ts).
    expect(JSON.stringify(none.settings.bots)).not.toMatch(/workspaceRoot|folderToChoose/);
  });

  it('cannot be agreed to when they were not offered', () => {
    const empty = world();
    const offers = offerPlaces(settings, empty);
    // Also when they have come to be there since: what was shown is what counts.
    for (const here of [empty, world(['C:\\Users\\new\\A', 'E:\\x'], ['C:\\Users\\new\\db.sqlite'])]) {
      const accepted = applyPlaces(settings, offers, new Set(['p0', 'p1', 'p99', 'p6']), here);
      expect(accepted.settings.bots.find((bot) => bot.id === 'a')).toMatchObject({ extraFolders: [] });
      expect(accepted.settings.bots.find((bot) => bot.id === 'a')?.workspaceRoot).toBeUndefined();
      expect(accepted.settings.connectors[1]?.enabled).toBe(false);
    }
  });
});

describe('a place that is a link', () => {
  const NEW = 'C:\\Users\\new\\';
  const folders = [`${NEW}A`, `${NEW}two`, `${NEW}db.sqlite`];
  const files = [`${NEW}one.js`, `${NEW}two.exe`, 'E:\\data'];
  const links = { [`${NEW}A`]: 'E:\\Bots\\A', [`${NEW}two`]: 'E:\\Two', [`${NEW}db.sqlite`]: 'E:\\real.sqlite', [`${NEW}one.js`]: 'E:\\one.js', 'E:\\data': 'E:\\elsewhere' };
  const linked = world(folders, files, links);
  const offers = offerPlaces(settings, linked);
  const all = new Set(offers.map((offer) => offer.id));
  const stored = (here: PlaceWorld): unknown[] => {
    const { bots, connectors, mcp } = applyPlaces(settings, offers, all, here).settings;
    const [files, database] = connectors;
    return [bots.find((bot) => bot.id === 'a')?.workspaceRoot, files?.kind === 'files' ? files.folders.map((folder) => folder.path) : null, database?.enabled === true && database.kind === 'database' ? database.file : null, ...mcp.servers.slice(0, 2).map((server) => (server.enabled && server.transport.kind === 'stdio' ? [server.transport.command, ...server.transport.args] : null))];
  };

  it('is shown by where it leads, and a program with every path in its command line', () => {
    expect(offers.filter((offer) => offer.here !== undefined).map(({ what, here, leads, also }) => [what, here, leads ?? null, also ?? null])).toEqual([
      ['bot-folder', 'E:\\Bots\\A', null, null],
      ['watched-folder', 'E:\\Two', null, null],
      ['database', 'E:\\real.sqlite', null, null],
      ['program', `${NEW}one.js`, 'E:\\one.js', null],
      ['program', `${NEW}two.exe`, null, [{ was: 'E:\\data', here: 'E:\\data', leads: 'E:\\elsewhere' }]],
    ]);
    // One of its paths is not here: then none of them is, and all are named.
    const without = offerPlaces(settings, world(folders, files.slice(0, 2), links)).find((offer) => offer.owner === 'Two');
    expect(without).toMatchObject({ was: 'C:\\Users\\old\\two.exe', also: [{ was: 'E:\\data' }] });
    expect(JSON.stringify(without)).not.toContain('here');
  });

  it('is used as it was shown: a folder and a database by where they lead, a program by its name', () => {
    expect(stored(linked)).toEqual(['E:\\Bots\\A', ['E:\\Two'], 'E:\\real.sqlite', ['node', `${NEW}one.js`, '--port'], [`${NEW}two.exe`, 'E:\\data']]);
  });

  it('is not used when it leads somewhere else by the time of the click', () => {
    const turned = Object.fromEntries(Object.keys(links).map((path) => [path, 'E:\\changed']));
    expect(stored(world(folders, files, turned))).toEqual([undefined, ['E:\\one', 'C:\\Users\\old\\two'], null, null, null]);
    // Nor when it was no link then and is one now.
    expect(stored(world(folders, files, { ...links, [`${NEW}two.exe`]: 'E:\\changed' })).at(-1)).toBeNull();
  });

  it('is not offered where nothing is opened for a bot, or where it could not be shown whole', () => {
    const none = (path: string): string | null => (path === `${NEW}two.exe` ? path : null);
    expect(offerPlaces(settings, { ...linked, leadsTo: none }).filter((offer) => offer.here !== undefined)).toEqual([]);
    // Whether a bot may have a folder is asked of the place it leads to.
    const asked = offerPlaces(settings, { ...linked, usable: (path) => path !== 'E:\\Bots\\A' });
    expect(asked.filter((offer) => offer.what === 'bot-folder' && offer.here !== undefined)).toEqual([]);
    const long = `E:\\${'a'.repeat(SHOWN_LINE)}`;
    expect(offerPlaces(settings, { ...linked, leadsTo: () => long }).filter((offer) => offer.here !== undefined)).toEqual([]);
  });
});

describe('places on a real disk', () => {
  const pc = makePc('real');
  afterAll(() => dropPc(pc));
  const there = placesOf(pc);
  const real = worldOf(pc, there);

  it('are looked for behind links, and never offered inside the app\'s own data or a place for keys', () => {
    put(pc.home, 'Papers/shop.sqlite', 'x');
    put(pc.home, '.ssh/id.sqlite', 'x');
    put(pc.dir, 'vault.json', 'x');
    put(pc.dir, 'memory/a/run.js', 'x');
    symlinkSync(join(pc.home, 'Papers'), join(pc.home, 'to-papers'), 'junction');
    symlinkSync(join(pc.home, '.ssh'), join(pc.home, 'to-keys'), 'junction');
    symlinkSync(pc.dir, join(pc.home, 'to-data'), 'junction');
    mkdirSync(join(pc.home, 'Watched'));
    const database = (id: string, file: string): object => ({ kind: 'database', id, name: id, engine: 'sqlite', file });
    const program = (id: string, ...line: string[]): object => ({ id: `run-${id}`, label: id, transport: { kind: 'stdio', command: line[0], args: line.slice(1) } });
    const found = offerPlaces(
      Settings.parse({
        bots: [{ id: 'a', name: 'a', workspaceRoot: join(pc.home, 'to-keys'), extraFolders: [{ path: join(pc.home, '.ssh'), write: false }] }],
        connectors: [
          { kind: 'files', id: 'files', name: 'files', folders: [join(pc.home, '.ssh'), join(pc.home, 'to-keys'), pc.dir, join(pc.home, 'to-data', 'memory'), join(pc.home, 'Watched')].map((path) => ({ path })) },
          database('keys', join(pc.home, '.ssh', 'id.sqlite')),
          database('linked', join(pc.home, 'to-keys', 'id.sqlite')),
          database('vault', join(pc.dir, 'vault.json')),
          database('good', join(pc.home, 'to-papers', 'shop.sqlite')),
        ],
        mcp: { servers: [program('inside', join(pc.dir, 'memory', 'a', 'run.js')), program('linked', 'node', join(pc.home, 'to-data', 'memory', 'a', 'run.js')), program('handed', process.execPath, join(pc.home, '.ssh', 'id.sqlite')), program('good', process.execPath, join(pc.home, 'to-papers', 'shop.sqlite'))] },
      }),
      real,
    ).filter((offer) => offer.here !== undefined);
    expect(found.map(({ what, owner, here, also }) => [what, owner, here, also?.map((path) => [path.here, path.leads]) ?? null])).toEqual([
      ['watched-folder', 'files', join(pc.home, 'Watched'), null],
      ['database', 'good', join(pc.home, 'Papers', 'shop.sqlite'), null],
      ['program', 'good', process.execPath, [[join(pc.home, 'to-papers', 'shop.sqlite'), join(pc.home, 'Papers', 'shop.sqlite')]]],
    ]);
  });
});

describe('new folders for the bots of a backup', () => {
  const OWN = 'C:\\Users\\new\\waivebot\\';
  it('lie below the folder bots have by default, under a name that nothing has', () => {
    const free = new NewFolders(world([`${OWN}b`, `${OWN}c`, `${OWN}c (from the backup of 2026-12-25)`]), '2026-12-25T10:30:00Z');
    expect(['a', 'b', 'c', 'a'].map((id) => free.next(id))).toEqual([`${OWN}a`, `${OWN}b (from the backup of 2026-12-25)`, `${OWN}c (from the backup of 2026-12-25) 2`, `${OWN}a (from the backup of 2026-12-25)`]);
    expect(offerPlaces(settings, world()).map((offer) => offer.was)).not.toContain(`${OWN}a`);
  });

  it('are never the folder of a bot this PC has, there or not, when files of the backup go in', () => {
    const { bots } = Settings.parse({
      bots: [
        { id: 'a', name: 'A' },
        { id: 'chosen', name: 'Chosen', workspaceRoot: `${OWN}B`, extraFolders: [{ path: `${OWN}c`, write: false }] },
      ],
    });
    const free = (): NewFolders => new NewFolders({ ...world(), foldersHere: () => foldersOf(bots, world().defaultFolder) }, '2026-12-25T10:30:00Z');
    expect(['a', 'b', 'c'].map((id) => free().next(id, true))).toEqual(['a', 'b', 'c'].map((id) => `${OWN}${id} (from the backup of 2026-12-25)`));
    expect(free().next('d', true)).toBe(`${OWN}d`);
    // An empty one may have the name.
    expect(free().next('a')).toBe(`${OWN}a`);
  });

  it('are none where a bot may have no folder', () => {
    expect(new NewFolders({ ...world(), usable: () => false }, '2026-12-25T10:30:00Z').next('a')).toBeNull();
    expect(new NewFolders({ ...world(), defaultFolder: () => null }, '2026-12-25T10:30:00Z').next('a')).toBeNull();
  });
});
