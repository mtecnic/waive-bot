import { z } from 'zod';
import { listedExactly } from '../../agent-host/connectors/http/request';
import type { HttpApiConnector } from '../../shared/connectors';
import { UnencryptedError } from './guardedFetch';

/**
 * Exchanges a client id and its secret for a short-lived token at the
 * service's own address (OAuth's client credentials grant). Done here, in
 * the main process, so that the secret goes to that one address and nowhere
 * else: what the agent host gets for a call is a stand-in for the token.
 */

/**
 * A token address that does not answer in this time is treated as down. Shorter than the 10 seconds the agent host
 * waits for a secret (`DEFAULT_CONTROL_TIMEOUT_MS`), so that a bot hears "not answering" and not "nothing is saved".
 */
export const REQUEST_TIMEOUT_MS = 8_000;
const MAX_REPLY_BYTES = 64 * 1024;

const TokenReply = z.object({
  access_token: z.string().min(1).max(8192),
  expires_in: z.coerce.number().int().min(1).max(31_536_000).optional(),
  scope: z.string().max(8192).optional(),
});

/** The names Shopify documents, and the standard's own for a wrong id or secret. Nothing else of an answer is passed on. */
const KNOWN_REFUSALS = ['shop_not_permitted', 'app_not_installed', 'application_cannot_be_found', 'invalid_client', 'unauthorized_client', 'invalid_request'] as const;
export type TokenRefusal = (typeof KNOWN_REFUSALS)[number] | 'refused' | 'unreachable' | 'not-allowed';

export type TokenAnswer = { ok: true; token: string; expiresInMs: number; /** The rights the token carries, where the service says. */ scopes?: string[] } | { ok: false; why: TokenRefusal };

export interface TokenFetchers {
  /** For an address the owner listed by name and port: one inside their network is open, one outside it only with https. */
  listedFetch: typeof fetch;
  /** For every other: the name is resolved once and an address inside the owner's network is refused. */
  guardedFetch: typeof fetch;
}

/** Where the secret is sent, or null: always the connection's own origin, encrypted unless the owner listed that very address. */
export function tokenAddress(connector: HttpApiConnector): { url: string; listed: boolean } | null {
  if (connector.auth.type !== 'client-credentials' || connector.tunnel !== undefined) return null;
  try {
    const base = new URL(connector.baseUrl);
    const url = new URL(connector.auth.tokenPath, base.origin);
    if (url.origin !== base.origin || base.username !== '' || base.password !== '') return null;
    const listed = listedExactly(connector, url);
    return url.protocol === 'https:' || (url.protocol === 'http:' && listed) ? { url: url.href, listed } : null;
  } catch {
    return null;
  }
}

async function textOf(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    total += value.byteLength;
    if (total > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

export async function requestToken(connector: HttpApiConnector, client: { id: string; secret: string }, fetchers: TokenFetchers, timeoutMs = REQUEST_TIMEOUT_MS): Promise<TokenAnswer> {
  const at = tokenAddress(connector);
  if (at === null) return { ok: false, why: 'not-allowed' };
  let status: number;
  let text: string | null;
  try {
    const res = await (at.listed ? fetchers.listedFetch : fetchers.guardedFetch)(at.url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client.id, client_secret: client.secret }).toString(),
      // "Go elsewhere" would be asking for the secret to be sent elsewhere.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    text = await textOf(res);
  } catch (err) {
    return { ok: false, why: err instanceof UnencryptedError ? 'not-allowed' : 'unreachable' };
  }
  if (status === 429 || status >= 500) return { ok: false, why: 'unreachable' };
  if (status >= 200 && status < 300 && text !== null) {
    try {
      const reply = TokenReply.safeParse(JSON.parse(text));
      if (reply.success) return { ok: true, token: reply.data.access_token, expiresInMs: (reply.data.expires_in ?? 3600) * 1000, ...(reply.data.scope !== undefined ? { scopes: reply.data.scope.split(/[\s,]+/).filter((scope) => /^[a-z0-9_:.]{1,80}$/i.test(scope)).slice(0, 200) } : {}) };
    } catch {
      // Not the answer of a token address: refused, below.
    }
  }
  return { ok: false, why: KNOWN_REFUSALS.find((name) => text?.includes(name) === true) ?? 'refused' };
}

/** For the owner, after "Save and check". The first three are Shopify's documented cases. */
export const TOKEN_REFUSED: Readonly<Record<TokenRefusal, string>> = {
  shop_not_permitted: 'The shop says this app is not from the same organisation as the shop. Make the app in the Dev Dashboard of the account the shop belongs to, and check the shop\'s address.',
  app_not_installed: 'The app is not installed in this shop yet. In the Dev Dashboard open your app, press "Install app" and choose this shop. Also check the shop\'s address.',
  application_cannot_be_found: 'No app has this client ID. Copy the Client ID again from the app\'s Settings page; it is not the number in the address of that page.',
  invalid_client: 'The client ID or the client secret was not accepted. Copy both again.',
  unauthorized_client: 'This app may not sign in this way. Check how it is set up, and copy the client ID and secret again.',
  invalid_request: 'The client ID or the client secret was not accepted. Copy both again.',
  refused: 'The service did not accept the client ID and secret, and gave no reason this app knows. Check the address, and copy both again.',
  unreachable: 'The service did not answer when asked to sign in. Check the address and your internet connection, then try again.',
  'not-allowed': 'The client ID and secret were not sent: the address of this connection is not encrypted, or it is reached through a tunnel.',
};
