import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_HEADER, sliceForPrompt } from '../../src/agent-host/memory/sections';
import { createMemoryStore, PROPOSALS_VERSION } from '../../src/agent-host/memory/store';
import type { MemoryStoreHandle, MemoryStoreOptions } from '../../src/agent-host/memory/store';
import { openSqlite, SqliteUnavailableError } from '../../src/agent-host/storage/sqlite';
import { estimateTextTokens } from '../../src/providers/tokens';
import { MEMORY_LIMITS } from '../../src/shared/memory';

let dir: string;
let stores: MemoryStoreHandle[] = [];
const clock = { now: new Date(2026, 11, 4, 9, 30) };
let changes = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-memory-'));
  stores = [];
  changes = 0;
  clock.now = new Date(2026, 11, 4, 9, 30);
});
afterEach(async () => {
  for (const store of stores) store.close();
  await rm(dir, { recursive: true, force: true });
});

function open(over: Partial<MemoryStoreOptions> = {}, at = join(dir, 'memory')): MemoryStoreHandle {
  const store = createMemoryStore(at, { openDb: openSqlite, now: () => clock.now, onChange: () => (changes += 1), ...over });
  stores.push(store);
  return store;
}

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const by = { botId: 'books', sessionId: 's1', runId: 'run-1' };

describe('memory files (M10)', () => {
  it('writes and reads a curated file, with its hash and the token cost from the shared estimator', async () => {
    const store = open();
    const content = '# About the owner\n\nRuns a café with two staff.\n';
    const written = await store.write('books', 'USER.md', content);
    expect(written.ok).toBe(true);
    const entry = await store.read('books', 'USER.md');
    expect(entry).toMatchObject({ scope: 'books', path: 'USER.md', content, hash: sha(content), curated: true, tokenCost: estimateTextTokens(content) });
    expect(entry!.tokenCost).toBeGreaterThan(0);
    expect(await readFile(join(dir, 'memory', 'books', 'USER.md'), 'utf8')).toBe(content);
    expect(changes).toBe(1);
    expect(await store.read('books', 'SOUL.md')).toBeNull();
  });

  it('lists curated files first, then daily logs newest first, each with its token cost', async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', '- one\n');
    await store.write('books', 'SOUL.md', 'Calm and brief.\n');
    await store.write('books', 'daily/2026-12-01.md', '# 2026-12-01\n- a\n');
    await store.write('books', 'daily/2026-12-03.md', '# 2026-12-03\n- b\n');
    const list = await store.list('books');
    expect(list.map((e) => e.path)).toEqual(['MEMORY.md', 'SOUL.md', 'daily/2026-12-03.md', 'daily/2026-12-01.md']);
    expect(list.map((e) => e.curated)).toEqual([true, true, false, false]);
    for (const entry of list) expect(entry.tokenCost).toBe(estimateTextTokens(entry.content));
    expect(await store.list('nobody')).toEqual([]);
  });

  it('accepts only the memory paths and scopes, so nothing can be written outside the memory folder', async () => {
    const store = open();
    for (const path of ['../escape.md', 'NOTES.md', 'daily/../../x.md', 'daily/2026-1-1.md', '/etc/passwd', 'MEMORY.md/../x', 'memory.md']) {
      expect(await store.write('books', path, 'x')).toEqual({ ok: false, reason: 'invalid-path' });
      expect(await store.read('books', path)).toBeNull();
    }
    for (const scope of ['../books', 'a/b', '', 'Books', '.']) {
      expect(await store.write(scope, 'MEMORY.md', 'x')).toEqual({ ok: false, reason: 'invalid-path' });
      expect(await store.list(scope)).toEqual([]);
      expect(await store.search(scope, 'x')).toEqual([]);
      expect(await store.promptSlice(scope, 1000)).toBe('');
    }
    expect((await readdir(dir)).sort()).toEqual([]);
  });

  it('refuses a curated file larger than the cap and leaves the old one', async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', 'short\n');
    const result = await store.write('books', 'MEMORY.md', 'x'.repeat(MEMORY_LIMITS.capChars + 1));
    expect(result).toMatchObject({ ok: false, reason: 'too-large' });
    expect((await store.read('books', 'MEMORY.md'))!.content).toBe('short\n');
    expect((await store.write('books', 'MEMORY.md', 'x'.repeat(MEMORY_LIMITS.capChars))).ok).toBe(true);
  });
});

