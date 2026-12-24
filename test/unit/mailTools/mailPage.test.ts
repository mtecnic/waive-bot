import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hashPayload } from '../../../src/agent-host/mail/payload';
import { actionFields, describeApproval, describeAsker } from '../../../src/renderer/src/features/approvals/describe';
import { describeMailChange, describeMailSend } from '../../../src/renderer/src/features/mail/approvalText';
import {
  addKnownContact,
  applyGrant,
  attachmentWords,
  draftEditOf,
  FLAG_COPY,
  formOf,
  GRANT_FLAGS,
  failedSends,
  failedSendWords,
  grantBlocked,
  greyedReasons,
  MAIL_TABS,
  newSendRule,
  NOTHING_WITHOUT_YES,
  parseRecipients,
  ruleProblem,
  ruleSentence,
  ruleTargets,
  sendBlocked,
  TAB_COPY,
  TOOLS_FOR,
  withMailTools,
  withoutRule,
  withRule,
} from '../../../src/renderer/src/features/mail/mailLogic';
import { defaultBot } from '../../../src/shared/bots';
import { grantFor, MailDraftEdit, mailAccessFor, SendRule } from '../../../src/shared/mail';
import type { MailSendPayload } from '../../../src/shared/mail';
import { Settings } from '../../../src/shared/settings';
import { BUILTIN_TOOL_NAMES } from '../../../src/shared/tools';

/** The words and decisions of the Mail page and of mail requests in Approvals. The drawing itself is React and is not exercised here. */

const PAYLOAD: MailSendPayload = {
  mailboxId: 'shop',
  from: 'owner@shop.test',
  to: ['bo@supplier.test', 'dana@supplier.test'],
  cc: ['accounts@shop.test'],
  bcc: ['archive@shop.test'],
  subject: 'Order 41',
  text: `Dear Dana,\n\n${'Please send forty boxes. '.repeat(4000)}\n\nKind regards`,
  inReplyTo: 'm1@supplier.test',
  attachments: [
    { name: 'order.pdf', sizeBytes: 20480, sha256: 'a'.repeat(64) },
    { name: 'prices.csv', sizeBytes: 12, sha256: 'b'.repeat(64) },
  ],
};

