import { describe, expect, it } from 'vitest';
import { mailAccessChanges } from '../../src/main/audit/mailAccessChanges';
import { AuditInput } from '../../src/shared/audit';
import { MailSettings } from '../../src/shared/mail';

const mailbox = (grants: unknown[]): Record<string, unknown> => ({ id: 'shop', label: 'Shop', provider: 'gmail', address: 'owner@shop.test', grants });
const mail = (grants: unknown[], sendRules: unknown[] = []): MailSettings => MailSettings.parse({ mailboxes: [mailbox(grants)], sendRules });

describe('every grant or revocation of a mailbox use is an activity-log line (E18)', () => {
  it('writes one line per use a bot gains or loses, and for a change of its calendar level', () => {
    const before = mail([{ botId: 'clerk', read: true }]);
    const after = mail([{ botId: 'clerk', read: true, draft: true, send: true, calendar: 'read' }, { botId: 'buyer', read: true }]);
    const lines = mailAccessChanges(before, after);
    expect(lines).toEqual([
      { kind: 'grant', botId: 'clerk', action: 'mail-draft', status: 'granted', resource: 'mailbox shop' },
      { kind: 'grant', botId: 'clerk', action: 'mail-send', status: 'granted', resource: 'mailbox shop' },
      { kind: 'grant', botId: 'clerk', action: 'calendar', status: 'granted', resource: 'mailbox shop', detail: 'calendar none -> read' },
      { kind: 'grant', botId: 'buyer', action: 'mail-read', status: 'granted', resource: 'mailbox shop' },
    ]);
    for (const line of lines) expect(AuditInput.safeParse(line).success).toBe(true);

    // Taking it away again, by unticking or by dropping the row, is logged as well.
    const revoked = mailAccessChanges(after, mail([{ botId: 'clerk', read: true, calendar: 'none' }]));
    expect(revoked.map((line) => [line.botId, line.action, line.status])).toEqual([
      ['clerk', 'mail-draft', 'revoked'],
      ['clerk', 'mail-send', 'revoked'],
      ['clerk', 'calendar', 'revoked'],
      ['buyer', 'mail-read', 'revoked'],
    ]);
  });

  it('says nothing when access did not change, whatever else in the mail settings did', () => {
    const before = mail([{ botId: 'clerk', read: true }]);
    expect(mailAccessChanges(before, before)).toEqual([]);
    const relabelled = MailSettings.parse({ mailboxes: [{ ...mailbox([{ botId: 'clerk', read: true }]), label: 'The shop' }], knownContacts: ['a@b.test'] });
    expect(mailAccessChanges(before, relabelled)).toEqual([]);
  });

  it('a mailbox that is removed takes its grants with it, and that is a revocation', () => {
    const before = mail([{ botId: 'clerk', read: true, send: true }]);
    expect(mailAccessChanges(before, MailSettings.parse({})).map((line) => [line.action, line.status])).toEqual([
      ['mail-read', 'revoked'],
      ['mail-send', 'revoked'],
    ]);
  });

  it('logs a standing send rule when it is made, switched, changed and removed, and never an address', () => {
    const rule = { id: 'r1', botId: 'clerk', mailboxId: 'shop', dailyCap: 5 };
    const none = mail([{ botId: 'clerk', send: true }]);
    const made = mail([{ botId: 'clerk', send: true }], [rule]);
    expect(mailAccessChanges(none, made)).toEqual([
      { kind: 'grant', botId: 'clerk', action: 'mail-send-rule', status: 'granted', resource: 'mailbox shop', detail: 'rule r1; daily cap 5; reply-in-thread, known-recipients' },
    ]);
    const off = mail([{ botId: 'clerk', send: true }], [{ ...rule, enabled: false }]);
    expect(mailAccessChanges(made, off)[0]).toMatchObject({ status: 'revoked', detail: expect.stringContaining('switched off') as unknown });
    expect(mailAccessChanges(off, made)[0]).toMatchObject({ status: 'granted' });
    const raised = mail([{ botId: 'clerk', send: true }], [{ ...rule, dailyCap: 50 }]);
    expect(mailAccessChanges(made, raised)).toEqual([{ kind: 'grant', botId: 'clerk', action: 'mail-send-rule', status: 'changed', resource: 'mailbox shop', detail: 'rule r1; daily cap 50; reply-in-thread, known-recipients' }]);
    expect(mailAccessChanges(made, none)[0]).toMatchObject({ status: 'revoked', detail: 'rule r1 removed' });
    expect(JSON.stringify([...mailAccessChanges(none, made), ...mailAccessChanges(made, none)])).not.toContain('owner@shop.test');
  });
});
