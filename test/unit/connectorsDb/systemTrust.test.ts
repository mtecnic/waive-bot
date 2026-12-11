/**
 * Two things meet in the database clients' one TLS step (`secure` in
 * wire.ts): the authorities of this computer's own certificate store, which
 * the app trusts beside the shipped ones (net/trustRoots.ts), and the
 * owner's "trust exactly this certificate" for one connection.
 *
 * Proven here, against a real TLS server and against the scripted MySQL
 * server: a database whose certificate is signed by an authority that is
 * only in the system's store is trusted once that store is known and
 * refused before; the store never widens a pin (a certificate the store
 * would accept is still refused when another one was pinned); a pinned
 * certificate needs no authority at all and is not disturbed by a store
 * that knows nothing of it; and a certificate nobody vouches for is still
 * shown to the owner with its fingerprint, store or no store. NOT proven:
 * that Windows hands over its store; the store is a stand-in here, as in
 * test/unit/mailWire/trustRoots.test.ts.
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DbError } from '../../../src/agent-host/connectors/db/driver';
import type { DatabaseDriver, DbSession } from '../../../src/agent-host/connectors/db/driver';
import { createMysqlDriver } from '../../../src/agent-host/connectors/db/mysql';
import { secure } from '../../../src/agent-host/connectors/db/wire';
import { clearSystemRoots, setSystemRoots } from '../../../src/agent-host/net/trustRoots';
import type { DatabaseConnector } from '../../../src/shared/connectors';
import { startMockMysql } from '../../fixtures/mockMysql';
import type { MockMysql } from '../../fixtures/mockMysql';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { connectorOf } from './rig';

const HOST = 'db.shop.test';
const LIMITS = { maxRows: 200, timeoutMs: 5000 };
const never = new AbortController().signal;
const caught = <T>(work: Promise<T>): Promise<DbError> =>
  work.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: unknown) => err as DbError,
  );

let cert: TestCertificate | null;
/** A second server certificate for the same name, signed by an authority of its own that nobody was told about. */
let stranger: TestCertificate | null;
const pem = (c: TestCertificate): string => readFileSync(c.caFile, 'utf8');
const servers: tls.Server[] = [];
const mocks: MockMysql[] = [];

beforeAll(() => {
  cert = makeTestCertificate([HOST]);
  stranger = makeTestCertificate([HOST]);
});
afterAll(() => {
  cert?.remove();
  stranger?.remove();
});
afterEach(async () => {
  clearSystemRoots();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const server of mocks.splice(0)) await server.close();
});