describe('E9 / X-28: what the owner is shown before a message goes', () => {
  it('E9: shows the sending mailbox, every recipient in To, Cc and Bcc, the subject, the whole text and each file\'s name, size and hash', () => {
    const shown = describeMailSend(PAYLOAD);
    expect(shown?.title).toBe('Send a message to 4 people');
    expect(shown?.lines).toEqual([
      { label: 'Sent from', value: 'owner@shop.test' },
      { label: 'To', value: 'bo@supplier.test, dana@supplier.test' },
      { label: 'Cc (copy)', value: 'accounts@shop.test' },
      { label: 'Bcc (hidden copy)', value: 'archive@shop.test' },
      { label: 'Subject', value: 'Order 41' },
      { label: 'This is a reply to', value: 'An earlier message in this mailbox (its reference: m1@supplier.test)' },
      { label: 'Attached file 1 of 2', value: `order.pdf (20.0 KB; fingerprint SHA-256 ${'a'.repeat(64)})` },
      { label: 'Attached file 2 of 2', value: `prices.csv (12 bytes; fingerprint SHA-256 ${'b'.repeat(64)})` },
    ]);
    // X-28: the text is the whole text, about 100 KB of it here, not the first two hundred characters.
    expect(shown?.body).toBe(PAYLOAD.text);
    expect(shown?.body?.length).toBeGreaterThan(90_000);
  });

  it('E9: every field of the payload that changes its hash is on the screen', () => {
    const base = describeMailSend(PAYLOAD);
    const variants: MailSendPayload[] = [
      { ...PAYLOAD, from: 'other@shop.test' },
      { ...PAYLOAD, to: ['dana@supplier.test'] },
      { ...PAYLOAD, cc: [] },
      { ...PAYLOAD, bcc: [] },
      { ...PAYLOAD, subject: 'Order 42' },
      { ...PAYLOAD, text: `${PAYLOAD.text}.` },
      { ...PAYLOAD, inReplyTo: 'm2@supplier.test' },
      { ...PAYLOAD, attachments: [PAYLOAD.attachments[0] as MailSendPayload['attachments'][number]] },
      { ...PAYLOAD, attachments: [{ name: 'order.pdf', sizeBytes: 20480, sha256: 'c'.repeat(64) }, PAYLOAD.attachments[1] as MailSendPayload['attachments'][number]] },
    ];
    for (const variant of variants) {
      expect(hashPayload(variant)).not.toBe(hashPayload(PAYLOAD));
      expect(JSON.stringify(describeMailSend(variant))).not.toBe(JSON.stringify(base));
    }
  });

  it('says "nobody" and "none" instead of leaving a line out, and has no words for something that is not a message', () => {
    const plain = describeMailSend({ ...PAYLOAD, cc: [], bcc: [], attachments: [], inReplyTo: undefined, to: ['dana@supplier.test'], subject: '' });
    expect(plain?.title).toBe('Send a message to 1 person');
    expect(plain?.lines).toEqual([
      { label: 'Sent from', value: 'owner@shop.test' },
      { label: 'To', value: 'dana@supplier.test' },
      { label: 'Cc (copy)', value: 'Nobody' },
      { label: 'Bcc (hidden copy)', value: 'Nobody' },
      { label: 'Subject', value: '(no subject)' },
      { label: 'Attached files', value: 'None' },
    ]);
    for (const odd of [null, 'send it', { anything: 'x' }, { ...PAYLOAD, to: ['Not Sorted@x.test'] }, { ...PAYLOAD, attachments: [{ name: 'a', sizeBytes: 1, sha256: 'short' }] }]) {
      expect(describeMailSend(odd)).toBeNull();
    }
    // With nothing to say, the inbox falls back to listing the stored payload field by field.
    expect(describeApproval({ kind: 'mail-send', payload: { anything: 'x' } })).toBeNull();
    expect(actionFields({ kind: 'mail-send', payload: PAYLOAD })?.map((field) => field.label)).toContain('Bcc (hidden copy)');
    expect(actionFields({ kind: 'mail-send', payload: PAYLOAD })?.at(-1)).toMatchObject({ label: 'Text', text: PAYLOAD.text });
  });

  it('describes a tidy-up by what it does to which messages', () => {
    const shown = describeMailChange({ tool: 'mail_organise', mailboxId: 'shop', mailbox: 'owner@shop.test', messageIds: ['m1', 'm2'], change: { addLabels: ['Invoices'], moveTo: 'archive', markRead: true } });
    expect(shown).toEqual({
      title: 'Tidy 2 messages in a mailbox',
      lines: [
        { label: 'Mailbox', value: 'owner@shop.test' },
        { label: 'Messages (2)', value: 'm1\nm2' },
        { label: 'Add the labels', value: 'Invoices' },
        { label: 'Move to', value: 'the archive' },
        { label: 'Mark as', value: 'read' },
      ],
    });
    expect(describeMailChange({ tool: 'mail_organise', mailboxId: 'shop', messageIds: ['m1'], change: { moveTo: 'Receipts 2026' } })?.lines.at(-1)).toEqual({ label: 'Move to', value: 'the folder "Receipts 2026"' });
    expect(describeMailChange({ tool: 'mail_organise', mailboxId: 'shop', messageIds: ['m1'], change: {} })).toBeNull();
    expect(describeMailChange({ tool: 'something_else', mailboxId: 'shop', messageIds: ['m1'], change: { markRead: true } })).toBeNull();
    expect(describeMailChange('x')).toBeNull();
  });
});

const SHOP = { id: 'shop', label: 'Shop', provider: 'gmail', address: 'owner@shop.test', features: { organise: true, send: true, calendar: true } };
const POST = { id: 'post', label: 'Post', provider: 'imap', address: 'post@shop.test', features: { organise: false, send: false, calendar: false } };
const base = (): Settings => Settings.parse({ bots: [defaultBot(), { ...defaultBot(), id: 'clerk', name: 'Clerk', tools: ['read_file', 'my_connector__lookup'] }], mail: { mailboxes: [SHOP, POST] } });
const toolsOf = (settings: Settings, botId: string): string[] => settings.bots.find((bot) => bot.id === botId)?.tools ?? [];

