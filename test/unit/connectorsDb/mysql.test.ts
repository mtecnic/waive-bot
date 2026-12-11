import { createHash, generateKeyPairSync, privateDecrypt, constants } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { classifyStatement } from '../../../src/agent-host/connectors/db/classify';
import { DbError } from '../../../src/agent-host/connectors/db/driver';
import type { DatabaseDriver, DbSession } from '../../../src/agent-host/connectors/db/driver';
import { cachingSha2Scramble, createMysqlDriver, mysqlFailure, nativePasswordScramble, rsaEncryptedPassword } from '../../../src/agent-host/connectors/db/mysql';
import type { DatabaseConnector } from '../../../src/shared/connectors';
import { INJECTION_NOTE } from '../../fixtures/db/shopSql';
import { startMockMysql } from '../../fixtures/mockMysql';
import type { MockMysql, MockMysqlAuth, MockMysqlOptions } from '../../fixtures/mockMysql';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { skipWithout, startRealMysql } from '../../fixtures/realSqlServers';
import type { RealSqlServerResult } from '../../fixtures/realSqlServers';
import { connectorOf } from './rig';

const LIMITS = { maxRows: 200, timeoutMs: 5000 };
const PASSWORD = 'mock-db-password';
const never = new AbortController().signal;
const caught = <T>(work: Promise<T>): Promise<DbError> =>
  work.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: unknown) => err as DbError,
  );

let cert: TestCertificate | null;
/** The made-up authority that signed the test server's certificate: what a client has to trust. */
const authority = (): string => (cert === null ? '' : readFileSync(cert.caFile, 'utf8'));
const open: MockMysql[] = [];
beforeAll(() => {
  cert = makeTestCertificate(['db.shop.test']);
});
afterAll(() => cert?.remove());
afterEach(async () => {
  for (const server of open.splice(0)) await server.close();
});

async function mock(options: MockMysqlOptions = {}): Promise<MockMysql> {
  const server = await startMockMysql(options);
  open.push(server);
  return server;
}

const plainConnector = (server: { port: number }, extra: Partial<DatabaseConnector> = {}): DatabaseConnector =>
  connectorOf({ engine: 'mysql', host: '127.0.0.1', port: server.port, database: 'shop', username: 'reader', tls: 'off', ...extra });

const driver = createMysqlDriver({ connectTimeoutMs: 3000 });

async function session<T>(connector: DatabaseConnector, work: (s: DbSession) => Promise<T>, options: { readOnly?: boolean; password?: string | null; driver?: DatabaseDriver } = {}): Promise<T> {
  const s = await (options.driver ?? driver).connect(connector, options.password === null ? {} : { dbPassword: options.password ?? PASSWORD }, { readOnly: options.readOnly ?? true, signal: never });
  try {
    return await work(s);
  } finally {
    await s.close();
  }
}

/** A driver that resolves the made-up host name to the server's loopback address, as a hosts file would. */
function hostDriver(server: { port: number }, base: DatabaseDriver): DatabaseDriver {
  return {
    connect: async (connector, credential, opts) => {
      const socket = net.connect({ host: '127.0.0.1', port: server.port });
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      return base.connect(connector, credential, { ...opts, stream: socket });
    },
  };
}

const tlsConnector = (server: { port: number }, extra: Partial<DatabaseConnector> = {}): DatabaseConnector => plainConnector(server, { host: 'db.shop.test', tls: 'verify', ...extra });

