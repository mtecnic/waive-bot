/**
 * An SMTP submission client (RFC 5321, 6409): sign in, hand over one
 * message, leave. The same rules as for IMAP hold: nothing secret before
 * the connection is encrypted and its certificate checked, and what the
 * server offered before TLS is forgotten and asked again after it.
 *
 * A message goes to all of its recipients or to none: the first refused
 * recipient resets the transaction before any message data is sent.
 */
import type { MailboxCredential, MailTrustNote } from '../../../shared/mail';
import { MailConnectorError, saysPasswordSignInOff } from '../types';
import type { MailConnectorErrorKind } from '../types';
import { MailTransport } from '../net/transport';
import type { MailEndpointTarget, MailNetOptions } from '../net/transport';
import { smtpDataEncode } from './data';

interface SmtpReply {
  code: number;
  lines: string[];
}

const MAX_REPLY_LINES = 200;

/** An address that can sit between angle brackets in a command without changing the command. */
const ENVELOPE_ADDRESS = /^[^\s<>\p{Cc}]+@[^\s<>\p{Cc}]+$/u;

function isAscii(text: string): boolean {
  return /^\p{ASCII}*$/u.test(text);
}

export class SmtpClient {
  private extensions = new Map<string, string>();

  private constructor(
    private readonly transport: MailTransport,
    private readonly target: MailEndpointTarget,
  ) {}

