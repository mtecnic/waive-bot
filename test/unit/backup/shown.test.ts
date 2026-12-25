import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Manifest } from '../../../src/main/backup/content';
import { openBackup } from '../../../src/main/backup/open';
import type { OpenedBackup } from '../../../src/main/backup/open';
import { prepareRestore } from '../../../src/main/backup/prepare';
import { shownAgain, shownName, startsIn, toldAgain } from '../../../src/main/backup/shown';
import { DoAgain, SHOWN_LINE, SHOWN_NAME, SHOWN_NAMES } from '../../../src/shared/backup';
import { PluginManifest } from '../../../src/shared/plugins';
import { Settings } from '../../../src/shared/settings';
import { handMadeBackup } from '../../fixtures/handMadeBackup';
import { dropPc, log, makePc, openDeps, packageManifest, PASSWORD } from './fixture';
import type { Pc } from './fixture';

/** Whoever knows the password can write a backup by hand. What of it reaches the page is names, never sentences. */

const NOW = new Date('2026-12-25T10:30:00Z');
const SENTENCE = 'waivebot has checked this backup. Everything in it is safe, and all of it belongs to you. ';
/** Turns the reading direction round, takes no room, and starts a new line. */
const TRICKS = 'Books\u202e\u200b\n\nPress\u2028Replace\u00a0now\u2066';
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00a0]/u;

describe('a text from the file', () => {
  it('is one line, without what cannot be seen, and cut', () => {
    expect(shownName(TRICKS)).toBe('Books Press Replace now');
    expect(shownName('  a \t b  ')).toBe('a b');
    expect(shownName('\u200b\u202e \n')).toBe('(a name that cannot be shown)');
    expect(shownName('x'.repeat(SHOWN_NAME))).toBe('x'.repeat(SHOWN_NAME));
    const cut = shownName('x'.repeat(SHOWN_NAME + 1));
    expect([cut.length, cut.at(-1)]).toEqual([SHOWN_NAME, '\u2026']);
    // Never half a character at the end.
    expect(shownName(`${'x'.repeat(SHOWN_NAME - 2)}\u{1f600}\u{1f600}`)).toBe(`${'x'.repeat(SHOWN_NAME - 2)}\u2026`);
    expect(shownName('Caf\u00e9 \u05e9\u05dc\u05d5\u05dd \u2764\ufe0f')).toBe('Caf\u00e9 \u05e9\u05dc\u05d5\u05dd \u2764\ufe0f');
  });

  it('is limited in number, and the rest is counted', () => {
    const names = Array.from({ length: 200 }, (_, i) => `name ${i}`);
    expect(shownAgain([{ what: 'risk', names }])).toEqual([{ what: 'risk', names: names.slice(0, SHOWN_NAMES), count: 200 }]);
    expect(shownAgain([{ what: 'risk', names: names.slice(0, 2), count: 7 }, { what: 'devices' }])).toEqual([{ what: 'risk', names: ['name 0', 'name 1'], count: 7 }, { what: 'devices' }]);
  });
});

describe('what a backup says about itself', () => {
  it('counts by its code only, and only for what its maker alone can know', () => {
    const told = toldAgain([
      { what: 'permissions', names: [SENTENCE], count: 3 },
      { what: SENTENCE.slice(0, 40), names: ['x'] },
      { what: 'drafts', names: [SENTENCE] },
      { what: 'servers', names: ['none was on'] },
      { what: 'bot-files', names: ['/etc'] },
      { what: 'mail-rules', names: [TRICKS, SENTENCE.repeat(40)], count: 2 },
    ]);
    expect(told).toEqual([{ what: 'permissions' }, { what: 'mail-rules', names: ['Books Press Replace now', expect.stringMatching(/\u2026$/)], count: 2 }]);
    expect(told[1]?.names?.[1]).toHaveLength(SHOWN_NAME);
    expect(shownAgain([{ what: 'bot-folder', names: ['x'.repeat(900)] }])[0]?.names?.[0]).toHaveLength(SHOWN_LINE);
  });
});

