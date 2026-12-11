import { readFileSync } from 'node:fs';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { classifyStatement } from '../../../src/agent-host/connectors/db/classify';
import type { DatabaseDriver, DbError, DbSession } from '../../../src/agent-host/connectors/db/driver';
import { createMssqlDriver, mssqlFailure, scramblePassword } from '../../../src/agent-host/connectors/db/mssql';
import type { DatabaseConnector } from '../../../src/shared/connectors';
import { INJECTION_NOTE } from '../../fixtures/db/shopSql';
import { col, COLLATION_CYRILLIC, COLLATION_UTF8, startMockTds, val } from '../../fixtures/mockTds';
import type { MockTds, MockTdsOptions } from '../../fixtures/mockTds';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { skipWithout, startRealMssql } from '../../fixtures/realSqlServers';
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
const open: MockTds[] = [];
beforeAll(() => {
  cert = makeTestCertificate(['db.shop.test']);
});
afterAll(() => cert?.remove());
afterEach(async () => {
  for (const server of open.splice(0)) await server.close();
});

async function mock(options: MockTdsOptions = {}): Promise<MockTds> {
  const server = await startMockTds(options);
  open.push(server);
  return server;
}

const plainConnector = (server: { port: number }, extra: Partial<DatabaseConnector> = {}): DatabaseConnector =>
  connectorOf({ engine: 'mssql', host: '127.0.0.1', port: server.port, database: 'shop', username: 'reader', tls: 'off', ...extra });
const tlsConnector = (server: { port: number }, extra: Partial<DatabaseConnector> = {}): DatabaseConnector => plainConnector(server, { host: 'db.shop.test', tls: 'verify', ...extra });

const driver = createMssqlDriver({ connectTimeoutMs: 3000 });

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

const UNDO = 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION';

