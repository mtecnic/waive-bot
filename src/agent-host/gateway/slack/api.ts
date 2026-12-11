import { SLACK_ORIGIN } from '../../../shared/gateway';

/**
 * The Slack Web API calls the bot needs (api.slack.com/web): JSON bodies, the
 * token in the Authorization header, and an answer that is HTTP 200 with
 * `ok: false` and a short error code when Slack refuses.
 */

export type SlackErrorKind = 'auth' | 'rate_limit' | 'refused' | 'server' | 'network';

export class SlackError extends Error {
  readonly kind: SlackErrorKind;
  /** Slack's own short code, e.g. `channel_not_found`. Never free text from a message. */
  readonly code: string | undefined;

  constructor(kind: SlackErrorKind, message: string, code?: string) {
    super(message);
    this.name = 'SlackError';
    this.kind = kind;
    this.code = code;
  }
}

export interface SlackApiOptions {
  /** Without a trailing slash, e.g. https://slack.com/api. Tests point it at a stand-in server. */
  apiBase?: string;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
  signal?: AbortSignal;
}

export const SLACK_API_BASE = `${SLACK_ORIGIN}/api`;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_WAIT_MS = 20_000;
/** Codes that mean the token itself is no good; trying again cannot help. */
const AUTH_CODES = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'not_allowed_token_type', 'no_permission']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

export class SlackApi {
  private readonly base: string;

  constructor(private readonly options: SlackApiOptions) {
    this.base = (options.apiBase ?? SLACK_API_BASE).replace(/\/+$/, '');
  }

  /** One call with `token` (or a broker handle for it) in the Authorization header. Obeys `Retry-After`. */
  async call(method: string, token: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    let rateLimitRetries = 0;
    for (;;) {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = this.options.signal !== undefined ? AbortSignal.any([this.options.signal, timeout]) : timeout;
      let res: Response;
      let parsed: Record<string, unknown> | null;
      try {
        res = await this.options.fetch(`${this.base}/${method}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(body),
          signal,
        });
        parsed = res.status === 429 ? null : asRecord(await res.json().catch(() => null));
      } catch {
        throw new SlackError('network', this.options.signal?.aborted === true ? 'The bot was stopped.' : 'Could not reach Slack. Check your internet connection and try again.');
      }
      if (res.status === 429) {
        const seconds = Number(res.headers.get('retry-after'));
        const waitMs = Math.max(0, Math.ceil((Number.isFinite(seconds) && seconds > 0 ? seconds : 1) * 1000));
        rateLimitRetries += 1;
        if (rateLimitRetries > MAX_RATE_LIMIT_RETRIES || waitMs > MAX_RATE_LIMIT_WAIT_MS) throw new SlackError('rate_limit', 'Slack asked the bot to slow down. Try again in a minute.');
        await this.options.sleep(waitMs);
        if (this.options.signal?.aborted === true) throw new SlackError('network', 'The bot was stopped.');
        continue;
      }
      if (res.status >= 500) throw new SlackError('server', 'Slack is having problems right now. Try again in a minute.');
      if (parsed?.ok === true) return parsed;
      const code = typeof parsed?.error === 'string' && /^[a-z0-9_]{1,60}$/.test(parsed.error) ? parsed.error : undefined;
      if (res.status === 401 || res.status === 403 || (code !== undefined && AUTH_CODES.has(code))) throw new SlackError('auth', 'Slack did not accept that token.', code);
      throw new SlackError('refused', `Slack refused ${method}${code !== undefined ? ` (${code})` : ''}.`, code);
    }
  }
}
