/**
 * One pass of fetching a mailbox into the local cache.
 *
 * For every message the mailbox reports as new: fetch it, parse it, put its
 * attachments in quarantine (only looked at, never opened here), work out
 * its thread, run the security filter, turn the body into text and links,
 * and store it. Nothing in a pass calls a model.
 *
 * Mail that was already in the mailbox when it was connected is marked as
 * backfill, so connecting a mailbox never starts a routine for old mail.
 *
 * A password mailbox can keep folders besides the inbox. Each is fetched the
 * same way, through the same filter, with its own cursor; a folder the owner
 * newly picked is backfill like a newly connected mailbox. A message that
 * turns up in one kept folder after leaving another is the same message: it
 * keeps its id, and nothing happens for it a second time.
 */
import { createHash } from 'node:crypto';
import { BlockedKind, blockedKindForName } from '../../shared/attachments';
import type { SniffResult } from '../../shared/attachments';
import { attachmentLimits } from '../../shared/attachmentLimits';
import type { MailboxConfig } from '../../shared/mail';
import { syncWindow } from '../../shared/mailAccess';
import type { Settings } from '../../shared/settings';
import type { AttachmentService } from '../attachments/types';
import type { Log } from '../contracts';
import { verifySender } from './authResults';
import { isInboxName } from './imap/folders';
import { FILTER_ERROR_RULE, prefilter } from './prefilter';
import { oneLine, sanitizeMail } from './sanitize';
import { isoOrFallback } from './store';
import type { MailStore, StoredAttachment, StoredMessage } from './store';
import { normaliseMessageId, threadKeyFor } from './threading';
import { MailConnectorError } from './types';
import type { MailboxConnector, MimeCodec, ParsedMail, RawMailRef } from './types';

/** Messages asked for per request to the mailbox, and requests per pass. A pass is bounded; a big mailbox takes several. */
export const SYNC_PAGE = 50;
export const SYNC_MAX_PAGES = 6;
/** New messages are written to the store this many at a time (see MailStore.insertMany). */
export const STORE_BATCH = 25;
const MAIL_PARTS_KEPT = 30;
/** Kept files are re-put after expired ones are released; above this much the step is skipped (see releaseExpiredFiles). */
const REPUT_MAX_BYTES = 150 * 1024 * 1024;

export interface SyncDeps {
  store: MailStore;
  mime: MimeCodec;
  attachments: AttachmentService;
  settings(): Settings;
  now(): Date;
  log: Log;
}

export interface SyncPass {
  /** Messages stored in this pass, withheld and backfill ones included. */
  added: StoredMessage[];
  changed: number;
  removed: number;
  expired: number;
  /** False when the pass stopped at its page limit with more to fetch. */
  caughtUp: boolean;
}

const BLOCKED_KINDS = new Set<string>(BlockedKind.options);

function stateFor(sniff: SniffResult): StoredAttachment['state'] {
  return BLOCKED_KINDS.has(sniff.detected) || sniff.mismatch || sniff.macro ? 'blocked' : 'quarantined';
}

async function quarantine(deps: SyncDeps, mailbox: MailboxConfig, parsed: ParsedMail): Promise<StoredAttachment[]> {
  const limits = attachmentLimits(deps.settings());
  const out: StoredAttachment[] = [];
  const seen = new Set<string>();
  for (const [index, part] of parsed.attachments.slice(0, MAIL_PARTS_KEPT).entries()) {
    const filename = oneLine(part.filename, 255) || `attachment-${index + 1}`;
    let partId = oneLine(part.partId, 200) || String(index + 1);
    if (seen.has(partId)) partId = `${partId}-${index + 1}`;
    seen.add(partId);
    const base = { partId, filename, declaredMime: oneLine(part.declaredMime, 100), inline: part.inline, sizeBytes: part.content.byteLength };
    // Never kept at all: a program, a script, an installer. And nothing over the owner's size limit.
    if (blockedKindForName(filename) !== null || part.content.byteLength > limits.maxFileBytes || part.content.byteLength === 0) {
      out.push({ ...base, sha256: '', state: 'blocked' });
      continue;
    }
    if (!deps.attachments.available()) {
      out.push({ ...base, sha256: '', state: 'failed' });
      continue;
    }
    try {
      const put = await deps.attachments.put(part.content, { kind: 'mail', mailboxId: mailbox.id });
      // Looked at, not opened: what the bytes are, against what the name says.
      const sniff = await deps.attachments.sniff(put.sha256, { name: filename, ...(base.declaredMime !== '' ? { mime: base.declaredMime } : {}) });
      out.push({ ...base, sha256: put.sha256, sniff, state: stateFor(sniff) });
    } catch (err) {
      deps.log('an attachment could not be put in quarantine', err);
      out.push({ ...base, sha256: '', state: 'failed' });
    }
  }
  return out;
}

