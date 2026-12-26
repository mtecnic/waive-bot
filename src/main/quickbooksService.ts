import { z } from 'zod';
import type { AuditInput } from '../shared/audit';
import type { QuickBooksConnector } from '../shared/connectors';
import { QuickBooksCompanyId } from '../shared/connectors';
import type { OkMessage, QuickbooksStatus } from '../shared/ipc';
import { missingScopes } from '../shared/oauth';
import type { OAuthFlowConfig } from '../shared/oauth';
import { companyUrl, QUICKBOOKS_ORIGINS, QUICKBOOKS_RETURN_TO, QUICKBOOKS_SCOPE } from '../shared/quickbooks';
import type { ConnectorSecrets } from './connectorSecrets';
import type { OAuthService } from './oauth/oauthService';
import { quickbooksEndpoints } from './oauth/providers';
import { connectorBinding, connectorOAuthClientBinding } from './secretBinding';
import type { SettingsStore } from './settingsStore';
import type { TestOAuthOverrides } from './testOverrides';
import type { Vault } from './vault';

/**
 * What the owner does for a QuickBooks connection in the app: sign in, hand
 * over the address they landed on, sign out. It runs in the main process,
 * because that is where the keys and the sign-in are; the page learns
 * whether it worked and what the company is called. No bot and no part of
 * the agent host can reach any of this.
 */

export interface QuickbooksServiceDeps {
  store: Pick<SettingsStore, 'get'>;
  secrets: Pick<ConnectorSecrets, 'storeQuickbooksSignIn' | 'forgetQuickbooksSignIn' | 'quickbooksSignedIn'>;
  oauth: Pick<OAuthService, 'runPastedFlow' | 'paste' | 'revokeAt'>;
  vault: Pick<Vault, 'available' | 'getScopedSecret'>;
  fetch: typeof fetch;
  audit: { append(entry: AuditInput): Promise<unknown> };
  /** Test builds only: stand-ins on loopback. */
  overrides?: TestOAuthOverrides;
  apiBase?: string;
  requestMs?: number;
}

export interface QuickbooksService {
  signIn(connectorId: string): Promise<OkMessage>;
  paste(connectorId: string, address: string): OkMessage;
  signOut(connectorId: string): Promise<OkMessage>;
  status(connectorId: string): Promise<QuickbooksStatus>;
}

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_REPLY_BYTES = 256 * 1024;

export const QUICKBOOKS_COPY = {
  notSaved: 'Save this connection first, then sign in.',
  noKeys: 'Enter the client id and the client secret of your own app at Intuit first. The steps above say where they are.',
  noVault: 'Secure storage is not available on this computer, so the sign-in could not be saved. Nothing was stored.',
  notAllowed: 'Intuit did not give the permission this needs, so nothing was saved. Sign in again and allow access.',
  notKept: 'The sign-in finished, but Intuit did not let the app stay signed in. Nothing was saved. Try again.',
  noCompany: 'The address you pasted did not say which company you signed in to, so nothing was saved. Sign in again and copy the whole address.',
  wrongBooks: {
    test: 'You signed in, but Intuit does not let these keys open a test company, so nothing was saved. Under "Development" in your Intuit app are the keys for the test company. For your real books choose "My real books" and use the keys under "Production".',
    real: 'You signed in, but Intuit does not let these keys open real books, so nothing was saved. Use the keys under "Production" in your Intuit app. The ones under "Development" are for the test company only.',
  },
  changedMeanwhile: 'This connection was changed while you were signing in, so the sign-in was not kept. Sign in again.',
  notStored: 'The sign-in worked, but it could not be saved on this computer.',
  signedOut: 'Signed out. The app has forgotten the sign-in, and Intuit has ended it.',
  signedOutHereOnly: 'Signed out. The app has forgotten the sign-in, but Intuit did not confirm that it ended there too. You can end it in QuickBooks yourself: among your connected apps, choose Disconnect for this one.',
  notSignedOut: 'Signing out did not work. Please try again.',
  notWaiting: 'No sign-in is waiting for an address. Press "Sign in with Intuit" first.',
  notTheAddress: 'This is not the address of the page you landed on after signing in. Copy the whole address from the address bar of your browser; it begins with https://developer.intuit.com and is long.',
} as const;

