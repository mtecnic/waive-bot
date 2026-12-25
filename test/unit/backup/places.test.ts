import { describe, expect, it } from 'vitest';
import { applyPlaces, NewFolders, offerPlaces, samePlaceHere } from '../../../src/main/backup/places';
import type { PcPlaces, PlaceWorld } from '../../../src/main/backup/places';
import { Settings } from '../../../src/shared/settings';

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

/** A PC with these folders and files on it, and no others. */
const world = (folders: string[] = [], files: string[] = []): PlaceWorld => ({
  there: WIN,
  here: WIN2,
  kind: (path) => (folders.includes(path) ? 'folder' : files.includes(path) ? 'file' : null),
  taken: (path) => folders.includes(path) || files.includes(path),
  usable: (path) => path !== 'C:\\Users\\new',
  defaultFolder: (id) => `C:\\Users\\new\\waivebot\\${id}`,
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

describe('new folders for the bots of a backup', () => {
  const OWN = 'C:\\Users\\new\\waivebot\\';
  it('lie below the folder bots have by default, under a name that nothing has', () => {
    const free = new NewFolders(world([`${OWN}b`, `${OWN}c`, `${OWN}c (from the backup of 2026-12-25)`]), '2026-12-25T10:30:00Z');
    expect(['a', 'b', 'c', 'a'].map((id) => free.next(id))).toEqual([`${OWN}a`, `${OWN}b (from the backup of 2026-12-25)`, `${OWN}c (from the backup of 2026-12-25) 2`, `${OWN}a (from the backup of 2026-12-25)`]);
    expect(offerPlaces(settings, world()).map((offer) => offer.was)).not.toContain(`${OWN}a`);
  });

  it('are none where a bot may have no folder', () => {
    expect(new NewFolders({ ...world(), usable: () => false }, '2026-12-25T10:30:00Z').next('a')).toBeNull();
    expect(new NewFolders({ ...world(), defaultFolder: () => null }, '2026-12-25T10:30:00Z').next('a')).toBeNull();
  });
});
