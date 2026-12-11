import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SENDER_CHECK_COPY } from '../../../src/renderer/src/features/mailboxes/mailboxCopy';
import { MailFields, senderCheckOf } from '../../../src/renderer/src/features/routines/MailFields';
import { describeTrigger, EMPTY_MAIL_WHEN, EMPTY_WHEN, fromTrigger, parseSenders, routineNotice, runLabel, toMailTrigger, toTrigger } from '../../../src/renderer/src/features/routines/schedule';
import { toolLabel } from '../../../src/renderer/src/features/routines/toolWords';
import { RoutineTrigger } from '../../../src/shared/routines';
import type { RoutineRun } from '../../../src/shared/routines';

const now = new Date('2026-12-05T12:00:00Z');

describe('routine form: "When mail arrives"', () => {
  it('needs a mailbox, and turns only the filled-in fields into the match', () => {
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'mail' }, 'UTC', now)).toEqual({ ok: false, error: 'Choose which mailbox this task watches.' });
    expect(toMailTrigger({ ...EMPTY_MAIL_WHEN, mailboxId: 'shop' })).toEqual({ ok: true, trigger: { kind: 'mail', mailboxId: 'shop', match: {} } });
    const full = toMailTrigger({ ...EMPTY_MAIL_WHEN, mailboxId: 'shop', from: ' supplier.example.test ', to: 'orders@shop.example.test', subject: ' invoice ', label: 'Suppliers', hasAttachment: true });
    expect(full).toEqual({ ok: true, trigger: { kind: 'mail', mailboxId: 'shop', match: { from: 'supplier.example.test', to: 'orders@shop.example.test', subjectContains: 'invoice', label: 'Suppliers', hasAttachment: true } } });
    if (full.ok) expect(RoutineTrigger.safeParse(full.trigger).success).toBe(true);
    expect(toMailTrigger({ ...EMPTY_MAIL_WHEN, mailboxId: 'shop', from: 'two words' }).ok).toBe(false);
  });

  it('"only from these people" needs real addresses, stores them in lower case, and never lists a tool twice', () => {
    expect(parseSenders('Ana@Boss.example.test, <bob@x.test>\nana@boss.example.test; not-an-address')).toEqual({ senders: ['ana@boss.example.test', 'bob@x.test'], bad: ['not-an-address'] });
    const base = { ...EMPTY_MAIL_WHEN, mailboxId: 'shop', trustedOn: true };
    expect(toMailTrigger(base)).toEqual({ ok: false, error: 'Add at least one address under “Only from these people”, or switch that part off.' });
    expect(toMailTrigger({ ...base, trustedSenders: 'boss' })).toMatchObject({ ok: false, error: expect.stringContaining('not an email address') as string });
    const ok = toMailTrigger({ ...base, trustedSenders: 'Ana@Boss.example.test', trustedTools: ['notes', 'notes', 'read_file'] });
    expect(ok).toEqual({ ok: true, trigger: { kind: 'mail', mailboxId: 'shop', match: {}, trusted: { senders: ['ana@boss.example.test'], tools: ['notes', 'read_file'] } } });
    if (ok.ok) expect(RoutineTrigger.safeParse(ok.trigger).success).toBe(true);
    // Switched off, whatever is still typed in the box is not part of the trigger.
    expect(toMailTrigger({ ...base, trustedOn: false, trustedSenders: 'ana@boss.example.test' })).toEqual({ ok: true, trigger: { kind: 'mail', mailboxId: 'shop', match: {} } });
  });

  it('opens a saved mail task with its fields, and saving it again gives the same trigger', () => {
    const trigger = RoutineTrigger.parse({ kind: 'mail', mailboxId: 'shop', match: { from: 'a@b.test', subjectContains: 'invoice', hasAttachment: true }, trusted: { senders: ['ana@boss.example.test', 'bob@x.test'], tools: ['notes'] } });
    const form = fromTrigger(trigger);
    expect(form.kind).toBe('mail');
    expect(form.mail).toEqual({ mailboxId: 'shop', from: 'a@b.test', to: '', subject: 'invoice', label: '', hasAttachment: true, trustedOn: true, trustedSenders: 'ana@boss.example.test\nbob@x.test', trustedTools: ['notes'] });
    expect(toTrigger(form, 'UTC', now)).toEqual({ ok: true, trigger });
    expect(describeTrigger(trigger, 'UTC', (id) => (id === 'shop' ? 'Shop mail' : undefined))).toBe('When a message from a@b.test, with “invoice” in the subject, with an attachment arrives in the mailbox Shop mail. Mail from 2 trusted senders may ask for more.');
  });

  it('says what started a run, and that mail is waiting rather than skipped', () => {
    const run: RoutineRun = { id: 'r1', routineId: 'a', scheduledFor: now.toISOString(), status: 'rate-limited', notified: false, eventKey: 'shop:m1', eventLabel: 'Mail from a@b.test: Hello' };
    expect(runLabel(run)).toBe('Waiting (it has started as often as allowed for now)');
    expect(routineNotice('Sort mail', run).text).toBe('“Sort mail” has mail waiting: it has started as often as its limit allows for now.');
    expect(runLabel({ ...run, eventKey: undefined, eventLabel: undefined } as RoutineRun)).toBe('Skipped (it had already run as often as allowed)');
    expect(toolLabel('read_file')).toBe('Read files');
    expect(toolLabel('crm__list')).toBe('crm__list');
  });

  it('shows the mailbox picker, the match fields and the plain explanation of who may give the bot work', () => {
    const props = { patch: () => undefined, mailboxes: [{ id: 'shop', label: 'Shop', address: 'owner@shop.example.test', enabled: true }, { id: 'old', label: 'Old', address: 'old@shop.example.test', enabled: false }], botTools: ['read_file', 'notes'], maxRuns: 6, setMaxRuns: () => undefined };
    const closed = renderToStaticMarkup(createElement(MailFields, { ...props, mail: { ...EMPTY_MAIL_WHEN, mailboxId: 'shop' } }));
    for (const id of ['routine-mail-mailbox', 'routine-mail-from', 'routine-mail-subject', 'routine-mail-attachment', 'routine-mail-trusted', 'routine-mail-max-runs']) expect(closed).toContain(`data-testid="${id}"`);
    expect(closed).toContain('Shop (owner@shop.example.test)');
    expect(closed).not.toContain('old@shop.example.test');
    expect(closed).toContain('Only from these people');
    expect(closed).toContain('your own mail service confirms it really came from that address');
    expect(closed).toContain('never the message itself');
    expect(closed).not.toContain('routine-mail-trusted-senders');
    const open = renderToStaticMarkup(createElement(MailFields, { ...props, mail: { ...EMPTY_MAIL_WHEN, mailboxId: 'shop', trustedOn: true, trustedTools: ['notes'] } }));
    expect(open).toContain('data-testid="routine-mail-trusted-senders"');
    expect(open).toContain('An email can never approve anything or change a setting');
    expect(open.match(/data-testid="routine-mail-trusted-tool"/g)).toHaveLength(2);
    expect(open).toContain('Read files');
    const none = renderToStaticMarkup(createElement(MailFields, { ...props, mailboxes: [], mail: EMPTY_MAIL_WHEN }));
    expect(none).toContain('data-testid="routine-mail-no-mailbox"');
    // No technical or vendor words in what the owner reads.
    for (const word of ['DKIM', 'DMARC', 'SPF', 'header', 'token', 'LLM']) expect(open).not.toContain(word);
  });

  it('warns when the chosen bot may not read the chosen mailbox, with the one-click way to allow it', () => {
    const props = { patch: () => undefined, mailboxes: [{ id: 'shop', label: 'Shop', address: 'owner@shop.example.test', enabled: true }], botTools: [], maxRuns: 6, setMaxRuns: () => undefined, mail: { ...EMPTY_MAIL_WHEN, mailboxId: 'shop' } };
    const blocked = renderToStaticMarkup(createElement(MailFields, { ...props, bot: { name: 'Assistant', canRead: false }, onAllowRead: () => undefined }));
    expect(blocked).toContain('data-testid="routine-mail-no-read"');
    expect(blocked).toContain('Assistant is not allowed to read this mailbox yet, so new mail could not start this task.');
    expect(blocked).toContain('Let Assistant read this mailbox');
    const fine = renderToStaticMarkup(createElement(MailFields, { ...props, bot: { name: 'Assistant', canRead: true }, onAllowRead: () => undefined }));
    expect(fine).not.toContain('routine-mail-no-read');
    // Before a mailbox is chosen there is nothing to warn about.
    const unchosen = renderToStaticMarkup(createElement(MailFields, { ...props, mail: EMPTY_MAIL_WHEN, bot: { name: 'Assistant', canRead: false } }));
    expect(unchosen).not.toContain('routine-mail-no-read');
  });

  it('does not offer "Only from these people" where the sender cannot be confirmed, and says what to do instead of pointing at a setting that is not there', () => {
    expect(senderCheckOf({ provider: 'gmail' })).toBe('ok');
    expect(senderCheckOf({ provider: 'microsoft' })).toBe('not-available');
    const imap = { host: 'imap.example.test', port: 993, security: 'tls' as const, smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls' as const, username: 'o' };
    expect(senderCheckOf({ provider: 'imap', imap })).toBe('needs-server-name');
    expect(senderCheckOf({ provider: 'imap', imap: { ...imap, authservId: 'mx.example.test' } })).toBe('ok');

    const base = { patch: () => undefined, botTools: [], maxRuns: 6, setMaxRuns: () => undefined, mail: { ...EMPTY_MAIL_WHEN, mailboxId: 'shop' } };
    const box = (senderCheck: 'ok' | 'not-available' | 'needs-server-name') => [{ id: 'shop', label: 'Shop', address: 'owner@shop.example.test', enabled: true, senderCheck }];
    const microsoft = renderToStaticMarkup(createElement(MailFields, { ...base, mailboxes: box('not-available') }));
    expect(microsoft).toMatch(/data-testid="routine-mail-trusted-on"[^>]*disabled/);
    expect(microsoft).toContain('Not available yet for Microsoft 365 and Outlook mailboxes');
    const password = renderToStaticMarkup(createElement(MailFields, { ...base, mailboxes: box('needs-server-name') }));
    expect(password).toMatch(/data-testid="routine-mail-trusted-on"[^>]*disabled/);
    // It names the field that really exists on the mailbox's card.
    expect(password).toContain(SENDER_CHECK_COPY.label);
    const ok = renderToStaticMarkup(createElement(MailFields, { ...base, mailboxes: box('ok') }));
    expect(ok).not.toMatch(/data-testid="routine-mail-trusted-on"[^>]*disabled/);
    expect(ok).not.toContain('routine-mail-trusted-unavailable');
    // A task saved earlier with it on can still be switched off, and is told it cannot start.
    const stale = renderToStaticMarkup(createElement(MailFields, { ...base, mailboxes: box('not-available'), mail: { ...EMPTY_MAIL_WHEN, mailboxId: 'shop', trustedOn: true } }));
    expect(stale).not.toMatch(/data-testid="routine-mail-trusted-on"[^>]*disabled/);
    expect(stale).toContain('data-testid="routine-mail-trusted-cannot"');
  });
});