describe('C3 MySQL client against the scripted server: signing in', () => {
  it.each<MockMysqlAuth>(['native', 'caching-fast', 'switch-native'])('C3 signs in with %s and runs a query', async (auth) => {
    const my = await mock({ auth });
    my.on(/FROM customers/, { columns: [{ name: 'id', type: 3, charset: 63 }, 'name'], rows: [['1', 'Ada Example'], ['2', null]] });
    const result = await session(plainConnector(my), (s) => s.query('SELECT id, name FROM customers', LIMITS));
    expect(result).toEqual({ columns: ['id', 'name'], rows: [[1, 'Ada Example'], [2, null]], truncated: false });
    expect(my.sessions[0]).toMatchObject({ user: 'reader', database: 'shop', charset: 45, encrypted: false, usedPublicKey: false });
    // The password itself never crossed the wire in these methods.
    expect(my.sessions[0]?.cleartextPassword).toBeUndefined();
    // A clean goodbye, and nothing left open.
    await expect.poll(() => my.sessions[0]?.quit).toBe(true);
    await expect.poll(() => my.openSessions()).toBe(0);
  });

  it('C3 never tells the server it may send several statements or ask for local files', async () => {
    const my = await mock();
    await session(plainConnector(my), (s) => s.query('SELECT 1', LIMITS));
    const flags = my.sessions[0]?.clientFlags ?? 0;
    expect(flags & (1 << 16), 'CLIENT_MULTI_STATEMENTS').toBe(0);
    expect(flags & (1 << 17), 'CLIENT_MULTI_RESULTS').toBe(0);
    expect(flags & 128, 'CLIENT_LOCAL_FILES').toBe(0);
    expect(flags & 512, 'CLIENT_PROTOCOL_41').toBe(512);
  });

  it('C3 caching_sha2_password in full: over encryption the password goes as it is, inside the encrypted line', async () => {
    if (cert === null) return;
    const my = await mock({ auth: 'caching-full', tls: cert });
    const result = await session(tlsConnector(my), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(my, createMysqlDriver({ ca: authority() })) });
    expect(result.rows).toEqual([[1]]);
    expect(my.sessions[0]).toMatchObject({ encrypted: true, cleartextPassword: PASSWORD, usedPublicKey: false, signedIn: true });
  });

  it('C3 caching_sha2_password in full without encryption: the password is locked to the server’s key, never sent as it is', async () => {
    const my = await mock({ auth: 'caching-full' });
    const result = await session(plainConnector(my), (s) => s.query('SELECT 1', LIMITS));
    expect(result.rows).toEqual([[1]]);
    expect(my.sessions[0]).toMatchObject({ encrypted: false, usedPublicKey: true, signedIn: true });
    expect(my.sessions[0]?.cleartextPassword).toBeUndefined();
  });

  it('C3 sha256_password: the same two ways', async () => {
    const plain = await mock({ auth: 'sha256' });
    await session(plainConnector(plain), (s) => s.query('SELECT 1', LIMITS));
    expect(plain.sessions[0]).toMatchObject({ usedPublicKey: true, signedIn: true });
    expect(plain.sessions[0]?.cleartextPassword).toBeUndefined();
    if (cert === null) return;
    const secure = await mock({ auth: 'sha256', tls: cert });
    await session(tlsConnector(secure), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(secure, createMysqlDriver({ ca: authority() })) });
    expect(secure.sessions[0]).toMatchObject({ encrypted: true, cleartextPassword: PASSWORD, usedPublicKey: false, signedIn: true });
  });

  it.each<MockMysqlAuth>(['native', 'caching-fast', 'caching-full', 'sha256'])('P-321 a wrong password with %s is an authentication error in plain words, not an empty result', async (auth) => {
    const my = await mock({ auth });
    const err = await caught(session(plainConnector(my), (s) => s.query('SELECT 1', LIMITS), { password: 'not-the-password' }));
    expect(err).toBeInstanceOf(DbError);
    expect(err.kind).toBe('auth');
    expect(err.outage).toBe(true);
    expect(err.message).toBe('The database did not accept the user name or password.');
    expect(my.received).toEqual([]);
  });

  it('C3 no saved password: says so', async () => {
    const my = await mock({ auth: 'caching-fast' });
    const err = await caught(session(plainConnector(my), (s) => s.query('SELECT 1', LIMITS), { password: null }));
    expect(err).toMatchObject({ kind: 'auth', message: 'The database asked for a password, and none has been saved for this connection.' });
  });

  it('C3 never sends the password as it is over an unencrypted connection', async () => {
    const my = await mock({ auth: 'clear' });
    const err = await caught(session(plainConnector(my), (s) => s.query('SELECT 1', LIMITS)));
    expect(err.kind).toBe('auth');
    expect(err.message).toContain('The app did not send it');
    expect(my.sessions[0]?.cleartextPassword).toBeUndefined();
    if (cert === null) return;
    // Over an encrypted, checked connection that same request is honoured.
    const secure = await mock({ auth: 'clear', tls: cert });
    await session(tlsConnector(secure), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(secure, createMysqlDriver({ ca: authority() })) });
    expect(secure.sessions[0]).toMatchObject({ encrypted: true, cleartextPassword: PASSWORD });
  });

  it('C3 a sign-in method the app does not speak is a plain error', async () => {
    for (const auth of ['ed25519', 'old'] as const) {
      const my = await mock({ auth });
      expect(await caught(session(plainConnector(my), (s) => s.query('SELECT 1', LIMITS))), auth).toMatchObject({ kind: 'auth', message: 'The database uses a way of signing in that this app does not support.' });
    }
  });

  it('P-321 a wrong database name, a refused connection, a server that turns the app away and a silent server are each told apart', async () => {
    const my = await mock();
    expect(await caught(session(plainConnector(my, { database: 'nope' }), (s) => s.query('SELECT 1', LIMITS)))).toMatchObject({ kind: 'config', message: 'There is no database with that name on the server.' });

    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const refused = await caught(session(plainConnector({ port }), (s) => s.query('SELECT 1', LIMITS)));
    expect(refused).toMatchObject({ kind: 'unreachable', outage: true });
    expect(refused.message).toContain('refused the connection');

    const full = await mock({ refuse: { code: 1040, message: 'Too many connections' } });
    expect(await caught(session(plainConnector(full), (s) => s.query('SELECT 1', LIMITS)))).toMatchObject({ kind: 'unavailable', outage: true, serverText: 'Too many connections' });

    const silent = await mock({ silent: true });
    const quick = createMysqlDriver({ connectTimeoutMs: 300 });
    const started = Date.now();
    const timeout = await caught(session(plainConnector(silent), (s) => s.query('SELECT 1', LIMITS), { driver: quick }));
    expect(timeout).toMatchObject({ kind: 'timeout', outage: true });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('C3 the password arithmetic matches what the manuals describe', () => {
    const nonce = Buffer.from('0123456789abcdefghij', 'latin1');
    // mysql_native_password: SHA1(password) XOR SHA1(nonce + SHA1(SHA1(password))), worked out here step by step.
    const sha1 = (...parts: Buffer[]): Buffer => parts.reduce((hash, part) => hash.update(part), createHash('sha1')).digest();
    const stage1 = sha1(Buffer.from('secret'));
    const mask = sha1(nonce, sha1(stage1));
    expect(nativePasswordScramble('secret', nonce)).toEqual(Buffer.from(stage1.map((byte, i) => byte ^ (mask[i] as number))));
    expect(nativePasswordScramble('secret', nonce)).toHaveLength(20);
    expect(cachingSha2Scramble('secret', nonce)).toHaveLength(32);
    expect(cachingSha2Scramble('secret', nonce)).not.toEqual(cachingSha2Scramble('secret', Buffer.from('0123456789abcdefghiJ', 'latin1')));
    // No password is an empty answer, not a hash of nothing.
    expect(nativePasswordScramble('', nonce)).toHaveLength(0);
    expect(cachingSha2Scramble('', nonce)).toHaveLength(0);
    // The public-key path: only the key's owner can read it, and what is inside is the password masked with the nonce.
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const locked = rsaEncryptedPassword('secret', nonce, keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    expect(locked).toHaveLength(256);
    expect(locked.includes(Buffer.from('secret'))).toBe(false);
    const plain = privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING }, locked);
    expect(Buffer.from(plain.map((byte, i) => byte ^ (nonce[i % nonce.length] as number))).toString('latin1')).toBe('secret\u0000');
    expect(() => rsaEncryptedPassword('secret', nonce, 'not a key')).toThrow(DbError);
  });
});

