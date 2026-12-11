import { TELEGRAM_ORIGIN } from '../../../shared/gateway';

/**
 * The few Bot API calls the bot needs, over HTTPS only
 * (core.telegram.org/bots/api: "All queries to the Telegram Bot API must be
 * served over HTTPS and need to be presented in this form:
 * https://api.telegram.org/bot<token>/METHOD_NAME").
 *
 * The token is part of the request path. So no address is ever logged or put
 * in an error from this file: errors carry the method name, a kind and
 * Telegram's own short description, nothing else.
 */

export type TelegramErrorKind = 'auth' | 'conflict' | 'rate_limit' | 'bad_request' | 'server' | 'network';

export class TelegramError extends Error {
  readonly kind: TelegramErrorKind;
  /** For 'rate_limit': how long Telegram asked the bot to wait. */
  readonly retryAfterMs: number | undefined;

  constructor(kind: TelegramErrorKind, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'TelegramError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface TelegramApiOptions {
  /** Without a trailing slash. Tests point it at a stand-in server. */
  apiBase?: string;
  /** The token, or a broker handle that only `fetch` can turn into one. */
  token: string;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
  signal?: AbortSignal;
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RATE_LIMIT_RETRIES = 3;
/** A longer wait than this is reported instead of slept through: nobody is helped by a reply a minute late. */
const MAX_RATE_LIMIT_WAIT_MS = 20_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

export class TelegramApi {
  private readonly base: string;

  constructor(private readonly options: TelegramApiOptions) {
    // Built once from whatever the vault handed out. Never logged, never placed in an error.
    this.base = `${(options.apiBase ?? TELEGRAM_ORIGIN).replace(/\/+$/, '')}/bot${options.token}`;
  }

  /**
   * One call. `obeyRateLimit` waits as long as Telegram asks (up to a bound)
   * and tries again; a failed send is otherwise never repeated here, because
   * sending the same message twice is worse than failing.
   */
  async call(method: string, body: Record<string, unknown>, opts: { timeoutMs?: number; obeyRateLimit?: boolean } = {}): Promise<unknown> {
    let rateLimitRetries = 0;
    for (;;) {
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
      const signal = this.options.signal !== undefined ? AbortSignal.any([this.options.signal, timeout]) : timeout;
      let res: Response;
      let parsed: Record<string, unknown> | null;
      try {
        res = await this.options.fetch(`${this.base}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
        parsed = asRecord(await res.json().catch(() => null));
      } catch {
        // The cause is dropped on purpose: a network error can quote the address, and the address holds the token.
        throw new TelegramError('network', this.options.signal?.aborted === true ? 'The bot was stopped.' : 'Could not reach Telegram. Check your internet connection and try again.');
      }
      if (res.ok && parsed?.ok === true) return parsed.result;

      const description = typeof parsed?.description === 'string' ? parsed.description.slice(0, 200) : '';
      if (res.status === 429) {
        const fromBody = asRecord(parsed?.parameters)?.retry_after;
        const fromHeader = Number(res.headers.get('retry-after'));
        const seconds = typeof fromBody === 'number' ? fromBody : Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : 1;
        const waitMs = Math.max(0, Math.ceil(seconds * 1000));
        rateLimitRetries += 1;
        if (opts.obeyRateLimit !== true || rateLimitRetries > MAX_RATE_LIMIT_RETRIES || waitMs > MAX_RATE_LIMIT_WAIT_MS) {
          throw new TelegramError('rate_limit', 'Telegram asked the bot to slow down. Try again in a minute.', waitMs);
        }
        await this.options.sleep(waitMs);
        if (this.options.signal?.aborted === true) throw new TelegramError('network', 'The bot was stopped.');
        continue;
      }
      // An unknown token answers 401 "Unauthorized"; one of the wrong shape answers 404 "Not Found".
      if (res.status === 401 || res.status === 404) throw new TelegramError('auth', 'Telegram did not accept that bot token.');
      if (res.status === 409) throw new TelegramError('conflict', 'Another program is already reading this bot\'s messages.');
      if (res.status >= 500) throw new TelegramError('server', 'Telegram is having problems right now. Try again in a minute.');
      throw new TelegramError('bad_request', `Telegram refused ${method}: ${description || `status ${res.status}`}`);
    }
  }
}
