/**
 * Suggested server settings for a password mailbox ("Any other mailbox").
 *
 * Three sources, all of them only suggestions: nothing here connects to a
 * mail server, and nothing is used until the owner has looked at the
 * suggestion and pressed "Use these settings", and then "Check and connect"
 * as for settings typed by hand.
 *
 *  1. Presets: the published settings of the common providers, chosen by the
 *     part of the address after the @. They are part of the app; no lookup.
 *  2. The domain's own DNS: the service records mail providers publish for
 *     this purpose (`_imaps._tcp`, `_submission._tcp` and their relatives).
 *  3. The domain's own "autoconfig" file: an XML description at a fixed
 *     address on the domain itself, the convention mail programs use.
 *  2 and 3 are looked up by the main process (src/main/mail/autodetect.ts)
 *  only when the owner asks, and only from the address's own domain: no
 *  lookup service of anyone else is asked.
 *
 * The presets were written from the providers' help pages. NOT VERIFIED
 * against the providers' servers from this code.
 */

export type MailTls = 'tls' | 'starttls';

export interface MailServerEnd {
  host: string;
  port: number;
  security: MailTls;
}

export type MailSuggestionSource = 'preset' | 'srv' | 'autoconfig' | 'guess';

export interface MailServerSuggestion {
  source: MailSuggestionSource;
  /** A short name for the suggestion: the provider's, or where it was found. */
  title: string;
  imap: MailServerEnd;
  smtp: MailServerEnd;
  /** What to sign in as. Empty means the whole email address. */
  username: string;
  /** Plain sentences the owner should read before using it: what kind of password, what else is needed. */
  notes: string[];
}

interface Preset {
  id: string;
  name: string;
  /** Matched against the part of the address after the @, lower case. */
  domains: RegExp;
  imap: MailServerEnd;
  smtp: MailServerEnd;
  notes: string[];
}

const APP_PASSWORD = (where: string): string => `Use an app password made for this app (${where}), not your normal password.`;

export const MAIL_PRESETS: readonly Preset[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    domains: /^(gmail|googlemail)\.com$/,
    imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
    notes: [APP_PASSWORD('Google Account, Security, 2-Step Verification, App passwords'), 'Two-step verification has to be switched on in the Google account before an app password can be made.'],
  },
  {
    id: 'outlook',
    name: 'Outlook.com or Microsoft 365',
    domains: /^(outlook|hotmail|live|msn)\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/,
    imap: { host: 'outlook.office365.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.office365.com', port: 587, security: 'starttls' },
    notes: [
      'Microsoft has switched off signing in with a password for most of these mailboxes. If the check below is refused, choose "Microsoft 365 or Outlook.com" above and sign in with Microsoft instead.',
    ],
  },
  {
    id: 'yahoo',
    name: 'Yahoo Mail',
    domains: /^(yahoo\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})|ymail\.com|rocketmail\.com)$/,
    imap: { host: 'imap.mail.yahoo.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.mail.yahoo.com', port: 465, security: 'tls' },
    notes: [APP_PASSWORD('Yahoo Account, Security, Generate app password')],
  },
  {
    id: 'icloud',
    name: 'iCloud Mail',
    domains: /^(icloud|me|mac)\.com$/,
    imap: { host: 'imap.mail.me.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.mail.me.com', port: 587, security: 'starttls' },
    notes: [APP_PASSWORD('account.apple.com, Sign-In and Security, App-Specific Passwords')],
  },
  {
    id: 'fastmail',
    name: 'Fastmail',
    domains: /^fastmail\.(com|fm)$/,
    imap: { host: 'imap.fastmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.fastmail.com', port: 465, security: 'tls' },
    notes: [APP_PASSWORD('Fastmail, Settings, Privacy and Security, App passwords')],
  },
  {
    id: 'proton',
    name: 'Proton Mail (through Proton Mail Bridge)',
    domains: /^(proton\.me|protonmail\.(com|ch)|pm\.me)$/,
    // Bridge listens on this computer only. These are its default ports; Bridge shows the ones it really uses.
    imap: { host: '127.0.0.1', port: 1143, security: 'starttls' },
    smtp: { host: '127.0.0.1', port: 1025, security: 'starttls' },
    notes: [
      'Proton Mail can only be reached through Proton Mail Bridge, a program from Proton that has to be installed and running on this computer.',
      'Use the password Bridge shows for this mailbox, not your Proton password, and check the two port numbers against the ones Bridge shows.',
      'Bridge uses a certificate of its own, so the check will show it to you and ask whether to trust exactly that one.',
    ],
  },
];

