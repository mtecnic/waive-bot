/**
 * One connection to a mail server, for IMAP and SMTP alike.
 *
 * The rules that keep a password off an open wire live here, below both
 * protocols, so neither can forget them:
 *  - TLS is always verified against the certificate authorities, with the
 *    server's name sent (SNI) and checked. The one way past a failed check is
 *    a fingerprint the owner pinned for this exact host: there is no switch
 *    that turns checking off.
 *  - The authorities are the ones that ship with the app and, on Windows,
 *    the ones in this computer's own certificate store (../../net/trustRoots.ts),
 *    so a company's or an antivirus's inspection authority is believed the
 *    way the browser on the same PC believes it. `trust` says afterwards
 *    which kind made the connection trusted, so the owner can be told.
 *  - `writeSecret` refuses to write on a connection that is not encrypted.
 *  - An upgrade to TLS is refused when the server already sent bytes past
 *    its "go ahead" reply: those bytes were written before encryption began
 *    and could have been put there by anyone on the path.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import type { CertificateInfo, MailTrustNote } from '../../../shared/mail';
import { trustAnchorOf, trustedAuthorities } from '../../net/trustRoots';
import { MailConnectorError } from '../types';

export interface MailEndpointTarget {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  pinnedCertSha256?: string;
}

export interface MailNetOptions {
  /** Test builds only: server name (or "name:port") -> "127.0.0.1:port". */
  testHosts?: Record<string, string>;
  /** Test builds only: a PEM file with an extra certificate authority. */
  testCaFile?: string;
  connectTimeoutMs?: number;
  greetingTimeoutMs?: number;
  /** How long a server may stay silent while a reply is awaited. */
  commandTimeoutMs?: number;
  maxLineBytes?: number;
  maxLiteralBytes?: number;
}

export const NET_DEFAULTS = {
  connectTimeoutMs: 15_000,
  greetingTimeoutMs: 15_000,
  commandTimeoutMs: 30_000,
  maxLineBytes: 1024 * 1024,
  maxLiteralBytes: 32 * 1024 * 1024,
} as const;

export type ResolvedNetOptions = Required<Pick<MailNetOptions, keyof typeof NET_DEFAULTS>> & Pick<MailNetOptions, 'testHosts' | 'testCaFile'>;

export function resolveNetOptions(options: MailNetOptions = {}): ResolvedNetOptions {
  return {
    connectTimeoutMs: options.connectTimeoutMs ?? NET_DEFAULTS.connectTimeoutMs,
    greetingTimeoutMs: options.greetingTimeoutMs ?? NET_DEFAULTS.greetingTimeoutMs,
    commandTimeoutMs: options.commandTimeoutMs ?? NET_DEFAULTS.commandTimeoutMs,
    maxLineBytes: options.maxLineBytes ?? NET_DEFAULTS.maxLineBytes,
    maxLiteralBytes: options.maxLiteralBytes ?? NET_DEFAULTS.maxLiteralBytes,
    ...(options.testHosts !== undefined ? { testHosts: options.testHosts } : {}),
    ...(options.testCaFile !== undefined ? { testCaFile: options.testCaFile } : {}),
  };
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException('The operation was stopped.', 'AbortError');
}

