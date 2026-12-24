import { z } from 'zod';
import type { AuditInput } from '../shared/audit';
import { hasCalendar, hasContacts } from '../shared/dav';
import { ID_PATTERN } from '../shared/ids';
import type { SecretRefusal } from '../shared/ipc';
import type { MailboxConfig, MailboxCredential, MailNeed, MailUse } from '../shared/mail';
import { accessCovers, grantFor, isDavUse } from '../shared/mailAccess';
import { OAuthProviderId } from '../shared/oauth';
import type { Settings } from '../shared/settings';
import { findBot } from '../shared/settings';
import type { SettingsSource } from './botSecrets';
import type { OAuthService } from './oauth/oauthService';
import { davBinding, mailboxBinding } from './secretBinding';
import type { Vault } from './vault';

/**
 * What the vault holds for one mailbox. For a signed-in mailbox that is the
 * refresh token, which never leaves the main process: the agent host is only
 * ever handed a short-lived access token made from it.
 */
export const StoredMailboxCredential = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('oauth'),
    provider: OAuthProviderId,
    refreshToken: z.string().min(1).max(8192),
    accessToken: z.string().min(1).max(8192).optional(),
    expiresAt: z.string().max(64).optional(),
    scopes: z.array(z.string().max(300)).max(50),
  }),
  z.object({ kind: z.literal('password'), username: z.string().min(1).max(320), password: z.string().min(1).max(1024) }),
]);
export type StoredMailboxCredential = z.infer<typeof StoredMailboxCredential>;

/**
 * What the vault holds for a password mailbox's calendar and contacts:
 * either a password of their own, or the note that the owner agreed to use
 * the mailbox's own password at those addresses. The note holds no copy, so
 * a password renewed for the mail is renewed here with it.
 */
export const StoredDavCredential = z.discriminatedUnion('kind', [z.object({ kind: z.literal('password'), password: z.string().min(1).max(1024) }), z.object({ kind: z.literal('mailbox') })]);
export type StoredDavCredential = z.infer<typeof StoredDavCredential>;

export interface MailboxSecretRequest {
  mailboxId: string;
  /** Absent for the app's own background fetch and for what the owner does from the Mail page. */
  botId?: string;
  use: MailUse;
  /** The service refused the access token released before, so a new one is fetched whatever the saved one's stated lifetime. */
  fresh?: boolean;
}

export interface MailboxSecretsOptions {
  /** Refusals and releases are recorded by name and reason only, never a value. */
  audit?: { append(entry: AuditInput): Promise<unknown> };
  now?(): Date;
}

/** An access token is not handed out with less than this left to run. */
const MIN_TOKEN_LIFE_MS = 60_000;

/**
 * Mailbox credentials. One entry per mailbox, bound to that mailbox's
 * account and servers (see `mailboxBinding`). Released to the agent host
 * for one use at a time, and for a bot only when the owner granted that bot
 * exactly that use of that mailbox. No method returns a value to the page.
 */
export class MailboxSecrets {
  /**
   * Refreshes under way, one per mailbox. Microsoft retires a refresh token
   * the moment it is used, so two refreshes racing with the same token would
   * leave one of them holding a dead one and the mailbox signed out.
   */
  private readonly refreshing = new Map<string, Promise<{ accessToken: string; expiresAt: string } | { reason: SecretRefusal; detail: string }>>();

  constructor(
    private readonly vault: Vault,
    private readonly oauth: Pick<OAuthService, 'refresh' | 'revoke' | 'configFor' | 'clientSecretFor'>,
    private readonly options: MailboxSecretsOptions = {},
  ) {}

  /** Saves the credential for the mailbox as it is configured right now. Throws when the vault cannot store it. */
  async store(mailbox: MailboxConfig, credential: StoredMailboxCredential): Promise<void> {
    const binding = mailboxBinding(mailbox);
    if (!ID_PATTERN.test(mailbox.id) || binding === null) throw new Error('This mailbox is not set up completely, so its sign-in was not saved.');
    const parsed = StoredMailboxCredential.parse(credential);
    this.noteParts(parsed);
    await this.vault.setScopedSecret('mailbox', mailbox.id, JSON.stringify(parsed), binding);
    await this.record({ kind: 'credential', status: 'saved', resource: `mailbox ${mailbox.id}`, detail: parsed.kind });
  }

  /** Whether anything is saved for the mailbox. */
  has(mailboxId: string): Promise<boolean> {
    return this.vault.hasScopedSecret('mailbox', mailboxId);
  }

