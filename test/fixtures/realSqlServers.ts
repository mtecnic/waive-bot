/**
 * Real MySQL, MariaDB and SQL Server servers for the tests that check the
 * wire clients against the real thing. Unlike the PostgreSQL fixture, these
 * do not start a server: they use one whose address is given in the
 * environment, and build a throwaway database and logins in it.
 *
 *   WAIVEBOT_TEST_MYSQL_HOST    WAIVEBOT_TEST_MYSQL_PORT    WAIVEBOT_TEST_MYSQL_ROOT_PASSWORD
 *   WAIVEBOT_TEST_MARIADB_HOST  WAIVEBOT_TEST_MARIADB_PORT  WAIVEBOT_TEST_MARIADB_ROOT_PASSWORD
 *   WAIVEBOT_TEST_MSSQL_HOST    WAIVEBOT_TEST_MSSQL_PORT    WAIVEBOT_TEST_MSSQL_SA_PASSWORD
 *
 * Without a host the result is `{ available: false, reason }` and the tests
 * skip, saying why. WAIVEBOT_REQUIRE_REAL_DB (a comma-separated list of
 * postgresql, mysql, mariadb, mssql) turns such a skip into a failure, so a
 * build server that is meant to run them cannot quietly stop doing so.
 *
 * The server must be one made for testing: the fixture signs in as its
 * administrator. Every other password here is generated for the run. The
 * set-up is done through the app's own clients (there is no other client on
 * the machine), in their "as it is" mode.
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseDriver, QueryResult } from '../../src/agent-host/connectors/db/driver';
import { createMssqlDriver } from '../../src/agent-host/connectors/db/mssql';
import { createMysqlDriver } from '../../src/agent-host/connectors/db/mysql';
import { DatabaseConnector } from '../../src/shared/connectors';
import { SHOP_DATA } from './db/shopSql';

export type RealEngineName = 'postgresql' | 'mysql' | 'mariadb' | 'mssql';

/** Whether this run was told that the real server for `name` has to be there. */
export function realRequired(name: RealEngineName): boolean {
  return (process.env.WAIVEBOT_REQUIRE_REAL_DB ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .includes(name);
}

/** Skips a test for want of a real server, or fails it where the run said the server must be there. */
export function skipWithout(ctx: { skip: (note?: string) => void }, name: RealEngineName, reason: string): void {
  if (realRequired(name)) throw new Error(`WAIVEBOT_REQUIRE_REAL_DB names ${name}, but its real-server tests cannot run: ${reason}`);
  ctx.skip(reason);
}

export interface RealSqlServer {
  available: true;
  host: string;
  port: number;
  database: string;
  owner: string;
  ownerPassword: string;
  reader: string;
  readerPassword: string;
  /** MySQL only: a login that signs in with the older sha256_password method. */
  sha256User?: string;
  sha256Password?: string;
  adminUser: string;
  adminPassword: string;
  /** Runs one statement as the administrator, in the test database. For set-up and for checking what really happened. */
  admin(sql: string): Promise<QueryResult>;
  stop(): Promise<void>;
}
export type RealSqlServerResult = RealSqlServer | { available: false; reason: string };

const never = new AbortController().signal;
const WIDE = { maxRows: 5000, timeoutMs: 30_000 };

function target(prefix: string, defaultPort: number): { host: string; port: number; password: string } | string {
  const host = process.env[`WAIVEBOT_TEST_${prefix}_HOST`];
  if (host === undefined || host === '') return `WAIVEBOT_TEST_${prefix}_HOST is not set`;
  const password = process.env[`WAIVEBOT_TEST_${prefix}_${prefix === 'MSSQL' ? 'SA' : 'ROOT'}_PASSWORD`];
  if (password === undefined || password === '') return `the administrator password for ${prefix} is not set`;
  const port = Number(process.env[`WAIVEBOT_TEST_${prefix}_PORT`] ?? defaultPort);
  return { host, port: Number.isInteger(port) && port > 0 ? port : defaultPort, password };
}

/** Runs one statement on a fresh connection and closes it. */
async function once(driver: DatabaseDriver, connector: DatabaseConnector, password: string, sql: string): Promise<QueryResult> {
  const session = await driver.connect(connector, { dbPassword: password }, { readOnly: false, signal: never });
  try {
    return await session.query(sql, WIDE);
  } finally {
    await session.close();
  }
}

/** A database server in a container takes a while to accept its first sign-in. */
async function untilUp(work: () => Promise<unknown>, waitMs: number): Promise<string | null> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      await work();
      return null;
    } catch (err) {
      if (Date.now() > until) return err instanceof Error ? err.message : String(err);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

const SHOP_TABLES_MYSQL: readonly string[] = [
  'CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, email VARCHAR(200), city VARCHAR(100)) CHARACTER SET utf8mb4',
  'CREATE TABLE products (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, price_cents INT NOT NULL) CHARACTER SET utf8mb4',
  'CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT NOT NULL, product_id INT NOT NULL, quantity INT NOT NULL, placed_on VARCHAR(10) NOT NULL, note TEXT, FOREIGN KEY (customer_id) REFERENCES customers(id), FOREIGN KEY (product_id) REFERENCES products(id)) CHARACTER SET utf8mb4',
];

const SHOP_TABLES_MSSQL: readonly string[] = [
  'CREATE TABLE customers (id INT PRIMARY KEY, name NVARCHAR(100) NOT NULL, email NVARCHAR(200), city NVARCHAR(100))',
  'CREATE TABLE products (id INT PRIMARY KEY, name NVARCHAR(100) NOT NULL, price_cents INT NOT NULL)',
  'CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT NOT NULL REFERENCES customers(id), product_id INT NOT NULL REFERENCES products(id), quantity INT NOT NULL, placed_on NVARCHAR(10) NOT NULL, note NVARCHAR(MAX))',
];

export async function startRealMysql(flavour: 'mysql' | 'mariadb', waitMs = 120_000): Promise<RealSqlServerResult> {
  const where = target(flavour === 'mysql' ? 'MYSQL' : 'MARIADB', 3306);
  if (typeof where === 'string') return { available: false, reason: where };
  const tag = randomBytes(4).toString('hex');
  const names = { database: `shop_${tag}`, owner: `wb_owner_${tag}`, reader: `wb_reader_${tag}`, sha256: `wb_sha256_${tag}` };
  const passwords = { owner: randomBytes(12).toString('hex'), reader: randomBytes(12).toString('hex'), sha256: randomBytes(12).toString('hex') };
  const driver = createMysqlDriver({ unwrapped: true, connectTimeoutMs: 10_000 });
  const connector = (database: string): DatabaseConnector =>
    DatabaseConnector.parse({ kind: 'database', id: 'setup', name: 'Set-up', engine: 'mysql', host: where.host, port: where.port, database, username: 'root', tls: 'off' });
  const asRoot = (sql: string, database = 'mysql'): Promise<QueryResult> => once(driver, connector(database), where.password, sql);

  const down = await untilUp(() => asRoot('SELECT 1'), waitMs);
  if (down !== null) return { available: false, reason: `the ${flavour} server at ${where.host}:${where.port} did not accept the administrator's sign-in (${down})` };
  try {
    await asRoot(`CREATE DATABASE ${names.database} CHARACTER SET utf8mb4`);
    await asRoot(`CREATE USER '${names.owner}'@'%' IDENTIFIED BY '${passwords.owner}'`);
    await asRoot(`CREATE USER '${names.reader}'@'%' IDENTIFIED BY '${passwords.reader}'`);
    await asRoot(`GRANT ALL PRIVILEGES ON ${names.database}.* TO '${names.owner}'@'%'`);
    // The read-only login, made the way the app's own advice says to make it.
    await asRoot(`GRANT SELECT ON ${names.database}.* TO '${names.reader}'@'%'`);
    let sha256 = false;
    if (flavour === 'mysql') {
      sha256 = await asRoot(`CREATE USER '${names.sha256}'@'%' IDENTIFIED WITH sha256_password BY '${passwords.sha256}'`).then(
        () => true,
        () => false,
      );
      if (sha256) await asRoot(`GRANT SELECT ON ${names.database}.* TO '${names.sha256}'@'%'`);
    }
    for (const sql of [...SHOP_TABLES_MYSQL, ...SHOP_DATA]) await asRoot(sql, names.database);
    return {
      available: true,
      host: where.host,
      port: where.port,
      database: names.database,
      owner: names.owner,
      ownerPassword: passwords.owner,
      reader: names.reader,
      readerPassword: passwords.reader,
      ...(sha256 ? { sha256User: names.sha256, sha256Password: passwords.sha256 } : {}),
      adminUser: 'root',
      adminPassword: where.password,
      admin: (sql: string) => asRoot(sql, names.database),
      stop: async () => {
        for (const sql of [`DROP DATABASE IF EXISTS ${names.database}`, `DROP USER IF EXISTS '${names.owner}'@'%'`, `DROP USER IF EXISTS '${names.reader}'@'%'`, `DROP USER IF EXISTS '${names.sha256}'@'%'`]) {
          await asRoot(sql).catch(() => undefined);
        }
      },
    };
  } catch (err) {
    return { available: false, reason: `the test database could not be set up on the ${flavour} server (${err instanceof Error ? err.message.slice(0, 300) : 'unknown error'})` };
  }
}

export async function startRealMssql(waitMs = 180_000): Promise<RealSqlServerResult> {
  const where = target('MSSQL', 1433);
  if (typeof where === 'string') return { available: false, reason: where };
  const tag = randomBytes(4).toString('hex');
  const names = { database: `shop_${tag}`, owner: `wb_owner_${tag}`, reader: `wb_reader_${tag}` };
  // SQL Server wants upper and lower case, a digit and a sign in a password.
  const passwords = { owner: `Aa1!${randomBytes(12).toString('hex')}`, reader: `Aa1!${randomBytes(12).toString('hex')}` };
  const driver = createMssqlDriver({ unwrapped: true, connectTimeoutMs: 10_000 });
  const connector = (database: string): DatabaseConnector =>
    DatabaseConnector.parse({ kind: 'database', id: 'setup', name: 'Set-up', engine: 'mssql', host: where.host, port: where.port, database, username: 'sa', tls: 'off' });
  const asAdmin = (sql: string, database = 'master'): Promise<QueryResult> => once(driver, connector(database), where.password, sql);

  const down = await untilUp(() => asAdmin('SELECT 1'), waitMs);
  if (down !== null) return { available: false, reason: `the SQL Server at ${where.host}:${where.port} did not accept the administrator's sign-in (${down})` };
  try {
    await asAdmin(`CREATE DATABASE ${names.database}`);
    await asAdmin(`CREATE LOGIN ${names.owner} WITH PASSWORD = '${passwords.owner}'`);
    await asAdmin(`CREATE LOGIN ${names.reader} WITH PASSWORD = '${passwords.reader}'`);
    await asAdmin(`CREATE USER ${names.owner} FOR LOGIN ${names.owner}`, names.database);
    await asAdmin(`ALTER ROLE db_owner ADD MEMBER ${names.owner}`, names.database);
    // The read-only login, made the way the app's own advice says to make it.
    await asAdmin(`CREATE USER ${names.reader} FOR LOGIN ${names.reader}`, names.database);
    await asAdmin(`ALTER ROLE db_datareader ADD MEMBER ${names.reader}`, names.database);
    for (const sql of [...SHOP_TABLES_MSSQL, ...SHOP_DATA.map((line) => line.replace(/VALUES \((\d+), '/g, "VALUES ($1, N'"))]) await asAdmin(sql, names.database);
    return {
      available: true,
      host: where.host,
      port: where.port,
      database: names.database,
      owner: names.owner,
      ownerPassword: passwords.owner,
      reader: names.reader,
      readerPassword: passwords.reader,
      adminUser: 'sa',
      adminPassword: where.password,
      admin: (sql: string) => asAdmin(sql, names.database),
      stop: async () => {
        for (const sql of [`ALTER DATABASE ${names.database} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`, `DROP DATABASE ${names.database}`, `DROP LOGIN ${names.owner}`, `DROP LOGIN ${names.reader}`]) {
          await asAdmin(sql).catch(() => undefined);
        }
      },
    };
  } catch (err) {
    return { available: false, reason: `the test database could not be set up on the SQL Server (${err instanceof Error ? err.message.slice(0, 300) : 'unknown error'})` };
  }
}
