import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresDriver } from '../../../src/agent-host/connectors/db/postgres';
import { createTunnelOpener, fingerprintMatches, fingerprintOf, keyTypeOf } from '../../../src/agent-host/connectors/tunnel/index';
import { TunnelError } from '../../../src/agent-host/connectors/types';
import { SshTunnelConfig } from '../../../src/shared/connectors';
import { startMockPostgres } from '../../fixtures/mockPostgres';
import type { MockPostgres } from '../../fixtures/mockPostgres';
import { startMockSsh } from '../../fixtures/mockSsh';
import type { MockSsh } from '../../fixtures/mockSsh';
import { connectorOf } from './rig';

let ssh: MockSsh;
let pg: MockPostgres;
let web: http.Server;
let webPort: number;
const opener = createTunnelOpener();
const never = new AbortController().signal;

beforeAll(async () => {
  ssh = await startMockSsh();
  pg = await startMockPostgres({ auth: 'scram' });
  pg.on(/FROM customers/, { columns: [{ name: 'id', oid: 23 }, 'name'], rows: [['1', 'Ada Example']] });
  web = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ path: req.url, host: req.headers.host }));
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  webPort = (web.address() as net.AddressInfo).port;
});
afterAll(async () => {
  await ssh.close();
  await pg.close();
  await new Promise((resolve) => web.close(resolve));
});
afterEach(() => {
  ssh.connections.length = 0;
});

const config = (extra: Partial<SshTunnelConfig> = {}): SshTunnelConfig =>
  SshTunnelConfig.parse({ host: '127.0.0.1', port: ssh.port, username: ssh.username, auth: 'password', hostKeyFingerprint: ssh.fingerprint, ...extra });

const failure = (work: Promise<unknown>): Promise<TunnelError> =>
  work.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: unknown) => err as TunnelError,
  );

