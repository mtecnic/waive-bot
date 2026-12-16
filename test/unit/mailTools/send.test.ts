import { appendFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPayload } from '../../../src/agent-host/mail/payload';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import { MailSendPayload } from '../../../src/shared/mail';
import type { MailDraft } from '../../../src/shared/mail';
import { FULL_GRANT, SHOP, SUMMARY, createRig, meta, settle, sha } from './rig';
import type { Rig } from './rig';
import { NO_SYMLINKS } from '../../fixtures/platform';
import { WAIT } from '../../fixtures/waits';

let rig: Rig;
beforeEach(async () => {
  rig = await createRig();
});
afterEach(async () => {
  await rig.close();
});

const EDIT = { mailboxId: 'shop', to: ['Dana@Supplier.test', 'bo@supplier.test'], cc: ['Accounts@Shop.test'], bcc: [], subject: 'Order 41', text: 'Please send 40 boxes.\n' };

async function draftWith(over: Partial<typeof EDIT> = {}, files: Record<string, string | Buffer> = {}): Promise<MailDraft> {
  let draft = await rig.outbox.save({ ...EDIT, ...over }, 'bot', 'assistant');
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(rig.ws(), name), content);
    draft = await rig.outbox.attach(draft.id, { abs: join(rig.ws(), name), name }, 'assistant');
  }
  return draft;
}

const state = async (id: string): Promise<string | undefined> => (await rig.outbox.list()).find((draft) => draft.id === id)?.state;

describe('sending: nothing leaves without a yes (E7, X-30)', () => {
  it('E7/X-30: with no rules, a run that drafts and tries to send sends nothing, attended or not', async () => {
    // Unattended, as a scheduled workflow runs: the request is queued at once and the tool is never run.
    const created = await rig.call('mail_draft', EDIT, { unattended: true });
    expect(created.ok).toBe(true);
    const [draft] = await rig.outbox.list();
    const queued = await rig.call('mail_send', { draft_id: draft?.id }, { unattended: true });
    expect(queued.ok).toBe(false);
    expect(queued.status).toBe('skipped');
    expect(queued.modelText).toContain('put in the approvals list');
    expect(queued.modelText).toContain('was not run');
    expect(rig.mail.sent).toEqual([]);
    expect(await state(draft?.id as string)).toBe('awaiting-approval');
    expect((await rig.outbox.get(draft?.id as string))?.note).toContain('Waiting for your yes');
    expect(rig.inbox.list()).toEqual([expect.objectContaining({ kind: 'mail-send', action: 'send', state: 'queued', ruleKey: 'mail:send:shop', alwaysAllowOffered: false })]);

    // Attended, and the owner says no.
    const second = await draftWith({ subject: 'Another' });
    const pending = rig.call('mail_send', { draft_id: second.id });
    await settle(() => rig.inbox.list().length === 2);
    await rig.inbox.decide(rig.inbox.list().find((item) => item.state === 'pending')?.id as string, { decision: 'deny' });
    expect((await pending).status).toBe('denied');
    expect(rig.mail.sent).toEqual([]);
    expect(rig.audit.filter((row) => row.status === 'sent')).toEqual([]);
  });

  it('X-30: sending has no tier that goes by itself: even the loosest mode asks, and "always allow" is never on offer', async () => {
    rig.state.settings = { ...rig.state.settings, bots: rig.state.settings.bots.map((bot) => ({ ...bot, preset: 'auto' as const })) };
    const draft = await draftWith();
    const pending = rig.call('mail_send', { draft_id: draft.id });
    const item = await rig.answer('allow', async () => {
      expect(rig.mail.sent).toEqual([]);
      // The owner pressing "always" changes nothing: the next send asks again.
      await Promise.resolve();
    });
    expect(item.alwaysAllowOffered).toBe(false);
    expect((await pending).ok).toBe(true);
    expect(rig.mail.sent).toHaveLength(1);
    expect(rig.inbox.grants()).toEqual([]);

    const next = await draftWith({ subject: 'Second' });
    const again = rig.call('mail_send', { draft_id: next.id });
    await rig.answer('deny');
    expect((await again).status).toBe('denied');
    expect(rig.mail.sent).toHaveLength(1);
  });

  it('a read-only bot is refused outright and the draft is not left waiting', async () => {
    rig.state.settings = { ...rig.state.settings, bots: rig.state.settings.bots.map((bot) => ({ ...bot, preset: 'locked' as const })) };
    const draft = await draftWith();
    const result = await rig.call('mail_send', { draft_id: draft.id }, { unattended: true });
    expect(result.status).toBe('policy_refused');
    expect(await state(draft.id)).toBe('draft');
    expect(rig.mail.sent).toEqual([]);
  });
});