/** Builds the stored form of one fetched message. Exported for tests; a pass calls it for every new message. */
export async function ingest(
  deps: SyncDeps,
  mailbox: MailboxConfig,
  ref: RawMailRef,
  fetched: { raw: Uint8Array; labels: string[]; receivedAt: string; unread: boolean },
  backfill: boolean,
  /** The message already parsed by the caller (null: it could not be). Left out, it is parsed here. */
  parsedAlready?: ParsedMail | null,
): Promise<{ message: StoredMessage; attachments: StoredAttachment[] }> {
  const nowIso = deps.now().toISOString();
  let parsed: ParsedMail | null = parsedAlready ?? null;
  if (parsedAlready === undefined) {
    try {
      parsed = deps.mime.parse(fetched.raw);
    } catch (err) {
      deps.log('a message could not be parsed', err);
    }
  }
  const base = {
    mailboxId: mailbox.id,
    messageId: ref.id,
    ...(ref.folder !== undefined ? { folder: ref.folder } : {}),
    ...(ref.threadId !== undefined && ref.threadId !== '' ? { providerThreadId: ref.threadId } : {}),
    labels: fetched.labels.slice(0, 50).map((label) => oneLine(label, 100)).filter((label) => label !== ''),
    unread: fetched.unread,
    backfill,
  };
  if (parsed === null) {
    // Unreadable, so unchecked, so kept from bots. The owner still sees that something arrived.
    const message: StoredMessage = {
      ...base,
      rfcMessageId: '',
      references: [],
      threadKey: `m:id:${ref.id}`.slice(0, 600),
      from: { address: '' },
      to: [],
      cc: [],
      subject: '(This message could not be read)',
      receivedAt: isoOrFallback(fetched.receivedAt, nowIso),
      text: '',
      links: [],
      withheld: { ruleId: FILTER_ERROR_RULE },
      auth: 'no:unreadable',
      autoSubmitted: false,
      hasAttachments: false,
    };
    return { message, attachments: [] };
  }

  const body = sanitizeMail({ ...(parsed.text !== undefined ? { text: parsed.text } : {}), ...(parsed.html !== undefined ? { html: parsed.html } : {}) });
  const subject = oneLine(parsed.subject, 998);
  const from = { ...(parsed.from.name !== undefined && parsed.from.name !== '' ? { name: oneLine(parsed.from.name, 200) } : {}), address: oneLine(parsed.from.address, 320) };
  // Before anything else looks at the message, and before any model could.
  const verdict = prefilter({ from, subject, text: body.filterText, hasLink: body.links.length > 0 });
  const attachments = await quarantine(deps, mailbox, parsed);
  const verified = verifySender({
    provider: mailbox.provider,
    ...(mailbox.imap?.authservId !== undefined ? { imapAuthservId: mailbox.imap.authservId } : {}),
    authResults: parsed.authResults,
    from: from.address,
  });
  const rfcMessageId = normaliseMessageId(parsed.messageId);
  const inReplyTo = normaliseMessageId(parsed.inReplyTo);
  const references = parsed.references.map(normaliseMessageId).filter((id) => id !== '').slice(-50);
  const clean = (list: ParsedMail['to']): ParsedMail['to'] =>
    list.slice(0, 100).map((entry) => ({ ...(entry.name !== undefined && entry.name !== '' ? { name: oneLine(entry.name, 200) } : {}), address: oneLine(entry.address, 320) }));
  const message: StoredMessage = {
    ...base,
    rfcMessageId,
    ...(inReplyTo !== '' ? { inReplyTo } : {}),
    references,
    threadKey: threadKeyFor(
      { ...(ref.threadId !== undefined ? { providerThreadId: ref.threadId } : {}), providerId: ref.id, messageId: parsed.messageId, ...(parsed.inReplyTo !== undefined ? { inReplyTo: parsed.inReplyTo } : {}), references: parsed.references },
      (id) => deps.store.threadKeyOf(mailbox.id, id),
    ),
    from,
    ...(parsed.replyTo !== undefined && parsed.replyTo.address !== '' ? { replyTo: { address: oneLine(parsed.replyTo.address, 320) } } : {}),
    to: clean(parsed.to),
    cc: clean(parsed.cc),
    subject,
    receivedAt: isoOrFallback(fetched.receivedAt, isoOrFallback(parsed.date, nowIso)),
    text: body.text,
    links: body.links,
    ...(verdict.withheld ? { withheld: { ruleId: verdict.ruleId } } : {}),
    auth: verified.verified ? verified.by : `no:${verified.reason}`,
    autoSubmitted: parsed.autoSubmitted,
    hasAttachments: attachments.some((entry) => !entry.inline),
  };
  return { message, attachments };
}

