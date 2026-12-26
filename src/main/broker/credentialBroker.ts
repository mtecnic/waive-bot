import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { BROKER_HANDLE_PREFIX } from '../../shared/broker';
import type { BrokerErrorKind } from '../../shared/broker';
import { ConnectorCredential } from '../../shared/connectors';
import { davAddressBooks, davCalendars, davPartitionsUnder } from '../../shared/dav';
import { looksPrivate } from '../../shared/homeAssistant';
import type { BrokerFetchRequest, BrokerHead, HostTestOverrides, SecretResolveRequest } from '../../shared/ipc';
import { IntegrationId } from '../../shared/ipc';
import { MailboxCredential } from '../../shared/mail';
import type { MailboxConfig, MailUse } from '../../shared/mail';
import { isDavUse } from '../../shared/mailAccess';
import { providerLocation } from '../../shared/settings';
import type { Settings } from '../../shared/settings';
import { isLoopbackHost, sameEndpoint } from '../../shared/url';
import { isBlockedAddress, isLocalNetworkAddress, parseIpLiteral } from '../../agent-host/web/ssrf';
import { controlPlaneBase } from '../../providers/adapters/bedrockConverse';
import { awsRegionOf, parseAwsKeyPair, signAwsRequest } from '../../providers/aws/sigv4';
import type { AuditLog } from '../audit/auditLog';
import { bareHost, isLocalhostName, isLoopbackAddress } from '../browser/addressRules';
import type { Lookup } from '../browser/addressRules';
import { GOOGLE_SHEETS_ORIGIN } from '../../shared/googleSheets';
import { QUICKBOOKS_ORIGINS } from '../../shared/quickbooks';
import { INTEGRATION_ORIGINS, serviceOrigin } from '../secretBinding';
import { quickbooksRefusal } from './quickbooksGuard';
import { sheetsRefusal } from './sheetsGuard';

/**
 * The credential broker at the network boundary (D3, SEC4, C9; do-not-copy
 * entry X-04). Without one, decrypted secrets sit
 * in the process that also reads model output and runs
 * tools. Here that process, the agent host, holds a HANDLE: a random string
 * that is worth nothing anywhere else. It puts the handle where the secret
 * would go and has the request made by this process, which swaps the handle
 * for the secret at the last moment and only on a request to the one
 * destination the secret belongs to.
 *
 * What this is not: a general proxy. A request without a handle is refused,
 * so nothing can use it to reach the network on the main process's name.
 *
 * No port is opened: requests arrive over the control channel that already
 * exists and is already validated and sender-checked.
 */

/** Where one secret may be sent, and how it is attached there. */
export interface BrokerDestination {
  /** The only origins a request carrying the handle may go to (scheme, host and port). */
  origins: string[];
  /** Set where the secret is not sent at all but used to sign the request (AWS). */
  sign?: 'aws-sigv4';
  /** With `sign`: the region and service the signature is made for. Read from the address when absent. */
  aws?: { region: string; service: string };
  /** Origins among `origins` that may only be read from (see `READING`): a listing host, where the same key could also change things. */
  readOnlyOrigins?: string[];
  /**
   * Besides `origins`: hosts under this domain, over https on the usual port. Only for a provider that hands each
   * account to one of many hosts of its own (iCloud), and then only with the password for that provider.
   */
  hostsUnder?: string;
  /** Set where this handle may only be used to read, wherever it goes. */
  readOnly?: boolean;
  /**
   * Set where plain http is only all right because the other end is this computer or a machine on the owner's own
   * network: whatever a name turns out to mean at the moment of the request, the secret goes nowhere else.
   */
  ownNetwork?: boolean;
  /**
   * Set where the right address is not enough: looks at the whole request, at the moment it is made, and says why it
   * may not go out, or null. The reason goes to the activity log, so it is in fixed words.
   */
  refuse?(request: BrokerFetchRequest, handle: string): string | null;
  /**
   * Set for a calendar or contacts server. The same password often opens far more there (files, on many servers), so
   * the host and port are not enough: this says which places on it, and what may be done in them.
   */
  dav?: DavReach;
  /** A short name for the log and the audit line, e.g. "provider openai". Never the secret. */
  label: string;
}

/** How far a handle for a calendar or contacts server reaches. */
export type DavReach =
  /** While the owner sets it up: asking what is there, wherever that is on the server. Nothing can be fetched or changed. */
  | 'looking'
  /** Afterwards: the calendars or the address books the owner chose, and no other place. */
  | {
      /** The one kind of search that asks about the place it is sent to. Others can name places of their own. */
      search: 'calendar-query' | 'addressbook-query';
      collections: { href: string; writable: boolean }[];
    };

/** Where the answer to one brokered request goes: back to the host that asked, in order. */
export interface BrokerSink {
  head(head: BrokerHead): void;
  chunk(bytes: Uint8Array): void;
  end(error?: string): void;
}

/**
 * The kinds of credential whose raw release can be closed. A kind is closed
 * once every place in the agent host that uses it asks for a handle instead.
 */
export type BrokeredKind = 'provider' | 'bot' | 'connector' | 'gateway' | 'search' | 'mcp' | 'voice';

export interface CredentialBrokerDeps {
  /** Kept for the contract; requests are sent with node:http and node:https so that a body can stream and no redirect is followed. */
  fetch: typeof fetch;
  /**
   * The same replacement addresses the agent host was given (mock providers,
   * mock Discord, Telegram, Slack, search and mail servers), so a handle's
   * destination is judged against where the request really goes under test.
   * Empty in a packaged build.
   */
  hostOverrides: HostTestOverrides;
  /** The settings as they are now, for a credential whose use is judged request by request (Google Sheets). */
  settings(): Settings;
  /** Google Sheets: whether the sign-in this token was handed out under still stands (connectorSecrets.ts). Asked for every request. */
  sheetsTokenStands(connectorId: string, accessToken: string): boolean;
  /** The company the sign-in behind a QuickBooks token is for, or null when that sign-in does not stand any more. */
  quickbooksCompany(connectorId: string, accessToken: string): string | null;
  audit: Pick<AuditLog, 'append'>;
  now(): Date;
  log(message: string, err?: unknown): void;
  /**
   * The kinds for which the raw value is no longer handed to the host
   * (`rawReleaseAllowed` then answers by the table in `rawReleasePolicy`).
   * 'all' closes every kind the table closes. Default: only `bot`, the one
   * kind whose every call site (web_fetch) asks for a handle today; each
   * other kind is added when its call sites have been moved over.
   */
  enforce?: readonly BrokeredKind[] | 'all';
  /** Test seam: a certificate authority to trust besides the system's, for a mock https server. */
  testCa?: string;
  /** Test seam: what a name resolves to. Default: the system's resolver, with every address in the order it gives. */
  lookup?: Lookup;
}

