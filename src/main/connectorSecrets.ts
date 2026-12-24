import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AuditInput } from '../shared/audit';
import { ConnectorCredential, ConnectorSecretInput } from '../shared/connectors';
import type { ConnectorConfig, GoogleSheetsConnector, HttpApiConnector } from '../shared/connectors';
import { connectorToolNames } from '../shared/connectorTools';
import { sheetsScopes } from '../shared/googleSheets';
import { ID_PATTERN } from '../shared/ids';
import type { SecretRefusal } from '../shared/ipc';
import type { OAuthTokenSet } from '../shared/oauth';
import type { Settings } from '../shared/settings';
import { findBot } from '../shared/settings';
import type { SettingsSource } from './botSecrets';
import { requestToken } from './oauth/clientCredentials';
import type { TokenAnswer, TokenFetchers, TokenRefusal } from './oauth/clientCredentials';
import type { OAuthService } from './oauth/oauthService';
import { connectorBinding, connectorOAuthClientBinding } from './secretBinding';
import type { Vault } from './vault';

/** What the vault holds for one (connector, bot): what the owner typed, plus the tokens of a sign-in. */
const StoredConnectorSecret = ConnectorSecretInput.extend({
  oauthTokens: z
    .object({
      accessToken: z.string().min(1).max(16_384),
      refreshToken: z.string().min(1).max(16_384).optional(),
      expiresAt: z.string().max(64),
      scopes: z.array(z.string().max(300)).max(50),
      /** Google Sheets: the registration the sign-in was made with. Tokens are renewed with that one or not at all. */
      clientId: z.string().max(256).optional(),
    })
    .optional(),
});
type StoredConnectorSecret = z.infer<typeof StoredConnectorSecret>;

export interface ConnectorSecretsOptions {
  settings(): Settings;
  audit?: { append(entry: AuditInput): Promise<unknown> };
  /** For connectors that sign in: turns a saved refresh token into an access token. */
  oauth?: Pick<OAuthService, 'refresh'> & Partial<Pick<OAuthService, 'googleConfig'>>;
  /** For connectors with a client id and secret: how the token address is reached. */
  tokens?: TokenFetchers;
  now?(): Date;
}

const MIN_TOKEN_LIFE_MS = 60_000;
/**
 * A token from a client id and secret is used again for this long at most, however long the service says it lasts:
 * it carries the rights the app had when it was made, so new rights (or fewer) count within the hour.
 */
const MAX_TOKEN_REUSE_MS = 60 * 60_000;
/** While a token is being asked for, everyone who needs it waits for that one answer; the request itself ends sooner than this. */
const REQUEST_SHARED_MS = 60_000;

function secretKey(connectorId: string, botId: string): string {
  return `${connectorId}:${botId}`;
}

/** Where the one sign-in of a Google Sheets connection is kept. It stands where a bot's id does for every other kind. */
const SHEETS_SIGN_IN = 'google-sheets';

/**
 * Connector credentials, one entry per connector AND per bot: giving one bot
 * a connector's key gives no other bot anything. Each entry is bound to
 * where the connector points (see `connectorBinding`), and is released only
 * while the connector is switched on and at least one of its tools is on
 * that bot's allowlist. No method returns a value to the page.
 *
 * One kind is different: Google Sheets has one sign-in for the connection,
 * like a mailbox. Which bots may use it is their tool lists, and what they
 * may do with it is judged for every request by the broker
 * (broker/sheetsGuard.ts).
 */
export class ConnectorSecrets {
  /**
   * Tokens made from a client id and secret, for this run of the app only, under a fingerprint of the very id, secret
   * and address each was made with. Bots that hold the same id and secret share one: whether an older token stays
   * valid once a new one is made is not documented.
   */
  private readonly tokens = new Map<string, { connectorId: string; until: number; answer: Promise<TokenAnswer> }>();

  constructor(
    private readonly vault: Vault,
    private readonly options: ConnectorSecretsOptions,
  ) {}