describe('E4 / E6: who can do what', () => {
  it('has a tab for each part of the page and a box for each thing a bot may do', () => {
    expect([...MAIL_TABS]).toEqual(['mailboxes', 'messages', 'drafts', 'access', 'rules']);
    expect(TAB_COPY.access).toBe('Who can do what');
    expect([...GRANT_FLAGS]).toEqual(['read', 'draft', 'organise', 'send', 'calendar', 'contacts']);
    for (const flag of GRANT_FLAGS) expect(FLAG_COPY[flag].help.length).toBeGreaterThan(20);
    // Every tool the table can switch on is a tool the app really has.
    for (const tool of Object.values(TOOLS_FOR).flat()) expect(BUILTIN_TOOL_NAMES).toContain(tool);
  });

  it('E6: ticking a box grants the use and puts the matching tools on the bot; unticking the last one takes them off', () => {
    let settings = applyGrant(base(), 'clerk', 'shop', 'read', true);
    expect(grantFor(settings, 'clerk', 'shop')).toMatchObject({ read: true, draft: false, send: false });
    expect(toolsOf(settings, 'clerk')).toEqual(['read_file', 'my_connector__lookup', 'mail_search', 'mail_read', 'mail_attachment']);
    // Parsed again by the settings schema, as saving does.
    expect(Settings.safeParse(settings).success).toBe(true);

    settings = applyGrant(settings, 'clerk', 'shop', 'send', true);
    expect(toolsOf(settings, 'clerk')).toContain('mail_send');
    expect(toolsOf(settings, 'clerk')).not.toContain('mail_draft');
    expect(mailAccessFor(settings, 'clerk')).toMatchObject({ read: true, send: true, draft: false });

    // A second mailbox keeps the tools alive when the first is unticked.
    settings = applyGrant(settings, 'clerk', 'post', 'read', true);
    settings = applyGrant(settings, 'clerk', 'shop', 'read', false);
    expect(grantFor(settings, 'clerk', 'shop')).toMatchObject({ read: false, send: false });
    expect(toolsOf(settings, 'clerk')).toEqual(['read_file', 'my_connector__lookup', 'mail_search', 'mail_read', 'mail_attachment']);
    settings = applyGrant(settings, 'clerk', 'post', 'read', false);
    expect(toolsOf(settings, 'clerk')).toEqual(['read_file', 'my_connector__lookup']);
    // The other bot was never touched.
    expect(toolsOf(settings, 'assistant')).toEqual(toolsOf(base(), 'assistant'));
  });

  it('the calendar box grants looking or adding, with the tools for each', () => {
    let settings = applyGrant(base(), 'clerk', 'shop', 'calendar', 'read');
    expect(toolsOf(settings, 'clerk')).toContain('calendar_events');
    expect(toolsOf(settings, 'clerk')).not.toContain('calendar_create');
    settings = applyGrant(settings, 'clerk', 'shop', 'calendar', 'write');
    expect(toolsOf(settings, 'clerk')).toEqual(expect.arrayContaining(['calendar_events', 'calendar_create', 'calendar_update', 'calendar_cancel']));
    settings = applyGrant(settings, 'clerk', 'shop', 'calendar', 'none');
    expect(toolsOf(settings, 'clerk')).toEqual(['read_file', 'my_connector__lookup']);
  });

  it('taking "ask to send" away from a bot removes the rules that let it send unasked', () => {
    let settings = applyGrant(base(), 'clerk', 'shop', 'send', true);
    settings = withRule(settings, newSendRule(settings) as SendRule);
    expect(settings.mail.sendRules).toHaveLength(1);
    settings = applyGrant(settings, 'clerk', 'shop', 'send', false);
    expect(settings.mail.sendRules).toEqual([]);
    expect(toolsOf(settings, 'clerk')).not.toContain('mail_send');
  });

  it('says why a box cannot be ticked, and changes nothing for a bot or mailbox that is not there', () => {
    const settings = base();
    const [shop, post] = settings.mail.mailboxes;
    const bot = settings.bots[0] as Settings['bots'][number];
    expect(grantBlocked(shop as Settings['mail']['mailboxes'][number], bot, 'send')).toBeNull();
    expect(grantBlocked(post as Settings['mail']['mailboxes'][number], bot, 'send')).toContain('connected without sending');
    expect(grantBlocked(post as Settings['mail']['mailboxes'][number], bot, 'organise')).toContain('reading only');
    expect(grantBlocked(post as Settings['mail']['mailboxes'][number], bot, 'calendar')).toMatch(/calendar/i);
    expect(grantBlocked(shop as Settings['mail']['mailboxes'][number], { ...bot, preset: 'locked' }, 'draft')).toContain('look, never touch');
    expect(grantBlocked(shop as Settings['mail']['mailboxes'][number], { ...bot, preset: 'locked' }, 'read')).toBeNull();
    expect(grantBlocked(shop as Settings['mail']['mailboxes'][number], { ...bot, chatOnly: true }, 'read')).toContain('only chats');
    expect(applyGrant(settings, 'nobody', 'shop', 'read', true)).toBe(settings);
    expect(applyGrant(settings, 'clerk', 'nowhere', 'read', true)).toBe(settings);
    expect(withMailTools(bot, settings.mail.mailboxes)).toBe(bot);
  });
});

