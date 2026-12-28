import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AuditInput } from '../shared/audit';
import { ConnectorCredential, ConnectorSecretInput, QuickBooksCompanyId } from '../shared/connectors';
import type { ConnectorConfig, GoogleSheetsConnector, HttpApiConnector, QuickBooksConnector } from '../shared/connectors';
import { connectorToolNames } from '../shared/connectorTools';
import { sheetsScopes } from '../shared/googleSheets';
import { ID_PATTERN } from '../shared/ids';
import type { SecretRefusal } from '../shared/ipc';
import type { OAuthFlowConfig, OAuthTokenSet } from '../shared/oauth';
import type { Settings } from '../shared/settings';
import { findBot } from '../shared/settings';
import type { SettingsSource } from './botSecrets';
import { requestToken } from './oauth/clientCredentials';
import type { TokenAnswer, TokenFetchers, TokenRefusal } from './oauth/clientCredentials';
import type { OAuthService, RevokeAnswer } from './oauth/oauthService';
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
      /** QuickBooks: the company the sign-in is for, as Intuit named it when the owner came back from there. */
      company: z.object({ id: QuickBooksCompanyId, name: z.string().max(200).optional() }).optional(),
    })
    .optional(),
});
type StoredConnectorSecret = z.infer<typeof StoredConnectorSecret>;

export interface ConnectorSecretsOptions {
  settings(): Settings;
  audit?: { append(entry: AuditInput): Promise<unknown> };
  /** For connectors that sign in: turns a saved refresh token into an access token. */
  oauth?: Pick<OAuthService, 'refresh'> & Partial<Pick<OAuthService, 'googleConfig'>>;
  /** What a sign-in with Intuit is made and renewed with (quickbooksService.ts). */
  quickbooksConfig?(connector: QuickBooksConnector, clientSecret: string): OAuthFlowConfig | null;
  /** Ends a sign-in at Intuit. */
  quickbooksRevoke?(config: OAuthFlowConfig, token: string): Promise<RevokeAnswer>;
  /** For connectors with a client id and secret: how the token address is reached. */
  tokens?: TokenFetchers;
  now?(): Date;
  /** Tests only: a shorter `TOKEN_ANSWER_MS`. */
  answerMs?: number;
}

const MIN_TOKEN_LIFE_MS = 60_000;
/**
 * A token from a client id and secret is used again for this long at most, however long the service says it lasts:
 * it carries the rights the app had when it was made, so new rights (or fewer) count within the hour.
 */
const MAX_TOKEN_REUSE_MS = 60 * 60_000;
/**
 * After a renewal at Intuit that failed, this long nobody asks again. Intuit's documentation says that sending the
 * same refresh token again and again can cost the sign-in, and ten bots that need it do so within seconds.
 */
const RENEWAL_PAUSE_MS = 30_000;
/**
 * A bot that waits for a QuickBooks token is told "not answering" after this long. Shorter than the 10 seconds the
 * agent host waits (`DEFAULT_CONTROL_TIMEOUT_MS`), after which it would take the silence for "nobody is signed in".
 */
export const TOKEN_ANSWER_MS = 8_000;
/** While a token is being asked for, everyone who needs it waits for that one answer; the request itself ends sooner than this. */
const REQUEST_SHARED_MS = 60_000;

function secretKey(connectorId: string, botId: string): string {
  return `${connectorId}:${botId}`;
}

/** Where the one sign-in of a Google Sheets or QuickBooks connection is kept. It stands where a bot's id does for every other kind. */
const SHEETS_SIGN_IN = 'google-sheets';
const QUICKBOOKS_SIGN_IN = 'quickbooks';
const SIGN_INS: ReadonlySet<string> = new Set([SHEETS_SIGN_IN, QUICKBOOKS_SIGN_IN]);

/** The kinds with one sign-in for the whole connection. The word for the kind is also the place it is kept at. */
type SignedInConnector = GoogleSheetsConnector | QuickBooksConnector;
const hasOneSignIn = (connector: ConnectorConfig | undefined): connector is SignedInConnector => connector !== undefined && SIGN_INS.has(connector.kind);

export interface QuickbooksCompany {
  id: string;
  name?: string;
}
type SignInTokens = NonNullable<StoredConnectorSecret['oauthTokens']>;
/** What became of a sign-in at Intuit. 'still-used': left alone there, because ending it would end one that is kept. */
export type EndedAtIntuit = 'ended' | 'still-used' | 'not-confirmed';
const END_WORDS = {
  ended: 'old sign-in ended at Intuit',
  'no-longer-known': 'old sign-in: Intuit no longer knows it',
  'still-used': 'old sign-in left at Intuit, where another one needs it',
  'not-confirmed': 'old sign-in: Intuit did not confirm its end',
} as const;
/** `changed`: it was written, and by then the connection was for something else. */
type Written = 'kept' | 'not-written' | 'changed';
interface LeftAtIntuit {
  connectorId: string;
  config: OAuthFlowConfig;
  tokens: { accessToken: string; refreshToken?: string | undefined };
  company: string | undefined;
  /** How often Intuit was asked to end it and did not confirm that. */
  tries: number;
}
/** How many sign-ins that were left at Intuit are remembered at most. Beyond it the oldest runs out by itself. */
const LEFT_AT_INTUIT_MAX = 20;
/** How often Intuit is asked to end one of them. */
const LEFT_AT_INTUIT_TRIES = 3;

