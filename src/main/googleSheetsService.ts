import { z } from 'zod';
import type { AuditInput } from '../shared/audit';
import { DEFAULT_BOT_ID } from '../shared/bots';
import type { ConnectorConfig, GoogleSheetsConnector } from '../shared/connectors';
import { GOOGLE_SHEETS_ORIGIN, parseSheetLink, sheetsScopes, spreadsheetUrl } from '../shared/googleSheets';
import type { OkMessage, SheetLookUp } from '../shared/ipc';
import { missingScopes } from '../shared/oauth';
import type { ConnectorSecrets } from './connectorSecrets';
import type { OAuthService } from './oauth/oauthService';
import { connectorBinding } from './secretBinding';
import type { SettingsStore } from './settingsStore';
import { withoutSheetTicks } from './sheetTicks';

/**
 * What the owner does for a Google Sheets connection in the app: sign in,
 * sign out, and look up the spreadsheet a pasted link belongs to. It runs in
 * the main process, because that is where the token is; the page gets a
 * title and the names of tabs, and saves them in the settings like
 * everything else it saves. No bot and no part of the agent host can reach
 * any of this.
 */

export interface GoogleSheetsServiceDeps {
  store: Pick<SettingsStore, 'get' | 'update' | 'tickSheet'>;
  secrets: Pick<ConnectorSecrets, 'has' | 'storeSheetsSignIn' | 'forgetSheetsSignIn' | 'sheetsToken'>;
  oauth: Pick<OAuthService, 'googleConfig' | 'runFlow'>;
  vaultAvailable(): Promise<boolean>;
  fetch: typeof fetch;
  /** Test builds only: a stand-in on loopback. */
  apiBase?: string;
  audit: { append(entry: AuditInput): Promise<unknown> };
  requestMs?: number;
}

export interface GoogleSheetsService {
  signIn(connectorId: string): Promise<OkMessage>;
  signOut(connectorId: string): Promise<void>;
  lookUp(connectorId: string, link: string): Promise<SheetLookUp>;
  /** The owner's tick "Bots may add rows here without asking" for one spreadsheet of the list. */
  letAddRows(connectorId: string, spreadsheetId: string, on: boolean): Promise<OkMessage>;
}

const REQUEST_TIMEOUT_MS = 20_000;
/** Titles of up to a few hundred tabs. No honest answer is near this size. */
const MAX_REPLY_BYTES = 512 * 1024;
const MAX_TABS_KEPT = 200;

export const SHEETS_COPY = {
  notSaved: 'Save this connection first, then sign in.',
  noRegistration:
    'Signing in with Google needs an app registration, and this copy of the app came without one. Enter the client id of your own under Mail, "Connect a mailbox", Gmail: the same one is used here. "Show the steps" there says how to get one; so does docs/OAUTH_SETUP.md.',
  noVault: 'Secure storage is not available on this computer, so the sign-in could not be saved. Nothing was stored.',
  notAllowed: 'Google did not give the permission this needs, so nothing was saved. Sign in again and leave the item for your spreadsheets ticked.',
  notKept: 'The sign-in finished, but Google did not let the app stay signed in. Nothing was saved. Try again and accept every step.',
  changedMeanwhile: 'This connection was changed while you were signing in, so the sign-in was not kept. Sign in again.',
  notStored: 'The sign-in worked, but it could not be saved on this computer.',
  signInFirst: 'Sign in with Google first. Then the app can look up the link.',
  signInAgain: 'The sign-in with Google has ended. Sign in again, then add the link.',
  noAccess:
    'Google did not let the app open this spreadsheet. Either the Google account you signed in with may not open it, or the Google Sheets API is not switched on in your Google project: in the Google Cloud console choose "APIs & Services", "Library", "Google Sheets API", Enable.',
  notFound: 'Google knows no spreadsheet under this link. Check that you copied the whole address. An Excel file that is only kept in Google Drive cannot be used: save it as a Google spreadsheet first.',
  notAnswering: 'Google did not answer. Check your internet connection and try again.',
  notListed: 'This spreadsheet is not in the list any more, or bots may not ask for changes here. Nothing was changed.',
  tickSignInFirst: 'Sign in with Google first. Then you can let bots add rows without asking.',
  tickSigningIn: 'Finish or cancel the sign-in in your browser first.',
  notSwitched: 'The change could not be saved. Please try again.',
} as const;

