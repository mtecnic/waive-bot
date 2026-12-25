import { hasCalendar, hasContacts } from '../../../../shared/dav';
import type { MailServerSuggestion } from '../../../../shared/mailPresets';
import type { OAuthClientSource } from '../../../../shared/oauth';
import type { CertificateInfo, ImapSettings, MailboxConfig, MailboxStatus, MailConnectResult, MailConnectTrust, MailFeatures, MailFolderInfo, MailGrant, MailTrustNote } from '../../../../shared/mail';
import { featuresWiden, OAUTH_FAILURE_COPY } from '../../../../shared/oauth';
import type { OAuthFlowResult } from '../../../../shared/oauth';

/**
 * Words and small decisions for the mailbox screen, kept apart from the
 * screen itself so they can be checked without a browser. Nothing here talks
 * to the app; it only turns what the app said into what the owner reads.
 */

export type ProviderChoice = 'gmail' | 'microsoft' | 'imap';
export type FeatureName = keyof MailFeatures;

export const PROVIDER_COPY: Readonly<Record<ProviderChoice, { name: string; choose: string; blurb: string }>> = {
  gmail: { name: 'Gmail', choose: 'Gmail or Google Workspace', blurb: 'Sign in with Google in your browser. The app never sees your password. Before the first sign-in this needs a one-time set-up in Google\'s own console, which takes about ten minutes and some patience. The quicker way is "Any other mailbox" with an app password.' },
  microsoft: { name: 'Microsoft 365', choose: 'Microsoft 365 or Outlook.com', blurb: 'Sign in with Microsoft in your browser. The app never sees your password. Before the first sign-in this needs a one-time set-up in Microsoft\'s own portal, which takes about ten minutes. The quicker way is "Any other mailbox" with an app password, where your mail service offers one.' },
  imap: { name: 'Other mailbox', choose: 'Any other mailbox', blurb: 'The quickest way, about two minutes, and it works for most mail services (Gmail included): enter the server details from your mail provider and an app password made for this app.' },
};

/** Said on every mailbox, because it is true of every one of them. */
export const UNTESTED_NOTE: Readonly<Record<ProviderChoice, string>> = {
  gmail: 'Not yet tried against the real Gmail or Google Calendar: this connection was built and checked against a stand-in service only. Watch the first few days closely.',
  microsoft: 'Not yet tried against the real Microsoft 365 or Outlook.com: this connection was built and checked against a stand-in service only. Watch the first few days closely.',
  imap: 'Checked against a stand-in mail server only, not against your provider. Watch the first few days closely.',
};

export const FEATURE_COPY: Readonly<Record<FeatureName, { label: string; help: string }>> = {
  organise: { label: 'Tidy up', help: 'Label messages, mark them read and move them. Also lets drafts be saved in the mailbox itself.' },
  send: { label: 'Send', help: 'Send messages from this address. Every message still waits for your approval unless you make a sending rule.' },
  calendar: { label: 'Calendar', help: 'Read the calendar, add new entries, and change or cancel existing ones. Each of these asks you first and shows you the entry as it is, unless the bot is set to Trusted or Full auto; when someone is invited or would be told, it asks at every level except Full auto.' },
};

/**
 * What the provider's permission really covers, where that is wider than the
 * switch suggests. The owner should hear it from the app, not find out later.
 */
export function featureCaveat(provider: ProviderChoice, feature: FeatureName): string | null {
  if (provider === 'gmail' && feature === 'organise') {
    return 'Google has no permission for tidying up that leaves sending out: allowing this also lets the sign-in send mail. What stops a message being sent is this app, which sends nothing without your approval or a sending rule you made.';
  }
  if (provider !== 'imap' && feature === 'calendar') {
    return 'The provider has one permission for the whole calendar, with nothing narrower. What stops an entry being added, changed or cancelled is this app: each of those waits for your approval unless you set the bot to Trusted or Full auto, and one that tells other people waits at every level except Full auto.';
  }
  if (provider === 'imap' && feature === 'calendar') return 'For a mailbox connected with a password, choose the calendars further down first, under "Calendar and contacts". Nobody can be invited through these.';
  return null;
}

