import { join } from 'node:path';
import type { IntegrationId } from '../shared/ipc';
import { INTEGRATION_ORIGINS, integrationBinding, integrationSecretKey, isIntegrationKey } from './secretBinding';
import { quarantineFile, readFileIfExists, writeFileAtomic } from './settingsStore';

export interface Cipher {
  isAvailable(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }>;
}

export class VaultUnavailableError extends Error {
  constructor() {
    super(
      'Secure storage is not available on this system, so the secret was not saved. ' +
        'Waivebot never stores secrets unencrypted.',
    );
    this.name = 'VaultUnavailableError';
  }
}

/**
 * Per-bot secrets live in the same vault file under their own namespace. The
 * prefix contains a colon, which the id alphabet of providers, bots and the
 * keys a page can name does not allow, and it differs from the integration
 * prefix, so a bot secret can never collide with a provider key or an
 * integration key. Only the four bot-secret methods below read or write
 * these entries; the provider-secret methods refuse them.
 */
export const BOT_SECRET_KEY_PREFIX = 'botsecret:';

export function isBotSecretKey(key: string): boolean {
  return key.startsWith(BOT_SECRET_KEY_PREFIX);
}

/**
 * Further namespaces, each for one kind of owner: a mailbox's credential
 * (`mailbox:<mailboxId>`), a connector's credential for one bot
 * (`connector:<connectorId>:<botId>`) and the secret of the owner's own app
 * registration for sign-in (`oauthclient:<provider>`), the key of a search
 * provider (`search:<id>`) or of an add-on server (`mcp:<id>`), and the
 * secret that signs a routine's webhook (`webhook:<routineId>`). Phase 3 adds the key of a speech service
 * (`voice:stt`, `voice:tts`), the tokens of a model sign-in (`signin:<route>`), the tokens of an add-on
 * server the owner signed in to (`mcpoauth:<serverId>`), the relay's device key, pairing keys and licence
 * (`relay:<name>`) and the client secret of a connector's own sign-in registration
 * (`connectoroauth:<connectorId>`), and what a password mailbox signs in to its calendar and contacts
 * with (`maildav:<mailboxId>`). Like the two above,
 * each prefix ends in a colon that no id can contain, each entry is stored
 * with the destination it was saved for, and only the scoped-secret methods
 * below read or write them.
 */
export const SCOPED_NAMESPACES = ['mailbox', 'connector', 'oauthclient', 'search', 'mcp', 'webhook', 'voice', 'signin', 'mcpoauth', 'relay', 'connectoroauth', 'maildav'] as const;
export type ScopedNamespace = (typeof SCOPED_NAMESPACES)[number];

/**
 * What follows the prefix, per namespace: one id for a mailbox and for a
 * sign-in provider, exactly `<connectorId>:<botId>` for a connector. Never
 * empty, and never anything that could read as another entry's name.
 */
const ONE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TWO_IDS = /^[a-z0-9][a-z0-9-]{0,62}:[a-z0-9][a-z0-9-]{0,62}$/;
/** A routine's id, as the host mints it. It may hold colons; the namespace prefix is still the first thing in the key. */
const ROUTINE_ID = /^[a-zA-Z0-9_.:-]{1,96}$/;
/** The two halves of voice, and the sign-in routes that exist. Fixed words: nothing else can be a key here. */
const VOICE_ID = /^(stt|tts)$/;
const SIGNIN_ROUTE = /^(chatgpt)$/;
const SCOPED_KEY_TAIL: Record<ScopedNamespace, RegExp> = {
  mailbox: ONE_ID,
  connector: TWO_IDS,
  oauthclient: ONE_ID,
  search: ONE_ID,
  mcp: ONE_ID,
  webhook: ROUTINE_ID,
  voice: VOICE_ID,
  signin: SIGNIN_ROUTE,
  mcpoauth: ONE_ID,
  relay: ONE_ID,
  connectoroauth: ONE_ID,
  maildav: ONE_ID,
};

