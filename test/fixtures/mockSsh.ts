/**
 * A secure-login (SSH) server on loopback, for the tunnel tests. Built on
 * the server half of ssh2. Every key and password here is generated for the
 * test and is not a real credential.
 *
 *   const ssh = await startMockSsh();
 *   ssh.port, ssh.fingerprint                      what a client pins
 *   ssh.username, ssh.password, ssh.clientKey      accepted sign-ins
 *   ssh.connections                                one record per connection, updated live
 *   ssh.useOtherHostKey()                          from now on, present a different host key
 *   await ssh.close()
 *
 * Forwarding (direct-tcpip) is allowed to loopback targets only.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import { Server, utils } from 'ssh2';
import type { Connection } from 'ssh2';
import { WAIT_MS } from './waits';

export interface MockSshConnection {
  /** Sign-in attempts, in order, as `method:outcome`. Empty when the client left before signing in. */
  auth: string[];
  authenticated: boolean;
  /** `host:port` of every forward the client asked for. */
  forwards: string[];
  closed: boolean;
}

export interface MockSsh {
  port: number;
  /** `SHA256:...` of the host key presented right now. */
  fingerprint: string;
  keyType: string;
  username: string;
  password: string;
  /** An OpenSSH private key the server accepts. */
  clientKey: string;
  /** The same key, protected by `clientKeyPassphrase`. */
  clientKeyEncrypted: string;
  clientKeyPassphrase: string;
  /** A valid private key the server does not accept. */
  strangerKey: string;
  connections: MockSshConnection[];
  useOtherHostKey(): void;
  /** Resolves once every connection so far has closed. */
  allClosed(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

const fingerprint = (publicBlob: Buffer): string => `SHA256:${createHash('sha256').update(publicBlob).digest('base64').replace(/=+$/, '')}`;

/**
 * A key pair this library can read back. About one in 250 of the pairs its own generator makes cannot be
 * (a key whose first byte is zero is written one byte short), which made every test using this fixture fail
 * now and then with "Malformed OpenSSH public key". Such a pair is thrown away and another one made.
 */
function keyPair(options?: { passphrase: string; cipher: string; rounds: number }): { private: string; public: string } {
  for (let attempt = 0; attempt < 50; attempt++) {
    const pair = options === undefined ? utils.generateKeyPairSync('ed25519') : utils.generateKeyPairSync('ed25519', options);
    const readable = !(utils.parseKey(pair.public) instanceof Error) && !(utils.parseKey(pair.private, options?.passphrase) instanceof Error);
    if (readable) return pair;
  }
  throw new Error('no usable test key could be made');
}

function hostKey(): { privateKey: string; fingerprint: string; keyType: string } {
  const pair = keyPair();
  const parsed = utils.parseKey(pair.private);
  if (parsed instanceof Error) throw parsed;
  return { privateKey: pair.private, fingerprint: fingerprint(parsed.getPublicSSH()), keyType: parsed.type };
}

const same = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

export async function startMockSsh(options: { username?: string; password?: string } = {}): Promise<MockSsh> {
  const username = options.username ?? 'tunnel';
  const password = options.password ?? 'mock-tunnel-password';
  const passphrase = 'mock-key-passphrase';
  const client = keyPair();
  const clientEncrypted = keyPair({ passphrase, cipher: 'aes256-ctr', rounds: 16 });
  const stranger = keyPair();
  const accepted = [client.public, clientEncrypted.public].map((text) => {
    const parsed = utils.parseKey(text);
    if (parsed instanceof Error) throw parsed;
    return parsed;
  });

  const connections: MockSshConnection[] = [];
  const sockets = new Set<net.Socket>();
  const live = new Set<Connection>();

  const handle = (connection: Connection): void => {
    const record: MockSshConnection = { auth: [], authenticated: false, forwards: [], closed: false };
    connections.push(record);
    live.add(connection);
    connection.on('authentication', (ctx) => {
      if (ctx.username !== username) {
        record.auth.push(`${ctx.method}:wrong-user`);
        ctx.reject(['password', 'publickey']);
        return;
      }
      if (ctx.method === 'password') {
        const ok = same(ctx.password, password);
        record.auth.push(`password:${ok ? 'ok' : 'wrong'}`);
        if (ok) ctx.accept();
        else ctx.reject(['password', 'publickey']);
        return;
      }
      if (ctx.method === 'publickey') {
        const key = accepted.find((entry) => entry.type === ctx.key.algo && entry.getPublicSSH().equals(ctx.key.data));
        if (key === undefined) {
          record.auth.push('publickey:unknown-key');
          ctx.reject(['password', 'publickey']);
          return;
        }
        // Without a signature the client is only asking whether this key would do.
        if (ctx.signature === undefined || ctx.blob === undefined) {
          ctx.accept();
          return;
        }
        const ok = key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true;
        record.auth.push(`publickey:${ok ? 'ok' : 'bad-signature'}`);
        if (ok) ctx.accept();
        else ctx.reject(['password', 'publickey']);
        return;
      }
      // "none" is how a client asks which methods exist.
      ctx.reject(['password', 'publickey']);
    });
    connection.on('ready', () => {
      record.authenticated = true;
      connection.on('tcpip', (accept, reject, info) => {
        record.forwards.push(`${info.destIP}:${info.destPort}`);
        if (info.destIP !== '127.0.0.1' && info.destIP !== 'localhost' && info.destIP !== '::1') {
          reject();
          return;
        }
        const target = net.connect({ host: '127.0.0.1', port: info.destPort });
        sockets.add(target);
        target.once('error', () => {
          sockets.delete(target);
          reject();
        });
        target.once('connect', () => {
          target.removeAllListeners('error');
          target.on('error', () => undefined);
          const channel = accept();
          channel.pipe(target).pipe(channel);
          channel.on('close', () => target.destroy());
          target.on('close', () => {
            sockets.delete(target);
            channel.close();
          });
        });
      });
    });
    connection.on('error', () => undefined);
    connection.on('close', () => {
      record.closed = true;
      live.delete(connection);
    });
  };

  // ssh2 fixes the host key when the server is made, so a "changed key" is a second server taking over the same port.
  let current = hostKey();
  const make = (key: string): Server => new Server({ hostKeys: [key] }, handle);
  let server = make(current.privateKey);
  const listen = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
  const port = await listen(0);
  const stop = (): Promise<void> =>
    new Promise((resolve) => {
      for (const connection of live) connection.end();
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });

  const api: MockSsh = {
    port,
    fingerprint: current.fingerprint,
    keyType: current.keyType,
    username,
    password,
    clientKey: client.private,
    clientKeyEncrypted: clientEncrypted.private,
    clientKeyPassphrase: passphrase,
    strangerKey: stranger.private,
    connections,
    useOtherHostKey(): void {
      const old = server;
      current = hostKey();
      api.fingerprint = current.fingerprint;
      old.close();
      server = make(current.privateKey);
      server.listen(port, '127.0.0.1');
    },
    // The limit is for a failure, not a delay: at least WAIT_MS, however short a time the caller named.
    async allClosed(timeoutMs = 3000): Promise<boolean> {
      const until = Date.now() + Math.max(timeoutMs, WAIT_MS);
      while (Date.now() < until) {
        if (connections.every((entry) => entry.closed)) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return connections.every((entry) => entry.closed);
    },
    close: stop,
  };
  return api;
}