/** A TLS server that says one word to whoever gets through, with the given certificate. */
async function tlsServer(c: TestCertificate): Promise<number> {
  const server = tls.createServer({ key: c.key, cert: c.cert }, (socket) => {
    socket.on('error', () => undefined);
    socket.end('hello');
  });
  server.on('tlsClientError', () => undefined);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

async function dial(port: number): Promise<net.Socket> {
  const socket = net.connect({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return socket;
}

/** One attempt at the encrypted step, as every database client makes it. Resolves to the word the server said. */
async function attempt(port: number, pin?: string): Promise<string> {
  const raw = await dial(port);
  try {
    const socket = await secure(raw, { host: HOST, ...(pin !== undefined ? { pin } : {}) });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve) => {
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.once('end', resolve);
      socket.once('close', resolve);
      socket.once('error', () => resolve());
    });
    socket.destroy();
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    raw.destroy();
  }
}

describe('C3 a database behind an authority of this computer\'s own store, and a pinned certificate', () => {
  it('is refused with the shipped authorities alone and trusted once the store\'s authority is known, with no pin needed', async () => {
    if (cert === null) return;
    const port = await tlsServer(cert);
    const refused = await caught(attempt(port));
    expect(refused).toBeInstanceOf(DbError);
    expect(refused.kind).toBe('tls');
    expect(refused.pinChanged).not.toBe(true);
    // The owner is still shown which certificate it was, so "trust this certificate" stays possible.
    expect(refused.certificate?.sha256).toMatch(/^[0-9a-f]{64}$/);

    expect(setSystemRoots([pem(cert)], 'powershell')).toBe(1);
    expect(await attempt(port)).toBe('hello');
  });

  it('the store never widens a pin: a certificate the store vouches for is refused when another one was pinned', async () => {
    if (cert === null) return;
    const port = await tlsServer(cert);
    setSystemRoots([pem(cert)], 'node');
    // Trusted through the store alone.
    expect(await attempt(port)).toBe('hello');
    const other = await caught(attempt(port, 'ab'.repeat(32)));
    expect(other).toMatchObject({ kind: 'tls', pinChanged: true });
    expect(other.message).toContain('is not the one you trusted for this connection');
    expect(other.certificate?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a pinned certificate needs no authority, and a store that knows other authorities changes nothing about it', async () => {
    if (cert === null || stranger === null) return;
    const port = await tlsServer(stranger);
    // The store knows the first authority only; this server's certificate comes from the other one.
    setSystemRoots([pem(cert)], 'node');
    const unknown = await caught(attempt(port));
    expect(unknown.kind).toBe('tls');
    expect(unknown.pinChanged).not.toBe(true);
    const seen = unknown.certificate?.sha256 ?? '';
    expect(seen).toMatch(/^[0-9a-f]{64}$/);
    // The owner trusts exactly that certificate.
    expect(await attempt(port, seen)).toBe('hello');
    // And with the store emptied the pin still decides alone.
    clearSystemRoots();
    expect(await attempt(port, seen)).toBe('hello');
  });

  it('the server is swapped for one the store vouches for: the pin refuses it, and says the certificate changed', async () => {
    if (cert === null || stranger === null) return;
    const first = await tlsServer(stranger);
    const pinned = (await caught(attempt(first))).certificate?.sha256 ?? '';
    expect(await attempt(first, pinned)).toBe('hello');
    // Another machine now answers under the same name, with a certificate this computer's store would accept.
    const second = await tlsServer(cert);
    setSystemRoots([pem(cert)], 'powershell');
    expect(await attempt(second)).toBe('hello');
    const changed = await caught(attempt(second, pinned));
    expect(changed).toMatchObject({ kind: 'tls', pinChanged: true });
    expect(changed.certificate?.sha256).not.toBe(pinned);
  });
});

describe('C3 the same through a database client (MySQL, scripted server)', () => {
  const driver = createMysqlDriver({ connectTimeoutMs: 3000 });
  const connector = (server: { port: number }, extra: Partial<DatabaseConnector> = {}): DatabaseConnector =>
    connectorOf({ engine: 'mysql', host: HOST, port: server.port, database: 'shop', username: 'reader', tls: 'verify', ...extra });
  /** The connector names the certificate's host; the bytes go to the scripted server on this computer. */
  const viaLoopback = (server: { port: number }): DatabaseDriver => ({
    connect: async (c, credential, opts) => driver.connect(c, credential, { ...opts, stream: await dial(server.port) }),
  });
  async function query(server: MockMysql, extra: Partial<DatabaseConnector> = {}): Promise<unknown[][]> {
    const s: DbSession = await viaLoopback(server).connect(connector(server, extra), { dbPassword: 'mock-db-password' }, { readOnly: true, signal: never });
    try {
      return (await s.query('SELECT 1', LIMITS)).rows;
    } finally {
      await s.close();
    }
  }

  it('signs in when the store vouches for the server, refuses before any user name when it does not, and a pin stays exact either way', async () => {
    if (cert === null) return;
    const my = await startMockMysql({ auth: 'native', tls: cert });
    mocks.push(my);

    const refused = await caught(query(my));
    expect(refused.kind).toBe('tls');
    const seen = refused.certificate?.sha256 ?? '';
    expect(my.sessions).toEqual([]);

    setSystemRoots([pem(cert)], 'node');
    expect(await query(my)).toEqual([[1]]);
    expect(my.sessions.at(-1)).toMatchObject({ encrypted: true, signedIn: true });

    const before = my.sessions.length;
    const wrongPin = await caught(query(my, { tlsPinnedCertSha256: 'cd'.repeat(32) }));
    expect(wrongPin).toMatchObject({ kind: 'tls', pinChanged: true });
    expect(my.sessions.length).toBe(before);

    expect(await query(my, { tlsPinnedCertSha256: seen })).toEqual([[1]]);
    clearSystemRoots();
    expect(await query(my, { tlsPinnedCertSha256: seen })).toEqual([[1]]);
  });
});