export function scopedSecretKey(ns: ScopedNamespace, key: string): string {
  return `${ns}:${key}`;
}

export function isScopedSecretKey(key: string): boolean {
  return SCOPED_NAMESPACES.some((ns) => key.startsWith(`${ns}:`));
}

/** Keys the provider-secret methods never touch. */
function isReservedKey(key: string): boolean {
  return isIntegrationKey(key) || isBotSecretKey(key) || isScopedSecretKey(key);
}

const INTEGRATION_KEYS: ReadonlySet<string> = new Set((Object.keys(INTEGRATION_ORIGINS) as IntegrationId[]).map(integrationSecretKey));

/** How many values `releasedValues` remembers. */
const MAX_RELEASED = 500;

/** A stored secret: base64 ciphertext plus the destination it was saved for. */
interface VaultEntry {
  data: string;
  /**
   * Opaque description of where the secret may be sent (see secretBinding.ts).
   * Absent only on entries written before bindings existed.
   */
  boundTo?: string;
}

/** One secret on its way into a backup, or out of one. In memory only. */
export interface PortableSecret {
  key: string;
  value: string;
  boundTo?: string;
}

/**
 * Encrypted secret store. Values only ever leave through getSecret, which the
 * main process calls on behalf of the agent host; nothing here is exposed to
 * the renderer.
 */
export class Vault {
  private readonly file: string;
  /** Null until first use. */
  private entries: Map<string, VaultEntry> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Plain values this process has handled since it started. Memory only; never written anywhere. */
  private readonly released = new Set<string>();

  constructor(
    dir: string,
    private readonly cipher: Cipher,
  ) {
    this.file = join(dir, 'vault.json');
  }

  available(): Promise<boolean> {
    return this.cipher.isAvailable().catch(() => false);
  }

  /**
   * Every secret value saved or handed out since the app started, so the
   * audit log can replace any of them, by exact match, before it writes an
   * entry. Held in memory only.
   */
  releasedValues(): readonly string[] {
    return [...this.released];
  }

  /**
   * Adds a value to the released set. For secrets stored as one entry with
   * several parts (a mailbox's tokens, a connector's key and passwords): the
   * entry as a whole is remembered by the vault itself, and its owner names
   * each part here, because it is the parts that could turn up in a log line.
   */
  noteReleased(value: string): void {
    this.remember(value);
  }

  private remember(value: string): void {
    if (value === '') return;
    if (this.released.size >= MAX_RELEASED && !this.released.has(value)) {
      const oldest = this.released.values().next();
      if (oldest.done !== true) this.released.delete(oldest.value);
    }
    this.released.add(value);
  }

  /**
   * `boundTo` names the only destination the secret may later be released
   * for. Without it the secret is stored but `getSecret(key, binding)` never
   * returns it.
   */
  setSecret(key: string, value: string, boundTo?: string): Promise<void> {
    // The provider path must not be able to write (and so replace) an integration's or a bot's secret.
    if (isReservedKey(key)) return Promise.reject(new Error('This key name is reserved.'));
    return this.write(key, value, boundTo);
  }

  private write(key: string, value: string, boundTo?: string): Promise<void> {
    return this.enqueue(async () => {
      // Checked before anything is read or written: while encryption is locked or missing, a save
      // changes nothing on disk, so it can never replace stored secrets with blanks.
      if (!(await this.available())) throw new VaultUnavailableError();
      const entries = await this.read();
      // Only this entry is encrypted. The others are carried over as the ciphertext they already
      // are, so an entry that cannot be decrypted right now is written back unchanged.
      const encrypted = await this.cipher.encrypt(value);
      this.remember(value);
      const previous = entries.get(key);
      const entry: VaultEntry = { data: encrypted.toString('base64') };
      if (boundTo !== undefined) entry.boundTo = boundTo;
      entries.set(key, entry);
      try {
        await this.persist(entries);
      } catch (err) {
        // Keep memory in step with disk so a failed save is not reported as stored.
        if (previous === undefined) entries.delete(key);
        else entries.set(key, previous);
        throw err;
      }
    });
  }