/** How each way a sign-in can end is said here. The codes are those of the sign-in service (shared/oauth.ts). */
const FLOW_WORDS: Readonly<Record<string, string>> = {
  cancelled: 'The sign-in was cancelled. Nothing was saved.',
  denied: 'Access was not allowed on the sign-in page, so nothing was saved.',
  timeout: 'No address was pasted within ten minutes. Nothing was saved. Start again when you are ready.',
  'state-mismatch': 'The address you pasted belongs to another sign-in, so it was thrown away. Press "Sign in with Intuit" again and copy the address of the page that opens then.',
  busy: 'Another sign-in is still waiting. Finish or cancel that one first.',
};
const FLOW_FAILED = 'The sign-in with Intuit could not be completed. Nothing was saved. Check the client id, the client secret and the redirect address in your Intuit app, and your internet connection, then try again.';

const CompanyReply = z.object({ CompanyInfo: z.object({ CompanyName: z.string().optional(), LegalName: z.string().optional() }) });

/** What a sign-in with the owner's own Intuit app is made and renewed with. Null while the connection has no client id. */
export function quickbooksSignInConfig(connector: Pick<QuickBooksConnector, 'clientId'>, clientSecret: string, overrides?: TestOAuthOverrides): OAuthFlowConfig | null {
  if (connector.clientId === undefined) return null;
  const { authUrl, tokenUrl } = quickbooksEndpoints(overrides);
  return { authUrl, tokenUrl, clientId: connector.clientId, clientSecret, clientAuth: 'basic', clientIdInHeaderOnly: true, scopes: [QUICKBOOKS_SCOPE] };
}