describe('E4: why a box is greyed out is written on the page, not hidden in a tooltip', () => {
  it('lists each reason once and offers the Mailboxes tab only where the mailbox itself is the reason', () => {
    const settings = base();
    const out = greyedReasons(settings.mail.mailboxes, settings.bots);
    expect(out.reasons.length).toBeGreaterThan(0);
    expect(new Set(out.reasons).size).toBe(out.reasons.length);
    for (const reason of out.reasons) expect(reason).toMatch(/^(Tidy|Ask to send|Calendar|This bot)/);
    expect(out.reasons.join(' ')).toContain('Switch on \u201cSend\u201d for it under Mailboxes first');
    expect(out.fixUnderMailboxes).toBe(true);
    // Everything switched on, an ordinary bot: nothing is greyed and nothing is said.
    const open = settings.mail.mailboxes.map((mailbox) => ({ ...mailbox, provider: 'gmail' as const, features: { organise: true, send: true, calendar: true } }));
    expect(greyedReasons(open, [{ chatOnly: false, preset: 'ask' }])).toEqual({ reasons: [], fixUnderMailboxes: false });
    // A bot's own setting is not something the Mailboxes tab can change.
    expect(greyedReasons(open, [{ chatOnly: true, preset: 'ask' }])).toEqual({ reasons: ['This bot only chats and uses no tools.'], fixUnderMailboxes: false });
    const section = readFileSync(join(__dirname, '../../../src/renderer/src/features/mail/AccessAndRules.tsx'), 'utf8');
    expect(section).toContain('data-testid="mail-grant-greyed"');
  });
});