/**
 * The right to change QuickBooks sign-ins, which one at a time has. What can be done with one is on it, so that
 * nothing does it without.
 */
export interface QuickbooksTurn {
  /**
   * Keeps a finished sign-in in place of the one before. The company is part of it and comes from nowhere else.
   * `config` is what it was made with: when it takes the place of one for another company, that one is ended at
   * Intuit. False when the connection is for something else by now.
   */
  store(connectorId: string, tokens: OAuthTokenSet, company: QuickbooksCompany, binding: string, config: OAuthFlowConfig): Promise<boolean>;
  /**
   * Ends a sign-in at Intuit that is not kept here, or no longer. By Intuit's documentation this "both revokes the
   * access token and removes permissions", which are given to the app and not to one sign-in: another sign-in to the
   * same company with the same keys can end along with it. So while such a one is kept, nothing is ended. The one
   * that was not kept is ended when the last one that may need it has gone, as long as the app is not closed before;
   * then it is in nobody's hands, and runs out.
   *
   * `company` is left out when it is not known for sure; then any sign-in with these keys counts.
   */
  endAtIntuit(connectorId: string, config: OAuthFlowConfig | null, tokens: { accessToken: string; refreshToken?: string | undefined }, company?: string): Promise<EndedAtIntuit>;
  release(): void;
}
type TokenOutcome<T = { company?: string }> = ({ ok: true; accessToken: string; expiresAt: string } & T) | { ok: false; reason: SecretRefusal; detail: string };

/**
 * Connector credentials, one entry per connector AND per bot: giving one bot
 * a connector's key gives no other bot anything. Each entry is bound to
 * where the connector points (see `connectorBinding`), and is released only
 * while the connector is switched on and at least one of its tools is on
 * that bot's allowlist. No method returns a value to the page.
 *
 * Two kinds are different: Google Sheets and QuickBooks have one sign-in for
 * the connection, like a mailbox. Which bots may use it is their tool lists,
 * and what they may do with it is judged for every request by the broker
 * (broker/sheetsGuard.ts, broker/quickbooksGuard.ts).
 */
export class ConnectorSecrets {
  /**
   * Tokens made from a client id and secret, for this run of the app only, under a fingerprint of the very id, secret
   * and address each was made with. Bots that hold the same id and secret share one: whether an older token stays
   * valid once a new one is made is not documented.
   */
  private readonly tokens = new Map<string, { connectorId: string; until: number; answer: Promise<TokenAnswer> }>();

  /**
   * The access tokens handed out under each such connection's sign-in while it stands, with what they were handed out
   * for and until when they last. The broker asks for every request whether the one in its handle is still among them
   * (`sheetsTokenStands`, `quickbooksCompany`), so a sign-in that ends takes every handle with it at that moment.
   */
  private readonly standing = new Map<string, { binding: string; tokens: Map<string, number>; company?: string }>();
  /** How often the sign-in of a connection has ended. Something that waited meanwhile compares it with what it saw before. */
  private readonly ends = new Map<string, number>();
  /** How often "Sign out" was pressed for a QuickBooks connection. It counts at once, for everybody who asked for a token before, while the sign-in is still there until its turn. */
  private readonly signOuts = new Map<string, number>();
  /** QuickBooks: ends when everybody who asked for a turn before has had it. */
  private lastTurn: Promise<void> = Promise.resolve();
  /**
   * QuickBooks: a renewed sign-in that could not be written to the vault. Intuit may have ended the one in there by
   * now, so this is the only good one. It is written before anything else is done, and lost only when the app closes.
   */
  private readonly unsaved = new Map<string, { binding: string; tokens: SignInTokens }>();
  /** QuickBooks: connections as they were before a change to them, with the secret of that time. Whoever clears up next looks whether a sign-in is left of them. */
  private leaving: { connector: QuickBooksConnector; secret: Promise<string | null> }[] = [];
  /**
   * QuickBooks: sign-ins that are not kept here and were left at Intuit because another one may have needed them: one
   * the owner cancelled before Intuit had said which company it is for, say. Tried again whenever one ends. In memory only.
   */
  private leftAtIntuit: LeftAtIntuit[] = [];
  /** QuickBooks: how the last renewal of the sign-in there is failed, until one works or there is a new sign-in. In memory only. */
  private readonly failedRenewal = new Map<string, { until: number; keys: string; outcome: { ok: false; reason: SecretRefusal; detail: string } }>();