describe('one writer, and an editor never overwrites a newer file (M10)', () => {
  it('refuses a save whose expected hash no longer matches and returns what is there now', async () => {
    const store = open();
    const first = await store.write('books', 'MEMORY.md', 'version one\n');
    if (!first.ok) throw new Error('write failed');
    // Someone else (a reviewed proposal, another window) changes the file after the editor opened it.
    await store.write('books', 'MEMORY.md', 'version two\n');
    const stale = await store.write('books', 'MEMORY.md', 'my edit of version one\n', first.entry.hash);
    expect(stale).toMatchObject({ ok: false, reason: 'conflict', current: { content: 'version two\n' } });
    expect((await store.read('books', 'MEMORY.md'))!.content).toBe('version two\n');
    // With the hash of what is there now the save goes through.
    const fresh = await store.write('books', 'MEMORY.md', 'my edit of version two\n', sha('version two\n'));
    expect(fresh.ok).toBe(true);
  });

  it('notices a file changed by hand outside the app as a conflict too', async () => {
    const store = open();
    const first = await store.write('books', 'USER.md', 'from the app\n');
    if (!first.ok) throw new Error('write failed');
    await writeFile(join(dir, 'memory', 'books', 'USER.md'), 'edited in Notepad\n');
    expect(await store.write('books', 'USER.md', 'from the editor\n', first.entry.hash)).toMatchObject({ ok: false, reason: 'conflict', current: { content: 'edited in Notepad\n' } });
  });

  it('lets a new file be created with the hash of an empty file, and refuses when one appeared meanwhile', async () => {
    const store = open();
    expect((await store.write('books', 'SOUL.md', 'first\n', sha(''))).ok).toBe(true);
    expect(await store.write('books', 'SOUL.md', 'second\n', sha(''))).toMatchObject({ ok: false, reason: 'conflict' });
  });

  it('runs concurrent writes one at a time: of two saves from the same version exactly one wins', async () => {
    const store = open();
    const base = await store.write('books', 'MEMORY.md', 'base\n');
    if (!base.ok) throw new Error('write failed');
    const results = await Promise.all(Array.from({ length: 8 }, (_v, i) => store.write('books', 'MEMORY.md', `writer ${i}\n`, base.entry.hash)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === 'conflict')).toHaveLength(7);
    expect((await store.read('books', 'MEMORY.md'))!.content).toBe('writer 0\n');
    // No temporary file is left behind.
    expect((await readdir(join(dir, 'memory', 'books'))).sort()).toEqual(['MEMORY.md']);
  });

  it('keeps every line when many daily notes arrive at once', async () => {
    const store = open();
    await Promise.all(Array.from({ length: 20 }, (_v, i) => store.appendDaily('books', [`Note number ${i}`])));
    const today = await store.read('books', 'daily/2026-12-04.md');
    expect(today!.content.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(20);
  });
});

describe('search is kept in step with the files (X-21)', () => {
  it('finds a hit in a file edited by hand one second earlier', async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', '- The accountant is Dana.\n');
    expect(await store.search('books', 'accountant')).toHaveLength(1);
    expect(store.indexKind()).toBe('fts');

    // The owner opens the file in their own editor and changes it. The app is told nothing.
    const file = join(dir, 'memory', 'books', 'MEMORY.md');
    await writeFile(file, '- The accountant is Lee.\n- Rent is due on the first.\n');
    const oneSecondAgo = new Date(Date.now() - 1000);
    await utimes(file, oneSecondAgo, oneSecondAgo);
    expect((await store.search('books', 'rent'))[0]).toMatchObject({ scope: 'books', path: 'MEMORY.md', line: 2, snippet: '- Rent is due on the first.' });
    expect(await store.search('books', 'dana')).toEqual([]);
    expect(await store.search('books', 'lee')).toHaveLength(1);
  });

  it('finds a file that was dropped into the folder by hand, and forgets one that was deleted', async () => {
    const store = open();
    await mkdir(join(dir, 'memory', 'books', 'daily'), { recursive: true });
    await writeFile(join(dir, 'memory', 'books', 'daily', '2026-11-30.md'), '- Ordered forty kilos of flour.\n');
    await writeFile(join(dir, 'memory', 'books', 'README.txt'), 'flour flour flour');
    const hits = await store.search('books', 'flour');
    // Only memory files are indexed, not whatever else sits in the folder.
    expect(hits.map((hit) => hit.path)).toEqual(['daily/2026-11-30.md']);
    await rm(join(dir, 'memory', 'books', 'daily', '2026-11-30.md'));
    expect(await store.search('books', 'flour')).toEqual([]);
  });

  it("returns a bot its own notes and the shared ones, never another bot's", async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', '- Invoices go out on Friday.\n');
    await store.write('mail', 'MEMORY.md', '- Invoices from suppliers are answered in a day.\n');
    await store.write('shared', 'USER.md', 'The owner reads invoices on Monday.\n');
    expect((await store.search('books', 'invoices')).map((hit) => hit.scope).sort()).toEqual(['books', 'shared']);
    expect((await store.search('mail', 'invoices')).map((hit) => hit.scope).sort()).toEqual(['mail', 'shared']);
    expect((await store.search('shared', 'invoices')).map((hit) => hit.scope)).toEqual(['shared']);
    expect(await store.search('books', 'invoices', 1)).toHaveLength(1);
    expect(await store.search('books', '   ')).toEqual([]);
  });

  it('survives its index file being deleted: it is rebuilt from the Markdown files', async () => {
    const first = open();
    await first.write('books', 'MEMORY.md', '- The accountant is Dana.\n');
    expect(await first.search('books', 'accountant')).toHaveLength(1);
    first.close();
    for (const name of await readdir(join(dir, 'memory'))) if (name.startsWith('index.sqlite')) await rm(join(dir, 'memory', name));
    const second = open();
    expect(await second.search('books', 'accountant')).toHaveLength(1);
  });

  it.each([
    ['SQLite is missing', { openDb: () => { throw new SqliteUnavailableError('no sqlite'); } }],
    ['no database opener is given', { openDb: undefined }],
    [
      'SQLite has no full-text search',
      {
        openDb: () => {
          const real = openSqlite(':memory:');
          return { ...real, exec: (sql: string) => { if (sql.includes('fts5')) throw new Error('no such module: fts5'); real.exec(sql); } };
        },
      },
    ],
  ] as [string, Partial<MemoryStoreOptions>][])('uses the built-in index when %s, with the same answers', async (_name, over) => {
    const store = open(over);
    await store.write('books', 'MEMORY.md', '- The accountant is Dana.\n');
    await store.write('shared', 'USER.md', 'Deliveries arrive on Tuesday.\n');
    expect(await store.search('books', 'accountant')).toHaveLength(1);
    expect(store.indexKind()).toBe('inverted');
    expect((await store.search('books', 'deliveries'))[0]).toMatchObject({ scope: 'shared', path: 'USER.md' });
    await writeFile(join(dir, 'memory', 'books', 'MEMORY.md'), '- The bookkeeper is Lee, since this week.\n');
    expect(await store.search('books', 'bookkeeper')).toHaveLength(1);
    expect(await store.search('books', 'accountant')).toEqual([]);
  });

  it('opens the index file once, however many searches come first at the same moment, and not at all after it was closed', async () => {
    await mkdir(join(dir, 'memory', 'books'), { recursive: true });
    await writeFile(join(dir, 'memory', 'books', 'MEMORY.md'), '- The accountant is Dana.\n');
    let opened = 0;
    let closed = 0;
    const openDb: MemoryStoreOptions['openDb'] = (file) => {
      opened += 1;
      const db = openSqlite(file);
      return { ...db, close: () => ((closed += 1), db.close()) };
    };
    const store = open({ openDb });
    for (const hits of await Promise.all(Array.from({ length: 8 }, () => store.search('books', 'accountant')))) expect(hits).toHaveLength(1);
    expect(store.indexKind()).toBe('fts');
    store.close();
    expect([opened, closed]).toEqual([1, 1]);

    const ending = open({ openDb });
    const under = ending.search('books', 'accountant');
    ending.close();
    expect(await under).toHaveLength(1);
    expect([opened, closed]).toEqual([1, 1]);
  });

  it('falls back to the built-in index when the database fails in the middle of use', async () => {
    let broken = false;
    const store = open({
      openDb: (file) => {
        const real = openSqlite(file);
        return {
          ...real,
          prepare: (sql) => {
            const statement = real.prepare(sql);
            return { ...statement, all: (...params) => { if (broken) throw new Error('database disk image is malformed'); return statement.all(...params); }, run: (...params) => statement.run(...params), get: (...params) => statement.get(...params) };
          },
        };
      },
    });
    await store.write('books', 'MEMORY.md', '- The accountant is Dana.\n');
    expect(await store.search('books', 'accountant')).toHaveLength(1);
    expect(store.indexKind()).toBe('fts');
    broken = true;
    expect(await store.search('books', 'accountant')).toHaveLength(1);
    expect(store.indexKind()).toBe('inverted');
  });
});