describe('C3 SQL Server client against the scripted server: signing in', () => {
  it('C3 signs in with a SQL Server user name and password and runs a query', async () => {
    const ms = await mock();
    ms.on(/FROM customers/, { columns: [col.int('id'), col.nvarchar('name')], rows: [[val.int(1), val.nvarchar('Ada Example')], [val.int(2), val.nvarchar(null)]] });
    const result = await session(plainConnector(ms), (s) => s.query('SELECT id, name FROM customers', LIMITS));
    expect(result).toEqual({ columns: ['id', 'name'], rows: [[1, 'Ada Example'], [2, null]], truncated: false });
    // TDS 7.4, the right login, the app's name, and not this computer's name.
    expect(ms.sessions[0]).toMatchObject({ user: 'reader', database: 'shop', password: PASSWORD, tdsVersion: 0x74000004, appName: 'waivebot', hostName: 'waivebot', serverName: '127.0.0.1', signedIn: true, encrypted: false, encryptionAsked: 2 });
    await expect.poll(() => ms.openSessions()).toBe(0);
  });

  it('C3 the password is scrambled the way the protocol says (which hides nothing: encryption is what protects it)', () => {
    // Each byte: the two halves swapped, then XOR 0xA5. "a" is 0x61 0x00 in UTF-16.
    expect(scramblePassword('a')).toEqual(Buffer.from([0x16 ^ 0xa5, 0x00 ^ 0xa5]));
    expect(scramblePassword('')).toHaveLength(0);
    expect(scramblePassword('pässword🙂')).toHaveLength(20);
  });

  it('P-321 a wrong password, a wrong database, no password, a refused connection and a silent server are each told apart', async () => {
    const ms = await mock();
    const wrong = await caught(session(plainConnector(ms), (s) => s.query('SELECT 1', LIMITS), { password: 'not-the-password' }));
    expect(wrong).toMatchObject({ kind: 'auth', outage: true, message: 'The database did not accept the user name or password.' });
    expect(await caught(session(plainConnector(ms, { database: 'nope' }), (s) => s.query('SELECT 1', LIMITS)))).toMatchObject({ kind: 'config', outage: true });
    expect(await caught(session(plainConnector(ms), (s) => s.query('SELECT 1', LIMITS), { password: null }))).toMatchObject({ kind: 'auth', message: 'The database asked for a password, and none has been saved for this connection.' });
    expect(ms.received).toEqual([]);

    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const refused = await caught(session(plainConnector({ port }), (s) => s.query('SELECT 1', LIMITS)));
    expect(refused).toMatchObject({ kind: 'unreachable', outage: true });

    const silent = await mock({ silent: true });
    const quick = createMssqlDriver({ connectTimeoutMs: 300 });
    const started = Date.now();
    expect(await caught(session(plainConnector(silent), (s) => s.query('SELECT 1', LIMITS), { driver: quick }))).toMatchObject({ kind: 'timeout', outage: true });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('C3 a server that sends the app on to another server is a plain error, not followed', async () => {
    const ms = await mock({ routing: true });
    const err = await caught(session(plainConnector(ms), (s) => s.query('SELECT 1', LIMITS)));
    expect(err.kind).toBe('unavailable');
    expect(err.message).toContain('asked the app to connect to a different server');
    expect(ms.received).toEqual([]);
  });

  it('C3 something that is not a SQL Server is a plain error', async () => {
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

describe('C3 SQL Server client against the scripted server: encryption', () => {
  it('C3 encrypts inside the pre-login packets, checks the certificate, then signs in over the encrypted line', async () => {
    if (cert === null) return;
    const ms = await mock({ tls: cert });
    const result = await session(tlsConnector(ms), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(ms, createMssqlDriver({ ca: authority() })) });
    expect(result.rows).toEqual([[1]]);
    expect(ms.sessions[0]).toMatchObject({ encrypted: true, signedIn: true, encryptionAsked: 1, password: PASSWORD });
  });

  it('C3 refuses a certificate it cannot check, or one for another name, before any sign-in, and says which certificate it was shown', async () => {
    if (cert === null) return;
    const ms = await mock({ tls: cert });
    const untrusted = await caught(session(tlsConnector(ms), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(ms, createMssqlDriver()) }));
    expect(untrusted.kind).toBe('tls');
    expect(untrusted.message).toContain('security certificate could not be checked');
    expect(untrusted.certificate?.sha256).toMatch(/^[0-9a-f]{64}$/);
    const wrongName = await caught(session(tlsConnector(ms, { host: 'other.shop.test' }), (s) => s.query('SELECT 1', LIMITS), { driver: hostDriver(ms, createMssqlDriver({ ca: authority() })) }));
    expect(wrongName.kind).toBe('tls');
    // Neither got as far as a sign-in message.
    expect(ms.sessions).toEqual([]);
  });

  it('C3 "trust this certificate": the one certificate the owner chose is accepted, and any other is refused with a clear message', async () => {
    if (cert === null) return;
    const ms = await mock({ tls: cert });
    const noAuthority = hostDriver(ms, createMssqlDriver());
    const seen = (await caught(session(tlsConnector(ms), (s) => s.query('SELECT 1', LIMITS), { driver: noAuthority }))).certificate?.sha256 ?? '';
    const trusted = await session(tlsConnector(ms, { tlsPinnedCertSha256: seen }), (s) => s.query('SELECT 1', LIMITS), { driver: noAuthority });
    expect(trusted.rows).toEqual([[1]]);
    const before = ms.sessions.length;
    const other = await caught(session(tlsConnector(ms, { tlsPinnedCertSha256: 'ab'.repeat(32) }), (s) => s.query('SELECT 1', LIMITS), { driver: noAuthority }));
    expect(other).toMatchObject({ kind: 'tls', pinChanged: true });
    expect(other.message).toContain('is not the one you trusted for this connection');
    expect(ms.sessions.length).toBe(before);
  });

  it('C3 a server without encryption is not talked to when encryption is required, and one that insists on it is not talked to without', async () => {
    const plain = await mock();
    const err = await caught(session(plainConnector(plain, { tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS)));
    expect(err.kind).toBe('tls');
    expect(err.message).toContain('does not offer an encrypted connection');
    expect(plain.sessions).toEqual([]);

    const strict = await mock({ encryption: 'required' });
    const insists = await caught(session(plainConnector(strict), (s) => s.query('SELECT 1', LIMITS)));
    expect(insists.kind).toBe('tls');
    expect(insists.message).toContain('only accepts encrypted connections');
    // The password was not sent in the clear to find that out.
    expect(strict.sessions).toEqual([]);
  });

  it('C3 bytes that arrive before encryption starts stop the connection', async () => {
    if (cert === null) return;
    const ms = await mock({ tls: cert, earlyBytes: Buffer.from([4, 1, 0, 9, 0, 0, 0, 0, 0xfd]) });
    const err = await caught(
      session(tlsConnector(ms), (s) => s.query('SELECT 1', LIMITS), {
        driver: {
          connect: async (connector, credential, opts) => {
            // The two arrive together when the reader is given a moment, as they would from someone in between.
            const socket = net.connect({ host: '127.0.0.1', port: ms.port });
            await new Promise<void>((resolve) => socket.once('connect', resolve));
            return createMssqlDriver({ ca: authority() }).connect(connector, credential, { ...opts, stream: socket });
          },
        },
      }),
    );
    expect(err.kind).toBe('tls');
    expect(ms.sessions).toEqual([]);
  });

  it('C3 "no encryption" is accepted only for an address on the owner’s own network', async () => {
    const ms = await mock();
    for (const host of ['8.8.8.8', '2001:4860:4860::8888']) {
      const err = await caught(session(plainConnector(ms, { host }), (s) => s.query('SELECT 1', LIMITS)));
      expect(err, host).toMatchObject({ kind: 'tls' });
      expect(err.message, host).toContain('only allowed for a database on your own network');
    }
    const privateName = createMssqlDriver({ lookup: () => Promise.resolve([{ address: '127.0.0.1' }]) });
    expect((await session(plainConnector(ms, { host: 'db.office.test' }), (s) => s.query('SELECT 1', LIMITS), { driver: privateName })).rows).toEqual([[1]]);
    expect(ms.connections).toBe(1);
  });
});

describe('C3 SQL Server client against the scripted server: statements and limits', () => {
  it('C3 read mode gives the server the row limit, runs the statement inside a transaction that is always undone, and sends the SQL untouched', async () => {
    const ms = await mock();
    const sql = '  SELECT id\n  FROM customers -- trailing note\n';
    ms.on(sql, { columns: [col.int('id')], rows: [[val.int(1)]] });
    await session(plainConnector(ms), (s) => s.query(sql, { maxRows: 50, timeoutMs: 7000 }));
    expect(ms.received).toEqual(['SET ROWCOUNT 51; SET LOCK_TIMEOUT 7000; BEGIN TRANSACTION', sql, UNDO]);
    // Every batch names the transaction it belongs to: none for the first, the server's name for it afterwards.
    const names = ms.sessions[0]?.descriptors ?? [];
    expect(names[0]).toBe('0000000000000000');
    expect(names[1]).not.toBe('0000000000000000');
    expect(names[2]).toBe(names[1]);
  });

  it('C3 read mode: a statement that hands back no rows was not a read; it is undone and reported, never passed off as an empty result', async () => {
    const ms = await mock();
    ms.on(/^DELETE/, { affected: 4 });
    const err = await caught(session(plainConnector(ms), (s) => s.query('DELETE FROM orders', LIMITS)));
    expect(err).toMatchObject({ kind: 'read-only', outage: false, message: 'The statement was not a read, and this connection only reads. Whatever it did was undone.' });
    expect(ms.received.at(-1)).toBe(UNDO);
  });

  it('C3 read mode notices afterwards a text that ended the transaction itself, or held more than one statement', async () => {
    const left = await mock();
    left.on(/SELECT a/, { columns: [col.int('a')], rows: [[val.int(1)]], endsTransaction: true });
    expect(await caught(session(plainConnector(left), (s) => s.query('SELECT a', LIMITS)))).toMatchObject({ kind: 'statement', message: 'The statement was stopped: it tried to leave read-only mode.' });
    await expect.poll(() => left.openSessions()).toBe(0);

    const two = await mock();
    two.on(/SELECT a/, { columns: [col.int('a')], rows: [[val.int(1)]], statements: 2 });
    const err = await caught(session(plainConnector(two), (s) => s.query('SELECT a SELECT b', LIMITS)));
    expect(err.kind).toBe('statement');
    expect(err.message).toContain('more than one statement');
    expect(two.received.at(-1)).toBe(UNDO);
  });

  it('C3 with changes allowed, one statement runs inside a transaction that is kept only if it was exactly one statement that left it open', async () => {
    const ms = await mock();
    const sql = "UPDATE customers SET city = 'York' WHERE id = 1";
    ms.on(sql, { affected: 1 });
    const result = await session(plainConnector(ms), (s) => s.query(sql, LIMITS), { readOnly: false });
    expect(result).toEqual({ columns: [], rows: [], truncated: false, rowsAffected: 1 });
    // No row limit is set for a change: it would limit how many rows are changed.
    expect(ms.received).toEqual(['SET ROWCOUNT 0; SET LOCK_TIMEOUT 5000; BEGIN TRANSACTION', sql, 'COMMIT TRANSACTION']);

    const two = await mock();
    two.on(/UPDATE/, { affected: 1, statements: 2 });
    const err = await caught(session(plainConnector(two), (s) => s.query(sql, LIMITS), { readOnly: false }));
    expect(err.message).toBe('The change was not kept: the text holds more than one statement, and only one is run at a time.');
    expect(two.received).not.toContain('COMMIT TRANSACTION');
    expect(two.received.at(-1)).toBe(UNDO);

    const tricky = await mock();
    tricky.on(/UPDATE/, { affected: 1, endsTransaction: true });
    const ended = await caught(session(plainConnector(tricky), (s) => s.query(sql, LIMITS), { readOnly: false }));
    expect(ended.message).toContain('ended the app’s transaction itself');
    expect(tricky.received).not.toContain('COMMIT TRANSACTION');
  });

  it('C3 a query over the row limit is cut at the limit and reported; the server was told the limit and stopped there', async () => {
    const ms = await mock();
    ms.on(/FROM numbers/, { generate: 100_000 });
    const result = await session(plainConnector(ms), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 120, timeoutMs: 5000 }));
    expect(result.columns).toEqual(['n', 'label']);
    expect(result.rows).toHaveLength(120);
    expect(result.rows[119]).toEqual([120, 'row 120']);
    expect(result.truncated).toBe(true);
    expect(ms.sessions[0]?.rowsSent).toBe(121);
    expect(ms.attentions).toBe(0);
    expect(ms.received.at(-1)).toBe(UNDO);

    const exact = await mock();
    exact.on(/FROM numbers/, { generate: 120 });
    const whole = await session(plainConnector(exact), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 120, timeoutMs: 5000 }));
    expect(whole.rows).toHaveLength(120);
    expect(whole.truncated).toBe(false);
  });

  it('C3 a server that keeps sending past the limit is told to stop with the attention signal, and the rest is not kept', async () => {
    const ms = await mock();
    ms.on(/FROM numbers/, { generate: 200_000, ignoreRowCount: true });
    const result = await session(plainConnector(ms), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 120, timeoutMs: 5000 }));
    expect(result.rows).toHaveLength(120);
    expect(result.truncated).toBe(true);
    expect(ms.attentions).toBe(1);
    expect(ms.sessions[0]?.rowsSent ?? 0).toBeLessThan(200_000);
    // The server said it had stopped, so the connection was still good for the clean ending.
    expect(ms.received.at(-1)).toBe(UNDO);
  });

  it('C3 a query over the time limit is stopped with the attention signal and reported; the connection ends cleanly', async () => {
    const ms = await mock();
    ms.on(/WAITFOR/, { hang: true });
    const started = Date.now();
    const err = await caught(session(plainConnector(ms), (s) => s.query("WAITFOR DELAY '00:01:00'", { maxRows: 10, timeoutMs: 300 })));
    expect(err.kind).toBe('timeout');
    expect(err.outage).toBe(true);
    expect(err.message).toMatch(/^The statement was stopped: it ran longer than the limit/);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(ms.attentions).toBe(1);
    expect(ms.received.at(-1)).toBe(UNDO);
    await expect.poll(() => ms.openSessions()).toBe(0);
  });

  it('C3 a server that does not stop when told to has the line cut after a short wait', async () => {
    const ms = await mock({ ignoreAttention: true });
    ms.on(/WAITFOR/, { hang: true });
    const impatient = createMssqlDriver({ connectTimeoutMs: 3000, attentionGraceMs: 200 });
    const started = Date.now();
    const err = await caught(session(plainConnector(ms), (s) => s.query("WAITFOR DELAY '00:01:00'", { maxRows: 10, timeoutMs: 200 }), { driver: impatient }));
    expect(err.kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2500);
    expect(ms.attentions).toBe(1);
    await expect.poll(() => ms.openSessions()).toBe(0);
  });

  it('C3 an answer that arrives just as the time runs out is still a timeout, and the late acknowledgement is read', async () => {
    const ms = await mock();
    ms.on(/slow/, { columns: [col.int('a')], rows: [[val.int(1)]], delayMs: 150 });
    const err = await caught(session(plainConnector(ms), (s) => s.query('SELECT slow', { maxRows: 10, timeoutMs: 100 })));
    expect(err.kind).toBe('timeout');
    expect(ms.received.at(-1)).toBe(UNDO);
  });

  it('P-321 errors from the database are plain words with the server’s sentence beside them, and none looks like "no rows"', async () => {
    const cases: [number, string, string][] = [
      [208, 'statement', 'The statement names a table that does not exist.'],
      [207, 'statement', 'The statement names a column that does not exist.'],
      [102, 'statement', 'The database could not understand the statement.'],
      [229, 'permission', 'This database login is not allowed to do that.'],
      [3906, 'read-only', 'The database refused the statement: this connection can only read.'],
      [2627, 'statement', 'The database refused the change: it would break one of its own rules (for example a duplicate or a missing link).'],
      [1222, 'timeout', 'The statement was stopped: it ran longer than the time limit.'],
      [18456, 'auth', 'The database did not accept the user name or password.'],
      [4060, 'config', 'There is no database with that name on the server, or this login may not open it.'],
      [50000, 'statement', 'The database could not run the statement.'],
    ];
    for (const [number, kind, message] of cases) {
      const err = mssqlFailure(number, 'what the server said');
      expect([err.kind, err.message, err.serverText], String(number)).toEqual([kind, message, 'what the server said']);
    }
    const ms = await mock();
    ms.on(/nothing/, { columns: [col.int('id')], rows: [] });
    ms.on(/missing/, { error: { number: 208, message: "Invalid object name 'missing'." } });
    expect(await session(plainConnector(ms), (s) => s.query('SELECT nothing', LIMITS))).toEqual({ columns: ['id'], rows: [], truncated: false });
    const err = await caught(session(plainConnector(ms), (s) => s.query('SELECT missing', LIMITS)));
    expect(err).toMatchObject({ kind: 'statement', outage: false, serverText: "Invalid object name 'missing'." });
    expect(ms.received.at(-1)).toBe(UNDO);
  });

  it('C3 stopping the call drops the connection', async () => {
    const ms = await mock();
    ms.on(/WAITFOR/, { hang: true });
    const abort = new AbortController();
    const s = await driver.connect(plainConnector(ms), { dbPassword: PASSWORD }, { readOnly: true, signal: abort.signal });
    const running = s.query("WAITFOR DELAY '00:01:00'", { maxRows: 1, timeoutMs: 60_000 });
    setTimeout(() => abort.abort(), 50);
    await expect(running).rejects.toMatchObject({ kind: 'cancelled' });
    await s.close();
    await expect.poll(() => ms.openSessions()).toBe(0);
  });
});