  /**
   * With `boundTo`, the secret is only returned when it was saved for exactly
   * that destination; a secret saved for another endpoint reads as absent.
   */
  getSecret(key: string, boundTo?: string): Promise<string | null> {
    // Integration secrets leave only through getIntegrationSecret, bot secrets only through getBotSecret.
    if (isReservedKey(key)) return Promise.resolve(null);
    return this.readSecret(key, boundTo);
  }

  private readSecret(key: string, boundTo?: string): Promise<string | null> {
    return this.enqueue(async () => {
      const entries = await this.read();
      const stored = entries.get(key);
      if (stored === undefined) return null;
      if (boundTo !== undefined && stored.boundTo !== boundTo) return null;
      const { value, shouldReEncrypt } = await this.cipher.decrypt(Buffer.from(stored.data, 'base64'));
      this.remember(value);
      if (shouldReEncrypt) {
        // The OS rotated its key. Upgrading is opportunistic: the old
        // ciphertext still decrypts, so a failure here must not fail the read.
        try {
          const upgraded = (await this.cipher.encrypt(value)).toString('base64');
          entries.set(key, { ...stored, data: upgraded });
          await this.persist(entries);
        } catch (err) {
          entries.set(key, stored);
          console.warn('[vault] could not re-encrypt a secret after key rotation', errorName(err));
        }
      }
      return value;
    });
  }

  /** With `boundTo`, true only when the stored secret would be released for that destination. */
  hasSecret(key: string, boundTo?: string): Promise<boolean> {
    if (isReservedKey(key)) return Promise.resolve(false);
    return this.has(key, boundTo);
  }

  private has(key: string, boundTo?: string): Promise<boolean> {
    return this.enqueue(async () => {
      const stored = (await this.read()).get(key);
      return stored !== undefined && (boundTo === undefined || stored.boundTo === boundTo);
    });
  }

  /**
   * Gives entries from before bindings existed the destination `bindingFor`
   * reports for their key. Call once at startup, before any window can change
   * settings: at that point the settings on disk are the user's own.
   */
  bindUnbound(bindingFor: (key: string) => string | null): Promise<void> {
    return this.enqueue(async () => {
      const entries = await this.read();
      const updated = new Map(entries);
      let changed = false;
      for (const [key, entry] of entries) {
        if (entry.boundTo !== undefined || isReservedKey(key)) continue;
        const boundTo = bindingFor(key);
        if (boundTo === null) continue;
        updated.set(key, { ...entry, boundTo });
        changed = true;
      }
      if (!changed) return;
      await this.persist(updated);
      this.entries = updated;
    });
  }

  deleteSecret(key: string): Promise<void> {
    if (isReservedKey(key)) return Promise.resolve();
    return this.remove(key);
  }

  /**
   * Bot secrets (see botSecrets.ts, which is the only caller). The key must
   * be in the bot namespace and the binding must name a destination; an
   * entry is released only for exactly the binding it was saved with.
   */
  setBotSecret(key: string, value: string, boundTo: string): Promise<void> {
    if (!isBotSecretKey(key) || boundTo === '') return Promise.reject(new Error('This key name is not a bot secret.'));
    return this.write(key, value, boundTo);
  }

  /** Null unless the entry was saved through setBotSecret with the same binding. */
  getBotSecret(key: string, boundTo: string): Promise<string | null> {
    if (!isBotSecretKey(key) || boundTo === '') return Promise.resolve(null);
    return this.readSecret(key, boundTo);
  }

  /** Without `boundTo`: whether anything is stored under the key, for any destination. */
  hasBotSecret(key: string, boundTo?: string): Promise<boolean> {
    if (!isBotSecretKey(key)) return Promise.resolve(false);
    return this.has(key, boundTo);
  }

