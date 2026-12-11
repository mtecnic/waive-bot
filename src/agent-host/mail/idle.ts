/**
 * Keeps a mailbox's "tell me when something arrives" wait going (IMAP IDLE).
 *
 * The wait is an extra on top of looking every few minutes, never instead of
 * it: when the server has no such wait, or the wait fails, nothing is shown
 * to the owner and mail keeps arriving at the usual interval. So every
 * failure here is quiet: a log line, a pause that grows, another try.
 */
import type { Log } from '../contracts';
import { MailConnectorError } from './types';
import type { MailboxConnector } from './types';

/** Servers drop a wait left standing for 30 minutes (RFC 2177 says to renew before 29). */
export const IDLE_REFRESH_MS = 25 * 60_000;
export const IDLE_REFRESH_MAX_MS = 29 * 60_000;
export const IDLE_RETRY_BASE_MS = 5_000;
export const IDLE_RETRY_CAP_MS = 15 * 60_000;

/** The server does not offer the wait at all. Asking again would get the same answer. */
export class MailIdleUnsupportedError extends MailConnectorError {
  constructor() {
    super('protocol', 'This mail server cannot announce new mail by itself, so the app looks every few minutes instead.');
    this.name = 'MailIdleUnsupportedError';
  }
}

/** The renewal interval actually used: what was asked for, kept under the limit servers enforce. */
export function idleRefreshMs(asked: number | undefined): number {
  const wanted = asked !== undefined && Number.isFinite(asked) ? asked : IDLE_REFRESH_MS;
  return Math.min(Math.max(Math.floor(wanted), 50), IDLE_REFRESH_MAX_MS);
}

/** How long to pause before trying the wait again: doubling, capped. */
export function idleRetryDelayMs(failuresInARow: number, baseMs: number = IDLE_RETRY_BASE_MS, capMs: number = IDLE_RETRY_CAP_MS): number {
  return Math.min(baseMs * 2 ** Math.min(Math.max(failuresInARow - 1, 0), 12), capMs);
}

export type IdleState = 'waiting' | 'retrying' | 'unsupported' | 'stopped';

export interface IdleKeeperOptions {
  connector: MailboxConnector;
  folder: string;
  refreshMs?: number;
  /** Something may have arrived: fetch now. Also called after a reconnect, for what came while the wait was down. */
  onChange(): void;
  onState?(state: IdleState): void;
  /** Stops the wait for good (the mailbox was disconnected, switched off, or the app is closing). */
  signal: AbortSignal;
  retryBaseMs?: number;
  retryCapMs?: number;
  log: Log;
}

/**
 * Runs until `signal` fires or the server turns out not to offer the wait. Never rejects.
 * A wait that held for a while counts as healthy again, so one drop a day does not grow the pause.
 */
export async function keepIdle(options: IdleKeeperOptions): Promise<void> {
  const { connector, signal } = options;
  const idle = connector.idle?.bind(connector);
  if (idle === undefined) {
    options.onState?.('unsupported');
    return;
  }
  const refreshMs = idleRefreshMs(options.refreshMs);
  const baseMs = options.retryBaseMs ?? IDLE_RETRY_BASE_MS;
  let failures = 0;
  while (!signal.aborted) {
    const began = Date.now();
    options.onState?.('waiting');
    try {
      await idle(options.folder, { refreshMs, onChange: options.onChange }, signal);
      // Resolved without the signal: the connector ended the wait by itself. Treated as a drop.
      if (signal.aborted) break;
    } catch (err) {
      if (signal.aborted) break;
      if (err instanceof MailIdleUnsupportedError) {
        options.onState?.('unsupported');
        return;
      }
      options.log(`mailbox ${connector.mailboxId}: waiting for new mail stopped (${err instanceof MailConnectorError ? err.kind : 'error'}); looking every few minutes meanwhile`);
    }
    failures = Date.now() - began >= Math.max(baseMs * 4, 20_000) ? 1 : failures + 1;
    options.onState?.('retrying');
    const pause = idleRetryDelayMs(failures, baseMs, options.retryCapMs ?? IDLE_RETRY_CAP_MS);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, pause);
      timer.unref?.();
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
    // Whatever arrived while nobody was listening is fetched now rather than at the next interval.
    if (!signal.aborted) options.onChange();
  }
  options.onState?.('stopped');
}