export interface BrokerStats {
  handles: number;
  requests: number;
  refused: number;
  /** How many times a raw value was allowed out, by what it was (see `rawScopeOf`). */
  rawReleases?: Record<string, number>;
}

export interface CredentialBroker {
  /** Makes a handle for a secret. The handle is random, lives ten minutes at most and is worth nothing anywhere else. */
  mint(secret: string, destination: BrokerDestination): string;
  /**
   * The handle to answer a `via: 'broker'` request with, for a secret main
   * has just resolved under its usual rules. Null when this kind of secret
   * cannot be brokered (the host then gets nothing, never the raw value).
   */
  wrap(request: SecretResolveRequest, value: string, settings: Settings): string | null;
  /**
   * Makes one request for the host. A handle in the URL or a header is
   * replaced by its secret only when the request goes to that handle's own
   * destination; any other use of a handle refuses the whole request, and
   * nothing is sent. Never rejects: every outcome goes to the sink.
   */
  fetch(request: BrokerFetchRequest, sink: BrokerSink, signal: AbortSignal): Promise<void>;
  /**
   * Whether the raw value may still be handed to the host for this request.
   * False for every kind whose requests the broker carries; true where no
   * proxy can attach the secret (mail servers, database wire protocols, SSH,
   * the Discord gateway's own connection).
   */
  rawReleaseAllowed(request: SecretResolveRequest, settings: Settings): boolean;
  /** Forgets one handle before its time: what it was made for is over. */
  revoke(handle: string): void;
  /** Forgets every handle. Called whenever the host process changes: a handle never outlives the process it was given to. */
  revokeAll(): void;
  stats(): BrokerStats;
}

export const HANDLE_TTL_MS = 10 * 60 * 1000;
export const MAX_HANDLES = 2000;
/** What stands in an answer wherever the credential used for the request was repeated. */
export const BROKER_SECRET_MARKER = '[credential removed]';
/** How long the far side has to start answering when the request names no limit. */
const DEFAULT_HEAD_TIMEOUT_MS = 120_000;
/** The longest silence inside an answer that is still streaming. */
const MIN_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** A secret shorter than this is not searched for in answers: replacing every "ab" would wreck the text and protect nothing. */
const MIN_SCRUB_CHARS = 4;

const HANDLE_BYTES = 32;
/** The prefix and 32 random bytes in base64url: always 43 characters after the prefix. */
const HANDLE_IN_TEXT = /wbh_[A-Za-z0-9_-]{43}/g;

/** The fixed API origins an OAuth mailbox's access token may be sent to. */
const MAIL_API_ORIGINS: Readonly<Record<'gmail' | 'microsoft', readonly string[]>> = {
  gmail: ['https://gmail.googleapis.com', 'https://www.googleapis.com'],
  microsoft: ['https://graph.microsoft.com'],
};

function originOf(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function compact(origins: readonly (string | null)[]): string[] {
  return [...new Set(origins.filter((origin): origin is string => origin !== null))];
}

/**
 * What a request for a secret is about, as one word. The keys of the
 * raw-release table and of the counters in `stats()`.
 */
export type RawScope =
  | 'provider'
  | 'bot'
  | 'connector-http'
  | 'connector-tunnelled'
  | 'connector-database'
  | 'connector-sheets'
  | 'connector-quickbooks'
  | 'connector-unknown'
  | 'mailbox-password'
  | 'mailbox-dav'
  | 'mailbox-oauth'
  | 'mailbox-unknown'
  | 'integration-discord'
  | 'integration-telegram'
  | 'integration-slack'
  | 'integration-unknown'
  | 'service-search'
  | 'service-mcp'
  | 'service-voice';

export function rawScopeOf(request: SecretResolveRequest, settings: Settings): RawScope {
  switch (request.scope) {
    case 'bot':
      return 'bot';
    case 'connector': {
      const connector = settings.connectors.find((entry) => entry.id === request.connectorId);
      if (connector === undefined || connector.kind === 'files') return 'connector-unknown';
      if (connector.kind === 'database') return 'connector-database';
      if (connector.kind === 'google-sheets') return 'connector-sheets';
      if (connector.kind === 'quickbooks') return 'connector-quickbooks';
      return connector.tunnel !== undefined ? 'connector-tunnelled' : 'connector-http';
    }
    case 'mailbox': {
      const mailbox = settings.mail.mailboxes.find((entry) => entry.id === request.mailboxId);
      if (mailbox === undefined) return 'mailbox-unknown';
      if (mailbox.provider !== 'imap') return 'mailbox-oauth';
      return isDavUse(request.use) ? 'mailbox-dav' : 'mailbox-password';
    }
    case 'integration': {
      const id = IntegrationId.safeParse(request.key);
      if (!id.success) return 'integration-unknown';
      return id.data === 'discord' ? 'integration-discord' : id.data === 'telegram' ? 'integration-telegram' : 'integration-slack';
    }
    case 'service':
      return request.kind === 'search' ? 'service-search' : request.kind === 'voice' ? 'service-voice' : 'service-mcp';
    default:
      return 'provider';
  }
}

/** Which switch closes each kind of raw release. Kinds without one always stay open. */
const KIND_OF_SCOPE: Readonly<Partial<Record<RawScope, BrokeredKind>>> = {
  provider: 'provider',
  bot: 'bot',
  'connector-http': 'connector',
  'connector-sheets': 'connector',
  'connector-quickbooks': 'connector',
  'integration-telegram': 'gateway',
  'integration-slack': 'gateway',
  'service-search': 'search',
  'service-mcp': 'mcp',
  'service-voice': 'voice',
};

/**
 * The table: may this secret still leave the main process as itself, once
 * every call site has been moved to handles?
 *
 * Never: a provider's key, a bot's saved login, the sign-in details of a web
 * service reached directly, a search key, an add-on server's key, the key
 * of a speech service, the Telegram and Slack tokens. All of these travel in an https request that
 * this process can make.
 *
 * Still: a mailbox password (IMAP and SMTP are not http), a database
 * password and an SSH key or password (wire protocols of their own, and a
 * tunnelled web service is reached through that SSH connection, which is
 * made in the host), and the Discord token (the gateway's identify frame on
 * the websocket needs the token itself). An OAuth mailbox's access token is
 * still released too: it can be brokered (`wrap` makes the handle), but the
 * mail code has not been moved over, so closing it would stop mail.
 *
 * Never, and without a switch: the password for a mailbox's calendar and
 * contacts. It is used in https requests only, and was asked for as a handle
 * from the first version on.
 */
export function rawReleasePolicy(request: SecretResolveRequest, settings: Settings): boolean {
  const scope = rawScopeOf(request, settings);
  return scope !== 'mailbox-dav' && KIND_OF_SCOPE[scope] === undefined;
}

/** The methods that change nothing: the two of the web, and the two that calendar and contacts servers are read with. */
const READING: ReadonlySet<BrokerFetchRequest['method']> = new Set(['GET', 'HEAD', 'PROPFIND', 'REPORT']);

function isUnder(target: URL, domain: string | undefined): boolean {
  return domain !== undefined && target.protocol === 'https:' && target.port === '' && target.hostname.toLowerCase().endsWith(`.${domain}`);
}

/**
 * Where a password may be sent while the owner sets up a calendar or
 * contacts: the address they entered, and for iCloud's own address the hosts
 * under icloud.com. The same rule as the host's own (`davMayGo`), held here
 * as well, so a server's answer that names another place gets nothing even if
 * the host were to follow it. Null for an address that is not https.
 */
export function davCheckDestination(address: string, label: string): BrokerDestination | null {
  const origin = originOf(address);
  if (origin === null || !origin.startsWith('https://')) return null;
  const under = davPartitionsUnder(address);
  return { origins: [origin], ...(under !== null ? { hostsUnder: under } : {}), readOnly: true, dav: 'looking', label };
}

/**
 * Where it may be sent once that is done: into the calendars the owner chose,
 * or into the address books, never both with one handle. Only a calendar the
 * server lets this sign-in change can be written to. Null where none is chosen.
 */
export function davDestination(mailbox: MailboxConfig, use: MailUse): BrokerDestination | null {
  const contacts = use === 'contacts-read';
  const chosen = contacts ? davAddressBooks(mailbox) : davCalendars(mailbox);
  if (chosen.length === 0) return null;
  const writing = use === 'calendar-write';
  return {
    origins: compact(chosen.map((entry) => originOf(entry.href))),
    readOnly: !writing,
    dav: { search: contacts ? 'addressbook-query' : 'calendar-query', collections: chosen.map((entry) => ({ href: entry.href, writable: writing && entry.readOnly !== true })) },
    label: `${contacts ? 'contacts' : 'calendar'} of mailbox ${mailbox.id}`,
  };
}

/** The kind of search a request asks for, when it is written the one way the app writes it: no other declaration, comment or definition in front that a server could read differently. */
function searchIn(body: Uint8Array | undefined): string | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return null;
  }
  return /^<\?xml version="1\.0" encoding="utf-8"\?>\s*<(?:[A-Za-z][A-Za-z0-9]*:)?([a-z-]+)[\s>]/.exec(text)?.[1] ?? null;
}

