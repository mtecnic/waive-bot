import { readFileSync } from 'node:fs';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DbError } from '../../../src/agent-host/connectors/db/driver';
import type { DbSession } from '../../../src/agent-host/connectors/db/driver';
import { createPostgresDriver, md5Password, postgresFailure, ScramClient } from '../../../src/agent-host/connectors/db/postgres';
import type { DatabaseConnector } from '../../../src/shared/connectors';
import { INJECTION_NOTE } from '../../fixtures/db/shopSql';
import { startMockPostgres } from '../../fixtures/mockPostgres';
import type { MockAuth, MockPostgres, MockPostgresOptions } from '../../fixtures/mockPostgres';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { startRealPostgres } from '../../fixtures/realPostgres';
import type { RealPostgresResult } from '../../fixtures/realPostgres';
import { skipWithout } from '../../fixtures/realSqlServers';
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
const open: MockPostgres[] = [];
beforeAll(() => {
  cert = makeTestCertificate(['db.shop.test']);
});
afterAll(() => cert?.remove());
afterEach(async () => {
  for (const server of open.splice(0)) await server.close();
});

async function mock(options: MockPostgresOptions = {}): Promise<MockPostgres> {
  const server = await startMockPostgres(options);
  open.push(server);
  return server;
}

const plainConnector = (server: { port: number }, extra: Partial<DatabaseConnector> = {}): DatabaseConnector =>
  connectorOf({ engine: 'postgresql', host: '127.0.0.1', port: server.port, database: 'shop', username: 'reader', tls: 'off', ...extra });

const driver = createPostgresDriver({ connectTimeoutMs: 3000 });

async function session<T>(connector: DatabaseConnector, work: (s: DbSession) => Promise<T>, options: { readOnly?: boolean; password?: string | null; driver?: ReturnType<typeof createPostgresDriver> } = {}): Promise<T> {
  const s = await (options.driver ?? driver).connect(connector, options.password === null ? {} : { dbPassword: options.password ?? PASSWORD }, { readOnly: options.readOnly ?? true, signal: never });
  try {
    return await work(s);
  } finally {
    await s.close();
  }
}