describe('C3 MySQL client against the scripted server: encryption', () => {
  it('C3 encrypts the connection and checks the certificate, then signs in', async () => {
    if (cert === null) return;
    const my = await mock({ auth: 'native', tls: cert });
    const result = await session(tlsConnector(my), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(my, createMysqlDriver({ ca: authority() })) });
    expect(result.rows).toEqual([[1]]);
    expect(my.sessions[0]).toMatchObject({ encrypted: true, signedIn: true });
  });

  it('C3 refuses a certificate it cannot check, or one for another name, before any sign-in, and says which certificate it was shown', async () => {
    if (cert === null) return;
    const my = await mock({ auth: 'native', tls: cert });
    const untrusted = await caught(session(tlsConnector(my), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(my, createMysqlDriver()) }));
    expect(untrusted.kind).toBe('tls');
    expect(untrusted.message).toContain('security certificate could not be checked');
    expect(untrusted.certificate?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(untrusted.certificate?.subject).toContain('db.shop.test');
    const wrongName = await caught(session(tlsConnector(my, { host: 'other.shop.test' }), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(my, createMysqlDriver({ ca: authority() })) }));
    expect(wrongName.kind).toBe('tls');
    // Neither got as far as a user name.
    expect(my.sessions).toEqual([]);
  });

  it('C3 "trust this certificate": the one certificate the owner chose is accepted, and any other is refused with a clear message', async () => {
    if (cert === null) return;
    const my = await mock({ auth: 'native', tls: cert });
    const noAuthority = hostDriver(my, createMysqlDriver());
    const seen = (await caught(session(tlsConnector(my), (s) => s.query('SELECT 1', LIMITS), { driver: noAuthority }))).certificate?.sha256 ?? '';
    const trusted = await session(tlsConnector(my, { tlsPinnedCertSha256: seen }), (s) => s.query('SELECT 1', LIMITS), { driver: noAuthority });
    expect(trusted.rows).toEqual([[1]]);
    expect(my.sessions.at(-1)).toMatchObject({ encrypted: true, signedIn: true });

    const before = my.sessions.length;
    const other = await caught(session(tlsConnector(my, { tlsPinnedCertSha256: 'ab'.repeat(32) }), (s) => s.query('SELECT 1', LIMITS), { driver: noAuthority }));
    expect(other).toMatchObject({ kind: 'tls', pinChanged: true });
    expect(other.message).toContain('is not the one you trusted for this connection');
    expect(other.certificate?.sha256).toBe(seen);
    // A pin is exact: even a certificate that would pass the usual check is refused when it is not the pinned one.
    const strict = await caught(session(tlsConnector(my, { tlsPinnedCertSha256: 'ab'.repeat(32) }), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(my, createMysqlDriver({ ca: authority() })) }));
    expect(strict.pinChanged).toBe(true);
    expect(my.sessions.length).toBe(before);
  });

  it('C3 a server without encryption is not talked to when encryption is required', async () => {
    const my = await mock({ auth: 'native' });
    const err = await caught(session(plainConnector(my, { tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS)));
    expect(err.kind).toBe('tls');
    expect(err.message).toContain('does not offer an encrypted connection');
    expect(my.sessions).toEqual([]);
  });

  it('C3 bytes that arrive before encryption starts stop the connection', async () => {
    if (cert === null) return;
    const my = await mock({ auth: 'native', tls: cert, earlyBytes: Buffer.from([7, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0]) });
    // The greeting and the extra bytes travel together; give them a moment to both arrive.
    const err = await caught(
      session(tlsConnector(my), (s) => s.query('SELECT 1', LIMITS), {
        driver: {
          connect: async (connector, credential, opts) => {
            const socket = net.connect({ host: '127.0.0.1', port: my.port });
            await new Promise<void>((resolve) => socket.once('connect', resolve));
            await new Promise((resolve) => setTimeout(resolve, 100));
            return createMysqlDriver({ ca: authority() }).connect(connector, credential, { ...opts, stream: socket });
          },
        },
      }),
    );
    expect(err).toMatchObject({ kind: 'tls', message: 'The connection was stopped: the server sent data before encryption started.' });
  });

  it('C3 "no encryption" is accepted only for an address on the owner’s own network', async () => {
    const my = await mock();
    for (const host of ['8.8.8.8', '2001:4860:4860::8888']) {
      const err = await caught(session(plainConnector(my, { host }), (s) => s.query('SELECT 1', LIMITS)));
      expect(err, host).toMatchObject({ kind: 'tls' });
      expect(err.message, host).toContain('only allowed for a database on your own network');
    }
    const publicName = createMysqlDriver({ lookup: () => Promise.resolve([{ address: '127.0.0.1' }, { address: '93.184.216.34' }]) });
    expect(await caught(session(plainConnector(my, { host: 'db.example.test' }), (s) => s.query('SELECT 1', LIMITS), { driver: publicName }))).toMatchObject({ kind: 'tls' });
    const privateName = createMysqlDriver({ lookup: () => Promise.resolve([{ address: '127.0.0.1' }]) });
    expect((await session(plainConnector(my, { host: 'db.office.test' }), (s) => s.query('SELECT 1', LIMITS), { driver: privateName })).rows).toEqual([[1]]);
    expect(my.connections).toBe(1);
  });
});