/**
 * Whether a request stays within what a handle for a calendar or contacts
 * server is good for. Judged on the address as it will be sent, after "."
 * and ".." have been worked out in whichever way they were written. What a
 * server might still read as another folder (a slash or backslash in code)
 * is refused, and so is a query, which some servers take instructions in.
 */
function davAllows(reach: DavReach, method: BrokerFetchRequest['method'], target: URL, body: Uint8Array | undefined): boolean {
  if (reach === 'looking') return method === 'PROPFIND';
  if (target.search !== '' || /%(?:2f|5c|00)/i.test(target.pathname)) return false;
  return reach.collections.some((collection) => {
    const at = new URL(collection.href);
    if (at.origin !== target.origin || !target.pathname.startsWith(at.pathname)) return false;
    const name = target.pathname.slice(at.pathname.length);
    if (name === '') return method === 'PROPFIND' || (method === 'REPORT' && searchIn(body) === reach.search);
    // One entry, directly in it. "..;" is ".." to some servers.
    if (!at.pathname.endsWith('/') || name.includes('/') || /^\.\.?(?:;|$)/.test(name)) return false;
    return method === 'GET' || method === 'HEAD' || method === 'PROPFIND' || (collection.writable && (method === 'PUT' || method === 'DELETE'));
  });
}

interface Handle {
  secret: string;
  origins: ReadonlySet<string>;
  readOnly: ReadonlySet<string>;
  hostsUnder?: string;
  readOnlyEverywhere: boolean;
  dav?: DavReach;
  sign?: 'aws-sigv4';
  aws?: { region: string; service: string };
  ownNetwork: boolean;
  refuse?: BrokerDestination['refuse'];
  label: string;
  expiresAt: number;
}

/** A path segment keeps the characters a path may hold as they are (a Telegram token's colon among them); everything else is encoded. */
function encodeForPath(value: string): string {
  return encodeURIComponent(value).replace(/%(3A|40|24|26|2B|2C|3B|3D)/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function base64Text(encoded: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  try {
    return Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

const BASIC = /^Basic\s+(\S+)\s*$/i;
/** Headers this process sets itself, or that describe one connection and not the request. */
const NOT_FORWARDED = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection', 'expect', 'accept-encoding']);

/** Some servers take these for the method instead of the one in the request, so with a key that is good for reading they would change things. */
const OTHER_METHOD = new Set(['x-http-method-override', 'x-http-method', 'x-method-override']);
/** All that a calendar or contacts server is told besides the address. Others can name another method, or even another address (x-original-url). */
const DAV_HEADERS = new Set(['accept', 'authorization', 'content-type', 'depth', 'if-match', 'if-none-match', 'schedule-reply', 'user-agent']);

/**
 * Replaces every secret in a stream of bytes, also one that is cut in two by
 * a chunk boundary. The end of a chunk is held back only where it could be
 * the start of a secret (at most the longest secret less one byte), until
 * the next chunk shows whether it was. Holding a fixed tail back instead
 * would be as safe and would delay the last words of every chunk of a
 * streamed answer until the next one arrives.
 */
export function createSecretScrubber(secrets: readonly string[], marker: string = BROKER_SECRET_MARKER): { push(chunk: Uint8Array): Buffer; end(): Buffer } {
  const needles = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SCRUB_CHARS)
    .map((secret) => Buffer.from(secret, 'utf8'))
    // Longest first, so a secret that contains another is replaced whole.
    .sort((a, b) => b.length - a.length);
  const mark = Buffer.from(marker, 'utf8');
  const keep = needles.length === 0 ? 0 : (needles[0]?.length ?? 1) - 1;
  let tail: Buffer = Buffer.alloc(0);

  /** How many bytes at the end of `buffer` are the beginning of some secret. */
  const heldBack = (buffer: Buffer): number => {
    for (let size = Math.min(keep, buffer.length); size > 0; size -= 1) {
      const end = buffer.subarray(buffer.length - size);
      if (needles.some((needle) => needle.length > size && needle.subarray(0, size).equals(end))) return size;
    }
    return 0;
  };

  const run = (buffer: Buffer, last: boolean): Buffer => {
    if (needles.length === 0) return buffer;
    // A match may begin anywhere before `safe`; what lies after it is judged with the next chunk.
    const safe = last ? buffer.length : buffer.length - heldBack(buffer);
    const out: Buffer[] = [];
    let at = 0;
    for (;;) {
      let first = -1;
      let length = 0;
      for (const needle of needles) {
        const found = buffer.indexOf(needle, at);
        if (found !== -1 && found < safe && (first === -1 || found < first)) {
          first = found;
          length = needle.length;
        }
      }
      if (first === -1) break;
      out.push(buffer.subarray(at, first), mark);
      at = first + length;
    }
    const cut = Math.max(at, safe);
    out.push(buffer.subarray(at, cut));
    tail = Buffer.from(buffer.subarray(cut));
    return Buffer.concat(out);
  };

  return {
    push: (chunk) => run(tail.length === 0 ? Buffer.from(chunk) : Buffer.concat([tail, chunk]), false),
    end: () => run(tail, true),
  };
}

function scrubText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= MIN_SCRUB_CHARS) out = out.split(secret).join(BROKER_SECRET_MARKER);
  }
  return out;
}