describe('the daily log (M10)', () => {
  it("appends timed bullets to today's file by the local calendar and starts a new file the next day", async () => {
    const store = open();
    const first = await store.appendDaily('books', ['Sent the October invoices.', '- Dana confirmed receipt.']);
    expect(first).toMatchObject({ path: 'daily/2026-12-04.md', curated: false });
    expect(first.content).toBe('# 2026-12-04\n- 09:30 Sent the October invoices.\n- 09:30 Dana confirmed receipt.\n');
    clock.now = new Date(2026, 11, 4, 16, 5);
    expect((await store.appendDaily('books', ['Closed the till.'])).content).toBe('# 2026-12-04\n- 09:30 Sent the October invoices.\n- 09:30 Dana confirmed receipt.\n- 16:05 Closed the till.\n');
    clock.now = new Date(2026, 11, 5, 0, 10);
    expect((await store.appendDaily('books', ['Opened early.'])).path).toBe('daily/2026-12-05.md');
    await expect(store.appendDaily('books', ['   '])).rejects.toThrow();
  });

  it('is found by search and is never part of the prompt slice', async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', '- The owner prefers short answers.\n');
    await store.appendDaily('books', ['The zebra order arrived damaged.']);
    expect((await store.search('books', 'zebra'))[0]).toMatchObject({ path: 'daily/2026-12-04.md' });
    const slice = await store.promptSlice('books', 3000);
    expect(slice).toContain('short answers');
    expect(slice).not.toContain('zebra');
  });
});