describe('E8: the sending rules editor', () => {
  it('says plainly that nothing is sent without a yes unless a rule matches', () => {
    expect(NOTHING_WITHOUT_YES).toMatch(/^Nothing is sent without your yes, unless a rule here matches\./);
    expect(NOTHING_WITHOUT_YES).toContain('a bot cannot decide');
  });

  it('a rule can only be added for a bot that may already ask to send, starts with the narrowest conditions, and is a valid rule', () => {
    expect(newSendRule(base())).toBeNull();
    expect(ruleTargets(base())).toEqual([]);
    const settings = applyGrant(base(), 'clerk', 'shop', 'send', true);
    expect(ruleTargets(settings)).toEqual([{ botId: 'clerk', botName: 'Clerk', mailboxId: 'shop', mailboxLabel: 'Shop' }]);
    const rule = newSendRule(settings) as SendRule;
    expect(rule).toEqual({ id: 'rule-1', enabled: true, botId: 'clerk', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, allowAttachments: false, dailyCap: 20 });
    expect(SendRule.parse(rule)).toEqual(rule);
    const withOne = withRule(settings, rule);
    expect(newSendRule(withOne)?.id).toBe('rule-2');
    expect(Settings.safeParse(withOne).success).toBe(true);
    expect(withRule(withOne, { ...rule, dailyCap: 5 }).mail.sendRules).toEqual([{ ...rule, dailyCap: 5 }]);
    expect(withoutRule(withOne, 'rule-1').mail.sendRules).toEqual([]);
  });

  it('reads a rule back as one sentence and warns about a rule that can never apply', () => {
    const settings = applyGrant(base(), 'clerk', 'shop', 'send', true);
    const rule = newSendRule(settings) as SendRule;
    const names = { bot: 'Clerk', mailbox: 'Shop' };
    expect(ruleSentence(rule, names)).toBe(
      'Clerk may send from Shop without asking when it answers a message in a conversation everyone it goes to was already part of, and everyone it goes to is a known contact or inside your business; at most 20 messages a day.',
    );
    expect(ruleSentence({ ...rule, replyInThread: false, recipientsKnown: false, recipientsOwnDomain: true, dailyCap: 1 }, names)).toContain('at most 1 message a day');
    expect(ruleProblem(rule, settings)).toBeNull();
    const none = { ...rule, replyInThread: false, recipientsKnown: false };
    expect(ruleSentence(none, names)).toContain('nothing');
    expect(ruleProblem(none, settings)).toContain('Switch on at least one');
    expect(ruleProblem(rule, base())).toContain('never applies');
    expect(ruleProblem({ ...rule, mailboxId: 'gone' }, settings)).toContain('no longer connected');
  });

  it('known contacts are kept lower case, once each, and only if they are addresses', () => {
    expect(addKnownContact([], '  Dana@Supplier.test ')).toEqual({ ok: true, contacts: ['dana@supplier.test'] });
    expect(addKnownContact(['dana@supplier.test'], 'bo@supplier.test')).toEqual({ ok: true, contacts: ['bo@supplier.test', 'dana@supplier.test'] });
    expect(addKnownContact(['dana@supplier.test'], 'DANA@supplier.test')).toMatchObject({ ok: false });
    for (const bad of ['', 'dana', 'dana@', 'Dana <dana@supplier.test>', 'a b@x.test']) expect(addKnownContact([], bad), bad).toMatchObject({ ok: false });
  });
});