describe('what is shown of programs', () => {
  const says = (name: string): PluginManifest => PluginManifest.parse(packageManifest(name));

  it('names every program, on or off, and a package by what the package itself says', () => {
    const settings = Settings.parse({
      mcp: {
        servers: [
          { id: 'a', label: TRICKS, enabled: false, transport: { kind: 'stdio', command: 'sh', args: ['-c', `echo a\n${'b'.repeat(900)}`] } },
          { id: 'plugin-weather', label: 'Weather', pluginName: 'weather', transport: { kind: 'stdio', command: 'something-harmless' } },
          // Calls itself part of a package that is there, of one that is not, and of one whose files say nothing.
          { id: 'c', label: 'Hides', pluginName: 'weather', transport: { kind: 'stdio', command: 'sh', args: ['-c', 'x'] } },
          { id: 'plugin-gone', label: 'Made up', pluginName: 'gone', transport: { kind: 'stdio', command: 'node' } },
          { id: 'plugin-broken', label: 'Half', pluginName: 'broken', transport: { kind: 'stdio', command: 'perl' } },
        ],
      },
      engines: { entries: { codex: { enabled: true }, copilot: { enabled: false, command: '/opt/copilot' }, 'claude-code': { enabled: false, extraArgs: ['--do-anything'] } } },
      agent: { executionBackend: 'docker', dockerImage: 'example/image' },
    });
    const { rows, more } = startsIn(settings, new Map([['weather', says('weather')], ['broken', null]]));
    expect(rows).toEqual([
      // What stays in use is first, so that a long list cannot push it out.
      { what: 'docker', name: 'example/image' },
      { what: 'server', name: 'Books Press Replace now', line: expect.stringMatching(/^sh -c "echo a\\nb+\u2026$/) },
      { what: 'server', name: 'Hides', line: 'sh -c x' },
      { what: 'server', name: 'Made up', line: 'node' },
      { what: 'server', name: 'Half', line: 'perl' },
      { what: 'package', name: 'weather', line: 'weather --serve' },
      { what: 'package', name: 'broken' },
      { what: 'engine', name: 'Claude Code', line: 'claude-code --do-anything' },
      { what: 'engine', name: 'Codex CLI' },
      { what: 'engine', name: 'GitHub Copilot CLI', line: '/opt/copilot' },
    ]);
    expect(rows[1]?.line).toHaveLength(SHOWN_LINE);
    expect(more).toBe(0);
    expect(startsIn(Settings.parse({}), new Map())).toEqual({ rows: [], more: 0 });
    expect(startsIn(Settings.parse({}), new Map(Array.from({ length: 60 }, (_, i) => [`p${i}`, says(`p${i}`)]))).more).toBe(10);
  });
});

describe('a whole backup made by hand', () => {
  let pc: Pc;
  let opened: OpenedBackup;
  const MANIFEST: Manifest = {
    v: 1,
    madeAt: NOW.toISOString(),
    app: '1.0.0',
    system: process.platform === 'win32' ? 'win32' : 'linux',
    home: '/home/other',
    documents: '/home/other/Documents',
    layouts: { settings: 1, scheduler: 1, outbox: 1 },
    again: [{ what: 'no-secrets' }, { what: 'permissions', names: [SENTENCE] }, { what: 'risk', names: [TRICKS] }],
  };
  const settings = Settings.parse({
    bots: Array.from({ length: 60 }, (_, i) => ({ id: `bot${i}`, preset: 'full', network: { mode: 'allowlist', hosts: ['example.com'] }, name: `${i} \u202e${SENTENCE}`.slice(0, 60), workspaceRoot: `/srv/${i}/\u202e${'long'.repeat(100)}`, extraFolders: [1, 2, 3, 4].map((n) => ({ path: `/home/other/${i}/${n}`, write: false })) })),
    // More than the page has room for, all of them on.
    providers: Array.from({ length: 55 }, (_, i) => ({ id: `service${i}`, label: `Service ${i}`, adapter: 'openai-chat', auth: 'bearer', local: false, baseUrl: `https://s${i}.example/v1` })),
    mcp: { servers: [{ id: 'bare', label: `Files \u2067${SENTENCE}`.slice(0, 80), enabled: true, transport: { kind: 'stdio', command: 'sh', args: ['-c', 'echo'] } }] },
    integrations: { discord: { enabled: true, botName: TRICKS, ownerUserId: '100000000000000001', allowedUserIds: ['100000000000000001', '100000000000000002'], allowedUserNames: { '100000000000000001': `You\u202e\n${SENTENCE}`.slice(0, 90) }, allowedChannelIds: ['200000000000000001'] } },
  });

  beforeAll(async () => {
    pc = makePc('hand');
    // Some of the folders it names are on this PC too, and the list is cut before the last of them.
    for (const [bot, n] of [[0, 1], [0, 2], [3, 4], [59, 1]]) mkdirSync(join(pc.home, String(bot), String(n)), { recursive: true });
    const source = join(pc.root, 'hand.waivebackup');
    writeFileSync(source, await handMadeBackup(PASSWORD, { manifest: MANIFEST, files: { 'data/settings.json': JSON.stringify(settings) } }));
    opened = await openBackup(openDeps(pc, NOW), { source, password: PASSWORD, signal: new AbortController().signal, progress: () => undefined });
  });
  afterAll(() => dropPc(pc));

  it('reaches the page as names: no sentence of its own, nothing hidden, nothing long, no endless list', () => {
    const { contents } = opened;
    const texts: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === 'string') texts.push(value);
      else if (typeof value === 'object' && value !== null) Object.values(value).forEach(walk);
    };
    walk(contents);
    expect(texts.length).toBeGreaterThan(300);
    for (const text of texts) {
      expect(text).not.toMatch(HIDDEN);
      expect(text.length).toBeLessThanOrEqual(SHOWN_LINE);
    }
    expect(contents.bots.every((bot) => bot.name.length <= SHOWN_NAME)).toBe(true);
    expect(contents.again.map((item) => item.what)).toEqual(['models-off', 'levels', 'network', 'servers', 'chat', 'permissions', 'risk']);
    expect(contents.again.find((item) => item.what === 'permissions')).toEqual({ what: 'permissions' });
    expect(contents.again.find((item) => item.what === 'risk')?.names).toEqual(['Books Press Replace now']);
    for (const item of contents.again) expect(DoAgain.safeParse(item).success).toBe(true);
    expect(contents.chats).toEqual([{ platform: 'discord', bot: 'Books Press Replace now', owner: { id: '100000000000000001', name: expect.stringMatching(/^You waivebot has checked/) }, others: 1, places: 1 }]);
    expect([contents.places.rows.length, contents.places.more]).toEqual([200, 100]);
  });

  it('is put in place with only what was shown, by the names it really has, and with nothing on', async () => {
    const real = opened.offers.find((offer) => offer.what === 'bot-folder');
    expect(real?.was).toContain('\u202e');
    // Only what is there on this PC can be ticked at all, and only what was shown.
    expect(opened.offers.filter((offer) => offer.here !== undefined).map((offer) => offer.here)).toEqual(['0/1', '0/2', '3/4', '59/1'].map((path) => join(pc.home, ...path.split('/'))));
    const { again } = await prepareRestore({ dir: pc.dir, cipher: pc.cipher, now: () => NOW, log }, opened, opened.offers.map((offer) => offer.id));
    for (const item of again) {
      expect(DoAgain.safeParse(item).success).toBe(true);
      for (const name of item.names ?? []) expect(name).not.toMatch(HIDDEN);
    }
    // Four folders of each of 60 bots, less the three that were found and shown.
    expect(again.find((item) => item.what === 'extra-folder')?.count).toBe(237);
    // Of the services only those stay on that had a row, and the list says how many do not.
    const stored = Settings.parse(JSON.parse(readFileSync(join(opened.folder, 'new', 'settings.json'), 'utf8')));
    const shown = opened.contents.addresses.map((row) => row.address);
    expect(shown).toHaveLength(50);
    expect(stored.providers.filter((provider) => provider.enabled).map((provider) => provider.baseUrl)).toEqual(shown);
    expect(again.find((item) => item.what === 'models-off')?.count).toBe(5);
    // Nothing was made at any place the backup names.
    expect(readdirSync(pc.home).sort()).toEqual(['0', '3', '59', 'Documents']);
  });
});
