import { link, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OUTBOX_MIGRATIONS, OUTBOX_SCHEMA_VERSION, OutboxSchemaError, localDayKey, mirrorTimeoutMs, openOutboxStore, safeFileName } from '../../../src/agent-host/mail/outbox';
import type { StoredDraft } from '../../../src/agent-host/mail/outbox';
import { buildSendPayload, canonicalAddresses, hashPayload } from '../../../src/agent-host/mail/payload';
import { openSqlite as openSqliteFile } from '../../../src/agent-host/storage/sqlite';
import { payloadHash } from '../../../src/main/approvals/hash';
import { MailSendPayload } from '../../../src/shared/mail';
import { FULL_GRANT, SHOP, createRig, sha } from './rig';
import type { Rig } from './rig';
import { NO_SYMLINKS, removeTempDirAsync, trackOpened } from '../../fixtures/platform';

// Every database this file opens is closed before its folder is removed: on Windows an open one cannot be deleted.
const opened = trackOpened(openSqliteFile);
const openSqlite = opened.open;

describe('outbox store: layout and migration (X-17)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wb-outbox-'));
  });
  afterEach(async () => {
    opened.closeAll();
    await removeTempDirAsync(dir);
  });

  it('X-17: a new file is created at the current version', () => {
    const store = openOutboxStore(openSqlite(join(dir, 'outbox.sqlite')));
    expect(store.schemaVersion()).toBe(OUTBOX_SCHEMA_VERSION);
    expect(OUTBOX_MIGRATIONS).toHaveLength(OUTBOX_SCHEMA_VERSION);
    store.close();
  });

  it('L4, M3: the store knows the place a file from a mail was handed over to, without regard to case, and which messages it sent, per mailbox', () => {
    const store = openOutboxStore(openSqlite(join(dir, 'outbox.sqlite')));
    store.addRelease({ sha256: 'a'.repeat(64), botId: 'assistant', ref: { mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1' }, path: '/ws/from-mail/Invoice.pdf', at: '2026-06-01T10:00:00.000Z' });
    expect(store.isReleasedPath('/ws/from-mail/Invoice.pdf', 'assistant')).toBe(true);
    // Windows and a Mac open the same file under both spellings.
    expect(store.isReleasedPath('/WS/From-Mail/INVOICE.PDF', 'assistant')).toBe(true);
    expect(store.isReleasedPath('/ws/from-mail/Invoice.pdf', 'clerk')).toBe(false);
    expect(store.isReleasedPath('/ws/from-mail/Invoice-2.pdf', 'assistant')).toBe(false);
    expect(store.isReleasedPath('', 'assistant')).toBe(false);

    // N6: with a message that was sent goes what the mail service said about it: its own id, and for a password
    // mailbox the folder the copy was filed in. Nothing of the kind for a service that says nothing.
    store.logSend({ draftId: 'd1', mailboxId: 'shop', payloadHash: 'f'.repeat(64), messageId: 'one@shop.test', sentAt: '2026-06-01T10:00:00.000Z', serverId: '1700000000:12', serverFolder: 'Sent' });
    store.logSend({ draftId: 'd2', mailboxId: 'shop', payloadHash: 'f'.repeat(64), messageId: 'two@shop.test', sentAt: '2026-06-01T10:01:00.000Z', serverId: '18c2f0a1b2c3d4e5' });
    store.logSend({ draftId: 'd3', mailboxId: 'shop', payloadHash: 'f'.repeat(64), messageId: 'three@shop.test', sentAt: '2026-06-01T10:02:00.000Z' });
    expect(store.sentRecord('shop', 'one@shop.test')).toEqual({ serverId: '1700000000:12', folder: 'Sent' });
    expect(store.sentRecord('shop', 'two@shop.test')).toEqual({ serverId: '18c2f0a1b2c3d4e5' });
    expect(store.sentRecord('shop', 'three@shop.test')).toEqual({});
    expect(store.sentRecord('office', 'one@shop.test')).toBeNull();
    expect(store.sentRecord('shop', 'four@shop.test')).toBeNull();
    expect(store.sentRecord('shop', '')).toBeNull();
    expect(store.sendLog('shop').map((row) => [row.messageId, row.serverId, row.serverFolder])).toEqual([['one@shop.test', '1700000000:12', 'Sent'], ['two@shop.test', '18c2f0a1b2c3d4e5', undefined], ['three@shop.test', undefined, undefined]]);
    store.close();
  });

  it('X-17: a file from version 1 is brought up to date with its drafts and releases intact, and what version 2 added works on it', () => {
    const file = join(dir, 'outbox.sqlite');
    const old = openSqlite(file);
    old.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    old.exec(OUTBOX_MIGRATIONS[0] as string);
    old.exec('INSERT INTO schema_version (version) VALUES (1)');
    old
      .prepare('INSERT INTO drafts (id, mailbox_id, bot_id, recipients, subject, body, in_reply_to, attachments, state, note, server_draft_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('d-old', 'shop', 'assistant', JSON.stringify({ to: ['a@x.test'], cc: [], bcc: ['b@x.test'] }), 'Kept', 'From the old layout', null, '[]', 'draft', null, 'srv-1', '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z');
    old.prepare('INSERT INTO releases (sha256, bot_id, mailbox_id, message_id, attachment_id, path, released_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('a'.repeat(64), 'assistant', 'shop', 'm1', 'a1', '/ws/x.pdf', '2026-05-01T00:00:00.000Z');
    old.close();

    const store = openOutboxStore(openSqlite(file));
    expect(store.schemaVersion()).toBe(3);
    expect(store.get('d-old')).toEqual({ id: 'd-old', mailboxId: 'shop', botId: 'assistant', to: ['a@x.test'], cc: [], bcc: ['b@x.test'], subject: 'Kept', text: 'From the old layout', attachments: [], state: 'draft', updatedAt: '2026-05-01T00:00:00.000Z', serverDraftId: 'srv-1' });
    expect(store.isReleased('a'.repeat(64), 'assistant')).toBe(true);
    // What the newer layout added.
    const draft = store.get('d-old') as StoredDraft;
    store.put({ ...draft, askedHash: 'f'.repeat(64) }, draft.updatedAt);
    expect(store.byAskedHash('f'.repeat(64)).map((row) => row.id)).toEqual(['d-old']);
    expect(store.takeSendSlot('shop', 1, new Date('2026-06-01T10:00:00'))).toEqual({ ok: true, count: 1 });
    store.logSend({ draftId: 'd-old', mailboxId: 'shop', payloadHash: 'f'.repeat(64), messageId: 'x@shop.test', sentAt: '2026-06-01T10:00:00.000Z' });
    expect(store.sendLog('shop')).toHaveLength(1);
    // What version 3 added: a message sent before it has no place on record, and so is nobody's own.
    expect(store.sentRecord('shop', 'x@shop.test')).toEqual({});
    store.close();
    // Opening it again changes nothing.
    const again = openOutboxStore(openSqlite(file));
    expect(again.schemaVersion()).toBe(3);
    expect(again.list()).toHaveLength(1);
    again.close();
  });

  it('X-17: a file from a newer build is not opened', () => {
    const file = join(dir, 'outbox.sqlite');
    const db = openSqlite(file);
    db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    db.exec(`INSERT INTO schema_version (version) VALUES (${OUTBOX_SCHEMA_VERSION + 1})`);
    db.close();
    expect(() => openOutboxStore(openSqlite(file))).toThrow(OutboxSchemaError);
  });

  it('P-322: the per-mailbox counter belongs to a local day, opens with the first send and is not moved by later ones', () => {
    const db = openSqlite(join(dir, 'outbox.sqlite'));
    const store = openOutboxStore(db);
    const window = (): unknown => db.prepare('SELECT window_day, window_opened_at, count FROM send_counts WHERE mailbox_id = ?').get('shop');
    const first = new Date('2026-06-01T08:00:00');
    expect(store.sentToday('shop', first)).toBe(0);
    expect(window()).toBeUndefined();
    expect(store.takeSendSlot('shop', 2, first)).toEqual({ ok: true, count: 1 });
    expect(store.takeSendSlot('shop', 2, new Date('2026-06-01T20:00:00'))).toEqual({ ok: true, count: 2 });
    expect(window()).toEqual({ window_day: '2026-06-01', window_opened_at: first.toISOString(), count: 2 });
    expect(store.takeSendSlot('shop', 2, new Date('2026-06-01T23:59:59'))).toEqual({ ok: false, count: 2 });
    // After midnight the old row is still there, read as "nothing yet today", until a send replaces it.
    const next = new Date('2026-06-02T00:00:01');
    expect(localDayKey(next)).toBe('2026-06-02');
    expect(store.sentToday('shop', next)).toBe(0);
    expect(window()).toMatchObject({ window_day: '2026-06-01', count: 2 });
    expect(store.takeSendSlot('shop', 2, next)).toEqual({ ok: true, count: 1 });
    expect(window()).toEqual({ window_day: '2026-06-02', window_opened_at: next.toISOString(), count: 1 });
    store.refundSendSlot('shop', next);
    expect(store.sentToday('shop', next)).toBe(0);
    // Another mailbox has its own count.
    expect(store.takeSendSlot('accounts', 1, next)).toEqual({ ok: true, count: 1 });
    store.close();
  });
});

describe('the canonical payload (E9)', () => {
  const facts = () => ({ replyInThread: true, autoSubmittedThread: false, references: [] });
  const draft = { mailboxId: 'shop', to: ['Zed@X.test', 'amy@x.test', 'AMY@x.test '], cc: ['Bo@x.test'], bcc: [] as string[], subject: 'S', text: 'T' };

  it('addresses are lower-cased, listed once and sorted, so the order a bot wrote them in does not matter', () => {
    expect(canonicalAddresses(draft.to)).toEqual(['amy@x.test', 'zed@x.test']);
    const a = buildSendPayload({ draft, from: 'Owner@Shop.test', attachments: [], threadFacts: facts });
    const b = buildSendPayload({ draft: { ...draft, to: ['amy@x.test', 'zed@x.test'] }, from: 'owner@shop.test', attachments: [], threadFacts: facts });
    expect(a.payload).toEqual(b.payload);
    expect(MailSendPayload.safeParse(a.payload).success).toBe(true);
    expect(a.payload.from).toBe('owner@shop.test');
    expect('inReplyTo' in a.payload).toBe(false);
  });

  it('the host hashes a payload exactly as the approvals inbox does', () => {
    const built = buildSendPayload({ draft: { ...draft, inReplyTo: 'm1' }, from: 'owner@shop.test', attachments: [{ name: 'a.pdf', sizeBytes: 3, sha256: 'a'.repeat(64) }], threadFacts: facts });
    expect(hashPayload(built.payload)).toBe(payloadHash(built.payload));
    // A file nobody said is the bot's own counts as not its own (read by learned trust only).
    expect(built.facts).toEqual({ mail: { replyInThread: true, autoSubmittedThread: false, attachmentsOwn: false } });
    const own = buildSendPayload({ draft: { ...draft, inReplyTo: 'm1' }, from: 'owner@shop.test', attachments: [{ name: 'a.pdf', sizeBytes: 3, sha256: 'a'.repeat(64), own: true }], threadFacts: () => ({ ...facts(), latestInboundFrom: ' Dana@Supplier.test ' }) });
    expect(own.facts).toEqual({ mail: { replyInThread: true, autoSubmittedThread: false, attachmentsOwn: true, latestInboundFrom: 'dana@supplier.test' } });
    // Neither is part of what the approval is bound to.
    expect(hashPayload(own.payload)).toBe(hashPayload(built.payload));
    const nobody = buildSendPayload({ draft: { ...draft, inReplyTo: 'm1' }, from: 'owner@shop.test', attachments: [], threadFacts: () => ({ ...facts(), latestInboundFrom: null }) });
    expect(nobody.facts).toEqual({ mail: { replyInThread: true, autoSubmittedThread: false, latestInboundFrom: null } });
  });

  it('every part of the message changes the hash', () => {
    const base = { draft: { ...draft, inReplyTo: 'm1' }, from: 'owner@shop.test', attachments: [{ name: 'a.pdf', sizeBytes: 3, sha256: 'a'.repeat(64) }], threadFacts: facts };
    const hash = (over: Partial<typeof base>): string => hashPayload(buildSendPayload({ ...base, ...over }).payload);
    const original = hash({});
    const changed = [
      hash({ draft: { ...base.draft, to: ['amy@x.test'] } }),
      hash({ draft: { ...base.draft, cc: [] } }),
      hash({ draft: { ...base.draft, bcc: ['hidden@x.test'] } }),
      hash({ draft: { ...base.draft, subject: 'S.' } }),
      hash({ draft: { ...base.draft, text: 'T ' } }),
      hash({ draft: { ...base.draft, inReplyTo: 'm2' } }),
      hash({ from: 'other@shop.test' }),
      hash({ attachments: [{ name: 'a.pdf', sizeBytes: 3, sha256: 'b'.repeat(64) }] }),
      hash({ attachments: [{ name: 'b.pdf', sizeBytes: 3, sha256: 'a'.repeat(64) }] }),
      hash({ attachments: [] }),
    ];
    expect(new Set([original, ...changed]).size).toBe(changed.length + 1);
  });

  it('a draft with nobody to send to cannot be put to the owner, and a store that cannot answer is never "a reply"', () => {
    expect(() => buildSendPayload({ draft: { ...draft, to: [], cc: [] }, from: 'owner@shop.test', attachments: [], threadFacts: facts })).toThrow('nobody to send to');
    const broken = buildSendPayload({
      draft: { ...draft, inReplyTo: 'm1' },
      from: 'owner@shop.test',
      attachments: [],
      threadFacts: () => {
        throw new Error('store closed');
      },
    });
    expect(broken.facts).toEqual({ mail: { replyInThread: false, autoSubmittedThread: true } });
  });
});

describe('drafts and outgoing files (E15, E18)', () => {
  let rig: Rig;
  beforeEach(async () => {
    rig = await createRig();
  });
  afterEach(async () => {
    await rig.close();
  });

  const EDIT = { mailboxId: 'shop', to: ['a@x.test'], cc: [], bcc: [], subject: 's', text: 't' };
  const newDraft = () => rig.outbox.save(EDIT, 'bot', 'assistant');
  const attach = (id: string, path: string) => rig.call('mail_attach', { draft_id: id, path });

  it('E15: a file inside the workspace can be attached, and is recorded by the hash of its bytes', async () => {
    const draft = await newDraft();
    await mkdir(join(rig.ws(), 'out'));
    await writeFile(join(rig.ws(), 'out', 'quote.txt'), 'forty boxes');
    const result = await attach(draft.id, 'out/quote.txt');
    expect(result.ok).toBe(true);
    expect((await rig.outbox.get(draft.id))?.attachments).toEqual([{ name: 'quote.txt', path: join(rig.ws(), 'out', 'quote.txt'), sizeBytes: 11, sha256: sha('forty boxes') }]);
    // Attaching the same bytes twice does not double the file.
    await attach(draft.id, 'out/quote.txt');
    expect((await rig.outbox.get(draft.id))?.attachments).toHaveLength(1);
  });

  it('E15: a path outside the allowed roots is refused, written plainly, with "..", or as an absolute path', async () => {
    const draft = await newDraft();
    await writeFile(join(rig.dir, 'outside.txt'), 'private');
    await mkdir(join(rig.dir, 'approvals'), { recursive: true });
    await writeFile(join(rig.dir, 'approvals', 'grants.json'), '{}');
    for (const path of [join(rig.dir, 'outside.txt'), '../../outside.txt', 'sub/../../../outside.txt', join(rig.dir, 'approvals', 'grants.json'), '/etc/hostname']) {
      const result = await attach(draft.id, path);
      expect(result.ok, path).toBe(false);
      expect(result.status, path).toBe('policy_refused');
      expect(result.modelText, path).toContain('outside the folders this bot may use');
    }
    expect((await rig.outbox.get(draft.id))?.attachments).toEqual([]);
    expect(rig.requests).toEqual([]);
  });

  it.skipIf(NO_SYMLINKS)('E15: a link inside the workspace that leads outside is refused, as a file and as a folder', async () => {
    const draft = await newDraft();
    await mkdir(join(rig.dir, 'private'));
    await writeFile(join(rig.dir, 'private', 'ledger.csv'), 'secret,figures');
    await symlink(join(rig.dir, 'private', 'ledger.csv'), join(rig.ws(), 'ledger.csv'));
    await symlink(join(rig.dir, 'private'), join(rig.ws(), 'shared'));
    for (const path of ['ledger.csv', 'shared/ledger.csv']) {
      const result = await attach(draft.id, path);
      expect(result.ok, path).toBe(false);
      expect(result.modelText, path).toContain('outside the folders this bot may use');
    }
    // The outbox's own door refuses it too, whoever calls it.
    await expect(rig.outbox.attach(draft.id, { abs: join(rig.ws(), 'ledger.csv'), name: 'ledger.csv' }, 'assistant')).rejects.toThrow('outside the folders');
    await expect(rig.outbox.attach(draft.id, { abs: join(rig.dir, 'private', 'ledger.csv'), name: 'ledger.csv' }, 'assistant')).rejects.toThrow('outside the folders');
    expect((await rig.outbox.get(draft.id))?.attachments).toEqual([]);
  });

  it('E15: a folder the owner approved for this bot counts, and only for this bot', async () => {
    await mkdir(join(rig.dir, 'invoices'));
    await writeFile(join(rig.dir, 'invoices', 'inv-7.pdf'), '%PDF invoice');
    const draft = await newDraft();
    expect((await attach(draft.id, join(rig.dir, 'invoices', 'inv-7.pdf'))).ok).toBe(false);
    rig.state.settings = { ...rig.state.settings, bots: rig.state.settings.bots.map((bot) => ({ ...bot, extraFolders: [{ path: join(rig.dir, 'invoices'), write: false }] })) };
    expect((await attach(draft.id, join(rig.dir, 'invoices', 'inv-7.pdf'))).ok).toBe(true);
  });

  it('E15: a folder, a missing file and a file over the size limit are refused', async () => {
    const draft = await newDraft();
    await mkdir(join(rig.ws(), 'folder'));
    expect((await attach(draft.id, 'folder')).modelText).toContain('not a file');
    expect((await attach(draft.id, 'nothing-here.txt')).ok).toBe(false);
    rig.state.settings = { ...rig.state.settings, attachments: { ...rig.state.settings.attachments, maxFileMb: 1 } };
    await writeFile(join(rig.ws(), 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
    expect((await attach(draft.id, 'big.bin')).modelText).toContain('larger than 1 MB');
    expect((await rig.outbox.get(draft.id))?.attachments).toEqual([]);
  });

  it('E15: a hard link or a renamed copy of a quarantined mail attachment is recognised by its content', async () => {
    const bytes = Buffer.from('bytes a stranger sent');
    await rig.quarantine.service.put(bytes, { kind: 'mail', mailboxId: 'shop' });
    await writeFile(join(rig.ws(), 'a.dat'), bytes);
    await link(join(rig.ws(), 'a.dat'), join(rig.ws(), 'holiday-photos.txt'));
    const draft = await newDraft();
    for (const path of ['a.dat', 'holiday-photos.txt']) expect((await attach(draft.id, path)).modelText, path).toContain('arrived by mail');
    // Released to another bot is not released to this one.
    rig.mail.attachmentRefs.set('shop/m1/a1', { sha256: sha(bytes), filename: 'a.txt', sniff: { detected: 'txt', declared: 'txt', mismatch: false, macro: false, encrypted: false, sizeBytes: bytes.byteLength, sha256: sha(bytes) }, state: 'extracted' });
    rig.state.settings = { ...rig.state.settings, bots: [...rig.state.settings.bots, { ...(rig.state.settings.bots[0] as (typeof rig.state.settings.bots)[number]), id: 'clerk', name: 'Clerk' }] };
    await mkdir(rig.ws('clerk'), { recursive: true });
    expect(await rig.outbox.release({ mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1' }, 'clerk')).toMatchObject({ ok: true });
    expect((await attach(draft.id, 'a.dat')).ok).toBe(false);
  });

  it('a file is taken off by name or hash, and that is a change like any other', async () => {
    const draft = await newDraft();
    await writeFile(join(rig.ws(), 'one.txt'), '1');
    await writeFile(join(rig.ws(), 'two.txt'), '2');
    await attach(draft.id, 'one.txt');
    await attach(draft.id, 'two.txt');
    expect((await rig.call('mail_attach', { draft_id: draft.id, remove: 'one.txt' })).ok).toBe(true);
    expect((await rig.call('mail_attach', { draft_id: draft.id, remove: sha('2') })).ok).toBe(true);
    expect((await rig.outbox.get(draft.id))?.attachments).toEqual([]);
    expect((await rig.call('mail_attach', { draft_id: draft.id, remove: 'one.txt' })).ok).toBe(false);
    expect((await rig.call('mail_attach', { draft_id: draft.id })).ok).toBe(false);
    expect((await rig.call('mail_attach', { draft_id: draft.id, path: 'one.txt', remove: 'two.txt' })).ok).toBe(false);
  });

  it('E9: any edit, by the bot or by the owner, changes what the draft hashes to', async () => {
    const draft = await newDraft();
    const before = hashPayload((await rig.outbox.payloadFor(draft.id)).payload);
    await rig.outbox.save({ ...EDIT, id: draft.id, text: 't.' }, 'owner');
    const afterOwner = hashPayload((await rig.outbox.payloadFor(draft.id)).payload);
    await rig.outbox.save({ ...EDIT, id: draft.id, text: 't.', bcc: ['quiet@x.test'] }, 'bot', 'assistant');
    const afterBot = hashPayload((await rig.outbox.payloadFor(draft.id)).payload);
    expect(new Set([before, afterOwner, afterBot]).size).toBe(3);
    // The owner's edit does not make the draft the owner's: the bot that wrote it can still send it.
    expect((await rig.outbox.get(draft.id))?.botId).toBe('assistant');
  });

  it('refuses a draft for a mailbox the bot may not draft for, an unknown mailbox, a bad address and a sent message', async () => {
    rig.setMail({ mailboxes: [{ ...SHOP, grants: [{ ...FULL_GRANT, draft: false }] }] });
    await expect(newDraft()).rejects.toThrow('may not write drafts');
    await expect(rig.outbox.save({ ...EDIT, mailboxId: 'nosuch' }, 'owner')).rejects.toThrow('not connected');
    await expect(rig.outbox.save({ ...EDIT, to: ['not an address'] }, 'owner')).rejects.toThrow('cannot be saved');
    await expect(rig.outbox.save({ ...EDIT, id: 'd-gone' }, 'owner')).rejects.toThrow('no longer exists');
  });

  it('E18: discarding a draft removes the copy in the mailbox and leaves one row; purging a mailbox clears its drafts', async () => {
    const draft = await rig.outbox.save(EDIT, 'owner');
    await rig.outbox.idle();
    expect(rig.mail.serverDrafts.size).toBe(1);
    await rig.outbox.discard(draft.id);
    await rig.outbox.idle();
    expect(rig.mail.serverDrafts.size).toBe(0);
    expect(await rig.outbox.list()).toEqual([]);
    expect(rig.audit.filter((row) => row.kind === 'mail').map((row) => row.status)).toEqual(['draft-created', 'draft-discarded']);
    expect(rig.audit.every((row) => row.botId === undefined)).toBe(true);
    await rig.outbox.save(EDIT, 'owner');
    await rig.outbox.purgeMailbox('shop');
    expect(await rig.outbox.list()).toEqual([]);
  });

  it('saving a draft does not wait for the mail server, and a server that fails costs only the copy', async () => {
    let release: (() => void) | undefined;
    const real = rig.mail.service.connector;
    rig.mail.service.connector = (id) => ({
      ...real(id),
      saveDraft: () =>
        new Promise((_resolve, reject) => {
          release = () => reject(new Error('the server went away'));
        }),
    });
    const draft = await rig.outbox.save(EDIT, 'owner');
    expect(draft.state).toBe('draft');
    expect(await rig.outbox.list()).toHaveLength(1);
    release?.();
    await rig.outbox.idle();
    expect(rig.logs.join('\n')).toContain('Drafts folder');
    expect((await rig.outbox.get(draft.id))?.state).toBe('draft');
  });

  it('the copy is handed over with the parts it was composed from, and a large one is given longer to arrive', async () => {
    const seen: { bytes: number; source: unknown }[] = [];
    const real = rig.mail.service.connector;
    rig.mail.service.connector = (id) => ({
      ...real(id),
      saveDraft: (raw, _existing, _signal, source) => {
        seen.push({ bytes: raw.byteLength, source });
        return Promise.resolve({ draftId: 'srv-1' });
      },
    });
    await rig.outbox.save(EDIT, 'owner');
    await rig.outbox.idle();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.source).toMatchObject({ subject: EDIT.subject, text: EDIT.text, attachments: [] });
    // Twenty seconds for a small one; a second more for every 64 KiB; never more than ten minutes more.
    expect(mirrorTimeoutMs(0)).toBe(20_000);
    expect(mirrorTimeoutMs(8 * 1024 * 1024)).toBe(20_000 + 128_000);
    expect(mirrorTimeoutMs(10 ** 12)).toBe(20_000 + 600_000);
  });

  it('keeps a released file\'s name safe for any folder', () => {
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('.hidden')).toBe('hidden');
    expect(safeFileName('a:b*c?.pdf')).toBe('a_b_c_.pdf');
    expect(safeFileName('   ')).toBe('attachment');
  });
});