describe('sending: the message sent is the message approved (E9, X-28, P-318)', () => {
  it('E9: the approval shows the complete canonical payload, and exactly that is what goes out', async () => {
    const pdf = Buffer.from('%PDF original \u0000\u0001 bytes');
    const draft = await draftWith({}, { 'order.pdf': pdf });
    const pending = rig.call('mail_send', { draft_id: draft.id });
    const item = await rig.answer('allow');
    const payload = MailSendPayload.parse(item.payload);
    expect(payload).toEqual({
      mailboxId: 'shop',
      from: 'owner@shop.test',
      to: ['bo@supplier.test', 'dana@supplier.test'],
      cc: ['accounts@shop.test'],
      bcc: [],
      subject: 'Order 41',
      text: 'Please send 40 boxes.\n',
      attachments: [{ name: 'order.pdf', sizeBytes: pdf.byteLength, sha256: sha(pdf) }],
    });
    expect(item.payloadHash).toBe(hashPayload(payload));
    expect(item.payloadText).toContain('Please send 40 boxes.');

    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.ui).toEqual({ kind: 'mail', mailboxId: 'shop', draftId: draft.id, change: 'sent' });
    expect(rig.mail.sent).toHaveLength(1);
    const sent = rig.mail.sent[0];
    expect(sent?.envelope).toEqual({ from: 'owner@shop.test', to: ['bo@supplier.test', 'dana@supplier.test', 'accounts@shop.test'] });
    expect(sent?.message).toMatchObject({ subject: 'Order 41', text: 'Please send 40 boxes.\n', from: { address: 'owner@shop.test' } });
    // P-318: the bytes sent are the bytes that were hashed for the approval.
    expect(Buffer.from(sent?.message.attachments[0]?.content ?? '', 'base64').equals(pdf)).toBe(true);
    expect(sent?.message.attachments[0]).toMatchObject({ filename: 'order.pdf', mime: 'application/pdf' });
    expect(await state(draft.id)).toBe('sent');
    // M3, N6: the app keeps its own record of what it sent, by Message-ID and mailbox, with the id the mail
    // service gave the message. That record, and never the address in a "From" line, is what says a message is
    // the mailbox's own.
    const messageId = sent?.message.messageId ?? '';
    expect(messageId).toMatch(/^[0-9a-f-]{36}@shop\.test$/);
    expect(rig.outbox.sentRecord?.('shop', messageId)).toEqual({ serverId: 'server-1' });
    // As the header carries it, between angle brackets, it is the same id.
    expect(rig.outbox.sentRecord?.('shop', `<${messageId}>`)).toEqual({ serverId: 'server-1' });
    expect(rig.outbox.sentRecord?.('office', messageId)).toBeNull();
    expect(rig.outbox.sentRecord?.('shop', '<somebody-else@shop.test>')).toBeNull();
    expect(rig.outbox.sentRecord?.('shop', '')).toBeNull();
    // The copy in the mailbox's Drafts folder is gone once the message is.
    await rig.outbox.idle();
    expect(rig.mail.serverDrafts.size).toBe(0);
    expect(rig.mail.deletedDrafts).toHaveLength(1);
  });

  it('E9/X-28: one changed recipient after the owner looked refuses the send', async () => {
    const draft = await draftWith();
    const pending = rig.call('mail_send', { draft_id: draft.id });
    await rig.answer('allow', async () => {
      await rig.outbox.save({ ...EDIT, id: draft.id, to: ['Dana@Supplier.test', 'bo@attacker.test'] }, 'bot', 'assistant');
    });
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.status).toBe('policy_refused');
    expect(result.modelText).toContain('no longer exactly what was approved');
    expect(rig.mail.sent).toEqual([]);
  });

  it('E9/X-28: one changed byte of the text after the owner looked refuses the send', async () => {
    const draft = await draftWith();
    const pending = rig.call('mail_send', { draft_id: draft.id });
    await rig.answer('allow', async () => {
      // The owner's own edit voids the approval just the same.
      await rig.outbox.save({ ...EDIT, id: draft.id, text: 'Please send 41 boxes.\n' }, 'owner');
    });
    expect((await pending).status).toBe('policy_refused');
    expect(rig.mail.sent).toEqual([]);
    expect(await state(draft.id)).toBe('draft');
  });

  it('E9/X-28/P-318: one changed byte of an attached file after the owner looked refuses the send', async () => {
    const draft = await draftWith({}, { 'prices.csv': 'item,price\nbox,12.00\n' });
    const pending = rig.call('mail_send', { draft_id: draft.id });
    await rig.answer('allow', async () => {
      await appendFile(join(rig.ws(), 'prices.csv'), ' ');
    });
    expect((await pending).status).toBe('policy_refused');
    expect(rig.mail.sent).toEqual([]);
  });

  it('E9: a send is refused at the last step too, when the message differs from the hash that was approved', async () => {
    const draft = await draftWith({}, { 'prices.csv': 'item,price\nbox,12.00\n' });
    const approved = hashPayload((await rig.outbox.payloadFor(draft.id)).payload);
    await writeFile(join(rig.ws(), 'prices.csv'), 'item,price\nbox,99.00\n');
    expect(await rig.outbox.sendApproved(draft.id, approved, new AbortController().signal)).toMatchObject({ ok: false, message: expect.stringContaining('changed after it was approved') as string });
    expect(await rig.outbox.sendApproved(draft.id, '', new AbortController().signal)).toMatchObject({ ok: false });
    expect(rig.mail.sent).toEqual([]);
    expect(rig.audit.filter((row) => row.status === 'send-refused')).toHaveLength(2);
    // Put back exactly as approved, it goes.
    await writeFile(join(rig.ws(), 'prices.csv'), 'item,price\nbox,12.00\n');
    expect(await rig.outbox.sendApproved(draft.id, approved, new AbortController().signal)).toMatchObject({ ok: true });
    expect(rig.mail.sent).toHaveLength(1);
  });

  it('E9/X-28: an approval is used once: the same token cannot send a second time', async () => {
    const draft = await draftWith();
    let token: unknown;
    const redeem = rig.ctx().services.approvals.redeem;
    const seen: boolean[] = [];
    const ctx = rig.ctx();
    ctx.services.approvals = {
      ...ctx.services.approvals,
      redeem: async (t, payload) => {
        token = t;
        const ok = await redeem(t, payload);
        seen.push(ok);
        return ok;
      },
    };
    const pending = rig.call('mail_send', { draft_id: draft.id }, { services: ctx.services });
    const item = await rig.answer('allow');
    expect((await pending).ok).toBe(true);
    expect(seen).toEqual([true]);
    // Presented again, with the same payload: refused by the inbox.
    expect(rig.inbox.verify(token as Parameters<Rig['inbox']['verify']>[0], item.payload)).toBe(false);
    // And a second call for a message that already went is refused before anybody is asked.
    const again = await rig.call('mail_send', { draft_id: draft.id });
    expect(again.ok).toBe(false);
    expect(again.modelText).toContain('already been sent');
    expect(rig.mail.sent).toHaveLength(1);
  });

  it('E4: taking the permission to send away stops a draft that was already approved', async () => {
    const draft = await draftWith();
    const approved = hashPayload((await rig.outbox.payloadFor(draft.id)).payload);
    rig.setMail({ mailboxes: [{ ...SHOP, grants: [{ ...FULL_GRANT, send: false }] }] });
    expect(await rig.outbox.sendApproved(draft.id, approved, new AbortController().signal)).toMatchObject({ ok: false, message: 'This bot may not send from that mailbox.' });
    expect(rig.mail.sent).toEqual([]);
  });

  it.skipIf(NO_SYMLINKS)('E15: an attached file that has since become a link out of the workspace is not sent, whatever was approved', async () => {
    const draft = await draftWith({}, { 'notes.txt': 'our notes' });
    const outside = join(rig.dir, 'private');
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'our notes');
    const approved = hashPayload((await rig.outbox.payloadFor(draft.id)).payload);
    const { rm } = await import('node:fs/promises');
    await rm(join(rig.ws(), 'notes.txt'));
    await symlink(join(outside, 'secret.txt'), join(rig.ws(), 'notes.txt'));
    // Same bytes, same hash: only the path check stands between this file and the mailbox.
    const result = await rig.outbox.sendApproved(draft.id, approved, new AbortController().signal);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('outside the folders this bot may use') as string });
    expect(rig.mail.sent).toEqual([]);
  });

  it('a reply carries the thread\'s references and the facts come from the mail store, not from the bot', async () => {
    rig.mail.facts = { replyInThread: true, autoSubmittedThread: false, references: ['a@supplier.test', 'b@shop.test'], providerThreadId: 'thr-9' };
    const draft = await rig.outbox.save({ ...EDIT, inReplyTo: 'b@shop.test' }, 'bot', 'assistant');
    const pending = rig.call('mail_send', { draft_id: draft.id });
    const item = await rig.answer('allow');
    // With them goes what this run has taken in from outside so far, as the executor counted it: nothing.
    expect(item.facts).toEqual({ mail: { replyInThread: true, autoSubmittedThread: false }, untrusted: { other: false, mailFrom: [] } });
    expect(rig.mail.factsAsked.at(-1)).toEqual({ mailboxId: 'shop', inReplyTo: 'b@shop.test', recipients: ['bo@supplier.test', 'dana@supplier.test', 'accounts@shop.test'] });
    expect((await pending).ok).toBe(true);
    expect(rig.mail.sent[0]?.message).toMatchObject({ inReplyTo: 'b@shop.test', references: ['a@supplier.test', 'b@shop.test'] });
    expect(rig.mail.sent[0]?.opts).toMatchObject({ threadId: 'thr-9' });
    // The connector is also handed what the message was composed from, for a service that takes a large message
    // in pieces: the same recipients, references and text as the bytes, and nothing else.
    const source = (rig.mail.sent[0]?.opts as { source?: { inReplyTo?: string; references?: string[]; subject?: string } } | undefined)?.source;
    expect(source).toMatchObject({ inReplyTo: 'b@shop.test', references: ['a@supplier.test', 'b@shop.test'] });
    // A draft that answers nothing is never "a reply", whatever the store would say.
    const fresh = await draftWith({ subject: 'New' });
    expect((await rig.outbox.payloadFor(fresh.id)).facts).toEqual({ mail: { replyInThread: false, autoSubmittedThread: false } });
  });
});