describe('C3 MySQL client against the scripted server: statements and limits', () => {
  it('C3 read mode makes the session read-only, wraps the statement in a read-only transaction with limits, and sends the SQL untouched', async () => {
    const my = await mock();
    const sql = '  SELECT id\n  FROM customers -- trailing note\n';
    my.on(sql, { columns: ['id'], rows: [['1']] });
    await session(plainConnector(my), (s) => s.query(sql, { maxRows: 50, timeoutMs: 7000 }));
    expect(my.received).toEqual(['SET SESSION sql_select_limit = 51, SESSION max_execution_time = 7000', 'SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', sql, 'ROLLBACK']);
    // MariaDB names its time limit differently, and counts it in seconds.
    const maria = await mock({ mariadb: true });
    await session(plainConnector(maria), (s) => s.query('SELECT 1', { maxRows: 50, timeoutMs: 7000 }));
    expect(maria.received[0]).toBe('SET SESSION sql_select_limit = 51, SESSION max_statement_time = 7.000');
  });

  it('C3 with changes allowed, one statement runs inside a transaction and is kept; a statement that ended the transaction itself is reported', async () => {
    const my = await mock();
    const sql = "UPDATE customers SET city = 'York' WHERE id = 1";
    my.on(sql, { affected: 1 });
    const result = await session(plainConnector(my), (s) => s.query(sql, LIMITS), { readOnly: false });
    expect(result).toEqual({ columns: [], rows: [], truncated: false, rowsAffected: 1 });
    expect(my.received).toEqual(['SET SESSION sql_select_limit = DEFAULT, SESSION max_execution_time = 5000', 'START TRANSACTION', sql, 'COMMIT']);

    const tricky = await mock();
    tricky.on(/UPDATE/, { affected: 1, endsTransaction: true });
    const err = await caught(session(plainConnector(tricky), (s) => s.query(sql, LIMITS), { readOnly: false }));
    expect(err.kind).toBe('statement');
    expect(err.message).toContain('ended the app’s transaction itself');
    expect(tricky.received).not.toContain('COMMIT');

    // A change to a table's structure is kept by this database at once: that is what the server does, and it is not an error.
    const ddl = await mock();
    ddl.on(/^ALTER TABLE/, { endsTransaction: true });
    expect(await session(plainConnector(ddl), (s) => s.query('ALTER TABLE customers ADD COLUMN phone VARCHAR(40)', LIMITS), { readOnly: false })).toMatchObject({ columns: [], rows: [] });
    expect(ddl.received).not.toContain('COMMIT');
  });

  it('C3 read mode notices a statement that left the read-only transaction', async () => {
    const my = await mock();
    my.on(/SELECT a/, { columns: ['a'], rows: [['1']], endsTransaction: true });
    const err = await caught(session(plainConnector(my), (s) => s.query('SELECT a', LIMITS)));
    expect(err).toMatchObject({ kind: 'statement', message: 'The statement was stopped: it tried to leave read-only mode.' });
  });

  it('C3 a query over the row limit is cut at the limit and reported; the server was told the limit', async () => {
    const my = await mock();
    my.on(/FROM numbers/, { columns: [{ name: 'n', type: 3, charset: 63 }, 'label'], generate: 100_000 });
    const result = await session(plainConnector(my), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 120, timeoutMs: 5000 }));
    expect(result.rows).toHaveLength(120);
    expect(result.rows[119]).toEqual([120, 'row 120']);
    expect(result.truncated).toBe(true);
    // The statement was sent as written (no LIMIT added). The server stopped one row past the limit, and the connection ended cleanly.
    expect(my.received).toEqual(['SET SESSION sql_select_limit = 121, SESSION max_execution_time = 5000', 'SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', 'SELECT n, label FROM numbers', 'ROLLBACK']);
    expect(my.sessions[0]?.rowsSent).toBe(121);
    await expect.poll(() => my.sessions[0]?.quit).toBe(true);

    const exact = await mock();
    exact.on(/FROM numbers/, { columns: ['n', 'label'], generate: 120 });
    const whole = await session(plainConnector(exact), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 120, timeoutMs: 5000 }));
    expect(whole.rows).toHaveLength(120);
    expect(whole.truncated).toBe(false);
  });

  it('C3 a statement with a larger LIMIT of its own is cut from this side: the rest is never read and the server is told to stop', async () => {
    const my = await mock();
    my.on(/LIMIT 100000/, { columns: ['n', 'label'], generate: 100_000, ignoreSelectLimit: true });
    const result = await session(plainConnector(my), (s) => s.query('SELECT n, label FROM numbers LIMIT 100000', { maxRows: 120, timeoutMs: 5000 }));
    expect(result.rows).toHaveLength(120);
    expect(result.truncated).toBe(true);
    await expect.poll(() => my.openSessions()).toBe(0);
    expect(my.sessions[0]?.rowsSent ?? 0).toBeLessThan(100_000);
    // A second connection signed in just to say "stop that one".
    await expect.poll(() => my.kills).toEqual([my.sessions[0]?.threadId]);
  });

  it('C3 a query over the time limit is stopped from this side and reported; the server is told to cancel', async () => {
    const my = await mock();
    my.on(/SLEEP/, { hang: true });
    const started = Date.now();
    const err = await caught(session(plainConnector(my), (s) => s.query('SELECT SLEEP(60)', { maxRows: 10, timeoutMs: 300 })));
    expect(err.kind).toBe('timeout');
    expect(err.outage).toBe(true);
    expect(err.message).toMatch(/^The statement was stopped: it ran longer than the limit/);
    expect(Date.now() - started).toBeLessThan(2500);
    await expect.poll(() => my.kills).toEqual([my.sessions[0]?.threadId]);
    await expect.poll(() => my.openSessions()).toBe(0);
  });

  it('C3 the server’s own time limit is reported the same way', async () => {
    for (const code of [3024, 1969, 1317]) {
      const my = await mock();
      my.on(/slow/, { delayMs: 30, error: { code, message: 'Query execution was interrupted' } });
      const err = await caught(session(plainConnector(my), (s) => s.query('SELECT slow', LIMITS)));
      expect(err, String(code)).toMatchObject({ kind: 'timeout', message: 'The statement was stopped: it ran longer than the time limit.' });
      expect(my.received.at(-1)).toBe('ROLLBACK');
    }
  });

  it('P-321 errors from the database are plain words with the server’s sentence beside them, and none looks like "no rows"', async () => {
    const cases: [number, string, string][] = [
      [1146, 'statement', 'The statement names a table that does not exist.'],
      [1054, 'statement', 'The statement names a column that does not exist.'],
      [1064, 'statement', 'The database could not understand the statement.'],
      [1142, 'permission', 'This database login is not allowed to do that.'],
      [1792, 'read-only', 'The database refused the statement: this connection can only read.'],
      [1062, 'statement', 'The database refused the change: it would break one of its own rules (for example a duplicate or a missing link).'],
      [1040, 'unavailable', 'The database server is not taking connections right now.'],
      [1045, 'auth', 'The database did not accept the user name or password.'],
      [1049, 'config', 'There is no database with that name on the server.'],
      [9999, 'statement', 'The database could not run the statement.'],
    ];
    for (const [code, kind, message] of cases) {
      const err = mysqlFailure(code, 'what the server said');
      expect([err.kind, err.message, err.serverText], String(code)).toEqual([kind, message, 'what the server said']);
    }
    const my = await mock();
    my.on(/nothing/, { columns: ['id'], rows: [] });
    my.on(/missing/, { error: { code: 1146, message: "Table 'shop.missing' doesn't exist" } });
    const empty = await session(plainConnector(my), (s) => s.query('SELECT nothing', LIMITS));
    expect(empty).toEqual({ columns: ['id'], rows: [], truncated: false });
    const err = await caught(session(plainConnector(my), (s) => s.query('SELECT missing', LIMITS)));
    expect(err).toMatchObject({ kind: 'statement', outage: false, serverText: "Table 'shop.missing' doesn't exist" });
  });

  it('C3 values come back as what they are: numbers, text, raw bytes, nothing', async () => {
    const my = await mock();
    my.on(/typed/, {
      columns: [
        { name: 'tiny', type: 1, charset: 63 },
        { name: 'i', type: 3, charset: 63 },
        { name: 'big', type: 8, charset: 63 },
        { name: 'huge', type: 8, charset: 63 },
        { name: 'f', type: 5, charset: 63 },
        { name: 'money', type: 246, charset: 63 },
        { name: 'day', type: 10, charset: 63 },
        { name: 'at', type: 12, charset: 63 },
        { name: 'bits', type: 16, charset: 63 },
        { name: 'doc', type: 245, charset: 63 },
        { name: 't', type: 253 },
        { name: 'blob', type: 252, charset: 63 },
        { name: 'n', type: 253 },
      ],
      rows: [['1', '42', '9007199254740991', '18446744073709551615', '1.5', '19.990', '2026-01-05', '2026-01-05 10:30:00', Buffer.from([1, 0]), '{"a": 1}', 'héllo 🙂', Buffer.from([0, 255, 1, 2]), null]],
    });
    const result = await session(plainConnector(my), (s) => s.query('SELECT typed', LIMITS));
    expect(result.rows).toEqual([[1, 42, 9007199254740991, '18446744073709551615', 1.5, '19.990', '2026-01-05', '2026-01-05 10:30:00', 256, '{"a": 1}', 'héllo 🙂', '[binary data, 4 bytes]', null]]);
  });

  it('C3 a very long value is cut for showing, and a value longer than 250 bytes is read whole', async () => {
    const my = await mock();
    my.on(/long/, { columns: ['a', 'b'], rows: [['x'.repeat(300), 'y'.repeat(70_000)]] });
    const result = await session(plainConnector(my), (s) => s.query('SELECT long', LIMITS));
    expect(result.rows[0]?.[0]).toBe('x'.repeat(300));
    expect(result.rows[0]?.[1]).toBe(`${'y'.repeat(2000)}… [68000 more characters]`);
  });

  it('C3 a server that asks for a file from this computer is not given one', async () => {
    const my = await mock();
    my.on(/LOAD DATA/, { localInfile: '/etc/passwd' });
    const err = await caught(session(plainConnector(my), (s) => s.query("LOAD DATA LOCAL INFILE 'x' INTO TABLE t", LIMITS), { readOnly: false }));
    expect(err).toMatchObject({ kind: 'statement', message: 'Loading a file from this computer into the database is not something this connection does.' });
    await expect.poll(() => my.openSessions()).toBe(0);
  });

  it('C3 schema browsing asks the catalogue inside a read-only transaction and puts tables, columns and keys together', async () => {
    const my = await mock();
    my.on(/information_schema\.TABLES/, { columns: ['TABLE_SCHEMA', 'TABLE_NAME'], rows: [['shop', 'customers'], ['shop', 'orders'], ['sales', 'targets']] });
    my.on(/information_schema\.COLUMNS/, {
      columns: ['TABLE_SCHEMA', 'TABLE_NAME', 'COLUMN_NAME', 'COLUMN_TYPE', 'IS_NULLABLE'],
      rows: [
        ['shop', 'customers', 'id', 'int', 'NO'],
        ['shop', 'customers', 'name', 'varchar(100)', 'NO'],
        ['shop', 'customers', 'email', 'varchar(200)', 'YES'],
        ['shop', 'orders', 'id', 'int', 'NO'],
        ['shop', 'orders', 'customer_id', 'int', 'NO'],
        ['sales', 'targets', 'month', 'date', 'YES'],
      ],
    });
    my.on(/KEY_COLUMN_USAGE/, {
      columns: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      rows: [
        ['shop', 'customers', 'id', 'p', null, null, null],
        ['shop', 'orders', 'id', 'p', null, null, null],
        ['shop', 'orders', 'customer_id', 'f', 'shop', 'customers', 'id'],
      ],
    });
    const schema = await session(plainConnector(my), (s) => s.schema());
    // Tables of the connection's own database are listed without a prefix; another database's keep theirs.
    expect(schema).toEqual({
      truncated: false,
      tables: [
        { name: 'customers', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }, { name: 'name', type: 'varchar(100)', nullable: false, primaryKey: false }, { name: 'email', type: 'varchar(200)', nullable: true, primaryKey: false }] },
        { name: 'orders', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }, { name: 'customer_id', type: 'int', nullable: false, primaryKey: false, references: 'customers.id' }] },
        { schema: 'sales', name: 'targets', columns: [{ name: 'month', type: 'date', nullable: true, primaryKey: false }] },
      ],
    });
    expect(my.received.slice(0, 3)).toEqual(['SET SESSION sql_select_limit = DEFAULT', 'SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY']);
    expect(my.received.at(-1)).toBe('ROLLBACK');
  });

  it('C3 lists at most 200 tables and says the list was cut', async () => {
    const my = await mock();
    my.on(/information_schema\.TABLES/, { columns: ['a', 'b'], rows: Array.from({ length: 201 }, (_, i) => ['shop', `t${String(i).padStart(3, '0')}`]) });
    my.on(/information_schema\.COLUMNS/, { columns: ['a', 'b', 'c', 'd', 'e'], rows: [] });
    my.on(/KEY_COLUMN_USAGE/, { columns: ['a'], rows: [] });
    const schema = await session(plainConnector(my), (s) => s.schema());
    expect(schema.tables).toHaveLength(200);
    expect(schema.truncated).toBe(true);
  });

  it('C3 stopping the call drops the connection and tells the server to stop the statement', async () => {
    const my = await mock();
    my.on(/SLEEP/, { hang: true });
    const abort = new AbortController();
    const s = await driver.connect(plainConnector(my), { dbPassword: PASSWORD }, { readOnly: true, signal: abort.signal });
    const running = s.query('SELECT SLEEP(60)', { maxRows: 1, timeoutMs: 60_000 });
    setTimeout(() => abort.abort(), 50);
    await expect(running).rejects.toMatchObject({ kind: 'cancelled' });
    await s.close();
    await expect.poll(() => my.kills.length).toBe(1);
    await expect.poll(() => my.openSessions()).toBe(0);
  });

  it('C3 something that is not a MySQL server, or a server that sends nonsense, is a plain error', async () => {
    const web = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    const err = await caught(session(plainConnector({ port: (web.address() as net.AddressInfo).port }), (s) => s.query('SELECT 1', LIMITS)));
    await new Promise((resolve) => web.close(resolve));
    expect(['protocol', 'unreachable']).toContain(err.kind);
    expect(err.outage).toBe(true);

    // A greeting cut short: every field is read with its bounds checked.
    const short = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.write(Buffer.from([6, 0, 0, 0, 10, 0x38, 0x2e, 0x34, 0, 1]));
    });
    await new Promise<void>((resolve) => short.listen(0, '127.0.0.1', resolve));
    const cut = await caught(session(plainConnector({ port: (short.address() as net.AddressInfo).port }), (s) => s.query('SELECT 1', LIMITS)));
    await new Promise((resolve) => short.close(resolve));
    expect(cut).toMatchObject({ kind: 'protocol', outage: true });
  });
});

