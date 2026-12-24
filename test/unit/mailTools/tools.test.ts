import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import { refusalText } from '../../../src/agent-host/tools/refusals';
import { FULL_GRANT, MAIL_TOOL_NAMES, SHOP, SUMMARY, createRig, meta, sha, sniffOf } from './rig';
import type { Rig } from './rig';

let rig: Rig;
afterEach(async () => {
  await rig.close();
});

const offered = (r: Rig, botId = 'assistant'): string[] => r.registry.definitions(r.offer(botId)).map((definition) => definition.name);

describe('mail tools: offered only where granted (E6, P-325, E4)', () => {
  it('E6/P-325: a bot with no mailbox is offered no mail tool, and a forged call is answered as a tool that does not exist', async () => {
    rig = await createRig({ mail: { mailboxes: [{ ...SHOP, grants: [] }] } });
    expect(offered(rig)).toEqual([]);
    for (const name of MAIL_TOOL_NAMES) {
      const result = await rig.call(name, { draft_id: 'd-1', message_id: 'm1', attachment_id: 'a1', message_ids: ['m1'], to: ['a@x.test'], subject: 's', text: 't', mark_read: true });
      expect(result.status, name).toBe('unknown_tool');
      expect(result.modelText, name).toBe(refusalText('unknownTool'));
    }
    expect(rig.requests).toEqual([]);
    expect(rig.mail.sent).toEqual([]);
  });

  it('E6/P-325: each tool appears exactly when its own use is granted for some mailbox', async () => {
    rig = await createRig({ mail: { mailboxes: [{ ...SHOP, grants: [{ botId: 'assistant', read: true }] }] } });
    expect(offered(rig)).toEqual(['mail_search', 'mail_read', 'mail_attachment']);
    rig.setMail({ mailboxes: [{ ...SHOP, grants: [{ botId: 'assistant', read: true, draft: true }] }] });
    expect(offered(rig)).toEqual(['mail_search', 'mail_read', 'mail_attachment', 'mail_draft', 'mail_attach']);
    rig.setMail({ mailboxes: [{ ...SHOP, grants: [FULL_GRANT] }] });
    expect(offered(rig)).toEqual([...MAIL_TOOL_NAMES]);
    // A grant never reaches past what the mailbox was connected for.
    rig.setMail({ mailboxes: [{ ...SHOP, features: { organise: false, send: false, calendar: false }, grants: [FULL_GRANT] }] });
    expect(offered(rig)).not.toContain('mail_send');
    expect(offered(rig)).not.toContain('mail_organise');
    // Switching the mailbox off takes every mail tool away again.
    rig.setMail({ mailboxes: [{ ...SHOP, enabled: false, grants: [FULL_GRANT] }] });
    expect(offered(rig)).toEqual([]);
  });

  it('E6/P-325: a bot that was not given the send tool cannot send a draft by calling it anyway', async () => {
    rig = await createRig({ mail: { mailboxes: [{ ...SHOP, grants: [{ botId: 'assistant', read: true, draft: true }] }] } });
    const draft = await rig.outbox.save({ mailboxId: 'shop', to: ['a@x.test'], cc: [], bcc: [], subject: 's', text: 't' }, 'bot', 'assistant');
    const result = await rig.call('mail_send', { draft_id: draft.id });
    expect(result.status).toBe('unknown_tool');
    expect(rig.mail.sent).toEqual([]);
    expect(rig.requests).toEqual([]);
  });

  it('E4: the grant is checked again for the mailbox a call names, not just for "some mailbox"', async () => {
    const other = { ...SHOP, id: 'accounts', address: 'accounts@shop.test', grants: [] };
    rig = await createRig({ mail: { mailboxes: [SHOP, other] } });
    rig.mail.rows = [meta()];
    expect((await rig.call('mail_search', { mailbox: 'shop' })).ok).toBe(true);
    for (const [name, args] of [
      ['mail_search', { mailbox: 'accounts' }],
      ['mail_read', { mailbox: 'accounts', message_id: 'm1' }],
      ['mail_attachment', { mailbox: 'accounts', message_id: 'm1', attachment_id: 'a1' }],
      ['mail_organise', { mailbox: 'accounts', message_ids: ['m1'], mark_read: true }],
      ['mail_draft', { mailbox: 'accounts', to: ['a@x.test'], subject: 's', text: 't' }],
      ['mail_search', { mailbox: 'nosuch' }],
    ] as const) {
      const result = await rig.call(name, args);
      expect(result.ok, name).toBe(false);
      expect(result.status, name).toBe('policy_refused');
      expect(result.modelText, name).toContain('may not');
    }
    expect(rig.mail.organised).toEqual([]);
    expect(await rig.outbox.list()).toEqual([]);
  });

  it('E4: another bot cannot see, change, attach to or send a draft it did not write', async () => {
    rig = await createRig({
      bots: [{}, { id: 'clerk', name: 'Clerk' }],
      mail: { mailboxes: [{ ...SHOP, grants: [FULL_GRANT, { ...FULL_GRANT, botId: 'clerk' }] }] },
    });
    const draft = await rig.outbox.save({ mailboxId: 'shop', to: ['a@x.test'], cc: [], bcc: [], subject: 'mine', text: 't' }, 'bot', 'assistant');
    for (const [name, args] of [
      ['mail_send', { draft_id: draft.id }],
      ['mail_draft', { draft_id: draft.id, to: ['evil@x.test'], subject: 's', text: 't' }],
      ['mail_attach', { draft_id: draft.id, remove: 'x' }],
    ] as const) {
      const result = await rig.call(name, args, {}, 'clerk');
      expect(result.ok, name).toBe(false);
      expect(result.modelText, name).toContain('no draft with that id');
    }
    expect((await rig.outbox.get(draft.id))?.to).toEqual(['a@x.test']);
    expect(rig.mail.sent).toEqual([]);
  });

  it('the mailbox may be left out when the bot has exactly one, and must be named when it has several', async () => {
    rig = await createRig();
    rig.mail.rows = [meta()];
    expect((await rig.call('mail_search', {})).ok).toBe(true);
    rig.setMail({ mailboxes: [SHOP, { ...SHOP, id: 'accounts', address: 'accounts@shop.test' }] });
    const unclear = await rig.call('mail_search', {});
    expect(unclear.ok).toBe(false);
    expect(unclear.modelText).toContain('shop, accounts');
  });

  it('X-26: every mail tool definition a bot is sent has a handler that runs', async () => {
    rig = await createRig();
    const definitions = rig.registry.definitions(rig.offer());
    expect(definitions.map((definition) => definition.name)).toEqual([...MAIL_TOOL_NAMES]);
    for (const definition of definitions) {
      const spec = rig.registry.get(definition.name);
      expect(typeof spec?.run, definition.name).toBe('function');
      expect(spec?.category, definition.name).toBe('mail');
      expect(spec?.contentKind, definition.name).toBe('external');
      // The one that can save a file into the bot's folder says so, and waits its turn there.
      expect(spec?.writesFiles === true, definition.name).toBe(definition.name === 'mail_attachment');
      // Anything that changes something has an approval rule; without one the executor refuses it.
      if (spec?.effect === 'write') expect(typeof spec.approval, definition.name).toBe('function');
      // And the handler answers a call rather than throwing "not implemented".
      const result = await rig.call(definition.name, {});
      expect(result.status, definition.name).not.toBe('unknown_tool');
    }
  });
});