  /**
   * Deletes the saved credential. With `revoke`, a signed-in mailbox's
   * refresh token is first withdrawn at the provider where the provider
   * offers that; the local copy is deleted whether or not that worked.
   */
  async remove(mailboxId: string, opts: { revoke: boolean; mailbox?: MailboxConfig }): Promise<void> {
    if (opts.revoke && opts.mailbox !== undefined) {
      const binding = mailboxBinding(opts.mailbox);
      const stored = binding === null ? null : await this.read(mailboxId, binding).catch(() => null);
      if (stored !== null && stored.kind === 'oauth') await this.oauth.revoke(stored.provider, stored.refreshToken).catch(() => false);
    }
    await this.vault.deleteScopedSecret('mailbox', mailboxId);
    await this.vault.deleteScopedSecret('maildav', mailboxId);
    await this.record({ kind: 'credential', status: 'removed', resource: `mailbox ${mailboxId.slice(0, 64)}` });
  }

  /** Saves what the calendar and contacts of this mailbox sign in with, for the addresses it has right now. */
  async storeDav(mailbox: MailboxConfig, credential: StoredDavCredential): Promise<void> {
    const binding = davBinding(mailbox);
    if (!ID_PATTERN.test(mailbox.id) || binding === null) throw new Error('The calendar and contacts of this mailbox are not set up completely, so the sign-in was not saved.');
    const parsed = StoredDavCredential.parse(credential);
    if (parsed.kind === 'password') this.vault.noteReleased(parsed.password);
    await this.vault.setScopedSecret('maildav', mailbox.id, JSON.stringify(parsed), binding);
    await this.record({ kind: 'credential', status: 'saved', resource: `mailbox ${mailbox.id}`, detail: parsed.kind === 'password' ? 'calendar and contacts' : 'calendar and contacts, with the password of the mailbox' });
  }

  async removeDav(mailboxId: string): Promise<void> {
    if (!(await this.vault.hasScopedSecret('maildav', mailboxId))) return;
    await this.vault.deleteScopedSecret('maildav', mailboxId);
    await this.record({ kind: 'credential', status: 'removed', resource: `mailbox ${mailboxId.slice(0, 64)}`, detail: 'calendar and contacts' });
  }

  /** The mailbox's own password, for setting up its calendar and contacts. Stays in the main process. */
  async mailPassword(mailbox: MailboxConfig): Promise<string | null> {
    const binding = mailboxBinding(mailbox);
    const stored = binding === null ? null : await this.read(mailbox.id, binding);
    if (stored === null || stored.kind !== 'password') return null;
    this.vault.noteReleased(stored.password);
    return stored.password;
  }

  /** What the calendar and contacts sign in with, if it was saved for exactly these addresses. Stays in the main process. */
  async davPassword(mailbox: MailboxConfig): Promise<string | null> {
    const binding = davBinding(mailbox);
    const raw = binding === null ? null : await this.vault.getScopedSecret('maildav', mailbox.id, binding);
    if (raw === null) return null;
    let stored: ReturnType<typeof StoredDavCredential.safeParse>;
    try {
      stored = StoredDavCredential.safeParse(JSON.parse(raw));
    } catch {
      return null;
    }
    if (!stored.success) return null;
    if (stored.data.kind === 'mailbox') return mailbox.dav?.ownPassword === true ? null : this.mailPassword(mailbox);
    if (mailbox.dav?.ownPassword !== true) return null;
    this.vault.noteReleased(stored.data.password);
    return stored.data.password;
  }

