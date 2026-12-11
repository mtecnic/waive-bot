/**
 * An IMAP4rev1 client: just the commands the mailbox connector needs, sent
 * one at a time, and IDLE (RFC 2177) for a connection that only waits for
 * news.
 *
 * Two rules shape this file:
 *  - Nothing secret is written until the connection is encrypted and the
 *    certificate has passed its check. Capabilities heard before TLS are
 *    used only to see whether STARTTLS is offered, then thrown away: an
 *    attacker on the path can write anything into a plaintext greeting.
 *  - A server that says "not now" (NO [THROTTLED], [UNAVAILABLE], [INUSE],
 *    or a dropped connection) raises an error of its own kind. It is never
 *    turned into an empty result, because "no messages" and "could not look"
 *    lead a bot to opposite conclusions.
 */
import type { MailboxCredential, MailTrustNote } from '../../../shared/mail';
import { MailConnectorError, saysPasswordSignInOff } from '../types';
import type { MailConnectorErrorKind } from '../types';
import { MailTransport } from '../net/transport';
import type { MailEndpointTarget, MailNetOptions } from '../net/transport';
import { decodeMailboxName } from './folders';
import type { ImapFolder } from './folders';
import { atomOf, isStatusLine, listOf, numberOf, parseImapResponse, parseInternalDate, sequenceSet, stringOf } from './parser';
import type { ImapNode, ImapResponse, WirePart } from './parser';

type Segment = string | { literal: Buffer };

interface RunOptions {
  /** The command carries a password or token: it may only go out encrypted. */
  secret?: boolean;
  /** What to answer when the server asks for more (SASL). Returning null cancels the exchange. */
  onContinuation?: (text: string) => string | null;
  timeoutMs?: number;
  /** How a NO is reported when the server gives no response code. */
  context?: 'auth' | 'command';
}

interface RunResult {
  untagged: ImapResponse[];
  final: ImapResponse;
}

export interface SelectedMailbox {
  name: string;
  uidValidity: number;
  uidNext: number | undefined;
  exists: number;
  /** Flags that can be stored for good, lower case. "\\*" means new keywords may be created. */
  permanentFlags: string[];
  readOnly: boolean;
}

export interface FetchedMessage {
  uid: number;
  flags: string[] | undefined;
  internalDate: string | undefined;
  size: number | undefined;
  /** BODY[] when asked for. */
  body: Buffer | undefined;
  /** BODY[HEADER] when asked for. */
  header: Buffer | undefined;
}

const MAX_LITERALS_PER_RESPONSE = 4096;
const UID_CHUNK = 500;

/** Response codes that mean "the server cannot serve this right now" (RFC 5530, plus the THROTTLED that large providers send). */
const CODE_KINDS: Readonly<Record<string, MailConnectorErrorKind>> = {
  THROTTLED: 'rate-limit',
  LIMIT: 'rate-limit',
  OVERQUOTA: 'unavailable',
  UNAVAILABLE: 'unavailable',
  INUSE: 'unavailable',
  SERVERBUG: 'unavailable',
  CONTACTADMIN: 'unavailable',
  CORRUPTION: 'unavailable',
  EXPUNGEISSUED: 'unavailable',
  AUTHENTICATIONFAILED: 'auth',
  AUTHORIZATIONFAILED: 'auth',
  EXPIRED: 'auth',
  NONEXISTENT: 'not-found',
  TRYCREATE: 'not-found',
};

const PLAIN_WORDS: Readonly<Record<MailConnectorErrorKind, string>> = {
  auth: 'The mail server did not accept the sign-in details.',
  'needs-sign-in': 'The mail server asks you to sign in again.',
  'rate-limit': 'The mail server is asking this app to slow down. It will be tried again later.',
  unavailable: 'The mail server cannot be used right now. It will be tried again later.',
  'not-found': 'The mail server could not find that folder or message.',
  tls: 'A secure connection to the mail server could not be set up.',
  'plaintext-refused': 'The mail server did not offer an encrypted connection, so nothing was sent.',
  protocol: 'The mail server refused the request.',
  timeout: 'The mail server did not answer in time.',
};