/**
 * Every form a secret is looked for in an answer that repeats it: itself,
 * percent-encoded, base64, and as it stands inside a JSON string. Exact
 * values only (X-05): this is not a pattern that guesses what a secret looks
 * like, and a server that sends the secret back transformed in some other
 * way is not caught. The control is that the secret goes to its own
 * destination and nowhere else; this is the second line behind it.
 */
function formsOf(secret: string): string[] {
  const inJson = JSON.stringify(secret).slice(1, -1);
  const forms = new Set<string>([secret, Buffer.from(secret, 'utf8').toString('base64'), inJson, inJson.split('/').join('\\/')]);
  try {
    forms.add(encodeURIComponent(secret));
    forms.add(encodeForPath(secret));
  } catch {
    /* a lone surrogate has no encoded form */
  }
  return [...forms];
}

class Refusal extends Error {
  constructor(
    readonly kind: BrokerErrorKind,
    message: string,
    /** For the audit line of a refused destination: which credential it was about. Never the credential. */
    readonly about?: string,
  ) {
    super(message);
  }
}

const REFUSED_DESTINATION = 'That request was not sent: the sign-in details it carries are not for that address.';
const REFUSED_REQUEST = 'That request was not sent: it is not one these sign-in details may be used for.';
const NO_HANDLE = 'That request was not sent: it carries no sign-in details, and only requests that do are made this way.';
const BAD_ADDRESS = 'That request was not sent: its address cannot be used.';
const LEADS_ELSEWHERE = 'That request was not sent: it would travel without encryption, and its address now leads to a place these sign-in details may not go in the clear.';

/** The short code of a network error (ECONNREFUSED, CERT_HAS_EXPIRED). Never the full message, which can quote the address. */
function codeWord(err: unknown): string {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
  return /^[A-Z0-9_]{2,40}$/.test(code) ? code : '';
}

type LookupCallback = (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void;

/**
 * A resolver that knows one answer, so the connection goes to an address that was checked and to no other. Where a
 * name has several, all of them were checked, and Node tries them in turn: "localhost" is ::1 and 127.0.0.1, and a
 * server often listens on one of the two only.
 */
function pinnedLookup(addresses: readonly string[]) {
  const known = addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  return (_hostname: string, options: unknown, callback?: LookupCallback): void => {
    const cb = typeof options === 'function' ? (options as LookupCallback) : callback;
    const first = known[0];
    if (cb === undefined || first === undefined) return;
    const all = typeof options === 'object' && options !== null && (options as { all?: unknown }).all === true;
    if (all) cb(null, known);
    else cb(null, first.address, first.family);
  };
}

/**
 * Whether a request over plain http may go to one address, judged by why its address was allowed at all. A name for
 * this computer means this computer. A connection, a model server on the owner's network and a name that can only be
 * one on that network (nas.lan) mean that network. Anything else over plain http is an address the owner typed in
 * full and may be anywhere, except where nothing of theirs can be: the places a cloud hands out its own secrets,
 * and the other closed ranges.
 */
export function mayGoInTheClear(host: string, address: string, ownNetwork: boolean): boolean {
  if (isLoopbackHost(host) || isLocalhostName(host)) return isLoopbackAddress(address);
  // Typed by some for a server of theirs that listens everywhere: it reaches this computer and nothing beyond it.
  if (host === '0.0.0.0') return !ownNetwork;
  if (isLocalNetworkAddress(address)) return true;
  return !ownNetwork && !looksPrivate(host.includes(':') ? `[${host}]` : host) && !isBlockedAddress(address);
}

/**
 * What a machine on the owner's network gives for its name besides its address there: the one it has on its own
 * cable (link-local, IPv6), and often a public one (IPv6 again).
 */
const besideItsOwn = (address: string): boolean => /^fe[89ab][0-9a-f]:/i.test(address) || !isBlockedAddress(address);

const noConnection = (code: string): string => `The connection failed${code === '' ? '' : ` (${code})`}.`;

const IP_LITERAL = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f:.]{2,45})$/;

