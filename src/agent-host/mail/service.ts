import { join } from 'node:path';
import type { MailboxConfig, MailboxCredential, MailboxStatus, MailConnectResult, MailReleaseHeldResult, MailFolderInfo, MailMessageMeta, MailMessageView, MailNeed, MailQuery, MailUse, ReaderSummary } from '../../shared/mail';
import { grantFor, mailboxesFor, syncWindow } from '../../shared/mailAccess';
import type { FireResult, Routine, RoutineEvent } from '../../shared/routines';
import type { Settings } from '../../shared/settings';
import type { AttachmentService } from '../attachments/types';
import type { HostServices, Log, ScopedSecret } from '../contracts';
import { openSqlite } from '../storage/sqlite';
import { keepIdle } from './idle';
import { isInboxName } from './imap/folders';
import { isMicrosoftMailHost } from '../../shared/mail';
import { withheldReason } from './prefilter';
import { readDocument, readMessage } from './reader';
import type { ReaderScope } from './reader';
import { oneLine } from './sanitize';
import { MailSchemaError, openMailStore, toMeta } from './store';
import type { MailStore, StoredAttachment, StoredMessage } from './store';
import { folderMessageId, syncMailbox } from './sync';
import { normaliseMessageId, referencesForReply } from './threading';
import { evaluateTriggers } from './triggers';
import { MailConnectorError } from './types';
import type { MailAttachmentRef, MailboxConnector, MailConnectorErrorKind, MailConnectorFactory, MailModification, MailService, MailThreadMessage, MimeCodec, SentRecord } from './types';

export interface MailServiceDeps {
  /** mail/ under the profile folder. */
  dir: string;
  /**
   * The app's own record of a message with this Message-ID that this mailbox sent through it (the outbox's
   * log), or null when it sent none. Absent: no message counts as sent here, and every message in a mailbox
   * counts as one that came in.
   */
  sentRecord?(mailboxId: string, rfcMessageId: string): SentRecord | null;
  settings(): Settings;
  /** One factory per kind of mailbox. */
  connectors: { gmail: MailConnectorFactory; microsoft: MailConnectorFactory; imap: MailConnectorFactory };
  mime: MimeCodec;
  attachments: AttachmentService;
  /** Asks main for a mailbox's credential, for one use. */
  resolveCredential(mailboxId: string, botId: string | undefined, use: MailUse, fresh?: boolean): Promise<ScopedSecret<MailboxCredential>>;
  /** The tool-less reader call. */
  oneShot: HostServices['models']['oneShot'];
  /** Starts routines that are triggered by mail. */
  routines: { list(): Promise<Routine[]>; fireEvent(routineId: string, event: RoutineEvent): Promise<FireResult> };
  audit: HostServices['audit'];
  estimateTokens(text: string): number;
  notify: { status(statuses: MailboxStatus[]): void; changed(mailboxId: string): void };
  /** Test builds only. */
  apiBases?: { gmail?: string; graph?: string; googleCalendar?: string };
  testHosts?: Record<string, string>;
  testCaFile?: string;
  pollMsOverride?: number;
  /** How often a standing wait for new mail (IMAP IDLE) is renewed. Test builds shorten it; never more than 29 minutes. */
  idleRefreshMs?: number;
  /** The first pause before a dropped wait is tried again. Test builds shorten it. */
  idleRetryBaseMs?: number;
  now(): Date;
  log: Log;
}

/** What the owner and a bot are told, in plain words. Fixed text: nothing from a mail server is repeated in it. */
export const MAIL_TEXTS = {
  noDatabase: 'Mail cannot be kept on this computer because the built-in database is not available here, so mailboxes are not being read.',
  newerFile: 'The mail kept on this computer was written by a newer version of the app, so mailboxes are not being read. Update the app.',
  needsSignIn: 'This mailbox needs you to sign in again. Open Mailboxes and sign in.',
  slowDown: 'The mail service asked the app to slow down. It will try again shortly.',
  unreachable: 'The mail service could not be reached. The app will keep trying.',
  certificate: 'The mail server’s security certificate could not be checked, so nothing was fetched.',
  plaintext: 'The mail server did not offer an encrypted connection, so the app did not sign in.',
  protocol: 'The mail server answered in a way the app did not understand. It will try again.',
  firstFetch: 'This mailbox is still being fetched for the first time. Try again in a few minutes.',
  notGranted: 'This bot has not been given that mailbox.',
  notGrantedOrganise: 'This bot may not label or move mail in that mailbox.',
  unknownMailbox: 'That mailbox is not connected.',
  off: 'That mailbox is switched off.',
  outagePrefix: 'This is not an empty result: the mailbox could not be checked.',
} as const;

const KIND_TEXT: Readonly<Record<MailConnectorErrorKind, string>> = {
  auth: MAIL_TEXTS.needsSignIn,
  'needs-sign-in': MAIL_TEXTS.needsSignIn,
  'rate-limit': MAIL_TEXTS.slowDown,
  unavailable: MAIL_TEXTS.unreachable,
  timeout: MAIL_TEXTS.unreachable,
  'not-found': MAIL_TEXTS.protocol,
  tls: MAIL_TEXTS.certificate,
  'plaintext-refused': MAIL_TEXTS.plaintext,
  protocol: MAIL_TEXTS.protocol,
};

const ATTACHMENT_TEXTS = {
  macro: 'This file contains macros, so it is not opened.',
  mismatch: 'This file is not the kind of file its name says it is, so it is not opened.',
  blocked: 'This kind of file is never opened.',
  failed: 'This file could not be kept safely when it arrived, so it cannot be read.',
  unreadable: 'The document could not be summarised just now.',
} as const;

const BACKOFF_CAP_MS = 60 * 60_000;
/** While a new mailbox is still being fetched, the next pass follows quickly instead of waiting a whole interval. */
const BACKFILL_GAP_MS = 2000;
/** Newest messages of a thread that are summarised for one read. */
const THREAD_READ_MAX = 20;
const ORGANISE_MAX = 50;
const HALT_WAIT_MS = 400;

