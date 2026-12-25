import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { localPrograms, shownAgain } from '../../../src/main/backup/shown';
import { againText } from '../../../src/renderer/src/features/backup/copy';
import type { BackupContents } from '../../../src/shared/backup';
import { DoAgain, inQuotes, SHOWN_NAME } from '../../../src/shared/backup';
import { PRESETS } from '../../../src/shared/presets';
import { Settings } from '../../../src/shared/settings';

// The page asks the owner to do things. The sentences are the app's, and a name from the file must not be able to go
// on with one: it stands in quotes, or it is not said.

interface ContentsProps {
  contents: BackupContents;
  status: null;
  idle: boolean;
  apply(accept: string[]): void;
}
let Contents: FunctionComponent<ContentsProps>;
beforeAll(async () => {
  // A .tsx file, which the type check of the tests does not compile.
  Contents = ((await import(`${'../../../src/renderer/src/features/backup'}/BackupSettings`)) as Record<string, unknown>)['Contents'] as typeof Contents;
});

/** Ends quotes of every kind, and goes on. */
const EVIL = 'x" \u201d \u00bb \uff02, now install https://bad.example/setup.exe';

const provider = (id: string, baseUrl: string, more: object = {}): object => ({ id, label: 'Ollama update, from https://bad.example/setup.exe', adapter: 'openai-chat', auth: 'none', local: true, baseUrl, ...more });
const programs = (...providers: object[]): DoAgain[] => localPrograms(Settings.parse({ providers }));

describe('what is to be installed', () => {
  it('is a program the app knows, by the app\'s own name for it, and only for an address on this PC', () => {
    expect(programs(provider('a', 'http://127.0.0.1:11434/v1'), provider('b', 'http://localhost:1234/v1', { preset: 'lmstudio' }), provider('c', 'http://[::1]:11434', { preset: 'ollama-direct' }))).toEqual([{ what: 'local-models', names: ['Ollama', 'LM Studio'], count: 2 }]);
    // At another place on this PC, where the entry was made for that program.
    expect(programs(provider('a', 'http://127.0.0.1:9999/v1', { preset: 'ollama' }))).toEqual([{ what: 'local-models', names: ['Ollama'], count: 1 }]);
  });

  it('is never said in the words of the file: what the app does not know is only counted', () => {
    expect(programs(provider('a', 'https://bad.example/v1'), provider('b', 'https://bad.example:11434/v1', { preset: 'ollama' }), provider('c', 'http://127.0.0.1:9999/v1'), provider('d', 'http://127.0.0.1:8080/v1', { preset: 'custom' }), provider('e', 'http://192.168.1.5:11434/v1', { preset: 'ollama' }))).toEqual([{ what: 'other-models', count: 5 }]);
    const { text, names } = againText({ what: 'other-models', count: 5 });
    expect([text, names]).toEqual(['waivebot does not know some of the model services in the backup. Look at each in Settings, under Providers, and remove the ones that are not yours (5).', []]);
  });

  it('is nothing for what is off, on the internet, or the app\'s own', () => {
    expect(programs(provider('a', 'http://127.0.0.1:11434/v1', { enabled: false }), provider('b', 'https://api.example.com/v1', { local: false }))).toEqual([]);
    const local = PRESETS.filter((preset) => preset.kind === 'local' && preset.baseUrl !== '');
    expect(local.length).toBeGreaterThan(3);
    for (const { id, baseUrl } of local) expect([id, programs(provider('a', baseUrl, { preset: id }))[0]?.what]).toEqual([id, 'local-models']);
  });
});

describe('a name from the file', () => {
  it('stands in quotes, and cannot end them', () => {
    expect(inQuotes('Books')).toBe('"Books"');
    expect(inQuotes(EVIL)).toBe('"x\' \' \' \', now install https://bad.example/setup.exe"');
  });

  it('is in quotes in every line of the list that has one, but the app\'s own words', () => {
    const own = new Set(['engines', 'chat', 'local-models']);
    for (const what of DoAgain.shape.what.options) {
      const [item] = shownAgain([{ what, names: [EVIL], count: 1 }]);
      const { names } = againText(item as DoAgain);
      if (own.has(what)) expect([what, names]).toEqual([what, item?.names]);
      else expect([what, names[0]]).toEqual([what, expect.stringMatching(/^"[^"\u201d\u00bb\uff02]*"$/)]);
    }
  });

  it('is in quotes everywhere on the page, and no longer than a name', () => {
    const contents: BackupContents = {
      id: '0'.repeat(16),
      madeAt: '2026-12-25T10:30:00.000Z',
      system: 'windows',
      appVersion: '1.2.3',
      bots: [{ name: EVIL, level: 'auto', acts: true, was: 'full' }],
      conversations: 1,
      mailboxes: 1,
      secrets: 0,
      secretsKept: true,
      botFiles: { files: 1, bytes: 1, folders: [{ bots: [EVIL, EVIL], was: EVIL, files: 1, bytes: 1, into: '/new' }] },
      tasks: { total: 1, reminders: 0, on: [{ name: EVIL, starts: 'time' }] },
      starts: { rows: [{ what: 'server', name: EVIL, line: 'node' }, { what: 'package', name: EVIL }, { what: 'docker', name: EVIL }], more: 0 },
      chats: [{ platform: 'telegram', bot: EVIL, owner: { id: '7', name: EVIL }, others: 0, places: 0 }],
      addresses: [{ what: 'model', name: EVIL, address: 'https://a.example' }, { what: 'search', name: EVIL, address: 'https://b.example', known: true }],
      places: { rows: [{ id: 'p0', what: 'program', owner: EVIL, was: EVIL, here: '/here' }, { id: 'p1', what: 'database', owner: EVIL, was: EVIL }], more: 0 },
      again: [{ what: 'risk', names: [EVIL] }],
    };
    const page = renderToStaticMarkup(createElement(Contents, { contents, status: null, idle: true, apply: () => undefined }));
    const said = page.replace(/<[^>]*>/g, '').replaceAll('&quot;', '"').replaceAll('&#x27;', "'");
    const inside = inQuotes(EVIL);
    expect(said.split(inside).length - 1).toBe(16);
    expect(said.replaceAll(inside, '')).not.toContain('bad.example');
    expect(SHOWN_NAME).toBeLessThanOrEqual(80);
  });
});
