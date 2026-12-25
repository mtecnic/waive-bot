import { describe, expect, it } from 'vitest';
import { applyPlaces, offerPlaces, samePlaceHere } from '../../../src/main/backup/places';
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

  it('is not guessed anywhere else', () => {
    for (const path of ['E:\\Accounts', 'C:\\Users\\older\\x', 'C:\\Users\\old\\..\\other', 'relative', '\\\\server\\share\\x', '', 'C:\\Users\\old\\a\0b']) expect([path, samePlaceHere(path, WIN, WIN2)]).toEqual([path, null]);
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

const world = (exists: string[] = [], standing: string[] = []): PlaceWorld => ({
  there: WIN,
  here: WIN2,
  exists: (path) => exists.includes(path),
  usable: (path) => path !== 'C:\\Users\\new',
  standingFolder: (id) => (standing.includes(id) ? `C:\\Users\\new\\waivebot\\${id}` : null),
});

describe('the places in the settings', () => {
  it('are all shown, with what would take their part and whether it is there', () => {
    const offers = offerPlaces(settings, world(['C:\\Users\\new\\B', 'C:\\Users\\new\\one.js'], ['b']));
    expect(offers.map(({ what, owner, was, here, exists }) => [what, owner, was, here ?? null, exists ?? false])).toEqual([
      ['bot-folder', 'A', 'C:\\Users\\old\\A', 'C:\\Users\\new\\A', false],
      ['extra-folder', 'A', 'E:\\x', null, false],
      ['extra-folder', 'A', 'C:\\Users\\old\\B', 'C:\\Users\\new\\B', true],
      // The folder every bot has by default, with files in it already on this PC: said as well.
      ['bot-folder', 'B', 'C:\\Users\\new\\waivebot\\b', 'C:\\Users\\new\\waivebot\\b', false],
      ['watched-folder', 'F1', 'E:\\one', null, false],
      ['watched-folder', 'F1', 'C:\\Users\\old\\two', 'C:\\Users\\new\\two', false],
      // Not there: nothing to open, so nothing is offered.
      ['database', 'DB', 'C:\\Users\\old\\db.sqlite', null, false],
      ['program', 'One', 'C:\\Users\\old\\one.js', 'C:\\Users\\new\\one.js', true],
      ['program', 'Two', 'C:\\Users\\old\\two.exe', null, false],
    ]);
  });

  it('are put in where the owner agreed, and taken out everywhere else', () => {
    const here = world(['C:\\Users\\new\\one.js'], ['b']);
    const offers = offerPlaces(settings, here);
    const all = applyPlaces(settings, offers, new Set(offers.map((offer) => offer.id)), here);
    expect(all.settings.bots.find((bot) => bot.id === 'a')).toMatchObject({ workspaceRoot: 'C:\\Users\\new\\A', extraFolders: [{ path: 'C:\\Users\\new\\B', write: false }] });
    // Agreed to the folder it has anyway: nothing has to be written down for that.
    expect(all.settings.bots.find((bot) => bot.id === 'b')).toEqual(settings.bots.find((bot) => bot.id === 'b'));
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
    expect(none.settings.bots.find((bot) => bot.id === 'a')).toMatchObject({ folderToChoose: 'C:\\Users\\old\\A', extraFolders: [] });
    expect(none.settings.bots.find((bot) => bot.id === 'a')?.workspaceRoot).toBeUndefined();
    expect(none.settings.bots.find((bot) => bot.id === 'b')?.folderToChoose).toBe('C:\\Users\\new\\waivebot\\b');
    expect(none.settings.connectors.map((entry) => entry.enabled)).toEqual([false, false]);
    expect(JSON.stringify(none.settings.bots)).not.toContain('workspaceRoot');
  });

  it('cannot be agreed to when they were not offered', () => {
    const here = world();
    const offers = offerPlaces(settings, here);
    const accepted = applyPlaces(settings, offers, new Set(['p1', 'p99', 'p6']), here);
    expect(accepted.settings.bots.find((bot) => bot.id === 'a')?.extraFolders).toEqual([]);
    expect(accepted.settings.connectors[1]?.enabled).toBe(false);
  });
});