describe('the prompt slice shows the newest first and favours what the owner wrote (P-269)', () => {
  const learned = (n: number): string => Array.from({ length: n }, (_v, i) => `- Learned fact number ${String(i + 1).padStart(3, '0')} about the business and how it runs day to day.`).join('\n');

  it('returns everything when it fits, under plain headings, with learned facts newest first', async () => {
    const store = open();
    await store.write('books', 'SOUL.md', 'Calm, brief, practical.\n');
    await store.write('books', 'USER.md', '## Preferences\nShort answers.\n');
    await store.write('books', 'MEMORY.md', `# Memory\n\n## Suppliers\nFlour comes from Hill Mill.\n\n${APP_HEADER}\n- Older fact.\n- Newer fact.\n`);
    const slice = await store.promptSlice('books', 3000);
    expect(slice).toBe(
      [
        '## Who you are\nCalm, brief, practical.',
        '## About the owner\n## Preferences\nShort answers.',
        '## What is known\n# Memory\n\n## Suppliers\nFlour comes from Hill Mill.\n\nLearned from conversations (newest first):\n- Newer fact.\n- Older fact.',
      ].join('\n\n'),
    );
    expect(slice.length).toBeLessThanOrEqual(3000);
    expect(await store.promptSlice('empty-bot', 3000)).toBe('');
  });

  it('with more than fits, shows what was just learned and leaves out the oldest, not the other way round', async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', `# Memory\n\n## Preferences\nThe owner wants short answers.\n\n${APP_HEADER}\n${learned(120)}\n`);
    const slice = await store.promptSlice('books', MEMORY_LIMITS.promptSliceChars);
    expect(slice.length).toBeLessThanOrEqual(MEMORY_LIMITS.promptSliceChars);
    // The earlier project showed the first 3,000 characters: fact 001 and never fact 120.
    expect(slice).toContain('number 120');
    expect(slice).toContain('number 119');
    expect(slice).not.toContain('number 001');
    expect(slice.indexOf('number 120')).toBeLessThan(slice.indexOf('number 119'));
    // What the owner wrote is still there, whole.
    expect(slice).toContain('## Preferences\nThe owner wants short answers.');
    expect(slice).toContain('memory_search finds the rest');
  });

  it("favours the owner's sections, but does not let them crowd out everything recent", () => {
    const owner = Array.from({ length: 12 }, (_v, i) => `## Section ${i + 1}\n${`Hand-written detail ${i + 1}. `.repeat(18)}`).join('\n\n');
    const slice = sliceForPrompt([{ path: 'MEMORY.md', content: `${owner}\n\n${APP_HEADER}\n${learned(40)}\n` }], 3000);
    expect(slice.length).toBeLessThanOrEqual(3000);
    // The newest of the owner's sections is in, whole; the newest learned facts are in too.
    expect(slice).toContain('## Section 12\n');
    expect(slice).toContain('number 040');
    // Within the owner's part, newer sections win over older ones.
    expect(slice).not.toContain('## Section 1\n');
    const ownerChars = slice.split('Learned from conversations')[0]!.length;
    expect(ownerChars).toBeGreaterThan(900);
    expect(ownerChars).toBeLessThan(2400);
  });

  it('never cuts a learned fact in half and never exceeds a small budget', () => {
    const content = `${APP_HEADER}\n${learned(50)}\n`;
    for (const budget of [200, 400, 800, 1500]) {
      const slice = sliceForPrompt([{ path: 'MEMORY.md', content }], budget);
      expect(slice.length).toBeLessThanOrEqual(budget);
      for (const line of slice.split('\n').filter((l) => l.startsWith('- '))) expect(line.endsWith('day to day.')).toBe(true);
    }
    expect(sliceForPrompt([{ path: 'MEMORY.md', content }], 0)).toBe('');
    expect(sliceForPrompt([{ path: 'MEMORY.md', content: '   \n' }], 500)).toBe('');
  });
});