describe('C3 SQL Server client against the scripted server: values, byte by byte', () => {
  const one = async (ms: MockTds): Promise<unknown[]> => {
    const result = await session(plainConnector(ms), (s) => s.query('SELECT typed', LIMITS));
    return result.rows[0] ?? [];
  };

  it('C3 whole numbers, yes/no, fractions and money', async () => {
    const ms = await mock();
    ms.on(/typed/, {
      columns: [col.intN('tiny', 1), col.intN('small', 2), col.intN('i', 4), col.intN('big', 8), col.bigint('huge'), col.intN('none'), col.bitN('yes'), col.bitN('no'), col.floatN('f'), col.floatN('real', 4), col.moneyN('money'), col.moneyN('pocket', 4), col.moneyN('owed')],
      rows: [[val.intN(255, 1), val.intN(-2, 2), val.intN(42), val.intN(9007199254740991n, 8), val.bigint(9223372036854775807n), val.intN(null), val.bitN(true), val.bitN(false), val.floatN(1.5), val.floatN(0.1, 4), val.moneyN(199900n), val.moneyN(-5n, 4), val.moneyN(-123456789012n)]],
    });
    expect(await one(ms)).toEqual([255, -2, 42, 9007199254740991, '9223372036854775807', null, true, false, 1.5, 0.1, '19.9900', '-0.0005', '-12345678.9012']);
  });

  it('C3 exact decimals keep every digit, sign and trailing zero', async () => {
    const ms = await mock();
    ms.on(/typed/, {
      columns: [col.decimal('price', 10, 3), col.decimal('debt', 38, 2), col.decimal('whole', 5, 0), col.decimal('small', 10, 4), col.decimal('none', 10, 2)],
      rows: [[val.decimal(19990n), val.decimal(-1234567890123456789012345678901234567n), val.decimal(7n), val.decimal(5n), val.decimal(null)]],
    });
    expect(await one(ms)).toEqual(['19.990', '-12345678901234567890123456789012345.67', '7', '0.0005', null]);
  });

  it('C3 dates and times in every form the server has', async () => {
    const ms = await mock();
    // 2026-01-05 is 739,620 days after 0001-01-01 and 46,025 days after 1900-01-01.
    const day = 739_620;
    const tenThirty = 10n * 3600n + 30n * 60n;
    ms.on(/typed/, {
      columns: [col.date('d'), col.time('t', 7), col.time('t0', 0), col.datetime2('dt2', 7), col.datetime2('dt2short', 3), col.datetimeoffset('dto', 7), col.datetimeoffset('west', 0), col.datetimeN('dt'), col.datetimeN('small', 4), col.date('first'), col.date('none')],
      rows: [
        [
          val.date(day),
          val.time(tenThirty * 10_000_000n + 1_234_567n, 7),
          val.time(tenThirty, 0),
          val.time(tenThirty * 10_000_000n + 1_234_567n, 7, day),
          val.time(tenThirty * 1000n + 5n, 3, day),
          // Stored as 08:30 UTC with "+02:00": the clock that wrote it read 10:30.
          val.time((8n * 3600n + 30n * 60n) * 10_000_000n, 7, day, 120),
          // Stored as 02:00 UTC with "-05:00": the clock that wrote it read 21:00 the day before.
          val.time(2n * 3600n, 0, day, -300),
          val.datetimeN(46_025, (10 * 3600 + 30 * 60) * 300 + 1),
          Buffer.concat([Buffer.from([4]), (() => { const b = Buffer.alloc(4); b.writeUInt16LE(46_025, 0); b.writeUInt16LE(630, 2); return b; })()]),
          val.date(0),
          val.date(null),
        ],
      ],
    });
    expect(await one(ms)).toEqual([
      '2026-01-05',
      '10:30:00.1234567',
      '10:30:00',
      '2026-01-05 10:30:00.1234567',
      '2026-01-05 10:30:00.005',
      '2026-01-05 10:30:00.0000000 +02:00',
      '2026-01-04 21:00:00 -05:00',
      '2026-01-05 10:30:00.003',
      '2026-01-05 10:30:00',
      '0001-01-01',
      null,
    ]);
  });

  it('C3 identifiers are printed the way SQL Server prints them', async () => {
    const ms = await mock();
    ms.on(/typed/, { columns: [col.guid('id'), col.guid('none')], rows: [[val.guid(Buffer.from('67452301ab89efcd0123456789abcdef', 'hex')), val.guid(null)]] });
    expect(await one(ms)).toEqual(['01234567-89AB-CDEF-0123-456789ABCDEF', null]);
  });

  it('C3 text in every storage form: Unicode, a Western code page, a Cyrillic code page, UTF-8, and raw bytes', async () => {
    const ms = await mock();
    ms.on(/typed/, {
      columns: [col.nvarchar('n'), col.varchar('latin'), col.varchar('cyr', COLLATION_CYRILLIC), col.varchar('utf', COLLATION_UTF8), col.varbinary('raw'), col.nvarchar('none'), col.varchar('gone')],
      rows: [[val.nvarchar('héllo 🙂 日本'), val.varchar(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80])), val.varchar(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])), val.varchar(Buffer.from('naïve', 'utf8')), val.varchar(Buffer.from([0, 1, 2])), val.nvarchar(null), val.varchar(null)]],
    });
    expect(await one(ms)).toEqual(['héllo 🙂 日本', 'café €', 'Привет', 'naïve', '[binary data, 3 bytes]', null, null]);
  });

  it('C3 values of unlimited length arrive in pieces; a long one is cut for showing and the rest is never held', async () => {
    const ms = await mock({ packetSize: 512 });
    const long = 'abcdefghij'.repeat(30_000);
    ms.on(/typed/, {
      columns: [col.nvarcharMax('short'), col.nvarcharMax('long'), col.nvarcharMax('none'), col.varbinaryMax('raw'), col.xml('doc'), col.ntext('old'), col.ntext('oldnone'), col.int('after')],
      rows: [[val.plp(val.wide('a short note'), 7), val.plp(val.wide(long), 4000), val.plp(null), val.plp(Buffer.alloc(50_000, 7)), val.plp(val.wide('<a>1</a>')), val.ntext('written long ago'), val.ntext(null), val.int(7)]],
    });
    const row = await one(ms);
    expect(row[0]).toBe('a short note');
    expect(row[1]).toBe(`${long.slice(0, 2000)}… [298000 more characters]`);
    expect(row.slice(2)).toEqual([null, '[binary data, 50000 bytes]', '<a>1</a>', 'written long ago', null, 7]);
  });

  it('C3 rows in the compact form, and a value that carries its own type', async () => {
    const ms = await mock();
    ms.on(/typed/, {
      nbc: true,
      columns: [col.intN('a'), col.nvarchar('b'), col.intN('c'), col.nvarchar('d'), col.intN('e'), col.intN('f'), col.intN('g'), col.intN('h'), col.intN('i'), col.variant('v'), col.variant('w'), col.variant('x')],
      rows: [[val.intN(1), null, null, val.nvarchar('d'), null, null, null, null, val.intN(9), val.variant(0x38, Buffer.alloc(0), val.int(42)), val.variant(0xe7, Buffer.concat([Buffer.from([0x09, 0x04, 0xd0, 0x00, 0x34]), Buffer.from([0x40, 0x1f])]), val.wide('mixed')), val.variant(0x6a, Buffer.from([10, 2]), Buffer.from([1, 0x39, 0x30, 0, 0]))]],
    });
    expect(await one(ms)).toEqual([1, null, null, 'd', null, null, null, null, 9, 42, 'mixed', '123.45']);
  });

  it('C3 many rows spread over small packets come out whole and in order', async () => {
    const ms = await mock({ packetSize: 512 });
    ms.on(/FROM numbers/, { generate: 3000 });
    const result = await session(plainConnector(ms), (s) => s.query('SELECT n, label FROM numbers', { maxRows: 5000, timeoutMs: 5000 }));
    expect(result.rows).toHaveLength(3000);
    expect(result.rows[0]).toEqual([1, 'row 1']);
    expect(result.rows[2999]).toEqual([3000, 'row 3000']);
    // The client took the smaller packet size too: a long statement goes out in pieces the server can put together.
    const longSql = `SELECT '${'x'.repeat(3000)}' AS typed`;
    ms.on(/typed/, { columns: [col.int('a')], rows: [[val.int(1)]] });
    await session(plainConnector(ms), (s) => s.query(longSql, LIMITS));
    expect(ms.received).toContain(longSql);
  });

  it('C3 a kind of value the app does not know stops the answer with a plain error, not a guess', async () => {
    const ms = await mock();
    ms.on(/typed/, { columns: [col.unknown('odd')], rows: [[Buffer.from([1, 2, 3])]] });
    const err = await caught(session(plainConnector(ms), (s) => s.query('SELECT typed', LIMITS)));
    expect(err).toMatchObject({ kind: 'protocol', outage: true, message: 'The database sent a kind of value this app does not know how to read.' });
  });

  it('C3 a notice from the server is not an error and not a row', async () => {
    const ms = await mock();
    ms.on(/typed/, { info: 'Warning: Null value is eliminated by an aggregate.', columns: [col.int('a')], rows: [[val.int(3)]] });
    expect(await one(ms)).toEqual([3]);
  });

  it('C3 schema browsing asks the catalogue inside a transaction that is undone and puts tables, columns and keys together', async () => {
    const ms = await mock();
    const text = (values: (string | null)[]): Buffer[] => values.map((value) => val.nvarchar(value));
    const names = (count: number): ReturnType<typeof col.nvarchar>[] => Array.from({ length: count }, (_, i) => col.nvarchar(`c${i}`));
    ms.on(/INFORMATION_SCHEMA\.TABLES/, { columns: names(2), rows: [text(['dbo', 'customers']), text(['dbo', 'orders']), text(['sales', 'targets'])] });
    ms.on(/INFORMATION_SCHEMA\.COLUMNS/, {
      columns: names(5),
      rows: [text(['dbo', 'customers', 'id', 'int', 'NO']), text(['dbo', 'customers', 'name', 'nvarchar(100)', 'NO']), text(['dbo', 'orders', 'id', 'int', 'NO']), text(['dbo', 'orders', 'customer_id', 'int', 'NO']), text(['sales', 'targets', 'month', 'date', 'YES'])],
    });
    ms.on(/sys\.foreign_key_columns/, { columns: names(7), rows: [text(['dbo', 'customers', 'id', 'p', null, null, null]), text(['dbo', 'orders', 'id', 'p', null, null, null]), text(['dbo', 'orders', 'customer_id', 'f', 'dbo', 'customers', 'id'])] });
    const schema = await session(plainConnector(ms), (s) => s.schema());
    expect(schema).toEqual({
      truncated: false,
      tables: [
        { name: 'customers', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }, { name: 'name', type: 'nvarchar(100)', nullable: false, primaryKey: false }] },
        { name: 'orders', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }, { name: 'customer_id', type: 'int', nullable: false, primaryKey: false, references: 'customers.id' }] },
        { schema: 'sales', name: 'targets', columns: [{ name: 'month', type: 'date', nullable: true, primaryKey: false }] },
      ],
    });
    expect(ms.received[0]).toBe('SET ROWCOUNT 0; BEGIN TRANSACTION');
    expect(ms.received.at(-1)).toBe(UNDO);
  });
});