/**
 * Removes the quarantined files of messages that left the retention window.
 *
 * The quarantine can only release everything a mailbox owns at once. So the
 * files that are still wanted are read back first and put again afterwards.
 * When they are too many to hold in memory the step is put off: the expired
 * files then stay in quarantine until fewer are kept, or the mailbox is
 * purged. That gap is reported, not hidden (the log line below).
 */
export async function releaseExpiredFiles(deps: Pick<SyncDeps, 'store' | 'attachments' | 'log'>, mailboxId: string): Promise<'released' | 'deferred'> {
  const kept = deps.store.keptFiles(mailboxId);
  const owner = { kind: 'mail' as const, mailboxId };
  if (kept.reduce((sum, file) => sum + file.sizeBytes, 0) > REPUT_MAX_BYTES) {
    deps.log(`expired attachment files of mailbox ${mailboxId} stay in quarantine for now: too many files are still kept to release them selectively`);
    return 'deferred';
  }
  const held: Uint8Array[] = [];
  for (const file of kept) {
    const bytes = await deps.attachments.readOriginal(file.sha256);
    if (bytes !== null) held.push(bytes);
  }
  await deps.attachments.releaseOwner(owner);
  for (const bytes of held) await deps.attachments.put(bytes, owner);
  return 'released';
}

/** The folders of a mailbox that are kept besides the inbox: only for a password mailbox, only what the owner picked. */
export function extraFolders(mailbox: MailboxConfig, connector: Pick<MailboxConnector, 'capabilities'>): string[] {
  if (mailbox.provider !== 'imap' || !connector.capabilities().folders) return [];
  const out: string[] = [];
  for (const folder of mailbox.folders) if (!isInboxName(folder) && !out.includes(folder)) out.push(folder);
  return out;
}

/**
 * The id a message found in a folder besides the inbox is known by. The server's number alone will not do:
 * every folder counts from one, and two folders can carry the same version number.
 */
export function folderMessageId(folder: string, ref: string): string {
  return `f${createHash('sha256').update(folder, 'utf8').digest('hex').slice(0, 10)}:${ref}`.slice(0, 512);
}

/** The folder version in an IMAP reference ("<version>:<number>"); undefined for any other kind of id. */
function versionOf(ref: string): string | undefined {
  return /^(\d{1,10}):\d{1,10}$/.exec(ref)?.[1];
}

type Sighting = { kind: 'new' } | { kind: 'same'; messageId: string } | { kind: 'copy' };

/**
 * Whether a message just found in a folder is one that is already kept from somewhere else.
 *
 * Only the Message-ID header ties the two together, so only a message that has one is considered:
 * - kept in the same folder under another folder version: the server renumbered the folder. The same message.
 * - kept in another folder and no longer there: it was moved. The same message.
 * - kept in another folder and still there: a copy (a sent message that also arrived, a filter that files
 *   twice). It is not kept a second time; searching would show it twice and a routine could start twice.
 * - kept in the same folder under the same version: two different messages that share a header. Both kept.
 */
async function sighting(deps: SyncDeps, mailbox: MailboxConfig, connector: MailboxConnector, folder: string | undefined, ref: RawMailRef, rfcMessageId: string, signal: AbortSignal): Promise<Sighting> {
  if (mailbox.provider !== 'imap' || rfcMessageId === '') return { kind: 'new' };
  let copy = false;
  for (const kept of deps.store.allByRfcId(mailbox.id, rfcMessageId)) {
    const keptRef = kept.providerRef ?? kept.messageId;
    const sameFolder = folder === undefined ? isInboxName(kept.folder) : kept.folder === folder;
    if (sameFolder) {
      const was = versionOf(keptRef);
      const now = versionOf(ref.id);
      if (was !== undefined && now !== undefined && was !== now) return { kind: 'same', messageId: kept.messageId };
      continue;
    }
    try {
      await connector.fetchRaw({ id: keptRef, ...(kept.folder !== undefined ? { folder: kept.folder } : {}) }, signal);
      copy = true;
    } catch (err) {
      if (err instanceof MailConnectorError && err.kind === 'not-found') return { kind: 'same', messageId: kept.messageId };
      throw err;
    }
  }
  return copy ? { kind: 'copy' } : { kind: 'new' };
}