/** The part after the last @, lower case, when it looks like a domain name. Null otherwise. */
export function domainOfAddress(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at < 1) return null;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (domain.length > 253 || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) return null;
  return domain;
}

/** The provider's published settings for this address, when it is one of the common providers. */
export function presetForAddress(address: string): MailServerSuggestion | null {
  const domain = domainOfAddress(address);
  if (domain === null) return null;
  const preset = MAIL_PRESETS.find((entry) => entry.domains.test(domain));
  if (preset === undefined) return null;
  return { source: 'preset', title: preset.name, imap: { ...preset.imap }, smtp: { ...preset.smtp }, username: '', notes: [...preset.notes] };
}

/** What many mail hosts use when nothing else is known. A guess, and said to be one. */
export function guessForAddress(address: string): MailServerSuggestion | null {
  const domain = domainOfAddress(address);
  if (domain === null) return null;
  return {
    source: 'guess',
    title: 'The usual names for a mail server',
    imap: { host: `imap.${domain}`, port: 993, security: 'tls' },
    smtp: { host: `smtp.${domain}`, port: 465, security: 'tls' },
    username: '',
    notes: ['This is only a guess from the address: many mail hosts use these names, yours may not. Your mail provider lists the right ones under "IMAP settings".'],
  };
}

const HOST_NAME = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

function validEnd(end: MailServerEnd): boolean {
  return HOST_NAME.test(end.host) && Number.isInteger(end.port) && end.port >= 1 && end.port <= 65535 && (end.security === 'tls' || end.security === 'starttls');
}

/** A suggestion from outside is kept only when both of its servers are well-formed; its texts are the app's own. */
export function cleanSuggestion(suggestion: MailServerSuggestion): MailServerSuggestion | null {
  if (!validEnd(suggestion.imap) || !validEnd(suggestion.smtp)) return null;
  // eslint-disable-next-line no-control-regex
  const username = suggestion.username.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 320);
  return { ...suggestion, imap: { ...suggestion.imap, host: suggestion.imap.host.toLowerCase() }, smtp: { ...suggestion.smtp, host: suggestion.smtp.host.toLowerCase() }, username };
}

// ----------------------------------------------------------------- DNS records

export interface SrvRecord {
  name: string;
  port: number;
  priority: number;
  weight: number;
}

/** The names asked for, per RFC 6186 and RFC 8314: encrypted from the start first, STARTTLS as the fallback. */
export const SRV_NAMES = {
  imapTls: '_imaps._tcp',
  imapStartTls: '_imap._tcp',
  smtpTls: '_submissions._tcp',
  smtpStartTls: '_submission._tcp',
} as const;

/** The record to use: lowest priority number, then highest weight. A target of "." means "this service is not offered". */
export function pickSrv(records: readonly SrvRecord[]): SrvRecord | null {
  const usable = records.filter((record) => {
    const name = record.name.replace(/\.$/, '');
    return name !== '' && HOST_NAME.test(name) && name.includes('.') && Number.isInteger(record.port) && record.port >= 1 && record.port <= 65535;
  });
  usable.sort((a, b) => a.priority - b.priority || b.weight - a.weight);
  const best = usable[0];
  return best === undefined ? null : { ...best, name: best.name.replace(/\.$/, '').toLowerCase() };
}

/**
 * A suggestion from a domain's service records, when it names both a server
 * to read from and one to send through. Records for an unencrypted service
 * do not exist in this scheme, and a record is never used to connect without
 * encryption: `_imap` and `_submission` mean STARTTLS here.
 */
export function suggestionFromSrv(found: { imapTls: readonly SrvRecord[]; imapStartTls: readonly SrvRecord[]; smtpTls: readonly SrvRecord[]; smtpStartTls: readonly SrvRecord[] }): MailServerSuggestion | null {
  const end = (tls: readonly SrvRecord[], startTls: readonly SrvRecord[]): MailServerEnd | null => {
    const direct = pickSrv(tls);
    if (direct !== null) return { host: direct.name, port: direct.port, security: 'tls' };
    const upgraded = pickSrv(startTls);
    return upgraded === null ? null : { host: upgraded.name, port: upgraded.port, security: 'starttls' };
  };
  const imap = end(found.imapTls, found.imapStartTls);
  const smtp = end(found.smtpTls, found.smtpStartTls);
  if (imap === null || smtp === null) return null;
  return cleanSuggestion({
    source: 'srv',
    title: "From the domain's own DNS records",
    imap,
    smtp,
    username: '',
    notes: ["These server names were published in the DNS records of the address's own domain. DNS answers are not signed on most networks, so check that the names look like your mail provider's before you use them."],
  });
}