/** Atoms that can go on the wire as they are. */
const ATOM_SAFE = /^[A-Za-z0-9!#$&'+,\-./:;<=>?@^_`|~]+$/;

/** A string argument in the cheapest form that carries it exactly. */
export function imapString(value: string, preferQuoted = false): Segment {
  if (value !== '' && !preferQuoted && ATOM_SAFE.test(value) && value.toUpperCase() !== 'NIL') return value;
  // Quotes, backslashes, line breaks and anything outside ASCII go as a literal: counted bytes cannot be misread.
  if (/^[\x20\x21\x23-\x5b\x5d-\x7e]*$/.test(value) && value.length <= 512) return `"${value}"`;
  return { literal: Buffer.from(value, 'utf8') };
}

function saslPlain(username: string, password: string): string {
  return Buffer.from(`\0${username}\0${password}`, 'utf8').toString('base64');
}

function saslXoauth2(username: string, token: string): string {
  return Buffer.from(`user=${username}\x01auth=Bearer ${token}\x01\x01`, 'utf8').toString('base64');
}

export class ImapClient {
  capabilities = new Set<string>();
  selected: SelectedMailbox | undefined;
  private tagCounter = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private lastBye: ImapResponse | undefined;
  private loggedOut = false;

  private constructor(private readonly transport: MailTransport) {}

  /** Connects, makes the connection private, checks the certificate, and only then signs in. */
  static async open(target: MailEndpointTarget, credential: MailboxCredential, usernameForToken: string, net: MailNetOptions | undefined, signal: AbortSignal): Promise<ImapClient> {
    const transport = await MailTransport.connect(target, net, signal);
    const client = new ImapClient(transport);
    try {
      await client.handshake(target);
      await client.authenticate(credential, usernameForToken);
      return client;
    } catch (err) {
      transport.destroy();
      throw err;
    }
  }

  /** Why the connection's certificate was trusted, when that is worth telling the owner. */
  get trust(): MailTrustNote | undefined {
    return this.transport.trust;
  }

  get closed(): boolean {
    return this.loggedOut || this.transport.closed;
  }

  bind(signal: AbortSignal): void {
    this.transport.bind(signal);
  }

  unbind(): void {
    this.transport.unbind();
  }

  destroy(): void {
    this.loggedOut = true;
    this.transport.destroy();
  }

  has(capability: string): boolean {
    return this.capabilities.has(capability.toUpperCase());
  }

  // -------------------------------------------------------------------------
  // Session
  // -------------------------------------------------------------------------

  private async handshake(target: MailEndpointTarget): Promise<void> {
    const greeting = await this.readResponse(this.transport.options.greetingTimeoutMs);
    if (greeting.tag !== '*' || greeting.status === undefined || greeting.status === 'NO' || greeting.status === 'BAD') {
      throw new MailConnectorError('protocol', `${target.host} did not answer like a mail server.`);
    }
    if (greeting.status === 'BYE') throw this.failure(greeting, 'command', 'unavailable');
    if (!this.transport.secure) {
      // Whatever the plaintext greeting claims, it is only asked one question: is STARTTLS on offer?
      const offered = await this.askCapabilities();
      if (greeting.status === 'PREAUTH' || !offered.has('STARTTLS')) {
        throw new MailConnectorError('plaintext-refused', `The mail server ${target.host} did not offer an encrypted connection on port ${target.port}, so nothing was sent.`);
      }
      const { final } = await this.run(['STARTTLS'], { context: 'command' }, true);
      if (final.status !== 'OK') {
        throw new MailConnectorError('plaintext-refused', `The mail server ${target.host} would not switch to an encrypted connection, so nothing was sent.`);
      }
      await this.transport.startTls();
    }
    this.preauthenticated = greeting.status === 'PREAUTH';
    this.capabilities = await this.askCapabilities();
  }

  private preauthenticated = false;

  private async askCapabilities(): Promise<Set<string>> {
    const { untagged, final } = await this.run(['CAPABILITY'], {}, true);
    if (final.status !== 'OK') throw this.failure(final, 'command');
    const caps = new Set<string>();
    for (const response of untagged) {
      if (atomOf(response.nodes[0])?.toUpperCase() !== 'CAPABILITY') continue;
      for (const node of response.nodes.slice(1)) {
        const name = atomOf(node);
        if (name !== undefined) caps.add(name.toUpperCase());
      }
    }
    return caps;
  }

  private async authenticate(credential: MailboxCredential, usernameForToken: string): Promise<void> {
    if (this.preauthenticated) return;
    if (!this.transport.secure) throw new MailConnectorError('plaintext-refused', 'The connection is not encrypted, so nothing was sent.');
    let result: RunResult;
    if (credential.kind === 'oauth') {
      if (!this.has('AUTH=XOAUTH2')) throw new MailConnectorError('auth', 'This mail server does not accept sign-in through your mail provider. Use an app password instead.');
      const payload = saslXoauth2(usernameForToken, credential.accessToken);
      result = await this.sasl('XOAUTH2', payload);
      if (result.final.status !== 'OK') {
        // A refused token is not a wrong password: the fix is signing in again, unless the server is just busy.
        const busy = this.failure(result.final, 'auth');
        throw busy.kind === 'rate-limit' || busy.kind === 'unavailable' ? busy : new MailConnectorError('needs-sign-in', PLAIN_WORDS['needs-sign-in']);
      }
    } else if (this.has('AUTH=PLAIN')) {
      result = await this.sasl('PLAIN', saslPlain(credential.username, credential.password));
      if (result.final.status !== 'OK') throw this.failure(result.final, 'auth');
    } else if (!this.has('LOGINDISABLED')) {
      result = await this.run(['LOGIN', imapString(credential.username, true), imapString(credential.password, true)], { secret: true, context: 'auth' });
      if (result.final.status !== 'OK') throw this.failure(result.final, 'auth');
    } else {
      throw new MailConnectorError('auth', 'This mail server offers no way of signing in with a password that this app supports.');
    }
    // What a server offers can change once it knows who is asking.
    const fresh = result.final.code === 'CAPABILITY' ? new Set((result.final.codeArgs ?? '').split(' ').filter((c) => c !== '').map((c) => c.toUpperCase())) : null;
    this.capabilities = fresh !== null && fresh.size > 0 ? fresh : await this.askCapabilities();
  }

  private sasl(mechanism: string, payload: string): Promise<RunResult> {
    let sent = false;
    const onContinuation = (): string | null => {
      // A second request for more is the server describing a failure (XOAUTH2 does this); an empty line lets it finish.
      if (sent) return '';
      sent = true;
      return payload;
    };
    if (this.has('SASL-IR')) {
      sent = true;
      return this.run(['AUTHENTICATE', mechanism, payload], { secret: true, onContinuation, context: 'auth' });
    }
    return this.run(['AUTHENTICATE', mechanism], { secret: true, onContinuation, context: 'auth' });
  }

  async noop(): Promise<void> {
    const { final } = await this.run(['NOOP']);
    if (final.status !== 'OK') throw this.failure(final, 'command');
  }

  /**
   * One round of IDLE (RFC 2177) on the selected folder: asks the server to speak up when something
   * arrives, calls `onNew` each time the folder's message count changes, and ends the round politely
   * with DONE after `refreshMs`. Resolves when the server confirmed the end; the caller starts the next
   * round. Servers drop a wait left standing for half an hour, so one round is always shorter than that.
   *
   * Rejects when the server refuses, says goodbye or goes quiet. Stopping from outside is done by
   * dropping the connection (the transport's bound signal), which rejects this too.
   */
  idle(refreshMs: number, onNew: () => void): Promise<void> {
    const next = this.queue.then(
      () => this.idleNow(refreshMs, onNew),
      () => this.idleNow(refreshMs, onNew),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async idleNow(refreshMs: number, onNew: () => void): Promise<void> {
    // The same rule as every other command: nothing but CAPABILITY and STARTTLS crosses an open wire.
    if (!this.transport.secure) throw new MailConnectorError('plaintext-refused', 'The connection is not encrypted, so nothing was sent.');
    this.tagCounter += 1;
    const tag = `W${this.tagCounter}`;
    const commandMs = this.transport.options.commandTimeoutMs;
    let idling = false;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.transport.write(`${tag} IDLE\r\n`);
      for (;;) {
        // While waiting, silence is normal up to the refresh; after DONE the answer is due like any other.
        const response = await this.readResponse(idling ? refreshMs + commandMs : commandMs);
        if (response.tag === '+') {
          if (!idling) {
            idling = true;
            refresh = setTimeout(() => void this.transport.write('DONE\r\n').catch(() => undefined), refreshMs);
          }
          continue;
        }
        if (response.tag === '*') {
          const word = atomOf(response.nodes[1])?.toUpperCase();
          if (response.status === 'BYE') this.lastBye = response;
          else if (word === 'EXISTS') {
            const count = numberOf(response.nodes[0]);
            const known = this.selected?.exists;
            if (this.selected !== undefined && count !== undefined) this.selected.exists = count;
            // Some servers repeat the count as a keep-alive; only a different count is news.
            if (count !== undefined && count !== known) onNew();
          } else if (word === 'EXPUNGE' && this.selected !== undefined && this.selected.exists > 0) {
            this.selected.exists -= 1;
          }
          continue;
        }
        if (response.tag === tag) {
          if (response.status !== 'OK') throw this.failure(response, 'command');
          return;
        }
        this.transport.destroy();
        throw new MailConnectorError('protocol', 'The mail server sent a reply this app could not read.');
      }
    } catch (err) {
      throw this.sharpen(err);
    } finally {
      clearTimeout(refresh);
    }
  }

  /** Says goodbye and closes. Never throws: a connection that will not close politely is simply dropped. */
  async logout(): Promise<void> {
    if (this.loggedOut) return;
    this.loggedOut = true;
    try {
      if (!this.transport.closed) await this.run(['LOGOUT'], { timeoutMs: 3000 });
    } catch {
      // Nothing to do: the connection is going away either way.
    }
    this.transport.destroy();
  }

  // -------------------------------------------------------------------------
  // Folders
  // -------------------------------------------------------------------------

  async list(): Promise<ImapFolder[]> {
    const command: Segment[] = this.has('LIST-EXTENDED') && this.has('SPECIAL-USE') ? ['LIST', '""', '"*"', 'RETURN', '(SPECIAL-USE)'] : ['LIST', '""', '"*"'];
    const { untagged, final } = await this.run(command);
    if (final.status !== 'OK') throw this.failure(final, 'command');
    const folders: ImapFolder[] = [];
    for (const response of untagged) {
      if (atomOf(response.nodes[0])?.toUpperCase() !== 'LIST') continue;
      const attributes = (listOf(response.nodes[1]) ?? []).map((node) => (atomOf(node) ?? '').toLowerCase()).filter((a) => a !== '');
      const delimiter = stringOf(response.nodes[2]) ?? null;
      const name = stringOf(response.nodes[3]);
      if (name === undefined || name === '') continue;
      folders.push({ name, display: decodeMailboxName(name), delimiter, attributes });
    }
    return folders;
  }

  async select(name: string): Promise<SelectedMailbox> {
    this.selected = undefined;
    const { untagged, final } = await this.run(['SELECT', imapString(name)]);
    if (final.status !== 'OK') throw this.failure(final, 'command', final.code === undefined ? 'not-found' : undefined);
    let uidValidity: number | undefined;
    let uidNext: number | undefined;
    let exists = 0;
    let permanentFlags: string[] = [];
    for (const response of untagged) {
      if (response.status === 'OK') {
        if (response.code === 'UIDVALIDITY') uidValidity = Number(response.codeArgs);
        else if (response.code === 'UIDNEXT') uidNext = Number(response.codeArgs);
        else if (response.code === 'PERMANENTFLAGS') {
          permanentFlags = (response.codeArgs ?? '')
            .replace(/[()]/g, ' ')
            .split(' ')
            .filter((flag) => flag !== '')
            .map((flag) => flag.toLowerCase());
        }
      } else if (atomOf(response.nodes[1])?.toUpperCase() === 'EXISTS') {
        exists = numberOf(response.nodes[0]) ?? 0;
      }
    }
    if (uidValidity === undefined || !Number.isInteger(uidValidity) || uidValidity <= 0) {
      throw new MailConnectorError('protocol', 'The mail server did not say which version of the folder it has, so messages cannot be told apart safely.');
    }
    this.selected = {
      name,
      uidValidity,
      uidNext: uidNext !== undefined && Number.isInteger(uidNext) && uidNext > 0 ? uidNext : undefined,
      exists,
      permanentFlags,
      readOnly: final.code === 'READ-ONLY',
    };
    return this.selected;
  }

  // -------------------------------------------------------------------------
  // Messages (always by UID, in the selected folder)
  // -------------------------------------------------------------------------

  /** UIDs matching the criteria, ascending. A refusal throws; it is never an empty list. */
  async uidSearch(criteria: readonly Segment[]): Promise<number[]> {
    const { untagged, final } = await this.run(['UID', 'SEARCH', ...criteria]);
    if (final.status !== 'OK') throw this.failure(final, 'command');
    const uids: number[] = [];
    for (const response of untagged) {
      if (atomOf(response.nodes[0])?.toUpperCase() !== 'SEARCH') continue;
      for (const node of response.nodes.slice(1)) {
        const uid = numberOf(node);
        if (uid !== undefined && uid > 0) uids.push(uid);
      }
    }
    return [...new Set(uids)].sort((a, b) => a - b);
  }

  /** Flags, arrival time and size for many messages, asked for in pages so that no single command or reply grows without bound. */
  async uidFetchMeta(uids: readonly number[]): Promise<Map<number, FetchedMessage>> {
    const out = new Map<number, FetchedMessage>();
    for (let i = 0; i < uids.length; i += UID_CHUNK) {
      const chunk = uids.slice(i, i + UID_CHUNK);
      for (const message of await this.uidFetch(sequenceSet(chunk), '(UID FLAGS INTERNALDATE RFC822.SIZE)')) out.set(message.uid, message);
    }
    return out;
  }

  /** The whole message, or with `headersOnly` just its header block. Null when there is no such UID. */
  async uidFetchBody(uid: number, headersOnly: boolean): Promise<FetchedMessage | null> {
    const items = headersOnly ? '(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER])' : '(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])';
    const found = await this.uidFetch(String(uid), items);
    return found.find((message) => message.uid === uid) ?? null;
  }

  private async uidFetch(set: string, items: string): Promise<FetchedMessage[]> {
    const { untagged, final } = await this.run(['UID', 'FETCH', set, items]);
    if (final.status !== 'OK') throw this.failure(final, 'command');
    const out: FetchedMessage[] = [];
    for (const response of untagged) {
      if (atomOf(response.nodes[1])?.toUpperCase() !== 'FETCH') continue;
      const fields = listOf(response.nodes[2]);
      if (fields === undefined) continue;
      const message: FetchedMessage = { uid: 0, flags: undefined, internalDate: undefined, size: undefined, body: undefined, header: undefined };
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const key = (atomOf(fields[i]) ?? '').toUpperCase();
        const value = fields[i + 1];
        if (key === 'UID') message.uid = numberOf(value) ?? 0;
        else if (key === 'FLAGS') message.flags = (listOf(value) ?? []).map((node) => atomOf(node) ?? '').filter((flag) => flag !== '');
        else if (key === 'INTERNALDATE') message.internalDate = parseInternalDate(stringOf(value) ?? '') ?? undefined;
        else if (key === 'RFC822.SIZE') message.size = numberOf(value);
        else if (key === 'BODY[]') message.body = bytesOf(value);
        else if (key === 'BODY[HEADER]') message.header = bytesOf(value);
      }
      // A FETCH without a UID is the server volunteering a flag change for some other message; it cannot be matched and is skipped.
      if (message.uid > 0) out.push(message);
    }
    return out;
  }

  async uidStore(uids: readonly number[], mode: '+' | '-', flags: readonly string[]): Promise<void> {
    if (uids.length === 0 || flags.length === 0) return;
    for (const flag of flags) {
      if (!/^\\?[A-Za-z0-9$_.-]+$/.test(flag)) throw new MailConnectorError('protocol', 'That label cannot be used on this mail server.');
    }
    const { final } = await this.run(['UID', 'STORE', sequenceSet(uids), `${mode}FLAGS.SILENT`, `(${flags.join(' ')})`]);
    if (final.status !== 'OK') throw this.failure(final, 'command');
  }

  async uidMove(uids: readonly number[], destination: string): Promise<void> {
    const { final } = await this.run(['UID', 'MOVE', sequenceSet(uids), imapString(destination)]);
    if (final.status !== 'OK') throw this.failure(final, 'command');
  }

  async uidCopy(uids: readonly number[], destination: string): Promise<void> {
    const { final } = await this.run(['UID', 'COPY', sequenceSet(uids), imapString(destination)]);
    if (final.status !== 'OK') throw this.failure(final, 'command');
  }

  /** Removes exactly these messages (UIDPLUS). A plain EXPUNGE is never sent: it would also remove messages someone else marked. */
  async uidExpunge(uids: readonly number[]): Promise<void> {
    const { final } = await this.run(['UID', 'EXPUNGE', sequenceSet(uids)]);
    if (final.status !== 'OK') throw this.failure(final, 'command');
  }

  /** Adds a message to a folder. Returns where it landed when the server says (UIDPLUS). */
  async append(folder: string, flags: readonly string[], raw: Uint8Array): Promise<{ uidValidity: number; uid: number } | null> {
    const body = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    const { final } = await this.run(['APPEND', imapString(folder), `(${flags.join(' ')})`, { literal: body }], { timeoutMs: Math.max(this.transport.options.commandTimeoutMs, 120_000) });
    if (final.status !== 'OK') throw this.failure(final, 'command');
    if (final.code === 'APPENDUID') {
      const [validity, uid] = (final.codeArgs ?? '').split(' ').map((part) => Number(part));
      if (validity !== undefined && uid !== undefined && Number.isInteger(validity) && Number.isInteger(uid) && uid > 0) return { uidValidity: validity, uid };
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Wire
  // -------------------------------------------------------------------------

  /** One command at a time: the next is not written until the previous one's tagged reply has been read. */
  private run(segments: readonly Segment[], options: RunOptions = {}, allowPlaintext = false): Promise<RunResult> {
    const next = this.queue.then(
      () => this.runNow(segments, options, allowPlaintext),
      () => this.runNow(segments, options, allowPlaintext),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async runNow(segments: readonly Segment[], options: RunOptions, allowPlaintext: boolean): Promise<RunResult> {
    // Only CAPABILITY and STARTTLS may ever cross an unencrypted connection.
    if (!this.transport.secure && !allowPlaintext) {
      throw new MailConnectorError('plaintext-refused', 'The connection is not encrypted, so nothing was sent.');
    }
    this.tagCounter += 1;
    const tag = `W${this.tagCounter}`;
    const timeoutMs = options.timeoutMs ?? this.transport.options.commandTimeoutMs;
    const send = (data: Buffer | string): Promise<void> => (options.secret === true ? this.transport.writeSecret(data) : this.transport.write(data));
    const untagged: ImapResponse[] = [];

    /** Reads until the tagged reply or a continuation request. */
    const readUntil = async (): Promise<ImapResponse> => {
      for (;;) {
        const response = await this.readResponse(timeoutMs);
        if (response.tag === '*') {
          if (response.status === 'BYE') this.lastBye = response;
          untagged.push(response);
          continue;
        }
        if (response.tag === '+' || response.tag === tag) return response;
        // A reply to a tag that was never sent: the two ends are out of step.
        this.transport.destroy();
        throw new MailConnectorError('protocol', 'The mail server sent a reply this app could not read.');
      }
    };

    try {
      const nonSync = this.transport.secure && (this.capabilities.has('LITERAL+') || this.capabilities.has('LITERAL-'));
      let pending: Buffer[] = [Buffer.from(tag, 'latin1')];
      for (const segment of segments) {
        if (typeof segment === 'string') {
          if (/[\r\n\0]/.test(segment)) throw new MailConnectorError('protocol', 'A request to the mail server held a line break and was not sent.');
          pending.push(Buffer.from(` ${segment}`, 'utf8'));
          continue;
        }
        const size = segment.literal.length;
        const plus = nonSync && (this.capabilities.has('LITERAL+') || size <= 4096);
        pending.push(Buffer.from(` {${size}${plus ? '+' : ''}}\r\n`, 'latin1'));
        if (!plus) {
          await send(Buffer.concat(pending));
          pending = [];
          const reply = await readUntil();
          if (reply.tag !== '+') return { untagged, final: reply };
        }
        pending.push(segment.literal);
      }
      pending.push(Buffer.from('\r\n', 'latin1'));
      await send(Buffer.concat(pending));
      for (;;) {
        const reply = await readUntil();
        if (reply.tag !== '+') return { untagged, final: reply };
        const answer = options.onContinuation?.(reply.text) ?? null;
        // "*" cancels a SASL exchange the client cannot continue.
        await send(`${answer ?? '*'}\r\n`);
      }
    } catch (err) {
      throw this.sharpen(err);
    }
  }

  /** A dropped connection after the server said why it is leaving takes the server's reason. */
  private sharpen(err: unknown): unknown {
    if (err instanceof MailConnectorError && err.kind === 'unavailable' && this.lastBye?.code !== undefined) {
      const kind = CODE_KINDS[this.lastBye.code];
      if (kind === 'rate-limit') return new MailConnectorError('rate-limit', PLAIN_WORDS['rate-limit']);
    }
    return err;
  }

  private async readResponse(timeoutMs: number): Promise<ImapResponse> {
    const parts: WirePart[] = [];
    let first = true;
    for (;;) {
      const text = (await this.transport.readLine(timeoutMs)).toString('utf8');
      const literal = first && isStatusLine(text) ? null : /\{(\d{1,10})\+?\}$/.exec(text);
      first = false;
      if (literal === null) {
        parts.push({ text });
        break;
      }
      parts.push({ text: text.slice(0, literal.index) });
      if (parts.length > MAX_LITERALS_PER_RESPONSE * 2) {
        this.transport.destroy();
        throw new MailConnectorError('protocol', 'The mail server sent a reply this app could not read.');
      }
      parts.push({ literal: await this.transport.readBytes(Number(literal[1]), timeoutMs) });
    }
    try {
      return parseImapResponse(parts);
    } catch (err) {
      this.transport.destroy();
      throw err;
    }
  }

  /** Turns a NO or BAD into the error the rest of the app understands. The server's own words are not passed on: they are untrusted text. */
  private failure(response: ImapResponse, context: 'auth' | 'command', fallback?: MailConnectorErrorKind): MailConnectorError {
    const byCode = response.code !== undefined ? CODE_KINDS[response.code] : undefined;
    const kind: MailConnectorErrorKind = byCode ?? fallback ?? (context === 'auth' ? 'auth' : 'protocol');
    // The server's own words are never passed on; only whether they say that passwords are switched off.
    const off = kind === 'auth' && context === 'auth' && saysPasswordSignInOff(`${response.code ?? ''} ${response.codeArgs ?? ''} ${response.text}`);
    return new MailConnectorError(kind, PLAIN_WORDS[kind], off ? { passwordSignInOff: true } : {});
  }
}

function bytesOf(node: ImapNode | undefined): Buffer | undefined {
  if (node === undefined) return undefined;
  if (node.kind === 'literal') return node.value;
  if (node.kind === 'quoted' || node.kind === 'atom') return Buffer.from(node.value, 'utf8');
  if (node.kind === 'nil') return Buffer.alloc(0);
  return undefined;
}