/** One sentence and a next step for a sign-in that did not produce a mailbox. Our own wording only, by code. */
export function oauthFailureText(result: Extract<OAuthFlowResult, { ok: false }>): string {
  // The main process sends its own fixed sentences; a code it does not explain further falls back to the table.
  const fixed = OAUTH_FAILURE_COPY[result.code];
  return result.message.trim() !== '' ? result.message : fixed;
}

export function oauthSuccessText(address: string, reconnect: boolean): string {
  return reconnect ? `Signed in again as ${address}.` : `Connected ${address}. No bot can use it yet: choose below what each bot may do.`;
}

/**
 * What the connection check adds when a server's certificate was trusted for a reason worth knowing: through an
 * authority that is only in this computer's own certificate store, or through the one certificate the owner
 * accepted. One sentence per case; nothing when both servers were trusted the ordinary way.
 */
export function trustNoteLines(trust: MailConnectTrust | undefined): string[] {
  if (trust === undefined) return [];
  const sides: [string, MailTrustNote | undefined][] = [
    ['incoming', trust.incoming],
    ['outgoing', trust.outgoing],
  ];
  const system = sides.filter(([, note]) => note?.by === 'system');
  const pinned = sides.filter(([, note]) => note?.by === 'pinned');
  const which = (list: [string, MailTrustNote | undefined][]): string => (list.length === 2 ? 'Both servers were' : `The ${list[0]?.[0] ?? ''} server was`);
  const lines: string[] = [];
  if (system.length > 0) {
    const names = [...new Set(system.map(([, note]) => note?.authority ?? '').filter((name) => name !== ''))];
    const by = names.length > 0 ? ` (${names.map((name) => `"${name}"`).join(', ')})` : '';
    lines.push(
      `${which(system)} trusted through a certificate authority installed on this computer${by}, not one that ships with the app. That is normal on a company network or with security software that inspects mail; if you know of neither, ask whoever looks after this computer.`,
    );
  }
  if (pinned.length > 0) lines.push(`${which(pinned)} trusted because of the certificate you accepted for it, and only that certificate.`);
  return lines;
}

/** Why a mailbox with a password could not be connected, and what to do next. */
export function imapFailureText(result: Extract<MailConnectResult, { ok: false }>): string {
  switch (result.code) {
    case 'plaintext-refused':
      return 'This server would only talk without encryption, so the app refused: your password would have travelled in the open. Choose the encrypted port your provider lists (usually 993 for incoming and 465 or 587 for outgoing).';
    case 'certificate':
      return 'The server could not prove who it is: its security certificate is not one this computer trusts. That can mean a mistyped server name, a self-hosted server, or someone in between. Nothing was sent to it.';
    case 'auth':
      if (result.microsoftPasswordSignIn === 'stated') {
        return `Microsoft refused the password because signing in with a password is switched off for this mailbox (Microsoft calls it "basic authentication", and the mailbox's organisation decides it). Another password will not help. Choose "${PROVIDER_COPY.microsoft.choose}" above and sign in with Microsoft instead.`;
      }
      if (result.microsoftPasswordSignIn === 'likely') {
        return `Microsoft did not accept the user name and password. For most Microsoft 365 and Outlook.com mailboxes signing in with a password is switched off (Microsoft calls it "basic authentication"), so this is probably not a mistyped password. Choose "${PROVIDER_COPY.microsoft.choose}" above and sign in with Microsoft instead. If your organisation still allows passwords, check the user name and use an app password.`;
      }
      return 'The server did not accept the user name or password. Many providers need a separate "app password" made in your account settings rather than your normal one.';
    case 'unreachable':
      return 'The server could not be reached. Check the server names and ports, and that this computer is online.';
    case 'vault-unavailable':
      return 'Secure storage is not available on this computer, so the password could not be saved. Nothing was stored.';
    case 'invalid':
      return 'Some of the details are missing or not in the expected form. Check the address, server names and ports.';
  }
}

/** A certificate fingerprint in pairs, the way mail providers and browsers print it, so the two can be compared by eye. */
export function fingerprintWords(sha256: string): string {
  const pairs = sha256.toUpperCase().match(/.{1,2}/g) ?? [];
  return pairs.join(':');
}