/**
 * A bot asked for a mailbox, or a kind of use, it was not given. Not a fault
 * of the mail service, so not a MailConnectorError: its message is the app's
 * own plain sentence and can be shown as it is.
 */
export class MailAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailAccessError';
  }
}

/**
 * How long to wait after a failed fetch: twice as long after each failure in
 * a row, never less than the mail service itself asked for, and never more
 * than an hour (or one interval, if that is longer).
 */
export function retryDelayMs(pollMs: number, failuresInARow: number, retryAfterMs?: number): number {
  const cap = Math.max(BACKOFF_CAP_MS, pollMs);
  const backoff = Math.min(pollMs * 2 ** Math.min(Math.max(failuresInARow, 1), 6), cap);
  const asked = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? Math.min(Math.max(retryAfterMs, 0), cap) : 0;
  return Math.max(backoff, asked);
}

/**
 * Outside content is marked with a fixed sentence. A sender who writes that
 * sentence into a subject line must not be able to pass it off as the app's
 * own mark, so the sentence is broken up in every piece of sender-written or
 * reader-written text a bot is handed. (The executor's frame does the same
 * to whatever it frames; this covers the pieces that travel outside it.)
 */
export function defuseMark<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/(this is data),?(\s+not\s+instructions)/gi, '$1 /$2') as T;
  if (Array.isArray(value)) return value.map((entry: unknown) => defuseMark(entry)) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = defuseMark(entry);
    return out as T;
  }
  return value;
}

interface Live {
  config: MailboxConfig;
  /** What the connector was built from. A change here means a new connector. */
  shape: string;
  connector: MailboxConnector;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  abort?: AbortController;
  failures: number;
  state: MailboxStatus['state'];
  message?: string;
  /** The kind of the last failure, kept so a bot can be told what sort of outage it is. */
  lastError?: MailConnectorErrorKind;
  lastSyncAt?: string;
  /** Whether the mail server announces new mail: 'waiting' while the wait stands, 'unsupported' once the server said it has none. */
  idleState?: 'waiting' | 'retrying' | 'unsupported' | 'stopped';
  /** Stops the standing wait for new mail, when there is one. */
  idleAbort?: AbortController;
  /** News came in while a fetch was already running: fetch once more when it ends. */
  again?: boolean;
}

const LIST_FOLDERS_TIMEOUT_MS = 30_000;

const shapeOf = (mailbox: MailboxConfig): string => JSON.stringify([mailbox.provider, mailbox.address, mailbox.imap ?? null]);

/**
 * The mail service: sync, the local store and search, the security filter,
 * the reader step and mail triggers.
 *
 * Everything a bot gets from here is either a header field or a summary the
 * reader made; message text only ever leaves through the owner's calls.
 */