function httpGet(stream: Duplex, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: 'office-app.internal', path, method: 'GET', createConnection: () => stream as net.Socket }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('C5 outbound SSH tunnel', () => {
  it('C5 checking a server reads its key and type and leaves before any sign-in', async () => {
    const seen = await opener.probeHostKey('127.0.0.1', ssh.port, never);
    expect(seen).toEqual({ fingerprint: ssh.fingerprint, keyType: 'ssh-ed25519' });
    expect(seen.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    // What the probe returns is exactly what the settings accept as a pinned key.
    expect(SshTunnelConfig.shape.hostKeyFingerprint.safeParse(seen.fingerprint).success).toBe(true);
    expect(await ssh.allClosed()).toBe(true);
    expect(ssh.connections).toHaveLength(1);
    expect(ssh.connections[0]).toMatchObject({ auth: [], authenticated: false, forwards: [] });
  });

  it('C5 through the tunnel, a PostgreSQL query reaches a loopback database; afterwards the server sees the connection closed and nothing is left open', async () => {
    const tunnel = await opener.open(config(), { password: ssh.password }, { host: '127.0.0.1', port: pg.port }, never);
    expect(opener.active()).toBe(1);
    let rows: unknown[][];
    try {
      // The database address is one only the far side can reach: here it is never dialled from this process.
      const connector = connectorOf({ engine: 'postgresql', host: '127.0.0.1', port: pg.port, database: 'shop', username: 'reader', tls: 'off' });
      const session = await createPostgresDriver().connect(connector, { dbPassword: 'mock-db-password' }, { readOnly: true, stream: tunnel.stream, signal: never });
      try {
        rows = (await session.query('SELECT id, name FROM customers', { maxRows: 10, timeoutMs: 5000 })).rows;
      } finally {
        await session.close();
      }
    } finally {
      await tunnel.close();
    }
    expect(rows).toEqual([[1, 'Ada Example']]);
    expect(opener.active()).toBe(0);
    expect(await ssh.allClosed()).toBe(true);
    expect(ssh.connections[0]).toMatchObject({ auth: ['password:ok'], authenticated: true, forwards: [`127.0.0.1:${pg.port}`], closed: true });
    expect(opener.active()).toBe(0);
    expect(tunnel.stream.writable).toBe(false);
    await expect.poll(() => pg.openSessions()).toBe(0);
    // Closing twice is harmless.
    await tunnel.close();
  });

  it('C5 through the tunnel, an HTTP request reaches a loopback app, with a key as the sign-in', async () => {
    const tunnel = await opener.open(config({ auth: 'key' }), { key: ssh.clientKey }, { host: '127.0.0.1', port: webPort }, never);
    try {
      const answer = await httpGet(tunnel.stream, '/api/orders?open=1');
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ path: '/api/orders?open=1', host: 'office-app.internal:80' });
    } finally {
      await tunnel.close();
    }
    expect(ssh.connections[0]).toMatchObject({ auth: ['publickey:ok'], authenticated: true, forwards: [`127.0.0.1:${webPort}`] });
    expect(await ssh.allClosed()).toBe(true);
    expect(opener.active()).toBe(0);
  });

  it('C5 a key protected by a passphrase works with it, and is a plain error without it', async () => {
    const tunnel = await opener.open(config({ auth: 'key' }), { key: ssh.clientKeyEncrypted, passphrase: ssh.clientKeyPassphrase }, { host: '127.0.0.1', port: webPort }, never);
    await tunnel.close();
    expect(ssh.connections[0]?.authenticated).toBe(true);
    const err = await failure(opener.open(config({ auth: 'key' }), { key: ssh.clientKeyEncrypted }, { host: '127.0.0.1', port: webPort }, never));
    expect(err).toBeInstanceOf(TunnelError);
    expect(err).toMatchObject({ kind: 'auth', message: 'The saved key could not be read. It may not be a private key, or its passphrase may be missing or wrong.' });
    expect(opener.active()).toBe(0);
  });

  it('C5 a changed host key is refused before any sign-in, and the error carries what the server presented', async () => {
    const pinned = ssh.fingerprint;
    ssh.useOtherHostKey();
    try {
      expect(ssh.fingerprint).not.toBe(pinned);
      for (const [auth, secret] of [['password', { password: ssh.password }], ['key', { key: ssh.clientKey }]] as const) {
        const err = await failure(opener.open(config({ auth, hostKeyFingerprint: pinned }), secret, { host: '127.0.0.1', port: pg.port }, never));
        expect(err).toBeInstanceOf(TunnelError);
        expect(err.kind).toBe('host-key-changed');
        expect(err.seenFingerprint).toBe(ssh.fingerprint);
        expect(err.message).toContain('before signing in');
      }
      expect(await ssh.allClosed()).toBe(true);
      expect(ssh.connections).toHaveLength(2);
      // The server never saw a user name, a password or a key: the conversation ended at its own introduction.
      for (const connection of ssh.connections) expect(connection).toMatchObject({ auth: [], authenticated: false, forwards: [] });
      expect(opener.active()).toBe(0);
      // Pinned to the new key (the owner checked the server again), it works.
      const tunnel = await opener.open(config({ hostKeyFingerprint: ssh.fingerprint }), { password: ssh.password }, { host: '127.0.0.1', port: webPort }, never);
      await tunnel.close();
    } finally {
      ssh.connections.length = 0;
    }
  });

  it('C5 a wrong password, a key the server does not know and a missing secret are plain sign-in errors', async () => {
    const wrong = await failure(opener.open(config(), { password: 'not-it' }, { host: '127.0.0.1', port: pg.port }, never));
    expect(wrong).toMatchObject({ kind: 'auth', message: 'The server did not accept the sign-in. Check the user name and the key or password.' });
    const stranger = await failure(opener.open(config({ auth: 'key' }), { key: ssh.strangerKey }, { host: '127.0.0.1', port: pg.port }, never));
    expect(stranger.kind).toBe('auth');
    const garbage = await failure(opener.open(config({ auth: 'key' }), { key: 'this is not a key' }, { host: '127.0.0.1', port: pg.port }, never));
    expect(garbage).toMatchObject({ kind: 'auth', message: 'The saved key could not be read. It may not be a private key, or its passphrase may be missing or wrong.' });
    expect(await failure(opener.open(config({ auth: 'key' }), {}, { host: '127.0.0.1', port: pg.port }, never))).toMatchObject({ kind: 'auth', message: 'No key has been saved for the secure tunnel.' });
    expect(await failure(opener.open(config(), { key: ssh.clientKey }, { host: '127.0.0.1', port: pg.port }, never))).toMatchObject({ kind: 'auth', message: 'No password has been saved for the secure tunnel.' });
    const wrongUser = await failure(opener.open(config({ username: 'someone-else' }), { password: ssh.password }, { host: '127.0.0.1', port: pg.port }, never));
    expect(wrongUser.kind).toBe('auth');
    expect(await ssh.allClosed()).toBe(true);
    expect(ssh.connections.every((connection) => !connection.authenticated && connection.forwards.length === 0)).toBe(true);
    expect(opener.active()).toBe(0);
  });

  it('C5 a target the far side cannot or will not reach is told apart from a server that cannot be reached', async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const deadPort = (closed.address() as net.AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));

    const noTarget = await failure(opener.open(config(), { password: ssh.password }, { host: '127.0.0.1', port: deadPort }, never));
    expect(noTarget).toMatchObject({ kind: 'refused' });
    const notAllowed = await failure(opener.open(config(), { password: ssh.password }, { host: '10.99.0.1', port: 5432 }, never));
    expect(notAllowed.kind).toBe('refused');
    expect(await ssh.allClosed()).toBe(true);

    const noServer = await failure(opener.open(config({ port: deadPort }), { password: ssh.password }, { host: '127.0.0.1', port: pg.port }, never));
    expect(noServer.kind).toBe('unreachable');
    expect(noServer.message).toContain('refused the connection');
    expect((await failure(opener.probeHostKey('127.0.0.1', deadPort, never))).kind).toBe('unreachable');
    expect(opener.active()).toBe(0);
  });

  it('C5 something that is not an SSH server, and a stopped call, end cleanly', async () => {
    expect((await failure(opener.probeHostKey('127.0.0.1', webPort, never))).kind).toBe('unreachable');
    const stopped = new AbortController();
    stopped.abort();
    expect((await failure(opener.open(config(), { password: ssh.password }, { host: '127.0.0.1', port: pg.port }, stopped.signal))).kind).toBe('timeout');
    expect((await failure(opener.probeHostKey('127.0.0.1', ssh.port, stopped.signal))).kind).toBe('timeout');
    expect(opener.active()).toBe(0);
  });

  it('C5 no port listens on this machine while a tunnel is open', async () => {
    const listening = (): number => (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles().filter((handle) => handle instanceof net.Server && handle.listening).length;
    const before = listening();
    const tunnel = await opener.open(config(), { password: ssh.password }, { host: '127.0.0.1', port: webPort }, never);
    try {
      expect(listening()).toBe(before);
    } finally {
      await tunnel.close();
    }
  });

  it('C5 fingerprints are compared whole, in the form OpenSSH prints', () => {
    const key = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]);
    const print = fingerprintOf(key);
    expect(print).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(keyTypeOf(key)).toBe('ssh-ed25519');
    expect(keyTypeOf(Buffer.from([1, 2]))).toBe('unknown');
    expect(fingerprintMatches(key, print)).toBe(true);
    expect(fingerprintMatches(key, `${print}=`)).toBe(true);
    expect(fingerprintMatches(key, `${print.slice(0, -1)}A`)).toBe(false);
    expect(fingerprintMatches(key, 'SHA256:')).toBe(false);
    expect(fingerprintMatches(Buffer.concat([key, Buffer.from([0])]), print)).toBe(false);
  });
});