export function certificateLines(certificate: CertificateInfo): { label: string; value: string }[] {
  const until = new Date(certificate.validTo);
  return [
    { label: 'Issued to', value: certificate.subject.slice(0, 200) || '(not stated)' },
    { label: 'Issued by', value: certificate.issuer.slice(0, 200) || '(not stated)' },
    { label: 'Valid until', value: Number.isNaN(until.getTime()) ? certificate.validTo.slice(0, 64) : until.toISOString().slice(0, 10) },
    { label: 'Fingerprint (SHA-256)', value: fingerprintWords(certificate.sha256) },
  ];
}

export const CERT_EXCEPTION_COPY = {
  title: 'Trust this one certificate for this one server?',
  body: 'Only do this if you run the server yourself, or your provider has shown you this exact fingerprint. The exception is for this server only. If the certificate ever changes, the app stops and asks again.',
  tick: 'I have compared the fingerprint and it matches',
  accept: 'Trust it for this server and try again',
};

export interface ImapDraft {
  address: string;
  host: string;
  port: string;
  security: 'tls' | 'starttls';
  smtpHost: string;
  smtpPort: string;
  smtpSecurity: 'tls' | 'starttls';
  username: string;
  password: string;
  /** Exceptions the owner confirmed for this attempt, by server. */
  pinnedCertSha256?: string;
  smtpPinnedCertSha256?: string;
}

export const EMPTY_IMAP_DRAFT: ImapDraft = { address: '', host: '', port: '993', security: 'tls', smtpHost: '', smtpPort: '465', smtpSecurity: 'tls', username: '', password: '' };

const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+$/;

const portOf = (text: string): number | null => {
  const n = Number(text.trim());
  return /^\d{1,5}$/.test(text.trim()) && n >= 1 && n <= 65_535 ? n : null;
};

/** The first thing wrong with the form, in words, or null when it can be sent. */
export function imapDraftProblem(draft: ImapDraft): string | null {
  if (!ADDRESS.test(draft.address.trim())) return 'Enter the email address of the mailbox.';
  if (!HOST.test(draft.host.trim())) return 'Enter the incoming mail server, for example imap.example.com.';
  if (portOf(draft.port) === null) return 'The incoming port must be a number, usually 993.';
  if (!HOST.test(draft.smtpHost.trim())) return 'Enter the outgoing mail server, for example smtp.example.com.';
  if (portOf(draft.smtpPort) === null) return 'The outgoing port must be a number, usually 465 or 587.';
  if (draft.password === '') return 'Enter the password. Many providers need an app password made in your account settings.';
  return null;
}

/** The form as the app expects it. Call only when `imapDraftProblem` is null. */
export function imapRequestOf(draft: ImapDraft): { label: string; address: string; imap: ImapSettings; password: string; features: MailFeatures } {
  const address = draft.address.trim().toLowerCase();
  const username = draft.username.trim() === '' ? address : draft.username.trim();
  return {
    label: address,
    address,
    imap: {
      host: draft.host.trim().toLowerCase(),
      port: portOf(draft.port) ?? 993,
      security: draft.security,
      smtpHost: draft.smtpHost.trim().toLowerCase(),
      smtpPort: portOf(draft.smtpPort) ?? 465,
      smtpSecurity: draft.smtpSecurity,
      username,
      ...(draft.pinnedCertSha256 !== undefined ? { pinnedCertSha256: draft.pinnedCertSha256 } : {}),
      ...(draft.smtpPinnedCertSha256 !== undefined ? { smtpPinnedCertSha256: draft.smtpPinnedCertSha256 } : {}),
    },
    password: draft.password,
    // Reading only to begin with; the owner switches more on once the mailbox is there.
    features: { organise: false, send: false, calendar: false },
  };
}

/**
 * Records a certificate exception the owner confirmed. The app's answer
 * names the certificate but not the server, and the incoming server is
 * checked before the outgoing one: so the first unknown certificate belongs
 * to the incoming server, and a different one seen after that to the
 * outgoing server. When both are one machine the exception covers both.
 */
export function withCertificateException(draft: ImapDraft, sha256: string): ImapDraft {
  const sameServer = draft.host.trim().toLowerCase() === draft.smtpHost.trim().toLowerCase();
  if (draft.pinnedCertSha256 === undefined) return { ...draft, pinnedCertSha256: sha256, ...(sameServer ? { smtpPinnedCertSha256: sha256 } : {}) };
  return { ...draft, smtpPinnedCertSha256: sha256 };
}

