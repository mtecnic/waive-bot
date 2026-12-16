import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openMailStore } from '../../../src/agent-host/mail/store';
import type { StoredMessage } from '../../../src/agent-host/mail/store';
import { STORE_BATCH, SYNC_PAGE } from '../../../src/agent-host/mail/sync';
import { openSqlite as openSqliteFile } from '../../../src/agent-host/storage/sqlite';
import type { SqliteDb } from '../../../src/agent-host/storage/sqlite';
import { makeTempDir, removeTempDir, removeTempDirAsync, trackOpened } from '../../fixtures/platform';
import { at, eml, failure, rig } from './helpers';
import type { FakeMessage, Rig } from './helpers';

/**
 * New mail is written to the store a batch at a time (MailStore.insertMany). These tests hold the batch to
 * what one write per message gave: the same threads, the same "stored once", and nothing lost when a fetch
 * stops half way.
 */

const opened = trackOpened(openSqliteFile);
const storeDir = makeTempDir('wb-mail-batch-store-');
afterAll(() => {
  opened.closeAll();
  removeTempDir(storeDir);
});

function stored(id: string, over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    mailboxId: 'shop',
    messageId: id,
    rfcMessageId: `${id}@x.test`,
    references: [],
    threadKey: `m:${id}@x.test`,
    from: { address: 'maria@supplier.example.test' },
    to: [{ address: 'owner@shop.example.test' }],
    cc: [],
    subject: `Subject of ${id}`,
    receivedAt: '2026-12-05T10:00:00.000Z',
    labels: ['INBOX'],
    unread: true,
    text: `Body of ${id}`,
    links: [],
    auth: 'no:not-passed',
    autoSubmitted: false,
    backfill: false,
    hasAttachments: false,
    ...over,
  };
}

/** Counts the commits a database is asked for, by its own words. */
function counting(db: SqliteDb): { db: SqliteDb; commits: () => number } {
  let commits = 0;
  return {
    db: {
      ...db,
      transaction: <T>(fn: () => T): T => {
        commits += 1;
        return db.transaction(fn);
      },
    },
    commits: () => commits,
  };
}

describe('mail store: several messages in one write', () => {
  it('stores them all with one commit, gives back the new ones in order, and leaves out what was already there', () => {
    const counted = counting(opened.open(':memory:'));
    const store = openMailStore(counted.db);
    expect(store.insert(stored('b'), [])).toBe(true);
    const before = counted.commits();
    const fresh = store.insertMany([{ message: stored('a'), attachments: [] }, { message: stored('b'), attachments: [] }, { message: stored('c'), attachments: [] }]);
    expect(fresh.map((message) => message.messageId)).toEqual(['a', 'c']);
    // One transaction opened from outside; the three inside it join it (the store's own `insert` asks for one each).
    expect(counted.commits() - before).toBe(1 + 3);
    expect(store.counts('shop').messages).toBe(3);
    expect(store.search({ mailboxIds: ['shop'], text: 'Body', view: 'owner', limit: 10 }).rows.map((message) => message.messageId).sort()).toEqual(['a', 'b', 'c']);
    expect(store.insertMany([])).toEqual([]);
  });

  it('is all or nothing: when one of them cannot be stored, none of the batch is kept', () => {
    const store = openMailStore(opened.open(':memory:'));
    // A value the database refuses to bind: the second message cannot be written.
    const broken = { ...stored('bad'), subject: Symbol('not a text') as unknown as string };
    expect(() => store.insertMany([{ message: stored('ok'), attachments: [] }, { message: broken, attachments: [] }])).toThrow();
    expect(store.has('shop', 'ok')).toBe(false);
    expect(store.counts('shop').messages).toBe(0);
  });
});

describe('mail fetching: batches behave as single writes did', () => {
  let dir: string;
  let made: Rig[] = [];
  beforeEach(() => {
    dir = makeTempDir('wb-mail-batch-');
    made = [];
  });
  afterEach(async () => {
    for (const one of made) await one.service.stop();
    await removeTempDirAsync(dir);
  });
  const make = (messages: FakeMessage[]): Rig => {
    const one = rig(dir, { messages });
    made.push(one);
    return one;
  };
  const msg = (id: string, fields: Parameters<typeof eml>[0] = {}): FakeMessage => ({ id, raw: eml({ id, ...fields }), receivedAt: at(10) });
  const idOf = (n: number): string => `<m${String(n)}@test.example.test>`;

  it('a long conversation stays one thread, across messages that wait in the same batch and across batches', async () => {
    // More than one batch and less than one page: each message answers the one before it and names only that one.
    const total = STORE_BATCH + 12;
    expect(total).toBeLessThan(SYNC_PAGE);
    const r = make(Array.from({ length: total }, (_, n) => msg(`m${String(n)}`, { subject: n === 0 ? 'Oak shelves' : 'Re: Oak shelves', ...(n > 0 ? { headers: [`In-Reply-To: ${idOf(n - 1)}`, `References: ${idOf(n - 1)}`] } : {}) })));
    await r.sync();
    const list = await r.service.ownerList({ mailboxId: 'shop', limit: 100 });
    expect(list).toHaveLength(total);
    expect(new Set(list.map((message) => message.threadKey)).size).toBe(1);
  });

  it('a message listed twice in one page is stored once', async () => {
    const r = make([msg('a'), msg('b')]);
    const listing = r.box.sync.bind(r.box);
    r.box.sync = async (cursor, opts, signal) => {
      const page = await listing(cursor, opts, signal);
      return { ...page, added: [...page.added, ...page.added] };
    };
    await r.sync();
    expect((await r.service.ownerList({ limit: 20 })).map((message) => message.messageId).sort()).toEqual(['a', 'b']);
    expect(r.service.status()[0]).toMatchObject({ messages: 2 });
  });

  it('a fetch that stops half way keeps what it had fetched, and the next one fetches only the rest', async () => {
    const r = make(Array.from({ length: 10 }, (_, n) => msg(`m${String(n)}`)));
    const fetching = r.box.fetchRaw.bind(r.box);
    let failAt: string | null = 'm6';
    r.box.fetchRaw = (ref, signal) => (ref.id === failAt ? Promise.reject(failure('unavailable')) : fetching(ref, signal));
    await r.sync();
    // Six were fetched before the server went away: they are kept, though their batch was not full.
    expect(r.service.status()[0]).toMatchObject({ messages: 6 });
    expect(r.service.status()[0]?.state).not.toBe('ok');
    failAt = null;
    r.box.fetchCalls.length = 0;
    r.state.now += 60 * 60_000;
    await r.sync();
    expect(r.service.status()[0]).toMatchObject({ state: 'ok', messages: 10 });
    expect(r.box.fetchCalls.sort()).toEqual(['m6', 'm7', 'm8', 'm9']);
  });
});
