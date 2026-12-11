/**
 * Starts a throwaway PostgreSQL (the newest installed, 14 or newer) on a loopback port, for the tests that
 * check the client against the real thing. Nothing outside a temporary
 * folder is touched, and `stop()` removes it.
 *
 * Returns `{ available: false, reason }` where the machine cannot do this
 * (no PostgreSQL installed, Windows, no unprivileged user to run it as).
 * Tests then skip, saying why.
 *
 * Every password here is generated for the run and is not a real credential.
 *
 *   owner / ownerPassword       may change data in the shop tables
 *   reader / readerPassword     the kind of read-only login the app recommends
 *   md5user / md5Password       signs in with the older MD5 method
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { SHOP_DATA, SHOP_SCHEMA } from './db/shopSql';

export interface RealPostgres {
  available: true;
  host: string;
  port: number;
  database: string;
  owner: string;
  ownerPassword: string;
  reader: string;
  readerPassword: string;
  md5user: string;
  md5Password: string;
  /** Present when the server was started with encryption: the authority to trust, and the name in its certificate. */
  tls?: { ca: string; hostname: string };
  /** Runs SQL as the superuser over the local socket. For test set-up and for checking what really happened. */
  admin(sql: string): Promise<string>;
  stop(): Promise<void>;
}

export type RealPostgresResult = RealPostgres | { available: false; reason: string };

const ROOT = '/usr/lib/postgresql';

/** The newest PostgreSQL this machine carries, from 14 on: the tests need SCRAM by default and nothing newer than that. */
function newestBin(): string {
  let versions: number[] = [];
  try {
    versions = readdirSync(ROOT).map(Number).filter((n) => Number.isInteger(n) && n >= 14);
  } catch {
    // No PostgreSQL at all.
  }
  versions.sort((a, b) => b - a);
  for (const version of versions) {
    const bin = join(ROOT, String(version), 'bin');
    if (existsSync(join(bin, 'postgres')) && existsSync(join(bin, 'initdb'))) return bin;
  }
  return join(ROOT, '16', 'bin');
}

const BIN = newestBin();

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** PostgreSQL refuses to run as root, so a root test run needs some other account to run it as. */
function unprivileged(): { uid: number; gid: number } | null | 'self' {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return 'self';
  for (const name of ['postgres', 'nobody']) {
    try {
      const uid = Number(execFileSync('id', ['-u', name], { encoding: 'utf8' }).trim());
      const gid = Number(execFileSync('id', ['-g', name], { encoding: 'utf8' }).trim());
      if (Number.isInteger(uid) && uid > 0 && Number.isInteger(gid)) return { uid, gid };
    } catch {
      /* try the next account */
    }
  }
  return null;
}

/** A certificate authority and a server certificate for `hostname`, made with the openssl program. Null without openssl. */
function makeCertificate(dir: string, hostname: string): { ca: string } | null {
  const run = (args: string[]): void => void execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  try {
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=waivebot test authority']);
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', `/CN=${hostname}`]);
    writeFileSync(join(dir, 'ext.cnf'), `subjectAltName=DNS:${hostname}\nbasicConstraints=CA:FALSE\n`);
    run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'ext.cnf']);
    return { ca: execFileSync('cat', [join(dir, 'ca.pem')], { encoding: 'utf8' }) };
  } catch {
    return null;
  }
}