  /**
   * The credential for one use, or the reason there is none.
   * - the mailbox must exist and be switched on;
   * - a named bot must exist and have been granted exactly this use;
   * - with no bot, the use must be one the mailbox was connected for, and
   *   never the calendar or contacts of a password mailbox: the app itself
   *   reads neither, so such a request comes from nobody the owner allowed;
   * - the stored entry must have been saved for the account and servers the
   *   mailbox points at now.
   */
  async resolve(req: MailboxSecretRequest, settings: Settings): Promise<{ value: MailboxCredential | null; reason?: SecretRefusal }> {
    const refuse = async (reason: SecretRefusal, detail: string): Promise<{ value: null; reason: SecretRefusal }> => {
      await this.record({
        kind: 'credential',
        ...(req.botId !== undefined && ID_PATTERN.test(req.botId) ? { botId: req.botId } : {}),
        status: 'refused',
        resource: `mailbox ${ID_PATTERN.test(req.mailboxId) ? req.mailboxId : 'unnamed'} for ${req.use}`,
        detail,
      });
      return { value: null, reason };
    };
    const mailbox = settings.mail.mailboxes.find((entry) => entry.id === req.mailboxId);
    if (mailbox === undefined || !mailbox.enabled) return refuse('unknown', 'no-such-mailbox');

    if (req.botId !== undefined) {
      if (findBot(settings, req.botId) === undefined) return refuse('not-granted', 'unknown-bot');
      // The background fetch belongs to the app, not to any bot.
      if (req.use === 'sync' || !accessCovers(grantFor(settings, req.botId, mailbox.id), req.use)) return refuse('not-granted', 'not-granted');
    } else if (mailbox.provider === 'imap' && isDavUse(req.use)) {
      return refuse('not-granted', 'no-bot-named');
    } else if (!featureCovers(mailbox, req.use)) {
      return refuse('not-granted', 'feature-off');
    }

    // The calendar and contacts of a password mailbox have addresses of their own, and an entry in the vault that says
    // which password may go there. It is looked up by the use, so neither can ever stand in for the other.
    if (mailbox.provider === 'imap' && isDavUse(req.use)) {
      let password: string | null;
      try {
        password = await this.davPassword(mailbox);
      } catch {
        return refuse('vault', 'vault-error');
      }
      const username = mailbox.dav?.username ?? mailbox.imap?.username;
      if (password === null || username === undefined) return refuse('needs-sign-in', 'nothing-saved-for-this-address');
      await this.record({ kind: 'credential', ...(req.botId !== undefined ? { botId: req.botId } : {}), status: 'released', resource: `mailbox ${mailbox.id} for ${req.use}` });
      return { value: { kind: 'password', username, password } };
    }

    const binding = mailboxBinding(mailbox);
    if (binding === null) return refuse('unknown', 'incomplete-mailbox');
    let stored: StoredMailboxCredential | null;
    try {
      stored = await this.read(mailbox.id, binding);
    } catch {
      return refuse('vault', 'vault-error');
    }
    if (stored === null) return refuse('needs-sign-in', 'nothing-saved-for-this-account');
    this.noteParts(stored);

    let value: MailboxCredential;
    if (stored.kind === 'password') {
      value = { kind: 'password', username: stored.username, password: stored.password };
    } else {
      const fresh = await this.accessTokenOnce(mailbox, binding, stored, req.fresh === true);
      if ('reason' in fresh) return refuse(fresh.reason, fresh.detail);
      value = { kind: 'oauth', accessToken: fresh.accessToken, expiresAt: fresh.expiresAt };
    }
    // The background fetch runs every few minutes; a line for each would bury everything else in the log.
    if (req.use !== 'sync') {
      await this.record({ kind: 'credential', ...(req.botId !== undefined ? { botId: req.botId } : {}), status: 'released', resource: `mailbox ${mailbox.id} for ${req.use}` });
    }
    return { value };
  }

  /**
   * Removes the credentials of mailboxes that no longer exist, now and
   * whenever settings change, so a new mailbox that reuses an old id
   * inherits nothing. Returns the function that stops watching.
   */
  attach(store: SettingsSource): () => void {
    // Only at the start is an entry without its addresses taken away: later, one may just have been saved, a moment before them.
    void this.prune(store.get(), true);
    return store.onChange((settings) => void this.prune(settings));
  }

  async prune(settings: Settings, withoutAddresses = false): Promise<number> {
    let removed = 0;
    try {
      const known = new Set(settings.mail.mailboxes.map((mailbox) => mailbox.id));
      for (const key of await this.vault.scopedSecretKeys('mailbox')) {
        if (known.has(key)) continue;
        await this.vault.deleteScopedSecret('mailbox', key);
        removed += 1;
        await this.record({ kind: 'credential', status: 'removed', resource: `mailbox ${key.slice(0, 64)}`, detail: 'mailbox-deleted' });
      }
      const setUp = new Set(settings.mail.mailboxes.filter((mailbox) => !withoutAddresses || mailbox.dav !== undefined).map((mailbox) => mailbox.id));
      for (const key of await this.vault.scopedSecretKeys('maildav')) if (!setUp.has(key)) await this.removeDav(key);
    } catch (err) {
      // Only the name: an error from the vault could echo what it was handling.
      console.error('[mailbox-secrets] could not clear old sign-ins', err instanceof Error ? err.name : typeof err);
    }
    return removed;
  }

