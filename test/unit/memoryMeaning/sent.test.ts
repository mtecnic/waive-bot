import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MEANING_WAITS } from '../../../src/agent-host/memory/meaning';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import type { MeaningModel } from '../../../src/shared/meaning';
import { WAIT } from '../../fixtures/waits';
import { HOSTED_MODEL, LOCAL_MODEL, rig, withClock } from './rig';
import type { Rig, RigOptions } from './rig';

// What leaves this computer: only what is in the files at that moment, to the service that is chosen at that
// moment, and only where the owner was told it goes.
const rigs: Rig[] = [];
const open = async (options: RigOptions = {}): Promise<Rig> => {
  const made = await rig(options);
  rigs.push(made);
  return made;
};
afterEach(async () => {
  vi.restoreAllMocks();
  for (const made of rigs.splice(0)) await made.end();
});

const QUESTION = 'what did the customer complain about?';
const KELLER = '- Mrs. Keller was unhappy with a late delivery';
const FILES = { 'books/MEMORY.md': `${KELLER}\n- Likes tea\n`, 'mail/MEMORY.md': '- Mail is read at nine\n', 'shared/MEMORY.md': '- The office has a puppy\n' };
const notes = (n: number): string => Array.from({ length: n }, (_, i) => `- Note number ${i}`).join('\n');
const scopesIn = (dir: string): string[] => {
  const db = openSqlite(join(dir, 'vectors.sqlite'));
  try {
    return db.prepare('SELECT DISTINCT scope FROM memory_vectors ORDER BY scope').all().map((row) => String(row['scope']));
  } finally {
    db.close();
  }
};
/** Something that is waited for, until it is let go. */
const gate = (): { passed: Promise<void>; reached: Promise<void>; wait(): Promise<void>; go(): void } => {
  let go: () => void = () => undefined;
  let arrive: () => void = () => undefined;
  const passed = new Promise<void>((resolve) => (go = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return {
    passed,
    reached,
    go,
    wait: () => {
      arrive();
      return passed;
    },
  };
};
const real = Date.now.bind(Date);
/** The clock shows this much more for as long as the test runs; timers are left alone. */
const later = (ms: number): void => {
  vi.spyOn(Date, 'now').mockImplementation(() => real() + ms);
};

describe('a line that was deleted is not sent any more', () => {
  it.each([
    ['in the app, while it waited behind a bot', async (r: Rig) => void (await r.store.write('books', 'MEMORY.md', '- Likes tea\n', (await r.store.read('books', 'MEMORY.md'))?.hash))],
    ['in another program, while it waited behind a bot', (r: Rig) => Promise.resolve(writeFileSync(join(r.dir, 'books', 'MEMORY.md'), '- Likes tea\n', 'utf8'))],
  ])('%s', async (_name, erase) => {
    const bot = gate();
    const r = await open({ files: { 'books/MEMORY.md': '- The alarm code is 4711\n- Likes tea\n' }, model: HOSTED_MODEL, start: false, yieldToChat: () => bot.wait() });
    r.meaning.start();
    await bot.reached;
    await erase(r);
    bot.go();
    await r.meaning.settled();
    expect(r.service.texts()).toEqual(['Likes tea']);
    expect(r.meaning.status()).toMatchObject({ lines: 1, ready: 1 });
  });

  it('while other lines were being sent', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(40) }, model: HOSTED_MODEL, start: false });
    r.service.behave = () => void (r.service.calls.length === 1 && writeFileSync(join(r.dir, 'books', 'MEMORY.md'), notes(35), 'utf8')) as undefined;
    r.meaning.start();
    await r.meaning.settled();
    expect(r.service.calls.map((call) => call.input.length)).toEqual([32, 3]);
  });
});

