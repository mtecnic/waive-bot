import type { AuditInput } from '../shared/audit';
import { ID_PATTERN } from '../shared/ids';
import type { Settings } from '../shared/settings';
import { findBot } from '../shared/settings';
import { BOT_SECRET_KEY_PREFIX } from './vault';
import type { Vault } from './vault';

/**
 * Vault key of one of a bot's secrets: `botsecret:<botId>:<name>`. The
 * colons keep it out of reach of the provider-key channels, whose key
 * alphabet has no colon, and the vault refuses this namespace through its
 * provider-secret methods. Bot ids and names have no colon either, so two
 * different (bot, name) pairs never share a key.
 */
export function botSecretKey(botId: string, name: string): string {
  return `${BOT_SECRET_KEY_PREFIX}${botId}:${name}`;
}

/** The only destination the secret may be released for: this bot, this https origin. */
export function botSecretBinding(botId: string, origin: string): string {
  return `bot|${botId}|${origin}`;
}

export interface BotSecretsOptions {
  /** Where refusals, releases, saves and removals are recorded. Names and reasons only, never a value. */
  audit?: { append(entry: AuditInput): Promise<unknown> };
}

/** The part of the settings store this needs. */
export interface SettingsSource {
  get(): Settings;
  onChange(cb: (settings: Settings) => void): () => void;
}

type Refusal = 'invalid-request' | 'unknown-bot' | 'not-listed' | 'not-stored-for-origin' | 'vault-error';

/**
 * Secrets scoped to one bot. A value is released to the agent host only for
 * the bot it was saved for, only for the origin it was saved for, and only
 * while that bot's definition still lists that name for that origin. Bot A's
 * secret is never released for bot B, or for another address. No method
 * returns a value to the page, nothing here is written to settings, and no
 * value is logged: an audit row names the bot, the secret's name and the
 * origin.
 */
export class BotSecrets {
  constructor(
    private readonly vault: Vault,
    private readonly options: BotSecretsOptions = {},
  ) {}

  /**
   * Removes the secrets of bots that no longer exist, now and whenever
   * settings change, so a new bot that reuses an old id inherits nothing.
   * Returns the function that stops watching.
   */
  attach(store: SettingsSource): () => void {
    void this.prune(store.get());
    return store.onChange((settings) => void this.prune(settings));
  }

  /** Deletes every stored secret whose bot is not in `settings`. Returns how many were removed. */
  async prune(settings: Settings): Promise<number> {
    let removed = 0;
    try {
      const known = new Set(settings.bots.map((bot) => bot.id));
      for (const key of await this.vault.botSecretKeys()) {
        const botId = key.slice(BOT_SECRET_KEY_PREFIX.length).split(':')[0] ?? '';
        if (known.has(botId)) continue;
        await this.vault.deleteBotSecret(key);
        removed += 1;
        await this.record({ kind: 'secret', botId: botId.slice(0, 64), status: 'removed', detail: 'bot-deleted' });
      }
    } catch (err) {
      // Only the name: an error from the vault could echo what it was handling.
      console.error('[bot-secrets] could not clear old secrets', err instanceof Error ? err.name : typeof err);
    }
    return removed;
  }

  async set(botId: string, name: string, origin: string, value: string): Promise<void> {
    const destination = httpsOrigin(origin);
    if (!ID_PATTERN.test(botId) || !ID_PATTERN.test(name) || destination === null) {
      throw new Error('A secret needs a bot, a short name and an https address it may be sent to.');
    }
    if (value === '') throw new Error('The secret is empty.');
    await this.vault.setBotSecret(botSecretKey(botId, name), value, botSecretBinding(botId, destination));
    await this.record({ kind: 'secret', botId, status: 'saved', resource: `${name} for ${destination}` });
  }

  has(botId: string, name: string): Promise<boolean> {
    if (!ID_PATTERN.test(botId) || !ID_PATTERN.test(name)) return Promise.resolve(false);
    return this.vault.hasBotSecret(botSecretKey(botId, name));
  }

  async remove(botId: string, name: string): Promise<void> {
    if (!ID_PATTERN.test(botId) || !ID_PATTERN.test(name)) return;
    await this.vault.deleteBotSecret(botSecretKey(botId, name));
    await this.record({ kind: 'secret', botId, status: 'removed', resource: name });
  }

  /**
   * The value, or null. Released only when the bot exists, its `credentials`
   * list holds exactly this name with exactly this origin, and the stored
   * entry was saved for the same bot and origin. Settings are writable by
   * the page, so the stored binding is what decides: adding a credential
   * line for another address to a bot releases nothing.
   */
  async resolve(botId: string, name: string, origin: string, settings: Settings): Promise<string | null> {
    const destination = httpsOrigin(origin);
    const refuse = async (reason: Refusal): Promise<null> => {
      await this.record({
        kind: 'secret',
        ...(ID_PATTERN.test(botId) ? { botId } : {}),
        status: 'refused',
        resource: `${ID_PATTERN.test(name) ? name : 'unnamed'} for ${destination ?? 'an address that is not https'}`,
        detail: reason,
      });
      return null;
    };
    if (!ID_PATTERN.test(botId) || !ID_PATTERN.test(name) || destination === null) return refuse('invalid-request');
    const bot = findBot(settings, botId);
    if (bot === undefined) return refuse('unknown-bot');
    const listed = bot.credentials.some((ref) => ref.name === name && httpsOrigin(ref.origin) === destination);
    if (!listed) return refuse('not-listed');
    let value: string | null;
    try {
      value = await this.vault.getBotSecret(botSecretKey(botId, name), botSecretBinding(botId, destination));
    } catch {
      return refuse('vault-error');
    }
    if (value === null) return refuse('not-stored-for-origin');
    await this.record({ kind: 'secret', botId, status: 'released', resource: `${name} for ${destination}` });
    return value;
  }

  private async record(entry: AuditInput): Promise<void> {
    // A record that cannot be written does not turn a refusal into a release, or the other way round.
    await this.options.audit?.append(entry).catch(() => undefined);
  }
}

/** The origin of an https URL, or null. A secret is never bound to, or released for, anything else. */
function httpsOrigin(input: string): string | null {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.origin : null;
  } catch {
    return null;
  }
}