describe('sending: what the conversation has read goes along with the request, as the executor counted it (learned trust)', () => {
  const askedWith = async (sessionId: string, before: () => Promise<unknown>, runId = `run-of-${sessionId}`): Promise<unknown> => {
    await before();
    const draft = await draftWith({ subject: `From ${sessionId}` });
    const pending = rig.call('mail_send', { draft_id: draft.id }, { runId, sessionId });
    const item = await rig.answer('deny');
    await pending;
    return item.facts?.untrusted;
  };

  it('mail that was read is named by its senders; the bot\'s own draft, tidy-up and attached file count for nothing', async () => {
    rig.mail.rows = [meta(), meta({ messageId: 'm2', from: { address: 'bo@supplier.test' } })];
    rig.mail.thread = [{ ...meta(), summary: SUMMARY, attachments: [] }];
    const untrusted = await askedWith('chat-reads-mail', async () => {
      expect((await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-reads-mail' })).ok).toBe(true);
      expect((await rig.call('mail_read', { mailbox: 'shop', message_id: 'm1' }, { sessionId: 'chat-reads-mail' })).ok).toBe(true);
    });
    expect(untrusted).toEqual({ other: false, mailFrom: ['bo@supplier.test', 'dana.order@supplier.test'] });
    // The note the executor counts by is not passed on with the result.
    const result = await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-x' });
    expect(result.meta?.outside).toBeUndefined();
  });

  it('M1: what an earlier turn of the conversation read still counts in a later one, under another run', async () => {
    rig.mail.rows = [meta()];
    await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-two-turns', runId: 'run-turn-1', turnId: 'turn-1' });
    expect(await askedWith('chat-two-turns', async () => undefined, 'run-turn-2')).toEqual({ other: false, mailFrom: ['dana.order@supplier.test'] });
  });

  it('M3: a message the mailbox itself sent is not somebody else\'s words; one that arrived saying it is from the mailbox\'s own address is', async () => {
    // Found in the mailbox with the owner's own address as its sender, and not something this app sent or a
    // folder of sent mail holds: whoever wrote that line may be anybody.
    rig.mail.rows = [meta({ messageId: 'forged', from: { address: 'owner@shop.test' } })];
    rig.mail.thread = [{ ...meta({ messageId: 'forged', from: { address: 'owner@shop.test' } }), summary: SUMMARY, attachments: [] }];
    expect(
      await askedWith('chat-forged', async () => {
        await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-forged' });
        await rig.call('mail_read', { mailbox: 'shop', message_id: 'forged' }, { sessionId: 'chat-forged' });
      }),
    ).toEqual({ other: false, mailFrom: ['owner@shop.test'] });
    // The mail store says the mailbox sent it (its Sent folder, or the app's own record of the message): it is the owner's.
    rig.mail.rows = [meta({ messageId: 'own', from: { address: 'owner@shop.test' }, sentHere: true })];
    rig.mail.thread = [{ ...meta({ messageId: 'own', from: { address: 'owner@shop.test' }, sentHere: true }), summary: SUMMARY, attachments: [] }];
    expect(
      await askedWith('chat-own', async () => {
        await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-own' });
        await rig.call('mail_read', { mailbox: 'shop', message_id: 'own' }, { sessionId: 'chat-own' });
      }),
    ).toEqual({ other: false, mailFrom: [] });
  });

  it('a conversation that read nothing from outside says so, and one conversation\'s reading is not another\'s', async () => {
    rig.mail.rows = [meta()];
    await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-other' });
    expect(await askedWith('chat-clean', async () => undefined)).toEqual({ other: false, mailFrom: [] });
    // Writing a draft, and sending one, are the bot's own doing: a second request still reports nothing read.
    expect(await askedWith('chat-clean', async () => undefined)).toEqual({ other: false, mailFrom: [] });
  });

  it('a run that something from outside started, or whose task another bot wrote, has read other people\'s words before its first tool call', async () => {
    const draft = await draftWith({ subject: 'Started by an event' });
    const pending = rig.call('mail_send', { draft_id: draft.id }, { sessionId: 'chat-event', outsideInput: true });
    const item = await rig.answer('deny');
    await pending;
    expect(item.facts?.untrusted).toEqual({ other: true, mailFrom: [] });
    // And it stays so, whatever else the run reads.
    rig.mail.rows = [meta()];
    await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-event', outsideInput: true });
    const again = await draftWith({ subject: 'Started by an event, again' });
    const second = rig.call('mail_send', { draft_id: again.id }, { sessionId: 'chat-event', outsideInput: true });
    const next = await rig.answer('deny');
    await second;
    expect(next.facts?.untrusted).toEqual({ other: true, mailFrom: ['dana.order@supplier.test'] });
  });

  it('a search that found nothing, and a message that is not there, brought nothing in', async () => {
    rig.mail.rows = [];
    expect(await askedWith('chat-empty', async () => void (await rig.call('mail_search', { mailbox: 'shop' }, { sessionId: 'chat-empty' })))).toEqual({ other: false, mailFrom: [] });
    expect(await askedWith('chat-missing', async () => void (await rig.call('mail_read', { mailbox: 'shop', message_id: 'nope' }, { sessionId: 'chat-missing' })))).toEqual({ other: false, mailFrom: [] });
  });
});

describe('sending: the hard daily limit of a mailbox (P-322, E8)', () => {
  const send = async (subject: string): Promise<{ ok: boolean; message: string }> => {
    const draft = await draftWith({ subject });
    const approved = hashPayload((await rig.outbox.payloadFor(draft.id)).payload);
    return rig.outbox.sendApproved(draft.id, approved, new AbortController().signal);
  };

  it('P-322: the limit blocks the next message, and resets by itself with the first send after midnight', async () => {
    rig.setMail({ mailboxes: [{ ...SHOP, maxSendsPerDay: 2 }] });
    rig.clock.now = new Date('2026-06-01T23:50:00');
    expect((await send('one')).ok).toBe(true);
    expect((await send('two')).ok).toBe(true);
    const blocked = await send('three');
    expect(blocked).toMatchObject({ ok: false, message: expect.stringContaining('limit of 2 messages for today') as string });
    expect(rig.mail.sent).toHaveLength(2);
    expect(rig.audit.at(-1)).toMatchObject({ kind: 'mail', status: 'send-refused', detail: 'daily-limit 2' });

    // No timer and no reset job: the first send of the new day opens a new window.
    rig.clock.now = new Date('2026-06-02T00:05:00');
    expect((await send('four')).ok).toBe(true);
    expect((await send('five')).ok).toBe(true);
    expect((await send('six')).ok).toBe(false);
    expect(rig.mail.sent).toHaveLength(4);
  });

  it('a message the mail service refused does not use up the day, and is reported as the service not answering (P-321)', async () => {
    rig.setMail({ mailboxes: [{ ...SHOP, maxSendsPerDay: 1 }] });
    rig.mail.failSend = new MailConnectorError('rate-limit', 'slow down');
    const failed = await send('one');
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain('The mail service is not answering right now.');
    const [draft] = await rig.outbox.list();
    expect(draft).toMatchObject({ state: 'failed', note: expect.stringContaining('Not sent') as string });
    expect((await send('two')).ok).toBe(true);
  });
});

describe('sending: the activity log (E18)', () => {
  it('E18: each tool call has one row and each send has one row, with identifiers and hashes and never the message', async () => {
    const created = await rig.call('mail_draft', EDIT);
    expect(created.ok).toBe(true);
    const [draft] = await rig.outbox.list();
    const pending = rig.call('mail_send', { draft_id: draft?.id });
    const item = await rig.answer('allow');
    expect((await pending).ok).toBe(true);

    const tools = rig.audit.filter((row) => row.kind === 'tool');
    expect(tools.map((row) => `${row.tool}:${row.status}`)).toEqual(['mail_draft:ok', 'mail_send:ok']);
    const sends = rig.audit.filter((row) => row.kind === 'mail' && row.status === 'sent');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ botId: 'assistant', action: 'send', resource: `mailbox:shop/draft:${draft?.id}`, payloadHash: item.payloadHash });
    expect(sends[0]?.detail).toMatch(/^message [0-9a-f-]{36}@shop\.test; server id server-1; recipients 3; attachments 0; today 1 of 100$/);
    // The same payload hash ties the request, the yes, the tool call and the send together.
    expect(rig.audit.filter((row) => row.payloadHash === item.payloadHash).map((row) => `${row.kind}:${row.status}`)).toEqual(['approval:asked', 'approval:allowed-once', 'mail:sent', 'tool:ok']);
    const everything = JSON.stringify(rig.audit);
    expect(everything).not.toContain('Please send 40 boxes');
    expect(everything).not.toContain('supplier.test');
    expect(everything).not.toContain('Order 41');
  });
});