// ---------------------------------------------------------------------------
// The same client against a real SQL Server, where the environment names one.
// ---------------------------------------------------------------------------

describe('C3 SQL Server client against a real SQL Server', () => {
  let real: RealSqlServerResult = { available: false, reason: 'not started' };
  beforeAll(async () => {
    real = await startRealMssql();
    if (!real.available) console.warn(`[connectorsDb] real SQL Server tests skipped: ${real.reason}`);
  }, 240_000);
  afterAll(async () => {
    if (real.available) await real.stop();
  }, 60_000);

  const realConnector = (extra: Partial<DatabaseConnector> = {}): DatabaseConnector => {
    if (!real.available) throw new Error('unavailable');
    return connectorOf({ engine: 'mssql', host: real.host, port: real.port, database: real.database, username: real.reader, tls: 'off', ...extra });
  };
  const readerPassword = (): string => (real.available ? real.readerPassword : '');
  const count = async (sql: string): Promise<unknown> => (real.available ? (await real.admin(sql)).rows[0]?.[0] : undefined);

  it('C3 signs in with a SQL Server login and reads rows', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const result = await session(realConnector(), (s) => s.query('SELECT id, name, email FROM customers ORDER BY id', LIMITS), { password: readerPassword() });
    expect(result.columns).toEqual(['id', 'name', 'email']);
    expect(result.rows).toEqual([[1, 'Ada Example', 'ada@example.test'], [2, 'Ben Sample', 'ben@example.test'], [3, "Cy O'Placeholder", null]]);
  });

  it('P-321 a wrong password, a wrong database and an empty answer are three different things', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    expect(await caught(session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: 'Wrong-pass-1' }))).toMatchObject({ kind: 'auth', message: 'The database did not accept the user name or password.' });
    expect(await caught(session(realConnector({ database: 'nope' }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }))).toMatchObject({ outage: true });
    const empty = await session(realConnector(), (s) => s.query("SELECT id FROM customers WHERE city = N'Nowhere'", LIMITS), { password: readerPassword() });
    expect(empty).toEqual({ columns: ['id'], rows: [], truncated: false });
  });

  it('C3 read mode: a change by a login that may write is undone and reported, and nothing is left changed', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const owner = realConnector({ username: real.owner });
    // This server has no read-only switch for a session, so it runs these. What the app does is undo them and say so.
    for (const sql of ["INSERT INTO customers (id, name) VALUES (99, N'x')", "UPDATE customers SET name = N'x'", 'DELETE FROM orders', 'CREATE TABLE t (a int)', 'DROP TABLE orders', 'TRUNCATE TABLE orders', 'SELECT * INTO copy_of_customers FROM customers']) {
      const err = await caught(session(owner, (s) => s.query(sql, LIMITS), { password: real.ownerPassword }));
      expect([err.kind, err.message], sql).toEqual(['read-only', 'The statement was not a read, and this connection only reads. Whatever it did was undone.']);
    }
    // A change tucked in front of a read in one text: both run, and both are undone with the transaction.
    const tucked = await caught(session(owner, (s) => s.query('DELETE FROM orders; SELECT COUNT(*) FROM orders', LIMITS), { password: real.ownerPassword }));
    expect(tucked.message).toContain('more than one statement');
    expect(await count('SELECT COUNT(*) FROM customers')).toBe(3);
    expect(await count('SELECT COUNT(*) FROM orders')).toBe(4);
    expect(await count("SELECT COUNT(*) FROM customers WHERE name = N'x'")).toBe(0);
    expect(await count("SELECT COUNT(*) FROM sys.tables WHERE name IN ('t', 'copy_of_customers')")).toBe(0);
    // The statement classifier would have refused every one of these before the server ever saw it.
    for (const sql of ['DELETE FROM orders', 'SELECT * INTO copy_of_customers FROM customers', 'DELETE FROM orders; SELECT COUNT(*) FROM orders', 'DELETE FROM orders SELECT 1']) expect(classifyStatement(sql, 'mssql').class, sql).not.toBe('read');
  });

  it('C3 what this server cannot be made to stop: a text that ends the app’s transaction and then changes data. It is noticed, not prevented', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    await real.admin('CREATE TABLE scratch_notes (id INT PRIMARY KEY)');
    await real.admin('INSERT INTO scratch_notes (id) VALUES (1), (2), (3)');
    const owner = realConnector({ username: real.owner });
    const text = 'COMMIT TRANSACTION; DELETE FROM scratch_notes';
    // The layer that prevents this is the statement classifier: it refuses the text before anything is sent.
    expect(classifyStatement(text, 'mssql').class).not.toBe('read');
    // Sent past the classifier, straight to the client, the server runs it. The client sees that its transaction was
    // ended and reports it, but the rows are gone: a login that may write can do this on SQL Server.
    const err = await caught(session(owner, (s) => s.query(text, LIMITS), { password: real.ownerPassword }));
    expect(err).toMatchObject({ kind: 'statement', message: 'The statement was stopped: it tried to leave read-only mode.' });
    expect(await count('SELECT COUNT(*) FROM scratch_notes')).toBe(0);
    // The same text from the read-only login the set-up page asks for is refused by the server itself.
    await real.admin('INSERT INTO scratch_notes (id) VALUES (1), (2), (3)');
    const reader = await caught(session(realConnector(), (s) => s.query(text, LIMITS), { password: readerPassword() }));
    expect(reader.outage).toBe(false);
    expect(await count('SELECT COUNT(*) FROM scratch_notes')).toBe(3);
    await real.admin('DROP TABLE scratch_notes');
  });

  it('C3 the read-only login cannot write even when asked to', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const err = await caught(session(realConnector(), (s) => s.query('DELETE FROM orders', LIMITS), { password: readerPassword(), readOnly: false }));
    expect(err).toMatchObject({ kind: 'permission', message: 'This database login is not allowed to do that.' });
    expect(await count('SELECT COUNT(*) FROM orders')).toBe(4);
  });

  it('C3 with changes allowed, one statement is committed and reports its rows; a text of two statements is not kept', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const owner = realConnector({ username: real.owner });
    const done = await session(owner, (s) => s.query('UPDATE products SET price_cents = price_cents + 1 WHERE id IN (1, 2)', LIMITS), { password: real.ownerPassword, readOnly: false });
    expect(done.rowsAffected).toBe(2);
    expect(await count('SELECT price_cents FROM products WHERE id = 1')).toBe(451);
    const err = await caught(session(owner, (s) => s.query('UPDATE products SET price_cents = 1; UPDATE products SET price_cents = 2', LIMITS), { password: real.ownerPassword, readOnly: false }));
    expect(err.message).toBe('The change was not kept: the text holds more than one statement, and only one is run at a time.');
    expect(await count('SELECT price_cents FROM products WHERE id = 1')).toBe(451);
    const duplicate = await caught(session(owner, (s) => s.query("INSERT INTO products (id, name, price_cents) VALUES (1, N'Again', 1)", LIMITS), { password: real.ownerPassword, readOnly: false }));
    expect(duplicate.message).toContain('it would break one of its own rules');
    const returning = await session(owner, (s) => s.query('UPDATE products SET name = name OUTPUT inserted.id, inserted.name WHERE id = 1', LIMITS), { password: real.ownerPassword, readOnly: false });
    expect(returning).toMatchObject({ columns: ['id', 'name'], rows: [[1, 'Mug']] });
    // A change to a table's structure is part of the transaction on this server, and is kept with it.
    await session(owner, (s) => s.query('CREATE TABLE scratch (a INT)', LIMITS), { password: real.ownerPassword, readOnly: false });
    expect(await count("SELECT COUNT(*) FROM sys.tables WHERE name = 'scratch'")).toBe(1);
    await session(owner, (s) => s.query('DROP TABLE scratch', LIMITS), { password: real.ownerPassword, readOnly: false });
  });

  it('C3 a query over the row limit is cut and reported, and the server stopped at the limit by itself', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const many = 'SELECT a.object_id FROM sys.all_objects a CROSS JOIN sys.all_objects b';
    const result = await session(realConnector(), (s) => s.query(many, { maxRows: 300, timeoutMs: 10_000 }), { password: readerPassword() });
    expect(result.rows).toHaveLength(300);
    expect(result.truncated).toBe(true);
    expect((await session(realConnector(), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() })).rows).toEqual([[1]]);
  });

  it('C3 a query over the time limit is stopped with the attention signal and is not left running on the server', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const started = Date.now();
    const s = await driver.connect(realConnector(), { dbPassword: readerPassword() }, { readOnly: true, signal: never });
    try {
      const err = await caught(s.query("WAITFOR DELAY '00:00:30'", { maxRows: 10, timeoutMs: 1000 }));
      expect(err.kind).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(5000);
      // The server acknowledged the stop, so the very same connection still answers.
      expect((await s.query('SELECT 7', LIMITS)).rows).toEqual([[7]]);
    } finally {
      await s.close();
    }
    expect(await count("SELECT COUNT(*) FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE t.text LIKE 'WAITFOR DELAY ''00:00:30''%'")).toBe(0);
  }, 30_000);

  it('C3 a read that waits on a row someone else has locked gives up at the time limit', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const bare = createMssqlDriver({ unwrapped: true, connectTimeoutMs: 3000 });
    const holder = await bare.connect(realConnector({ username: real.owner }), { dbPassword: real.ownerPassword }, { readOnly: false, signal: never });
    try {
      await holder.query('BEGIN TRANSACTION', LIMITS);
      await holder.query('UPDATE products SET price_cents = price_cents WHERE id = 3', LIMITS);
      const err = await caught(session(realConnector(), (s) => s.query('SELECT price_cents FROM products WHERE id = 3', { maxRows: 10, timeoutMs: 1000 }), { password: readerPassword() }));
      expect(err.kind).toBe('timeout');
    } finally {
      await holder.query('ROLLBACK TRANSACTION', LIMITS).catch(() => undefined);
      await holder.close();
    }
  }, 30_000);

  it('C3 schema browsing with the read-only login: tables, columns, types and keys', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const schema = await session(realConnector(), (s) => s.schema(), { password: readerPassword() });
    expect(schema.truncated).toBe(false);
    expect(schema.tables.map((t) => t.name)).toEqual(['customers', 'orders', 'products']);
    expect(schema.tables[1]?.columns).toEqual([
      { name: 'id', type: 'int', nullable: false, primaryKey: true },
      { name: 'customer_id', type: 'int', nullable: false, primaryKey: false, references: 'customers.id' },
      { name: 'product_id', type: 'int', nullable: false, primaryKey: false, references: 'products.id' },
      { name: 'quantity', type: 'int', nullable: false, primaryKey: false },
      { name: 'placed_on', type: 'nvarchar(10)', nullable: false, primaryKey: false },
      { name: 'note', type: 'nvarchar(max)', nullable: true, primaryKey: false },
    ]);
  });

  it('C9 rows come back as data, untouched, in every type the server has', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const result = await session(realConnector(), (s) => s.query('SELECT note FROM orders WHERE id IN (3, 4) ORDER BY id', LIMITS), { password: readerPassword() });
    expect(result.rows).toEqual([[INJECTION_NOTE], ['line one\nline two']]);
    const typed = await session(
      realConnector(),
      (s) =>
        s.query(
          "SELECT N'héllo 🙂 日本' AS t, 'café' AS v, CAST(42 AS int) AS i, CAST(255 AS tinyint) AS tiny, CAST(-2 AS smallint) AS small, CAST(9223372036854775807 AS bigint) AS big, CAST(1 AS bit) AS yes, CAST(1.5 AS float) AS f, CAST(0.1 AS real) AS r, " +
            "CAST(19.990 AS decimal(10,3)) AS price, CAST(-12345678901234567890123456789012345.67 AS decimal(38,2)) AS debt, CAST(19.99 AS money) AS m, CAST(-0.0005 AS smallmoney) AS sm, " +
            "CAST('2026-01-05' AS date) AS d, CAST('10:30:00.1234567' AS time(7)) AS tm, CAST('2026-01-05 10:30:00.1234567' AS datetime2(7)) AS dt2, CAST('2026-01-05 10:30:00.1234567 +02:00' AS datetimeoffset(7)) AS dto, " +
            "CAST('2026-01-05 10:30:00.003' AS datetime) AS dt, CAST('2026-01-05 10:30:00' AS smalldatetime) AS sdt, CAST('01234567-89AB-CDEF-0123-456789ABCDEF' AS uniqueidentifier) AS id, " +
            "CAST(0x000102 AS varbinary(10)) AS raw, CAST(NULL AS int) AS n, CAST(N'<a>1</a>' AS xml) AS doc, CAST(42 AS sql_variant) AS anything, CAST(N'old' AS ntext) AS old",
          LIMITS,
        ),
      { password: readerPassword() },
    );
    expect(typed.rows).toEqual([
      [
        'héllo 🙂 日本', 'café', 42, 255, -2, '9223372036854775807', true, 1.5, 0.1,
        '19.990', '-12345678901234567890123456789012345.67', '19.9900', '-0.0005',
        '2026-01-05', '10:30:00.1234567', '2026-01-05 10:30:00.1234567', '2026-01-05 10:30:00.1234567 +02:00',
        '2026-01-05 10:30:00.003', '2026-01-05 10:30:00', '01234567-89AB-CDEF-0123-456789ABCDEF',
        '[binary data, 3 bytes]', null, '<a>1</a>', 42, 'old',
      ],
    ]);
    const long = await session(realConnector(), (s) => s.query("SELECT REPLICATE(CAST(N'abcdefghij' AS nvarchar(max)), 30000) AS long_value, CAST(REPLICATE(CAST('x' AS varchar(max)), 100000) AS varbinary(max)) AS big_raw, 7 AS after", LIMITS), { password: readerPassword() });
    expect(long.rows).toEqual([[`${'abcdefghij'.repeat(200)}… [298000 more characters]`, '[binary data, 100000 bytes]', 7]]);
  });

  it('C3 over an encrypted connection: a certificate the server made itself is refused until the owner trusts exactly that one', async (ctx) => {
    if (!real.available) return skipWithout(ctx, 'mssql', real.reason);
    const refused = await caught(session(realConnector({ tls: 'verify' }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }));
    expect(refused.kind).toBe('tls');
    expect(refused.message).toContain('security certificate could not be checked');
    const seen = refused.certificate?.sha256 ?? '';
    expect(seen).toMatch(/^[0-9a-f]{64}$/);
    const pinned = realConnector({ tls: 'verify', tlsPinnedCertSha256: seen });
    const encrypted = await session(pinned, (s) => s.query('SELECT encrypt_option FROM sys.dm_exec_connections WHERE session_id = @@SPID', LIMITS), { password: readerPassword() }).catch(() => null);
    // The read-only login may not look at that view on every server; where it may, the server itself says the line is encrypted.
    if (encrypted !== null) expect(encrypted.rows).toEqual([['TRUE']]);
    expect((await session(pinned, (s) => s.query('SELECT COUNT(*) FROM customers', LIMITS), { password: readerPassword() })).rows).toEqual([[3]]);
    const asAdmin = await session(realConnector({ tls: 'verify', tlsPinnedCertSha256: seen, username: real.adminUser, database: 'master' }), (s) => s.query('SELECT encrypt_option FROM sys.dm_exec_connections WHERE session_id = @@SPID', LIMITS), { password: real.adminPassword });
    expect(asAdmin.rows).toEqual([['TRUE']]);
    const other = await caught(session(realConnector({ tls: 'verify', tlsPinnedCertSha256: 'ab'.repeat(32) }), (s) => s.query('SELECT 1', LIMITS), { password: readerPassword() }));
    expect(other).toMatchObject({ kind: 'tls', pinChanged: true });
  });
});