  /** Saves what the owner typed, replacing what was typed before. A sign-in's tokens are kept. */
  async set(connectorId: string, botId: string, input: ConnectorSecretInput, settings: Settings): Promise<void> {
    const { connector, binding } = this.locate(connectorId, botId, settings);
    if (connector === undefined || binding === null || connector.kind === 'google-sheets' || findBot(settings, botId) === undefined) {
      throw new Error('Save the connector and choose a bot before entering its sign-in details.');
    }
    const typed = ConnectorSecretInput.parse(input);
    if (Object.values(typed).every((value) => value === undefined)) throw new Error('Nothing was entered.');
    const previous = await this.read(connectorId, botId, binding).catch(() => null);
    const next: StoredConnectorSecret = { ...typed, ...(previous?.oauthTokens !== undefined ? { oauthTokens: previous.oauthTokens } : {}) };
    this.noteParts(next);
    await this.vault.setScopedSecret('connector', secretKey(connectorId, botId), JSON.stringify(next), binding);
    await this.record({ kind: 'credential', botId, status: 'saved', resource: `connector ${connectorId}` });
  }

  /** Whether a credential is saved that would be used for the connector as it is configured now. */
  has(connectorId: string, botId: string, settings: Settings = this.options.settings()): Promise<boolean> {
    const { connector, binding } = this.locate(connectorId, botId, settings);
    if (binding === null) return Promise.resolve(false);
    if (connector?.kind === 'google-sheets') return this.vault.hasScopedSecret('connector', secretKey(connectorId, SHEETS_SIGN_IN), binding);
    return this.vault.hasScopedSecret('connector', secretKey(connectorId, botId), binding);
  }

  async remove(connectorId: string, botId: string): Promise<void> {
    if (!ID_PATTERN.test(connectorId) || !ID_PATTERN.test(botId)) return;
    // The sign-in for spreadsheets is not one bot's: taking a bot away leaves it, `forgetSheetsSignIn` ends it.
    if (this.options.settings().connectors.find((entry) => entry.id === connectorId)?.kind === 'google-sheets') return;
    this.forgetTokens(connectorId);
    await this.vault.deleteScopedSecret('connector', secretKey(connectorId, botId));
    await this.record({ kind: 'credential', botId, status: 'removed', resource: `connector ${connectorId}` });
  }

  /** Saves the tokens of a completed sign-in beside whatever the owner typed. */
  async storeOAuth(connectorId: string, botId: string, tokens: OAuthTokenSet): Promise<void> {
    const settings = this.options.settings();
    const { connector, binding } = this.locate(connectorId, botId, settings);
    if (connector === undefined || binding === null) throw new Error('This connector no longer exists.');
    const previous = (await this.read(connectorId, botId, binding).catch(() => null)) ?? {};
    const next: StoredConnectorSecret = {
      ...previous,
      oauthTokens: {
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
        expiresAt: tokens.expiresAt,
        scopes: tokens.scopes,
      },
    };
    this.noteParts(next);
    await this.vault.setScopedSecret('connector', secretKey(connectorId, botId), JSON.stringify(next), binding);
    await this.record({ kind: 'credential', botId, status: 'saved', resource: `connector ${connectorId}`, detail: 'sign-in' });
  }