/** How each way a sign-in can end is said here. The codes are those of the sign-in service (shared/oauth.ts). */
const FLOW_WORDS: Readonly<Record<string, string>> = {
  cancelled: 'The sign-in was cancelled. Nothing was saved.',
  denied: 'Access was not allowed on the sign-in page, so nothing was saved.',
  timeout: 'Nobody finished the sign-in within five minutes. Nothing was saved. Start again and complete it in the browser.',
  'state-mismatch': 'The answer that came back did not belong to this sign-in, so it was thrown away. Close the browser tab and start again.',
  busy: 'Another sign-in is still waiting in the browser. Finish or cancel that one first.',
};
const FLOW_FAILED = 'The sign-in with Google could not be completed. Nothing was saved. Check the client id and the client secret under Mail, and your internet connection, then try again.';

const Description = z.object({
  spreadsheetId: z.string(),
  properties: z.object({ title: z.string().default('') }).default({ title: '' }),
  sheets: z.array(z.object({ properties: z.object({ title: z.string().default('') }).default({ title: '' }) })).default([]),
});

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

export function createGoogleSheetsService(deps: GoogleSheetsServiceDeps): GoogleSheetsService {
  const base = deps.apiBase ?? GOOGLE_SHEETS_ORIGIN;
  const find = (connectorId: string): GoogleSheetsConnector | undefined =>
    deps.store.get().connectors.find((entry: ConnectorConfig): entry is GoogleSheetsConnector => entry.id === connectorId && entry.kind === 'google-sheets');

  const record = async (connectorId: string, action: string, status: string, detail?: string): Promise<void> => {
    await deps.audit.append({ kind: 'connector', action, status, resource: `connector ${connectorId}`, ...(detail !== undefined ? { detail } : {}) }).catch(() => undefined);
  };

  /** Connections with a sign-in under way: nothing is ticked for them until it is known how it ends. */
  const signingIn = new Set<string>();

  /**
   * Ends the ticks for adding rows without asking. They were given for the spreadsheets as one Google account has
   * them. The app does not ask Google who signed in, so it cannot tell another account from the same one: every
   * new sign-in counts as another, and signing out ends them too.
   */
  const endTicks = async (connectorId: string): Promise<void> => {
    // Always asked for, also when none is seen here: one may be waiting its turn to be saved.
    await deps.store.update((current) => withoutSheetTicks(current, connectorId));
  };

  const signInTo = async (connectorId: string): Promise<OkMessage> => {
    const connector = find(connectorId);
    if (connector === undefined) return { ok: false, message: SHEETS_COPY.notSaved };
    const fail = async (why: string, message: string): Promise<OkMessage> => {
      await record(connectorId, 'sheets-sign-in', 'failed', why);
      return { ok: false, message };
    };
    const binding = connectorBinding(connector, '');
    const scopes = sheetsScopes(connector);
    const config = await deps.oauth.googleConfig(scopes);
    if (binding === null || config === null) return fail('no-client-id', SHEETS_COPY.noRegistration);
    if (!(await deps.vaultAvailable().catch(() => false))) return fail('no-vault', SHEETS_COPY.noVault);
    const tokens = await deps.oauth.runFlow(config);
    if ('error' in tokens) return fail(tokens.error, FLOW_WORDS[tokens.error] ?? FLOW_FAILED);
    // What is not kept is dropped here and not withdrawn at Google: the owner's mailbox may be signed in with the
    // same registration, and whether withdrawing one sign-in ends the other could not be tried.
    if (missingScopes(scopes, tokens.scopes).length > 0) return fail('permission-missing', SHEETS_COPY.notAllowed);
    if (tokens.refreshToken === undefined) return fail('no-refresh-token', SHEETS_COPY.notKept);
    let kept: boolean;
    try {
      // Before the new sign-in is kept, never after: what was ticked for one account is not in force for another, not even for a moment.
      await endTicks(connectorId);
      kept = await deps.secrets.storeSheetsSignIn(connectorId, tokens, config.clientId, binding);
    } catch {
      return fail('not-stored', SHEETS_COPY.notStored);
    }
    if (!kept) return fail('changed-meanwhile', SHEETS_COPY.changedMeanwhile);
    await record(connectorId, 'sheets-sign-in', 'ok', connector.allowChanges ? 'reading and changing' : 'reading');
    return { ok: true };
  };

  return {
    async signIn(connectorId) {
      if (signingIn.has(connectorId)) return { ok: false, message: FLOW_WORDS['busy'] ?? FLOW_FAILED };
      signingIn.add(connectorId);
      try {
        return await signInTo(connectorId);
      } finally {
        signingIn.delete(connectorId);
      }
    },

    async signOut(connectorId) {
      await deps.secrets.forgetSheetsSignIn(connectorId);
      await endTicks(connectorId);
    },

    async letAddRows(connectorId, spreadsheetId, on) {
      const connector = find(connectorId);
      if (connector === undefined || !connector.spreadsheets.some((sheet) => sheet.id === spreadsheetId)) return { ok: false, message: SHEETS_COPY.notListed };
      try {
        if (!on) {
          await deps.store.update((current) => withoutSheetTicks(current, connectorId, spreadsheetId));
          return { ok: true };
        }
        // One sign-in for the whole connection: which bot is named makes no difference.
        if (!(await deps.secrets.has(connectorId, DEFAULT_BOT_ID))) return { ok: false, message: SHEETS_COPY.tickSignInFirst };
        // Asked last, with nothing awaited between this and the tick: one that is set now is ended by a sign-in that starts later.
        if (signingIn.has(connectorId)) return { ok: false, message: SHEETS_COPY.tickSigningIn };
        return (await deps.store.tickSheet({ connectorId, spreadsheetId })) ? { ok: true } : { ok: false, message: SHEETS_COPY.notListed };
      } catch {
        return { ok: false, message: SHEETS_COPY.notSwitched };
      }
    },

    async lookUp(connectorId, link) {
      const connector = find(connectorId);
      if (connector === undefined) return { ok: false, message: SHEETS_COPY.signInFirst };
      const parsed = parseSheetLink(link);
      if (!parsed.ok) return parsed;
      const fail = async (why: string, message: string): Promise<SheetLookUp> => {
        await record(connectorId, 'sheets-look-up', 'failed', why);
        return { ok: false, message };
      };
      const token = await deps.secrets.sheetsToken(connector).catch(() => null);
      if (token === null || !token.ok) {
        const never = token?.detail === 'not-signed-in';
        return fail(token?.detail ?? 'vault-error', token?.reason === 'not-answering' ? SHEETS_COPY.notAnswering : never ? SHEETS_COPY.signInFirst : SHEETS_COPY.signInAgain);
      }
      let status: number;
      let json: unknown;
      try {
        const res = await deps.fetch(spreadsheetUrl(base, parsed.id), {
          headers: { authorization: `Bearer ${token.accessToken}`, accept: 'application/json' },
          // The token goes to the one address and nowhere it points to.
          redirect: 'error',
          signal: AbortSignal.timeout(deps.requestMs ?? REQUEST_TIMEOUT_MS),
        });
        status = res.status;
        json = await readCapped(res);
      } catch {
        return fail('no-answer', SHEETS_COPY.notAnswering);
      }
      if (status === 401) return fail('http-401', SHEETS_COPY.signInAgain);
      if (status === 403) return fail('http-403', SHEETS_COPY.noAccess);
      if (status === 400 || status === 404) return fail(`http-${String(status)}`, SHEETS_COPY.notFound);
      const found = Description.safeParse(json);
      if (status !== 200 || !found.success || found.data.spreadsheetId !== parsed.id) return fail(`http-${String(status)}`, SHEETS_COPY.notAnswering);
      await record(connectorId, 'sheets-look-up', 'ok');
      return {
        ok: true,
        id: parsed.id,
        title: found.data.properties.title.slice(0, 500),
        tabs: found.data.sheets.slice(0, MAX_TABS_KEPT).map((sheet) => sheet.properties.title.slice(0, 200)),
      };
    },
  };
}