describe('sending: a request that waited for the owner (deferred approval)', () => {
  const queue = async (over: Partial<typeof EDIT> = {}): Promise<MailDraft> => {
    const draft = await draftWith(over);
    const queued = await rig.call('mail_send', { draft_id: draft.id }, { unattended: true });
    expect(queued.status).toBe('skipped');
    return draft;
  };

  it('approving the queued request in the inbox sends exactly that message, once', async () => {
    const draft = await queue();
    expect(rig.mail.sent).toEqual([]);
    const [item] = rig.inbox.list();
    expect(await rig.inbox.decide(item?.id as string, { decision: 'allow' })).toBe(true);
    await settle(() => rig.mail.sent.length === 1, 'the deferred send');
    expect(await state(draft.id)).toBe('sent');
    expect(rig.mail.sent[0]?.message).toMatchObject({ subject: 'Order 41' });
    // The single-use permission is gone and nothing is left waiting.
    expect(rig.inbox.grants()).toEqual([]);
    expect(rig.inbox.list()).toEqual([]);
    const hash = item?.payloadHash;
    expect(rig.audit.filter((row) => row.payloadHash === hash).map((row) => row.status)).toEqual(['queued', 'skipped', 'allowed-next-run', 'allowed-by-grant', 'sent']);
  });

  it('dismissing it marks the draft as not approved and sends nothing', async () => {
    const draft = await queue();
    const [item] = rig.inbox.list();
    await rig.inbox.decide(item?.id as string, { decision: 'deny' });
    await settle(() => rig.audit.some((row) => row.status === 'send-not-approved'), 'the draft to be marked');
    expect(await rig.outbox.get(draft.id)).toMatchObject({ state: 'draft', note: expect.stringContaining('said no') as string });
    expect(rig.mail.sent).toEqual([]);
  });

  it('a draft edited while it waited is not sent on the old yes: a new request is raised for what it says now', async () => {
    const draft = await queue();
    const [item] = rig.inbox.list();
    await rig.outbox.save({ ...EDIT, id: draft.id, text: 'Please send 400 boxes.\n' }, 'owner');
    expect(await state(draft.id)).toBe('draft');
    await rig.inbox.decide(item?.id as string, { decision: 'allow' });
    await settle(() => rig.inbox.list().length === 1, 'the new request');
    expect(rig.mail.sent).toEqual([]);
    const [fresh] = rig.inbox.list();
    expect(fresh?.payloadHash).not.toBe(item?.payloadHash);
    expect(MailSendPayload.parse(fresh?.payload).text).toBe('Please send 400 boxes.\n');
    expect(await state(draft.id)).toBe('awaiting-approval');
    // The yes to the new text sends the new text.
    await rig.inbox.decide(fresh?.id as string, { decision: 'allow' });
    await settle(() => rig.mail.sent.length === 1, 'the send of the edited draft');
    expect(rig.mail.sent[0]?.message.text).toBe('Please send 400 boxes.\n');
  });

  it('a discarded draft is not sent even if its old request is approved afterwards', async () => {
    const draft = await queue();
    const [item] = rig.inbox.list();
    await rig.outbox.discard(draft.id);
    expect(await rig.outbox.get(draft.id)).toBeNull();
    await rig.inbox.decide(item?.id as string, { decision: 'allow' });
    // The yes starts the deferred send; when that has run to its end, it has sent whatever it was going to.
    await rig.quiet();
    expect(rig.mail.sent).toEqual([]);
  });

  it('drafts still waiting after a restart are asked about again and map onto the same line in the inbox', async () => {
    const draft = await queue();
    await rig.outbox.resumePending();
    expect(rig.inbox.list()).toHaveLength(1);
    expect(await state(draft.id)).toBe('awaiting-approval');
    expect(rig.mail.sent).toEqual([]);
  });
});

