import { createHash, timingSafeEqual } from 'node:crypto';
import { connect as netConnect, isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { trustedAuthorities } from '../../net/trustRoots';
import type { TLSSocket } from 'node:tls';
import type { DbCertificate } from '../../../shared/connectors';
import { isLocalNetworkAddress } from '../../web/ssrf';
import { DbError } from './driver';

/**
 * What the three wire clients (PostgreSQL, MySQL/MariaDB, SQL Server) share
 * below their own protocols: reading bytes from a stream one caller at a
 * time, opening a connection, the "no encryption only on your own network"
 * rule, and the encrypted upgrade with its certificate check.
 */

/** No single protocol message needs to be larger; a bigger one is a broken or hostile server. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export const CERT_UNCHECKED_TEXT = 'The connection was stopped: the server’s security certificate could not be checked, so the app cannot be sure it is your database.';
export const CERT_CHANGED_TEXT =
  'The connection was stopped: the server’s security certificate is not the one you trusted for this connection. Nothing was sent to it, not even a sign-in. If the certificate was replaced on purpose, check the connection again and compare the new fingerprint before trusting it.';
export const NO_TLS_PUBLIC_TEXT = 'This connection is set to "no encryption", which is only allowed for a database on your own network. This address is on the internet, so nothing was sent.';

export function connectionFailure(err: Error): DbError {
  const code = (err as NodeJS.ErrnoException).code ?? '';
  if (code === 'ECONNREFUSED') return new DbError('unreachable', 'The database server refused the connection. It may be switched off, or the port may be wrong.');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new DbError('unreachable', 'No server was found at that address.');
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return new DbError('unreachable', 'The database server could not be reached. It may be switched off or behind a firewall.');
  if (code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || code.startsWith('CERT_') || code.includes('CERT') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return new DbError('tls', CERT_UNCHECKED_TEXT);
  }
  return new DbError('unreachable', 'The connection to the database was lost.');
}

/** Reads bytes from a stream, one caller at a time. Each protocol builds its own messages on top. */
export class ByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private failure: DbError | null = null;
  private stream: Duplex | null = null;
  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.wake?.();
  };
  private readonly onError = (err: Error): void => this.fail(connectionFailure(err));
  private readonly onClose = (): void => this.fail(new DbError('unreachable', 'The connection to the database was lost before it answered.'));

  constructor(stream: Duplex) {
    this.attach(stream);
  }

  /** Starts reading from `stream`. */
  attach(stream: Duplex): void {
    this.stream = stream;
    stream.on('data', this.onData);
    stream.on('error', this.onError);
    stream.on('close', this.onClose);
    stream.on('end', this.onClose);
  }

  /**
   * Stops reading, so the stream can be handed to the encryption layer
   * without its handshake landing in this buffer as well (which is what
   * happens on a stream that is not a socket, such as a tunnel's).
   */
  detach(): void {
    const stream = this.stream;
    if (stream === null) return;
    stream.off('data', this.onData);
    stream.off('error', this.onError);
    stream.off('close', this.onClose);
    stream.off('end', this.onClose);
    this.stream = null;
  }

  /** Bytes that have arrived and not been read. */
  get pending(): number {
    return this.buffer.length;
  }

  get failed(): DbError | null {
    return this.failure;
  }

  fail(err: DbError): void {
    if (this.failure === null) this.failure = err;
    this.wake?.();
  }

  write(bytes: Buffer): void {
    if (this.failure !== null || this.stream === null) return;
    this.stream.write(bytes);
  }

  async need(count: number): Promise<void> {
    while (this.buffer.length < count) {
      if (this.failure !== null) throw this.failure;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }

  /** The next `count` bytes, without taking them. */
  async peek(count: number): Promise<Buffer> {
    if (this.buffer.length < count) await this.need(count);
    return this.buffer.subarray(0, count);
  }

  async take(count: number): Promise<Buffer> {
    if (this.buffer.length < count) await this.need(count);
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  async readByte(): Promise<number> {
    return (await this.take(1))[0] as number;
  }
}

export type HostLookup = (host: string) => Promise<{ address: string }[]>;

/**
 * `tls: 'off'` sends the password and the data unprotected, so it is only
 * accepted where the owner named a machine on their own network: a loopback
 * or private address, or a name that resolves only to such addresses.
 * Returns the address to connect to (so the name is resolved once).
 */
export async function privateAddressOf(host: string, lookup: HostLookup): Promise<string> {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 0) {
    if (isLocalNetworkAddress(bare)) return bare;
    throw new DbError('tls', NO_TLS_PUBLIC_TEXT);
  }
  let found: { address: string }[];
  try {
    found = await lookup(bare);
  } catch {
    throw new DbError('unreachable', 'No server was found at that address.');
  }
  if (found.length === 0) throw new DbError('unreachable', 'No server was found at that address.');
  if (!found.every((entry) => isLocalNetworkAddress(entry.address))) throw new DbError('tls', NO_TLS_PUBLIC_TEXT);
  return (found[0] as { address: string }).address;
}