/** Which server a refused certificate belongs to, by the same reasoning as above. */
export function certificateServer(draft: ImapDraft): string {
  return draft.pinnedCertSha256 === undefined ? draft.host.trim() : draft.smtpHost.trim();
}

/** A change to the mail servers or the user makes an earlier exception meaningless. */
/** The words on the form for suggested settings: what they are, where they come from, and that nothing happens until the owner says so. */
export const SUGGESTION_COPY = {
  lookUp: 'Look up the settings for this address',
  lookingUp: 'Asking the address\u2019s own domain\u2026',
  lookUpHelp:
    'This asks the domain of the address for the settings it publishes: its DNS records, and one file on the domain itself. Only the domain is sent, to nobody else. Nothing is connected to and nothing is saved until you choose.',
  use: 'Use these settings',
  used: 'Filled in below. Check them, enter the password, then press \u201cCheck and connect\u201d.',
  nothing: 'This domain publishes no settings of its own. Your mail provider lists them under \u201cIMAP settings\u201d.',
  failed: 'The lookup could not be made just now. The settings can still be typed in by hand.',
} as const;

const SECURITY_WORDS: Readonly<Record<'tls' | 'starttls', string>> = { tls: 'encrypted from the start', starttls: 'encrypted after connecting' };

/** One suggestion as the owner reads it before deciding: both servers, with their ports and how they are encrypted. */
export function suggestionLines(suggestion: MailServerSuggestion): string[] {
  const end = (side: MailServerSuggestion['imap']): string => `${side.host}, port ${side.port}, ${SECURITY_WORDS[side.security]}`;
  return [`Incoming: ${end(suggestion.imap)}`, `Outgoing: ${end(suggestion.smtp)}`, ...(suggestion.username !== '' ? [`Sign in as: ${suggestion.username}`] : [])];
}

/** The form with a suggestion taken over. The address and the password are kept; a certificate exception made for other servers is not. */
export function withSuggestion(draft: ImapDraft, suggestion: MailServerSuggestion): ImapDraft {
  return editImapDraft(draft, {
    host: suggestion.imap.host,
    port: String(suggestion.imap.port),
    security: suggestion.imap.security,
    smtpHost: suggestion.smtp.host,
    smtpPort: String(suggestion.smtp.port),
    smtpSecurity: suggestion.smtp.security,
    username: suggestion.username,
  });
}

export function editImapDraft(draft: ImapDraft, patch: Partial<ImapDraft>): ImapDraft {
  const next = { ...draft, ...patch };
  const moved = (['host', 'port', 'smtpHost', 'smtpPort'] as const).some((key) => patch[key] !== undefined && patch[key] !== draft[key]);
  if (!moved) return next;
  const { pinnedCertSha256: _a, smtpPinnedCertSha256: _b, ...rest } = next;
  return rest;
}

export type FeatureChange =
  /** Saved straight away: narrowing, or a mailbox whose password already covers everything. */
  | { kind: 'save'; features: MailFeatures; note?: string }
  /** The provider has to be asked: a new sign-in with the longer list of permissions. */
  | { kind: 'sign-in'; features: MailFeatures; note: string }
  | { kind: 'unavailable'; note: string };

/**
 * What switching a feature means for this mailbox. Permissions only ever
 * grow through a sign-in page the owner sees; switching off needs none.
 */
export function featureChange(mailbox: Pick<MailboxConfig, 'provider' | 'features' | 'dav'>, feature: FeatureName, on: boolean): FeatureChange {
  const features: MailFeatures = { ...mailbox.features, [feature]: on };
  if (mailbox.provider === 'imap') {
    if (feature === 'calendar' && on && !hasCalendar(mailbox)) return { kind: 'unavailable', note: featureCaveat('imap', 'calendar') ?? '' };
    return { kind: 'save', features };
  }
  if (on && featuresWiden(mailbox.features, features)) {
    const who = mailbox.provider === 'gmail' ? 'Google' : 'Microsoft';
    return { kind: 'sign-in', features, note: `${who} has to ask you for this extra permission, so your browser will open for a new sign-in. Nothing changes until you finish it.` };
  }
  if (!on) {
    return {
      kind: 'save',
      features,
      note: 'The app stops using this at once. The sign-in itself keeps the wider permission until you disconnect the mailbox or remove the app on your account page.',
    };
  }
  return { kind: 'save', features };
}