describe('sending: "Ask to send" from the Mail page', () => {
  it('raises a request the owner answers in Approvals, and sends when the answer is yes', async () => {
    const draft = await draftWith();
    expect(await rig.outbox.requestSendAsOwner(draft.id)).toEqual({ state: 'asked', message: expect.stringContaining('Approvals') as string });
    expect(rig.mail.sent).toEqual([]);
    expect(await state(draft.id)).toBe('awaiting-approval');
    const [item] = await rig.waiting(1);
    expect(item).toMatchObject({ kind: 'mail-send', action: 'send', ruleKey: 'mail:send:shop', state: 'pending', unattended: false, botId: 'assistant', alwaysAllowOffered: false });
    // Asking twice does not raise a second request.
    expect((await rig.outbox.requestSendAsOwner(draft.id)).state).toBe('asked');
    expect(rig.inbox.list()).toHaveLength(1);
    await rig.inbox.decide(item?.id as string, { decision: 'allow' });
    await settle(() => rig.mail.sent.length === 1, 'the send');
    expect(await state(draft.id)).toBe('sent');
  });

  it('a no leaves a draft with a note, and a draft that does not exist is refused', async () => {
    const draft = await draftWith();
    await rig.outbox.requestSendAsOwner(draft.id);
    const [item] = await rig.waiting(1);
    await rig.inbox.decide(item?.id as string, { decision: 'deny' });
    await settle(() => rig.inbox.list().length === 0);
    // The note is written by what follows the answer: wait for the note, not for a length of time.
    await vi.waitFor(async () => expect(await rig.outbox.get(draft.id)).toMatchObject({ state: 'draft', note: expect.stringContaining('said no') as string }), WAIT);
    expect(await rig.outbox.requestSendAsOwner('d-nope')).toMatchObject({ state: 'refused' });
    expect(rig.mail.sent).toEqual([]);
  });

  it('the owner\'s own draft is asked about in the name of a bot that may send from that mailbox', async () => {
    const draft = await rig.outbox.save(EDIT, 'owner');
    expect(draft.botId).toBeUndefined();
    await rig.outbox.requestSendAsOwner(draft.id);
    const [item] = await rig.waiting(1);
    expect(item?.botId).toBe('assistant');
    await rig.inbox.decide(item?.id as string, { decision: 'allow' });
    await settle(() => rig.mail.sent.length === 1, 'the send');
  });
});