describe('the choice is changed while a search is under way', () => {
  const points: [string, (r: Rig, at: ReturnType<typeof gate>) => void][] = [
    [
      'looks up the words',
      (r, at) => {
        const real = r.store.search.bind(r.store);
        vi.spyOn(r.store, 'search').mockImplementationOnce(async (...args) => {
          const found = await real(...args);
          await at.wait();
          return found;
        });
      },
    ],
    ['waits for the usage to be read', (r, at) => void vi.spyOn(r.meter, 'ready').mockImplementationOnce(() => at.wait())],
    ['reads the files after the answer', (r, at) => {
      const real = r.store.snapshot.bind(r.store);
      vi.spyOn(r.store, 'snapshot').mockImplementationOnce(async (...args) => {
        const found = await real(...args);
        await at.wait();
        return found;
      });
    }],
  ];
  const changes: [string, (r: Rig) => Promise<void>][] = [
    ['the service is switched off', (r) => r.change((s) => (s.providers = s.providers.map((p) => (p.id === 'hosted' ? { ...p, enabled: false } : p))))],
    ['finding by meaning is switched off', (r) => r.change((s) => delete s.roles.memory)],
    ['the app closes', async (r) => {
      await r.meaning.stop();
      r.meaning.close();
    }],
  ];
  it.each(points.flatMap(([when, hold]) => changes.map(([what, change]) => [what, when, hold, change] as const)))('%s while it %s: the question goes nowhere, and no index is opened or made', async (_what, when, hold, change) => {
    const opened: string[] = [];
    const r = await open({
      files: FILES,
      model: HOSTED_MODEL,
      openDb: (file) => {
        opened.push(file);
        return openSqlite(file);
      },
    });
    const at = gate();
    hold(r, at);
    const sent = r.service.calls.length;
    const search = r.meaning.search('books', QUESTION);
    await at.reached;
    await change(r);
    const there = existsSync(join(r.dir, 'vectors.sqlite'));
    const before = opened.length;
    at.go();
    // The words answer, as always.
    expect(await search).toEqual(await r.store.search('books', QUESTION));
    await r.meaning.settled();
    // Where it was asked before the change, that is all that was asked.
    expect(r.service.calls.length - sent).toBe(when.startsWith('reads') ? 1 : 0);
    expect(opened).toHaveLength(before);
    expect(existsSync(join(r.dir, 'vectors.sqlite'))).toBe(there);
  });

  it('another model is chosen: the question does not go to the old one, and the memory is sent once to the new one', async () => {
    const r = await open({ files: { ...FILES, 'books/USER.md': notes(50) }, model: LOCAL_MODEL });
    const at = gate();
    points[0]![1](r, at);
    const search = r.meaning.search('books', QUESTION);
    await at.reached;
    await r.change((s) => (s.roles.memory = HOSTED_MODEL));
    at.go();
    await search;
    await r.meaning.settled();
    expect(r.service.texts()).not.toContain(QUESTION);
    expect(r.service.calls.filter((call) => call.format === 'openai').flatMap((call) => call.input)).toHaveLength(54);
    expect((await r.meaning.search('books', QUESTION)).some((hit) => hit.snippet === KELLER)).toBe(true);
  });

  it('it waits for the key: the question goes nowhere', async () => {
    const at = gate();
    let hold = false;
    const r = await open({
      files: FILES,
      model: HOSTED_MODEL,
      access: async () => {
        if (hold) await at.wait();
        return { apiKey: 'k', fetch: r.service.fetch };
      },
      start: false,
    });
    r.meaning.start();
    await r.meaning.settled();
    hold = true;
    const search = r.meaning.search('books', QUESTION);
    await at.reached;
    const off = r.change((s) => (s.providers = s.providers.filter((p) => p.id !== 'hosted')));
    at.go();
    await off;
    await search;
    expect(r.service.texts()).not.toContain(QUESTION);
  });
});