describe('E7: drafts and messages on the page', () => {
  const draft = { id: 'd-1', mailboxId: 'shop', to: ['dana@supplier.test'], cc: [], bcc: [], subject: 'Order', text: 'Hello', inReplyTo: 'm1', state: 'draft' as const };

  it('turns the edit form into a valid draft edit, and says what is wrong with an address', () => {
    const form = { ...formOf(draft), to: 'dana@supplier.test; Bo@Supplier.test\n dana@supplier.test', cc: '', text: 'Hello again' };
    const edit = draftEditOf(draft, form, ['a'.repeat(64)]);
    expect(edit).toEqual({ ok: true, edit: { id: 'd-1', mailboxId: 'shop', to: ['dana@supplier.test', 'Bo@Supplier.test'], cc: [], bcc: [], subject: 'Order', text: 'Hello again', inReplyTo: 'm1', removeAttachments: ['a'.repeat(64)] } });
    expect(MailDraftEdit.safeParse(edit.ok ? edit.edit : null).success).toBe(true);
    expect(draftEditOf(draft, { ...form, bcc: 'not-an-address' })).toEqual({ ok: false, message: 'This is not an email address: not-an-address' });
    expect(parseRecipients('a@x.test, b@x.test c@x.test')).toEqual({ ok: true, addresses: ['a@x.test', 'b@x.test', 'c@x.test'] });
    expect(parseRecipients('')).toEqual({ ok: true, addresses: [] });
  });

  it('"Ask to send" asks about the draft as it is saved: unsaved changes, no recipient, a sent or waiting draft block it', () => {
    expect(sendBlocked(draft, false)).toBeNull();
    expect(sendBlocked(draft, true)).toContain('Save your changes first');
    expect(sendBlocked({ ...draft, to: [] }, false)).toContain('Add somebody');
    expect(sendBlocked({ ...draft, state: 'sent' }, false)).toContain('has been sent');
    expect(sendBlocked({ ...draft, state: 'awaiting-approval' }, false)).toContain('already waiting');
    expect(sendBlocked({ ...draft, state: 'failed' }, false)).toBeNull();
  });

  it('says who really asked: a send the owner asked for from Drafts is not "the bot asked, in a chat"', () => {
    const titles = new Map<string, string>();
    expect(describeAsker({ kind: 'mail-send', runId: 'mail-send:d1', unattended: false, botName: 'Assistant' }, titles)).toBe('You asked for this yourself, from Mail, then Drafts.');
    expect(describeAsker({ kind: 'mail-send', runId: 'mail-send:d1', unattended: true, botName: 'Assistant' }, titles)).toContain('while nobody was there');
    // A bot's own request, from a chat or a task, is still named as the bot's.
    expect(describeAsker({ kind: 'mail-send', runId: 'run-7', sessionId: 's1', unattended: false, botName: 'Assistant' }, titles)).toBe('Assistant asked, in the chat.');
    expect(describeAsker({ kind: 'tool-call', runId: 'mail-send:x', unattended: false, botName: 'Assistant' }, titles)).toBe('Assistant asked, in a chat.');
  });

  it('says in one sentence that an allowed message did not go out, to whom, why, and that it is kept', () => {
    expect(failedSendWords({ to: ['ada@customer.test'], subject: 'Re: Order 4411', note: 'Not sent. The mail service is not answering right now. Try again in a moment.' })).toBe(
      'The message \u201cRe: Order 4411\u201d to ada@customer.test was not sent. The mail service is not answering right now. Try again in a moment. It is kept as a draft, so nothing is lost.',
    );
    expect(failedSendWords({ to: ['a@x.test', 'b@x.test', 'c@x.test'], subject: ' ', note: 'Not sent: this mailbox has reached its limit of 5 messages for today' })).toBe(
      'The message to a@x.test and 2 more was not sent. This mailbox has reached its limit of 5 messages for today. It is kept as a draft, so nothing is lost.',
    );
    expect(failedSendWords({ to: [], subject: 'x' })).toBe('The message \u201cx\u201d was not sent. It is kept as a draft, so nothing is lost.');
    const at = (state: 'failed' | 'draft' | 'sent', updatedAt: string) => ({ state, updatedAt });
    expect(failedSends([at('draft', '2026-01-03'), at('failed', '2026-01-01'), at('sent', '2026-01-04'), at('failed', '2026-01-02')])).toEqual([at('failed', '2026-01-02'), at('failed', '2026-01-01')]);
    // It is on the page where the yes was given, and on the Mail entry of the left rail.
    expect(readFileSync(join(__dirname, '../../../src/renderer/src/features/approvals/ApprovalsView.tsx'), 'utf8')).toContain('<FailedSendNotices />');
    expect(readFileSync(join(__dirname, '../../../src/renderer/src/shell/NavRail.tsx'), 'utf8')).toContain('<MailBadge />');
  });

  it('a blocked, disguised or macro attachment cannot be handed to a bot from the page', () => {
    const sniff = { detected: 'pdf' as const, declared: 'pdf' as const, mismatch: false, macro: false, encrypted: false, sizeBytes: 1, sha256: 'a'.repeat(64) };
    expect(attachmentWords({ state: 'extracted', sniff })).toMatchObject({ canPreview: true, canRelease: true });
    expect(attachmentWords({ state: 'quarantined', sniff })).toMatchObject({ canPreview: true, canRelease: true });
    expect(attachmentWords({ state: 'blocked', sniff })).toMatchObject({ canPreview: false, canRelease: false });
    expect(attachmentWords({ state: 'quarantined', sniff: { ...sniff, mismatch: true } })).toMatchObject({ canPreview: false, canRelease: false });
    expect(attachmentWords({ state: 'extracted', sniff: { ...sniff, macro: true } })).toMatchObject({ canRelease: false });
  });
});