// --------------------------------------------------------------- autoconfig XML

/** The two places a domain can publish its mail settings itself. Always https; nobody else's lookup service is asked. */
export function autoconfigUrls(domain: string): string[] {
  return [`https://autoconfig.${domain}/mail/config-v1.1.xml`, `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`];
}

export const AUTOCONFIG_MAX_BYTES = 256 * 1024;

function decodeXmlText(text: string): string {
  return text
    .replace(/<!\[CDATA\[([^]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

/** The text of the first `<name>...</name>` inside `block`. The file is small and flat; no general XML reader is needed. */
function child(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]{0,512})</${name}>`, 'i').exec(block);
  return match === null ? undefined : decodeXmlText(match[1] ?? '');
}

function serverFrom(xml: string, tag: 'incomingServer' | 'outgoingServer', type: 'imap' | 'smtp'): { end: MailServerEnd; username: string } | null {
  const blocks = xml.matchAll(new RegExp(`<${tag}\\s[^>]*type\\s*=\\s*["']${type}["'][^>]*>([^]{0,4096}?)</${tag}>`, 'gi'));
  for (const block of blocks) {
    const body = block[1] ?? '';
    const socket = (child(body, 'socketType') ?? '').toUpperCase();
    // Only the two encrypted kinds. A file that offers a server without encryption is not offered to the owner.
    const security: MailTls | null = socket === 'SSL' || socket === 'TLS' ? 'tls' : socket === 'STARTTLS' ? 'starttls' : null;
    const host = child(body, 'hostname') ?? '';
    const port = Number(child(body, 'port') ?? '');
    if (security === null || !HOST_NAME.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    return { end: { host, port, security }, username: child(body, 'username') ?? '' };
  }
  return null;
}

/**
 * Reads a domain's autoconfig file (the format Thunderbird defined). Returns
 * the first IMAP server and the first SMTP server that are encrypted, or
 * null when the file names none. `%EMAILADDRESS%` and `%EMAILLOCALPART%` in
 * the user name are filled in from the address; anything else is kept as
 * written, for the owner to see.
 */
export function parseAutoconfigXml(xml: string, address: string): MailServerSuggestion | null {
  const text = xml.slice(0, AUTOCONFIG_MAX_BYTES);
  if (!/<clientConfig[\s>]/i.test(text)) return null;
  const incoming = serverFrom(text, 'incomingServer', 'imap');
  const outgoing = serverFrom(text, 'outgoingServer', 'smtp');
  if (incoming === null || outgoing === null) return null;
  const local = address.slice(0, Math.max(0, address.lastIndexOf('@')));
  const domain = domainOfAddress(address) ?? '';
  const fill = (template: string): string => template.replace(/%EMAILADDRESS%/gi, address).replace(/%EMAILLOCALPART%/gi, local).replace(/%EMAILDOMAIN%/gi, domain);
  const username = fill(incoming.username);
  return cleanSuggestion({
    source: 'autoconfig',
    title: "From the domain's own settings file",
    imap: { ...incoming.end, host: fill(incoming.end.host) },
    smtp: { ...outgoing.end, host: fill(outgoing.end.host) },
    username: username.toLowerCase() === address.toLowerCase() ? '' : username,
    notes: ["These settings were published by the address's own domain, in the file mail programs read to set themselves up."],
  });
}

/** The answer to "look up the settings for this address". */
export interface MailAutodetectResult {
  /** In the order they should be offered: the domain's own file, its DNS records, a preset, a guess. */
  suggestions: MailServerSuggestion[];
  /** What was asked, in plain words, for the owner and for the activity log. */
  asked: string[];
}

/** Two suggestions that name the same servers are one suggestion. */
export function sameServers(a: MailServerSuggestion, b: MailServerSuggestion): boolean {
  const same = (x: MailServerEnd, y: MailServerEnd): boolean => x.host === y.host && x.port === y.port && x.security === y.security;
  return same(a.imap, b.imap) && same(a.smtp, b.smtp);
}