export async function startRealPostgres(options: { tls?: boolean } = {}): Promise<RealPostgresResult> {
  if (process.platform === 'win32') return { available: false, reason: 'the throwaway PostgreSQL fixture is not set up for Windows' };
  if (!existsSync(join(BIN, 'postgres')) || !existsSync(join(BIN, 'initdb'))) return { available: false, reason: `no PostgreSQL (14 or newer) is installed under ${ROOT}` };
  const account = unprivileged();
  if (account === null) return { available: false, reason: 'the tests run as root and no unprivileged account was found to run PostgreSQL as' };
  const ids = account === 'self' ? {} : { uid: account.uid, gid: account.gid };

  const dir = mkdtempSync(join(tmpdir(), 'waivebot-pg-'));
  const data = join(dir, 'data');
  const superPassword = randomBytes(12).toString('hex');
  const passwords = { owner: randomBytes(12).toString('hex'), reader: randomBytes(12).toString('hex'), md5: randomBytes(12).toString('hex') };
  const hostname = 'db.shop.test';
  let child: ChildProcess | null = null;
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
  const env = { PATH: process.env.PATH ?? '', LC_ALL: 'C', TZ: 'UTC', HOME: dir };
  const run = (file: string, args: string[], input?: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const proc = execFile(join(BIN, file), args, { ...ids, env, cwd: dir, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err !== null) reject(new Error(`${file} failed: ${stderr || err.message}`));
        else resolve(stdout);
      });
      // A program that ends before it has read its input (psql that could not connect yet, say) closes the pipe
      // under this write. That is not a second failure: how the program ended is reported above. Without this
      // handler the closed pipe surfaced as an uncaught error after the tests had passed, now and then.
      proc.stdin?.on('error', () => undefined);
      if (input !== undefined) proc.stdin?.end(input);
    });

  try {
    writeFileSync(join(dir, 'pwfile'), `${superPassword}\n`, { mode: 0o600 });
    let certificate: { ca: string } | null = null;
    if (options.tls === true) {
      certificate = makeCertificate(dir, hostname);
      if (certificate === null) {
        cleanup();
        return { available: false, reason: 'the openssl program is not installed, so no test certificate could be made' };
      }
    }
    if (account !== 'self') {
      for (const name of ['', 'pwfile', 'server.key', 'server.crt']) if (existsSync(join(dir, name))) chownSync(join(dir, name), account.uid, account.gid);
    }
    await run('initdb', ['-D', data, '-U', 'postgres', '--pwfile', join(dir, 'pwfile'), '--auth-local', 'trust', '--auth-host', 'scram-sha-256', '-E', 'UTF8', '--no-sync']);
    const port = await freePort();
    // The older sign-in method for one user only, ahead of the general rule.
    const hba = ['local all all trust', `${options.tls === true ? 'hostssl' : 'host'} all md5user 127.0.0.1/32 md5`, `${options.tls === true ? 'hostssl' : 'host'} all all 127.0.0.1/32 scram-sha-256`, ''].join('\n');
    writeFileSync(join(data, 'pg_hba.conf'), hba);
    const args = ['-D', data, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', `unix_socket_directories=${dir}`, '-c', 'fsync=off', '-c', 'shared_buffers=16MB', '-c', 'max_connections=20', '-c', 'logging_collector=off'];
    if (options.tls === true) args.push('-c', 'ssl=on', '-c', `ssl_cert_file=${join(dir, 'server.crt')}`, '-c', `ssl_key_file=${join(dir, 'server.key')}`);
    child = spawn(join(BIN, 'postgres'), args, { ...ids, env, cwd: dir, stdio: 'ignore' });
    const exited = new Promise<never>((_, reject) => child?.once('exit', (code) => reject(new Error(`postgres exited with code ${code ?? 'none'}`))));
    exited.catch(() => undefined);

    const admin = (sql: string, db = 'postgres'): Promise<string> => run('psql', ['-h', dir, '-p', String(port), '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-At', '-q', '-f', '-'], sql);
    const until = Date.now() + 20_000;
    for (;;) {
      const up = await Promise.race([admin('SELECT 1').then(() => true, () => false), exited]);
      if (up) break;
      if (Date.now() > until) throw new Error('postgres did not start in time');
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    await admin(
      [
        `CREATE ROLE shop_owner LOGIN PASSWORD '${passwords.owner}'`,
        `CREATE ROLE shop_reader LOGIN PASSWORD '${passwords.reader}'`,
        `SET password_encryption = 'md5'`,
        `CREATE ROLE md5user LOGIN PASSWORD '${passwords.md5}'`,
        'CREATE DATABASE shop OWNER shop_owner',
      ].join(';\n') + ';',
    );
    await admin(
      [
        'SET ROLE shop_owner',
        ...SHOP_SCHEMA,
        ...SHOP_DATA,
        'CREATE SEQUENCE ticket_numbers',
        'RESET ROLE',
        // The read-only login, made the way the app's own advice says to make it.
        'GRANT CONNECT ON DATABASE shop TO shop_reader, md5user',
        'GRANT USAGE ON SCHEMA public TO shop_reader, md5user',
        'GRANT SELECT ON ALL TABLES IN SCHEMA public TO shop_reader, md5user',
      ].join(';\n') + ';',
      'shop',
    );

    const stop = async (): Promise<void> => {
      const proc = child;
      child = null;
      if (proc !== null && proc.exitCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            resolve();
          }, 5000);
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          // SIGINT is PostgreSQL's "fast shutdown": disconnect everyone and stop.
          proc.kill('SIGINT');
        });
      }
      cleanup();
    };

    return {
      available: true,
      host: '127.0.0.1',
      port,
      database: 'shop',
      owner: 'shop_owner',
      ownerPassword: passwords.owner,
      reader: 'shop_reader',
      readerPassword: passwords.reader,
      md5user: 'md5user',
      md5Password: passwords.md5,
      ...(certificate !== null ? { tls: { ca: certificate.ca, hostname } } : {}),
      admin: (sql: string) => admin(sql, 'shop'),
      stop,
    };
  } catch (err) {
    child?.kill('SIGKILL');
    cleanup();
    return { available: false, reason: `a throwaway PostgreSQL could not be started (${err instanceof Error ? err.message.slice(0, 300) : 'unknown error'}); running as ${userInfo().username}` };
  }
}