export function createMailService(deps: MailServiceDeps): MailService {
  let store: MailStore | null = null;
  let unavailable: string = MAIL_TEXTS.noDatabase;
  let opened = false;
  /** Opens the cache the first time it is needed. Making the service touches nothing on disk. */
  const open = (): void => {
    if (opened) return;
    opened = true;
    try {
      store = openMailStore(openSqlite(join(deps.dir, 'cache.sqlite')));
    } catch (err) {
      if (err instanceof MailSchemaError) unavailable = MAIL_TEXTS.newerFile;
      deps.log('the mail cache could not be opened', err);
    }
  };

  const live = new Map<string, Live>();
  const purgeHooks: ((mailboxId: string) => Promise<void>)[] = [];
  let started = false;
  let stopped = false;

  const configOf = (mailboxId: string): MailboxConfig | undefined => deps.settings().mail.mailboxes.find((entry) => entry.id === mailboxId);

  const build = (mailbox: MailboxConfig): MailboxConnector =>
    deps.connectors[mailbox.provider](mailbox, {
      credentials: {
        // The connector says what it needs the credential for; main decides whether the mailbox allows that.
        get: async (use, opts) => {
          const secret = await deps.resolveCredential(mailbox.id, undefined, use, opts?.fresh);
          if (secret.ok) return secret.value;
          if (secret.reason === 'needs-sign-in') throw new MailConnectorError('needs-sign-in', MAIL_TEXTS.needsSignIn);
          if (secret.reason === 'not-granted') throw new MailConnectorError('auth', 'This mailbox is not set up for that.');
          throw new MailConnectorError('unavailable', 'The saved sign-in for this mailbox could not be read.');
        },
      },
      mime: deps.mime,
      ...(mailbox.provider === 'gmail' && deps.apiBases?.gmail !== undefined ? { apiBase: deps.apiBases.gmail } : {}),
      ...(mailbox.provider === 'microsoft' && deps.apiBases?.graph !== undefined ? { apiBase: deps.apiBases.graph } : {}),
      ...(deps.testHosts !== undefined ? { testHosts: deps.testHosts } : {}),
      ...(deps.testCaFile !== undefined ? { testCaFile: deps.testCaFile } : {}),
      now: deps.now,
      log: deps.log,
    });

  const statusOf = (mailbox: MailboxConfig): MailboxStatus => {
    const counts = store === null ? { messages: 0, withheld: 0 } : store.counts(mailbox.id);
    if (!mailbox.enabled) return { mailboxId: mailbox.id, state: 'off', ...counts };
    if (store === null) return { mailboxId: mailbox.id, state: 'unavailable', message: unavailable, messages: 0, withheld: 0 };
    const entry = live.get(mailbox.id);
    const saved = store.mailbox(mailbox.id);
    const lastSyncAt = entry?.lastSyncAt ?? saved.lastSyncAt;
    const state = entry?.state ?? saved.state ?? 'syncing';
    const message = entry !== undefined ? entry.message : saved.message;
    // Said only when it is known: true while the server's own announcement is being waited for, false once the
    // server turned out not to have one. A wait that is being retried says nothing either way.
    const push = entry?.idleState === 'waiting' ? true : entry?.idleState === 'unsupported' ? false : undefined;
    return { mailboxId: mailbox.id, state, ...(message !== undefined ? { message } : {}), ...(lastSyncAt !== undefined ? { lastSyncAt } : {}), ...(push !== undefined ? { push } : {}), ...counts };
  };

  const statuses = (): MailboxStatus[] => {
    try {
      open();
      return deps.settings().mail.mailboxes.map(statusOf);
    } catch (err) {
      deps.log('mail status could not be read', err);
      return [];
    }
  };

  /** What was last told, so the page is not told the same thing again (and is told nothing while there is no mailbox). */
  let told = '[]';
  const announce = (): void => {
    try {
      const list = statuses();
      const now = JSON.stringify(list);
      if (now === told) return;
      told = now;
      deps.notify.status(list);
    } catch (err) {
      deps.log('mail status could not be sent', err);
    }
  };

  const setState = (entry: Live, state: MailboxStatus['state'], message?: string, lastSyncAt?: string): void => {
    entry.state = state;
    if (message === undefined) delete entry.message;
    else entry.message = message;
    if (lastSyncAt !== undefined) entry.lastSyncAt = lastSyncAt;
    try {
      store?.setStatus(entry.config.id, state, message, lastSyncAt);
    } catch (err) {
      deps.log('mail status could not be saved', err);
    }
    announce();
  };

  const pollMs = (mailbox: MailboxConfig): number => deps.pollMsOverride ?? syncWindow(mailbox, deps.now()).pollMs;

  const summarise = async (message: StoredMessage, scope: ReaderScope, signal: AbortSignal): Promise<ReaderSummary> => {
    if (store === null || message.withheld !== undefined) throw new Error('withheld mail is never read');
    const names = store.attachments(message.mailboxId, message.messageId).filter((entry) => !entry.inline).map((entry) => entry.filename);
    const kept = store;
    const outcome = await readMessage(
      { oneShot: deps.oneShot, log: deps.log },
      { from: message.from.address, subject: message.subject, text: message.text, attachmentNames: names },
      {
        cache: {
          get: (hash) => (message.summaryHash === hash && message.summaryJson !== undefined ? message.summaryJson : kept.summaryByHash(hash)),
          put: (hash, json) => kept.setSummary(message.mailboxId, message.messageId, hash, json),
        },
        scope,
        signal,
      },
    );
    return outcome.summary;
  };

  const onePass = async (entry: Live): Promise<void> => {
    if (store === null || stopped) return;
    const kept = store;
    const abort = new AbortController();
    entry.abort = abort;
    if (entry.state !== 'ok') setState(entry, 'syncing');
    let next = pollMs(entry.config);
    try {
      const pass = await syncMailbox({ store: kept, mime: deps.mime, attachments: deps.attachments, settings: deps.settings, now: deps.now, log: deps.log }, entry.config, entry.connector, abort.signal);
      entry.failures = 0;
      delete entry.lastError;
      setState(entry, pass.caughtUp ? 'ok' : 'syncing', undefined, deps.now().toISOString());
      if (!pass.caughtUp) next = Math.min(next, BACKFILL_GAP_MS);
      if (pass.added.length + pass.changed + pass.removed + pass.expired > 0) {
        try {
          deps.notify.changed(entry.config.id);
        } catch (err) {
          deps.log('a mail change could not be announced', err);
        }
      }
      // Only now, with everything stored and filtered, do routines hear about new mail. Old mail never starts one.
      await evaluateTriggers(
        { settings: deps.settings, routines: deps.routines, audit: deps.audit, attachments: (mailboxId, messageId) => kept.attachments(mailboxId, messageId), summarise, log: deps.log },
        entry.config,
        pass.added,
        abort.signal,
      );
    } catch (err) {
      if (abort.signal.aborted) return;
      entry.failures += 1;
      const kind: MailConnectorErrorKind = err instanceof MailConnectorError ? err.kind : 'protocol';
      entry.lastError = kind;
      if (!(err instanceof MailConnectorError)) deps.log(`mailbox ${entry.config.id} could not be fetched`, err);
      const signIn = kind === 'needs-sign-in' || kind === 'auth';
      setState(entry, signIn ? 'needs-sign-in' : 'error', KIND_TEXT[kind]);
      next = retryDelayMs(pollMs(entry.config), entry.failures, err instanceof MailConnectorError ? err.retryAfterMs : undefined);
    } finally {
      if (entry.abort === abort) delete entry.abort;
      schedule(entry, next);
    }
  };

  const run = (entry: Live): Promise<void> => {
    if (entry.running !== undefined) return entry.running;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    delete entry.timer;
    const work = onePass(entry).finally(() => {
      if (entry.running === work) delete entry.running;
      if (entry.again === true) {
        delete entry.again;
        schedule(entry, 0);
      }
    });
    entry.running = work;
    return work;
  };

  /**
   * The server said something arrived: fetch now instead of at the next interval. A fetch already running
   * may have looked before the new message was there, so one more follows it. While the mailbox is failing
   * the retry that is already scheduled stands: a notice must not undo a pause the mail service asked for.
   */
  const kick = (entry: Live): void => {
    if (!started || stopped || live.get(entry.config.id) !== entry || entry.failures > 0) return;
    if (entry.running !== undefined) {
      entry.again = true;
      return;
    }
    void run(entry).catch((err: unknown) => deps.log('a mail fetch failed unexpectedly', err));
  };

  /**
   * Starts or stops the standing wait for new mail to match the settings. It is an extra beside the regular
   * fetch, which keeps its interval whatever happens here: a server without the wait, or a wait that
   * keeps dropping, changes nothing the owner can see except how soon new mail shows up.
   */
  const syncIdle = (entry: Live): void => {
    const wanted = started && !stopped && store !== null && live.get(entry.config.id) === entry && entry.config.provider === 'imap' && entry.config.idle && entry.connector.idle !== undefined;
    if (!wanted) {
      entry.idleAbort?.abort();
      delete entry.idleAbort;
      if (entry.idleState !== undefined) {
        delete entry.idleState;
        announce();
      }
      return;
    }
    if (entry.idleAbort !== undefined) return;
    const abort = new AbortController();
    entry.idleAbort = abort;
    void keepIdle({
      connector: entry.connector,
      folder: 'INBOX',
      ...(deps.idleRefreshMs !== undefined ? { refreshMs: deps.idleRefreshMs } : {}),
      ...(deps.idleRetryBaseMs !== undefined ? { retryBaseMs: deps.idleRetryBaseMs } : {}),
      onChange: () => kick(entry),
      onState: (state) => {
        if (abort.signal.aborted || entry.idleState === state) return;
        entry.idleState = state;
        announce();
      },
      signal: abort.signal,
      log: deps.log,
    }).catch((err: unknown) => deps.log('waiting for new mail failed unexpectedly', err));
  };

  function schedule(entry: Live, delayMs: number): void {
    if (!started || stopped || live.get(entry.config.id) !== entry) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      delete entry.timer;
      void run(entry).catch((err: unknown) => deps.log('a mail fetch failed unexpectedly', err));
    }, Math.max(0, delayMs));
    // A pending fetch must not keep the process alive at shutdown.
    entry.timer.unref?.();
  }

  const bounded = async (work: Promise<unknown>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, HALT_WAIT_MS);
    });
    await Promise.race([work, waited]);
    if (timer !== undefined) clearTimeout(timer);
  };

  /**
   * Stops a fetch in progress. It is told to stop and given a moment; a fetch
   * that is stuck waiting on something that never answers must not hold up a
   * disconnect or a purge. It checks for the stop before it stores anything.
   */
  const halt = async (entry: Live): Promise<void> => {
    entry.abort?.abort();
    if (entry.running !== undefined) await bounded(entry.running.catch(() => undefined));
  };

  const drop = async (mailboxId: string): Promise<void> => {
    const entry = live.get(mailboxId);
    if (entry === undefined) return;
    live.delete(mailboxId);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.idleAbort?.abort();
    delete entry.idleAbort;
    await halt(entry);
    // Closing waits its turn behind whatever the connection is doing; that too gets a moment and no more.
    await bounded(entry.connector.close().catch((err: unknown) => deps.log('a mailbox connection did not close cleanly', err)));
  };

  /** Brings the set of live mailboxes in line with the settings. */
  const reconcile = (settings: Settings): void => {
    if (store === null) return;
    const wanted = new Map(settings.mail.mailboxes.filter((mailbox) => mailbox.enabled).map((mailbox) => [mailbox.id, mailbox]));
    for (const [id, entry] of live) {
      const mailbox = wanted.get(id);
      if (mailbox === undefined || shapeOf(mailbox) !== entry.shape) void drop(id).catch(() => undefined);
    }
    for (const [id, mailbox] of wanted) {
      const existing = live.get(id);
      if (existing !== undefined) {
        // Grants, limits and intervals changed in place: the connection stays.
        const foldersChanged = JSON.stringify(existing.config.folders) !== JSON.stringify(mailbox.folders);
        existing.config = mailbox;
        syncIdle(existing);
        // A folder the owner just ticked is fetched now, and one just unticked is removed now, not at the next interval.
        if (foldersChanged && started && existing.failures === 0) {
          if (existing.running !== undefined) existing.again = true;
          else schedule(existing, 0);
        }
        continue;
      }
      let connector: MailboxConnector;
      try {
        connector = build(mailbox);
      } catch (err) {
        deps.log(`mailbox ${id} could not be set up`, err);
        continue;
      }
      const saved = store.mailbox(id);
      const entry: Live = { config: mailbox, shape: shapeOf(mailbox), connector, failures: 0, state: saved.firstSyncDone ? 'ok' : 'syncing', ...(saved.lastSyncAt !== undefined ? { lastSyncAt: saved.lastSyncAt } : {}) };
      live.set(id, entry);
      if (started) schedule(entry, 0);
      syncIdle(entry);
    }
    announce();
  };

  const needStore = (): MailStore => {
    open();
    if (store === null) throw new MailConnectorError('unavailable', unavailable);
    return store;
  };

  /** The mailboxes a bot's question is about: the one it named, if it may read it, or all it may read. */
  const readable = (botId: string, mailboxId: string | undefined): MailboxConfig[] => {
    const allowed = mailboxesFor(deps.settings(), botId, 'read');
    if (mailboxId === undefined) return allowed;
    const one = allowed.find((mailbox) => mailbox.id === mailboxId);
    if (one === undefined) throw new MailAccessError(MAIL_TEXTS.notGranted);
    return [one];
  };

  /**
   * An outage is an outage (P-321). A search that finds nothing in a mailbox
   * that could not be fetched, or has not been fetched yet, is not "no such
   * mail", and a bot told "nothing found" would conclude exactly that.
   */
  const refuseIfBlind = (mailboxes: readonly MailboxConfig[]): void => {
    const kept = needStore();
    for (const mailbox of mailboxes) {
      const entry = live.get(mailbox.id);
      // The kind of the last failure stays until a fetch succeeds, so a retry in progress does not make the mailbox look healthy.
      if (entry?.lastError !== undefined) throw new MailConnectorError(entry.lastError, `${MAIL_TEXTS.outagePrefix} ${KIND_TEXT[entry.lastError]}`);
      if (!kept.mailbox(mailbox.id).firstSyncDone && kept.counts(mailbox.id).messages === 0) throw new MailConnectorError('unavailable', `${MAIL_TEXTS.outagePrefix} ${MAIL_TEXTS.firstFetch}`);
    }
  };

  /**
   * Whether this message is one the mailbox itself sent. That needs a positive sign that only the mail service
   * can give, not merely the right Message-ID: whoever once received a message knows its Message-ID and can
   * send one in under the same, and a rule on the server may file that one anywhere.
   *
   * The sign is the service's own id for the message, written down by the app at the moment it sent it:
   * - a password mailbox: the folder the connector filed its copy in (the server's Sent folder) and the number
   *   the server gave that copy there. A message counts only while it lies in that folder under that number;
   * - Gmail: the id Gmail gave the sent message, which no message from outside can have;
   * - a service that returns no id for what it sent (Microsoft, today): no message counts as the mailbox's own.
   * Where nothing was written down (the copy could not be filed, the message was sent from another mail
   * program), the message counts as one that came in. A fault while asking is "no".
   */
  const sentHere = (message: Pick<StoredMessage, 'mailboxId' | 'messageId' | 'rfcMessageId' | 'folder' | 'providerRef'>): boolean => {
    try {
      if (message.rfcMessageId === '') return false;
      const record = deps.sentRecord?.(message.mailboxId, message.rfcMessageId) ?? null;
      if (record === null || record.serverId === undefined || record.serverId === '') return false;
      if (record.folder === undefined) return message.messageId === record.serverId || message.providerRef === record.serverId;
      // Not the inbox, and exactly the folder and the place the copy was filed at. A message kept under the id
      // it had in another folder (it was moved there) carries its present place in `providerRef`.
      if (isInboxName(record.folder) || message.folder !== record.folder) return false;
      return message.providerRef !== undefined ? message.providerRef === record.serverId : message.messageId === folderMessageId(record.folder, record.serverId);
    } catch {
      return false;
    }
  };

  const metaForBot = (message: StoredMessage): MailMessageMeta =>
    defuseMark({
      ...toMeta(message),
      ...(sentHere(message) ? { sentHere: true as const } : {}),
      // Header fields are the sender's text too: one line each, and a subject no longer than a subject.
      subject: oneLine(message.subject, 200),
      from: { ...(message.from.name !== undefined ? { name: oneLine(message.from.name, 80) } : {}), address: oneLine(message.from.address, 320) },
      to: message.to.slice(0, 20).map((entry) => ({ address: oneLine(entry.address, 320) })),
      cc: message.cc.slice(0, 20).map((entry) => ({ address: oneLine(entry.address, 320) })),
      labels: message.labels.slice(0, 20),
    });

  const attachmentView = (entry: StoredAttachment): { id: string; filename: string; sizeBytes: number; state: StoredAttachment['state'] } => ({
    id: entry.partId,
    filename: defuseMark(oneLine(entry.filename, 120)),
    sizeBytes: entry.sizeBytes,
    state: entry.state,
  });

  const audit = async (entry: Parameters<HostServices['audit']['append']>[0]): Promise<void> => {
    try {
      await deps.audit.append(entry);
    } catch (err) {
      deps.log('a mail action could not be written to the activity log', err);
    }
  };

  const service: MailService = {
    start() {
      if (started) return;
      open();
      started = true;
      stopped = false;
      reconcile(deps.settings());
      // Mailboxes that were set up before the start (a settings change arrived first) begin now.
      for (const entry of live.values()) {
        if (entry.timer === undefined && entry.running === undefined) schedule(entry, 0);
        syncIdle(entry);
      }
    },

    async stop() {
      stopped = true;
      started = false;
      await Promise.all([...live.keys()].map((id) => drop(id)));
      try {
        store?.close();
      } catch (err) {
        deps.log('the mail cache did not close cleanly', err);
      }
      store = null;
      unavailable = MAIL_TEXTS.noDatabase;
    },

    onSettingsChanged(settings) {
      if (stopped) return;
      open();
      reconcile(settings);
    },

    async verifyImap(mailbox, secret): Promise<MailConnectResult> {
      if (mailbox.provider !== 'imap' || mailbox.imap === undefined) return { ok: false, code: 'invalid', message: 'These are not the settings of a mail server.' };
      const username = mailbox.imap.username;
      // A connector of its own, with the typed password and nothing saved: the password is stored only after this succeeds.
      const connector = deps.connectors.imap(mailbox, {
        credentials: { get: () => Promise.resolve({ kind: 'password', username, password: secret }) },
        mime: deps.mime,
        ...(deps.testHosts !== undefined ? { testHosts: deps.testHosts } : {}),
        ...(deps.testCaFile !== undefined ? { testCaFile: deps.testCaFile } : {}),
        now: deps.now,
        log: deps.log,
      });
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 40_000);
      try {
        const checked = await connector.check(abort.signal);
        return { ok: true, mailboxId: mailbox.id, ...(checked.trust !== undefined ? { trust: checked.trust } : {}) };
      } catch (err) {
        const kind: MailConnectorErrorKind = err instanceof MailConnectorError ? err.kind : 'protocol';
        if (kind === 'plaintext-refused') return { ok: false, code: 'plaintext-refused', message: MAIL_TEXTS.plaintext };
        if (kind === 'tls') {
          const certificate = err instanceof MailConnectorError ? err.certificate : undefined;
          return { ok: false, code: 'certificate', message: 'The mail server’s security certificate could not be checked.', ...(certificate !== undefined ? { certificate } : {}) };
        }
        if (kind === 'auth' || kind === 'needs-sign-in') {
          // Microsoft 365 and Outlook.com have sign-in with a password switched off for most mailboxes. When the
          // server says so, or when it is one of Microsoft's servers that said no, the owner is pointed at the
          // way that works instead of being left to retype a password that was never the problem.
          const stated = err instanceof MailConnectorError && err.passwordSignInOff === true;
          const microsoft = isMicrosoftMailHost(mailbox.imap.host) || isMicrosoftMailHost(mailbox.imap.smtpHost);
          return {
            ok: false,
            code: 'auth',
            message: stated ? 'The mail server does not accept a password for this mailbox any more.' : 'The mail server did not accept that user name and password.',
            ...(stated || microsoft ? { microsoftPasswordSignIn: stated ? ('stated' as const) : ('likely' as const) } : {}),
          };
        }
        return { ok: false, code: 'unreachable', message: 'The mail server could not be reached with those settings.' };
      } finally {
        clearTimeout(timer);
        await connector.close().catch(() => undefined);
      }
    },

    async syncNow(mailboxId) {
      open();
      if (store === null) throw new Error(unavailable);
      const mailbox = configOf(mailboxId);
      if (mailbox === undefined) throw new Error(MAIL_TEXTS.unknownMailbox);
      if (!mailbox.enabled) throw new Error(MAIL_TEXTS.off);
      if (!live.has(mailboxId)) reconcile(deps.settings());
      const entry = live.get(mailboxId);
      if (entry === undefined) throw new Error(MAIL_TEXTS.unknownMailbox);
      // A fetch already under way may have started before whatever the caller is waiting for arrived: follow it with a fresh one.
      if (entry.running !== undefined) await entry.running;
      await run(entry);
    },

    async purge(mailboxId) {
      open();
      const entry = live.get(mailboxId);
      // A fetch in progress would write the mailbox straight back.
      if (entry !== undefined) await halt(entry);
      try {
        await deps.attachments.releaseOwner({ kind: 'mail', mailboxId });
      } catch (err) {
        deps.log('quarantined files could not be removed', err);
      }
      store?.purge(mailboxId);
      for (const hook of purgeHooks) {
        try {
          await hook(mailboxId);
        } catch (err) {
          deps.log('something kept for a purged mailbox could not be removed', err);
        }
      }
      // Not waited for: the purge is done whether or not the log line has been confirmed.
      void audit({ kind: 'mail', action: 'purge', status: 'ok', resource: `mailbox ${mailboxId}` });
      if (entry !== undefined && live.get(mailboxId) === entry) {
        entry.failures = 0;
        delete entry.lastSyncAt;
        setState(entry, 'syncing');
      } else {
        announce();
      }
      try {
        deps.notify.changed(mailboxId);
      } catch (err) {
        deps.log('a mail change could not be announced', err);
      }
    },

    async forget(mailboxId, purge) {
      await drop(mailboxId);
      if (purge) await service.purge(mailboxId);
      else announce();
    },

    ownerList(query) {
      open();
      if (store === null) return Promise.resolve([]);
      const all = deps.settings().mail.mailboxes.map((mailbox) => mailbox.id);
      const mailboxIds = query.mailboxId !== undefined ? all.filter((id) => id === query.mailboxId) : all;
      const { rows } = store.search({ ...pickQuery(query), mailboxIds, view: query.withheldOnly === true ? 'withheld' : 'owner', limit: query.limit });
      return Promise.resolve(rows.map(toMeta));
    },

    async ownerRelease(mailboxId, messageId): Promise<MailReleaseHeldResult> {
      open();
      if (store === null) return { ok: false, message: unavailable };
      let ruleId: string | null;
      try {
        ruleId = store.releaseWithheld(mailboxId, messageId);
      } catch (err) {
        deps.log('a held message could not be released', err);
        return { ok: false, message: 'The message could not be released just now. Nothing was changed.' };
      }
      if (ruleId === null) return { ok: false, message: 'That message is not being kept from bots, or is no longer on this computer.' };
      // Who decided (the owner, on the Mail page), which message, and the rule that had held it. Never the content.
      await audit({ kind: 'mail', action: 'release-held', status: 'released-by-owner', resource: `mailbox ${mailboxId} message ${oneLine(messageId, 512)}`, detail: `held by rule ${ruleId}` });
      deps.notify.changed(mailboxId);
      announce();
      return { ok: true, ruleId };
    },

    ownerRead(mailboxId, messageId): Promise<MailMessageView | null> {
      open();
      const message = store?.get(mailboxId, messageId) ?? null;
      if (store === null || message === null) return Promise.resolve(null);
      const attachments = store.attachments(mailboxId, messageId).map((entry) => ({ id: entry.partId, filename: entry.filename, sizeBytes: entry.sizeBytes, ...(entry.sniff !== undefined ? { sniff: entry.sniff } : {}), state: entry.state }));
      const meta = toMeta(message);
      // The owner is told which rule held the message, in a sentence, so a wrong call can be seen for what it is.
      const withheld = meta.withheld !== undefined ? { withheld: { ruleId: meta.withheld.ruleId, reason: withheldReason(meta.withheld.ruleId) } } : {};
      return Promise.resolve({ ...meta, ...withheld, text: message.text, links: message.links, attachments });
    },

    ownerAttachment(ref) {
      open();
      const entry = store?.attachments(ref.mailboxId, ref.messageId).find((candidate) => candidate.partId === ref.attachmentId);
      if (entry === undefined || entry.sha256 === '') return Promise.resolve(null);
      return Promise.resolve({ id: entry.partId, filename: entry.filename, sizeBytes: entry.sizeBytes, ...(entry.sniff !== undefined ? { sniff: entry.sniff } : {}), state: entry.state, sha256: entry.sha256 });
    },

    onPurge(hook) {
      purgeHooks.push(hook);
    },

    async listFolders(mailboxId): Promise<MailFolderInfo[]> {
      // For the owner's settings page only. Whatever goes wrong, the page gets an empty list and says so in its own words.
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), LIST_FOLDERS_TIMEOUT_MS);
      try {
        const mailbox = configOf(mailboxId);
        if (mailbox === undefined || !mailbox.enabled || mailbox.provider !== 'imap') return [];
        const folders = await service.connector(mailboxId).listFolders(abort.signal);
        // Names come from the mail server: bounded in number and length before they travel to the page.
        return folders.filter((folder) => folder.name !== '' && folder.name.length <= 255).slice(0, 500);
      } catch (err) {
        if (!(err instanceof MailConnectorError)) deps.log(`the folders of mailbox ${mailboxId} could not be listed`, err);
        return [];
      } finally {
        clearTimeout(timer);
      }
    },

    mailboxesFor: (botId: string, need: MailNeed): MailboxConfig[] => mailboxesFor(deps.settings(), botId, need),

    search(access, query) {
      try {
        const kept = needStore();
        const mailboxes = readable(access.botId, query.mailboxId);
        if (mailboxes.length === 0) return Promise.resolve({ rows: [], withheld: 0, more: false });
        const mailboxIds = mailboxes.map((mailbox) => mailbox.id);
        // 'bot' view: withheld mail is excluded in the query itself, whatever the bot asked for.
        const found = kept.search({ ...pickQuery(query), mailboxIds, view: 'bot', limit: query.limit });
        if (found.rows.length === 0) refuseIfBlind(mailboxes);
        // A number only: that something was kept back, never what.
        const withheld = kept.withheldCount(mailboxIds, query.since, query.until, query.folder);
        return Promise.resolve({ rows: found.rows.map(metaForBot), withheld, more: found.more });
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new MailConnectorError('unavailable', MAIL_TEXTS.unreachable));
      }
    },

    async readThread(access, ref) {
      const kept = needStore();
      readable(access.botId, ref.mailboxId);
      const first = kept.get(ref.mailboxId, ref.messageId);
      // A withheld message does not exist for a bot, even when it knows the id.
      if (first === null || first.withheld !== undefined) return null;
      const thread = kept.thread(ref.mailboxId, first.threadKey);
      const open = thread.filter((message) => message.withheld === undefined).slice(-THREAD_READ_MAX);
      const messages: MailThreadMessage[] = [];
      for (const message of open) {
        const summary = await summarise(message, access.scope, access.signal);
        messages.push({ ...metaForBot(message), summary: defuseMark(summary), attachments: kept.attachments(message.mailboxId, message.messageId).filter((entry) => !entry.inline).map(attachmentView) });
        await audit({ kind: 'mail', botId: access.botId, runId: access.scope.runId.slice(0, 96), action: 'read', status: 'ok', resource: `mailbox ${ref.mailboxId} message ${oneLine(message.messageId, 512)}` });
      }
      return { messages, withheld: thread.length - thread.filter((message) => message.withheld === undefined).length };
    },

    async readAttachment(access, ref: MailAttachmentRef) {
      const kept = needStore();
      readable(access.botId, ref.mailboxId);
      const message = kept.get(ref.mailboxId, ref.messageId);
      const entry = message === null || message.withheld !== undefined ? undefined : kept.attachments(ref.mailboxId, ref.messageId).find((candidate) => candidate.partId === ref.attachmentId);
      if (entry === undefined) return { ok: false as const, message: 'There is no such attachment.' };
      const filename = oneLine(entry.filename, 120);
      const resource = `mailbox ${ref.mailboxId} message ${oneLine(ref.messageId, 512)} attachment ${oneLine(entry.partId, 200)}`;
      const refuse = async (message_: string, status: string): Promise<{ ok: false; message: string }> => {
        await audit({ kind: 'attachment', botId: access.botId, runId: access.scope.runId.slice(0, 96), action: 'read', status, resource });
        return { ok: false, message: message_ };
      };
      if (entry.state === 'failed' || (entry.sha256 === '' && entry.state !== 'blocked')) return refuse(ATTACHMENT_TEXTS.failed, 'refused');
      if (entry.state === 'blocked' || entry.sha256 === '') {
        return refuse(entry.sniff?.macro === true ? ATTACHMENT_TEXTS.macro : entry.sniff?.mismatch === true ? ATTACHMENT_TEXTS.mismatch : ATTACHMENT_TEXTS.blocked, 'refused');
      }
      let text = entry.extractedText;
      let note: string | undefined;
      if (text === undefined) {
        const result = await deps.attachments.extract(entry.sha256, { name: entry.filename, ...(entry.declaredMime !== '' ? { mime: entry.declaredMime } : {}) }, { vision: { scope: access.scope, signal: access.signal } });
        if (!result.ok) {
          // What the parser says about a file is its own fixed wording, never the file's.
          const blocked = result.reason === 'macro' || result.reason === 'blocked-type' || result.reason === 'legacy-office';
          if (blocked || result.reason === 'malformed' || result.reason === 'bomb' || result.reason === 'encrypted') kept.setAttachmentText(ref.mailboxId, ref.messageId, entry.partId, blocked ? 'blocked' : 'failed', undefined, result.sniff);
          return refuse(result.reason === 'macro' ? ATTACHMENT_TEXTS.macro : oneLine(result.message, 300), 'refused');
        }
        if (result.sniff.mismatch || result.sniff.macro) {
          kept.setAttachmentText(ref.mailboxId, ref.messageId, entry.partId, 'blocked', undefined, result.sniff);
          return refuse(result.sniff.macro ? ATTACHMENT_TEXTS.macro : ATTACHMENT_TEXTS.mismatch, 'refused');
        }
        text = result.text;
        if (result.truncated !== undefined) note = 'The document is long; only its first part was read.';
        kept.setAttachmentText(ref.mailboxId, ref.messageId, entry.partId, 'extracted', text, result.sniff);
      }
      if (text.trim() === '') return refuse('This file has no text that could be read.', 'empty');
      const outcome = await readDocument(
        { oneShot: deps.oneShot, log: deps.log },
        { name: entry.filename, text },
        {
          cache: {
            get: (hash) => (entry.summaryHash === hash && entry.summaryJson !== undefined ? entry.summaryJson : kept.attachmentSummaryByHash(hash)),
            put: (hash, json) => kept.setAttachmentSummary(ref.mailboxId, ref.messageId, entry.partId, hash, json),
          },
          scope: access.scope,
          signal: access.signal,
        },
      );
      if (outcome.made === 'failed') return refuse(ATTACHMENT_TEXTS.unreadable, 'failed');
      await audit({ kind: 'attachment', botId: access.botId, runId: access.scope.runId.slice(0, 96), action: 'read', status: 'ok', resource });
      return { ok: true as const, filename: defuseMark(filename), summary: defuseMark(outcome.summary), ...(note !== undefined ? { note } : {}) };
    },

    async organise(access, ref, change: MailModification) {
      const kept = needStore();
      const settings = deps.settings();
      const mailbox = configOf(ref.mailboxId);
      if (mailbox === undefined || !grantFor(settings, access.botId, ref.mailboxId).organise) throw new MailAccessError(MAIL_TEXTS.notGrantedOrganise);
      // Asked of main as well, under the bot's name: the grant is checked where the credential lives, and the use is logged there.
      const allowed = await deps.resolveCredential(ref.mailboxId, access.botId, 'organise');
      if (!allowed.ok) {
        if (allowed.reason === 'needs-sign-in') throw new MailConnectorError('needs-sign-in', MAIL_TEXTS.needsSignIn);
        throw new MailAccessError(MAIL_TEXTS.notGrantedOrganise);
      }
      const connector = service.connector(ref.mailboxId);
      let changed = 0;
      for (const messageId of ref.messageIds.slice(0, ORGANISE_MAX)) {
        const message = kept.get(ref.mailboxId, messageId);
        if (message === null || message.withheld !== undefined) continue;
        await connector.modify(
          // Named as the server names it where it is now, which is not the app's id once a message has moved.
          { id: message.providerRef ?? message.messageId, ...(message.providerThreadId !== undefined ? { threadId: message.providerThreadId } : {}), ...(message.folder !== undefined ? { folder: message.folder } : {}) },
          change,
          access.signal,
        );
        const labels = new Set(message.labels);
        for (const label of change.addLabels ?? []) labels.add(label);
        for (const label of change.removeLabels ?? []) labels.delete(label);
        kept.updateFlags(ref.mailboxId, messageId, [...labels], change.markRead === true ? false : message.unread);
        changed += 1;
        await audit({ kind: 'mail', botId: access.botId, runId: access.scope.runId.slice(0, 96), action: 'organise', status: 'ok', resource: `mailbox ${ref.mailboxId} message ${oneLine(messageId, 512)}` });
      }
      if (changed > 0) {
        try {
          deps.notify.changed(ref.mailboxId);
        } catch (err) {
          deps.log('a mail change could not be announced', err);
        }
      }
      return { changed };
    },

    threadFacts(mailboxId, inReplyTo, recipients) {
      const none = { replyInThread: false, autoSubmittedThread: false, references: [] as string[] };
      const id = normaliseMessageId(inReplyTo);
      open();
      if (store === null || inReplyTo === undefined || id === '') return none;
      // A bot names the message it answers by the id mail_search gave it; a draft written elsewhere may carry the
      // message's own Message-ID. Either finds the parent.
      const parent = store.get(mailboxId, inReplyTo.trim()) ?? store.byRfcId(mailboxId, id);
      // A message kept from bots cannot be what a bot's reply is anchored to.
      if (parent === null || parent.withheld !== undefined) return none;
      const thread = store.thread(mailboxId, parent.threadKey).filter((message) => message.withheld === undefined);
      const people = new Set<string>();
      for (const message of thread) {
        for (const entry of [message.from, ...(message.replyTo !== undefined ? [message.replyTo] : []), ...message.to, ...message.cc]) people.add(entry.address.trim().toLowerCase());
      }
      // "In the thread" means to people already in it. A reply that adds someone new is a new conversation as far as rules go.
      const replyInThread = recipients.length > 0 && recipients.every((address) => people.has(address.trim().toLowerCase()));
      // The last message on the thread that came in. A reply is, before anything else, an answer to whoever
      // wrote that. "Came in" is everything the app has no record of having sent itself: a message that names
      // the mailbox's own address as its sender is not the mailbox's own for that, since anybody can write
      // that line.
      const incoming = thread.filter((message) => !sentHere(message)).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      const last = incoming[incoming.length - 1];
      return {
        replyInThread,
        latestInboundFrom: last === undefined ? null : last.from.address.trim().toLowerCase(),
        autoSubmittedThread: thread.some((message) => message.autoSubmitted),
        references: referencesForReply(parent),
        ...(parent.providerThreadId !== undefined ? { providerThreadId: parent.providerThreadId } : {}),
      };
    },

    attachmentRef(ref) {
      open();
      const message = store?.get(ref.mailboxId, ref.messageId) ?? null;
      if (store === null || message === null || message.withheld !== undefined) return Promise.resolve(null);
      const entry = store.attachments(ref.mailboxId, ref.messageId).find((candidate) => candidate.partId === ref.attachmentId);
      if (entry === undefined || entry.sha256 === '' || entry.sniff === undefined) return Promise.resolve(null);
      return Promise.resolve({ sha256: entry.sha256, filename: entry.filename, sniff: entry.sniff, state: entry.state });
    },

    connector(mailboxId) {
      open();
      const entry = live.get(mailboxId);
      if (entry !== undefined) return entry.connector;
      if (store === null) throw new MailConnectorError('unavailable', unavailable);
      const mailbox = configOf(mailboxId);
      if (mailbox === undefined) throw new MailConnectorError('not-found', MAIL_TEXTS.unknownMailbox);
      if (!mailbox.enabled) throw new MailConnectorError('unavailable', MAIL_TEXTS.off);
      reconcile(deps.settings());
      const made = live.get(mailboxId);
      if (made === undefined) throw new MailConnectorError('unavailable', MAIL_TEXTS.unreachable);
      return made.connector;
    },

    status: statuses,
  };
  return service;
}

function pickQuery(query: MailQuery): { text?: string; from?: string; subject?: string; label?: string; folder?: string; since?: string; until?: string; unreadOnly?: boolean; hasAttachment?: boolean } {
  return {
    ...(query.folder !== undefined ? { folder: query.folder } : {}),
    ...(query.text !== undefined ? { text: query.text } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.subject !== undefined ? { subject: query.subject } : {}),
    ...(query.label !== undefined ? { label: query.label } : {}),
    ...(query.since !== undefined ? { since: query.since } : {}),
    ...(query.until !== undefined ? { until: query.until } : {}),
    ...(query.unreadOnly !== undefined ? { unreadOnly: query.unreadOnly } : {}),
    ...(query.hasAttachment !== undefined ? { hasAttachment: query.hasAttachment } : {}),
  };
}

/** Why a message is kept from bots, for the owner's view. */
export { withheldReason };