describe('mail tools: reading (E6, P-321, X-05)', () => {
  beforeEach(async () => {
    rig = await createRig();
  });

  it('E3: a search can be narrowed to one kept folder; a folder that is not kept is a failure that says so, never "no mail"', async () => {
    await rig.close();
    rig = await createRig({ mail: { mailboxes: [{ ...SHOP, folders: ['Customers', 'Проекты'] }] } });
    rig.mail.rows = [meta()];
    expect((await rig.call('mail_search', { text: 'delivery', folder: 'Customers' })).ok).toBe(true);
    expect((await rig.call('mail_search', { folder: 'inbox' })).ok).toBe(true);
    expect((await rig.call('mail_search', { folder: ' Проекты ' })).ok).toBe(true);
    expect((await rig.call('mail_search', {})).ok).toBe(true);
    expect(rig.mail.searches.map((query) => query.folder)).toEqual(['Customers', 'inbox', 'Проекты', undefined]);

    rig.mail.rows = [];
    const notKept = await rig.call('mail_search', { folder: 'Junk' });
    expect(notKept.ok).toBe(false);
    expect(notKept.modelText).toContain('is not kept on this computer');
    expect(notKept.modelText).toContain('This says nothing about what is in it');
    expect(notKept.modelText).toContain('"INBOX", "Customers", "Проекты"');
    expect(notKept.modelText).not.toMatch(/No message in mailbox/);
    // The mailbox was not even asked.
    expect(rig.mail.searches).toHaveLength(4);
  });

  it('X-05: addresses come through exactly as they are, and the result is framed as data from outside', async () => {
    rig.mail.rows = [meta({ cc: [{ address: 'Accounts+Invoices@Supplier.test' }] })];
    const result = await rig.call('mail_search', { text: 'delivery' });
    expect(result.ok).toBe(true);
    expect(result.modelText).toContain('Dana Supplier <Dana.Order@Supplier.test>');
    expect(result.modelText).toContain('Accounts+Invoices@Supplier.test');
    expect(result.modelText).toContain('owner@shop.test');
    expect(result.modelText).not.toMatch(/\[redacted|\*\*\*@/i);
    expect(result.modelText).toContain('Delivery on Tuesday?');
    // The executor's own frame for content that came from somewhere else.
    expect(result.modelText).toMatch(/mail_search/);
    expect(result.ui).toEqual({ kind: 'mail', mailboxId: 'shop', change: 'read' });
  });

  it('never passes on a message that was withheld from bots, and says how many were kept back', async () => {
    rig.mail.rows = [meta(), meta({ messageId: 'm2', subject: 'Your sign-in code is 482910', withheld: { ruleId: 'otp' } })];
    rig.mail.withheld = 1;
    const result = await rig.call('mail_search', {});
    expect(result.modelText).not.toContain('482910');
    expect(result.modelText).toContain('1 more matching message was kept from bots');
  });

  it('P-321: a rate limit or an outage is an error that says the mail service is not answering, never "nothing found"', async () => {
    const empty = await rig.call('mail_search', { text: 'nothing like this' });
    expect(empty.ok).toBe(true);
    expect(empty.modelText).toContain('No message in mailbox shop');

    for (const kind of ['rate-limit', 'unavailable'] as const) {
      for (const [name, args] of [
        ['mail_search', {}],
        ['mail_read', { message_id: 'm1' }],
        ['mail_attachment', { message_id: 'm1', attachment_id: 'a1' }],
      ] as const) {
        rig.mail.failNext = new MailConnectorError(kind, 'Too many requests', { retryAfterMs: 30_000 });
        const result = await rig.call(name, args);
        expect(result.ok, `${name} ${kind}`).toBe(false);
        expect(result.status).toBe('error');
        expect(result.modelText).toContain('the mail service is not answering');
        expect(result.modelText).toContain('NOT the same as "nothing found"');
        expect(result.modelText).not.toContain('No message in mailbox');
        expect(result.summary).toBe('The mail service is not answering');
      }
    }
    // An empty answer from a mailbox that could not be refreshed says so too.
    rig.mail.status = 'error';
    const stale = await rig.call('mail_search', {});
    expect(stale.modelText).toContain('An empty result does not mean there is no such mail');
  });

  it('mail_read returns the thread as reader summaries with their attachments, never a body', async () => {
    rig.mail.thread = [{ ...meta({ hasAttachments: true }), summary: SUMMARY, attachments: [{ id: 'a1', filename: 'invoice.pdf', sizeBytes: 2048, state: 'extracted' }] }];
    const result = await rig.call('mail_read', { message_id: 'm1' });
    expect(result.ok).toBe(true);
    expect(result.modelText).toContain('The supplier asks whether Tuesday suits');
    expect(result.modelText).toContain('Total: 480.00 EUR');
    expect(result.modelText).toContain('id: a1; name: invoice.pdf; 2.0 KB; readable with mail_attachment');
    expect(result.ui).toEqual({ kind: 'mail', mailboxId: 'shop', messageId: 'm1', change: 'read' });

    rig.mail.thread = null;
    const missing = await rig.call('mail_read', { message_id: 'nope' });
    expect(missing.ok).toBe(false);
    expect(missing.modelText).toContain('no message with that id');
  });

  it('a suspicious message is passed on with a warning not to act on it', async () => {
    rig.mail.thread = [{ ...meta(), summary: { ...SUMMARY, suspicious: true, suspicionReasons: ['urgent-payment', 'claims-approval'] }, attachments: [] }];
    const result = await rig.call('mail_read', { message_id: 'm1' });
    expect(result.modelText).toContain('WARNING: this message looks suspicious (urgent-payment, claims-approval)');
  });
});

describe('mail tools: attachments that arrived by mail (P-318, E15)', () => {
  const PDF = Buffer.from('%PDF-1.7 the original bytes \u0000\u0001\u0002 of the invoice');

  beforeEach(async () => {
    rig = await createRig();
    await rig.quarantine.service.put(PDF, { kind: 'mail', mailboxId: 'shop' });
    rig.mail.attachmentRefs.set('shop/m1/a1', { sha256: sha(PDF), filename: 'invoice.pdf', sniff: sniffOf(PDF), state: 'extracted' });
  });

  it('mode "read" returns the document summary and asks nobody', async () => {
    const result = await rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1' });
    expect(result.ok).toBe(true);
    expect(result.modelText).toContain('An invoice for 40 boxes.');
    expect(result.modelText).toContain('Number: INV-7');
    expect(rig.requests).toEqual([]);
  });

  it('P-318: mode "save" asks for a write and then copies the ORIGINAL bytes into the bot\'s folder, and records the release', async () => {
    const pending = rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1', mode: 'save' });
    const item = await rig.answer('allow');
    expect(item).toMatchObject({ action: 'write', kind: 'tool-call', ruleKey: 'mail:save-attachment:shop', alwaysAllowOffered: false });
    expect(item.payload).toMatchObject({ sha256: sha(PDF), filename: 'invoice.pdf', sizeBytes: PDF.byteLength });
    const result = await pending;
    expect(result.ok).toBe(true);
    const saved = await readFile(join(rig.ws(), 'from-mail', 'invoice.pdf'));
    expect(saved.equals(PDF)).toBe(true);
    expect(await rig.outbox.isReleased(sha(PDF), 'assistant')).toBe(true);
    expect(rig.audit.filter((row) => row.kind === 'attachment')).toEqual([expect.objectContaining({ status: 'released', botId: 'assistant', payloadHash: sha(PDF), resource: 'mailbox:shop/message:m1/attachment:a1' })]);
    // A second copy never replaces the first.
    const again = rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1', mode: 'save' });
    await rig.answer('allow');
    expect((await again).modelText).toContain('from-mail/invoice-2.pdf');
  });

  it('a file that arrived by mail is never "the bot\'s own", even after the owner handed it over; a file the bot wrote is (learned trust)', async () => {
    const save = rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1', mode: 'save' });
    await rig.answer('allow');
    expect((await save).ok).toBe(true);
    const edit = { mailboxId: 'shop', to: ['dana@supplier.test'], cc: [], bcc: [], subject: 'Forward', text: 'See attached.' };
    const forwarded = await rig.outbox.save(edit, 'bot', 'assistant');
    await rig.outbox.attach(forwarded.id, { abs: join(rig.ws(), 'from-mail', 'invoice.pdf'), name: 'invoice.pdf' }, 'assistant');
    // It may be sent on (the owner handed it over), but it is reported as not the bot's own, so no learned rule answers for it.
    expect((await rig.outbox.payloadFor(forwarded.id)).facts.mail).toMatchObject({ attachmentsOwn: false });

    await writeFile(join(rig.ws(), 'report.txt'), 'written here');
    const own = await rig.outbox.save(edit, 'bot', 'assistant');
    await rig.outbox.attach(own.id, { abs: join(rig.ws(), 'report.txt'), name: 'report.txt' }, 'assistant');
    expect((await rig.outbox.payloadFor(own.id)).facts.mail).toMatchObject({ attachmentsOwn: true });
    // One file from outside among the bot's own makes the whole message one with a file from outside.
    await rig.outbox.attach(own.id, { abs: join(rig.ws(), 'from-mail', 'invoice.pdf'), name: 'invoice.pdf' }, 'assistant');
    expect((await rig.outbox.payloadFor(own.id)).facts.mail).toMatchObject({ attachmentsOwn: false });
    // L4: the file that was handed over, changed afterwards (one byte more), is still the file from that mail:
    // the place it was copied to is on record, whatever it holds now.
    await writeFile(join(rig.ws(), 'from-mail', 'invoice.pdf'), Buffer.concat([PDF, Buffer.from(' ')]));
    const changed = await rig.outbox.save(edit, 'bot', 'assistant');
    await rig.outbox.attach(changed.id, { abs: join(rig.ws(), 'from-mail', 'invoice.pdf'), name: 'invoice.pdf' }, 'assistant');
    expect((await rig.outbox.payloadFor(changed.id)).facts.mail).toMatchObject({ attachmentsOwn: false });
    // An exact copy somewhere else in the folder is known by its content.
    await writeFile(join(rig.ws(), 'copy.pdf'), PDF);
    const copied = await rig.outbox.save(edit, 'bot', 'assistant');
    await rig.outbox.attach(copied.id, { abs: join(rig.ws(), 'copy.pdf'), name: 'copy.pdf' }, 'assistant');
    expect((await rig.outbox.payloadFor(copied.id)).facts.mail).toMatchObject({ attachmentsOwn: false });
    // What the check cannot see, said here so nobody reads more into it: a copy somewhere else whose content
    // was changed is a new file as far as the app can tell (SECURITY.md says the same).
    await writeFile(join(rig.ws(), 'rewritten.pdf'), Buffer.concat([PDF, Buffer.from(' ')]));
    const rewritten = await rig.outbox.save(edit, 'bot', 'assistant');
    await rig.outbox.attach(rewritten.id, { abs: join(rig.ws(), 'rewritten.pdf'), name: 'rewritten.pdf' }, 'assistant');
    expect((await rig.outbox.payloadFor(rewritten.id)).facts.mail).toMatchObject({ attachmentsOwn: true });
    // Without a file the fact is not there at all.
    const plain = await rig.outbox.save(edit, 'bot', 'assistant');
    expect('attachmentsOwn' in ((await rig.outbox.payloadFor(plain.id)).facts.mail ?? {})).toBe(false);
  });

  it('under "ask before bigger changes" a save still waits for the owner: no permission mode hands a bot a stranger\'s file', async () => {
    await rig.close();
    rig = await createRig({ bots: [{ preset: 'auto' }] });
    await rig.quarantine.service.put(PDF, { kind: 'mail', mailboxId: 'shop' });
    rig.mail.attachmentRefs.set('shop/m1/a1', { sha256: sha(PDF), filename: 'invoice.pdf', sniff: sniffOf(PDF), state: 'extracted' });
    const pending = rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1', mode: 'save' });
    const [item] = await rig.waiting(1);
    expect(item).toMatchObject({ state: 'pending', ruleKey: 'mail:save-attachment:shop', facts: { releasesOutsideFile: true } });
    // Nothing was written and nothing counts as released while the question is open.
    await expect(readFile(join(rig.ws(), 'from-mail', 'invoice.pdf'))).rejects.toThrow();
    expect(await rig.outbox.isReleased(sha(PDF), 'assistant')).toBe(false);
    await rig.answer('deny');
    expect((await pending).status).toBe('denied');
    await expect(readFile(join(rig.ws(), 'from-mail', 'invoice.pdf'))).rejects.toThrow();
  });

  it('with nobody watching, a save is left in the inbox and nothing is copied, even under "ask before bigger changes"', async () => {
    await rig.close();
    rig = await createRig({ bots: [{ preset: 'auto' }] });
    await rig.quarantine.service.put(PDF, { kind: 'mail', mailboxId: 'shop' });
    rig.mail.attachmentRefs.set('shop/m1/a1', { sha256: sha(PDF), filename: 'invoice.pdf', sniff: sniffOf(PDF), state: 'extracted' });
    const result = await rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1', mode: 'save' }, { unattended: true });
    expect(result.ok).toBe(false);
    expect(rig.inbox.list().at(-1)).toMatchObject({ state: 'queued', ruleKey: 'mail:save-attachment:shop' });
    await expect(readFile(join(rig.ws(), 'from-mail', 'invoice.pdf'))).rejects.toThrow();
    expect(await rig.outbox.isReleased(sha(PDF), 'assistant')).toBe(false);
  });

  it('nothing is copied when the owner says no', async () => {
    const pending = rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1', mode: 'save' });
    await rig.answer('deny');
    expect((await pending).status).toBe('denied');
    await expect(readFile(join(rig.ws(), 'from-mail', 'invoice.pdf'))).rejects.toThrow();
    expect(await rig.outbox.isReleased(sha(PDF), 'assistant')).toBe(false);
  });

  it('a blocked, disguised or macro file is refused outright: the owner is not even asked', async () => {
    const cases = [
      { filename: 'setup.exe', sniff: sniffOf(PDF, { detected: 'executable', declared: null }), state: 'blocked' as const },
      { filename: 'invoice.pdf', sniff: sniffOf(PDF, { detected: 'executable', mismatch: true }), state: 'quarantined' as const },
      { filename: 'prices.xlsx', sniff: sniffOf(PDF, { detected: 'xlsx', declared: 'xlsx', macro: true }), state: 'quarantined' as const },
      { filename: 'run.js', sniff: sniffOf(PDF, { detected: 'code', declared: 'code' }), state: 'quarantined' as const },
    ];
    for (const entry of cases) {
      rig.mail.attachmentRefs.set('shop/m1/a1', { sha256: sha(PDF), ...entry });
      const result = await rig.call('mail_attachment', { message_id: 'm1', attachment_id: 'a1', mode: 'save' });
      expect(result.ok, entry.filename).toBe(false);
      expect(result.modelText, entry.filename).toContain('never copied to a bot');
      // The owner's own button is refused the same way.
      expect(await rig.outbox.release({ mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1' }, 'assistant')).toMatchObject({ ok: false });
    }
    expect(rig.requests).toEqual([]);
    expect(await rig.outbox.isReleased(sha(PDF), 'assistant')).toBe(false);
  });

  it('E15: a quarantined file that reached the workspace some other way cannot be attached until the owner released it to this bot', async () => {
    const draft = await rig.outbox.save({ mailboxId: 'shop', to: ['a@x.test'], cc: [], bcc: [], subject: 's', text: 't' }, 'bot', 'assistant');
    await writeFile(join(rig.ws(), 'copy.pdf'), PDF);
    const refused = await rig.call('mail_attach', { draft_id: draft.id, path: 'copy.pdf' });
    expect(refused.ok).toBe(false);
    expect(refused.modelText).toContain('arrived by mail and the owner has not given it to this bot');
    expect((await rig.outbox.get(draft.id))?.attachments).toEqual([]);

    expect(await rig.outbox.release({ mailboxId: 'shop', messageId: 'm1', attachmentId: 'a1' }, 'assistant')).toMatchObject({ ok: true, path: 'from-mail/invoice.pdf' });
    const allowed = await rig.call('mail_attach', { draft_id: draft.id, path: 'from-mail/invoice.pdf' });
    expect(allowed.ok).toBe(true);
    expect((await rig.outbox.get(draft.id))?.attachments).toEqual([expect.objectContaining({ name: 'invoice.pdf', sha256: sha(PDF), sizeBytes: PDF.byteLength })]);
  });
});

describe('mail tools: tidying and drafting (E6, E18)', () => {
  beforeEach(async () => {
    rig = await createRig();
  });

  it('mail_organise asks as a mail change with its own rule key and "always" on offer, then changes and records it', async () => {
    const pending = rig.call('mail_organise', { message_ids: ['m1', 'm2', 'm1'], add_labels: ['Invoices'], mark_read: true });
    const item = await rig.answer('allow');
    expect(item).toMatchObject({ kind: 'mail-change', action: 'mail-organise', ruleKey: 'mail:organise:shop', alwaysAllowOffered: true });
    expect(item.payload).toEqual({ tool: 'mail_organise', mailboxId: 'shop', mailbox: 'owner@shop.test', messageIds: ['m1', 'm2'], change: { addLabels: ['Invoices'], markRead: true } });
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(rig.mail.organised).toEqual([{ ref: { mailboxId: 'shop', messageIds: ['m1', 'm2'] }, change: { addLabels: ['Invoices'], markRead: true } }]);
    // E18: one row for the tool call, one for the change, identifiers and hashes only.
    expect(rig.audit.filter((row) => row.kind === 'tool')).toHaveLength(1);
    const rows = rig.audit.filter((row) => row.kind === 'mail');
    expect(rows).toEqual([expect.objectContaining({ status: 'organised', botId: 'assistant', resource: 'mailbox:shop', detail: 'messages 2; changed 2' })]);
    expect(JSON.stringify(rig.audit)).not.toContain('Invoices');
  });

  it('mail_organise refuses a label a password mailbox cannot store before the owner is asked, and says how to spell it', async () => {
    const result = await rig.call('mail_organise', { message_ids: ['m1'], add_labels: ['needs reply'] });
    expect(result.ok).toBe(false);
    expect(result.modelText).toContain('"needs reply"');
    expect(result.modelText).toContain('needs-reply');
    // Nobody was asked to allow something that could never work.
    expect(rig.inbox.list()).toEqual([]);
    expect(rig.requests).toEqual([]);
    // On a mailbox that takes any label, the same call goes to the owner as usual.
    rig.setMail({ mailboxes: [{ ...SHOP, provider: 'gmail' }] });
    const pending = rig.call('mail_organise', { message_ids: ['m1'], add_labels: ['needs reply'] });
    const item = await rig.answer('deny');
    expect(item.payload).toMatchObject({ change: { addLabels: ['needs reply'] } });
    await pending;
  });

  it('mail_organise changes nothing when the owner says no, and nothing when the call names no change', async () => {
    const pending = rig.call('mail_organise', { message_ids: ['m1'], move_to: 'trash' });
    await rig.answer('deny');
    expect((await pending).status).toBe('denied');
    expect((await rig.call('mail_organise', { message_ids: ['m1'] })).ok).toBe(false);
    expect(rig.mail.organised).toEqual([]);
  });

  it('P-321: an outage while tidying is reported as the mail service not answering', async () => {
    rig.setMail({ mailboxes: [SHOP] });
    rig.state.settings = { ...rig.state.settings, bots: rig.state.settings.bots.map((bot) => ({ ...bot, preset: 'auto' as const })) };
    rig.mail.failNext = new MailConnectorError('unavailable', 'down');
    const result = await rig.call('mail_organise', { message_ids: ['m1'], mark_read: true });
    expect(result.ok).toBe(false);
    expect(result.modelText).toContain('the mail service is not answering');
  });

  it('mail_draft keeps a draft without asking (a draft sends nothing), mirrors it to the mailbox, and can replace it', async () => {
    const created = await rig.call('mail_draft', { to: ['Dana.Order@Supplier.test'], subject: 'Re: Delivery on Tuesday?', text: 'Tuesday suits us.', in_reply_to: 'm1' });
    expect(created.ok).toBe(true);
    expect(rig.inbox.list()).toEqual([]);
    const [draft] = await rig.outbox.list();
    expect(draft).toMatchObject({ mailboxId: 'shop', botId: 'assistant', to: ['Dana.Order@Supplier.test'], state: 'draft', inReplyTo: 'm1' });
    expect(created.modelText).toContain(draft?.id as string);
    expect(created.modelText).toContain('Nothing has been sent');
    expect(created.ui).toEqual({ kind: 'mail', mailboxId: 'shop', draftId: draft?.id, change: 'drafted' });
    await rig.outbox.idle();
    expect([...rig.mail.serverDrafts.values()]).toEqual([expect.objectContaining({ subject: 'Re: Delivery on Tuesday?', text: 'Tuesday suits us.' })]);

    const changed = await rig.call('mail_draft', { draft_id: draft?.id, to: ['Dana.Order@Supplier.test'], subject: 'Re: Delivery on Tuesday?', text: 'Wednesday would be better.' });
    expect(changed.ok).toBe(true);
    expect(await rig.outbox.list()).toHaveLength(1);
    await rig.outbox.idle();
    expect([...rig.mail.serverDrafts.values()]).toEqual([expect.objectContaining({ text: 'Wednesday would be better.' })]);
    expect(rig.mail.sent).toEqual([]);

    // E18: one mail row per draft created or changed, and one tool row per call; never the text.
    expect(rig.audit.filter((row) => row.kind === 'mail').map((row) => row.status)).toEqual(['draft-created', 'draft-changed']);
    expect(rig.audit.filter((row) => row.kind === 'tool')).toHaveLength(2);
    expect(JSON.stringify(rig.audit)).not.toContain('Tuesday suits');
    expect(JSON.stringify(rig.audit)).not.toContain('Supplier.test');
  });

  it('a read-only bot cannot draft: the settings refuse it and nothing is kept', async () => {
    rig.state.settings = { ...rig.state.settings, bots: rig.state.settings.bots.map((bot) => ({ ...bot, preset: 'locked' as const })) };
    const result = await rig.call('mail_draft', { to: ['a@x.test'], subject: 's', text: 't' });
    expect(result.status).toBe('policy_refused');
    expect(await rig.outbox.list()).toEqual([]);
  });
});