export function isMailAbort(err: unknown): boolean {
  return err instanceof Error && !(err instanceof MailConnectorError) && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/** Where to really connect: the named host, unless a test build mapped it to a loopback port. */
function dialAddress(target: MailEndpointTarget, options: ResolvedNetOptions): { host: string; port: number } {
  const map = options.testHosts;
  if (map !== undefined) {
    const name = target.host.toLowerCase();
    const mapped = map[`${name}:${target.port}`] ?? map[name];
    if (mapped !== undefined) {
      const at = mapped.lastIndexOf(':');
      const port = Number(mapped.slice(at + 1));
      if (at > 0 && Number.isInteger(port) && port > 0 && port < 65536) return { host: mapped.slice(0, at), port };
    }
  }
  return { host: target.host, port: target.port };
}

/** The certificate's SHA-256 as 64 lower-case hex characters: the form a pin is stored in. */
function describeCertificate(socket: tls.TLSSocket): CertificateInfo | null {
  const cert = socket.getPeerX509Certificate();
  if (cert === undefined) return null;
  const oneLine = (text: string): string => text.split('\n').filter((part) => part !== '').join(', ');
  const expiry = new Date(cert.validTo);
  return {
    sha256: createHash('sha256').update(cert.raw).digest('hex'),
    subject: oneLine(cert.subject),
    issuer: oneLine(cert.issuer),
    validTo: Number.isNaN(expiry.getTime()) ? cert.validTo : expiry.toISOString(),
  };
}

function pinMatches(pin: string | undefined, sha256: string): boolean {
  if (pin === undefined) return false;
  const a = Buffer.from(pin.toLowerCase(), 'utf8');
  const b = Buffer.from(sha256, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A handshake that failed because the other end was not speaking TLS at all. */
function looksLikePlaintextPeer(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code ?? '';
  return (
    code === 'ERR_SSL_WRONG_VERSION_NUMBER' ||
    code === 'ERR_SSL_PACKET_LENGTH_TOO_LONG' ||
    code === 'ERR_SSL_UNKNOWN_PROTOCOL' ||
    code === 'ERR_SSL_HTTP_REQUEST' ||
    /wrong version number|packet length too long|unknown protocol|record layer failure/i.test(err.message)
  );
}

interface PendingRead {
  kind: 'line' | 'bytes';
  count: number;
  resolve(value: Buffer): void;
  reject(err: Error): void;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class MailTransport {
  private socket: net.Socket;
  private chunks: Buffer[] = [];
  private size = 0;
  private pending: PendingRead | undefined;
  private failure: Error | undefined;
  private ended = false;
  private encrypted = false;
  private unbindSignal: (() => void) | undefined;
  private trustNote: MailTrustNote | undefined;

  private readonly onData = (chunk: Buffer): void => {
    this.chunks.push(chunk);
    this.size += chunk.length;
    this.pump(true);
  };
  private readonly onError = (err: Error): void => {
    this.fail(new MailConnectorError('unavailable', `The connection to ${this.target.host} was lost.`, {}), err);
  };
  private readonly onClose = (): void => {
    this.ended = true;
    this.pump(false);
  };

  private constructor(
    socket: net.Socket,
    readonly target: MailEndpointTarget,
    readonly options: ResolvedNetOptions,
  ) {
    this.socket = socket;
    this.attach(socket);
  }

  /**
   * Opens the connection. With security 'tls' the handshake is done and the
   * certificate checked before this returns; with 'starttls' the connection is
   * still plain and the protocol must call `startTls` before anything secret.
   */
  static async connect(target: MailEndpointTarget, options: MailNetOptions | undefined, signal: AbortSignal): Promise<MailTransport> {
    const resolved = resolveNetOptions(options);
    if (signal.aborted) throw abortError(signal);
    const dial = dialAddress(target, resolved);
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.connect({ host: dial.host, port: dial.port });
      const done = (err?: Error): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        sock.removeListener('error', onError);
        sock.removeListener('connect', onConnect);
        if (err !== undefined) {
          sock.destroy();
          reject(err);
        } else resolve(sock);
      };
      const onError = (): void => done(new MailConnectorError('unavailable', `Could not reach the mail server ${target.host} on port ${target.port}.`));
      const onConnect = (): void => done();
      const onAbort = (): void => done(abortError(signal));
      const timer = setTimeout(() => done(new MailConnectorError('timeout', `The mail server ${target.host} did not answer in time.`)), resolved.connectTimeoutMs);
      sock.once('error', onError);
      sock.once('connect', onConnect);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    socket.setNoDelay(true);
    const transport = new MailTransport(socket, target, resolved);
    transport.bind(signal);
    if (target.security === 'tls') {
      try {
        await transport.startTls();
      } catch (err) {
        transport.destroy();
        throw err;
      }
    }
    return transport;
  }

  get secure(): boolean {
    return this.encrypted;
  }

  /**
   * Set once the connection is encrypted, when it was trusted for a reason the owner should know: through an
   * authority found only in this computer's certificate store, or through the one certificate they pinned.
   */
  get trust(): MailTrustNote | undefined {
    return this.trustNote;
  }

  get closed(): boolean {
    return this.failure !== undefined || this.ended;
  }

  /** Bytes received and not yet read. */
  get buffered(): number {
    return this.size;
  }

  /** Ties the connection to the operation now using it: when that is stopped, the connection is dropped. */
  bind(signal: AbortSignal): void {
    this.unbindSignal?.();
    if (signal.aborted) {
      this.fail(abortError(signal));
      return;
    }
    const onAbort = (): void => this.fail(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    this.unbindSignal = () => {
      signal.removeEventListener('abort', onAbort);
      this.unbindSignal = undefined;
    };
  }

  unbind(): void {
    this.unbindSignal?.();
  }

  /** One line without its line ending. Lines longer than the cap end the connection. */
  readLine(timeoutMs: number = this.options.commandTimeoutMs): Promise<Buffer> {
    return this.read('line', 0, timeoutMs);
  }

  readBytes(count: number, timeoutMs: number = this.options.commandTimeoutMs): Promise<Buffer> {
    if (count > this.options.maxLiteralBytes) {
      const err = new MailConnectorError('protocol', 'The mail server sent more data in one piece than this app accepts.');
      this.fail(err);
      return Promise.reject(err);
    }
    return this.read('bytes', count, timeoutMs);
  }

  write(data: Buffer | string): Promise<void> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(new MailConnectorError('unavailable', `The mail server ${this.target.host} closed the connection.`));
    return new Promise<void>((resolve, reject) => {
      this.socket.write(data, (err) => {
        if (err === null || err === undefined) resolve();
        else reject(this.failure ?? new MailConnectorError('unavailable', `The connection to ${this.target.host} was lost.`));
      });
    });
  }

  /** The only way a password or token is written. Refuses on a connection that is not encrypted. */
  writeSecret(data: Buffer | string): Promise<void> {
    if (!this.encrypted) {
      const err = new MailConnectorError('plaintext-refused', `The connection to ${this.target.host} is not encrypted, so nothing was sent.`);
      this.fail(err);
      return Promise.reject(err);
    }
    return this.write(data);
  }

  /**
   * Starts TLS on this connection and checks the certificate. Called
   * directly after the server's "go ahead" for STARTTLS has been read.
   */
  async startTls(): Promise<void> {
    if (this.failure !== undefined) throw this.failure;
    if (this.encrypted) throw new MailConnectorError('protocol', 'The connection is already encrypted.');
    if (this.size > 0 || this.pending !== undefined) {
      const err = new MailConnectorError('protocol', `The mail server ${this.target.host} sent data before encryption started. The connection cannot be trusted, so it was closed.`);
      this.fail(err);
      throw err;
    }
    const plain = this.socket;
    this.detach(plain);
    const host = this.target.host;
    let extra: string[] = [];
    if (this.options.testCaFile !== undefined) {
      try {
        extra = [readFileSync(this.options.testCaFile, 'utf8')];
      } catch {
        extra = [];
      }
    }
    // The shipped authorities, this computer's own (Windows), and a test build's. Undefined: Node's own list, unchanged.
    const ca = trustedAuthorities(extra);
    let secured: tls.TLSSocket;
    try {
      secured = await new Promise<tls.TLSSocket>((resolve, reject) => {
        // rejectUnauthorized is off only so that a failed check can be reported
        // with the certificate that was presented; the check itself is made
        // below, before a single byte is written on the new connection.
        const sock = tls.connect({
          socket: plain,
          host,
          ...(net.isIP(host) === 0 ? { servername: host } : {}),
          ...(ca !== undefined ? { ca } : {}),
          rejectUnauthorized: false,
          minVersion: 'TLSv1.2',
        });
        const done = (err?: Error): void => {
          clearTimeout(timer);
          sock.removeListener('error', onError);
          sock.removeListener('secureConnect', onSecure);
          sock.removeListener('close', onClosed);
          this.tlsAbort = undefined;
          if (err !== undefined) {
            sock.destroy();
            plain.destroy();
            reject(err);
          } else resolve(sock);
        };
        const onError = (err: Error): void =>
          done(
            looksLikePlaintextPeer(err)
              ? new MailConnectorError('plaintext-refused', `The mail server ${host} did not offer an encrypted connection on port ${this.target.port}, so nothing was sent.`)
              : new MailConnectorError('tls', `A secure connection to ${host} could not be set up.`),
          );
        const onClosed = (): void => done(new MailConnectorError('unavailable', `The mail server ${host} closed the connection.`));
        const onSecure = (): void => done();
        const timer = setTimeout(() => done(new MailConnectorError('timeout', `The mail server ${host} did not answer in time.`)), this.options.connectTimeoutMs);
        this.tlsAbort = (err) => done(err);
        sock.once('error', onError);
        sock.once('close', onClosed);
        sock.once('secureConnect', onSecure);
      });
    } catch (err) {
      const failure = err instanceof Error ? err : new MailConnectorError('tls', `A secure connection to ${host} could not be set up.`);
      this.failure ??= failure;
      this.unbindSignal?.();
      throw failure;
    }
    if (secured.authorized) {
      const anchor = trustAnchorOf(secured);
      // Only what is worth telling: an authority from this computer's store. The shipped ones are the ordinary case.
      if (anchor !== null && anchor.by === 'system') this.trustNote = { by: 'system', authority: anchor.authority };
    } else {
      const certificate = describeCertificate(secured);
      if (certificate !== null && pinMatches(this.target.pinnedCertSha256, certificate.sha256)) this.trustNote = { by: 'pinned' };
      if (certificate === null || !pinMatches(this.target.pinnedCertSha256, certificate.sha256)) {
        secured.destroy();
        plain.destroy();
        const err = new MailConnectorError(
          'tls',
          `The mail server ${host} could not prove who it is (its security certificate did not pass the check). Nothing was sent.`,
          certificate !== null ? { certificate } : {},
        );
        this.failure = err;
        this.unbindSignal?.();
        throw err;
      }
    }
    this.socket = secured;
    this.encrypted = true;
    this.attach(secured);
  }

  /** Closes at once, without a goodbye. */
  destroy(): void {
    this.fail(new MailConnectorError('unavailable', 'The connection was closed.'));
  }

  private tlsAbort: ((err: Error) => void) | undefined;

  private attach(socket: net.Socket): void {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private detach(socket: net.Socket): void {
    socket.removeListener('data', this.onData);
    socket.removeListener('error', this.onError);
    socket.removeListener('close', this.onClose);
  }

  private fail(err: Error, _cause?: unknown): void {
    if (this.failure === undefined) this.failure = err;
    this.unbindSignal?.();
    this.tlsAbort?.(this.failure);
    this.socket.destroy();
    const pending = this.pending;
    if (pending !== undefined) {
      this.pending = undefined;
      clearTimeout(pending.timer);
      pending.reject(this.failure);
    }
  }

  private read(kind: 'line' | 'bytes', count: number, timeoutMs: number): Promise<Buffer> {
    if (this.pending !== undefined) return Promise.reject(new MailConnectorError('protocol', 'Two reads were started at once.'));
    return new Promise<Buffer>((resolve, reject) => {
      this.pending = { kind, count, resolve, reject, timeoutMs, timer: undefined };
      this.pump(true);
    });
  }

  private armTimer(pending: PendingRead): void {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      this.fail(new MailConnectorError('timeout', `The mail server ${this.target.host} stopped answering.`));
    }, pending.timeoutMs);
  }

  /** Hands the waiting reader its line or bytes if they have arrived. `progress` restarts the silence timer. */
  private pump(progress: boolean): void {
    const pending = this.pending;
    if (pending === undefined) return;
    let value: Buffer | null;
    try {
      value = pending.kind === 'line' ? this.takeLine() : this.takeBytes(pending.count);
    } catch (err) {
      this.fail(err instanceof Error ? err : new MailConnectorError('protocol', 'The mail server sent something unreadable.'));
      return;
    }
    if (value !== null) {
      this.pending = undefined;
      clearTimeout(pending.timer);
      pending.resolve(value);
      return;
    }
    if (this.failure !== undefined || this.ended) {
      this.pending = undefined;
      clearTimeout(pending.timer);
      pending.reject(this.failure ?? new MailConnectorError('unavailable', `The mail server ${this.target.host} closed the connection.`));
      return;
    }
    if (progress) this.armTimer(pending);
  }

  private takeLine(): Buffer | null {
    const at = this.firstLineBreak();
    const tooLong = new MailConnectorError('protocol', 'The mail server sent a line longer than this app accepts.');
    if (at === -1) {
      if (this.size > this.options.maxLineBytes) throw tooLong;
      return null;
    }
    if (at > this.options.maxLineBytes) throw tooLong;
    const line = this.takeBytes(at + 1);
    if (line === null) return null;
    const end = line.length >= 2 && line[line.length - 2] === 0x0d ? line.length - 2 : line.length - 1;
    return line.subarray(0, end);
  }

  private firstLineBreak(): number {
    let offset = 0;
    for (const chunk of this.chunks) {
      const at = chunk.indexOf(0x0a);
      if (at !== -1) return offset + at;
      offset += chunk.length;
    }
    return -1;
  }

  private takeBytes(count: number): Buffer | null {
    if (this.size < count) return null;
    if (count === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (first !== undefined && first.length === count) {
      this.chunks.shift();
      this.size -= count;
      return first;
    }
    const out = Buffer.allocUnsafe(count);
    let filled = 0;
    while (filled < count) {
      const chunk = this.chunks[0];
      if (chunk === undefined) break;
      const need = count - filled;
      if (chunk.length <= need) {
        chunk.copy(out, filled);
        filled += chunk.length;
        this.chunks.shift();
      } else {
        chunk.copy(out, filled, 0, need);
        this.chunks[0] = chunk.subarray(need);
        filled += need;
      }
    }
    this.size -= count;
    return out;
  }
}