  private async read(mailboxId: string, binding: string): Promise<StoredMailboxCredential | null> {
    const raw = await this.vault.getScopedSecret('mailbox', mailboxId, binding);
    if (raw === null) return null;
    try {
      const parsed = StoredMailboxCredential.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Callers that arrive while a refresh for this mailbox is running wait for it and share its answer. */
  private accessTokenOnce(
    mailbox: MailboxConfig,
    binding: string,
    stored: Extract<StoredMailboxCredential, { kind: 'oauth' }>,
    renew = false,
  ): Promise<{ accessToken: string; expiresAt: string } | { reason: SecretRefusal; detail: string }> {
    // The binding is part of the key: a mailbox re-pointed mid-refresh must not be handed the other account's token.
    const key = `${mailbox.id}\n${binding}`;
    const running = this.refreshing.get(key);
    if (running !== undefined) return running;
    const run = (async () => {
      // Read again inside the single flight: what this caller read may predate a refresh that has just finished and
      // retired the refresh token it holds.
      const latest = await this.read(mailbox.id, binding).catch(() => null);
      const current = latest !== null && latest.kind === 'oauth' ? latest : stored;
      // A token the service has just refused is not handed out again, unless a refresh that finished meanwhile already replaced it.
      const replaced = current.accessToken !== stored.accessToken;
      return this.accessToken(mailbox, binding, current, renew && !replaced);
    })().finally(() => this.refreshing.delete(key));
    this.refreshing.set(key, run);
    return run;
  }

  private async accessToken(
    mailbox: MailboxConfig,
    binding: string,
    stored: Extract<StoredMailboxCredential, { kind: 'oauth' }>,
    renew = false,
  ): Promise<{ accessToken: string; expiresAt: string } | { reason: SecretRefusal; detail: string }> {
    const now = (this.options.now?.() ?? new Date()).getTime();
    if (!renew && stored.accessToken !== undefined && stored.expiresAt !== undefined && Date.parse(stored.expiresAt) - now > MIN_TOKEN_LIFE_MS) {
      return { accessToken: stored.accessToken, expiresAt: stored.expiresAt };
    }
    const config = this.oauth.configFor(stored.provider, mailbox.features);
    if (config === null) return { reason: 'needs-sign-in', detail: 'no-app-registration' };
    // The secret of the registration in use: the owner's from the vault, or the one that came with the app.
    const clientSecret = await this.oauth.clientSecretFor(stored.provider).catch(() => null);
    const tokens = await this.oauth.refresh(clientSecret === null ? config : { ...config, clientSecret }, stored.refreshToken);
    if ('error' in tokens) {
      // Only the provider saying the sign-in is over means the owner must sign in again; a network fault is tried next time.
      return tokens.error === 'invalid_grant' ? { reason: 'needs-sign-in', detail: 'sign-in-lapsed' } : { reason: 'unknown', detail: `refresh-${tokens.error}` };
    }
    const next: StoredMailboxCredential = {
      kind: 'oauth',
      provider: stored.provider,
      // Some providers hand out a new refresh token each time and retire the old one.
      refreshToken: tokens.refreshToken ?? stored.refreshToken,
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes.length > 0 ? tokens.scopes : stored.scopes,
    };
    this.noteParts(next);
    // A token that could not be saved is still good for this one use.
    await this.vault.setScopedSecret('mailbox', mailbox.id, JSON.stringify(next), binding).catch(() => undefined);
    return { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt };
  }

  /** Each secret part is registered with the vault, so the audit log masks it wherever it might appear. */
  private noteParts(credential: StoredMailboxCredential): void {
    if (credential.kind === 'password') this.vault.noteReleased(credential.password);
    else {
      this.vault.noteReleased(credential.refreshToken);
      if (credential.accessToken !== undefined) this.vault.noteReleased(credential.accessToken);
    }
  }

  private async record(entry: AuditInput): Promise<void> {
    // A record that cannot be written does not turn a refusal into a release, or the other way round.
    await this.options.audit?.append(entry).catch(() => undefined);
  }
}

/** With no bot named: whether the mailbox itself was connected for this use. */
function featureCovers(mailbox: MailboxConfig, use: MailUse): boolean {
  switch (use as MailNeed | 'sync') {
    case 'sync':
    case 'read':
    case 'draft':
      return true;
    case 'organise':
      return mailbox.features.organise;
    case 'send':
      return mailbox.features.send;
    case 'calendar-read':
    case 'calendar-write':
      return mailbox.features.calendar && hasCalendar(mailbox);
    case 'contacts-read':
      return hasContacts(mailbox);
  }
}