  /** Keeps a finished sign-in for Google Sheets, in place of the one before. `binding` is the one it was started under. */
  async storeSheetsSignIn(connectorId: string, tokens: OAuthTokenSet, clientId: string, binding: string): Promise<boolean> {
    const connector = this.options.settings().connectors.find((entry) => entry.id === connectorId);
    // A sign-in takes minutes. One that was started for reading is not kept for a connection that may change things by now, or the other way round.
    if (connector?.kind !== 'google-sheets' || connectorBinding(connector, '') !== binding) return false;
    const next: StoredConnectorSecret = {
      oauthTokens: { accessToken: tokens.accessToken, ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}), expiresAt: tokens.expiresAt, scopes: tokens.scopes, clientId },
    };
    this.noteParts(next);
    await this.vault.setScopedSecret('connector', secretKey(connectorId, SHEETS_SIGN_IN), JSON.stringify(next), binding);
    await this.record({ kind: 'credential', status: 'saved', resource: `connector ${connectorId}`, detail: 'sign-in' });
    return true;
  }

  /** Forgets the sign-in of a Google Sheets connection on this computer. */
  async forgetSheetsSignIn(connectorId: string): Promise<void> {
    if (!ID_PATTERN.test(connectorId)) return;
    await this.vault.deleteScopedSecret('connector', secretKey(connectorId, SHEETS_SIGN_IN));
    await this.record({ kind: 'credential', status: 'removed', resource: `connector ${connectorId}`, detail: 'sign-in' });
  }

  /**
   * A current access token of a Google Sheets connection, renewed when it is about to run out. For the main process:
   * the broker wraps it before the agent host sees anything, and the look-up of a link uses it here.
   */
  async sheetsToken(connector: GoogleSheetsConnector): Promise<{ ok: true; accessToken: string; expiresAt: string } | { ok: false; reason: SecretRefusal; detail: string }> {
    const binding = connectorBinding(connector, '');
    if (binding === null) return { ok: false, reason: 'unknown', detail: 'no-such-connector' };
    const saved = (await this.read(connector.id, SHEETS_SIGN_IN, binding))?.oauthTokens;
    if (saved === undefined) return { ok: false, reason: 'needs-sign-in', detail: 'not-signed-in' };
    const now = (this.options.now?.() ?? new Date()).getTime();
    if (Date.parse(saved.expiresAt) - now > MIN_TOKEN_LIFE_MS) return { ok: true, accessToken: saved.accessToken, expiresAt: saved.expiresAt };
    const config = await this.options.oauth?.googleConfig?.(sheetsScopes(connector));
    if (saved.refreshToken === undefined || this.options.oauth === undefined || config === undefined || config === null || saved.clientId !== config.clientId) {
      return { ok: false, reason: 'needs-sign-in', detail: 'sign-in-lapsed' };
    }
    const fresh = await this.options.oauth.refresh(config, saved.refreshToken);
    if ('error' in fresh) return fresh.error === 'invalid_grant' ? { ok: false, reason: 'needs-sign-in', detail: 'sign-in-lapsed' } : { ok: false, reason: fresh.error === 'network' ? 'not-answering' : 'unknown', detail: `refresh-${fresh.error}` };
    // Renewing can take seconds. A sign-in the owner ended or replaced in the meantime is not brought back by it.
    const still = (await this.read(connector.id, SHEETS_SIGN_IN, binding).catch(() => null))?.oauthTokens;
    if (still?.refreshToken !== saved.refreshToken) return { ok: false, reason: 'needs-sign-in', detail: 'withdrawn-meanwhile' };
    await this.storeSheetsSignIn(connector.id, { ...fresh, refreshToken: fresh.refreshToken ?? saved.refreshToken, scopes: saved.scopes }, config.clientId, binding).catch(() => undefined);
    return { ok: true, accessToken: fresh.accessToken, expiresAt: fresh.expiresAt };
  }

  /**
   * The credential for one bot's use of one connector, or the reason there
   * is none. A connector that needs no secret resolves to an empty
   * credential, which is not a refusal.
   */
  async resolve(connectorId: string, botId: string, settings: Settings): Promise<{ value: ConnectorCredential | null; reason?: SecretRefusal }> {
    const refuse = async (reason: SecretRefusal, detail: string): Promise<{ value: null; reason: SecretRefusal }> => {
      await this.record({
        kind: 'credential',
        ...(ID_PATTERN.test(botId) ? { botId } : {}),
        status: 'refused',
        resource: `connector ${ID_PATTERN.test(connectorId) ? connectorId : 'unnamed'}`,
        detail,
      });
      return { value: null, reason };
    };
    const given = this.given(connectorId, botId, settings);
    if (!given.ok) return refuse(given.reason, given.detail);
    const { connector, binding } = given;

    if (connector.kind === 'google-sheets') {
      const token = await this.sheetsToken(connector).catch(() => ({ ok: false as const, reason: 'vault' as const, detail: 'vault-error' }));
      if (!token.ok) return refuse(token.reason, token.detail);
      await this.record({ kind: 'credential', botId, status: 'released', resource: `connector ${connectorId}` });
      return { value: { oauth: { accessToken: token.accessToken, expiresAt: token.expiresAt } } };
    }

    let stored: StoredConnectorSecret | null;
    try {
      stored = await this.read(connectorId, botId, binding);
    } catch {
      return refuse('vault', 'vault-error');
    }
    const { oauthTokens, ...typed } = stored ?? {};
    const value: ConnectorCredential = { ...typed };
    if (connector.kind === 'http-api' && connector.auth.type === 'client-credentials') {
      // The id and the secret stay here: the host is given a token made with them, and nothing else.
      delete value.basic;
      const made = await this.tokenFor(connector, typed.basic);
      if (made === null) return refuse('needs-sign-in', 'nothing-entered');
      if (!made.ok) return refuse(made.why === 'unreachable' ? 'not-answering' : 'needs-sign-in', `token-${made.why}`);
      // The exchange can take seconds. What the owner took away in the meantime is not handed out at the end of it.
      const still = this.given(connectorId, botId, this.options.settings());
      if (!still.ok || still.binding !== binding || !(await this.vault.hasScopedSecret('connector', secretKey(connectorId, botId), binding))) return refuse('not-granted', 'withdrawn-meanwhile');
      value.apiKey = made.token;
    }
    if (connector.kind === 'http-api' && connector.auth.type === 'oauth2') {
      if (oauthTokens === undefined) return refuse('needs-sign-in', 'not-signed-in');
      const now = (this.options.now?.() ?? new Date()).getTime();
      if (Date.parse(oauthTokens.expiresAt) - now > MIN_TOKEN_LIFE_MS) {
        value.oauth = { accessToken: oauthTokens.accessToken, expiresAt: oauthTokens.expiresAt };
      } else {
        if (oauthTokens.refreshToken === undefined || this.options.oauth === undefined) return refuse('needs-sign-in', 'sign-in-lapsed');
        const { authorizationUrl, tokenUrl, clientId, scopes, clientAuth } = connector.auth;
        // A registration that proves itself with a client secret needs it for every renewal too. It is read from the
        // vault for this one request, and only while the connector is still the one it was saved for.
        let clientSecret: string | null = null;
        if (clientAuth !== 'none') {
          const secretBinding = connectorOAuthClientBinding(settings, connector.id);
          clientSecret = secretBinding === null ? null : await this.vault.getScopedSecret('connectoroauth', connector.id, secretBinding).catch(() => null);
          if (clientSecret === null || clientSecret === '') return refuse('needs-sign-in', 'no-client-secret');
        }
        const fresh = await this.options.oauth.refresh({ authUrl: authorizationUrl, tokenUrl, clientId, scopes, clientAuth, ...(clientSecret !== null ? { clientSecret } : {}) }, oauthTokens.refreshToken);
        if ('error' in fresh) return fresh.error === 'invalid_grant' ? refuse('needs-sign-in', 'sign-in-lapsed') : refuse('unknown', `refresh-${fresh.error}`);
        await this.storeOAuth(connectorId, botId, { ...fresh, refreshToken: fresh.refreshToken ?? oauthTokens.refreshToken }).catch(() => undefined);
        value.oauth = { accessToken: fresh.accessToken, expiresAt: fresh.expiresAt };
      }
    }
    if (stored !== null) await this.record({ kind: 'credential', botId, status: 'released', resource: `connector ${connectorId}` });
    return { value: ConnectorCredential.parse(value) };
  }

  /**
   * For the owner's own check of a connection: whether its client id and secret give a token right now, and which
   * rights come with it. A new one is asked for, so rights just added count at once. Null when nothing of the kind
   * is set up. The token itself is not returned.
   */
  async checkToken(connectorId: string, botId: string, settings: Settings = this.options.settings()): Promise<{ problem: TokenRefusal } | { scopes?: string[] } | null> {
    const given = this.given(connectorId, botId, settings);
    if (!given.ok || given.connector.kind !== 'http-api' || given.connector.auth.type !== 'client-credentials') return null;
    const { connector, binding } = given;
    const typed = (await this.read(connectorId, botId, binding).catch(() => null))?.basic;
    this.forgetTokens(connectorId);
    const made = await this.tokenFor(connector, typed);
    if (made === null) return null;
    return made.ok ? { ...(made.scopes !== undefined ? { scopes: made.scopes } : {}) } : { problem: made.why };
  }

  private forgetTokens(connectorId: string): void {
    for (const [key, entry] of this.tokens) if (entry.connectorId === connectorId) this.tokens.delete(key);
  }

  private async tokenFor(connector: HttpApiConnector, typed: { username: string; password: string } | undefined): Promise<TokenAnswer | null> {
    if (typed === undefined || this.options.tokens === undefined) return null;
    const now = (): number => (this.options.now?.() ?? new Date()).getTime();
    const key = createHash('sha256').update(JSON.stringify([connectorBinding(connector, ''), typed.username, typed.password])).digest('hex');
    const known = this.tokens.get(key);
    if (known !== undefined && known.until > now()) return known.answer;
    // Calls that come at the same time share one request.
    const entry = { connectorId: connector.id, until: now() + REQUEST_SHARED_MS, answer: requestToken(connector, { id: typed.username, secret: typed.password }, this.options.tokens) };
    this.tokens.set(key, entry);
    const answer = await entry.answer;
    if (answer.ok) {
      this.vault.noteReleased(answer.token);
      entry.until = now() + Math.min(answer.expiresInMs - MIN_TOKEN_LIFE_MS, MAX_TOKEN_REUSE_MS);
    } else if (this.tokens.get(key) === entry) this.tokens.delete(key);
    return answer;
  }

  /** Removes credentials whose connector or bot no longer exists, now and whenever settings change. */
  attach(store: SettingsSource): () => void {
    void this.prune(store.get());
    return store.onChange((settings) => void this.prune(settings));
  }

  async prune(settings: Settings): Promise<number> {
    let removed = 0;
    try {
      const connectors = new Set(settings.connectors.map((connector) => connector.id));
      const sheets = new Set(settings.connectors.flatMap((connector) => (connector.kind === 'google-sheets' ? [connector.id] : [])));
      const bots = new Set(settings.bots.map((bot) => bot.id));
      for (const [key, entry] of this.tokens) if (!connectors.has(entry.connectorId)) this.tokens.delete(key);
      for (const key of await this.vault.scopedSecretKeys('connector')) {
        const [connectorId = '', botId = ''] = key.split(':');
        if (sheets.has(connectorId) ? botId === SHEETS_SIGN_IN : connectors.has(connectorId) && bots.has(botId)) continue;
        await this.vault.deleteScopedSecret('connector', key);
        removed += 1;
        await this.record({ kind: 'credential', status: 'removed', resource: `connector ${connectorId.slice(0, 64)}`, detail: 'connector-or-bot-deleted' });
      }
    } catch (err) {
      console.error('[connector-secrets] could not clear old sign-in details', err instanceof Error ? err.name : typeof err);
    }
    return removed;
  }

  /** Whether a bot may use a connector right now, and if so which one it is and what its credential is bound to. */
  private given(connectorId: string, botId: string, settings: Settings): { ok: true; connector: ConnectorConfig; binding: string } | { ok: false; reason: SecretRefusal; detail: string } {
    const { connector, binding } = this.locate(connectorId, botId, settings);
    if (connector === undefined || !connector.enabled || binding === null) return { ok: false, reason: 'unknown', detail: 'no-such-connector' };
    const bot = findBot(settings, botId);
    if (bot === undefined) return { ok: false, reason: 'not-granted', detail: 'unknown-bot' };
    // The bot's tool allowlist is the one place a connector is switched on for a bot.
    const names = new Set(connectorToolNames(connector));
    if (!bot.tools.some((tool) => names.has(tool))) return { ok: false, reason: 'not-granted', detail: 'no-tool-allowed' };
    return { ok: true, connector, binding };
  }

  private locate(connectorId: string, botId: string, settings: Settings): { connector: ConnectorConfig | undefined; binding: string | null } {
    if (!ID_PATTERN.test(connectorId) || !ID_PATTERN.test(botId)) return { connector: undefined, binding: null };
    const connector = settings.connectors.find((entry) => entry.id === connectorId);
    return { connector, binding: connector === undefined ? null : connectorBinding(connector, botId) };
  }

  private async read(connectorId: string, botId: string, binding: string): Promise<StoredConnectorSecret | null> {
    const raw = await this.vault.getScopedSecret('connector', secretKey(connectorId, botId), binding);
    if (raw === null) return null;
    try {
      const parsed = StoredConnectorSecret.safeParse(JSON.parse(raw));
      if (parsed.success) this.noteParts(parsed.data);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Each secret part is registered with the vault, so the audit log masks it wherever it might appear. */
  private noteParts(secret: StoredConnectorSecret): void {
    const parts = [
      secret.apiKey,
      secret.bearer,
      secret.basic?.password,
      secret.dbPassword,
      secret.tunnelKey,
      secret.tunnelPassphrase,
      secret.tunnelPassword,
      secret.oauthTokens?.accessToken,
      secret.oauthTokens?.refreshToken,
    ];
    for (const part of parts) if (part !== undefined) this.vault.noteReleased(part);
  }

  private async record(entry: AuditInput): Promise<void> {
    await this.options.audit?.append(entry).catch(() => undefined);
  }
}