describe('the memory of a bot that is not there any more', () => {
  it('is never sent, and leaves the index with the bot', async () => {
    const r = await open({ files: { ...FILES, 'gone/MEMORY.md': '- Of a bot that was deleted\n' }, model: HOSTED_MODEL });
    expect(r.service.texts().sort()).toEqual(['Likes tea', 'Mail is read at nine', 'Mrs. Keller was unhappy with a late delivery', 'The office has a puppy']);
    expect(r.meaning.status()).toMatchObject({ lines: 4, ready: 4 });
    await r.change((s) => (s.bots = s.bots.filter((bot) => bot.id !== 'mail')));
    expect(scopesIn(r.dir)).toEqual(['books', 'shared']);
    expect(r.meaning.status()).toMatchObject({ lines: 3, ready: 3 });
    // A new bot's memory is sent like any other.
    await r.change((s) => (s.bots = [...s.bots, { ...s.bots[0]!, id: 'gone' }]));
    expect(r.service.texts().at(-1)).toBe('Of a bot that was deleted');
  });

  it('is not sent either when the bot is deleted while the lines of others are', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(32), 'mail/MEMORY.md': '- Mail is read at nine\n' }, model: HOSTED_MODEL, start: false });
    r.service.behave = () => {
      if (r.service.calls.length === 1) r.settings = { ...r.settings, bots: r.settings.bots.filter((bot) => bot.id !== 'mail') };
      return undefined;
    };
    r.meaning.start();
    await r.meaning.settled();
    expect(r.service.texts()).toHaveLength(32);
    expect(r.service.texts()).not.toContain('Mail is read at nine');
  });
});

describe('a bot is deleted in the middle of the look before a request', () => {
  it('has none of its lines in that request', async () => {
    const daily = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`books/daily/2026-12-${String(i + 1).padStart(2, '0')}.md`, `- Entry ${i}\n`]));
    const r = await open({ files: { ...daily, 'mail/MEMORY.md': '- Mail is read at nine\n' }, model: HOSTED_MODEL, start: false });
    // Every look at the clock finds that 10 ms went by, so that the look at the files stops after every file.
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + (ahead += 10));
    const read = r.store.snapshot.bind(r.store);
    let looks = 0;
    vi.spyOn(r.store, 'snapshot').mockImplementation(async (...args) => {
      const found = await read(...args);
      looks += 1;
      if (looks === 2) {
        setImmediate(() => {
          r.settings = { ...r.settings, bots: r.settings.bots.filter((bot) => bot.id !== 'mail') };
          r.meaning.settingsChanged();
        });
      }
      return found;
    });
    r.meaning.start();
    await r.meaning.settled();
    expect(looks).toBeGreaterThan(2);
    expect(r.service.texts()).toHaveLength(12);
    expect(r.service.texts()).not.toContain('Mail is read at nine');
  });
});