  deleteBotSecret(key: string): Promise<void> {
    if (!isBotSecretKey(key)) return Promise.resolve();
    return this.remove(key);
  }

  /** Names only, never values: used to clear out the secrets of a bot that no longer exists. */
  botSecretKeys(): Promise<string[]> {
    return this.enqueue(async () => [...(await this.read()).keys()].filter(isBotSecretKey));
  }

  /**
   * Scoped secrets: mailbox credentials, connector credentials and sign-in
   * client secrets. `key` is the part after the namespace. A value is stored
   * with the destination it may be used for and is returned only for exactly
   * that binding, so repointing a mailbox or a connector in settings (which
   * the page can write) yields nothing instead of the secret.
   */
  setScopedSecret(ns: ScopedNamespace, key: string, value: string, binding: string): Promise<void> {
    if (!isScopedTail(ns, key) || binding === '') return Promise.reject(new Error('This is not a valid name for a stored secret.'));
    return this.write(scopedSecretKey(ns, key), value, binding);
  }

  /** Null unless the entry was saved through setScopedSecret in the same namespace with the same binding. */
  getScopedSecret(ns: ScopedNamespace, key: string, binding: string): Promise<string | null> {
    if (!isScopedTail(ns, key) || binding === '') return Promise.resolve(null);
    return this.readSecret(scopedSecretKey(ns, key), binding);
  }

  /** Without `binding`: whether anything is stored under the key, for any destination. */
  hasScopedSecret(ns: ScopedNamespace, key: string, binding?: string): Promise<boolean> {
    if (!isScopedTail(ns, key)) return Promise.resolve(false);
    return this.has(scopedSecretKey(ns, key), binding);
  }

  deleteScopedSecret(ns: ScopedNamespace, key: string): Promise<void> {
    if (!isScopedTail(ns, key)) return Promise.resolve();
    return this.remove(scopedSecretKey(ns, key));
  }

