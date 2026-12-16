import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ftsQuery, MAIL_MIGRATIONS, MAIL_SCHEMA_VERSION, MailSchemaError, openMailStore } from '../../../src/agent-host/mail/store';
import type { MailStore, StoredAttachment, StoredMessage } from '../../../src/agent-host/mail/store';
import { openSqlite as openSqliteFile } from '../../../src/agent-host/storage/sqlite';
import { filesUnder } from './helpers';
import { makeTempDir, removeTempDir, trackOpened } from '../../fixtures/platform';

// Every database this file opens is closed before its folder is removed: on Windows an open one cannot be deleted.
const opened = trackOpened(openSqliteFile);
const openSqlite = opened.open;
const dir = makeTempDir('wb-mail-store-');
afterAll(() => {
  opened.closeAll();
  removeTempDir(dir);
});

const T0 = '2026-12-05T10:00:00.000Z';
const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

function message(id: string, over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    mailboxId: 'shop',
    messageId: id,
    rfcMessageId: `${id}@x.test`,
    references: [],
    threadKey: `m:${id}@x.test`,
    from: { name: 'Maria Lopez', address: 'maria@supplier.example.test' },
    to: [{ address: 'owner@shop.example.test' }],
    cc: [],
    subject: `Subject of ${id}`,
    receivedAt: T0,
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

const file = (partId: string, over: Partial<StoredAttachment> = {}): StoredAttachment => ({ partId, filename: `${partId}.txt`, declaredMime: 'text/plain', inline: false, sha256: 'a'.repeat(64), sizeBytes: 10, state: 'quarantined', ...over });

const fresh = (options: { fts?: boolean } = {}): MailStore => openMailStore(openSqlite(':memory:'), options);

describe('mail cache: layout and migration (X-17)', () => {
  it('a new file is created at the current version, with an index', () => {
    const store = fresh();
    expect(store.schemaVersion()).toBe(MAIL_SCHEMA_VERSION);
    expect(MAIL_SCHEMA_VERSION).toBe(MAIL_MIGRATIONS.length);
    expect(store.indexed()).toBe(true);
  });

  it('a file from every earlier version is brought up to date with its rows intact and indexed', () => {
    for (let from = 1; from < MAIL_MIGRATIONS.length; from += 1) {
      const path = join(dir, `v${from}.sqlite`);
      const old = openSqlite(path);
      old.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
      for (let step = 0; step < from; step += 1) (MAIL_MIGRATIONS[step] as (typeof MAIL_MIGRATIONS)[number])(old, true);
      old.prepare('INSERT INTO schema_version (version) VALUES (?)').run(from);
      // Rows written the way version 1 wrote them.
      const insert = `INSERT INTO messages (mailbox_id, message_id, rfc_message_id, refs, thread_key, from_name, from_address, to_json, cc_json, subject, received_at, labels_json, unread, body, links_json, withheld_rule, auth, auto_submitted, backfill, has_attachments)
        VALUES ('shop', ?, ?, '[]', ?, 'Maria', 'maria@supplier.example.test', '[]', '[]', ?, ?, '["INBOX"]', 1, ?, '[]', ?, 'dmarc', 0, 1, 1)`;
      old.prepare(insert).run('old1', 'old1@x.test', 'm:old1@x.test', 'Walnut boards', T0, 'About the walnut delivery', null);
      old.prepare(insert).run('old2', 'old2@x.test', 'm:old2@x.test', 'Your verification code', T0, 'The code is 123456 walnut', 'code-subject');
      old.prepare(`INSERT INTO attachments (mailbox_id, message_id, part_id, filename, declared_mime, inline, sha256, size_bytes, state, extracted_text) VALUES ('shop', 'old1', '2', 'pricelist.txt', 'text/plain', 0, ?, 9, 'extracted', 'mahogany 12 EUR')`).run('b'.repeat(64));
      old.prepare(`INSERT INTO mailboxes (id, cursor, first_sync_done) VALUES ('shop', '17', 1)`).run();
      // From version 2 on the index exists already, and that version filed each message it stored (never a withheld one).
      if (from >= 2) {
        old.exec(`INSERT INTO mail_fts (rowid, subject, sender, body, attachments)
          SELECT seq, subject, 'Maria ' || from_address, body, 'pricelist.txt mahogany 12 EUR' FROM messages WHERE message_id = 'old1'`);
      }
      old.close();

      const store = openMailStore(openSqlite(path));
      expect(store.schemaVersion(), `from v${from}`).toBe(MAIL_SCHEMA_VERSION);
      expect(store.mailbox('shop')).toMatchObject({ cursor: '17', firstSyncDone: true });
      expect(store.get('shop', 'old1')).toMatchObject({ subject: 'Walnut boards', auth: 'dmarc', backfill: true, hasAttachments: true });
      expect(store.get('shop', 'old2')?.withheld).toEqual({ ruleId: 'code-subject' });
      // The index was filled from what was there: bodies and attachment text, and never a withheld message.
      const find = (text: string): string[] => store.search({ mailboxIds: ['shop'], text, view: 'bot', limit: 10 }).rows.map((row) => row.messageId);
      expect(find('walnut')).toEqual(['old1']);
      expect(find('mahogany')).toEqual(['old1']);
      expect(find('verification')).toEqual([]);
      // What the new version added works on the migrated file.
      store.setSummary('shop', 'old1', 'h1', '{"x":1}');
      expect(store.summaryByHash('h1')).toBe('{"x":1}');
      // Version 3 (folders): mail kept before it has no folder, which means the inbox; it is found there,
      // is named on the server by its own id, and can be noted as moved without losing that id.
      const inFolder = (folder: string): string[] => store.search({ mailboxIds: ['shop'], folder, view: 'owner', limit: 10 }).rows.map((row) => row.messageId).sort();
      expect(inFolder('INBOX'), `from v${from}`).toEqual(['old1', 'old2']);
      expect(inFolder('Archive')).toEqual([]);
      expect(store.get('shop', 'old1')?.providerRef).toBeUndefined();
      expect(store.hasRef('shop', undefined, 'old1')).toBe(true);
      expect(store.folderState('shop', 'Archive')).toEqual({ cursor: null, firstSyncDone: false });
      store.setFolderCursor('shop', 'Archive', 'c1');
      store.markFolderSynced('shop', 'Archive');
      expect(store.folderState('shop', 'Archive')).toEqual({ cursor: 'c1', firstSyncDone: true });
      expect(store.relocate('shop', 'old1', { folder: 'Archive', providerRef: '9:1' })).toBe(true);
      expect(store.get('shop', 'old1')).toMatchObject({ messageId: 'old1', folder: 'Archive', providerRef: '9:1', subject: 'Walnut boards' });
      expect(inFolder('Archive')).toEqual(['old1']);
      expect(find('walnut')).toEqual(['old1']);
      // Version 4 (release of held mail): the message held before the update can be released by the owner afterwards.
      expect(store.releaseWithheld('shop', 'old2'), `from v${from}`).toBe('code-subject');
      expect(store.get('shop', 'old2')?.released).toEqual({ ruleId: 'code-subject' });
      expect(find('verification')).toEqual(['old2']);
      store.close();
    }
    expect(MAIL_MIGRATIONS.length).toBeGreaterThanOrEqual(3);
  });

  it('folders: a message is found by where the server holds it now, each folder keeps its own cursor, and an unticked folder is removed with its index rows', () => {
    const store = fresh();
    store.insert(message('1001:1', { folder: 'INBOX' }), []);
    store.insert(message('f-arch:2001:1', { folder: 'Archive', providerRef: '2001:1', subject: 'Archived walnut order' }), [file('1')]);
    store.insert(message('f-junk:3001:1', { folder: 'Junk', providerRef: '3001:1', subject: 'Cheap walnut pills' }), []);
    store.insert(message('f-arch:2001:2', { folder: 'Archive', providerRef: '2001:2', subject: 'Your verification code', withheld: { ruleId: 'code-subject' } }), []);
    // The same server number in two folders is two different messages.
    expect(store.hasRef('shop', 'Archive', '2001:1')).toBe(true);
    expect(store.hasRef('shop', 'INBOX', '2001:1')).toBe(false);
    expect(store.hasRef('shop', undefined, '1001:1')).toBe(true);
    expect(store.hasRef('shop', 'inbox', '1001:1')).toBe(true);
    const ids = (query: Partial<Parameters<MailStore['search']>[0]>): string[] => store.search({ mailboxIds: ['shop'], view: 'bot', limit: 10, ...query }).rows.map((row) => row.messageId).sort();
    expect(ids({ text: 'walnut' })).toEqual(['f-arch:2001:1', 'f-junk:3001:1']);
    expect(ids({ text: 'walnut', folder: 'Archive' })).toEqual(['f-arch:2001:1']);
    expect(ids({ folder: 'inbox' })).toEqual(['1001:1']);
    // Withheld is withheld in every folder: never in a bot's rows, only counted, and the count follows the folder asked for.
    expect(ids({ folder: 'Archive' })).toEqual(['f-arch:2001:1']);
    expect(store.withheldCount(['shop'])).toBe(1);
    expect(store.withheldCount(['shop'], undefined, undefined, 'Archive')).toBe(1);
    expect(store.withheldCount(['shop'], undefined, undefined, 'INBOX')).toBe(0);
    expect(ids({ folder: 'Archive', view: 'withheld' })).toEqual(['f-arch:2001:2']);

    store.setFolderCursor('shop', 'Archive', 'a');
    store.setFolderCursor('shop', 'Junk', 'j');
    store.setCursor('shop', 'inbox-cursor');
    expect(store.folderState('shop', 'Junk').cursor).toBe('j');
    expect(store.mailbox('shop').cursor).toBe('inbox-cursor');

    expect(store.dropFoldersExcept('shop', ['Archive'])).toEqual({ deleted: 1, hadFiles: false });
    expect(ids({ text: 'walnut' })).toEqual(['f-arch:2001:1']);
    expect(store.folderState('shop', 'Junk')).toEqual({ cursor: null, firstSyncDone: false });
    expect(store.folderState('shop', 'Archive').cursor).toBe('a');
    // The inbox is never dropped, whatever is ticked; a dropped folder with files says so.
    expect(store.dropFoldersExcept('shop', [])).toEqual({ deleted: 2, hadFiles: true });
    expect(ids({})).toEqual(['1001:1']);
    expect(store.allByRfcId('shop', '1001:1@x.test').map((row) => row.messageId)).toEqual(['1001:1']);
    expect(store.allByRfcId('shop', '')).toEqual([]);

    store.purge('shop');
    expect(store.folderState('shop', 'Archive').cursor).toBeNull();
  });

  it('opening twice changes nothing, and a file from a newer version is refused rather than written to', () => {
    const path = join(dir, 'twice.sqlite');
    const first = openMailStore(openSqlite(path));
    first.insert(message('a'), []);
    first.close();
    const second = openMailStore(openSqlite(path));
    expect(second.get('shop', 'a')?.subject).toBe('Subject of a');
    second.close();
    const db = openSqlite(path);
    db.exec(`UPDATE schema_version SET version = ${MAIL_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openMailStore(openSqlite(path))).toThrow(MailSchemaError);
  });
});

describe('mail cache: messages, threads and search (E5)', () => {
  it('stores a message once, with its attachments, and gives it back as it was', () => {
    const store = fresh();
    const full = message('a', { inReplyTo: 'root@x.test', references: ['root@x.test'], replyTo: { address: 'reply@supplier.example.test' }, links: [{ text: 'Open', href: 'https://a.test/', mismatch: false }], folder: 'INBOX', providerThreadId: 'T9', hasAttachments: true });
    expect(store.insert(full, [file('2'), file('3', { inline: true })])).toBe(true);
    expect(store.insert(full, [file('2')])).toBe(false);
    expect(store.get('shop', 'a')).toEqual(full);
    expect(store.attachments('shop', 'a').map((entry) => entry.partId)).toEqual(['2', '3']);
    expect(store.counts('shop')).toEqual({ messages: 1, withheld: 0 });
    expect(store.has('shop', 'a')).toBe(true);
    expect(store.has('other', 'a')).toBe(false);
  });

  it('finds by words in subject, sender, body and attachment text; newest first; with a page limit', () => {
    const store = fresh();
    store.insert(message('a', { subject: 'Oak shelves', text: 'Two shelves please', receivedAt: at(0) }), []);
    store.insert(message('b', { subject: 'Lamp', text: 'The lamp arrived broken', receivedAt: at(5), from: { name: 'Greta Olsen', address: 'greta@post.example.test' } }), []);
    store.insert(message('c', { subject: 'Invoice', text: 'see attached', receivedAt: at(9), hasAttachments: true }), [file('2', { filename: 'rechnung-oak.txt' })]);
    store.setAttachmentText('shop', 'c', '2', 'extracted', 'Total 1284.50 EUR for cedar');
    const find = (text: string): string[] => store.search({ mailboxIds: ['shop'], text, view: 'bot', limit: 10 }).rows.map((row) => row.messageId);
    expect(find('shelves')).toEqual(['a']);
    expect(find('greta')).toEqual(['b']);
    expect(find('cedar')).toEqual(['c']);
    expect(find('oak')).toEqual(['c', 'a']);
    expect(find('lamp broken')).toEqual(['b']);
    expect(find('shel')).toEqual(['a']);
    expect(find('"); DROP TABLE messages; --')).toEqual([]);
    expect(find('nothing-like-this')).toEqual([]);
    const page = store.search({ mailboxIds: ['shop'], view: 'bot', limit: 2 });
    expect(page.rows.map((row) => row.messageId)).toEqual(['c', 'b']);
    expect(page.more).toBe(true);
    expect(store.attachments('shop', 'c')[0]).toMatchObject({ state: 'extracted', extractedText: 'Total 1284.50 EUR for cedar' });
  });

  it('filters by sender, subject, label, time, unread and attachments, and only in the mailboxes asked for', () => {
    const store = fresh();
    store.insert(message('a', { receivedAt: at(0), labels: ['INBOX', 'Suppliers'], unread: false }), []);
    store.insert(message('b', { receivedAt: at(60), from: { address: 'jonas@kunde.example.test' }, subject: '100% wool_blend?', hasAttachments: true }), [file('2')]);
    store.insert(message('c', { mailboxId: 'other', receivedAt: at(61) }), []);
    const ids = (query: object): string[] => store.search({ mailboxIds: ['shop'], view: 'bot', limit: 10, ...query }).rows.map((row) => row.messageId);
    expect(ids({})).toEqual(['b', 'a']);
    expect(ids({ from: 'KUNDE.example' })).toEqual(['b']);
    expect(ids({ subject: '100%' })).toEqual(['b']);
    expect(ids({ subject: 'wool_' })).toEqual(['b']);
    expect(ids({ subject: '%' })).toEqual(['b']);
    expect(ids({ label: 'suppliers' })).toEqual(['a']);
    expect(ids({ label: 'supp' })).toEqual([]);
    expect(ids({ since: at(30) })).toEqual(['b']);
    expect(ids({ until: at(30) })).toEqual(['a']);
    expect(ids({ unreadOnly: true })).toEqual(['b']);
    expect(ids({ hasAttachment: true })).toEqual(['b']);
    expect(ids({ hasAttachment: false })).toEqual(['a']);
    expect(store.search({ mailboxIds: [], view: 'owner', limit: 10 }).rows).toEqual([]);
    expect(store.search({ mailboxIds: ['shop', 'other'], view: 'bot', limit: 10 }).rows).toHaveLength(3);
  });

  it('a withheld message is stored for the owner and is never in the index or in anything asked for a bot (E11)', () => {
    const store = fresh();
    store.insert(message('ok', { text: 'walnut delivery on Monday' }), []);
    store.insert(message('code', { subject: 'Your verification code', text: 'Your code is 482913 walnut', withheld: { ruleId: 'code-body' }, hasAttachments: true }), [file('2', { filename: 'walnut.txt' })]);
    store.setAttachmentText('shop', 'code', '2', 'extracted', 'walnut walnut');
    const bot = (text?: string): string[] => store.search({ mailboxIds: ['shop'], ...(text !== undefined ? { text } : {}), view: 'bot', limit: 10 }).rows.map((row) => row.messageId);
    expect(bot('walnut')).toEqual(['ok']);
    expect(bot('482913')).toEqual([]);
    expect(bot('verification')).toEqual([]);
    expect(bot()).toEqual(['ok']);
    // Not one index row carries it, whatever the query.
    const db = openSqlite(':memory:');
    const direct = openMailStore(db);
    direct.insert(message('code', { subject: 'Your verification code', text: 'Your code is 482913', withheld: { ruleId: 'code-body' } }), []);
    expect(db.prepare('SELECT COUNT(*) AS n FROM mail_fts').get()?.['n']).toBe(0);
    // No summary can be attached to it either.
    store.setSummary('shop', 'code', 'h', '{}');
    expect(store.get('shop', 'code')?.summaryJson).toBeUndefined();
    // The owner sees it, marked, and can find it by its subject.
    expect(store.search({ mailboxIds: ['shop'], view: 'owner', limit: 10 }).rows.map((row) => row.messageId).sort()).toEqual(['code', 'ok']);
    expect(store.search({ mailboxIds: ['shop'], view: 'withheld', limit: 10 }).rows.map((row) => row.withheld)).toEqual([{ ruleId: 'code-body' }]);
    expect(store.search({ mailboxIds: ['shop'], text: 'verification', view: 'owner', limit: 10 }).rows.map((row) => row.messageId)).toEqual(['code']);
    expect(store.withheldCount(['shop'])).toBe(1);
    expect(store.counts('shop')).toEqual({ messages: 2, withheld: 1 });
  });

  it('a held message the owner releases becomes an ordinary one: findable, in the index once, with the rule that held it kept', () => {
    const db = openSqlite(':memory:');
    const store = openMailStore(db);
    store.insert(message('talk', { subject: 'Re: verification code never arrived', text: 'I never got the walnut code', withheld: { ruleId: 'code-subject' }, hasAttachments: true }), [file('2', { filename: 'screenshot-pecan.txt' })]);
    store.setAttachmentText('shop', 'talk', '2', 'extracted', 'pecan pecan');
    const bot = (text: string): string[] => store.search({ mailboxIds: ['shop'], text, view: 'bot', limit: 10 }).rows.map((row) => row.messageId);
    expect(bot('walnut')).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM mail_fts').get()?.['n']).toBe(0);

    expect(store.releaseWithheld('shop', 'talk')).toBe('code-subject');
    const released = store.get('shop', 'talk');
    expect(released?.withheld).toBeUndefined();
    expect(released?.released).toEqual({ ruleId: 'code-subject' });
    expect(bot('walnut')).toEqual(['talk']);
    // Its attachment's name and text are in the index too, as for any other message.
    expect(bot('pecan')).toEqual(['talk']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM mail_fts').get()?.['n']).toBe(1);
    expect(store.counts('shop')).toEqual({ messages: 1, withheld: 0 });
    expect(store.search({ mailboxIds: ['shop'], view: 'withheld', limit: 10 }).rows).toEqual([]);
    // A summary can be kept for it now.
    store.setSummary('shop', 'talk', 'h', '{}');
    expect(store.get('shop', 'talk')?.summaryJson).toBe('{}');

    // Releasing again, or releasing what was never held or is not there, changes nothing.
    expect(store.releaseWithheld('shop', 'talk')).toBeNull();
    expect(store.releaseWithheld('shop', 'missing')).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM mail_fts').get()?.['n']).toBe(1);
    // The same delivered again by a re-sync is still stored once and stays released.
    expect(store.insert(message('talk', { subject: 'Re: verification code never arrived', text: 'I never got the walnut code', withheld: { ruleId: 'code-subject' } }), [])).toBe(false);
    expect(store.get('shop', 'talk')?.withheld).toBeUndefined();
  });

  it('works without the index, by reading, with the same answers', () => {
    const store = fresh({ fts: false });
    expect(store.indexed()).toBe(false);
    store.insert(message('a', { text: 'walnut delivery on Monday' }), [file('2', { filename: 'cedar-list.txt' })]);
    store.insert(message('code', { text: 'Your code is 482913 walnut', withheld: { ruleId: 'code-body' } }), []);
    const bot = (text: string): string[] => store.search({ mailboxIds: ['shop'], text, view: 'bot', limit: 10 }).rows.map((row) => row.messageId);
    expect(bot('walnut')).toEqual(['a']);
    expect(bot('cedar')).toEqual(['a']);
    expect(bot('482913')).toEqual([]);
    store.purge('shop');
    expect(store.counts('shop')).toEqual({ messages: 0, withheld: 0 });
  });

  it('keeps a thread together in time order and answers which thread a Message-ID is in', () => {
    const store = fresh();
    store.insert(message('r2', { threadKey: 'm:root@x.test', receivedAt: at(20) }), []);
    store.insert(message('root', { threadKey: 'm:root@x.test', rfcMessageId: 'root@x.test', receivedAt: at(0) }), []);
    store.insert(message('lone', { receivedAt: at(5) }), []);
    expect(store.thread('shop', 'm:root@x.test').map((row) => row.messageId)).toEqual(['root', 'r2']);
    expect(store.threadKeyOf('shop', 'root@x.test')).toBe('m:root@x.test');
    expect(store.threadKeyOf('shop', 'nope@x.test')).toBeUndefined();
    expect(store.byRfcId('shop', 'root@x.test')?.messageId).toBe('root');
  });

  it('updates flags, removes one message with its index row, and builds an index query from plain words', () => {
    const store = fresh();
    store.insert(message('a', { text: 'walnut' }), [file('2')]);
    expect(store.updateFlags('shop', 'a', ['Archive'], false)).toBe(true);
    expect(store.get('shop', 'a')).toMatchObject({ labels: ['Archive'], unread: false });
    expect(store.updateFlags('shop', 'zz', [], false)).toBe(false);
    expect(store.remove('shop', 'a')).toBe(true);
    expect(store.remove('shop', 'a')).toBe(false);
    expect(store.search({ mailboxIds: ['shop'], text: 'walnut', view: 'bot', limit: 5 }).rows).toEqual([]);
    expect(store.attachments('shop', 'a')).toEqual([]);
    expect(ftsQuery('oak "shelves" AND')).toBe('"oak" AND "shelves" AND "AND"*');
    expect(ftsQuery('  ***  ')).toBeNull();
  });
});

describe('mail cache: retention and purge (E5)', () => {
  it('deletes what is older than the window with its index rows, and says whether files went with it', () => {
    const store = fresh();
    store.insert(message('old', { receivedAt: at(-600), text: 'walnut old' }), [file('2')]);
    store.insert(message('old2', { receivedAt: at(-500), text: 'walnut older' }), []);
    store.insert(message('new', { receivedAt: at(0), text: 'walnut new' }), [file('2', { sha256: 'c'.repeat(64) })]);
    expect(store.deleteOlderThan('shop', at(-60))).toEqual({ deleted: 2, hadFiles: true });
    expect(store.search({ mailboxIds: ['shop'], text: 'walnut', view: 'bot', limit: 5 }).rows.map((row) => row.messageId)).toEqual(['new']);
    expect(store.keptFiles('shop')).toEqual([{ sha256: 'c'.repeat(64), sizeBytes: 10 }]);
    expect(store.deleteOlderThan('shop', at(-60))).toEqual({ deleted: 0, hadFiles: false });
  });

  it('after a purge no trace of a message is left in the database file, its journal or its index', () => {
    const folder = join(dir, 'purge');
    const path = join(folder, 'cache.sqlite');
    const store = openMailStore(openSqlite(path));
    const canary = 'ZEBRAFINCH-CANARY-7731';
    for (let n = 0; n < 40; n += 1) {
      store.insert(message(`m${n}`, { subject: `${canary} subject ${n}`, text: `${canary} ${'filler words to make pages. '.repeat(40)}`, from: { name: canary, address: 'canary@x.test' } }), [file('2', { filename: `${canary}.txt` })]);
      store.setAttachmentText('shop', `m${n}`, '2', 'extracted', `${canary} in the attachment`);
      store.setSummary('shop', `m${n}`, `hash${n}`, JSON.stringify({ summary: canary }));
    }
    store.insert(message('keep', { mailboxId: 'other', text: 'another mailbox stays' }), []);
    store.setCursor('shop', canary);
    const before = filesUnder(folder).some((entry) => entry.bytes.includes(canary));
    expect(before).toBe(true);

    store.purge('shop');

    for (const entry of filesUnder(folder)) expect(entry.bytes.includes(canary), entry.path).toBe(false);
    expect(store.counts('shop')).toEqual({ messages: 0, withheld: 0 });
    expect(store.mailbox('shop')).toEqual({ id: 'shop', cursor: null, firstSyncDone: false });
    expect(store.get('other', 'keep')?.text).toBe('another mailbox stays');
    expect(store.search({ mailboxIds: ['shop', 'other'], text: canary, view: 'owner', limit: 5 }).rows).toEqual([]);
    store.close();
    for (const entry of filesUnder(folder)) expect(entry.bytes.includes(canary), entry.path).toBe(false);
    // Database files written and read back whole: 1 to 2 seconds on the hosted Windows machine, and 7 once.
  }, 30_000);
});