describe('reset and export (M10)', () => {
  it("clears one scope's files and its waiting proposals, and leaves the others", async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', '- one\n');
    await store.appendDaily('books', ['Something happened.']);
    await store.write('mail', 'MEMORY.md', '- two\n');
    await store.propose({ scope: 'books', path: 'MEMORY.md', kind: 'append', facts: ['The owner prefers PDF.'], proposedBy: by });
    await store.propose({ scope: 'mail', path: 'MEMORY.md', kind: 'append', facts: ['The owner prefers email.'], proposedBy: by });
    await store.reset('books');
    expect(await store.list('books')).toEqual([]);
    expect(await store.search('books', 'one')).toEqual([]);
    expect((await store.list('mail')).map((e) => e.path)).toEqual(['MEMORY.md']);
    expect((await store.proposals()).map((p) => p.scope)).toEqual(['mail']);
    await expect(store.reset('../mail')).rejects.toThrow();
    expect((await store.list('mail')).length).toBe(1);
  });

  it('copies the files of a scope into a folder of their own and never over an earlier copy', async () => {
    const store = open();
    await store.write('books', 'MEMORY.md', '- one\n');
    await store.write('books', 'USER.md', 'About me\n');
    await store.appendDaily('books', ['Something happened.']);
    const out = join(dir, 'export');
    await mkdir(out);
    const written = await store.exportTo('books', out);
    expect(written.map((p) => p.slice(out.length + 1).replaceAll('\\', '/')).sort()).toEqual([
      'waivebot-memory-books/MEMORY.md',
      'waivebot-memory-books/USER.md',
      'waivebot-memory-books/daily/2026-12-04.md',
    ]);
    expect(await readFile(join(out, 'waivebot-memory-books', 'MEMORY.md'), 'utf8')).toBe('- one\n');
    const again = await store.exportTo('books', out);
    expect(again[0]).toContain('waivebot-memory-books-2');
    // The originals are untouched.
    expect((await store.read('books', 'MEMORY.md'))!.content).toBe('- one\n');
    await expect(store.exportTo('books', 'relative/folder')).rejects.toThrow();
  });
});

describe('the review queue is a versioned file (X-17)', () => {
  it('keeps proposals across a restart', async () => {
    const first = open();
    const proposal = await first.propose({ scope: 'books', path: 'MEMORY.md', kind: 'append', facts: ['The owner prefers PDF.'], proposedBy: by });
    first.close();
    const stored = JSON.parse(await readFile(join(dir, 'memory', 'proposals.json'), 'utf8')) as { version: number; proposals: { id: string }[] };
    expect(stored.version).toBe(PROPOSALS_VERSION);
    expect(stored.proposals.map((p) => p.id)).toEqual([proposal.id]);
    const second = open();
    expect((await second.proposals()).map((p) => p.id)).toEqual([proposal.id]);
    expect(await second.apply(proposal.id)).toBe(true);
  });

  it.each([
    ['a file written by a newer build', JSON.stringify({ version: PROPOSALS_VERSION + 1, proposals: [{ anything: true }] })],
    ['a damaged file', '{"version":1,"proposals":[{"id":'],
    ['a file of the wrong shape', JSON.stringify({ version: 1, proposals: [{ id: 'x', scope: '../etc', path: 'MEMORY.md' }] })],
  ])('sets %s aside instead of overwriting it, and starts with an empty queue', async (_name, text) => {
    await mkdir(join(dir, 'memory'), { recursive: true });
    await writeFile(join(dir, 'memory', 'proposals.json'), text);
    const store = open();
    expect(await store.proposals()).toEqual([]);
    await store.propose({ scope: 'books', path: 'MEMORY.md', kind: 'append', facts: ['The owner prefers PDF.'], proposedBy: by });
    const names = await readdir(join(dir, 'memory'));
    const aside = names.find((name) => name.startsWith('proposals.invalid-'));
    expect(aside).toBeDefined();
    expect(await readFile(join(dir, 'memory', aside!), 'utf8')).toBe(text);
    expect((await store.proposals()).length).toBe(1);
  });
});