  /** The keys of one namespace, without the prefix. Names only, never values: used to clear out what belongs to something deleted. */
  scopedSecretKeys(ns: ScopedNamespace): Promise<string[]> {
    const prefix = `${ns}:`;
    return this.enqueue(async () => [...(await this.read()).keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)));
  }

  /**
   * Integration secrets (see secretBinding.ts). Each is stored under a
   * reserved key with a fixed binding, and these four methods are the only
   * way in or out: the provider-secret methods above refuse reserved keys.
   */
  setIntegrationSecret(id: IntegrationId, value: string): Promise<void> {
    return this.write(integrationSecretKey(id), value, integrationBinding(id));
  }

  /** Null unless the entry was saved through setIntegrationSecret for the same integration. */
  getIntegrationSecret(id: IntegrationId): Promise<string | null> {
    return this.readSecret(integrationSecretKey(id), integrationBinding(id));
  }

  hasIntegrationSecret(id: IntegrationId): Promise<boolean> {
    return this.has(integrationSecretKey(id), integrationBinding(id));
  }

  deleteIntegrationSecret(id: IntegrationId): Promise<void> {
    return this.remove(integrationSecretKey(id));
  }

  /**
   * For a backup (src/main/backup/), and nothing else: every stored secret with the destination it is bound to,
   * one at a time, so that no more than one is in the caller's hands at once. `each` writes it into the locked
   * file. Entries whose key `skip` names are passed over. Returns the keys of entries that could not be decrypted:
   * names only. A value handed out here counts as released, like any other.
   */
  async exportEach(each: (secret: PortableSecret) => Promise<void>, skip: (key: string) => boolean): Promise<string[]> {
    const keys = await this.enqueue(async () => [...(await this.read()).keys()]);
    const unreadable: string[] = [];
    for (const key of keys) {
      if (skip(key)) continue;
      const secret = await this.enqueue(async (): Promise<PortableSecret | null | undefined> => {
        const stored = (await this.read()).get(key);
        // Deleted meanwhile: it is not in the backup, and nothing is missing.
        if (stored === undefined) return undefined;
        try {
          const { value } = await this.cipher.decrypt(Buffer.from(stored.data, 'base64'));
          this.remember(value);
          return { key, value, ...(stored.boundTo !== undefined ? { boundTo: stored.boundTo } : {}) };
        } catch {
          return null;
        }
      });
      if (secret === null) unreadable.push(key);
      else if (secret !== undefined) await each(secret);
    }
    return unreadable;
  }

  /**
   * For a restore, and nothing else: fills an EMPTY vault with secrets that came out of a backup, locked with this
   * PC's own cipher, in one write. Throws VaultUnavailableError when this PC cannot keep secrets, and refuses to
   * touch a vault that holds anything. Keys the app does not make are left out; returns how many were stored.
   */
  importAll(secrets: readonly PortableSecret[]): Promise<number> {
    return this.enqueue(async () => {
      if (!(await this.available())) throw new VaultUnavailableError();
      if ((await this.read()).size > 0) throw new Error('Only an empty vault can be filled from a backup.');
      const entries = new Map<string, VaultEntry>();
      for (const { key, value, boundTo } of secrets) {
        this.remember(value);
        if (value === '' || !isKnownKey(key)) continue;
        entries.set(key, { data: (await this.cipher.encrypt(value)).toString('base64'), ...(boundTo !== undefined ? { boundTo } : {}) });
      }
      await this.persist(entries);
      this.entries = entries;
      return entries.size;
    });
  }

  private remove(key: string): Promise<void> {
    return this.enqueue(async () => {
      const entries = await this.read();
      const previous = entries.get(key);
      if (previous === undefined) return;
      entries.delete(key);
      try {
        await this.persist(entries);
      } catch (err) {
        entries.set(key, previous);
        throw err;
      }
    });
  }

  private async read(): Promise<Map<string, VaultEntry>> {
    if (this.entries !== null) return this.entries;
    const entries = new Map<string, VaultEntry>();
    const raw = await readFileIfExists(this.file);
    if (raw !== null) {
      let ok = false;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          ok = true;
          for (const [key, value] of Object.entries(parsed)) {
            const entry = parseEntry(value);
            if (entry !== null) entries.set(key, entry);
            else ok = false;
          }
        }
      } catch {
        /* not JSON */
      }
      if (!ok) {
        entries.clear();
        await quarantineFile(this.file);
      }
    }
    this.entries = entries;
    return entries;
  }

  private persist(entries: Map<string, VaultEntry>): Promise<void> {
    return writeFileAtomic(this.file, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function isScopedTail(ns: ScopedNamespace, key: string): boolean {
  return SCOPED_NAMESPACES.includes(ns) && SCOPED_KEY_TAIL[ns].test(key);
}

/** Whether a key is one this app makes: a provider's bare id, or one of the namespaces with a fitting rest. */
function isKnownKey(key: string): boolean {
  if (isBotSecretKey(key)) return TWO_IDS.test(key.slice(BOT_SECRET_KEY_PREFIX.length));
  if (isIntegrationKey(key)) return INTEGRATION_KEYS.has(key);
  const ns = SCOPED_NAMESPACES.find((name) => key.startsWith(`${name}:`));
  return ns !== undefined ? SCOPED_KEY_TAIL[ns].test(key.slice(ns.length + 1)) : ONE_ID.test(key);
}

/** A bare string is the format from before bindings existed. */
function parseEntry(value: unknown): VaultEntry | null {
  if (typeof value === 'string') return { data: value };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { data, boundTo } = value as { data?: unknown; boundTo?: unknown };
  if (typeof data !== 'string') return null;
  if (boundTo === undefined) return { data };
  return typeof boundTo === 'string' ? { data, boundTo } : null;
}

/** Error objects from a cipher could in principle echo their input, so only the name is logged. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