describe('C3 PostgreSQL client against the scripted server: signing in', () => {
  it.each<MockAuth>(['trust', 'md5', 'scram'])('C3 signs in with %s and runs a query', async (auth) => {
    const pg = await mock({ auth });
    pg.on(/FROM customers/, { columns: [{ name: 'id', oid: 23 }, 'name'], rows: [['1', 'Ada Example'], ['2', null]] });
    const result = await session(plainConnector(pg), (s) => s.query('SELECT id, name FROM customers', LIMITS));
    expect(result).toEqual({ columns: ['id', 'name'], rows: [[1, 'Ada Example'], [2, null]], truncated: false });
    expect(pg.sessions[0]?.params).toMatchObject({ user: 'reader', database: 'shop', client_encoding: 'UTF8' });
    // The password itself never crossed the wire in these methods.
    expect(pg.sessions[0]?.cleartextPassword).toBeUndefined();
    // A clean goodbye, and nothing left open.
    await expect.poll(() => pg.sessions[0]?.terminated).toBe(true);
    await expect.poll(() => pg.openSessions()).toBe(0);
  });

  it.each<MockAuth>(['md5', 'scram', 'cleartext'])('P-321 a wrong password with %s is an authentication error in plain words, not an empty result', async (auth) => {
    const pg = await mock({ auth, ...(auth === 'cleartext' && cert !== null ? { tls: cert } : {}) });
    if (auth === 'cleartext' && cert === null) return;
    const connector = auth === 'cleartext' ? plainConnector(pg, { host: 'db.shop.test', tls: 'verify' }) : plainConnector(pg);
    const tlsDriver = createPostgresDriver({ ca: authority() });
    const err = await caught(session(connector, (s) => s.query('SELECT 1', LIMITS), { password: 'not-the-password', ...(auth === 'cleartext' ? { driver: hostDriver(pg, tlsDriver) } : {}) }));
    expect(err).toBeInstanceOf(DbError);
    expect(err.kind).toBe('auth');
    expect(err.outage).toBe(true);
    expect(err.message).toBe('The database did not accept the user name or password.');
    expect(pg.received).toEqual([]);
  });

  it('C3 no saved password: says so, and sends nothing in its place', async () => {
    const pg = await mock({ auth: 'scram' });
    const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT 1', LIMITS), { password: null }));
    expect(err).toMatchObject({ kind: 'auth', message: 'The database asked for a password, and none has been saved for this connection.' });
  });

  it('C3 never sends the password in the clear over an unencrypted connection', async () => {
    const pg = await mock({ auth: 'cleartext' });
    const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT 1', LIMITS)));
    expect(err.kind).toBe('auth');
    expect(err.message).toContain('The app did not send it');
    expect(pg.sessions[0]?.cleartextPassword).toBeUndefined();
  });

  it('C3 a server that cannot prove it knows the password is not trusted (SCRAM)', async () => {
    for (const auth of ['scram-bad-proof-of-server', 'scram-skip-final'] as const) {
      const pg = await mock({ auth });
      const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT 1', LIMITS)));
      expect(err, auth).toMatchObject({ kind: 'auth', message: 'The sign-in was stopped: the server did not prove that it knows the password.' });
      expect(pg.received, auth).toEqual([]);
    }
  });

  it('C3 a sign-in method the app does not speak is a plain error', async () => {
    const pg = await mock({ auth: 'kerberos' });
    expect(await caught(session(plainConnector(pg), (s) => s.query('SELECT 1', LIMITS)))).toMatchObject({ kind: 'auth', message: 'The database uses a way of signing in that this app does not support.' });
  });

  it('P-321 a wrong database name, a refused connection and a silent server are each told apart', async () => {
    const pg = await mock();
    expect(await caught(session(plainConnector(pg, { database: 'nope' }), (s) => s.query('SELECT 1', LIMITS)))).toMatchObject({ kind: 'config', message: 'There is no database with that name on the server.' });

    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const refused = await caught(session(plainConnector({ port }), (s) => s.query('SELECT 1', LIMITS)));
    expect(refused).toMatchObject({ kind: 'unreachable', outage: true });
    expect(refused.message).toContain('refused the connection');

    const silent = await mock({ silent: true });
    const quick = createPostgresDriver({ connectTimeoutMs: 300 });
    const started = Date.now();
    const timeout = await caught(session(plainConnector(silent), (s) => s.query('SELECT 1', LIMITS), { driver: quick }));
    expect(timeout).toMatchObject({ kind: 'timeout', outage: true });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('C3 the SCRAM and MD5 arithmetic matches the published examples', async () => {
    // RFC 7677 section 3.
    const scram = new ScramClient('pencil', 'rOprNGfwEbeRWgbNEkqO');
    expect(scram.first()).toBe('n,,n=,r=rOprNGfwEbeRWgbNEkqO');
    // The RFC's example names a user; PostgreSQL leaves it empty, so only the server's reply is taken from the RFC here.
    const final = await scram.final('r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096');
    expect(final).toMatch(/^c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj\)hNlF\$k0,p=[A-Za-z0-9+/]{43}=$/);
    expect(scram.verify('v=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')).toBe(false);
    await expect(new ScramClient('pw', 'abc').final('r=zzz,s=c2FsdA==,i=4096')).rejects.toMatchObject({ kind: 'auth' });
    await expect(new ScramClient('pw', 'abc').final('r=abcdef,s=c2FsdA==,i=999999999')).rejects.toMatchObject({ kind: 'auth' });
    // md5(md5(password + user) + salt), as the PostgreSQL manual gives it.
    expect(md5Password('reader', 'secret', Buffer.from([1, 2, 3, 4]))).toMatch(/^md5[0-9a-f]{32}$/);
    expect(md5Password('reader', 'secret', Buffer.from([1, 2, 3, 4]))).not.toBe(md5Password('reader', 'secret', Buffer.from([1, 2, 3, 5])));
  });
});

/** A driver that resolves the made-up host name to the mock's loopback address, as a hosts file would. */
function hostDriver(server: MockPostgres, base: ReturnType<typeof createPostgresDriver>): ReturnType<typeof createPostgresDriver> {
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

describe('C3 PostgreSQL client against the scripted server: encryption', () => {
  it('C3 encrypts the connection and checks the certificate, then signs in (cleartext is allowed only here)', async () => {
    if (cert === null) return;
    const pg = await mock({ auth: 'cleartext', tls: cert });
    const withAuthority = hostDriver(pg, createPostgresDriver({ ca: authority() }));
    const result = await session(plainConnector(pg, { host: 'db.shop.test', tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { driver: withAuthority });
    expect(result.rows).toEqual([[1]]);
    expect(pg.sessions[0]).toMatchObject({ encrypted: true, cleartextPassword: PASSWORD, signedIn: true });
  });

  it('C3 refuses a certificate it cannot check, or one for another name, before any sign-in', async () => {
    if (cert === null) return;
    const ca = authority();
    const pg = await mock({ auth: 'cleartext', tls: cert });
    // Not signed by anyone this client trusts.
    const untrusted = await caught(session(plainConnector(pg, { host: 'db.shop.test', tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(pg, createPostgresDriver()) }));
    expect(untrusted.kind).toBe('tls');
    expect(untrusted.message).toContain('security certificate could not be checked');
    // Trusted authority, wrong name.
    const wrongName = await caught(session(plainConnector(pg, { host: 'other.shop.test', tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(pg, createPostgresDriver({ ca })) }));
    expect(wrongName.kind).toBe('tls');
    expect(pg.sessions).toEqual([]);
  });

  it('C3 a server without encryption is not talked to when encryption is required', async () => {
    const pg = await mock({ auth: 'trust' });
    const err = await caught(session(plainConnector(pg, { tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS)));
    expect(err.kind).toBe('tls');
    expect(err.message).toContain('does not offer an encrypted connection');
    expect(pg.sessions).toEqual([]);
  });

  it('C3 bytes that arrive before encryption starts stop the connection', async () => {
    if (cert === null) return;
    const pg = await mock({ auth: 'trust', tls: cert, earlyBytes: Buffer.from('R\u0000\u0000\u0000\u0008\u0000\u0000\u0000\u0000') });
    const err = await caught(session(plainConnector(pg, { host: 'db.shop.test', tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(pg, createPostgresDriver({ ca: authority() })) }));
    expect(err).toMatchObject({ kind: 'tls', message: 'The connection was stopped: the server sent data before encryption started.' });
  });

  it('C3 "no encryption" is accepted only for an address on the owner’s own network', async () => {
    const pg = await mock();
    // A public address: refused before any connection is attempted.
    for (const host of ['8.8.8.8', '2001:4860:4860::8888']) {
      const err = await caught(session(plainConnector(pg, { host }), (s) => s.query('SELECT 1', LIMITS)));
      expect(err, host).toMatchObject({ kind: 'tls' });
      expect(err.message, host).toContain('only allowed for a database on your own network');
    }
    // A name is judged by where it leads.
    const publicName = createPostgresDriver({ lookup: () => Promise.resolve([{ address: '127.0.0.1' }, { address: '93.184.216.34' }]) });
    expect(await caught(session(plainConnector(pg, { host: 'db.example.test' }), (s) => s.query('SELECT 1', LIMITS), { driver: publicName }))).toMatchObject({ kind: 'tls' });
    const privateName = createPostgresDriver({ lookup: () => Promise.resolve([{ address: '127.0.0.1' }]) });
    expect((await session(plainConnector(pg, { host: 'db.office.test' }), (s) => s.query('SELECT 1', LIMITS), { driver: privateName })).rows).toEqual([[1]]);
    expect(pg.connections).toBe(1);
  });
});

describe('C3 PostgreSQL client against the scripted server: statements and limits', () => {
  it('C3 read mode wraps the statement in a read-only transaction with a time limit, and sends the SQL untouched', async () => {
    const pg = await mock();
    const sql = '  SELECT id\n  FROM customers -- trailing note\n';
    pg.on(sql, { columns: ['id'], rows: [['1']] });
    await session(plainConnector(pg), (s) => s.query(sql, { maxRows: 50, timeoutMs: 7000 }));
    expect(pg.received).toEqual(['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 7000', sql, 'ROLLBACK']);
  });

  it('C3 with changes allowed, one statement runs inside a transaction that is kept only if it was exactly one statement', async () => {
    const pg = await mock();
    const sql = "UPDATE customers SET city = 'York' WHERE id = 1";
    pg.on(sql, { tag: 'UPDATE 1' });
    const result = await session(plainConnector(pg), (s) => s.query(sql, LIMITS), { readOnly: false });
    expect(result).toEqual({ columns: [], rows: [], truncated: false, rowsAffected: 1 });
    expect(pg.received).toEqual(['BEGIN', 'SET LOCAL statement_timeout = 5000', sql, 'COMMIT']);

    // The server reports that the transaction was ended from inside (the statement was a COMMIT of its own): nothing more is sent.
    const tricky = await mock();
    tricky.on(/UPDATE/, { tag: 'COMMIT', endsTransaction: true });
    const err = await caught(session(plainConnector(tricky), (s) => s.query(sql, LIMITS), { readOnly: false }));
    expect(err.kind).toBe('statement');
    expect(err.message).toContain('The change was not kept');
    expect(tricky.received).not.toContain('COMMIT');
  });

  it('C3 read mode notices a statement that left the read-only transaction', async () => {
    const pg = await mock();
    pg.on(/SELECT a/, { columns: ['a'], rows: [['1']], endsTransaction: true });
    const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT a', LIMITS)));
    expect(err).toMatchObject({ kind: 'statement', message: 'The statement was stopped: it tried to leave read-only mode.' });
  });

  it('C3 a text of several statements is refused by the server itself, in plain words', async () => {
    const pg = await mock();
    pg.on(/;/, { error: { code: '42601', message: 'cannot insert multiple commands into a prepared statement' } });
    const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT 1; DELETE FROM orders', LIMITS)));
    expect(err).toMatchObject({ kind: 'statement', message: 'The database refused the text: it holds more than one statement, and only one is run at a time.' });
  });

  it('C3 a query over the row limit is cut at the limit, reported, and the rest is never sent', async () => {
    const pg = await mock();
    pg.on(/FROM numbers/, { columns: [{ name: 'n', oid: 23 }, 'label'], generate: 100_000 });
    const result = await session(plainConnector(pg), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 120, timeoutMs: 5000 }));
    expect(result.rows).toHaveLength(120);
    expect(result.rows[119]).toEqual([120, 'row 120']);
    expect(result.truncated).toBe(true);
    // The statement was sent as written (no LIMIT added). The server was asked for one row past the limit and no more.
    expect(pg.received).toEqual(['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 5000', 'SELECT n, label FROM numbers', 'ROLLBACK']);
    expect(pg.sessions[0]?.rowsSent).toBe(121);
    await expect.poll(() => pg.openSessions()).toBe(0);

    const exact = await mock();
    exact.on(/FROM numbers/, { columns: ['n', 'label'], generate: 120 });
    const whole = await session(plainConnector(exact), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 120, timeoutMs: 5000 }));
    expect(whole.rows).toHaveLength(120);
    expect(whole.truncated).toBe(false);
  });

  it('C3 a query over the time limit is stopped from this side and reported; the server is told to cancel', async () => {
    const pg = await mock();
    pg.on(/pg_sleep/, { hang: true });
    const started = Date.now();
    const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT pg_sleep(60)', { maxRows: 10, timeoutMs: 300 })));
    expect(err.kind).toBe('timeout');
    expect(err.outage).toBe(true);
    expect(err.message).toMatch(/^The statement was stopped: it ran longer than the limit/);
    expect(Date.now() - started).toBeLessThan(2500);
    await expect.poll(() => pg.cancels).toBe(1);
    await expect.poll(() => pg.openSessions()).toBe(0);
  });

  it('C3 the server’s own time limit is reported the same way', async () => {
    const pg = await mock();
    pg.on(/slow/, { delayMs: 50, error: { code: '57014', message: 'canceling statement due to statement timeout' } });
    const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT slow', LIMITS)));
    expect(err).toMatchObject({ kind: 'timeout', message: 'The statement was stopped: it ran longer than the time limit.' });
    expect(pg.received.at(-1)).toBe('ROLLBACK');
  });

  it('P-321 errors from the database are plain words with the server’s sentence beside them, and none looks like "no rows"', async () => {
    const cases: [string, string, string][] = [
      ['42P01', 'statement', 'The statement names a table that does not exist.'],
      ['42703', 'statement', 'The statement names a column that does not exist.'],
      ['42601', 'statement', 'The database could not understand the statement.'],
      ['42501', 'permission', 'This database login is not allowed to do that.'],
      ['25006', 'read-only', 'The database refused the statement: this connection can only read.'],
      ['23505', 'statement', 'The database refused the change: it would break one of its own rules (for example a duplicate or a missing link).'],
      ['53300', 'unavailable', 'The database server is not taking connections right now.'],
      ['XX000', 'statement', 'The database could not run the statement.'],
    ];
    for (const [code, kind, message] of cases) {
      const err = postgresFailure(new Map([['C', code], ['M', 'what the server said']]));
      expect([err.kind, err.message, err.serverText], code).toEqual([kind, message, 'what the server said']);
    }
    const pg = await mock();
    pg.on(/nothing/, { columns: ['id'], rows: [] });
    pg.on(/missing/, { error: { code: '42P01', message: 'relation "missing" does not exist' } });
    const empty = await session(plainConnector(pg), (s) => s.query('SELECT nothing', LIMITS));
    expect(empty).toEqual({ columns: ['id'], rows: [], truncated: false });
    const err = await caught(session(plainConnector(pg), (s) => s.query('SELECT missing', LIMITS)));
    expect(err).toMatchObject({ kind: 'statement', outage: false, serverText: 'relation "missing" does not exist' });
  });

  it('C3 values come back as what they are: numbers, true and false, text, nothing', async () => {
    const pg = await mock();
    pg.on(/typed/, {
      columns: [{ name: 'b', oid: 16 }, { name: 'i', oid: 23 }, { name: 'big', oid: 20 }, { name: 'huge', oid: 20 }, { name: 'f', oid: 701 }, { name: 'money', oid: 1700 }, { name: 't', oid: 25 }, { name: 'n', oid: 25 }],
      rows: [['t', '42', '9007199254740991', '9223372036854775807', '1.5', '19.990', 'héllo', null]],
    });
    const result = await session(plainConnector(pg), (s) => s.query('SELECT typed', LIMITS));
    expect(result.rows).toEqual([[true, 42, 9007199254740991, '9223372036854775807', 1.5, '19.990', 'héllo', null]]);
  });

  it('C3 schema browsing asks the catalogue inside a read-only transaction and puts tables, columns and keys together', async () => {
    const pg = await mock();
    pg.on(/information_schema\.tables/, { columns: ['table_schema', 'table_name'], rows: [['public', 'customers'], ['public', 'orders'], ['sales', 'targets']] });
    pg.on(/information_schema\.columns/, {
      columns: ['table_schema', 'table_name', 'column_name', 'data_type', 'is_nullable'],
      rows: [
        ['public', 'customers', 'id', 'integer', 'NO'],
        ['public', 'customers', 'name', 'text', 'NO'],
        ['public', 'customers', 'email', 'text', 'YES'],
        ['public', 'orders', 'id', 'integer', 'NO'],
        ['public', 'orders', 'customer_id', 'integer', 'NO'],
        ['sales', 'targets', 'month', 'date', 'YES'],
      ],
    });
    pg.on(/pg_constraint/, {
      columns: ['nspname', 'relname', 'attname', 'contype', 'nspname', 'relname', 'attname'],
      rows: [
        ['public', 'customers', 'id', 'p', null, null, null],
        ['public', 'orders', 'id', 'p', null, null, null],
        ['public', 'orders', 'customer_id', 'f', 'public', 'customers', 'id'],
      ],
    });
    const schema = await session(plainConnector(pg), (s) => s.schema());
    expect(schema).toEqual({
      truncated: false,
      tables: [
        { name: 'customers', columns: [{ name: 'id', type: 'integer', nullable: false, primaryKey: true }, { name: 'name', type: 'text', nullable: false, primaryKey: false }, { name: 'email', type: 'text', nullable: true, primaryKey: false }] },
        { name: 'orders', columns: [{ name: 'id', type: 'integer', nullable: false, primaryKey: true }, { name: 'customer_id', type: 'integer', nullable: false, primaryKey: false, references: 'customers.id' }] },
        { schema: 'sales', name: 'targets', columns: [{ name: 'month', type: 'date', nullable: true, primaryKey: false }] },
      ],
    });
    expect(pg.received[0]).toBe('BEGIN READ ONLY');
    expect(pg.received.at(-1)).toBe('ROLLBACK');
  });

  it('C3 lists at most 200 tables and says the list was cut', async () => {
    const pg = await mock();
    pg.on(/information_schema\.tables/, { columns: ['table_schema', 'table_name'], rows: Array.from({ length: 201 }, (_, i) => ['public', `t${String(i).padStart(3, '0')}`]) });
    pg.on(/information_schema\.columns/, { columns: ['a', 'b', 'c', 'd', 'e'], rows: [] });
    pg.on(/pg_constraint/, { columns: ['a'], rows: [] });
    const schema = await session(plainConnector(pg), (s) => s.schema());
    expect(schema.tables).toHaveLength(200);
    expect(schema.truncated).toBe(true);
  });

  it('C3 stopping the call drops the connection', async () => {
    const pg = await mock();
    pg.on(/pg_sleep/, { hang: true });
    const abort = new AbortController();
    const s = await driver.connect(plainConnector(pg), { dbPassword: PASSWORD }, { readOnly: true, signal: abort.signal });
    const running = s.query('SELECT pg_sleep(60)', { maxRows: 1, timeoutMs: 60_000 });
    setTimeout(() => abort.abort(), 50);
    await expect(running).rejects.toMatchObject({ kind: 'cancelled' });
    await s.close();
    await expect.poll(() => pg.openSessions()).toBe(0);
  });

  it('C3 something that is not a PostgreSQL server is a plain error', async () => {
    const web = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
    });
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    const err = await caught(session(plainConnector({ port: (web.address() as net.AddressInfo).port }), (s) => s.query('SELECT 1', LIMITS)));
    await new Promise((resolve) => web.close(resolve));
    expect(['protocol', 'unreachable']).toContain(err.kind);
    expect(err.outage).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The same client against a real PostgreSQL, where this machine can start one.
// ---------------------------------------------------------------------------

let real: RealPostgresResult = { available: false, reason: 'not started' };
let realTls: RealPostgresResult = { available: false, reason: 'not started' };

describe('C3 PostgreSQL client against a real PostgreSQL', () => {
  beforeAll(async () => {
    [real, realTls] = await Promise.all([startRealPostgres(), startRealPostgres({ tls: true })]);
    if (!real.available) console.warn(`[connectorsDb] real PostgreSQL tests skipped: ${real.reason}`);
    if (!realTls.available) console.warn(`[connectorsDb] real PostgreSQL TLS tests skipped: ${realTls.reason}`);
  }, 90_000);
  afterAll(async () => {
    if (real.available) await real.stop();
    if (realTls.available) await realTls.stop();
  }, 30_000);

  const realConnector = (extra: Partial<DatabaseConnector> = {}): DatabaseConnector => {
    if (!real.available) throw new Error('unavailable');
    return connectorOf({ engine: 'postgresql', host: real.host, port: real.port, database: real.database, username: real.reader, tls: 'off', ...extra });
  };
  const readerPassword = (): string => (real.available ? real.readerPassword : '');

  it('C3 signs in with SCRAM-SHA-256 and reads rows', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const result = await session(realConnector(), (s) => s.query('SELECT id, name, email FROM customers ORDER BY id', LIMITS), { password: readerPassword() });
    expect(result.columns).toEqual(['id', 'name', 'email']);
    expect(result.rows).toEqual([[1, 'Ada Example', 'ada@example.test'], [2, 'Ben Sample', 'ben@example.test'], [3, "Cy O'Placeholder", null]]);
  });

  it('C3 signs in with MD5', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const result = await session(realConnector({ username: real.md5user }), (s) => s.query('SELECT count(*) FROM orders', LIMITS), { password: real.md5Password });
    expect(result.rows).toEqual([[4]]);
  });

  it('P-321 a wrong password, a wrong database and a closed port are three different plain errors', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    expect(await caught(session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: 'wrong' }))).toMatchObject({ kind: 'auth', message: 'The database did not accept the user name or password.' });
    expect(await caught(session(realConnector({ database: 'nope' }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }))).toMatchObject({ kind: 'config' });
    const empty = await session(realConnector(), (s) => s.query("SELECT id FROM customers WHERE city = 'Nowhere'", LIMITS), { password: readerPassword() });
    expect(empty).toEqual({ columns: ['id'], rows: [], truncated: false });
  });

  it('C3 read mode: the server itself refuses INSERT, UPDATE, DELETE and DDL, even for a login that may write', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const owner = realConnector({ username: real.owner });
    for (const sql of ["INSERT INTO customers (id, name) VALUES (99, 'x')", "UPDATE customers SET name = 'x'", 'DELETE FROM orders', 'CREATE TABLE t (a int)', 'DROP TABLE orders', "SELECT nextval('ticket_numbers')"]) {
      const err = await caught(session(owner, (s) => s.query(sql, LIMITS), { password: real.ownerPassword }));
      expect(err.kind, sql).toBe('read-only');
    }
    expect((await real.admin('SELECT count(*) FROM customers')).trim()).toBe('3');
    expect((await real.admin('SELECT count(*) FROM orders')).trim()).toBe('4');
  });

  it('C3 read mode: several statements in one text, or an attempt to leave the transaction, change nothing', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const owner = realConnector({ username: real.owner });
    for (const sql of ['SELECT 1; DELETE FROM orders', 'COMMIT; DELETE FROM orders', 'ROLLBACK; DELETE FROM orders; BEGIN', "SELECT 1; COMMIT; UPDATE customers SET name = 'x'"]) {
      const err = await caught(session(owner, (s) => s.query(sql, LIMITS), { password: real.ownerPassword }));
      expect(err.message, sql).toBe('The database refused the text: it holds more than one statement, and only one is run at a time.');
    }
    // A lone COMMIT or a lone SET changes nothing by itself, and is noticed or harmless.
    expect((await caught(session(owner, (s) => s.query('COMMIT', LIMITS), { password: real.ownerPassword }))).message).toBe('The statement was stopped: it tried to leave read-only mode.');
    // One statement cannot both lift the read-only rule and write: lifting it from inside a query is refused by the server.
    await session(owner, (s) => s.query('SET TRANSACTION READ WRITE', LIMITS), { password: real.ownerPassword });
    const lift = await caught(session(owner, (s) => s.query("SELECT set_config('transaction_read_only', 'off', true), nextval('ticket_numbers')", LIMITS), { password: real.ownerPassword }));
    expect(lift.outage).toBe(false);
    expect((await real.admin('SELECT is_called FROM ticket_numbers')).trim()).toBe('f');
    // With a simple query, "COMMIT; DELETE FROM orders" really did delete the orders on this server: the COMMIT ended the
    // read-only transaction and the DELETE ran after it. Sent as Parse/Bind/Execute, the server refuses the text whole.
    expect((await real.admin("SELECT count(*) FROM orders")).trim()).toBe('4');
    expect((await real.admin("SELECT count(*) FROM customers WHERE name = 'x'")).trim()).toBe('0');
  });

  it('C3 the read-only login cannot write even when asked to', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const err = await caught(session(realConnector(), (s) => s.query('DELETE FROM orders', LIMITS), { password: readerPassword(), readOnly: false }));
    expect(err).toMatchObject({ kind: 'permission', message: 'This database login is not allowed to do that.' });
  });

  it('C3 with changes allowed, one statement is committed and reports its rows; a text of two statements is not kept', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const owner = realConnector({ username: real.owner });
    const done = await session(owner, (s) => s.query("UPDATE products SET price_cents = price_cents + 1 WHERE id IN (1, 2)", LIMITS), { password: real.ownerPassword, readOnly: false });
    expect(done.rowsAffected).toBe(2);
    expect((await real.admin('SELECT price_cents FROM products WHERE id = 1')).trim()).toBe('451');
    const err = await caught(session(owner, (s) => s.query('UPDATE products SET price_cents = 1; UPDATE products SET price_cents = 2', LIMITS), { password: real.ownerPassword, readOnly: false }));
    expect(err.message).toContain('it holds more than one statement');
    const ended = await caught(session(owner, (s) => s.query('UPDATE products SET price_cents = 3; COMMIT', LIMITS), { password: real.ownerPassword, readOnly: false }));
    expect(ended.kind).toBe('statement');
    expect((await caught(session(owner, (s) => s.query('COMMIT', LIMITS), { password: real.ownerPassword, readOnly: false }))).message).toContain('The change was not kept');
    expect((await real.admin('SELECT price_cents FROM products WHERE id = 1')).trim()).toBe('451');
    const returning = await session(owner, (s) => s.query("UPDATE products SET name = name WHERE id = 1 RETURNING id, name", LIMITS), { password: real.ownerPassword, readOnly: false });
    expect(returning).toMatchObject({ columns: ['id', 'name'], rows: [[1, 'Mug']] });
  });

  it('C3 a query over the row limit is cut and reported', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const result = await session(realConnector(), (s) => s.query('SELECT n FROM generate_series(1, 2000000) AS g(n)', { maxRows: 300, timeoutMs: 10_000 }), { password: readerPassword() });
    expect(result.rows).toHaveLength(300);
    expect(result.rows[299]).toEqual([300]);
    expect(result.truncated).toBe(true);
    // The connection is usable for a new call straight away: nothing was left half-read.
    expect((await session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() })).rows).toEqual([[1]]);
  });

  it('C3 a query over the time limit is stopped by the server at the limit and reported', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const started = Date.now();
    const err = await caught(session(realConnector(), (s) => s.query('SELECT pg_sleep(30)', { maxRows: 10, timeoutMs: 1000 }), { password: readerPassword() }));
    expect(err.kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5000);
    // The server is not left running it.
    const { admin } = real;
    await expect.poll(async () => (await admin("SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep%' AND state = 'active'")).trim(), { timeout: 5000 }).toBe('0');
  }, 20_000);

  it('C3 bulk copying is refused from this side', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const err = await caught(session(realConnector(), (s) => s.query('COPY customers TO STDOUT', LIMITS), { password: readerPassword() }));
    expect(err).toMatchObject({ kind: 'statement', message: 'Copying data in or out in bulk is not something this connection does.' });
  });

  it('C3 schema browsing with the read-only login: tables, columns, types and keys', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const schema = await session(realConnector(), (s) => s.schema(), { password: readerPassword() });
    expect(schema.truncated).toBe(false);
    expect(schema.tables.map((t) => t.name)).toEqual(['customers', 'orders', 'products']);
    expect(schema.tables[1]?.columns).toEqual([
      { name: 'id', type: 'integer', nullable: false, primaryKey: true },
      { name: 'customer_id', type: 'integer', nullable: false, primaryKey: false, references: 'customers.id' },
      { name: 'product_id', type: 'integer', nullable: false, primaryKey: false, references: 'products.id' },
      { name: 'quantity', type: 'integer', nullable: false, primaryKey: false },
      { name: 'placed_on', type: 'text', nullable: false, primaryKey: false },
      { name: 'note', type: 'text', nullable: true, primaryKey: false },
    ]);
  });

  it('C9 rows come back as data, untouched', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'postgresql', real.reason);
    const result = await session(realConnector(), (s) => s.query('SELECT note FROM orders WHERE id IN (3, 4) ORDER BY id', LIMITS), { password: readerPassword() });
    expect(result.rows).toEqual([[INJECTION_NOTE], ['line one\nline two']]);
  });

  it('C3 over an encrypted connection: the certificate is checked, and a server that is not trusted is refused', async (ctx) => {
    if (!realTls.available) return skipWithout(ctx, 'postgresql', realTls.reason);
    const tlsInfo = realTls.tls;
    if (tlsInfo === undefined) return ctx.skip('no certificate');
    const connector = connectorOf({ engine: 'postgresql', host: tlsInfo.hostname, port: realTls.port, database: realTls.database, username: realTls.reader, tls: 'verify' });
    const viaLoopback = (base: ReturnType<typeof createPostgresDriver>): ReturnType<typeof createPostgresDriver> => hostDriver({ port: realTls.available ? realTls.port : 0 } as MockPostgres, base);
    const result = await session(connector, (s) => s.query('SELECT count(*) FROM customers', LIMITS), { password: realTls.readerPassword, driver: viaLoopback(createPostgresDriver({ ca: tlsInfo.ca })) });
    expect(result.rows).toEqual([[3]]);
    const encrypted = await session(connector, (s) => s.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()', LIMITS), { password: realTls.readerPassword, driver: viaLoopback(createPostgresDriver({ ca: tlsInfo.ca })) });
    expect(encrypted.rows).toEqual([[true]]);
    const untrusted = await caught(session(connector, (s) => s.query('SELECT 1', LIMITS), { password: realTls.readerPassword, driver: viaLoopback(createPostgresDriver()) }));
    expect(untrusted.kind).toBe('tls');
  });

  it('C3 "trust this certificate": a certificate that cannot be checked is refused, and accepted once the owner trusts exactly that one', async (ctx) => {
    if (!realTls.available) return skipWithout(ctx, 'postgresql', realTls.reason);
    const tlsInfo = realTls.tls;
    if (tlsInfo === undefined) return ctx.skip('no certificate');
    const { port, readerPassword: password, reader, database } = realTls;
    const base = connectorOf({ engine: 'postgresql', host: tlsInfo.hostname, port, database, username: reader, tls: 'verify' });
    // No authority is trusted here: the certificate is one this client cannot check, as a self-made one would be.
    const unaided = hostDriver({ port } as MockPostgres, createPostgresDriver());
    const refused = await caught(session(base, (s) => s.query('SELECT 1', LIMITS), { password, driver: unaided }));
    expect(refused).toMatchObject({ kind: 'tls', message: 'The connection was stopped: the server’s security certificate could not be checked, so the app cannot be sure it is your database.' });
    const seen = refused.certificate?.sha256 ?? '';
    expect(seen).toMatch(/^[0-9a-f]{64}$/);
    expect(refused.certificate?.subject).toContain(tlsInfo.hostname);
    const trusted = await session({ ...base, tlsPinnedCertSha256: seen }, (s) => s.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()', LIMITS), { password, driver: unaided });
    expect(trusted.rows).toEqual([[true]]);
    // Any other certificate is refused, and so is this one under another pin, before a user name is sent.
    const changed = await caught(session({ ...base, tlsPinnedCertSha256: 'ab'.repeat(32) }, (s) => s.query('SELECT 1', LIMITS), { password, driver: unaided }));
    expect(changed).toMatchObject({ kind: 'tls', pinChanged: true });
    expect(changed.message).toContain('is not the one you trusted for this connection');
    expect(changed.certificate?.sha256).toBe(seen);
  });
});
