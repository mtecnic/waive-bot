import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  certificateLines,
  clientIdProblem,
  SENDER_CHECK_COPY,
  serverNameOf,
  certificateServer,
  editImapDraft,
  EMPTY_IMAP_DRAFT,
  featureCaveat,
  featureChange,
  fingerprintWords,
  grantOf,
  grantOffered,
  imapDraftProblem,
  clientSourceText,
  imapFailureText,
  trustNoteLines,
  imapRequestOf,
  oauthFailureText,
  SETUP_GUIDE,
  statusWords,
  UNTESTED_NOTE,
  wholeNumberIn,
  withCertificateException,
  withGrant,
} from '../../../src/renderer/src/features/mailboxes/mailboxCopy';
import type { ImapDraft } from '../../../src/renderer/src/features/mailboxes/mailboxCopy';
import { isAllowedExternalUrl } from '../../../src/shared/externalLinks';
import { MailConnectImapReq } from '../../../src/shared/ipc';
import { MailboxConfig } from '../../../src/shared/mail';
import { OAUTH_FAILURE_COPY } from '../../../src/shared/oauth';

/** The words and decisions of the mailbox screen. The screen itself is drawn by React and is not exercised here. */

const gmail = MailboxConfig.parse({ id: 'shop', label: 'Shop', provider: 'gmail', address: 'owner@shop.example' });
const imap = MailboxConfig.parse({
  id: 'post',
  label: 'Post',
  provider: 'imap',
  address: 'p@shop.example',
  imap: { host: 'imap.example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'p' },
});
const FILLED: ImapDraft = { ...EMPTY_IMAP_DRAFT, address: ' Owner@Shop.Example ', host: 'IMAP.example.test', smtpHost: 'smtp.example.test', password: 'app-password' };

describe('E1 / E2 the mailbox screen: signing in', () => {
  it('E2: every way a sign-in can fail has a sentence with a next step, and an empty message falls back to it', () => {
    for (const code of Object.keys(OAUTH_FAILURE_COPY) as (keyof typeof OAUTH_FAILURE_COPY)[]) {
      expect(oauthFailureText({ ok: false, code, message: '' })).toBe(OAUTH_FAILURE_COPY[code]);
      expect(OAUTH_FAILURE_COPY[code].split('. ').length, code).toBeGreaterThanOrEqual(2);
    }
    expect(oauthFailureText({ ok: false, code: 'denied', message: 'Start again and leave every item ticked.' })).toBe('Start again and leave every item ticked.');
  });

  it('E1: the setup steps open only the two registration consoles the app is allowed to open, and say what the Google secret is', () => {
    expect(isAllowedExternalUrl(SETUP_GUIDE.gmail.consoleUrl)).toBe(true);
    expect(isAllowedExternalUrl(SETUP_GUIDE.microsoft.consoleUrl)).toBe(true);
    expect(SETUP_GUIDE.gmail.steps.join(' ')).toContain('Desktop app');
    expect(SETUP_GUIDE.gmail.secretNote).toContain('not confidential');
    expect(SETUP_GUIDE.microsoft.steps.join(' ')).toContain('http://127.0.0.1/oauth/callback');
    expect(SETUP_GUIDE.microsoft.secretNote).toBeUndefined();
  });

  it('E1: the whole walkthrough is on the page: it never sends the owner to a file the installer does not carry', () => {
    for (const guide of [SETUP_GUIDE.gmail, SETUP_GUIDE.microsoft]) {
      const all = [guide.intro, ...guide.steps].join(' ');
      expect(all).not.toMatch(/docs\/|\.md\b|steps file|came with the app/);
      expect(guide.intro).toContain('Show the steps');
      expect(guide.steps.length).toBeGreaterThanOrEqual(6);
    }
    // The uncertain parts of each registration are spelled out, not left to another document.
    expect(SETUP_GUIDE.gmail.steps.join(' ')).toMatch(/Test users/);
    expect(SETUP_GUIDE.gmail.steps.join(' ')).toMatch(/seven days/);
    expect(SETUP_GUIDE.microsoft.steps.join(' ')).toContain('InstalledClient');
    expect(SETUP_GUIDE.microsoft.steps.join(' ')).toContain('Mail.Read');
    // The installer still packages only the built app.
    expect(readFileSync(join(__dirname, '../../../electron-builder.yml'), 'utf8')).toContain('out/**');
  });

  it('says on every kind of mailbox that it was not tried against the real service', () => {
    for (const provider of ['gmail', 'microsoft', 'imap'] as const) expect(UNTESTED_NOTE[provider]).toMatch(/stand-in/);
  });
});

describe('scopes widen only by a new consent: the feature switches', () => {
  it('switching a feature on for a signed-in mailbox asks for a new sign-in with the wider list; nothing is saved first', () => {
    const change = featureChange(gmail, 'send', true);
    expect(change).toMatchObject({ kind: 'sign-in', features: { organise: false, send: true, calendar: false } });
    expect(change.kind === 'sign-in' && change.note).toContain('Google has to ask you');
    expect(featureChange({ ...gmail, provider: 'microsoft' }, 'calendar', true)).toMatchObject({ kind: 'sign-in' });
  });

  it('switching a feature off is saved at once, and says the sign-in itself keeps the wider permission', () => {
    const on = { ...gmail, features: { organise: true, send: true, calendar: false } };
    const change = featureChange(on, 'send', false);
    expect(change).toMatchObject({ kind: 'save', features: { organise: true, send: false, calendar: false } });
    expect(change.kind === 'save' && change.note).toContain('keeps the wider permission');
  });

  it('a password mailbox needs no new sign-in, and has a calendar only once one was chosen for it', () => {
    expect(featureChange(imap, 'send', true)).toEqual({ kind: 'save', features: { organise: false, send: true, calendar: false } });
    expect(featureChange(imap, 'calendar', true).kind).toBe('unavailable');
    expect(grantOffered(imap, 'calendar') || grantOffered(imap, 'contacts')).toBe(false);
    const url = 'https://dav.shop.example/';
    const withCalendar = MailboxConfig.parse({ ...imap, features: { ...imap.features, calendar: true }, dav: { calendarUrl: url, calendars: [{ href: `${url}a/`, name: 'A' }] } });
    expect(featureChange(withCalendar, 'calendar', true)).toEqual({ kind: 'save', features: { organise: false, send: false, calendar: true } });
    expect([grantOffered(withCalendar, 'calendar'), grantOffered(withCalendar, 'contacts')]).toEqual([true, false]);
  });

  it('says plainly that Google bundles sending into the tidy-up permission, and what really prevents sending', () => {
    const caveat = featureCaveat('gmail', 'organise') ?? '';
    expect(caveat).toContain('also lets the sign-in send mail');
    expect(caveat).toContain('sends nothing without your approval');
    expect(featureCaveat('microsoft', 'organise')).toBeNull();
  });
});

describe('E4 per-bot scoping on the mailbox screen', () => {
  it('a bot has nothing until ticked; taking reading away takes the rest; a bot left with nothing is dropped', () => {
    expect(grantOf(gmail, 'clerk')).toEqual({ botId: 'clerk', read: false, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none' });
    const drafting = withGrant(gmail, 'clerk', { draft: true });
    expect(grantOf(drafting, 'clerk')).toMatchObject({ read: true, draft: true, send: false });
    const none = withGrant(drafting, 'clerk', { read: false });
    expect(none.grants).toEqual([]);
    // One bot's change never touches another's.
    const two = withGrant(withGrant(gmail, 'reader', { read: true }), 'clerk', { send: true });
    expect(grantOf(withGrant(two, 'clerk', { read: false }), 'reader')).toMatchObject({ read: true });
    expect(MailboxConfig.safeParse(two).success).toBe(true);
  });

  it('a use the mailbox itself was not connected for cannot be ticked for any bot', () => {
    expect(grantOffered(gmail, 'send')).toBe(false);
    expect(grantOffered(gmail, 'calendar')).toBe(false);
    expect(grantOffered({ ...gmail, features: { organise: false, send: true, calendar: true } }, 'send')).toBe(true);
    expect(grantOffered({ ...imap, features: { organise: false, send: false, calendar: true } }, 'calendar')).toBe(false);
    expect(grantOffered(gmail, 'read')).toBe(true);
  });
});

describe('E1 the form for any other mailbox', () => {
  it('names the first thing wrong, and builds a request the app accepts: lower-cased, read-only, the address as user name by default', () => {
    expect(imapDraftProblem(EMPTY_IMAP_DRAFT)).toContain('email address');
    expect(imapDraftProblem({ ...FILLED, port: '99999' })).toContain('incoming port');
    expect(imapDraftProblem({ ...FILLED, smtpHost: 'smtp example' })).toContain('outgoing mail server');
    expect(imapDraftProblem({ ...FILLED, password: '' })).toContain('app password');
    expect(imapDraftProblem(FILLED)).toBeNull();
    const request = imapRequestOf(FILLED);
    expect(request).toMatchObject({ address: 'owner@shop.example', features: { organise: false, send: false, calendar: false } });
    expect(request.imap).toEqual({ host: 'imap.example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'owner@shop.example' });
    expect(MailConnectImapReq.safeParse(request).success).toBe(true);
  });

  it('a refused plaintext server and a bad certificate are explained in plain words, with what to do', () => {
    expect(imapFailureText({ ok: false, code: 'plaintext-refused', message: 'x' })).toContain('without encryption');
    // A password Microsoft refused: said as a fact when the server said it, as likely when it only said no. Both name the way that works.
    const stated = imapFailureText({ ok: false, code: 'auth', message: 'x', microsoftPasswordSignIn: 'stated' });
    expect(stated).toContain('switched off for this mailbox');
    expect(stated).toContain('Another password will not help');
    expect(stated).toContain('Choose "Microsoft 365 or Outlook.com" above and sign in with Microsoft instead');
    const likely = imapFailureText({ ok: false, code: 'auth', message: 'x', microsoftPasswordSignIn: 'likely' });
    expect(likely).toContain('probably not a mistyped password');
    expect(likely).toContain('Choose "Microsoft 365 or Outlook.com" above');
    expect(imapFailureText({ ok: false, code: 'auth', message: 'x' })).not.toContain('Microsoft');
    // Whose registration a sign-in uses is always said.
    expect(clientSourceText('gmail', 'own', '1234567890-abcdefxyz123.apps.googleusercontent.com')).toBe('Signing in uses your own registration with Google (client ID ending in \u201cxyz123\u201d).');
    expect(clientSourceText('microsoft', 'builtin', undefined)).toBe('Signing in uses the registration with Microsoft that came with this copy of waivebot. You can use your own instead.');
    expect(clientSourceText('gmail', 'none', undefined)).toBe('This copy of waivebot came without a registration with Google, so before the first sign-in it needs your own.');
    // Why a certificate was trusted, when it was not the ordinary way.
    expect(trustNoteLines(undefined)).toEqual([]);
    expect(trustNoteLines({})).toEqual([]);
    expect(trustNoteLines({ incoming: { by: 'system', authority: 'Example Corp Inspection' }, outgoing: { by: 'system', authority: 'Example Corp Inspection' } })).toEqual([
      'Both servers were trusted through a certificate authority installed on this computer ("Example Corp Inspection"), not one that ships with the app. That is normal on a company network or with security software that inspects mail; if you know of neither, ask whoever looks after this computer.',
    ]);
    expect(trustNoteLines({ outgoing: { by: 'system' } })[0]).toMatch(/^The outgoing server was trusted through a certificate authority installed on this computer, not one/);
    expect(trustNoteLines({ incoming: { by: 'pinned' }, outgoing: { by: 'system', authority: 'A' } })).toHaveLength(2);
    expect(trustNoteLines({ incoming: { by: 'pinned' } })).toEqual(['The incoming server was trusted because of the certificate you accepted for it, and only that certificate.']);
    expect(imapFailureText({ ok: false, code: 'certificate', message: 'x' })).toContain('could not prove who it is');
    expect(imapFailureText({ ok: false, code: 'auth', message: 'x' })).toContain('app password');
    // Our own words only: whatever the server or the host process wrote is not repeated.
    expect(imapFailureText({ ok: false, code: 'unreachable', message: 'ECONNREFUSED 10.0.0.1 <script>' })).not.toContain('ECONNREFUSED');
  });

  it('the certificate exception shows the fingerprint for comparing, and is for one server', () => {
    const sha = 'ab'.repeat(32);
    expect(fingerprintWords(sha)).toBe(Array.from({ length: 32 }, () => 'AB').join(':'));
    const lines = certificateLines({ sha256: sha, subject: 'CN=mail.example.test', issuer: 'CN=mail.example.test', validTo: '2027-01-02T00:00:00.000Z' });
    expect(lines.map((line) => line.value)).toEqual(['CN=mail.example.test', 'CN=mail.example.test', '2027-01-02', fingerprintWords(sha)]);

    // Nothing is pinned until the owner says so.
    expect(imapRequestOf(FILLED).imap).not.toHaveProperty('pinnedCertSha256');
    expect(certificateServer(FILLED)).toBe('IMAP.example.test');
    const first = withCertificateException(FILLED, sha);
    expect(imapRequestOf(first).imap).toMatchObject({ pinnedCertSha256: sha });
    expect(imapRequestOf(first).imap).not.toHaveProperty('smtpPinnedCertSha256');
    // The next unknown certificate belongs to the outgoing server.
    expect(certificateServer(first)).toBe('smtp.example.test');
    const other = 'cd'.repeat(32);
    expect(imapRequestOf(withCertificateException(first, other)).imap).toMatchObject({ pinnedCertSha256: sha, smtpPinnedCertSha256: other });
    // One machine for both directions: one exception covers both.
    const same = withCertificateException({ ...FILLED, smtpHost: 'imap.example.test' }, sha);
    expect(imapRequestOf(same).imap).toMatchObject({ pinnedCertSha256: sha, smtpPinnedCertSha256: sha });
  });

  it('an exception does not follow the form to another server', () => {
    const pinned = withCertificateException(FILLED, 'ab'.repeat(32));
    expect(editImapDraft(pinned, { password: 'other' }).pinnedCertSha256).toBe('ab'.repeat(32));
    expect(editImapDraft(pinned, { host: 'imap.elsewhere.test' }).pinnedCertSha256).toBeUndefined();
    expect(editImapDraft(pinned, { smtpPort: '587' }).pinnedCertSha256).toBeUndefined();
  });
});

describe('the mailbox list', () => {
  it('puts each state in words, and counts what was held back from bots', () => {
    expect(statusWords(gmail, undefined)).toEqual({ text: 'Waiting for the first check', tone: 'busy' });
    expect(statusWords(gmail, { mailboxId: 'shop', state: 'ok', messages: 1, withheld: 2 }).text).toBe('Connected. 1 message kept on this computer, 2 held back from bots.');
    expect(statusWords(gmail, { mailboxId: 'shop', state: 'needs-sign-in', messages: 0, withheld: 0 })).toMatchObject({ tone: 'warn', text: expect.stringContaining('Sign in again') as string });
    expect(statusWords({ enabled: false }, { mailboxId: 'shop', state: 'ok', messages: 0, withheld: 0 }).tone).toBe('off');
  });

  it('says once what to do when the sign-in was withdrawn, pointing at the button on the same card', () => {
    const words = statusWords({ enabled: true, provider: 'gmail' }, { mailboxId: 'shop', state: 'needs-sign-in', messages: 0, withheld: 0, message: 'This mailbox needs you to sign in again. Open Mailboxes and sign in.' });
    expect(words.text).toBe('The sign-in is no longer accepted. Press \u201cSign in again\u201d below.');
    // A password mailbox has no such button.
    expect(statusWords({ enabled: true, provider: 'imap' }, { mailboxId: 'shop', state: 'needs-sign-in', messages: 0, withheld: 0 }).text).toContain('connect it again with the password');
    // The card must not print the service's own sentence after it.
    const panel = readFileSync(join(__dirname, '../../../src/renderer/src/features/mailboxes/MailboxesPanel.tsx'), 'utf8');
    expect(panel).toContain("status.state !== 'needs-sign-in'");
  });

  it('refuses a client ID that cannot be one before anything is saved', () => {
    expect(clientIdProblem('gmail', '')).toMatch(/Paste the client ID/);
    expect(clientIdProblem('gmail', 'bad id with spaces')).toMatch(/does not look like a client ID/);
    expect(clientIdProblem('gmail', '1234567890-abc123def.apps.googleusercontent.com')).toBeNull();
    expect(clientIdProblem('gmail', '  1234567890-abc123def.apps.googleusercontent.com  ')).toBeNull();
    expect(clientIdProblem('gmail', '1234567890-abc 123.apps.googleusercontent.com')).not.toBeNull();
    expect(clientIdProblem('gmail', '4c2e4b1a-9d0e-4f6f-8d51-0a1b2c3d4e5f')).not.toBeNull();
    expect(clientIdProblem('microsoft', 'bad id with spaces')).toMatch(/does not look like a client ID/);
    expect(clientIdProblem('microsoft', '4c2e4b1a-9d0e-4f6f-8d51-0a1b2c3d4e5f')).toBeNull();
    expect(clientIdProblem('microsoft', '4C2E4B1A-9D0E-4F6F-8D51-0A1B2C3D4E5F ')).toBeNull();
    expect(clientIdProblem('microsoft', '4c2e4b1a-9d0e-4f6f-8d51')).not.toBeNull();
  });

  it('takes a server name for sender checks on a password mailbox, or nothing, and refuses anything else', () => {
    expect(serverNameOf('')).toBe('');
    expect(serverNameOf('  MX.Example.com. ')).toBe('mx.example.com');
    expect(serverNameOf('mx example com')).toBeNull();
    expect(serverNameOf('localhost')).toBeNull();
    expect(serverNameOf('mx.example.com; dmarc=pass')).toBeNull();
    expect(SENDER_CHECK_COPY.help).toContain('Only from these people');
  });

  it('takes retention days and the check interval only as whole numbers within the limits', () => {
    expect(wholeNumberIn(' 30 ', 1, 365)).toBe(30);
    expect(wholeNumberIn('0', 1, 365)).toBeNull();
    expect(wholeNumberIn('366', 1, 365)).toBeNull();
    expect(wholeNumberIn('2.5', 1, 120)).toBeNull();
    expect(wholeNumberIn('', 1, 120)).toBeNull();
  });
});