describe('searches and a service that is no use right now', () => {
  const by = { botId: 'books', runId: 'r', taskId: 't', sessionId: 's' };

  it('an answer that cannot be used is not asked for again before the usual wait is over, which gets longer', async () => {
    await withClock(async (pass) => {
      const r = await rig({ files: FILES, model: HOSTED_MODEL, start: false, waits: { ...MEANING_WAITS, startMs: 0 } });
      r.meaning.start();
      await vi.waitFor(async () => {
        await pass(1);
        expect(r.meaning.status().ready).toBe(4);
      }, WAIT);
      r.service.behave = () => ({ kind: 'body', body: `{"data":[${'[],'.repeat(1000)}[]]}` });
      const sent = r.service.calls.length;
      for (let i = 0; i < 120; i += 1) {
        await r.meaning.search('books', QUESTION, undefined, by);
        await pass(30_000);
      }
      // An hour, a question every 30 seconds. The waits are 0.5, 1, 2, 5, 15 and 30 minutes.
      expect(r.service.calls.length - sent).toBeLessThanOrEqual(14);
      await r.end();
    });
  });

  it('"come back in an hour" holds for searches too, and opening the page sends one word at most', async () => {
    const r = await open({ files: FILES, model: HOSTED_MODEL });
    r.service.behave = () => ({ kind: 'status', status: 429, headers: { 'retry-after': '3600' } });
    const sent = r.service.calls.length;
    for (let i = 0; i < 10; i += 1) expect(await r.meaning.search('books', QUESTION, undefined, by)).toEqual(await r.store.search('books', QUESTION));
    expect(r.service.calls).toHaveLength(sent + 1);
    later(60_000);
    r.meaning.look();
    // Whoever searches in that moment does not take part in it.
    await r.meaning.search('books', QUESTION, undefined, by);
    await r.meaning.settled();
    expect(r.service.calls.slice(sent + 1).map((call) => call.input)).toEqual([['memory']]);
    for (let i = 0; i < 10; i += 1) await r.meaning.search('books', QUESTION, undefined, by);
    expect(r.service.calls).toHaveLength(sent + 2);
    later(3_700_000);
    r.service.behave = () => undefined;
    expect((await r.meaning.search('books', QUESTION, undefined, by)).some((hit) => hit.snippet === KELLER)).toBe(true);
  });

  it('"Pause all bots" stops a question that waits for its key, and cuts off one that is under way', async () => {
    const at = gate();
    let hold = false;
    const r = await open({
      files: FILES,
      model: HOSTED_MODEL,
      access: async () => {
        if (hold) await at.wait();
        return { apiKey: 'k', fetch: r.service.fetch };
      },
      start: false,
    });
    r.meaning.start();
    await r.meaning.settled();
    const plain = await r.store.search('books', QUESTION);
    const pause = (on: boolean): Promise<void> => r.change((s) => (s.background.paused = on));

    hold = true;
    const waits = r.meaning.search('books', QUESTION);
    await at.reached;
    const paused = pause(true);
    at.go();
    await paused;
    expect(await waits).toEqual(plain);
    expect(r.service.texts()).not.toContain(QUESTION);

    hold = false;
    await pause(false);
    r.service.behave = () => ({ kind: 'hang' });
    const begun = performance.now();
    const underWay = r.meaning.search('books', QUESTION);
    await vi.waitFor(() => expect(r.service.texts()).toContain(QUESTION), WAIT);
    await pause(true);
    expect(await underWay).toEqual(plain);
    expect(performance.now() - begun).toBeLessThan(1500);
    expect(r.service.cutOff).toBe(1);
    // Asked for and not waited for: it may have been charged.
    expect(r.used.at(-1)).toMatchObject({ outcome: 'aborted' });
    expect(r.used.at(-1)!.input).toBeGreaterThan(0);
    // And it goes on afterwards.
    r.service.behave = () => undefined;
    await pause(false);
    expect((await r.meaning.search('books', QUESTION)).some((hit) => hit.snippet === KELLER)).toBe(true);
  });
});

describe('vectors of another length, found out by a search', () => {
  it('ends the look at the files that is going on, and no line is missing afterwards', async () => {
    const daily = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`books/daily/2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}.md`, `- Entry ${i}\n`]));
    const answer = gate();
    const r = await open({
      files: { 'books/MEMORY.md': `${KELLER}\n`, ...daily },
      model: LOCAL_MODEL,
      // The answer to the question is held back until the look at the files is under way.
      access: () =>
        Promise.resolve({
          apiKey: null,
          fetch: async (input: string | URL | Request, init?: RequestInit) => {
            const response = await r.service.fetch(input, init);
            if (String(init?.body).includes(QUESTION)) await answer.wait();
            return response;
          },
        }),
      start: false,
    });
    r.meaning.start();
    await r.meaning.settled();
    expect(r.meaning.status().ready).toBe(61);
    // The model behind the name was replaced.
    r.service.dim += 4;
    const search = r.meaning.search('books', QUESTION);
    await answer.reached;
    // Every look at the clock finds that 10 ms went by, so that the look at the files stops after every file.
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + (ahead += 10));
    const read = r.store.snapshot.bind(r.store);
    vi.spyOn(r.store, 'snapshot').mockImplementationOnce(async (...args) => {
      const found = await read(...args);
      setImmediate(() => setImmediate(() => setImmediate(answer.go)));
      return found;
    });
    writeFileSync(join(r.dir, 'books', 'USER.md'), '- One more\n', 'utf8');
    r.meaning.memoryChanged();
    await search;
    await r.meaning.settled();
    expect(r.meaning.status()).toMatchObject({ lines: 62, ready: 62, trouble: null });
    const db = openSqlite(join(r.dir, 'vectors.sqlite'));
    expect(db.prepare('SELECT dim, count(*) AS n FROM memory_vectors GROUP BY dim').all()).toEqual([{ dim: r.service.dim, n: 62 }]);
    db.close();
    expect((await r.meaning.search('books', QUESTION)).some((hit) => hit.snippet === KELLER)).toBe(true);
  });
});