// ---------------------------------------------------------------------------
// The same client against real servers, where the environment names them.
// ---------------------------------------------------------------------------

/** One hundred thousand rows without a table to hold them. */
const MANY_ROWS = (() => {
  const digits = '(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)';
  return `SELECT a.d + b.d * 10 + c.d * 100 + d.d * 1000 + e.d * 10000 AS n FROM ${digits} a, ${digits} b, ${digits} c, ${digits} d, ${digits} e`;
})();

describe.each(['mysql', 'mariadb'] as const)('C3 MySQL client against a real %s server', (flavour) => {
  let real: RealSqlServerResult = { available: false, reason: 'not started' };
  beforeAll(async () => {
    real = await startRealMysql(flavour);
    if (!real.available) console.warn(`[connectorsDb] real ${flavour} tests skipped: ${real.reason}`);
  }, 180_000);
  afterAll(async () => {
    if (real.available) await real.stop();
  }, 60_000);

  const realConnector = (extra: Partial<DatabaseConnector> = {}): DatabaseConnector => {
    if (!real.available) throw new Error('unavailable');
    return connectorOf({ engine: 'mysql', host: real.host, port: real.port, database: real.database, username: real.reader, tls: 'off', ...extra });
  };
  const readerPassword = (): string => (real.available ? real.readerPassword : '');
  const count = async (sql: string): Promise<unknown> => (real.available ? (await real.admin(sql)).rows[0]?.[0] : undefined);

  it('C3 signs in and reads rows', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const result = await session(realConnector(), (s) => s.query('SELECT id, name, email FROM customers ORDER BY id', LIMITS), { password: readerPassword() });
    expect(result.columns).toEqual(['id', 'name', 'email']);
    expect(result.rows).toEqual([[1, 'Ada Example', 'ada@example.test'], [2, 'Ben Sample', 'ben@example.test'], [3, "Cy O'Placeholder", null]]);
    // Which sign-in the server used for this login: MySQL 8's default is caching_sha2_password, MariaDB's is mysql_native_password.
    const plugin = await count(`SELECT plugin FROM mysql.user WHERE user = '${real.reader}'`);
    expect(plugin).toBe(flavour === 'mysql' ? 'caching_sha2_password' : 'mysql_native_password');
  });

  it('P-321 a wrong password, a wrong database and an empty answer are three different things', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    expect(await caught(session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: 'wrong' }))).toMatchObject({ kind: 'auth', message: 'The database did not accept the user name or password.' });
    expect(await caught(session(realConnector({ database: 'nope' }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }))).toMatchObject({ kind: 'config', outage: true });
    const empty = await session(realConnector(), (s) => s.query("SELECT id FROM customers WHERE city = 'Nowhere'", LIMITS), { password: readerPassword() });
    expect(empty).toEqual({ columns: ['id'], rows: [], truncated: false });
  });

  it('C3 read mode: the server itself refuses INSERT, UPDATE, DELETE and DDL, even for a login that may write', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const owner = realConnector({ username: real.owner });
    for (const sql of ["INSERT INTO customers (id, name) VALUES (99, 'x')", "UPDATE customers SET name = 'x'", 'DELETE FROM orders', 'CREATE TABLE t (a int)', 'DROP TABLE orders', 'TRUNCATE TABLE orders', 'ALTER TABLE orders ADD COLUMN x INT']) {
      const err = await caught(session(owner, (s) => s.query(sql, LIMITS), { password: real.ownerPassword }));
      expect(err.kind, sql).toBe('read-only');
    }
    expect(await count('SELECT COUNT(*) FROM customers')).toBe(3);
    expect(await count('SELECT COUNT(*) FROM orders')).toBe(4);
    expect(await count("SELECT COUNT(*) FROM customers WHERE name = 'x'")).toBe(0);
  });

  it('C3 read mode: several statements in one text, or an attempt to leave the transaction, change nothing', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const owner = realConnector({ username: real.owner });
    // The client never said it may send several statements, so the server reads the second one as a mistake in the first.
    for (const sql of ['SELECT 1; DELETE FROM orders', 'COMMIT; DELETE FROM orders', 'ROLLBACK; DELETE FROM orders; START TRANSACTION', "SELECT 1; COMMIT; UPDATE customers SET name = 'x'"]) {
      const err = await caught(session(owner, (s) => s.query(sql, LIMITS), { password: real.ownerPassword }));
      expect([err.kind, err.message], sql).toEqual(['statement', 'The database could not understand the statement.']);
    }
    // A lone COMMIT or ROLLBACK ends the app's transaction and is noticed. Nothing can follow it in the same call.
    for (const sql of ['COMMIT', 'ROLLBACK']) {
      expect((await caught(session(owner, (s) => s.query(sql, LIMITS), { password: real.ownerPassword }))).message, sql).toBe('The statement was stopped: it tried to leave read-only mode.');
    }
    // Lifting the session's read-only rule takes a statement of its own, and this server allows it. It buys nothing:
    // the transaction it ran in stays read-only, nothing can follow it in the same call, and the rule is set again
    // before the next statement, so a write that follows on the same connection is still refused by the server.
    const direct = createMysqlDriver({ connectTimeoutMs: 3000 });
    const s = await direct.connect(owner, { dbPassword: real.ownerPassword }, { readOnly: true, signal: never });
    try {
      await s.query('SET SESSION TRANSACTION READ WRITE', LIMITS);
      expect((await caught(s.query('DELETE FROM orders', LIMITS))).kind).toBe('read-only');
    } finally {
      await s.close();
    }
    expect(await count('SELECT COUNT(*) FROM orders')).toBe(4);
    expect(await count("SELECT COUNT(*) FROM customers WHERE name = 'x'")).toBe(0);
    // The statement classifier would have refused every one of these before the server ever saw it.
    for (const sql of ['COMMIT; DELETE FROM orders', 'COMMIT', 'SET SESSION TRANSACTION READ WRITE', 'DELETE FROM orders']) expect(classifyStatement(sql, 'mysql').class, sql).not.toBe('read');
  });

  it('C3 the read-only login cannot write even when asked to', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const err = await caught(session(realConnector(), (s) => s.query('DELETE FROM orders', LIMITS), { password: readerPassword(), readOnly: false }));
    expect(err).toMatchObject({ kind: 'permission', message: 'This database login is not allowed to do that.' });
    expect(await count('SELECT COUNT(*) FROM orders')).toBe(4);
  });

  it('C3 with changes allowed, one statement is committed and reports its rows; a text of two statements changes nothing', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const owner = realConnector({ username: real.owner });
    const done = await session(owner, (s) => s.query('UPDATE products SET price_cents = price_cents + 1 WHERE id IN (1, 2)', LIMITS), { password: real.ownerPassword, readOnly: false });
    expect(done.rowsAffected).toBe(2);
    expect(await count('SELECT price_cents FROM products WHERE id = 1')).toBe(451);
    const err = await caught(session(owner, (s) => s.query('UPDATE products SET price_cents = 1; UPDATE products SET price_cents = 2', LIMITS), { password: real.ownerPassword, readOnly: false }));
    expect(err).toMatchObject({ kind: 'statement', message: 'The database could not understand the statement.' });
    expect((await caught(session(owner, (s) => s.query('COMMIT', LIMITS), { password: real.ownerPassword, readOnly: false }))).message).toContain('ended the app’s transaction itself');
    expect(await count('SELECT price_cents FROM products WHERE id = 1')).toBe(451);
    // A rule of the database's own is reported as such, and the failed change is not kept.
    const duplicate = await caught(session(owner, (s) => s.query("INSERT INTO products (id, name, price_cents) VALUES (1, 'Again', 1)", LIMITS), { password: real.ownerPassword, readOnly: false }));
    expect(duplicate.message).toContain('it would break one of its own rules');
    // A change to a table's structure: this database keeps it at once, and the app says it ran.
    await session(owner, (s) => s.query('CREATE TABLE scratch (a INT)', LIMITS), { password: real.ownerPassword, readOnly: false });
    expect(await count("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'scratch'")).toBe(1);
    await session(owner, (s) => s.query('DROP TABLE scratch', LIMITS), { password: real.ownerPassword, readOnly: false });
  });

  it('C3 a query over the row limit is cut and reported, and the server stopped at the limit by itself', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const result = await session(realConnector(), (s) => s.query(MANY_ROWS, { maxRows: 300, timeoutMs: 10_000 }), { password: readerPassword() });
    expect(result.rows).toHaveLength(300);
    expect(result.truncated).toBe(true);
    // The same statement with a larger LIMIT of its own is not held by the server's limit: it is cut from this side.
    const own = await session(realConnector(), (s) => s.query(`${MANY_ROWS} LIMIT 100000`, { maxRows: 300, timeoutMs: 10_000 }), { password: readerPassword() });
    expect(own.rows).toHaveLength(300);
    expect(own.truncated).toBe(true);
    // A new call works straight away: nothing was left half-read.
    expect((await session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() })).rows).toEqual([[1]]);
  });

  it('C3 a query over the time limit is stopped at the limit and is not left running on the server', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const started = Date.now();
    // Counting a hundred million combinations takes far longer than a second.
    const slow = `SELECT COUNT(*) FROM (${MANY_ROWS}) x, (${MANY_ROWS}) y WHERE x.n + y.n < 0`;
    const err = await caught(session(realConnector(), (s) => s.query(slow, { maxRows: 10, timeoutMs: 1000 }), { password: readerPassword() }));
    expect(err.kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(6000);
    await expect.poll(async () => await count("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT COUNT(*) FROM (SELECT a.d%' AND COMMAND = 'Query'"), { timeout: 8000 }).toBe(0);
  }, 30_000);

  it('C3 a statement the server does not stop by itself is stopped from this side, with KILL QUERY on a second connection', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    // "As it is" mode sets no time limit at the server, so the only thing that can stop this wait is the client's own stop.
    const bare = createMysqlDriver({ unwrapped: true, connectTimeoutMs: 3000 });
    const started = Date.now();
    const err = await caught(session(realConnector(), (s) => s.query('SELECT SLEEP(30)', { maxRows: 10, timeoutMs: 800 }), { password: readerPassword(), driver: bare }));
    expect(err.kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(6000);
    // The connection was dropped at once; the statement is gone from the server because it was told to stop, well before its 30 seconds.
    await expect.poll(async () => await count("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT SLEEP(30)%'"), { timeout: 8000 }).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('C3 schema browsing with the read-only login: tables, columns, types and keys', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const schema = await session(realConnector(), (s) => s.schema(), { password: readerPassword() });
    expect(schema.truncated).toBe(false);
    expect(schema.tables.map((t) => t.name)).toEqual(['customers', 'orders', 'products']);
    const int = flavour === 'mysql' ? 'int' : 'int(11)';
    expect(schema.tables[1]?.columns).toEqual([
      { name: 'id', type: int, nullable: false, primaryKey: true },
      { name: 'customer_id', type: int, nullable: false, primaryKey: false, references: 'customers.id' },
      { name: 'product_id', type: int, nullable: false, primaryKey: false, references: 'products.id' },
      { name: 'quantity', type: int, nullable: false, primaryKey: false },
      { name: 'placed_on', type: 'varchar(10)', nullable: false, primaryKey: false },
      { name: 'note', type: 'text', nullable: true, primaryKey: false },
    ]);
  });

  it('C9 rows come back as data, untouched, in every script and type', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const result = await session(realConnector(), (s) => s.query('SELECT note FROM orders WHERE id IN (3, 4) ORDER BY id', LIMITS), { password: readerPassword() });
    expect(result.rows).toEqual([[INJECTION_NOTE], ['line one\nline two']]);
    const typed = await session(
      realConnector(),
      (s) =>
        s.query(
          "SELECT 'héllo 🙂 日本' AS t, 42 AS i, 9223372036854775807 AS big, 18446744073709551615 AS huge, 1.5e0 AS f, CAST(19.990 AS DECIMAL(10,3)) AS money, DATE '2026-01-05' AS day, TIMESTAMP '2026-01-05 10:30:00' AS at, CAST('abc' AS BINARY) AS raw, NULL AS n, REPEAT('x', 70000) AS longtext_value",
          LIMITS,
        ),
      { password: readerPassword() },
    );
    expect(typed.rows).toEqual([['héllo 🙂 日本', 42, '9223372036854775807', '18446744073709551615', 1.5, '19.990', '2026-01-05', '2026-01-05 10:30:00', '[binary data, 3 bytes]', null, `${'x'.repeat(2000)}… [68000 more characters]`]]);
  });

  it('C3 over an encrypted connection: a certificate the server made itself is refused until the owner trusts exactly that one', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    const refused = await caught(session(realConnector({ tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }));
    expect(refused.kind).toBe('tls');
    expect(refused.message).toContain('security certificate could not be checked');
    const seen = refused.certificate?.sha256 ?? '';
    expect(seen).toMatch(/^[0-9a-f]{64}$/);
    const pinned = realConnector({ tls: 'verify', tlsPinnedCertSha256: seen });
    const encrypted = await session(pinned, (s) => s.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'", LIMITS), { password: readerPassword() });
    expect(String(encrypted.rows[0]?.[1] ?? '')).not.toBe('');
    const other = await caught(session(realConnector({ tls: 'verify', tlsPinnedCertSha256: 'ab'.repeat(32) }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }));
    expect(other).toMatchObject({ kind: 'tls', pinChanged: true });
  });

  it('C3 caching_sha2_password when the server asks for the password itself: locked to its key without encryption, as it is inside encryption', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    if (flavour !== 'mysql') return ctx.skip('MariaDB signs in with mysql_native_password; caching_sha2_password is MySQL’s');
    // Forgetting what the server has cached makes it ask for the full exchange on the next sign-in.
    await real.admin('FLUSH PRIVILEGES');
    expect((await session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() })).rows).toEqual([[1]]);
    expect(await caught(session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: 'wrong' }))).toMatchObject({ kind: 'auth' });
    await real.admin('FLUSH PRIVILEGES');
    expect(await caught(session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: 'wrong' }))).toMatchObject({ kind: 'auth' });
    const seen = (await caught(session(realConnector({ tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }))).certificate?.sha256 ?? '';
    await real.admin('FLUSH PRIVILEGES');
    expect((await session(realConnector({ tls: 'verify', tlsPinnedCertSha256: seen }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() })).rows).toEqual([[1]]);
  });

  it('C3 sha256_password, with and without encryption', async (ctx) => {
    if (!real.available) return skipWithout(ctx, flavour, real.reason);
    if (real.sha256User === undefined || real.sha256Password === undefined) return ctx.skip('this server has no sha256_password sign-in');
    const login = { username: real.sha256User };
    expect((await session(realConnector(login), (s) => s.query('SELECT COUNT(*) FROM orders', LIMITS), { password: real.sha256Password })).rows).toEqual([[4]]);
    expect(await caught(session(realConnector(login), (s) => s.query('SELECT 1', LIMITS), { password: 'wrong' }))).toMatchObject({ kind: 'auth' });
    const seen = (await caught(session(realConnector({ tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }))).certificate?.sha256 ?? '';
    expect((await session(realConnector({ ...login, tls: 'verify', tlsPinnedCertSha256: seen }), (s) => s.query('SELECT 1', LIMITS), { password: real.sha256Password })).rows).toEqual([[1]]);
  });
});