  constructor(
    private readonly vault: Vault,
    private readonly options: ConnectorSecretsOptions,
  ) {}

  /** Saves what the owner typed, replacing what was typed before. A sign-in's tokens are kept. */
  async set(connectorId: string, botId: string, input: ConnectorSecretInput, settings: Settings): Promise<void> {
    const { connector, binding } = this.locate(connectorId, botId, settings);
    if (connector === undefined || binding === null || hasOneSignIn(connector) || findBot(settings, botId) === undefined) {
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
    if (hasOneSignIn(connector)) return this.vault.hasScopedSecret('connector', secretKey(connectorId, connector.kind), binding);
    return this.vault.hasScopedSecret('connector', secretKey(connectorId, botId), binding);
  }

  async remove(connectorId: string, botId: string): Promise<void> {
    if (!ID_PATTERN.test(connectorId) || !ID_PATTERN.test(botId)) return;
    // Such a sign-in is not one bot's: taking a bot away leaves it, `forgetSheetsSignIn` or `endQuickbooksSignIn` ends it.
    if (hasOneSignIn(this.options.settings().connectors.find((entry) => entry.id === connectorId))) return;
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

  /** Keeps a finished sign-in for Google Sheets, in place of the one before. `binding` is the one it was started under. `renewed`: the same sign-in with a newer token. */
  async storeSheetsSignIn(connectorId: string, tokens: OAuthTokenSet, clientId: string, binding: string, renewed = false): Promise<boolean> {
    const written = await this.keepSignIn(
      connectorId,
      SHEETS_SIGN_IN,
      { accessToken: tokens.accessToken, ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}), expiresAt: tokens.expiresAt, scopes: tokens.scopes, clientId },
      binding,
      renewed,
    );
    return written === 'kept';
  }

