/**
 * Was the sender of a message verified by the mailbox's own mail server?
 *
 * Used for one thing only: "email your bot" (E17). The From line of a
 * message is whatever its sender typed. The receiving server checks it (SPF,
 * DKIM, DMARC) and writes what it found into an Authentication-Results
 * header. Anybody can also put such a header into a message they send, so
 * only the header written by the mailbox's own provider counts, recognised
 * by the server name it starts with. Everything else is ignored.
 *
 * Not verified against the real services from this build environment.
 * Gmail is documented to write its header under the name mx.google.com.
 *
 * Microsoft 365 is NOT supported yet and every message in such a mailbox
 * is treated as not verified. Exchange Online is documented to write its
 * header with no server name at all ("spf=pass (sender IP is ...) ...;
 * dkim=...; dmarc=..."), so there is nothing to recognise it by except its
 * position, and whether a header the sender put in himself can end up in
 * that position could not be checked from here. An earlier version of this
 * file accepted any name ending in ".outlook.com": a name the service does
 * not use, so the only header that could ever verify a sender was one the
 * service had not written. A pattern is not an identity.
 */
import { senderCheckAvailable } from '../../shared/mail';
import type { MailProviderKind } from '../../shared/mail';

export type SenderVerdict = { verified: true; by: 'dmarc' | 'dkim' } | { verified: false; reason: string };

export interface AuthInput {
  provider: MailProviderKind;
  /** For an IMAP mailbox: the name the owner's server writes its results under. Without it nothing is ever verified. */
  imapAuthservId?: string;
  /** The Authentication-Results headers as they stood in the message, top first. */
  authResults: readonly string[];
  /** The address in the From line. */
  from: string;
}

interface ParsedResults {
  authservId: string;
  results: { method: string; result: string; props: Record<string, string> }[];
}

function stripComments(value: string): string {
  let out = value;
  // Comments can nest; a few passes cover every real header and the loop still ends on a hostile one.
  for (let pass = 0; pass < 5 && out.includes('('); pass += 1) out = out.replace(/\([^()]*\)/g, ' ');
  return out;
}

/** Reads one Authentication-Results header value (RFC 8601). Null when it has no server name. */
export function parseAuthResults(value: string): ParsedResults | null {
  const parts = stripComments(value.slice(0, 8192))
    .split(';')
    .map((part) => part.replace(/\s+/g, ' ').trim());
  const head = parts.shift() ?? '';
  // The server name comes first, optionally followed by a version. A first part with "=" in it is a result, not a name.
  if (head === '' || head.includes('=')) return null;
  const authservId = (head.split(' ')[0] ?? '').toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/.test(authservId)) return null;
  const results: ParsedResults['results'] = [];
  for (const part of parts) {
    if (part === '' || part.toLowerCase() === 'none') continue;
    const first = /^([a-z0-9-]+)(?:\/\d+)?\s*=\s*([a-z]+)/i.exec(part);
    if (first === null) continue;
    const props: Record<string, string> = {};
    for (const prop of part.slice(first[0].length).matchAll(/([a-z0-9.-]+)\s*=\s*("[^"]*"|\S+)/gi)) {
      props[(prop[1] ?? '').toLowerCase()] = (prop[2] ?? '').replace(/^"|"$/g, '').toLowerCase();
    }
    results.push({ method: (first[1] ?? '').toLowerCase(), result: (first[2] ?? '').toLowerCase(), props });
  }
  return { authservId, results };
}

const domainOf = (address: string): string => (address.split('@').pop() ?? '').trim().toLowerCase().replace(/\.$/, '');

/** The signing domain covers the From domain when it is that domain or a parent of it. */
function aligned(signing: string, fromDomain: string): boolean {
  const d = signing.replace(/^@/, '').replace(/\.$/, '');
  // A parent must itself be a real name with a dot in it: "com" covers nothing.
  return d !== '' && fromDomain !== '' && (d === fromDomain || (d.includes('.') && fromDomain.endsWith(`.${d}`)));
}

function trustedServer(input: AuthInput, authservId: string): boolean {
  if (input.provider === 'gmail') return authservId === 'mx.google.com';
  // Never: see the note at the top of the file.
  if (input.provider === 'microsoft') return false;
  const own = (input.imapAuthservId ?? '').trim().toLowerCase().replace(/\.$/, '');
  return own !== '' && authservId === own;
}

/**
 * The verdict for one message. Verified means: the mailbox's own server
 * recorded dmarc=pass for the From domain, or (when it recorded no DMARC
 * result) a DKIM signature that passed and belongs to the From domain. SPF
 * alone never counts: it says nothing about the From line.
 */
export function verifySender(input: AuthInput): SenderVerdict {
  const fromDomain = domainOf(input.from);
  if (fromDomain === '' || !input.from.includes('@')) return { verified: false, reason: 'no-from-address' };
  if (!senderCheckAvailable(input.provider)) return { verified: false, reason: 'provider-not-supported' };
  if (input.provider === 'imap' && (input.imapAuthservId ?? '').trim() === '') return { verified: false, reason: 'no-server-name-set' };
  // The first header written under the provider's own name. Later ones with the same name are ignored:
  // the receiving server adds its header on top and removes forgeries of its own name.
  let own: ParsedResults | undefined;
  for (const value of input.authResults) {
    const parsed = parseAuthResults(value);
    if (parsed !== null && trustedServer(input, parsed.authservId)) {
      own = parsed;
      break;
    }
  }
  if (own === undefined) return { verified: false, reason: 'no-result-from-own-server' };

  const dmarc = own.results.filter((entry) => entry.method === 'dmarc');
  if (dmarc.length > 0) {
    const pass = dmarc.find((entry) => entry.result === 'pass');
    if (pass === undefined) return { verified: false, reason: 'dmarc-not-passed' };
    const headerFrom = pass.props['header.from'];
    // The result must be about this From domain. A missing header.from is accepted: the server checked the only From there is.
    if (headerFrom !== undefined && !aligned(headerFrom, fromDomain)) return { verified: false, reason: 'dmarc-other-domain' };
    return { verified: true, by: 'dmarc' };
  }
  for (const entry of own.results) {
    if (entry.method !== 'dkim' || entry.result !== 'pass') continue;
    const signing = entry.props['header.d'] ?? domainOf(entry.props['header.i'] ?? '');
    if (aligned(signing, fromDomain)) return { verified: true, by: 'dkim' };
  }
  return { verified: false, reason: own.results.some((entry) => entry.method === 'dkim' && entry.result === 'pass') ? 'dkim-other-domain' : 'not-passed' };
}
