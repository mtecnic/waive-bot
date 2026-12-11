import { createHash, timingSafeEqual } from 'node:crypto';
import { Client } from 'ssh2';
import type { ConnectConfig } from 'ssh2';
import type { SshTunnelConfig } from '../../../shared/connectors';
import { TunnelError } from '../types';
import type { TunnelHandle, TunnelOpener } from '../types';

/**
 * Outbound SSH tunnels, for a database or an app that can only be reached
 * from another computer on the owner's network. This folder is the only
 * place in the app that may import `ssh2`.
 *
 * Three rules shape everything here:
 *  - The server must be the one the owner confirmed. Its key is compared
 *    with the pinned fingerprint before any sign-in is attempted; a server
 *    that presents another key learns nothing, not even the user name.
 *  - No port ever listens on this machine. The tunnel is one stream handed
 *    to the caller, so no other program can ride along.
 *  - A tunnel lives for one call. Whoever opened it closes it in `finally`.
 *
 * NOT VERIFIED against real SSH servers (OpenSSH on an office machine, a
 * NAS, a cloud host). It is tested against an ssh2 server on this machine.
 */

const READY_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 15_000;
const CLOSE_WAIT_MS = 2000;

/** `SHA256:` and the unpadded base64 of the key's SHA-256, as OpenSSH prints it. */
export function fingerprintOf(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/** The algorithm name at the front of a host key, e.g. `ssh-ed25519`. */
export function keyTypeOf(key: Buffer): string {
  if (key.length < 4) return 'unknown';
  const length = key.readUInt32BE(0);
  if (length === 0 || length > 64 || key.length < 4 + length) return 'unknown';
  const name = key.toString('latin1', 4, 4 + length);
  return /^[\x21-\x7e]+$/.test(name) ? name : 'unknown';
}

/**
 * Whether a presented key is the pinned one. The comparison takes the same
 * time whatever the keys are, so a server cannot learn how close a forged
 * key came.
 */
export function fingerprintMatches(key: Buffer, pinned: string): boolean {
  const expected = Buffer.from(pinned.replace(/^SHA256:/, '').replace(/=+$/, ''), 'base64');
  const seen = createHash('sha256').update(key).digest();
  return expected.length === seen.length && timingSafeEqual(expected, seen);
}

interface SshError extends Error {
  level?: string;
  code?: string;
  reason?: number | string;
}

function connectFailure(err: SshError): TunnelError {
  if (err.level === 'client-authentication') return new TunnelError('auth', 'The server did not accept the sign-in. Check the user name and the key or password.');
  if (err.level === 'client-timeout') return new TunnelError('timeout', 'The server did not answer in time.');
  const code = err.code ?? '';
  if (code === 'ETIMEDOUT') return new TunnelError('timeout', 'The server did not answer in time.');
  if (code === 'ECONNREFUSED') return new TunnelError('unreachable', 'The server refused the connection. Secure login (SSH) may be switched off there, or the port may be wrong.');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new TunnelError('unreachable', 'No server was found at that address.');
  return new TunnelError('unreachable', 'The server could not be reached, or it did not answer like a secure login (SSH) server.');
}

export interface TunnelOpenerWithCount extends TunnelOpener {
  /** How many tunnels are open right now. Zero between calls. */
  active(): number;
}

export function createTunnelOpener(deps: { log(message: string, err?: unknown): void } = { log: () => undefined }): TunnelOpenerWithCount {
  const open = new Set<Client>();

  return {
    active: () => open.size,

    open(config: SshTunnelConfig, secret, target, signal): Promise<TunnelHandle> {
      return new Promise<TunnelHandle>((resolve, reject) => {
        if (signal.aborted) {
          reject(new TunnelError('timeout', 'Stopped before connecting.'));
          return;
        }
        const auth: Pick<ConnectConfig, 'privateKey' | 'passphrase' | 'password'> = {};
        if (config.auth === 'key') {
          if (secret.key === undefined || secret.key.trim() === '') {
            reject(new TunnelError('auth', 'No key has been saved for the secure tunnel.'));
            return;
          }
          auth.privateKey = secret.key;
          if (secret.passphrase !== undefined && secret.passphrase !== '') auth.passphrase = secret.passphrase;
        } else {
          if (secret.password === undefined || secret.password === '') {
            reject(new TunnelError('auth', 'No password has been saved for the secure tunnel.'));
            return;
          }
          auth.password = secret.password;
        }

        const client = new Client();
        let settled = false;
        let changed: string | null = null;
        const onAbort = (): void => fail(new TunnelError('timeout', 'Stopped.'));
        const fail = (err: TunnelError): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          open.delete(client);
          client.destroy();
          reject(err);
        };
        signal.addEventListener('abort', onAbort, { once: true });

        client.on('error', (err: SshError) => {
          // A refused host key surfaces as a generic handshake error; what matters is why we refused it.
          if (changed !== null) {
            fail(new TunnelError('host-key-changed', 'The server presented a different security key from the one that was confirmed, so the connection was stopped before signing in.', changed));
            return;
          }
          if (!settled) fail(connectFailure(err));
          else deps.log('tunnel connection error', err.message);
        });
        client.on('close', () => {
          open.delete(client);
          if (changed !== null) fail(new TunnelError('host-key-changed', 'The server presented a different security key from the one that was confirmed, so the connection was stopped before signing in.', changed));
          else fail(new TunnelError('unreachable', 'The server closed the connection before the tunnel was open.'));
        });
        client.on('ready', () => {
          // "127.0.0.1:0" is only what the far side is told about where the request came from. Nothing listens here.
          client.forwardOut('127.0.0.1', 0, target.host, target.port, (err, stream) => {
            if (err !== undefined && err !== null) {
              fail(new TunnelError('refused', 'The server was reached, but it could not connect on to the address behind it.'));
              return;
            }
            if (settled) {
              stream.destroy();
              return;
            }
            settled = true;
            signal.removeEventListener('abort', onAbort);
            let closing: Promise<void> | null = null;
            resolve({
              stream,
              close(): Promise<void> {
                closing ??= new Promise<void>((done) => {
                  stream.destroy();
                  if (!open.has(client)) {
                    client.destroy();
                    done();
                    return;
                  }
                  const timer = setTimeout(() => {
                    client.destroy();
                    open.delete(client);
                    done();
                  }, CLOSE_WAIT_MS);
                  client.once('close', () => {
                    clearTimeout(timer);
                    open.delete(client);
                    done();
                  });
                  client.end();
                });
                return closing;
              },
            });
          });
        });

        open.add(client);
        try {
          client.connect({
            host: config.host,
            port: config.port,
            username: config.username,
            ...auth,
            readyTimeout: READY_TIMEOUT_MS,
            // Decided here and nowhere else: no agent, no keyboard prompts, no known_hosts file.
            tryKeyboard: false,
            hostVerifier: (key: Buffer): boolean => {
              if (fingerprintMatches(key, config.hostKeyFingerprint)) return true;
              changed = fingerprintOf(key);
              return false;
            },
          });
        } catch {
          // ssh2 reads the key before it connects, and throws when it cannot.
          fail(new TunnelError('auth', 'The saved key could not be read. It may not be a private key, or its passphrase may be missing or wrong.'));
        }
      });
    },

    probeHostKey(host: string, port: number, signal: AbortSignal): Promise<{ fingerprint: string; keyType: string }> {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(new TunnelError('timeout', 'Stopped before connecting.'));
          return;
        }
        const client = new Client();
        let seen: Buffer | null = null;
        let settled = false;
        const finish = (err: TunnelError | null): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          client.destroy();
          if (seen !== null) resolve({ fingerprint: fingerprintOf(seen), keyType: keyTypeOf(seen) });
          else reject(err ?? new TunnelError('unreachable', 'The server closed the connection before showing its security key.'));
        };
        const onAbort = (): void => {
          seen = null;
          finish(new TunnelError('timeout', 'Stopped.'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        client.on('error', (err: SshError) => finish(connectFailure(err)));
        client.on('close', () => finish(null));
        // Never reached: the key is refused below, which ends the conversation before any sign-in.
        client.on('ready', () => finish(null));
        try {
          client.connect({
            host,
            port,
            // Required by the library and never sent: the connection ends before the sign-in step.
            username: 'probe',
            readyTimeout: PROBE_TIMEOUT_MS,
            tryKeyboard: false,
            hostVerifier: (key: Buffer): boolean => {
              seen = Buffer.from(key);
              return false;
            },
          });
        } catch (err) {
          deps.log('host key probe could not start', err);
          finish(new TunnelError('unreachable', 'The server could not be reached.'));
        }
      });
    },
  };
}