async function readCapped(res: Response): Promise<unknown> {
  const reader = res.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export function createQuickbooksService(deps: QuickbooksServiceDeps): QuickbooksService {
  const find = (connectorId: string): QuickBooksConnector | undefined =>
    deps.store.get().connectors.find((entry): entry is QuickBooksConnector => entry.id === connectorId && entry.kind === 'quickbooks');

  const record = async (connectorId: string, action: string, status: string, detail?: string): Promise<void> => {
    await deps.audit.append({ kind: 'connector', action, status, resource: `connector ${connectorId}`, ...(detail !== undefined ? { detail } : {}) }).catch(() => undefined);
  };

  /** The registration of this connection as it is saved, or null when the client id or the secret is missing. */
  const configOf = async (connector: QuickBooksConnector): Promise<OAuthFlowConfig | null> => {
    const binding = connectorOAuthClientBinding(deps.store.get(), connector.id);
    const secret = binding === null ? null : await deps.vault.getScopedSecret('connectoroauth', connector.id, binding).catch(() => null);
    return secret === null || secret === '' ? null : quickbooksSignInConfig(connector, secret, deps.overrides);
  };

  /** What the company is called; 'refused' when Intuit does not let this sign-in near it, null when it did not say. */
  const nameOf = async (connector: QuickBooksConnector, company: string, accessToken: string): Promise<string | 'refused' | null> => {
    try {
      const res = await deps.fetch(companyUrl(deps.apiBase ?? QUICKBOOKS_ORIGINS[connector.books], company), {
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        // The token goes to the one address and nowhere it points to.
        redirect: 'error',
        signal: AbortSignal.timeout(deps.requestMs ?? REQUEST_TIMEOUT_MS),
      });
      const json = await readCapped(res);
      // Asked to come back later is no answer about the company; every other "no" is.
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return 'refused';
      const reply = res.status === 200 ? CompanyReply.safeParse(json) : null;
      const name = reply?.success === true ? (reply.data.CompanyInfo.CompanyName ?? reply.data.CompanyInfo.LegalName ?? '').trim() : '';
      return name === '' ? null : name.slice(0, 200);
    } catch {
      return null;
    }
  };

  /** The connection whose sign-in waits for an address: one pasted for another connection is not taken for this one. */
  let waiting: string | null = null;

  const signInTo = async (connectorId: string): Promise<OkMessage> => {
    const connector = find(connectorId);
    if (connector === undefined) return { ok: false, message: QUICKBOOKS_COPY.notSaved };
    const fail = async (why: string, message: string): Promise<OkMessage> => {
      await record(connectorId, 'quickbooks-sign-in', 'failed', why);
      return { ok: false, message };
    };
    const binding = connectorBinding(connector, '');
    if (!(await deps.vault.available().catch(() => false))) return fail('no-vault', QUICKBOOKS_COPY.noVault);
    const config = await configOf(connector);
    if (binding === null || config === null) return fail('no-keys', QUICKBOOKS_COPY.noKeys);
    const done = await deps.oauth.runPastedFlow({ ...config, returnTo: QUICKBOOKS_RETURN_TO });
    if ('error' in done) return fail(done.error, FLOW_WORDS[done.error] ?? FLOW_FAILED);
    const { tokens, answer } = done;
    /** What is not kept is ended at Intuit: this sign-in is this connection's own, so nothing else goes with it. */
    const drop = async (why: string, message: string): Promise<OkMessage> => {
      await deps.oauth.revokeAt(quickbooksEndpoints(deps.overrides).revokeUrl, config, tokens.refreshToken ?? tokens.accessToken).catch(() => false);
      return fail(why, message);
    };
    if (missingScopes(config.scopes, tokens.scopes).length > 0) return drop('permission-missing', QUICKBOOKS_COPY.notAllowed);
    if (tokens.refreshToken === undefined) return drop('no-refresh-token', QUICKBOOKS_COPY.notKept);
    // The company came back in the same address as the one-time code, and the code was good. Intuit has the last word on
    // it all the same: a number that was changed on the way belongs to a company this sign-in may not open.
    const company = QuickBooksCompanyId.safeParse(answer.get('realmId'));
    if (!company.success) return drop('no-company', QUICKBOOKS_COPY.noCompany);
    const name = await nameOf(connector, company.data, tokens.accessToken);
    if (name === 'refused') return drop('company-refused', QUICKBOOKS_COPY.wrongBooks[connector.books]);
    let kept: boolean;
    try {
      kept = await deps.secrets.storeQuickbooksSignIn(connectorId, tokens, { id: company.data, ...(name !== null ? { name } : {}) }, binding);
    } catch {
      return drop('not-stored', QUICKBOOKS_COPY.notStored);
    }
    if (!kept) return drop('changed-meanwhile', QUICKBOOKS_COPY.changedMeanwhile);
    await record(connectorId, 'quickbooks-sign-in', 'ok', connector.books === 'test' ? 'test company' : 'real books');
    return { ok: true };
  };

  return {
    async signIn(connectorId) {
      if (waiting !== null) return { ok: false, message: FLOW_WORDS['busy'] ?? FLOW_FAILED };
      waiting = connectorId;
      try {
        return await signInTo(connectorId);
      } finally {
        waiting = null;
      }
    },

    paste(connectorId, address) {
      const verdict = waiting === connectorId ? deps.oauth.paste(address) : 'not-waiting';
      if (verdict === 'taken') return { ok: true };
      return { ok: false, message: verdict === 'not-waiting' ? QUICKBOOKS_COPY.notWaiting : QUICKBOOKS_COPY.notTheAddress };
    },

    async signOut(connectorId) {
      const connector = find(connectorId);
      if (connector === undefined) return { ok: false, message: QUICKBOOKS_COPY.notSignedOut };
      const config = await configOf(connector);
      let token: string | null;
      try {
        // Here first: whatever Intuit answers, no bot can use it from this moment on.
        token = await deps.secrets.forgetQuickbooksSignIn(connector);
      } catch {
        return { ok: false, message: QUICKBOOKS_COPY.notSignedOut };
      }
      const ended = token !== null && config !== null && (await deps.oauth.revokeAt(quickbooksEndpoints(deps.overrides).revokeUrl, config, token).catch(() => false));
      await record(connectorId, 'quickbooks-sign-out', 'ok', ended ? 'ended at Intuit' : 'forgotten here');
      return { ok: true, message: ended ? QUICKBOOKS_COPY.signedOut : QUICKBOOKS_COPY.signedOutHereOnly };
    },

    async status(connectorId) {
      const connector = find(connectorId);
      const found = connector === undefined ? null : await deps.secrets.quickbooksSignedIn(connector).catch(() => null);
      return found === null ? { signedIn: false } : { signedIn: true, company: found.company, ...(found.unsaved ? { unsaved: true as const } : {}) };
    },
  };
}