/** Opens a plain connection, or says in plain words why not. */
export function dial(host: string, port: number, timeoutMs: number): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    const socket = netConnect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new DbError('unreachable', 'The database server did not answer. It may be switched off or behind a firewall.'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(connectionFailure(err));
    });
  });
}

function describeCertificate(socket: TLSSocket): DbCertificate | null {
  const cert = socket.getPeerX509Certificate();
  if (cert === undefined) return null;
  const oneLine = (text: string): string => text.split('\n').filter((part) => part !== '').join(', ').slice(0, 300);
  const expiry = new Date(cert.validTo);
  return {
    sha256: createHash('sha256').update(cert.raw).digest('hex'),
    subject: oneLine(cert.subject),
    issuer: oneLine(cert.issuer),
    validTo: Number.isNaN(expiry.getTime()) ? cert.validTo.slice(0, 64) : expiry.toISOString(),
  };
}

function pinMatches(pin: string, sha256: string): boolean {
  const a = Buffer.from(pin.toLowerCase(), 'utf8');
  const b = Buffer.from(sha256, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SecureOptions {
  /** The name the certificate must be for. */
  host: string;
  /** Extra certificate authorities to trust, beyond the system's own. Used by tests. */
  ca?: string | string[] | undefined;
  /**
   * The SHA-256 of the one certificate the owner said to trust for this
   * connection. When set, the server must present exactly that certificate:
   * any other one is refused, whoever signed it.
   */
  pin?: string | undefined;
  /** SQL Server's wrapped handshake is only defined up to TLS 1.2. */
  maxVersion?: 'TLSv1.2';
}

/**
 * Encrypts `raw` and decides whether the far end is the owner's database
 * before a single byte of the caller's is written to it.
 *
 * Without a pin the certificate has to pass the usual check (a trusted
 * authority, the right name, in date). When it does not, the error carries
 * the certificate that was shown, so the owner can be asked whether to
 * trust that one certificate.
 */
export function secure(raw: Duplex, options: SecureOptions): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    // rejectUnauthorized is off only so that a failed check can be reported with the certificate that was
    // presented; the check itself is made below, before anything is written on the new connection.
    const ca = options.ca ?? trustedAuthorities();
    const socket = tlsConnect({
      socket: raw,
      host: options.host,
      ...(isIP(options.host) === 0 ? { servername: options.host } : {}),
      // The owner's own authority for this database when one was given; otherwise the shipped ones and, on Windows, this computer's.
      ...(ca !== undefined ? { ca } : {}),
      ...(options.maxVersion !== undefined ? { maxVersion: options.maxVersion } : {}),
      rejectUnauthorized: false,
    });
    const refuse = (err: DbError): void => {
      socket.destroy();
      reject(err);
    };
    socket.once('secureConnect', () => {
      socket.removeAllListeners('error');
      const certificate = describeCertificate(socket);
      if (options.pin !== undefined) {
        if (certificate !== null && pinMatches(options.pin, certificate.sha256)) return resolve(socket);
        const err = new DbError('tls', CERT_CHANGED_TEXT);
        err.pinChanged = true;
        if (certificate !== null) err.certificate = certificate;
        return refuse(err);
      }
      if (socket.authorized) return resolve(socket);
      const err = new DbError('tls', CERT_UNCHECKED_TEXT);
      if (certificate !== null) err.certificate = certificate;
      return refuse(err);
    });
    socket.once('error', (err) => {
      const failure = connectionFailure(err);
      refuse(failure.kind === 'tls' ? failure : new DbError('tls', CERT_UNCHECKED_TEXT));
    });
    socket.once('close', () => reject(new DbError('tls', CERT_UNCHECKED_TEXT)));
  });
}