export type GrantUse = 'read' | 'draft' | 'organise' | 'send';

export const GRANT_COPY: Readonly<Record<GrantUse | 'calendar' | 'contacts', string>> = {
  read: 'Read',
  draft: 'Write drafts',
  organise: 'Tidy up',
  send: 'Send',
  calendar: 'Calendar',
  contacts: 'Look people up in the contacts',
};

export const CALENDAR_GRANT_COPY: Readonly<Record<MailGrant['calendar'], string>> = { none: 'No', read: 'Look only', write: 'Look, add and change' };

const NO_GRANT = { read: false, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none' } as const;

export function grantOf(mailbox: Pick<MailboxConfig, 'grants'>, botId: string): MailGrant {
  return mailbox.grants.find((grant) => grant.botId === botId) ?? { botId, ...NO_GRANT };
}

/**
 * The mailbox with one bot's allowance changed. Taking "read" away takes the
 * rest with it: a bot that cannot read a mailbox has no business writing in
 * it. A bot left with nothing is removed from the list altogether.
 */
export function withGrant(mailbox: MailboxConfig, botId: string, patch: Partial<Omit<MailGrant, 'botId'>>): MailboxConfig {
  let next: MailGrant = { ...grantOf(mailbox, botId), ...patch };
  if (patch.read === false) next = { botId, ...NO_GRANT, calendar: next.calendar, contacts: next.contacts };
  // Any use of the mail itself needs reading it.
  if ((next.draft || next.organise || next.send) && !next.read) next = { ...next, read: true };
  const others = mailbox.grants.filter((grant) => grant.botId !== botId);
  const empty = !next.read && !next.draft && !next.organise && !next.send && next.calendar === 'none' && next.contacts === 'none';
  return { ...mailbox, grants: empty ? others : [...others, next] };
}

/** Whether a tick box for this use can be offered at all: the mailbox itself must have the feature. */
export function grantOffered(mailbox: Pick<MailboxConfig, 'features' | 'provider' | 'dav'>, use: GrantUse | 'calendar' | 'contacts'): boolean {
  if (use === 'organise') return mailbox.features.organise;
  if (use === 'send') return mailbox.features.send;
  if (use === 'calendar') return mailbox.features.calendar && hasCalendar(mailbox);
  if (use === 'contacts') return hasContacts(mailbox);
  return true;
}

/** The state of a mailbox in a few words. `status` is absent until the app has reported one. */
export function statusWords(mailbox: Pick<MailboxConfig, 'enabled'> & Partial<Pick<MailboxConfig, 'provider'>>, status: MailboxStatus | undefined): { text: string; tone: 'ok' | 'busy' | 'warn' | 'off' } {
  if (!mailbox.enabled) return { text: 'Switched off', tone: 'off' };
  if (status === undefined) return { text: 'Waiting for the first check', tone: 'busy' };
  const count = `${status.messages} ${status.messages === 1 ? 'message' : 'messages'} kept on this computer`;
  const held = status.withheld > 0 ? `, ${status.withheld} held back from bots` : '';
  switch (status.state) {
    case 'ok':
      return { text: `Connected. ${count}${held}.`, tone: 'ok' };
    case 'syncing':
      return { text: `Checking for new mail… ${count}${held}.`, tone: 'busy' };
    case 'needs-sign-in':
      // One sentence, pointing at the button on this very card. A password mailbox has no such button.
      return mailbox.provider === 'imap'
        ? { text: 'The mail server no longer accepts the saved password. Disconnect this mailbox, then connect it again with the password that works now.', tone: 'warn' }
        : { text: 'The sign-in is no longer accepted. Press \u201cSign in again\u201d below.', tone: 'warn' };
    case 'error':
      return { text: 'The last check did not work. It will be tried again.', tone: 'warn' };
    case 'unavailable':
      return { text: 'Mail is not running right now.', tone: 'warn' };
    case 'off':
      return { text: 'Switched off', tone: 'off' };
  }
}

/** A whole number within the limits, or null when what was typed is not one. */
export function wholeNumberIn(text: string, min: number, max: number): number | null {
  const n = Number(text.trim());
  return /^\d{1,4}$/.test(text.trim()) && n >= min && n <= max ? n : null;
}

export interface SetupGuide {
  intro: string;
  steps: string[];
  consoleUrl: string;
  consoleLabel: string;
  secretNote?: string;
}

/**
 * The steps of docs/OAUTH_SETUP.md, whole. The app ships without a
 * registration of its own, so the owner makes one once per provider. The
 * installer carries no docs folder, so everything the owner needs has to be
 * here on the page: pointing at a file "that came with the app" pointed at
 * nothing.
 */
export const SETUP_GUIDE: Readonly<Record<'gmail' | 'microsoft', SetupGuide>> = {
  gmail: {
    intro:
      'Google only lets an app sign in when it is registered with Google. This app does not come with a registration, so you make your own once. It is free and takes about ten minutes. Press "Show the steps" for the whole walkthrough.',
    steps: [
      'Press "Open the Google Cloud console" below, sign in with your Google account and create a project. Any name will do.',
      'In the menu choose "APIs & Services", then "Library". Find "Gmail API" and press Enable. If you want the calendar as well, enable "Google Calendar API" the same way, and for spreadsheets under "Your data" the "Google Sheets API".',
      'Choose "OAuth consent screen" (Google also calls it "Google Auth Platform"). For a company Google Workspace account choose "Internal" and you are done with this step. Otherwise choose "External", leave the app in "Testing", and add your own mail address under "Test users".',
      'Good to know for "External" in Testing: Google ends the sign-in after seven days. The mailbox then shows "sign in again", and one press signs you in for another seven days.',
      'Choose "Credentials", then "Create credentials", then "OAuth client ID". As application type choose "Desktop app". You do not have to enter any address.',
      'Google now shows a client ID (it ends in .apps.googleusercontent.com) and a client secret. Copy both into the two fields below and press Save.',
      'Press "Sign in with Google". Your browser opens Google\'s own page. If it warns that the app is not verified, that is because it is your own registration: choose "Continue". Leave every box on the permission page ticked, or the mailbox is not connected.',
    ],
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    consoleLabel: 'Open the Google Cloud console',
    secretNote:
      'Google gives desktop apps a "client secret" and refuses sign-ins without it, though Google itself says it is not confidential for this kind of app. It is kept in this computer\'s secure storage, not in the settings file, and is never shown again.',
  },
  microsoft: {
    intro:
      'Microsoft only lets an app sign in when it is registered with Microsoft. This app does not come with a registration, so you make your own once. It is free and takes about ten minutes. Press "Show the steps" for the whole walkthrough.',
    steps: [
      'Press "Open the Microsoft Entra admin centre" below and sign in. Choose "App registrations", then "New registration". Any name will do.',
      'Under "Supported account types" choose who may sign in: any Microsoft account, or only your own organisation. For "only your organisation", also fill in the Directory field below with your organisation\'s domain (for example yourshop.com).',
      'Press Register. Then open "Authentication", press "Add a platform" and choose "Mobile and desktop applications".',
      'As redirect address enter exactly: http://127.0.0.1/oauth/callback (no port number). Further down the same page set "Allow public client flows" to Yes, and save.',
      'If the form refuses that address: open the "Manifest" tab, find the line that starts with "replyUrlsWithType", put this between its square brackets: { "url": "http://127.0.0.1/oauth/callback", "type": "InstalledClient" } and save. (If your Manifest has no such line but a "publicClient" part with "redirectUris", add "http://127.0.0.1/oauth/callback" to that list instead.)',
      'Open "API permissions", press "Add a permission", choose "Microsoft Graph", then "Delegated permissions". Tick openid, email, offline_access, User.Read and Mail.Read. For tidying add Mail.ReadWrite, for sending Mail.Send, for the calendar Calendars.ReadWrite.',
      'Open "Overview" and copy the "Application (client) ID" into the field below, then press Save. Do not create a client secret: none is needed.',
    ],
    consoleUrl: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    consoleLabel: 'Open the Microsoft Entra admin centre',
  },
};

export const DISCONNECT_COPY = {
  ask: 'Disconnect this mailbox? Bots lose access at once and the saved sign-in is deleted from this computer.',
  purge: 'Also delete the mail downloaded to this computer',
  googleRevoke: 'The app also asks Google to cancel the sign-in.',
  microsoftRevoke: 'Microsoft offers no way for an app to cancel its own sign-in. To finish the job, remove the app at account.microsoft.com under Privacy, or in "My Apps" for a work account.',
  imapRevoke: 'If you made an app password for this, delete it in your mail account too.',
};

export function revokeNote(provider: ProviderChoice): string {
  return provider === 'gmail' ? DISCONNECT_COPY.googleRevoke : provider === 'microsoft' ? DISCONNECT_COPY.microsoftRevoke : DISCONNECT_COPY.imapRevoke;
}

/** The advanced field on a password mailbox's card that "Only from these people" (Scheduled tasks) depends on. */
export const SENDER_CHECK_COPY = {
  summary: 'For tasks started by email from people you name (advanced)',
  label: 'How your mail server signs its sender checks',
  help:
    'Only needed when a scheduled task is set to \u201cOnly from these people\u201d. Each message your mail server receives gets a line added that starts with \u201cAuthentication-Results:\u201d followed by a server name, for example mx.example.com. ' +
    'Enter that server name here; your mail provider can tell you what it is. The app then trusts only checks signed with this name. Leave it empty if you are not sure: then no sender is accepted, which is the safe choice.',
  invalid: 'That does not look like a server name. It has letters, digits, dots and dashes only, like mx.example.com.',
  saved: 'Saved. It counts for mail that arrives from now on.',
} as const;

/** The server name as it is stored (lower case), '' for none, or null when it is not a server name at all. */
export function serverNameOf(text: string): string | null {
  const value = text.trim().toLowerCase().replace(/\.$/, '');
  if (value === '') return '';
  return /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(value) && value.includes('.') ? value : null;
}

/**
 * Whose app registration a sign-in will use, said in a sentence, so the owner never has to guess: their own, the
 * one that came with this copy of the app, or none yet.
 */
export function clientSourceText(provider: 'gmail' | 'microsoft', source: OAuthClientSource, ownClientId: string | undefined): string {
  const who = provider === 'gmail' ? 'Google' : 'Microsoft';
  if (source === 'own') {
    const tail = (ownClientId ?? '').replace(/\.apps\.googleusercontent\.com$/, '').slice(-6);
    return `Signing in uses your own registration with ${who}${tail !== '' ? ` (client ID ending in \u201c${tail}\u201d)` : ''}.`;
  }
  if (source === 'builtin') return `Signing in uses the registration with ${who} that came with this copy of waivebot. You can use your own instead.`;
  return `This copy of waivebot came without a registration with ${who}, so before the first sign-in it needs your own.`;
}

/**
 * Why what was typed cannot be a client ID, or null when it has the right
 * shape. Caught here, a slip costs one sentence; caught later it costs a
 * confusing page at the provider and a five-minute wait.
 */
export function clientIdProblem(provider: 'gmail' | 'microsoft', typed: string): string | null {
  const id = typed.trim();
  if (id === '') return 'Paste the client ID from the registration first.';
  const ok = provider === 'gmail' ? /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(id) : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
  if (ok) return null;
  return provider === 'gmail'
    ? 'That does not look like a client ID. Google\u2019s end in \u201c.apps.googleusercontent.com\u201d and have no spaces. Copy it again from the console.'
    : 'That does not look like a client ID. Microsoft\u2019s is the \u201cApplication (client) ID\u201d: 32 letters and digits in five groups with dashes between them. Copy it again from the registration\u2019s Overview page.';
}

/** How many folders besides the inbox one mailbox may keep (the settings allow no more). */
export const MAX_KEPT_FOLDERS = 20;

export const FOLDERS_COPY = {
  heading: 'Folders to keep on this computer',
  intro:
    'The inbox is always kept. Tick any other folder your bots should be able to search. Mail in a ticked folder is checked and held back exactly like mail in the inbox. ' +
    'Junk and Trash are never kept unless you tick them here. Tasks that start when mail arrives still start for the inbox only.',
  loading: 'Asking the mail server for its folders\u2026',
  failed: 'The mail server could not be asked for its folders just now. Try again in a moment.',
  none: 'The mail server has no other folders.',
  full: `No more than ${MAX_KEPT_FOLDERS} folders can be kept for one mailbox. Untick one first.`,
  untested: 'Tried with a stand-in mail server only, not with a real mail provider.',
} as const;

const FOLDER_HINTS: Readonly<Record<NonNullable<MailFolderInfo['special']>, string>> = {
  inbox: 'Always kept',
  sent: 'What you sent',
  drafts: 'Unfinished messages',
  trash: 'Deleted mail. Not kept unless you tick it.',
  junk: 'Spam. Not kept unless you tick it.',
  archive: 'Mail you filed away',
  all: 'A copy of everything. Usually not needed.',
};

export interface FolderChoice {
  /** The name to save and to show: the folder as people read it. */
  name: string;
  hint?: string;
  checked: boolean;
  /** Ticked earlier, but the mail server no longer lists it. Shown so it can be unticked. */
  missing: boolean;
}

/**
 * The tick boxes of the folder list: what the server has (the inbox and folders that only hold other folders
 * left out), then anything ticked earlier that the server no longer lists. With `listed` null (not asked yet,
 * or the asking failed) only what is ticked is shown.
 */
export function folderChoices(listed: readonly MailFolderInfo[] | null, picked: readonly string[]): FolderChoice[] {
  const out: FolderChoice[] = [];
  const names = new Set<string>();
  for (const folder of listed ?? []) {
    if (!folder.selectable || folder.special === 'inbox' || folder.name.toUpperCase() === 'INBOX' || names.has(folder.name)) continue;
    names.add(folder.name);
    const hint = folder.special !== undefined ? FOLDER_HINTS[folder.special] : undefined;
    out.push({ name: folder.name, ...(hint !== undefined ? { hint } : {}), checked: picked.includes(folder.name), missing: false });
  }
  for (const name of picked) {
    if (names.has(name) || name.toUpperCase() === 'INBOX') continue;
    names.add(name);
    out.push({ name, ...(listed !== null ? { hint: 'No longer on the mail server' } : {}), checked: true, missing: listed !== null });
  }
  return out;
}

/** The mailbox with one folder ticked or unticked, or null when another one cannot be added. */
export function withFolder(mailbox: MailboxConfig, name: string, on: boolean): MailboxConfig | null {
  const without = mailbox.folders.filter((folder) => folder !== name);
  if (!on) return without.length === mailbox.folders.length ? mailbox : { ...mailbox, folders: without };
  if (mailbox.folders.includes(name)) return mailbox;
  if (name === '' || name.length > 255 || name.toUpperCase() === 'INBOX' || mailbox.folders.length >= MAX_KEPT_FOLDERS) return null;
  return { ...mailbox, folders: [...mailbox.folders, name] };
}

/** One line under the folder heading while the list is closed. */
export function foldersSummary(mailbox: Pick<MailboxConfig, 'folders'>): string {
  const count = mailbox.folders.length;
  return count === 0 ? 'Only the inbox is kept.' : `The inbox and ${count === 1 ? '1 other folder' : `${count} other folders`} are kept.`;
}

/**
 * How soon new mail shows up. `push` is what the app found out about this mail server: true while the server
 * announces new mail, false once it said it cannot. While that is not known the sentence says what happens
 * either way rather than claim one of them.
 */
export function pushStatusWords(mailbox: Pick<MailboxConfig, 'provider' | 'idle' | 'pollMinutes' | 'enabled'>, push?: boolean): string {
  const every = mailbox.pollMinutes === 1 ? 'every minute' : `every ${mailbox.pollMinutes} minutes`;
  if (!mailbox.enabled) return 'This mailbox is switched off, so no new mail is fetched.';
  if (mailbox.provider === 'imap' && mailbox.idle) {
    if (push === false) return `Your mail server cannot announce new mail by itself, so mail is checked ${every}.`;
    if (push === true) return `Your mail server announces new mail, so it arrives at once. The app also looks ${every}, in case the connection drops.`;
    return `New mail arrives at once when your mail server can announce it. If it cannot, or the connection drops, the app looks ${every} instead.`;
  }
  return `The app looks for new mail ${every}.`;
}

export const IDLE_TOGGLE_LABEL = 'Let the mail server announce new mail, so it arrives at once';