/**
 * Fetches one folder (the inbox when `folder` is undefined) up to the page limit. Returns whether it caught up.
 * The cursor is saved only after the page it belongs to is stored, so a pass that stops half way is simply
 * picked up again: what was stored is recognised and skipped.
 */
async function syncFolder(deps: SyncDeps, mailbox: MailboxConfig, connector: MailboxConnector, folder: string | undefined, sinceIso: string, pass: SyncPass, signal: AbortSignal): Promise<boolean> {
  const { store } = deps;
  const inbox = folder === undefined;
  const state = (): { cursor: string | null; firstSyncDone: boolean } => (inbox ? store.mailbox(mailbox.id) : store.folderState(mailbox.id, folder));
  // A folder the owner has just picked is full of old mail, exactly like a mailbox that was just connected.
  const backfill = !state().firstSyncDone;
  const kept = (ref: RawMailRef): boolean => (inbox ? store.has(mailbox.id, ref.id) || store.hasRef(mailbox.id, undefined, ref.id) : store.hasRef(mailbox.id, folder, ref.id));
  let caughtUp = false;

  for (let page = 0; page < SYNC_MAX_PAGES; page += 1) {
    if (signal.aborted) throw new MailConnectorError('timeout', 'The fetch was stopped.');
    const cursor = state().cursor;
    const result = await connector.sync(cursor, { sinceIso, max: SYNC_PAGE, ...(inbox ? {} : { folder }) }, signal);
    const fresh = [...result.added, ...result.changed.filter((ref) => !store.has(mailbox.id, ref.id))];
    // New messages are written a batch at a time, not one write each. A message that waits to be written is not
    // in the store yet, and one thing looks there for a message of the same page: a reply looks up the thread of
    // the message it answers. So that lookup is given the waiting ones too. Nothing else differs: a message is
    // otherwise only compared with what other folders hold, or with this folder under another version, and
    // neither can be in the same page.
    const waiting: { message: StoredMessage; attachments: StoredAttachment[] }[] = [];
    const waitingIds = new Set<string>();
    const waitingThreads = new Map<string, string>();
    const batched: SyncDeps = {
      ...deps,
      store: { ...store, threadKeyOf: (mailboxId, rfcMessageId) => store.threadKeyOf(mailboxId, rfcMessageId) ?? (mailboxId === mailbox.id ? waitingThreads.get(rfcMessageId) : undefined) },
    };
    const storeWaiting = (): void => {
      if (waiting.length === 0) return;
      const batch = waiting.splice(0);
      waitingIds.clear();
      waitingThreads.clear();
      pass.added.push(...store.insertMany(batch));
    };
    let stored = false;
    try {
      for (const ref of fresh) {
        if (signal.aborted) throw new MailConnectorError('timeout', 'The fetch was stopped.');
        // Delivered again by a re-sync: it is already here, and nothing happens a second time.
        if (kept(ref)) continue;
        let fetched;
        try {
          fetched = await connector.fetchRaw(ref, signal);
        } catch (err) {
          // Gone between the listing and the fetch: not an error of the mailbox.
          if (err instanceof MailConnectorError && err.kind === 'not-found') continue;
          throw err;
        }
        const receivedAt = isoOrFallback(fetched.receivedAt, deps.now().toISOString());
        if (receivedAt < sinceIso) continue;
        let parsed: ParsedMail | null = null;
        try {
          parsed = deps.mime.parse(fetched.raw);
        } catch (err) {
          deps.log('a message could not be parsed', err);
        }
        const seen = await sighting(deps, mailbox, connector, folder, ref, parsed === null ? '' : normaliseMessageId(parsed.messageId), signal);
        if (seen.kind === 'copy') continue;
        if (seen.kind === 'same') {
          // Moved or renumbered: where it is now is noted, and that is all. No second summary, no second routine.
          const labels = fetched.labels.slice(0, 50).map((label) => oneLine(label, 100)).filter((label) => label !== '');
          if (store.relocate(mailbox.id, seen.messageId, { folder: inbox ? ref.folder : folder, providerRef: ref.id }, { labels, unread: fetched.unread })) pass.changed += 1;
          continue;
        }
        // The same path for every folder: parsed, filtered, quarantined, stored. A code or a reset is withheld wherever it lies.
        const built = await ingest(batched, mailbox, inbox ? ref : { ...ref, id: folderMessageId(folder, ref.id), folder }, fetched, backfill, parsed);
        if (!inbox) built.message.providerRef = ref.id;
        // Listed twice in one page: once is enough, as it was when the first was already in the store.
        if (waitingIds.has(built.message.messageId)) continue;
        waitingIds.add(built.message.messageId);
        if (built.message.rfcMessageId !== '' && !waitingThreads.has(built.message.rfcMessageId)) waitingThreads.set(built.message.rfcMessageId, built.message.threadKey);
        waiting.push(built);
        if (waiting.length >= STORE_BATCH) storeWaiting();
      }
      storeWaiting();
      stored = true;
    } finally {
      // Stopped half way (the owner stopped it, the server went away): what was fetched is kept all the same,
      // as it was when every message was written on its own. A failure to store must not hide why it stopped.
      if (!stored) {
        try {
          storeWaiting();
        } catch (err) {
          deps.log('messages fetched before the stop could not be stored', err);
        }
      }
    }
    for (const ref of result.changed) {
      if (fresh.includes(ref) || !store.has(mailbox.id, ref.id)) continue;
      try {
        const fetched = await connector.fetchRaw(ref, signal);
        if (store.updateFlags(mailbox.id, ref.id, fetched.labels.slice(0, 50).map((label) => oneLine(label, 100)), fetched.unread)) pass.changed += 1;
      } catch (err) {
        if (err instanceof MailConnectorError && err.kind === 'not-found') {
          if (store.remove(mailbox.id, ref.id)) pass.removed += 1;
          continue;
        }
        throw err;
      }
    }
    for (const id of result.removed) if (store.remove(mailbox.id, id)) pass.removed += 1;
    const moved = result.cursor !== cursor;
    if (moved) {
      if (inbox) store.setCursor(mailbox.id, result.cursor);
      else store.setFolderCursor(mailbox.id, folder, result.cursor);
    }
    // A short page, or a cursor that stands still, means the folder has nothing more for now.
    if (result.added.length + result.changed.length < SYNC_PAGE || !moved) {
      caughtUp = true;
      break;
    }
  }
  if (caughtUp && backfill) {
    if (inbox) store.markFirstSyncDone(mailbox.id);
    else store.markFolderSynced(mailbox.id, folder);
  }
  return caughtUp;
}