export function createCredentialBroker(deps: CredentialBrokerDeps): CredentialBroker {
  /** In memory only, oldest first. Nothing here is ever written anywhere. */
  const handles = new Map<string, Handle>();
  const counters = { requests: 0, refused: 0 };
  const rawReleases: Record<string, number> = {};
  const enforced = (kind: BrokeredKind): boolean => (deps.enforce === 'all' ? true : (deps.enforce ?? ['bot']).includes(kind));

  const prune = (): void => {
    const now = deps.now().getTime();
    for (const [handle, entry] of handles) if (entry.expiresAt <= now) handles.delete(handle);
  };

  const mint = (secret: string, destination: BrokerDestination): string => {
    prune();
    const origins = compact(destination.origins.map((origin) => originOf(origin)));
    // A handle that may go nowhere is still a handle: every request with it is refused.
    const handle = `${BROKER_HANDLE_PREFIX}${randomBytes(HANDLE_BYTES).toString('base64url')}`;
    handles.set(handle, {
      secret,
      origins: new Set(origins),
      readOnly: new Set(compact((destination.readOnlyOrigins ?? []).map((origin) => originOf(origin)))),
      ...(destination.sign !== undefined ? { sign: destination.sign } : {}),
      ...(destination.aws !== undefined ? { aws: destination.aws } : {}),
      ...(destination.hostsUnder !== undefined ? { hostsUnder: destination.hostsUnder.toLowerCase() } : {}),
      readOnlyEverywhere: destination.readOnly === true,
      ...(destination.dav !== undefined ? { dav: destination.dav } : {}),
      ownNetwork: destination.ownNetwork === true,
      ...(destination.refuse !== undefined ? { refuse: destination.refuse } : {}),
      label: destination.label.slice(0, 120),
      expiresAt: deps.now().getTime() + HANDLE_TTL_MS,
    });
    while (handles.size > MAX_HANDLES) {
      const oldest = handles.keys().next();
      if (oldest.done === true) break;
      handles.delete(oldest.value);
    }
    return handle;
  };

  /**
   * Where a secret belongs. Always worked out here from settings and fixed
   * tables, never from anything the request for it says: the host names
   * which secret it wants, and this decides where that secret may go.
   */
  const destinationFor = (request: SecretResolveRequest, settings: Settings): BrokerDestination | null => {
    const overrides = deps.hostOverrides;
    switch (request.scope) {
      case 'integration': {
        const id = IntegrationId.safeParse(request.key);
        if (!id.success) return null;
        const stand = id.data === 'discord' ? overrides.discordApiBase : id.data === 'telegram' ? overrides.telegramApiBase : overrides.slackApiBase;
        return { origins: compact([INTEGRATION_ORIGINS[id.data], originOf(stand)]), label: `integration ${id.data}` };
      }
      case 'bot': {
        const bot = settings.bots.find((entry) => entry.id === request.botId);
        const ref = bot?.credentials.find((entry) => entry.name === request.name);
        const origin = originOf(ref?.origin);
        // Only https: a saved login never crosses the network in the clear.
        if (origin === null || !origin.startsWith('https://')) return null;
        return { origins: [origin], label: `bot ${request.botId} ${request.name}` };
      }
      case 'service': {
        const origin = serviceOrigin(settings, request.kind, request.id);
        if (origin === null) return null;
        const provider = request.kind === 'search' ? settings.search.providers.find((entry) => entry.id === request.id) : undefined;
        const stand = provider !== undefined ? overrides.searchApiBases?.[provider.kind] : undefined;
        return { origins: compact([origin, originOf(stand)]), label: `${request.kind} ${request.id}` };
      }
      case 'mailbox':
      case 'connector':
        // Their credentials are JSON with several fields; see `wrap`.
        return null;
      default: {
        const provider = settings.providers.find((entry) => entry.id === request.key);
        if (provider === undefined) return null;
        const origin = originOf(provider.baseUrl);
        if (origin === null) return null;
        const stand = Object.entries(overrides.providerBaseUrls ?? {}).find(([from]) => sameEndpoint(from, provider.baseUrl))?.[1];
        const label = `provider ${provider.id}`;
        // A server the settings keep as one on this computer or this network. Written as numbers it is what it says it
        // is: there is no name that could mean something else tomorrow.
        const ownNetwork = providerLocation(provider) !== 'online' && parseIpLiteral(bareHost(new URL(origin))) === null;
        if (provider.auth !== 'aws-sigv4') return { origins: compact([origin, originOf(stand)]), ownNetwork, label };
        // The model list is on the control-plane host of the same region, signed the same way. That host can also
        // change the account's model settings, so the key is good there for reading only.
        const control = originOf(controlPlaneBase(provider.baseUrl));
        return {
          origins: compact([origin, control, originOf(stand)]),
          ...(control !== null && control !== origin ? { readOnlyOrigins: [control] } : {}),
          sign: 'aws-sigv4',
          aws: { region: awsRegionOf(provider.baseUrl), service: 'bedrock' },
          label,
        };
      }
    }
  };

  const wrap = (request: SecretResolveRequest, value: string, settings: Settings): string | null => {
    if (value === '') return null;
    if (request.scope === 'connector') {
      const connector = settings.connectors.find((entry) => entry.id === request.connectorId);
      if (connector?.kind === 'google-sheets') {
        const token = ConnectorCredential.safeParse(safeJson(value));
        if (!token.success || token.data.oauth === undefined) return null;
        const { accessToken, expiresAt } = token.data.oauth;
        const who = { connectorId: connector.id, botId: request.botId, settings: deps.settings, signedIn: () => deps.sheetsTokenStands(connector.id, accessToken) };
        const destination: BrokerDestination = {
          origins: compact([GOOGLE_SHEETS_ORIGIN, originOf(deps.hostOverrides.googleSheetsApiBase)]),
          refuse: (asked, handle) => sheetsRefusal(asked, handle, who),
          label: `connector ${connector.id} for ${request.botId}`,
        };
        const out: ConnectorCredential = { oauth: { accessToken: mint(accessToken, destination), expiresAt } };
        return JSON.stringify(out);
      }
      if (connector?.kind === 'quickbooks') {
        const token = ConnectorCredential.safeParse(safeJson(value));
        if (!token.success || token.data.oauth === undefined) return null;
        const { accessToken, expiresAt, company } = token.data.oauth;
        const who = { connectorId: connector.id, botId: request.botId, settings: deps.settings, company: () => deps.quickbooksCompany(connector.id, accessToken) };
        const destination: BrokerDestination = {
          // One of the two: a sign-in for the test company is never sent to the address of real books, or the other way round.
          origins: compact([QUICKBOOKS_ORIGINS[connector.books], originOf(deps.hostOverrides.quickbooksApiBase)]),
          readOnly: true,
          refuse: (asked, handle) => quickbooksRefusal(asked, handle, who),
          label: `connector ${connector.id} for ${request.botId}`,
        };
        const out: ConnectorCredential = { oauth: { accessToken: mint(accessToken, destination), expiresAt, ...(company !== undefined ? { company } : {}) } };
        return JSON.stringify(out);
      }
      // A database speaks its own protocol and a tunnelled service is reached through SSH in the host: neither can go through here.
      if (connector === undefined || connector.kind !== 'http-api' || connector.tunnel !== undefined) return null;
      const origin = originOf(connector.baseUrl);
      const parsed = ConnectorCredential.safeParse(safeJson(value));
      if (origin === null || !parsed.success) return null;
      // Over plain http a connection is for the owner's own network only, as the host's checks have it too.
      const destination: BrokerDestination = { origins: [origin], ownNetwork: true, label: `connector ${connector.id}` };
      const credential = parsed.data;
      // Each secret field gets a handle of its own; what is not secret (a user name, an expiry time) stays as it is.
      const out: ConnectorCredential = {
        ...(credential.apiKey !== undefined ? { apiKey: mint(credential.apiKey, destination) } : {}),
        ...(credential.bearer !== undefined ? { bearer: mint(credential.bearer, destination) } : {}),
        ...(credential.basic !== undefined ? { basic: { username: credential.basic.username, password: mint(credential.basic.password, destination) } } : {}),
        ...(credential.oauth !== undefined ? { oauth: { accessToken: mint(credential.oauth.accessToken, destination), expiresAt: credential.oauth.expiresAt } } : {}),
      };
      return JSON.stringify(out);
    }
    if (request.scope === 'mailbox') {
      const mailbox = settings.mail.mailboxes.find((entry) => entry.id === request.mailboxId);
      const parsed = MailboxCredential.safeParse(safeJson(value));
      if (mailbox !== undefined && mailbox.provider === 'imap' && isDavUse(request.use)) {
        const destination = davDestination(mailbox, request.use);
        if (destination === null || !parsed.success || parsed.data.kind !== 'password') return null;
        const out: MailboxCredential = { kind: 'password', username: parsed.data.username, password: mint(parsed.data.password, destination) };
        return JSON.stringify(out);
      }
      // The mail's own password is for IMAP and SMTP, which are not http: nothing to carry it in.
      if (mailbox === undefined || mailbox.provider === 'imap' || !parsed.success || parsed.data.kind !== 'oauth') return null;
      const stands = deps.hostOverrides.mailApiBases;
      const extra = mailbox.provider === 'gmail' ? [originOf(stands?.gmail), originOf(stands?.googleCalendar)] : [originOf(stands?.graph)];
      const destination: BrokerDestination = { origins: compact([...MAIL_API_ORIGINS[mailbox.provider], ...extra]), label: `mailbox ${mailbox.id}` };
      const out: MailboxCredential = { kind: 'oauth', accessToken: mint(parsed.data.accessToken, destination), expiresAt: parsed.data.expiresAt };
      return JSON.stringify(out);
    }
    const destination = destinationFor(request, settings);
    if (destination === null || destination.origins.length === 0) return null;
    return mint(value, destination);
  };

  const audit = (origin: string, about: string): void => {
    deps.audit
      .append({ kind: 'broker', action: 'fetch', status: 'refused', resource: origin.slice(0, 300), detail: `refused destination; ${about}`.slice(0, 300) })
      .catch((err: unknown) => deps.log('could not record a refused request', err));
  };

  interface Prepared {
    url: URL;
    headers: Record<string, string>;
    secrets: string[];
    labels: string[];
    ownNetwork: boolean;
  }

  /** Checks every handle in the request and puts the secrets in. Throws a Refusal; sends nothing. */
  const prepare = (request: BrokerFetchRequest): Prepared => {
    let target: URL;
    try {
      target = new URL(request.url);
    } catch {
      throw new Refusal('refused-destination', BAD_ADDRESS);
    }
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username !== '' || target.password !== '') throw new Refusal('refused-destination', BAD_ADDRESS);
    const origin = target.origin;
    prune();

    const used = new Map<string, Handle>();
    const check = (text: string, header?: string): void => {
      for (const found of text.match(HANDLE_IN_TEXT) ?? []) {
        const entry = handles.get(found);
        // Unknown, expired or revoked: all the same from here, and all refused.
        if (entry === undefined) throw new Refusal('refused-destination', REFUSED_DESTINATION, 'a handle that is not valid (expired, revoked or made up)');
        if (!entry.origins.has(origin) && !isUnder(target, entry.hostsUnder)) throw new Refusal('refused-destination', REFUSED_DESTINATION, entry.label);
        if ((entry.readOnlyEverywhere || entry.readOnly.has(origin)) && !READING.has(request.method)) throw new Refusal('refused-destination', REFUSED_DESTINATION, `${entry.label} (read-only address)`);
        if (entry.dav !== undefined) {
          // In the address it would become the name of a file others can see.
          if (header !== 'authorization') throw new Refusal('refused-destination', REFUSED_DESTINATION, `${entry.label} (not in a sign-in)`);
          if (!davAllows(entry.dav, request.method, target, request.body)) throw new Refusal('refused-destination', REFUSED_DESTINATION, `${entry.label} (another place on the same server)`);
        }
        used.set(found, entry);
      }
    };

    // The address: a handle may stand in the path or the query, never in the host.
    const raw = request.url;
    const hashAt = raw.indexOf('#');
    const withoutHash = hashAt === -1 ? raw : raw.slice(0, hashAt);
    const schemeEnd = withoutHash.indexOf('://') + 3;
    const pathAt = withoutHash.indexOf('/', schemeEnd);
    const queryAt = withoutHash.indexOf('?', schemeEnd);
    const restAt = pathAt === -1 ? queryAt : queryAt === -1 ? pathAt : Math.min(pathAt, queryAt);
    const authority = restAt === -1 ? withoutHash : withoutHash.slice(0, restAt);
    const rest = restAt === -1 ? '' : withoutHash.slice(restAt);
    if (authority.match(HANDLE_IN_TEXT) !== null) throw new Refusal('refused-destination', BAD_ADDRESS);
    const restQueryAt = rest.indexOf('?');
    let path = restQueryAt === -1 ? rest : rest.slice(0, restQueryAt);
    let query = restQueryAt === -1 ? '' : rest.slice(restQueryAt);
    check(path);
    check(query);

    const decodedBasic = new Map<string, string>();
    for (const [name, value] of Object.entries(request.headers)) {
      // eslint-disable-next-line no-control-regex -- a line break in a header would start another header
      if (/[\u0000\r\n]/.test(value) || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) throw new Refusal('refused-destination', BAD_ADDRESS);
      check(value, name.toLowerCase());
      // "Basic" carries the user name and password in base64: a handle is looked for inside it.
      const basic = name.toLowerCase() === 'authorization' ? BASIC.exec(value)?.[1] : undefined;
      const inner = basic !== undefined ? base64Text(basic) : null;
      if (inner !== null) {
        check(inner, 'authorization');
        decodedBasic.set(name, inner);
      }
    }
    if (used.size === 0) throw new Refusal('no-handle', NO_HANDLE);
    for (const [handle, entry] of used) {
      const why = entry.refuse?.(request, handle) ?? null;
      if (why !== null) throw new Refusal('refused-destination', REFUSED_REQUEST, `${entry.label}: ${why}`);
    }

    const secrets: string[] = [];
    const labels = [...new Set([...used.values()].map((entry) => entry.label))];
    const signer = [...used.entries()].find(([, entry]) => entry.sign !== undefined);
    const plain = [...used.entries()].filter(([, entry]) => entry.sign === undefined);

    const putIn = (text: string, encode: (secret: string) => string): string => {
      let out = text;
      for (const [handle, entry] of plain) out = out.split(handle).join(encode(entry.secret));
      return out;
    };
    const headers: Record<string, string> = {};
    const reading = [...used.values()].some((entry) => entry.readOnlyEverywhere || entry.readOnly.has(origin));
    const toDav = [...used.values()].some((entry) => entry.dav !== undefined);
    for (const [name, value] of Object.entries(request.headers)) {
      const lower = name.toLowerCase();
      if (NOT_FORWARDED.has(lower) || (reading && OTHER_METHOD.has(lower)) || (toDav && !DAV_HEADERS.has(lower))) continue;
      const inner = decodedBasic.get(name);
      let next: string;
      if (inner !== undefined && (inner.match(HANDLE_IN_TEXT) ?? []).length > 0) {
        next = `Basic ${Buffer.from(putIn(inner, (secret) => secret), 'utf8').toString('base64')}`;
        // The blob itself is what a careless server would repeat.
        secrets.push(next.slice('Basic '.length));
      } else {
        next = putIn(value, (secret) => secret);
      }
      // eslint-disable-next-line no-control-regex -- a secret with a line break in it would start another header
      if (/[\u0000\r\n]/.test(next)) throw new Refusal('unavailable', 'That request was not sent: the saved sign-in details cannot be put in a request.');
      headers[lower] = next;
    }
    path = putIn(path, encodeForPath);
    query = putIn(query, encodeURIComponent);
    for (const [, entry] of plain) secrets.push(...formsOf(entry.secret));

    let url: URL;
    try {
      url = new URL(`${authority}${path === '' ? '/' : path}${query}`);
    } catch {
      throw new Refusal('refused-destination', BAD_ADDRESS);
    }
    // Putting a secret in can never move the request: the origin is the one that was checked.
    if (url.origin !== origin) throw new Refusal('refused-destination', BAD_ADDRESS);

    if (signer !== undefined) {
      const [handle, entry] = signer;
      // A signing key is never sent: its handle may only stand where the signature will go.
      const elsewhere = Object.entries(headers).some(([name, value]) => name !== 'authorization' && value.includes(handle)) || `${path}${query}`.includes(handle);
      const pair = parseAwsKeyPair(entry.secret);
      if (elsewhere || pair === null) throw new Refusal('unavailable', 'That request was not sent: the saved Amazon keys could not be used to sign it. Enter them again as ACCESS_KEY_ID:SECRET_ACCESS_KEY.');
      delete headers['authorization'];
      for (const name of ['x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256']) delete headers[name];
      const body = request.body ?? new Uint8Array(0);
      const signedOver: Record<string, string> = {};
      if (headers['content-type'] !== undefined) signedOver['content-type'] = headers['content-type'];
      Object.assign(
        headers,
        signAwsRequest({
          method: request.method,
          url: url.href,
          headers: signedOver,
          body,
          region: entry.aws?.region ?? awsRegionOf(url.href),
          service: entry.aws?.service ?? 'bedrock',
          accessKeyId: pair.accessKeyId,
          secretAccessKey: pair.secretAccessKey,
          ...(pair.sessionToken !== undefined ? { sessionToken: pair.sessionToken } : {}),
          now: deps.now(),
        }),
      );
      secrets.push(...formsOf(pair.secretAccessKey), ...(pair.sessionToken !== undefined ? formsOf(pair.sessionToken) : []), ...formsOf(entry.secret));
    }
    return { url, headers, secrets: [...new Set(secrets)], labels, ownNetwork: [...used.values()].some((entry) => entry.ownNetwork) };
  };

  /**
   * Where a request over plain http goes. The name is resolved here, once, every address it has is checked, and the
   * connection is then made to those addresses and to nothing else: looked up a second time by the connection
   * itself, a name could answer with another machine, and that one would be sent the secret in the clear. The
   * address the host found is not taken for this: with no certificate to show, whatever the host named would do.
   */
  const resolveInTheClear = async (prepared: Prepared): Promise<string[]> => {
    const host = bareHost(prepared.url);
    const literal = parseIpLiteral(host) !== null;
    let found = literal ? [host] : (await (deps.lookup ?? ((name) => dnsLookup(name, { all: true, verbatim: true })))(host)).map((entry) => entry.address);
    // Not used, so nothing is sent there, and they say nothing against the others.
    if (found.some((address) => isLocalNetworkAddress(address))) found = found.filter((address) => !besideItsOwn(address));
    // Every address that is left, not only the first: the connection may go to any of them.
    const elsewhere = found.find((address) => !mayGoInTheClear(host, address, prepared.ownNetwork));
    if (elsewhere !== undefined) throw new Refusal('refused-destination', LEADS_ELSEWHERE, `${prepared.labels.join(', ')}; without encryption, and the address leads to ${elsewhere}`);
    if (found.length === 0) throw Object.assign(new Error('no address'), { code: 'ENOTFOUND' });
    return found;
  };

  /** The connection's own end: a name, the port and, where they are known already, the only addresses it may use. */
  interface Route {
    hostname: string;
    port: number;
    pinned?: readonly string[];
    /** What is left of the time the far side has to start answering. */
    headTimeout: number;
  }

  /** Finds out where the request goes. Throws a Refusal where it may not go, and anything else where the name leads nowhere. */
  const routeOf = async (request: BrokerFetchRequest, prepared: Prepared, signal: AbortSignal): Promise<Route> => {
    const { url } = prepared;
    const tls = url.protocol === 'https:';
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const port = url.port !== '' ? Number.parseInt(url.port, 10) : tls ? 443 : 80;
    const headTimeout = request.timeoutMs ?? DEFAULT_HEAD_TIMEOUT_MS;
    // Test builds only: the same stand-in addresses the host's own checks use for a made-up public name.
    const stand = deps.hostOverrides.ssrfTestHosts !== undefined && Object.hasOwn(deps.hostOverrides.ssrfTestHosts, hostname) ? deps.hostOverrides.ssrfTestHosts[hostname] : undefined;
    const standMatch = stand === undefined ? null : /^127\.0\.0\.1:(\d{1,5})$/.exec(stand);
    if (standMatch !== null) return { hostname, port: Number.parseInt(standMatch[1] ?? '', 10), pinned: ['127.0.0.1'], headTimeout };
    if (tls) {
      // Only for https: there the certificate still has to be the name's own, so an address
      // the host made up reaches nobody who could read the secret.
      const checked = request.pinnedAddress;
      return { hostname, port, ...(checked !== undefined && IP_LITERAL.test(checked) ? { pinned: [checked] } : {}), headTimeout };
    }

    // Looking the name up counts towards the time the caller gave, and stops when the caller does.
    const began = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const pinned = await Promise.race([
        resolveInTheClear(prepared),
        new Promise<never>((_resolve, reject) => {
          const stopped = (): void => reject(new Refusal('aborted', 'The request was stopped.'));
          if (signal.aborted) return stopped();
          onAbort = stopped;
          signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => reject(new Refusal('timeout', 'The other side did not answer in time.')), headTimeout);
        }),
      ]);
      return { hostname, port, pinned, headTimeout: Math.max(1, headTimeout - (performance.now() - began)) };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }
  };

  const send = (request: BrokerFetchRequest, prepared: Prepared, route: Route, sink: BrokerSink, signal: AbortSignal): Promise<void> =>
    new Promise<void>((resolve) => {
      const { url, secrets } = prepared;
      const { hostname, port, pinned, headTimeout } = route;
      const tls = url.protocol === 'https:';
      const body = request.body;
      let settled = false;
      let headSent = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        fn();
        resolve();
      };
      const fail = (kind: BrokerErrorKind, message: string): void => {
        finish(() => {
          if (headSent) sink.end(kind);
          else sink.head({ ok: false, error: kind, message });
        });
        outgoing.destroy();
      };

      const outgoing = (tls ? https : http).request({
        method: request.method,
        // The name stays the name (Host header, certificate check); the address comes from the pinned lookup.
        hostname,
        port,
        path: `${url.pathname}${url.search}`,
        headers: {
          ...prepared.headers,
          host: url.host,
          // Uncompressed, so a repeated secret can be found in the answer.
          'accept-encoding': 'identity',
          ...(body !== undefined ? { 'content-length': String(body.byteLength) } : {}),
        },
        // A fresh connection per request: nothing is shared with any other request of the app.
        agent: false,
        ...(pinned !== undefined ? { lookup: pinnedLookup(pinned) } : {}),
        ...(tls && deps.testCa !== undefined ? { ca: deps.testCa } : {}),
      });
      // Listened to from the first moment: ending the request below raises an error of its own.
      outgoing.on('error', (err) => {
        const code = codeWord(err);
        fail('network', noConnection(code));
      });
      const onAbort = (): void => fail('aborted', 'The request was stopped.');
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => fail('timeout', 'The other side did not answer in time.'), headTimeout);
      outgoing.on('response', (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        if (timer !== undefined) clearTimeout(timer);
        const idle = Math.max(headTimeout, MIN_IDLE_TIMEOUT_MS);
        const touch = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          timer = setTimeout(() => fail('timeout', 'The answer stopped arriving.'), idle);
        };
        touch();

        const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
        // "identity" was asked for. A server that compresses anyway is decoded here, so the search for the secret sees the text.
        const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : null;
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          const lower = name.toLowerCase();
          if (decoder !== null && (lower === 'content-encoding' || lower === 'content-length')) continue;
          if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') continue;
          // A header that repeats the secret (a redirect that carries the key along, an echo) loses it.
          headers[lower] = scrubText(Array.isArray(value) ? value.join(', ') : value, secrets);
        }
        // A redirect goes back as it is, with where it points. Whether to follow it, and with what, is the caller's
        // decision, hop by hop: following it here would carry the credential wherever the far side says.
        headSent = true;
        sink.head({ ok: true, status: res.statusCode ?? 0, statusText: (res.statusMessage ?? '').slice(0, 200), headers });

        const scrubber = createSecretScrubber(secrets);
        const stream: Readable = decoder === null ? res : res.pipe(decoder);
        stream.on('data', (chunk: Buffer) => {
          if (settled) return;
          touch();
          const clean = scrubber.push(chunk);
          if (clean.length > 0) sink.chunk(new Uint8Array(clean));
        });
        stream.on('end', () =>
          finish(() => {
            const rest = scrubber.end();
            if (rest.length > 0) sink.chunk(new Uint8Array(rest));
            sink.end();
          }),
        );
        const broke = (): void => fail('network', 'The connection was lost.');
        stream.on('error', broke);
        res.on('error', broke);
        res.on('aborted', broke);
      });
      outgoing.end(body !== undefined ? Buffer.from(body.buffer, body.byteOffset, body.byteLength) : undefined);
    });

  return {
    mint,
    wrap,
    async fetch(request, sink, signal) {
      counters.requests += 1;
      let prepared: Prepared;
      try {
        prepared = prepare(request);
      } catch (err) {
        counters.refused += 1;
        if (err instanceof Refusal) {
          if (err.about !== undefined) audit(originOf(request.url) ?? 'an unreadable address', err.about);
          sink.head({ ok: false, error: err.kind, message: err.message });
          return;
        }
        // Only the name: a fault this close to a secret says nothing else.
        deps.log('a brokered request could not be prepared', err instanceof Error ? err.name : typeof err);
        sink.head({ ok: false, error: 'unavailable', message: 'The request could not be made.' });
        return;
      }
      let route: Route;
      try {
        route = await routeOf(request, prepared, signal);
      } catch (err) {
        if (err instanceof Refusal) {
          if (err.about !== undefined) {
            counters.refused += 1;
            audit(prepared.url.origin, err.about);
          }
          sink.head({ ok: false, error: err.kind, message: err.message });
          return;
        }
        sink.head({ ok: false, error: 'network', message: noConnection(codeWord(err)) });
        return;
      }
      await send(request, prepared, route, sink, signal);
    },
    rawReleaseAllowed(request, settings) {
      const scope = rawScopeOf(request, settings);
      const kind = KIND_OF_SCOPE[scope];
      const allowed = scope !== 'mailbox-dav' && (kind === undefined || !enforced(kind));
      if (allowed) rawReleases[scope] = (rawReleases[scope] ?? 0) + 1;
      return allowed;
    },
    revoke(handle) {
      handles.delete(handle);
    },
    revokeAll() {
      handles.clear();
    },
    stats() {
      prune();
      return { handles: handles.size, requests: counters.requests, refused: counters.refused, rawReleases: { ...rawReleases } };
    },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