describe('a model that ran here when it was picked and is passed on to the internet later', () => {
  const PASSED_ON = [{ id: 'nomic-embed-text:latest', remoteHost: 'https://gateway.example.net:443' }];
  const offer = (host: string): MeaningModel => ({ ref: LOCAL_MODEL, name: 'nomic-embed-text:latest', service: 'Ollama', where: 'online', host, passedOn: true });

  const isOff = async (r: Rig, sent: number): Promise<void> => {
    expect(r.service.calls).toHaveLength(sent);
    expect(r.switchedOff).toEqual([LOCAL_MODEL]);
    expect(r.meaning.status()).toMatchObject({ model: null, passedOnBy: 'Ollama' });
    expect(existsSync(join(r.dir, 'vectors.sqlite'))).toBe(false);
    expect(await r.meaning.search('books', QUESTION)).toEqual(await r.store.search('books', QUESTION));
    expect(r.service.calls).toHaveLength(sent);
  };

  it.each([['with a new line to send', '- One more\n'], ['with nothing to send', '']])('is switched off at the next start, before anything is sent: %s', async (_name, more) => {
    const r = await open({ files: FILES, model: LOCAL_MODEL });
    expect(r.service.shown).toHaveLength(1);
    const sent = r.service.calls.length;
    r.service.models = PASSED_ON;
    writeFileSync(join(r.dir, 'books', 'USER.md'), more, 'utf8');
    await r.restart();
    await isOff(r, sent);
  });

  it.each<[string, (r: Rig) => Promise<unknown>]>([
    ['a line is new', (r) => r.put('books', 'USER.md', '- One more\n')],
    ['somebody searches', (r) => r.meaning.search('books', QUESTION)],
  ])('is found out in a running app after an hour, when %s', async (_name, next) => {
    const r = await open({ files: FILES, model: LOCAL_MODEL });
    // Not at every request: once in an hour.
    await r.meaning.search('books', QUESTION);
    await r.put('books', 'SOUL.md', '- Be kind\n');
    expect(r.service.shown).toHaveLength(1);
    const sent = r.service.calls.length;
    r.service.models = PASSED_ON;
    later(3_600_001);
    await next(r);
    await r.meaning.settled();
    await isOff(r, sent);
  });

  it('stays off until the settings say so too, and on when the owner picks it knowing that', async () => {
    const r = await open({ files: FILES, model: LOCAL_MODEL, switchOff: () => undefined });
    const sent = r.service.calls.length;
    r.service.models = PASSED_ON;
    await r.restart();
    // The settings still name it: something else in them was saved meanwhile. That the page has a list by now that
    // says where the model runs is no yes to it.
    r.meaning.listed([offer('gateway.example.net')]);
    await r.change((s) => (s.background.paused = false));
    expect(r.service.calls).toHaveLength(sent);
    expect(r.meaning.status().passedOnBy).toBe('Ollama');

    await r.change((s) => delete s.roles.memory);
    r.meaning.listed([offer('gateway.example.net')]);
    await r.change((s) => (s.roles.memory = LOCAL_MODEL));
    expect(r.meaning.status()).toMatchObject({ model: LOCAL_MODEL, ready: 4, trouble: null, passedOnBy: null });
    // That was said for this host and holds at the next start, and for no other one.
    await r.restart();
    expect(r.meaning.status()).toMatchObject({ model: LOCAL_MODEL, ready: 4 });
    const again = r.service.calls.length;
    r.service.models = [{ ...PASSED_ON[0]!, remoteHost: 'https://other.example.org' }];
    await r.restart();
    expect(r.service.calls).toHaveLength(again);
    expect(r.meaning.status()).toMatchObject({ model: null, passedOnBy: 'Ollama' });
  });

  it('sends nothing while Ollama does not say where the model runs', async () => {
    const r = await open({ files: FILES, model: LOCAL_MODEL, start: false });
    r.service.showFails = true;
    r.meaning.start();
    await r.meaning.settled();
    expect(r.service.calls).toEqual([]);
    expect(r.meaning.status()).toMatchObject({ model: LOCAL_MODEL, ready: 0, trouble: 'unreachable' });
  });
});