/**
 * One bounded pass over the inbox and then every other folder the owner picked. Connector failures are
 * thrown as they came (the caller turns them into a status and a back-off), with one exception: a picked
 * folder that the server no longer has is skipped, so a renamed folder cannot stop the inbox being read.
 */
export async function syncMailbox(deps: SyncDeps, mailbox: MailboxConfig, connector: MailboxConnector, signal: AbortSignal): Promise<SyncPass> {
  const { store } = deps;
  const pass: SyncPass = { added: [], changed: 0, removed: 0, expired: 0, caughtUp: false };
  const { sinceIso } = syncWindow(mailbox, deps.now());
  const folders = extraFolders(mailbox, connector);
  let filesToRelease = false;

  // A folder the owner unticked is no longer kept on this computer: what was fetched from it goes.
  if (mailbox.provider === 'imap') {
    const dropped = store.dropFoldersExcept(mailbox.id, folders);
    pass.removed += dropped.deleted;
    filesToRelease = dropped.hadFiles;
  }

  let caughtUp = await syncFolder(deps, mailbox, connector, undefined, sinceIso, pass, signal);
  for (const folder of folders) {
    try {
      caughtUp = (await syncFolder(deps, mailbox, connector, folder, sinceIso, pass, signal)) && caughtUp;
    } catch (err) {
      if (!(err instanceof MailConnectorError) || err.kind !== 'not-found') throw err;
      deps.log(`mailbox ${mailbox.id}: a folder picked to be kept is not on the mail server any more and was skipped`);
    }
  }
  pass.caughtUp = caughtUp;

  // Retention: whatever has left the owner's window goes, with its index rows and its files.
  const old = store.deleteOlderThan(mailbox.id, sinceIso);
  pass.expired = old.deleted;
  if (old.hadFiles || filesToRelease) {
    try {
      await releaseExpiredFiles(deps, mailbox.id);
    } catch (err) {
      deps.log('expired attachment files could not be released', err);
    }
  }
  return pass;
}
