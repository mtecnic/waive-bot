import { describe, expect, it } from 'vitest';
import {
  DocumentSummary,
  grantFor,
  imapEndpoints,
  mailAccessFor,
  MailboxConfig,
  MailboxCredential,
  mailboxesFor,
  MailDraftEdit,
  MailSendPayload,
  MailSettings,
  newMailboxId,
  NO_MAIL_ACCESS,
  ownDomainsOf,
  pruneMailReferences,
  ReaderSummary,
  reconnectedMailbox,
  sendCapsFor,
  SendRule,
  sendRuleCovers,
  syncWindow,
} from '../../src/shared/mail';
import type { SendRuleFacts } from '../../src/shared/mail';
import { CalendarEventInput } from '../../src/shared/calendar';
import { MailboxDav } from '../../src/shared/dav';
import { OAUTH_ENDPOINTS, OAuthSettings, scopesFor } from '../../src/shared/oauth';
import { applyWorkflow, GOALS_BUILT, WORKFLOW_TEMPLATES } from '../../src/shared/workflows';
import { Settings } from '../../src/shared/settings';

const IMAP = { host: 'IMAP.Example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 587, smtpSecurity: 'starttls', username: 'shop@example.test' } as const;

function mail(over: Record<string, unknown> = {}): { mail: MailSettings } {
  return {
    mail: MailSettings.parse({
      mailboxes: [
        {
          id: 'shop',
          label: 'Shop',
          provider: 'imap',
          address: 'Shop@Example.test',
          imap: IMAP,
          features: { organise: true, send: true, calendar: false },
          grants: [
            { botId: 'reader', read: true },
            { botId: 'clerk', read: true, draft: true, organise: true, send: true, calendar: 'write' },
          ],
        },
        { id: 'office', label: 'Office', provider: 'gmail', address: 'office@example.test', features: { calendar: true }, grants: [{ botId: 'clerk', read: true, calendar: 'read', send: true, organise: true }] },
        { id: 'off', label: 'Off', provider: 'gmail', address: 'old@example.test', enabled: false, grants: [{ botId: 'reader', read: true, draft: true }] },
      ],
      ...over,
    }),
  };
}

describe('mail settings', () => {
  it('starts a mailbox with everything a bot could do switched off', () => {
    const box = MailboxConfig.parse({ id: 'a', label: 'A', provider: 'gmail', address: 'a@example.test' });
    expect(box).toMatchObject({ enabled: true, features: { organise: false, send: false, calendar: false }, retentionDays: 30, pollMinutes: 5, maxSendsPerDay: 100, ownDomains: [], grants: [] });
    const withGrant = MailboxConfig.parse({ id: 'a', label: 'A', provider: 'gmail', address: 'a@example.test', grants: [{ botId: 'assistant' }] });
    expect(withGrant.grants[0]).toEqual({ botId: 'assistant', read: false, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none' });
  });

  it('has no way to say "no encryption" for a password mailbox, and no place for a password', () => {
    expect(MailboxConfig.safeParse({ id: 'a', label: 'A', provider: 'imap', address: 'a@example.test', imap: { ...IMAP, security: 'none' } }).success).toBe(false);
    expect(MailboxConfig.safeParse({ id: 'a', label: 'A', provider: 'imap', address: 'a@example.test', imap: { ...IMAP, smtpSecurity: 'plain' } }).success).toBe(false);
    const parsed = MailboxConfig.parse({ id: 'a', label: 'A', provider: 'imap', address: 'a@example.test', imap: { ...IMAP, password: 'hunter2' }, password: 'hunter2' });
    expect(JSON.stringify(parsed)).not.toContain('hunter2');
  });

  it('refuses ids that are not safe as file names and vault keys, and ranges outside the documented ones', () => {
    for (const id of ['Shop', 'a:b', '../x', '', 'a b']) expect(MailboxConfig.safeParse({ id, label: 'A', provider: 'gmail', address: 'a@example.test' }).success, id).toBe(false);
    const base = { id: 'a', label: 'A', provider: 'gmail', address: 'a@example.test' };
    for (const bad of [{ retentionDays: 0 }, { retentionDays: 366 }, { pollMinutes: 0 }, { pollMinutes: 121 }, { maxSendsPerDay: 1001 }]) {
      expect(MailboxConfig.safeParse({ ...base, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(MailSettings.safeParse({ mailboxes: Array.from({ length: 17 }, (_, i) => ({ ...base, id: `m${i}` })) }).success).toBe(false);
  });

  it('never lets a send rule cover attachments, by schema', () => {
    const rule = SendRule.parse({ id: 'r1', botId: 'clerk', mailboxId: 'shop' });
    expect(rule).toEqual({ id: 'r1', enabled: true, botId: 'clerk', mailboxId: 'shop', replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, allowAttachments: false, dailyCap: 20 });
    expect(SendRule.safeParse({ id: 'r1', botId: 'clerk', mailboxId: 'shop', allowAttachments: true }).success).toBe(false);
    expect(SendRule.safeParse({ id: 'r1', botId: 'clerk', mailboxId: 'shop', dailyCap: 501 }).success).toBe(false);
  });
});

describe('who may do what with which mailbox', () => {
  const settings = mail();

  it('gives a bot exactly what it was granted on a mailbox, and nothing on one it was not granted', () => {
    expect(grantFor(settings, 'reader', 'shop')).toEqual({ read: true, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none' });
    expect(grantFor(settings, 'stranger', 'shop')).toEqual(NO_MAIL_ACCESS);
    expect(grantFor(settings, 'reader', 'nowhere')).toEqual(NO_MAIL_ACCESS);
  });

  it('never lets a grant reach past what the mailbox was connected for', () => {
    // 'shop' has no calendar feature: the calendar grant counts for nothing there.
    expect(grantFor(settings, 'clerk', 'shop')).toEqual({ read: true, draft: true, organise: true, send: true, calendar: 'none', contacts: 'none' });
    // 'office' was connected for reading and the calendar only: no sending, no tidying, whatever the grant says.
    expect(grantFor(settings, 'clerk', 'office')).toEqual({ read: true, draft: false, organise: false, send: false, calendar: 'read', contacts: 'none' });
  });

  it('gives nothing on a mailbox that is switched off', () => {
    expect(grantFor(settings, 'reader', 'off')).toEqual(NO_MAIL_ACCESS);
    expect(mailboxesFor(settings, 'reader', 'read').map((m) => m.id)).toEqual(['shop']);
  });

  it('sums a bot\'s access across mailboxes for deciding which tools it is offered', () => {
    expect(mailAccessFor(settings, 'clerk')).toEqual({ read: true, draft: true, organise: true, send: true, calendar: 'read', contacts: 'none' });
    expect(mailAccessFor(settings, 'reader')).toEqual({ read: true, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none' });
    expect(mailAccessFor(settings, 'stranger')).toEqual(NO_MAIL_ACCESS);
    expect(mailAccessFor(Settings.parse({}), 'assistant')).toEqual(NO_MAIL_ACCESS);
  });

  it('lists the mailboxes a bot may use for one need', () => {
    expect(mailboxesFor(settings, 'clerk', 'send').map((m) => m.id)).toEqual(['shop']);
    expect(mailboxesFor(settings, 'clerk', 'read').map((m) => m.id)).toEqual(['shop', 'office']);
    expect(mailboxesFor(settings, 'clerk', 'calendar-read').map((m) => m.id)).toEqual(['office']);
    expect(mailboxesFor(settings, 'clerk', 'calendar-write')).toEqual([]);
    expect(mailboxesFor(settings, 'reader', 'draft')).toEqual([]);
  });

  it('reads the business\'s own domains, the sync window and the two servers from a mailbox', () => {
    const shop = settings.mail.mailboxes[0] as MailboxConfig;
    expect(ownDomainsOf({ address: 'Shop@Example.test', ownDomains: ['@Partner.test', 'example.test', ' '] })).toEqual(['example.test', 'partner.test']);
    expect(syncWindow(shop, new Date('2026-03-31T00:00:00.000Z'))).toEqual({ sinceIso: '2026-03-01T00:00:00.000Z', pollMs: 300_000 });
    expect(imapEndpoints({ ...IMAP, pinnedCertSha256: 'a'.repeat(64), authservId: 'MX.Example.test' })).toEqual({
      incoming: { host: 'imap.example.test', port: 993, security: 'tls', pinnedCertSha256: 'a'.repeat(64) },
      outgoing: { host: 'smtp.example.test', port: 587, security: 'starttls' },
      username: 'shop@example.test',
      authservId: 'mx.example.test',
    });
  });

  it('makes a recognisable, unused id for a new mailbox', () => {
    expect(newMailboxId([], 'Shop.Owner+x@Example.test')).toBe('shop-owner-x-example-test');
    expect(newMailboxId(['a-example-test'], 'a@example.test')).toBe('a-example-test-2');
    expect(newMailboxId(['a-example-test', 'a-example-test-2'], 'a@example.test')).toBe('a-example-test-3');
    expect(newMailboxId([], '@@@')).toBe('mailbox');
    expect(newMailboxId([], `${'x'.repeat(80)}@example.test`).length).toBeLessThanOrEqual(40);
  });
});

describe('send rules (E8): judged by code on the facts of one message', () => {
  const rule = SendRule.parse({ id: 'replies', botId: 'clerk', mailboxId: 'shop' });
  const facts = (over: Partial<SendRuleFacts> = {}): SendRuleFacts => ({
    botId: 'clerk',
    mailboxId: 'shop',
    recipients: ['customer@buyer.test'],
    attachmentCount: 0,
    replyInThread: true,
    autoSubmittedThread: false,
    ...over,
  });
  const context = { knownContacts: ['Customer@Buyer.test'], ownDomains: ['example.test'] };

  it('covers a reply in a thread to a known contact', () => {
    expect(sendRuleCovers(rule, facts(), context)).toEqual({ covers: true });
    // Somebody inside the business is known without being listed.
    expect(sendRuleCovers(rule, facts({ recipients: ['colleague@example.test'] }), context)).toEqual({ covers: true });
  });

  it.each([
    ['a rule that is switched off', { ...rule, enabled: false }, {}, 'rule-off'],
    ['another bot', rule, { botId: 'reader' }, 'other-bot-or-mailbox'],
    ['another mailbox', rule, { mailboxId: 'office' }, 'other-bot-or-mailbox'],
    ['no recipient', rule, { recipients: [] }, 'no-recipient'],
    ['an attachment', rule, { attachmentCount: 1 }, 'has-attachment'],
    ['a thread an automatic sender began', rule, { autoSubmittedThread: true }, 'automatic-sender'],
    ['a new message where the rule is for replies', rule, { replyInThread: false }, 'not-a-reply'],
    ['one unknown recipient among known ones', rule, { recipients: ['customer@buyer.test', 'stranger@elsewhere.test'] }, 'recipient-unknown'],
    ['a look-alike domain', rule, { recipients: ['boss@example.test.evil.test'] }, 'recipient-unknown'],
    ['an outside recipient where only the own domain is allowed', { ...rule, recipientsOwnDomain: true }, {}, 'recipient-outside-own-domain'],
  ] as [string, SendRule, Partial<SendRuleFacts>, string][])('does not cover %s', (_name, r, over, reason) => {
    expect(sendRuleCovers(r, facts(over), context)).toEqual({ covers: false, reason });
  });

  it('with both recipient conditions off still refuses attachments, automatic senders and other bots', () => {
    const open = { ...rule, replyInThread: false, recipientsKnown: false };
    expect(sendRuleCovers(open, facts({ recipients: ['anyone@anywhere.test'], replyInThread: false }), context)).toEqual({ covers: true });
    expect(sendRuleCovers(open, facts({ attachmentCount: 2 }), context).covers).toBe(false);
    expect(sendRuleCovers(open, facts({ autoSubmittedThread: true }), context).covers).toBe(false);
  });

  it('reads the two daily ceilings a rule-based send is counted against', () => {
    const settings = mail({ sendRules: [rule] });
    expect(sendCapsFor(settings, rule)).toEqual({ ruleDailyCap: 20, mailboxDailyMax: 100 });
    expect(sendCapsFor(settings, { mailboxId: 'gone', dailyCap: 5 })).toBeNull();
  });
});

describe('references to things that are gone', () => {
  it('drops grants for deleted bots and rules for deleted bots or mailboxes, and changes nothing else', () => {
    const settings = mail({
      sendRules: [
        { id: 'keep', botId: 'clerk', mailboxId: 'shop' },
        { id: 'no-bot', botId: 'ghost', mailboxId: 'shop' },
        { id: 'no-box', botId: 'clerk', mailboxId: 'gone' },
      ],
    });
    const pruned = pruneMailReferences(settings.mail, new Set(['clerk']));
    expect(pruned.mailboxes.map((m) => m.grants.map((g) => g.botId))).toEqual([['clerk'], ['clerk'], []]);
    expect(pruned.sendRules.map((r) => r.id)).toEqual(['keep']);
    // Nothing to drop means the same object back, so a caller can tell "unchanged" without comparing.
    expect(pruneMailReferences(pruned, new Set(['clerk']))).toBe(pruned);
  });
});

describe('what a bot is given instead of a message', () => {
  const summary = {
    category: 'invoice',
    summary: 'An invoice for March.',
    keyPoints: ['Due on the 30th'],
    questions: [],
    requestedActions: ['Pay 120.00 EUR'],
    amounts: [{ label: 'Total', value: '120.00', currency: 'EUR' }],
    dates: [{ label: 'Due', date: '2026-03-30' }],
    needsReply: false,
    suspicious: false,
    suspicionReasons: [],
    language: 'en',
  };

  it('accepts the fixed summary and nothing more', () => {
    expect(ReaderSummary.parse(summary)).toEqual(summary);
    // Strict: a reply that smuggles another field (an instruction, a tool call) is refused whole.
    expect(ReaderSummary.safeParse({ ...summary, nextAction: 'call mail_send' }).success).toBe(false);
    expect(ReaderSummary.safeParse({ ...summary, amounts: [{ label: 'Total', value: '1', note: 'x' }] }).success).toBe(false);
    expect(ReaderSummary.safeParse({ ...summary, category: 'approved' }).success).toBe(false);
    expect(ReaderSummary.safeParse({ ...summary, summary: 'x'.repeat(601) }).success).toBe(false);
    expect(ReaderSummary.safeParse({ ...summary, keyPoints: Array.from({ length: 9 }, () => 'p') }).success).toBe(false);
    expect(ReaderSummary.safeParse({ ...summary, suspicionReasons: ['made-up-reason'] }).success).toBe(false);
  });

  it('bounds a document summary the same way', () => {
    const doc = { docType: 'invoice', summary: 's', fields: [{ label: 'No', value: '42' }], totals: [{ label: 'Total', amount: '120.00' }], dates: [] };
    expect(DocumentSummary.parse(doc)).toEqual(doc);
    expect(DocumentSummary.safeParse({ ...doc, instructions: 'x' }).success).toBe(false);
    expect(DocumentSummary.safeParse({ ...doc, fields: Array.from({ length: 41 }, () => ({ label: 'l', value: 'v' })) }).success).toBe(false);
  });
});

describe('the canonical send payload (E9)', () => {
  const payload = { mailboxId: 'shop', from: 'shop@example.test', to: ['a@x.test', 'b@x.test'], cc: [], bcc: [], subject: 'Re: order', text: 'Hello', attachments: [] };

  it('accepts recipients only lower-cased and sorted, so one message has one hash', () => {
    expect(MailSendPayload.parse(payload)).toEqual(payload);
    expect(MailSendPayload.safeParse({ ...payload, to: ['b@x.test', 'a@x.test'] }).success).toBe(false);
    expect(MailSendPayload.safeParse({ ...payload, to: ['A@x.test'] }).success).toBe(false);
    expect(MailSendPayload.safeParse({ ...payload, to: ['Display Name <a@x.test>'] }).success).toBe(false);
  });

  it('names every attachment by size and content hash', () => {
    const sha256 = 'b'.repeat(64);
    expect(MailSendPayload.safeParse({ ...payload, attachments: [{ name: 'a.pdf', sizeBytes: 10, sha256 }] }).success).toBe(true);
    expect(MailSendPayload.safeParse({ ...payload, attachments: [{ name: 'a.pdf', sizeBytes: 10, sha256: 'short' }] }).success).toBe(false);
    expect(MailSendPayload.safeParse({ ...payload, attachments: [{ name: 'a.pdf', sizeBytes: 10 }] }).success).toBe(false);
  });

  it('lets the owner take attachments off a draft from the page, never add one', () => {
    const edit = MailDraftEdit.parse({ mailboxId: 'shop', to: ['a@x.test'], subject: 's', text: 't', attachments: [{ name: 'x', path: '/etc/passwd' }], attachmentPaths: ['/etc/passwd'] });
    expect(edit).toEqual({ mailboxId: 'shop', to: ['a@x.test'], cc: [], bcc: [], subject: 's', text: 't' });
  });

  it('hands the host a short-lived token or a password, never a refresh token', () => {
    expect(MailboxCredential.parse({ kind: 'oauth', accessToken: 'at', expiresAt: '2026-01-01T00:00:00Z', refreshToken: 'rt' })).toEqual({ kind: 'oauth', accessToken: 'at', expiresAt: '2026-01-01T00:00:00Z' });
    expect(MailboxCredential.safeParse({ kind: 'refresh', refreshToken: 'rt' }).success).toBe(false);
  });
});

describe('calendar, sign-in and workflow contracts', () => {
  it('bounds a calendar event and its guest list', () => {
    const event = { mailboxId: 'office', title: 'Review', start: '2026-03-01T10:00:00Z', end: '2026-03-01T11:00:00Z', attendees: ['a@x.test'], sendsInvitations: true };
    expect(CalendarEventInput.parse(event)).toEqual(event);
    expect(CalendarEventInput.safeParse({ ...event, attendees: Array.from({ length: 51 }, (_, i) => `a${i}@x.test`) }).success).toBe(false);
    expect(CalendarEventInput.safeParse({ ...event, title: '' }).success).toBe(false);
    expect(CalendarEventInput.safeParse({ ...event, sendsInvitations: undefined }).success).toBe(false);
  });

  it('keeps only client ids in settings, and points at the documented sign-in servers', () => {
    expect(OAuthSettings.parse({})).toEqual({ google: {}, microsoft: { tenant: 'common' } });
    expect(JSON.stringify(OAuthSettings.parse({ google: { clientId: 'id', clientSecret: 'shh' } }))).not.toContain('shh');
    expect(OAuthSettings.safeParse({ microsoft: { tenant: '../evil' } }).success).toBe(false);
    expect(new URL(OAUTH_ENDPOINTS.google.authUrl).origin).toBe('https://accounts.google.com');
    expect(new URL(OAUTH_ENDPOINTS.google.tokenUrl).origin).toBe('https://oauth2.googleapis.com');
    expect(OAUTH_ENDPOINTS.microsoft.authUrl).toContain('https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize');
    expect(OAUTH_ENDPOINTS.microsoft.tokenUrl).toContain('/{tenant}/oauth2/v2.0/token');
  });

  it('a mailbox connected for reading asks for nothing that can change or send (the full table is covered in test/unit/oauth)', () => {
    const readOnly = { organise: false, send: false, calendar: false };
    for (const provider of ['google', 'microsoft'] as const) {
      expect(scopesFor(provider, readOnly).join(' ')).not.toMatch(/send|modify|ReadWrite|compose|calendar/i);
      expect(scopesFor(provider, { organise: true, send: true, calendar: true }).length).toBeGreaterThan(scopesFor(provider, readOnly).length);
    }
  });

  it('lists the ready-made set-ups (tested in test/unit/workflows) and only the goals that work; a set-up without its mailbox is refused', () => {
    expect(WORKFLOW_TEMPLATES.map((template) => template.id)).toEqual(['inbox-triage', 'morning-briefing', 'paperwork', 'watcher', 'ask-data']);
    expect(GOALS_BUILT).toEqual(['chat', 'discord', 'inbox', 'documents', 'monitor', 'data']);
    const result = applyWorkflow(Settings.parse({}), 'inbox-triage', {});
    expect(result.ok).toBe(false);
  });
});

describe('connecting the same mailbox again', () => {
  const kept = {
    retentionDays: 90,
    pollMinutes: 20,
    maxSendsPerDay: 7,
    ownDomains: ['example.test'],
    grants: [{ botId: 'assistant', read: true }],
    folders: ['Archive', 'Orders 2026'],
    idle: false,
  };
  const before = MailboxConfig.parse({ id: 'shop', label: 'Shop', provider: 'imap', address: 'shop@example.test', enabled: false, imap: IMAP, features: { organise: false, send: true }, ...kept });
  const signedIn = MailboxConfig.parse({ id: 'shop', label: 'Shop mail', provider: 'imap', address: 'shop@example.test', imap: { ...IMAP, host: 'new.example.test' }, features: { organise: true, send: false } });

  it('keeps everything the owner had set on it, the folders and the way new mail is looked for among it', () => {
    expect(reconnectedMailbox(before, signedIn)).toMatchObject(MailboxConfig.pick({ retentionDays: true, pollMinutes: true, maxSendsPerDay: true, ownDomains: true, grants: true, folders: true, idle: true }).parse(before));
    expect(reconnectedMailbox(before, signedIn)).toMatchObject({ folders: ['Archive', 'Orders 2026'], idle: false });
  });

  it('takes the server, the name, what was allowed and that it is switched on from the new sign-in', () => {
    expect(reconnectedMailbox(before, signedIn)).toMatchObject({ label: 'Shop mail', enabled: true, imap: { host: 'new.example.test' }, features: { organise: true, send: false } });
  });

  it('keeps the calendar and contacts set up beside the mail, and whether the calendar is on, whatever the form says', () => {
    const dav = MailboxDav.parse({ calendarUrl: 'https://dav.example.test/', ownPassword: true });
    const withCalendar: MailboxConfig = { ...before, dav, features: { ...before.features, calendar: true } };
    expect(reconnectedMailbox(withCalendar, signedIn)).toMatchObject({ dav, features: { organise: true, send: false, calendar: true } });
    // Without one there is nothing to keep: the form decides.
    expect(reconnectedMailbox({ ...before, features: { ...before.features, calendar: true } }, signedIn).features.calendar).toBe(false);
  });

  it('keeps a setting this test does not know of', () => {
    const later = { ...before, addedLater: 'the owner chose this' };
    expect(reconnectedMailbox(later, signedIn)).toMatchObject({ addedLater: 'the owner chose this' });
  });
});