  /**
   * QuickBooks: whoever renews, replaces or ends a sign-in, or needs its token, waits here for the one before, and for
   * all connections together, because ending one sign-in at Intuit can end another's. All of it takes time (Intuit is
   * asked, the vault is written), and in between a sign-in is neither the old one nor the new one. With one at a time
   * nobody ever sees that. A turn ends: every request to Intuit in it has its time limit.
   *
   * The owner's sign-in holds its turn from the moment its code is used until it is saved or given up.
   */
  async quickbooksTurn(): Promise<QuickbooksTurn> {
    const before = this.lastTurn;
    let release = (): void => undefined;
    this.lastTurn = new Promise<void>((done) => (release = done));
    await before;
    return {
      store: (connectorId, tokens, company, binding, config) => this.storeQuickbooksSignIn(connectorId, tokens, company, binding, config),
      endAtIntuit: (connectorId, config, tokens, company) => this.endQuickbooksAtIntuit(connectorId, config, tokens, company),
      release,
    };
  }

  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = await this.quickbooksTurn();
    try {
      return await work();
    } finally {
      turn.release();
    }
  }

  private async storeQuickbooksSignIn(connectorId: string, tokens: OAuthTokenSet, company: QuickbooksCompany, binding: string, config: OAuthFlowConfig): Promise<boolean> {
    const connector = this.quickbooksAt(connectorId);
    const before = connector === undefined ? null : await this.quickbooksKept(connector).catch(() => null);
    const written = await this.keepSignIn(
      connectorId,
      QUICKBOOKS_SIGN_IN,
      { accessToken: tokens.accessToken, ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}), expiresAt: tokens.expiresAt, scopes: tokens.scopes, company },
      binding,
      false,
    );
    if (written === 'not-written') return false;
    // Nobody is told that this one was kept, so it does not stay: were the change undone in the next moment, it would
    // be found there again, ended at Intuit by then. It has taken the place of the old one all the same.
    if (written === 'changed') await this.forgetSignIn(connectorId, QUICKBOOKS_SIGN_IN).catch(() => undefined);
    else this.failedRenewal.delete(connectorId);
    if (before !== null && before.company?.id !== company.id) await this.noteEnd(connectorId, await this.endQuickbooksAtIntuit(connectorId, config, before, before.company?.id));
    return written === 'kept';
  }

  private async keepSignIn(connectorId: string, kind: SignedInConnector['kind'], oauthTokens: SignInTokens, binding: string, renewed: boolean): Promise<Written> {
    const connector = this.options.settings().connectors.find((entry) => entry.id === connectorId);
    // A sign-in takes minutes. One that was started for reading is not kept for a connection that may change things by
    // now, or the other way round; and one for the test company is not kept for real books.
    if (connector?.kind !== kind || connectorBinding(connector, '') !== binding) return 'not-written';
    const next: StoredConnectorSecret = { oauthTokens };
    this.noteParts(next);
    // What was handed out under the sign-in before this one is worth nothing from here on, also when it is only now on its way out.
    const write = (): Promise<void> => this.vault.setScopedSecret('connector', secretKey(connectorId, kind), JSON.stringify(next), binding);
    if (renewed) await write();
    else await this.inPlaceOfTheOld(connectorId, write);
    await this.record({ kind: 'credential', status: 'saved', resource: `connector ${connectorId}`, detail: 'sign-in' });
    // Changed while it was being written: what was written is for something else than the connection is for now, and
    // `prune` takes it out again. To say that it was kept would be wrong.
    const now = this.options.settings().connectors.find((entry) => entry.id === connectorId);
    return now?.kind === kind && connectorBinding(now, '') === binding ? 'kept' : 'changed';
  }

  /** Forgets the sign-in of a Google Sheets connection on this computer, and with it every handle that was given out under it. */
  forgetSheetsSignIn(connectorId: string): Promise<void> {
    return this.forgetSignIn(connectorId, SHEETS_SIGN_IN);
  }

  /**
   * The same for QuickBooks, and then at Intuit too. Throws when it could not be forgotten here. `behind`: an earlier
   * sign-in, which was left at Intuit for this one, is still there although nothing here needs it.
   */
  endQuickbooksSignIn(connector: QuickBooksConnector, config: OAuthFlowConfig | null): Promise<{ end: EndedAtIntuit; behind: boolean }> {
    // At once: whatever is under way, no bot uses it from this moment on, and a renewal that is still running gives nobody a token.
    this.endStanding(connector.id);
    this.signOuts.set(connector.id, (this.signOuts.get(connector.id) ?? 0) + 1);
    return this.inTurn(async () => {
      const kept = await this.quickbooksKept(connector).catch(() => null);
      await this.forgetSignIn(connector.id, QUICKBOOKS_SIGN_IN);
      if (kept !== null) return this.endWithWhatWasLeft(connector.id, config, kept, kept.company?.id);
      return { end: 'not-confirmed', behind: await this.endWhatWasLeft(config, false) };
    });
  }

  /** Only in a turn (`quickbooksTurn`). */
  private async endQuickbooksAtIntuit(connectorId: string, config: OAuthFlowConfig | null, tokens: { accessToken: string; refreshToken?: string | undefined }, company?: string): Promise<EndedAtIntuit> {
    return (await this.endWithWhatWasLeft(connectorId, config, tokens, company)).end;
  }

  private async endWithWhatWasLeft(connectorId: string, config: OAuthFlowConfig | null, tokens: LeftAtIntuit['tokens'], company?: string): Promise<{ end: EndedAtIntuit; behind: boolean }> {
    const end = await this.tryToEndAtIntuit(config, tokens, company);
    if (end === 'still-used') {
      if (config !== null) this.leftAtIntuit.push({ connectorId, config, tokens, company, tries: 0 });
      for (const oldest of this.leftAtIntuit.splice(0, this.leftAtIntuit.length - LEFT_AT_INTUIT_MAX)) await this.noteEnd(oldest.connectorId, 'not-confirmed');
      return { end, behind: false };
    }
    // With Intuit out of reach, asking about the others too would hold everybody up a second time, for nothing.
    const behind = end === 'no-answer' ? this.leftAtIntuit.length > 0 : await this.endWhatWasLeft(config, end === 'ended');
    return { end: end === 'ended' ? 'ended' : 'not-confirmed', behind };
  }

  /**
   * The one that ended may have been the last that another was left for. `latest`: what that one was made with, and
   * whether Intuit confirmed its end. True when one is still there that nothing here needs.
   */
  private async endWhatWasLeft(latest: OAuthFlowConfig | null, confirmed: boolean): Promise<boolean> {
    const left = this.leftAtIntuit.splice(0);
    // Together, so that an Intuit out of reach holds the turn for one time limit and not for one after the other.
    // With the client secret of now, where it is the same app: the one of then may have been changed.
    const ends = await Promise.all(left.map((entry) => this.tryToEndAtIntuit(latest?.clientId === entry.config.clientId ? latest : entry.config, entry.tokens, entry.company)));
    const ended = new Set(left.filter((_, i) => ends[i] === 'ended').map((entry) => entry.config.clientId));
    if (confirmed && latest !== null) ended.add(latest.clientId);
    let behind = false;
    for (const [i, entry] of left.entries()) {
      const end = ends[i];
      if (end === 'still-used') this.leftAtIntuit.push(entry);
      else if (end === 'ended') await this.noteEnd(entry.connectorId, 'ended');
      // Ending one can end others for the same company along with it (`QuickbooksTurn.endAtIntuit`), and just now one was ended.
      else if (end === 'unknown' && ended.has(entry.config.clientId)) await this.noteEnd(entry.connectorId, 'no-longer-known');
      else {
        behind = true;
        const tries = entry.tries + (end === 'not-asked' ? 0 : 1);
        if (tries < LEFT_AT_INTUIT_TRIES) this.leftAtIntuit.push({ ...entry, tries });
        await this.noteEnd(entry.connectorId, 'not-confirmed');
      }
    }
    return behind;
  }

  private async tryToEndAtIntuit(config: OAuthFlowConfig | null, tokens: LeftAtIntuit['tokens'], company?: string): Promise<RevokeAnswer | 'still-used' | 'not-asked'> {
    if (config === null || this.options.quickbooksRevoke === undefined) return 'not-asked';
    // One that was changed counts as it was before, until somebody has cleared up after it: the change may be undone by then.
    for (const connector of [...this.options.settings().connectors, ...this.leaving.map((entry) => entry.connector)]) {
      if (connector.kind !== 'quickbooks' || connector.clientId !== config.clientId) continue;
      const kept = await this.quickbooksKept(connector).catch(() => 'unknown' as const);
      // One that cannot be looked at may be needed, so nothing is ended; but to say that it is needed would be a guess.
      if (kept === 'unknown') return 'not-asked';
      if (kept !== null && (company === undefined || kept.company?.id === company)) return 'still-used';
    }
    return this.options.quickbooksRevoke(config, tokens.refreshToken ?? tokens.accessToken).catch(() => 'no-answer');
  }

  /** For a sign-in that ended because something else changed: nobody waits to be told, so it stands in the log. */
  private async noteEnd(connectorId: string, end: EndedAtIntuit | 'no-longer-known'): Promise<void> {
    await this.record({ kind: 'credential', status: 'removed', resource: `connector ${connectorId.slice(0, 64)}`, detail: END_WORDS[end] });
  }

  private quickbooksAt(connectorId: string): QuickBooksConnector | undefined {
    return this.options.settings().connectors.find((entry): entry is QuickBooksConnector => entry.id === connectorId && entry.kind === 'quickbooks');
  }

  private async forgetSignIn(connectorId: string, kind: SignedInConnector['kind']): Promise<void> {
    if (!ID_PATTERN.test(connectorId)) return;
    await this.inPlaceOfTheOld(connectorId, () => this.vault.deleteScopedSecret('connector', secretKey(connectorId, kind)));
    await this.record({ kind: 'credential', status: 'removed', resource: `connector ${connectorId}`, detail: 'sign-in' });
  }

  /**
   * Whether the sign-in this token was handed out under still stands, for what it was handed out for: not ended by the
   * owner, not replaced by another, and not left behind by changes being switched on or off since. Asked by the
   * broker for every request.
   */
  sheetsTokenStands(connectorId: string, accessToken: string): boolean {
    const connector = this.options.settings().connectors.find((entry) => entry.id === connectorId);
    const entry = this.standing.get(connectorId);
    return entry !== undefined && connector?.kind === 'google-sheets' && connectorBinding(connector, '') === entry.binding && entry.tokens.has(accessToken);
  }

  /** The same question for QuickBooks, answered with the company the sign-in is for: that is the one the token may be used in. */
  quickbooksCompany(connectorId: string, accessToken: string): string | null {
    const connector = this.options.settings().connectors.find((entry) => entry.id === connectorId);
    const entry = this.standing.get(connectorId);
    if (entry === undefined || connector?.kind !== 'quickbooks' || connectorBinding(connector, '') !== entry.binding || !entry.tokens.has(accessToken)) return null;
    return entry.company ?? null;
  }

  /**
   * Writes to the vault what takes the place of a connection's sign-in: another one, or nothing. A renewed sign-in
   * that waits in memory to be saved goes with the old one, and stays when the vault did not take the new one: then it
   * is still the only good one.
   */
  private async inPlaceOfTheOld(connectorId: string, write: () => Promise<void>): Promise<void> {
    this.endStanding(connectorId);
    await write();
    this.unsaved.delete(connectorId);
    // Again, for whoever read the old one while it was being written.
    this.endStanding(connectorId);
  }

  private endStanding(connectorId: string): void {
    this.standing.delete(connectorId);
    this.ends.set(connectorId, (this.ends.get(connectorId) ?? 0) + 1);
  }

  /** Notes a token that is about to be handed out. False when the sign-in it belongs to has ended since `asOf`. */
  private handOut(connectorId: string, binding: string, asOf: number, accessToken: string, expiresAt: string, company?: string): boolean {
    if ((this.ends.get(connectorId) ?? 0) !== asOf) return false;
    const now = (this.options.now?.() ?? new Date()).getTime();
    const before = this.standing.get(connectorId);
    const tokens = new Map(before?.binding === binding ? [...before.tokens].filter(([, until]) => until > now) : []);
    tokens.set(accessToken, Date.parse(expiresAt));
    this.standing.set(connectorId, { binding, tokens, ...(company !== undefined ? { company } : {}) });
    return true;
  }

  private quickbooksUnsaved(connectorId: string, binding: string): SignInTokens | undefined {
    const held = this.unsaved.get(connectorId);
    return held?.binding === binding ? held.tokens : undefined;
  }

  /** The sign-in of a QuickBooks connection as it is now, wherever it is kept. */
  private async quickbooksKept(connector: QuickBooksConnector): Promise<SignInTokens | null> {
    const binding = connectorBinding(connector, '');
    if (binding === null) return null;
    return this.quickbooksUnsaved(connector.id, binding) ?? (await this.read(connector.id, QUICKBOOKS_SIGN_IN, binding))?.oauthTokens ?? null;
  }

  /** For the owner's page: which company the connection is signed in to, or null. `lapsed`: Intuit did not renew it when it was last asked to. */
  async quickbooksSignedIn(connector: QuickBooksConnector): Promise<{ company: QuickbooksCompany; unsaved: boolean; lapsed: boolean } | null> {
    const kept = await this.quickbooksKept(connector);
    if (kept?.company === undefined) return null;
    const { id, name } = kept.company;
    const lapsed = this.failedRenewal.get(connector.id)?.outcome.reason === 'needs-sign-in';
    return { company: { id, ...(name !== undefined ? { name } : {}) }, unsaved: this.unsaved.has(connector.id), lapsed };
  }

  /**
   * A current access token of a QuickBooks connection, with the company it is for.
   *
   * Renewing is not like Google's. About once a day Intuit answers with another refresh token, and the one before
   * stops working; sending the same one twice can end the sign-in. So there is one renewal at a time, everybody who
   * needs a token meanwhile waits for it, and the new sign-in is written down before anything is done with it. When
   * that fails nothing is handed out and the owner is told: otherwise it would work until the app is closed and be
   * gone the next morning, with nobody knowing why.
   *
   * Whoever waits too long hears that there was no answer. The renewal goes on all the same, for the next one who asks.
   */
  async quickbooksToken(connector: QuickBooksConnector): Promise<TokenOutcome<{ company: string }>> {
    const binding = connectorBinding(connector, '');
    if (binding === null) return { ok: false, reason: 'unknown', detail: 'no-such-connector' };
    const asOf = this.signOuts.get(connector.id) ?? 0;
    const answer = this.inTurn(() => this.currentQuickbooksToken(connector, binding, asOf));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<TokenOutcome<{ company: string }>>((done) => {
      timer = setTimeout(() => done({ ok: false, reason: 'not-answering', detail: 'still-waiting' }), this.options.answerMs ?? TOKEN_ANSWER_MS);
    });
    return Promise.race([answer, tooLate]).finally(() => clearTimeout(timer));
  }

  /** `signOuts`: how many there were when the token was asked for. */
  private async currentQuickbooksToken(connector: QuickBooksConnector, binding: string, signOuts: number): Promise<TokenOutcome<{ company: string }>> {
    const withdrawn = { ok: false, reason: 'needs-sign-in', detail: 'withdrawn-meanwhile' } as const;
    // Signed out while this waited for its turn. A new sign-in in that time is no reason: then its token is the one to give.
    if ((this.signOuts.get(connector.id) ?? 0) !== signOuts) return withdrawn;
    const asOf = this.ends.get(connector.id) ?? 0;
    const give = (tokens: SignInTokens, company: string): TokenOutcome<{ company: string }> =>
      this.handOut(connector.id, binding, asOf, tokens.accessToken, tokens.expiresAt, company) ? { ok: true, accessToken: tokens.accessToken, expiresAt: tokens.expiresAt, company } : withdrawn;
    /**
     * Writes a renewed sign-in down, also when the owner has pressed "Sign out" meanwhile: whoever has the next turn
     * finds the one that works, and ends that one. Until it is written it stays in memory. So it does when the
     * connection is for something else by now; then `prune` finds it there.
     */
    const keep = async (tokens: SignInTokens): Promise<TokenOutcome<{ company: string }> | null> => {
      this.unsaved.set(connector.id, { binding, tokens });
      const kept = await this.keepSignIn(connector.id, QUICKBOOKS_SIGN_IN, tokens, binding, true).catch(() => null);
      if (kept === null) {
        await this.record({ kind: 'credential', status: 'not-saved', resource: `connector ${connector.id}`, detail: 'renewed-sign-in' });
        return { ok: false, reason: 'vault', detail: 'renewed-sign-in-not-saved' };
      }
      if (kept !== 'kept') return withdrawn;
      this.unsaved.delete(connector.id);
      return null;
    };

    const held = this.quickbooksUnsaved(connector.id, binding);
    if (held !== undefined) {
      const problem = await keep(held);
      if (problem !== null) return problem;
    }
    const saved = held ?? (await this.read(connector.id, QUICKBOOKS_SIGN_IN, binding))?.oauthTokens;
    const company = saved?.company?.id;
    if (saved === undefined || company === undefined) return { ok: false, reason: 'needs-sign-in', detail: 'not-signed-in' };
    const now = (): number => (this.options.now?.() ?? new Date()).getTime();
    if (Date.parse(saved.expiresAt) - now() > MIN_TOKEN_LIFE_MS) return give(saved, company);

    const secretBinding = connectorOAuthClientBinding(this.options.settings(), connector.id);
    const clientSecret = secretBinding === null ? null : await this.vault.getScopedSecret('connectoroauth', connector.id, secretBinding);
    const config = clientSecret === null || clientSecret === '' ? null : (this.options.quickbooksConfig?.(connector, clientSecret) ?? null);
    if (saved.refreshToken === undefined || this.options.oauth === undefined || config === null) return { ok: false, reason: 'needs-sign-in', detail: 'sign-in-lapsed' };
    if ((this.ends.get(connector.id) ?? 0) !== asOf) return withdrawn;
    // With other keys it is another question: the owner has put a wrong client secret right.
    const keys = createHash('sha256').update(JSON.stringify([config.clientId, config.clientSecret])).digest('hex');
    const failed = this.failedRenewal.get(connector.id);
    if (failed?.keys === keys && now() < failed.until) return failed.outcome;
    const fresh = await this.options.oauth.refresh(config, saved.refreshToken);
    if ('error' in fresh) {
      const outcome = {
        invalid_grant: { ok: false, reason: 'needs-sign-in', detail: 'sign-in-lapsed' },
        network: { ok: false, reason: 'not-answering', detail: 'refresh-network' },
        other: { ok: false, reason: 'unknown', detail: 'refresh-other' },
      } as const;
      // From now, not from when it was sent: a request that got no answer took a while itself.
      this.failedRenewal.set(connector.id, { until: now() + RENEWAL_PAUSE_MS, keys, outcome: outcome[fresh.error] });
      return outcome[fresh.error];
    }
    this.failedRenewal.delete(connector.id);
    const next: SignInTokens = { ...saved, accessToken: fresh.accessToken, refreshToken: fresh.refreshToken ?? saved.refreshToken, expiresAt: fresh.expiresAt };
    return (await keep(next)) ?? give(next, company);
  }

  /**
   * A current access token of a Google Sheets connection, renewed when it is about to run out. For the main process:
   * the broker wraps it before the agent host sees anything, and the look-up of a link uses it here.
   */
  async sheetsToken(connector: GoogleSheetsConnector): Promise<TokenOutcome> {
    const binding = connectorBinding(connector, '');
    if (binding === null) return { ok: false, reason: 'unknown', detail: 'no-such-connector' };
    const asOf = this.ends.get(connector.id) ?? 0;
    const withdrawn = { ok: false, reason: 'needs-sign-in', detail: 'withdrawn-meanwhile' } as const;
    const saved = (await this.read(connector.id, SHEETS_SIGN_IN, binding))?.oauthTokens;
    if (saved === undefined) return { ok: false, reason: 'needs-sign-in', detail: 'not-signed-in' };
    const now = (this.options.now?.() ?? new Date()).getTime();
    if (Date.parse(saved.expiresAt) - now > MIN_TOKEN_LIFE_MS) {
      return this.handOut(connector.id, binding, asOf, saved.accessToken, saved.expiresAt) ? { ok: true, accessToken: saved.accessToken, expiresAt: saved.expiresAt } : withdrawn;
    }
    const config = await this.options.oauth?.googleConfig?.(sheetsScopes(connector));
    if (saved.refreshToken === undefined || this.options.oauth === undefined || config === undefined || config === null || saved.clientId !== config.clientId) {
      return { ok: false, reason: 'needs-sign-in', detail: 'sign-in-lapsed' };
    }
    const fresh = await this.options.oauth.refresh(config, saved.refreshToken);
    if ('error' in fresh) return fresh.error === 'invalid_grant' ? { ok: false, reason: 'needs-sign-in', detail: 'sign-in-lapsed' } : { ok: false, reason: fresh.error === 'network' ? 'not-answering' : 'unknown', detail: `refresh-${fresh.error}` };
    // Renewing can take seconds. A sign-in the owner ended or replaced in the meantime is not brought back by it.
    const still = (await this.read(connector.id, SHEETS_SIGN_IN, binding).catch(() => null))?.oauthTokens;
    if (still?.refreshToken !== saved.refreshToken || (this.ends.get(connector.id) ?? 0) !== asOf) return withdrawn;
    await this.storeSheetsSignIn(connector.id, { ...fresh, refreshToken: fresh.refreshToken ?? saved.refreshToken, scopes: saved.scopes }, config.clientId, binding, true).catch(() => undefined);
    return this.handOut(connector.id, binding, asOf, fresh.accessToken, fresh.expiresAt) ? { ok: true, accessToken: fresh.accessToken, expiresAt: fresh.expiresAt } : withdrawn;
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

    if (hasOneSignIn(connector)) {
      const token = await (connector.kind === 'quickbooks' ? this.quickbooksToken(connector) : this.sheetsToken(connector)).catch(() => ({ ok: false as const, reason: 'vault' as const, detail: 'vault-error' }));
      if (!token.ok) return refuse(token.reason, token.detail);
      await this.record({ kind: 'credential', botId, status: 'released', resource: `connector ${connectorId}` });
      return { value: { oauth: { accessToken: token.accessToken, expiresAt: token.expiresAt, ...(token.company !== undefined ? { company: token.company } : {}) } } };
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

  /**
   * Removes credentials whose connector or bot no longer exists, now and whenever settings change. For Google Sheets
   * and QuickBooks also a sign-in for something else than the connection is for now: the wider permission is not kept
   * in case changes are switched on again.
   */
  attach(store: SettingsSource): () => void {
    let last = store.get();
    void this.clear(() => last);
    return store.onChange((settings) => {
      const before = last;
      last = settings;
      void this.clear(() => last, before);
    });
  }

  prune(settings: Settings): Promise<number> {
    return this.clear(() => settings);
  }

  /**
   * `before`: the settings until now. A QuickBooks sign-in of theirs that is taken out here is ended at Intuit as well.
   * `current` is asked again when it is QuickBooks' turn: what was changed and changed back meanwhile, or is for new
   * settings by then, stays.
   */
  private async clear(current: () => Settings, before?: Settings): Promise<number> {
    let removed = 0;
    // First and without waiting for anything: what is in use under a sign-in that is about to go.
    const signedInFor = (settings: Settings) => new Map(settings.connectors.flatMap((connector) => (hasOneSignIn(connector) ? [[connector.id, { kind: connector.kind, binding: connectorBinding(connector, '') }] as const] : [])));
    const changed = signedInFor(current());
    for (const [connectorId, entry] of [...this.standing]) if (changed.get(connectorId)?.binding !== entry.binding) this.endStanding(connectorId);
    // Asked for right away too: from the next moment on, whatever belongs to a connection that is gone is deleted.
    for (const connector of before?.connectors ?? []) {
      if (before === undefined || connector.kind !== 'quickbooks' || changed.get(connector.id)?.binding === connectorBinding(connector, '')) continue;
      const secretBinding = connectorOAuthClientBinding(before, connector.id);
      this.leaving.push({ connector, secret: secretBinding === null ? Promise.resolve(null) : this.vault.getScopedSecret('connectoroauth', connector.id, secretBinding).catch(() => null) });
    }
    const sweep = async (settings: Settings, ofQuickbooks: boolean): Promise<void> => {
      const connectors = new Set(settings.connectors.map((connector) => connector.id));
      const signedIn = signedInFor(settings);
      const bots = new Set(settings.bots.map((bot) => bot.id));
      if (!ofQuickbooks) for (const [key, entry] of this.tokens) if (!connectors.has(entry.connectorId)) this.tokens.delete(key);
      for (const key of await this.vault.scopedSecretKeys('connector')) {
        const [connectorId = '', botId = ''] = key.split(':');
        if ((botId === QUICKBOOKS_SIGN_IN) !== ofQuickbooks) continue;
        const now = signedIn.get(connectorId);
        // A connection of these two kinds has its one sign-in, at the place of its kind, and nothing else. A bot may well be called "quickbooks".
        const signIn = now !== undefined ? botId === now.kind : SIGN_INS.has(botId) && !bots.has(botId);
        if (now !== undefined && now.binding !== null ? signIn && (await this.vault.hasScopedSecret('connector', key, now.binding)) : connectors.has(connectorId) && bots.has(botId)) continue;
        if (signIn) this.endStanding(connectorId);
        await this.vault.deleteScopedSecret('connector', key);
        if (signIn) this.endStanding(connectorId);
        removed += 1;
        await this.record({ kind: 'credential', status: 'removed', resource: `connector ${connectorId.slice(0, 64)}`, detail: signIn && now !== undefined ? 'signed-in-for-another-permission' : 'connector-or-bot-deleted' });
      }
    };
    const note = (err: unknown): void => console.error('[connector-secrets] could not clear old sign-in details', err instanceof Error ? err.name : typeof err);
    await sweep(current(), false).catch(note);
    await this.inTurn(async () => {
      // Both in one go: these settings, and every change that led to them. What changes from here on has its own turn.
      const settings = current();
      const left = this.leaving.splice(0);
      const now = signedInFor(settings);
      const gone: { connector: QuickBooksConnector; config: OAuthFlowConfig | null; tokens: SignInTokens }[] = [];
      for (const { connector, secret } of left) {
        if (now.get(connector.id)?.binding === connectorBinding(connector, '')) continue;
        const [clientSecret, tokens] = await Promise.all([secret, this.quickbooksKept(connector).catch(() => null)]);
        if (tokens !== null) gone.push({ connector, config: clientSecret === null ? null : (this.options.quickbooksConfig?.(connector, clientSecret) ?? null), tokens });
      }
      for (const [connectorId, entry] of [...this.unsaved]) if (now.get(connectorId)?.binding !== entry.binding) this.unsaved.delete(connectorId);
      await sweep(settings, true).catch(note);
      for (const { connector, config, tokens } of gone) await this.noteEnd(connector.id, await this.endQuickbooksAtIntuit(connector.id, config, tokens, tokens.company?.id));
      if (gone.length === 0 && left.length > 0) await this.endWhatWasLeft(null, false);
    });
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