  static async open(target: MailEndpointTarget, credential: MailboxCredential, usernameForToken: string, net: MailNetOptions | undefined, signal: AbortSignal): Promise<SmtpClient> {
    const transport = await MailTransport.connect(target, net, signal);
    const client = new SmtpClient(transport, target);
    try {
      await client.handshake();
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

  private async handshake(): Promise<void> {
    const host = this.target.host;
    const greeting = await this.readReply(this.transport.options.greetingTimeoutMs);
    if (greeting.code !== 220) throw this.failure(greeting, 'unavailable');
    if (!this.transport.secure) {
      // The plaintext answer is only asked one question: is STARTTLS on offer?
      const offered = await this.ehlo();
      if (!offered.has('STARTTLS')) {
        throw new MailConnectorError('plaintext-refused', `The mail server ${host} did not offer an encrypted connection on port ${this.target.port}, so nothing was sent.`);
      }
      const reply = await this.command('STARTTLS');
      if (reply.code !== 220) {
        throw new MailConnectorError('plaintext-refused', `The mail server ${host} would not switch to an encrypted connection, so nothing was sent.`);
      }
      await this.transport.startTls();
    }
    this.extensions = await this.ehlo();
  }

  /** The server's extensions, upper-case keyword -> the rest of its line. */
  private async ehlo(): Promise<Map<string, string>> {
    // An address literal instead of this computer's name: the name is nobody's business.
    const reply = await this.command('EHLO [127.0.0.1]');
    if (reply.code !== 250) throw this.failure(reply, 'protocol');
    const found = new Map<string, string>();
    for (const line of reply.lines.slice(1)) {
      const space = line.search(/[ =]/);
      const keyword = (space === -1 ? line : line.slice(0, space)).toUpperCase();
      if (keyword !== '') found.set(keyword, space === -1 ? '' : line.slice(space + 1));
    }
    return found;
  }

  private async authenticate(credential: MailboxCredential, usernameForToken: string): Promise<void> {
    if (!this.transport.secure) throw new MailConnectorError('plaintext-refused', 'The connection is not encrypted, so nothing was sent.');
    const mechanisms = new Set((this.extensions.get('AUTH') ?? '').toUpperCase().split(/\s+/).filter((m) => m !== ''));
    const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
    if (credential.kind === 'oauth') {
      if (!mechanisms.has('XOAUTH2')) throw new MailConnectorError('auth', 'This mail server does not accept sign-in through your mail provider for sending. Use an app password instead.');
      let reply = await this.command(`AUTH XOAUTH2 ${b64(`user=${usernameForToken}\x01auth=Bearer ${credential.accessToken}\x01\x01`)}`, { secret: true });
      // 334 here is the server describing why it refused; an empty line lets it finish.
      if (reply.code === 334) reply = await this.command('', { secret: true });
      if (reply.code !== 235) {
        const failure = this.failure(reply, 'auth');
        throw failure.kind === 'rate-limit' || failure.kind === 'unavailable' ? failure : new MailConnectorError('needs-sign-in', 'The mail server asks you to sign in again.');
      }
      return;
    }
    let reply: SmtpReply;
    if (mechanisms.has('PLAIN')) {
      reply = await this.command(`AUTH PLAIN ${b64(`\0${credential.username}\0${credential.password}`)}`, { secret: true });
    } else if (mechanisms.has('LOGIN')) {
      reply = await this.command('AUTH LOGIN', { secret: true });
      if (reply.code === 334) reply = await this.command(b64(credential.username), { secret: true });
      if (reply.code === 334) reply = await this.command(b64(credential.password), { secret: true });
    } else {
      throw new MailConnectorError('auth', 'This mail server offers no way of signing in with a password that this app supports.');
    }
    if (reply.code !== 235) throw this.failure(reply, 'auth');
  }

  /**
   * Hands over one message. `recipients` is the whole envelope (To, Cc and
   * Bcc together). Throws without sending anything when any one of them is
   * refused.
   */
  async sendMail(from: string, recipients: readonly string[], raw: Uint8Array): Promise<void> {
    const unique = [...new Set(recipients)];
    if (unique.length === 0) throw new MailConnectorError('protocol', 'The message has nobody to go to, so it was not sent.');
    for (const address of [from, ...unique]) {
      if (address.length > 320 || !ENVELOPE_ADDRESS.test(address)) throw new MailConnectorError('protocol', 'One of the addresses is not a usable email address, so the message was not sent.');
    }
    const needsUtf8 = [from, ...unique].some((address) => !isAscii(address));
    if (needsUtf8 && !this.extensions.has('SMTPUTF8')) {
      throw new MailConnectorError('protocol', 'This mail server cannot deliver to addresses with letters outside the basic alphabet, so the message was not sent.');
    }
    const limit = Number((this.extensions.get('SIZE') ?? '').trim());
    if (Number.isFinite(limit) && limit > 0 && raw.length > limit) {
      throw new MailConnectorError('protocol', 'The message is larger than this mail server accepts, so it was not sent.');
    }
    const eightBit = this.extensions.has('8BITMIME') && raw.some((byte) => byte > 0x7f);
    const params = `${this.extensions.has('SIZE') ? ` SIZE=${raw.length}` : ''}${eightBit ? ' BODY=8BITMIME' : ''}${needsUtf8 ? ' SMTPUTF8' : ''}`;

    const started = await this.command(`MAIL FROM:<${from}>${params}`);
    if (started.code !== 250) {
      await this.reset();
      throw this.failure(started, 'protocol', 'The mail server would not accept a message from this address.');
    }
    for (const address of unique) {
      const reply = await this.command(`RCPT TO:<${address}>`);
      if (reply.code !== 250 && reply.code !== 251) {
        // All or nothing: the recipients accepted so far are dropped with the transaction.
        await this.reset();
        throw this.failure(reply, 'protocol', `The mail server refused the recipient ${address}. The message was not sent to anyone.`);
      }
    }
    const go = await this.command('DATA');
    if (go.code !== 354) {
      await this.reset();
      throw this.failure(go, 'protocol');
    }
    await this.transport.write(smtpDataEncode(raw));
    const done = await this.readReply(Math.max(this.transport.options.commandTimeoutMs, 120_000));
    if (done.code !== 250) throw this.failure(done, 'protocol', 'The mail server did not accept the message.');
  }

  private async reset(): Promise<void> {
    try {
      await this.command('RSET');
    } catch {
      // The transaction is dead with the connection.
    }
  }

  /** Says goodbye and closes. Never throws. */
  async quit(): Promise<void> {
    try {
      if (!this.transport.closed) await this.command('QUIT', { timeoutMs: 3000 });
    } catch {
      // Nothing to do: the connection is going away either way.
    }
    this.transport.destroy();
  }

  destroy(): void {
    this.transport.destroy();
  }

  private async command(line: string, options: { secret?: boolean; timeoutMs?: number } = {}): Promise<SmtpReply> {
    if (/[\r\n\0]/.test(line)) throw new MailConnectorError('protocol', 'A request to the mail server held a line break and was not sent.');
    // Before TLS, only EHLO and STARTTLS may be said.
    if (!this.transport.secure && !/^(EHLO |STARTTLS$)/.test(line)) {
      throw new MailConnectorError('plaintext-refused', 'The connection is not encrypted, so nothing was sent.');
    }
    if (options.secret === true) await this.transport.writeSecret(`${line}\r\n`);
    else await this.transport.write(`${line}\r\n`);
    return this.readReply(options.timeoutMs ?? this.transport.options.commandTimeoutMs);
  }

  private async readReply(timeoutMs: number): Promise<SmtpReply> {
    const lines: string[] = [];
    for (;;) {
      const line = (await this.transport.readLine(timeoutMs)).toString('utf8');
      const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (m === null || lines.length >= MAX_REPLY_LINES) {
        this.transport.destroy();
        throw new MailConnectorError('protocol', `${this.target.host} did not answer like a mail server.`);
      }
      lines.push(m[3] ?? '');
      if (m[2] !== '-') return { code: Number(m[1]), lines };
    }
  }

  /** Turns a refusal into the error the rest of the app understands. The server's own words are read for hints but never passed on. */
  private failure(reply: SmtpReply, fallback: MailConnectorErrorKind, message?: string): MailConnectorError {
    const text = reply.lines.join(' ').toLowerCase();
    let kind: MailConnectorErrorKind = fallback;
    if (reply.code >= 400 && reply.code < 500) {
      kind = /\b4\.7\.\d+\b|rate|thrott|too many|slow down|try again later/.test(text) && reply.code !== 421 ? 'rate-limit' : 'unavailable';
      if (reply.code === 421 && /rate|thrott|too many/.test(text)) kind = 'rate-limit';
    } else if (reply.code === 530 || reply.code === 534 || reply.code === 535 || reply.code === 538) {
      kind = 'auth';
    }
    const words: Record<MailConnectorErrorKind, string> = {
      auth: 'The mail server did not accept the sign-in details for sending.',
      'needs-sign-in': 'The mail server asks you to sign in again.',
      'rate-limit': 'The mail server is asking this app to slow down. Nothing was sent; it can be tried again later.',
      unavailable: 'The mail server cannot take messages right now. Nothing was sent; it can be tried again later.',
      'not-found': 'The mail server could not find that address.',
      tls: 'A secure connection to the mail server could not be set up.',
      'plaintext-refused': 'The mail server did not offer an encrypted connection, so nothing was sent.',
      protocol: 'The mail server refused the request.',
      timeout: 'The mail server did not answer in time.',
    };
    // The server's own words are never passed on; only whether they say that passwords are switched off.
    const off = kind === 'auth' && saysPasswordSignInOff(`${reply.code} ${reply.lines.join(' ')}`);
    return new MailConnectorError(kind, kind === fallback && message !== undefined ? message : words[kind], off ? { passwordSignInOff: true } : {});
  }
}
