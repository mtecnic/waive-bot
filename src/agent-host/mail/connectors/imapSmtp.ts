/**
 * A mailbox reached by IMAP (reading, organising, drafts) and SMTP
 * (sending), for any provider that is not Gmail or Microsoft 365 through
 * their own interfaces. Built on this app's own wire clients; no mail
 * library is involved.
 *
 * What this connector does and does not do in this version:
 *  - The inbox is synced, and besides it only the folders the owner picked
 *    for this mailbox. Junk and Trash are like any other folder in this:
 *    never read unless picked. Other folders are still used as destinations
 *    (Drafts, Sent, Trash, Junk, Archive).
 *  - Where the server offers IDLE, `idle` holds a second connection open
 *    that hears about new mail at once; the caller still looks every few
 *    minutes as well, so a server without it, or a wait that drops, costs
 *    only time.
 *  - A sync reports new messages only. Messages deleted or re-flagged from
 *    another mail program are not reported (IMAP without extensions offers
 *    no cheap way to ask); fetching a message that has gone gives 'not-found'.
 *  - The server being busy, throttling or dropping the connection is always
 *    an error ('rate-limit', 'unavailable', 'timeout'), never an empty result.
 *
 * One signed-in IMAP connection is kept for a short while between calls so
 * that reading a few hundred messages is not a few hundred sign-ins. The
 * password or token itself is asked for again on every operation and is
 * never kept here.
 */
import type { MailboxConfig, MailFolderInfo, MailUse } from '../../../shared/mail';
import { IMAP_LABEL_PATTERN, imapEndpoints } from '../../../shared/mail';
import { ImapClient, imapString } from '../imap/client';
import type { SelectedMailbox } from '../imap/client';
import { MailIdleUnsupportedError } from '../idle';
import { findSpecialFolders, folderInfos, folderNamed, isInboxName, selectable } from '../imap/folders';
import type { FolderRole, ImapFolder } from '../imap/folders';
import { imapSearchDate } from '../imap/parser';
import { isMailAbort } from '../net/transport';
import type { MailNetOptions } from '../net/transport';
import { SmtpClient } from '../smtp/client';
import { stripBccHeader } from '../smtp/data';
import { MailConnectorError } from '../types';
import type { MailboxCapabilities, MailboxConnector, MailConnectorDeps, MailConnectorFactory, MailModification, MailSyncResult, RawMailRef } from '../types';

/** A message larger than this is fetched as its headers only. */
export const IMAP_MAX_MESSAGE_BYTES = 30 * 1024 * 1024;

/** The header block of a message that was too large to fetch stands in for it; this says so to whoever stores it. */
export interface ImapFetchedMail {
  raw: Uint8Array;
  labels: string[];
  receivedAt: string;
  unread: boolean;
  /** Set when `raw` is only the header block. */
  tooLarge?: { sizeBytes: number };
}

export interface ImapSmtpTuning {
  net?: MailNetOptions;
  /** How long a signed-in IMAP connection is kept after its last use. */
  idleCloseMs?: number;
  /** A kept connection unused for this long is tested before it is trusted again. */
  recheckAfterMs?: number;
}

interface ImapCursor {
  v: 1;
  uidValidity: number;
  /** Every message up to this UID has been looked at. */
  lastUid: number;
  /** Set while older messages inside the kept period are still to come: they are below this UID. */
  floor?: number;
}

export function parseImapCursor(cursor: string | null): ImapCursor | null {
  if (cursor === null) return null;
  try {
    const value: unknown = JSON.parse(cursor);
    if (typeof value !== 'object' || value === null) return null;
    const { v, uidValidity, lastUid, floor } = value as Record<string, unknown>;
    const whole = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
    if (v !== 1 || !whole(uidValidity) || !whole(lastUid)) return null;
    return { v: 1, uidValidity, lastUid, ...(whole(floor) && floor > 1 ? { floor } : {}) };
  } catch {
    return null;
  }
}

/** "<uidvalidity>:<uid>" */
export function imapRefId(uidValidity: number, uid: number): string {
  return `${uidValidity}:${uid}`;
}

export function parseImapRefId(id: string): { uidValidity: number; uid: number } | null {
  const m = /^(\d{1,10}):(\d{1,10})$/.exec(id);
  if (m === null) return null;
  const uidValidity = Number(m[1]);
  const uid = Number(m[2]);
  return uidValidity > 0 && uid > 0 ? { uidValidity, uid } : null;
}

interface Session {
  client: ImapClient;
  lastUsed: number;
  folders?: ImapFolder[];
  special?: Partial<Record<FolderRole, ImapFolder>>;
}

const INBOX = 'INBOX';
const LABEL = IMAP_LABEL_PATTERN;
const SIZE_CACHE_MAX = 10_000;

function gone(): MailConnectorError {
  return new MailConnectorError('not-found', 'That message is no longer in the mailbox.');
}

function build(mailbox: MailboxConfig, deps: MailConnectorDeps, tuning: ImapSmtpTuning): MailboxConnector {
  const settings = mailbox.imap;
  const endpoints = settings !== undefined ? imapEndpoints(settings) : undefined;
  const net: MailNetOptions = {
    ...tuning.net,
    ...(deps.testHosts !== undefined ? { testHosts: deps.testHosts } : {}),
    ...(deps.testCaFile !== undefined ? { testCaFile: deps.testCaFile } : {}),
  };
  const idleCloseMs = tuning.idleCloseMs ?? 60_000;
  const recheckAfterMs = tuning.recheckAfterMs ?? 5_000;

  let session: Session | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let lock: Promise<unknown> = Promise.resolve();
  let closed = false;
  let labelsKnown = false;
  const sizes = new Map<string, number>();
  /** Connections that only wait for news. Kept so that disconnecting the mailbox ends them too. */
  const waiting = new Set<ImapClient>();

  const notSetUp = (): MailConnectorError => new MailConnectorError('unavailable', 'This mailbox has no mail server details yet.');

  /** One IMAP operation at a time: the protocol has one selected folder per connection. */
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  };

  const dropSession = (): void => {
    session?.client.destroy();
    session = undefined;
  };

  // Told by a count and not by the clock: a timer can fire a moment early by the clock, and the connection would then stay open for good.
  let armed = 0;
  const armIdle = (): void => {
    clearTimeout(idleTimer);
    armed += 1;
    const mine = armed;
    idleTimer = setTimeout(() => {
      void exclusive(async () => {
        const idle = session;
        // Used again while this waited for its turn: that use set the next timer.
        if (idle === undefined || mine !== armed) return;
        session = undefined;
        await idle.client.logout();
      });
    }, idleCloseMs);
    idleTimer.unref();
  };

  const withImap = <T>(use: MailUse, signal: AbortSignal, fn: (s: Session) => Promise<T>): Promise<T> =>
    exclusive(async () => {
      if (endpoints === undefined) throw notSetUp();
      if (closed) throw new MailConnectorError('unavailable', 'This mailbox has been disconnected.');
      signal.throwIfAborted();
      // Asked every time, even when a connection is already signed in: main decides per use whether to release it.
      const credential = await deps.credentials.get(use);
      clearTimeout(idleTimer);
      let current = session;
      if (current !== undefined && current.client.closed) {
        dropSession();
        current = undefined;
      }
      if (current !== undefined) {
        current.client.bind(signal);
        if (Date.now() - current.lastUsed > recheckAfterMs) {
          try {
            await current.client.noop();
          } catch {
            signal.throwIfAborted();
            dropSession();
            current = undefined;
          }
        }
      }
      if (current === undefined) {
        current = { client: await ImapClient.open(endpoints.incoming, credential, endpoints.username, net, signal), lastUsed: Date.now() };
        session = current;
      }
      try {
        return await fn(current);
      } catch (err) {
        // After anything but a plain "no such thing", the connection's state is unknown: start clean next time.
        if (!(err instanceof MailConnectorError) || (err.kind !== 'not-found' && err.kind !== 'protocol')) {
          if (session === current) dropSession();
        }
        throw err;
      } finally {
        if (session === current) {
          current.client.unbind();
          current.lastUsed = Date.now();
          if (current.client.closed) session = undefined;
          else armIdle();
        }
      }
    });

  const special = async (s: Session): Promise<Partial<Record<FolderRole, ImapFolder>>> => {
    if (s.special === undefined || s.folders === undefined) {
      s.folders = await s.client.list();
      s.special = findSpecialFolders(s.folders);
    }
    return s.special;
  };

  /**
   * The server's own spelling of a folder. A folder is named everywhere else as people read it; the inbox
   * needs no lookup, any other name is looked up in the server's list (asked for once per connection).
   */
  const wireName = async (s: Session, folder: string | undefined): Promise<string> => {
    if (isInboxName(folder)) return INBOX;
    await special(s);
    let found = folderNamed((s.folders ?? []).filter(selectable), folder as string);
    if (found === undefined) {
      // The list is kept for the life of the connection; a folder made since then is found by asking again.
      s.folders = await s.client.list();
      s.special = findSpecialFolders(s.folders);
      found = folderNamed(s.folders.filter(selectable), folder as string);
    }
    if (found === undefined) throw new MailConnectorError('not-found', 'This mailbox has no folder with that name.');
    return found.name;
  };
  const sizeKey = (ref: RawMailRef): string => `${isInboxName(ref.folder) ? INBOX : (ref.folder as string)}\n${ref.id}`;

  const noteBox = (box: SelectedMailbox): SelectedMailbox => {
    if (box.name === INBOX) labelsKnown = box.permanentFlags.includes('\\*');
    return box;
  };

  /** Selects the folder a reference lives in and checks the reference still means the same message. */
  const openRef = async (s: Session, ref: RawMailRef): Promise<{ box: SelectedMailbox; uid: number }> => {
    const parsed = parseImapRefId(ref.id);
    if (parsed === null) throw gone();
    const folder = await wireName(s, ref.folder);
    const box = s.client.selected?.name === folder ? s.client.selected : noteBox(await s.client.select(folder));
    // A new UIDVALIDITY means the server renumbered the folder: the old number may now be a different message.
    if (box.uidValidity !== parsed.uidValidity) throw gone();
    return { box, uid: parsed.uid };
  };

  const destinationFor = async (s: Session, moveTo: string): Promise<string> => {
    if (moveTo === 'inbox') return INBOX;
    const roles = await special(s);
    if (moveTo === 'archive' || moveTo === 'trash' || moveTo === 'junk') {
      const folder = roles[moveTo];
      if (folder === undefined) throw new MailConnectorError('not-found', `This mailbox has no ${moveTo === 'junk' ? 'junk' : moveTo} folder that this app could find.`);
      return folder.name;
    }
    const usable = (s.folders ?? []).filter(selectable);
    const exact = usable.find((f) => f.display === moveTo || f.name === moveTo) ?? usable.find((f) => f.display.toLowerCase() === moveTo.toLowerCase());
    if (exact === undefined) throw new MailConnectorError('not-found', 'This mailbox has no folder with that name.');
    return exact.name;
  };

  const removeByUid = async (s: Session, uid: number): Promise<void> => {
    await s.client.uidStore([uid], '+', ['\\Deleted']);
    // Without UIDPLUS the message stays marked as deleted: a plain EXPUNGE would also remove whatever else is marked in the folder.
    if (s.client.has('UIDPLUS')) await s.client.uidExpunge([uid]);
  };

  const deleteDraftIn = async (s: Session, draftId: string): Promise<void> => {
    const parsed = parseImapRefId(draftId);
    const drafts = (await special(s)).drafts;
    if (parsed === null || drafts === undefined) return;
    const box = await s.client.select(drafts.name);
    if (box.uidValidity !== parsed.uidValidity) return;
    await removeByUid(s, parsed.uid);
  };

  const connector: MailboxConnector = {
    mailboxId: mailbox.id,
    provider: mailbox.provider,

    capabilities(): MailboxCapabilities {
      // savesSentCopy is true because `send` files the copy itself; a caller must not add a second one.
      return { labels: labelsKnown, folders: true, threads: false, serverDrafts: true, savesSentCopy: true };
    },

    async check(signal) {
      if (endpoints === undefined) throw notSetUp();
      signal.throwIfAborted();
      const credential = await deps.credentials.get('sync');
      const imap = await ImapClient.open(endpoints.incoming, credential, endpoints.username, net, signal);
      const incoming = imap.trust;
      try {
        noteBox(await imap.select(INBOX));
      } finally {
        await imap.logout();
      }
      const smtp = await SmtpClient.open(endpoints.outgoing, credential, endpoints.username, net, signal);
      const outgoing = smtp.trust;
      await smtp.quit();
      const trust = { ...(incoming !== undefined ? { incoming } : {}), ...(outgoing !== undefined ? { outgoing } : {}) };
      return { address: mailbox.address, ...(incoming !== undefined || outgoing !== undefined ? { trust } : {}) };
    },

    sync(cursor, opts, signal): Promise<MailSyncResult> {
      return withImap('sync', signal, async (s) => {
        const since = new Date(opts.sinceIso);
        if (Number.isNaN(since.getTime())) throw new MailConnectorError('protocol', 'The start date for reading mail is not a date.');
        const max = Math.max(1, Math.floor(opts.max));
        const sinceArg = ['SINCE', imapSearchDate(since)];
        // Each folder has its own numbering and its own cursor; the caller keeps one cursor per folder.
        const folder = isInboxName(opts.folder) ? INBOX : (opts.folder as string);
        const box = noteBox(await s.client.select(await wireName(s, opts.folder)));
        const top = box.uidNext !== undefined ? box.uidNext - 1 : 0;
        const known = parseImapCursor(cursor);
        let page: number[];
        let lastUid: number;
        let floor: number | undefined;

        if (known === null || known.uidValidity !== box.uidValidity) {
          // First sync, or the server renumbered the folder: start over inside the kept period, newest first.
          const all = await s.client.uidSearch(sinceArg);
          page = all.slice(-max).reverse();
          lastUid = Math.max(top, all[all.length - 1] ?? 0);
          floor = all.length > max ? page[page.length - 1] : undefined;
        } else {
          lastUid = known.lastUid;
          floor = known.floor;
          let fresh: number[] = [];
          if (box.uidNext === undefined || top > lastUid) {
            // "n:*" always matches the newest message, even when it is older than n; hence the filter.
            const from = lastUid;
            fresh = (await s.client.uidSearch(['UID', `${lastUid + 1}:*`, ...sinceArg])).filter((uid) => uid > from);
          }
          if (fresh.length > max) {
            // More arrived than fit in one call: take the oldest so the next call continues where this one stops.
            page = fresh.slice(0, max);
            lastUid = page[page.length - 1] ?? lastUid;
            page.reverse();
          } else {
            page = [...fresh].reverse();
            lastUid = Math.max(lastUid, top, fresh[fresh.length - 1] ?? 0);
            const room = max - page.length;
            if (floor !== undefined && room > 0) {
              const older = await s.client.uidSearch(['UID', `1:${floor - 1}`, ...sinceArg]);
              const take = older.slice(-room).reverse();
              page.push(...take);
              floor = older.length > room ? take[take.length - 1] : undefined;
            }
          }
        }

        // SEARCH SINCE works in whole days; the exact cut-off is applied on the arrival time.
        const meta = await s.client.uidFetchMeta(page);
        if (sizes.size > SIZE_CACHE_MAX) sizes.clear();
        const added: RawMailRef[] = [];
        for (const uid of page) {
          const info = meta.get(uid);
          if (info === undefined) continue;
          if (info.internalDate !== undefined && new Date(info.internalDate).getTime() < since.getTime()) continue;
          const ref: RawMailRef = { id: imapRefId(box.uidValidity, uid), folder };
          if (info.size !== undefined) sizes.set(sizeKey(ref), info.size);
          added.push(ref);
        }
        const next: ImapCursor = { v: 1, uidValidity: box.uidValidity, lastUid, ...(floor !== undefined && floor > 1 ? { floor } : {}) };
        return { added, changed: [], removed: [], cursor: JSON.stringify(next) };
      });
    },

    fetchRaw(ref, signal): Promise<ImapFetchedMail> {
      return withImap('sync', signal, async (s) => {
        const { uid } = await openRef(s, ref);
        let size = sizes.get(sizeKey(ref));
        if (size === undefined) {
          const info = (await s.client.uidFetchMeta([uid])).get(uid);
          if (info === undefined) throw gone();
          size = info.size ?? 0;
        }
        const tooLarge = size > IMAP_MAX_MESSAGE_BYTES;
        const message = await s.client.uidFetchBody(uid, tooLarge);
        const bytes = tooLarge ? message?.header : message?.body;
        if (message === null || bytes === undefined) throw gone();
        sizes.delete(sizeKey(ref));
        const flags = message.flags ?? [];
        return {
          raw: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          labels: flags.filter((flag) => !flag.startsWith('\\') && !flag.startsWith('$')),
          receivedAt: message.internalDate ?? deps.now().toISOString(),
          unread: !flags.some((flag) => flag.toLowerCase() === '\\seen'),
          ...(tooLarge ? { tooLarge: { sizeBytes: size } } : {}),
        };
      });
    },

    modify(ref, change: MailModification, signal): Promise<void> {
      return withImap('organise', signal, async (s) => {
        const { box, uid } = await openRef(s, ref);
        const add = change.addLabels ?? [];
        const remove = change.removeLabels ?? [];
        for (const label of [...add, ...remove]) {
          if (!LABEL.test(label)) throw new MailConnectorError('protocol', 'On this kind of mailbox a label can only use letters, digits, dots, dashes and underscores, without spaces.');
        }
        if (add.some((label) => !box.permanentFlags.includes('\\*') && !box.permanentFlags.includes(label.toLowerCase()))) {
          throw new MailConnectorError('protocol', 'This mailbox cannot store labels on messages.');
        }
        if (change.markRead !== undefined) await s.client.uidStore([uid], change.markRead ? '+' : '-', ['\\Seen']);
        if (add.length > 0) await s.client.uidStore([uid], '+', add);
        if (remove.length > 0) await s.client.uidStore([uid], '-', remove);
        if (change.moveTo !== undefined) {
          const destination = await destinationFor(s, change.moveTo);
          if (destination === box.name) return;
          if (s.client.has('MOVE')) {
            await s.client.uidMove([uid], destination);
          } else {
            await s.client.uidCopy([uid], destination);
            await removeByUid(s, uid);
          }
        }
      });
    },

    saveDraft(raw, existing, signal): Promise<{ draftId: string }> {
      return withImap('draft', signal, async (s) => {
        const drafts = (await special(s)).drafts;
        if (drafts === undefined) throw new MailConnectorError('not-found', 'This mailbox has no drafts folder that this app could find.');
        const placed = await s.client.append(drafts.name, ['\\Draft', '\\Seen'], raw);
        let draftId = placed !== null ? imapRefId(placed.uidValidity, placed.uid) : '';
        if (placed === null) {
          // The server did not say where the draft landed: look it up by the identifier this app gave it.
          const messageId = deps.mime.parse(raw).messageId;
          if (messageId !== '') {
            const box = await s.client.select(drafts.name);
            const found = await s.client.uidSearch(['HEADER', 'Message-ID', imapString(`<${messageId}>`)]);
            const uid = found[found.length - 1];
            if (uid !== undefined) draftId = imapRefId(box.uidValidity, uid);
          }
        }
        if (existing !== undefined && existing !== '' && existing !== draftId) await deleteDraftIn(s, existing);
        return { draftId };
      });
    },

    deleteDraft(draftId, signal): Promise<void> {
      return withImap('draft', signal, (s) => deleteDraftIn(s, draftId));
    },

    async send(raw, envelope, _opts, signal): Promise<{ id?: string; folder?: string }> {
      if (endpoints === undefined) throw notSetUp();
      signal.throwIfAborted();
      const credential = await deps.credentials.get('send');
      const message = stripBccHeader(raw);
      const smtp = await SmtpClient.open(endpoints.outgoing, credential, endpoints.username, net, signal);
      try {
        await smtp.sendMail(envelope.from, envelope.to, message);
      } catch (err) {
        smtp.destroy();
        throw err;
      }
      await smtp.quit();
      // The message is on its way. Filing a copy is a courtesy: failing at it must not make the send look failed, or it would be sent twice.
      try {
        const placed = await withImap('send', signal, async (s) => {
          const sent = (await special(s)).sent;
          return sent === undefined ? null : { at: await s.client.append(sent.name, ['\\Seen'], message), folder: sent.display };
        });
        // Where the copy lies, as the server said when it took it: the one place a message of this mailbox's own is later found at.
        // (A server that does not say where it put the copy leaves nothing to write down.)
        return placed !== null && placed.at !== null ? { id: imapRefId(placed.at.uidValidity, placed.at.uid), folder: placed.folder } : {};
      } catch (err) {
        deps.log(`mail ${mailbox.id}: sent, but the copy for the sent folder could not be saved`, err instanceof MailConnectorError ? err.kind : undefined);
        return {};
      }
    },

    listFolders(signal): Promise<MailFolderInfo[]> {
      return withImap('sync', signal, async (s) => {
        // Asked afresh: the owner may have made a folder in their mail program a moment ago.
        s.folders = await s.client.list();
        s.special = findSpecialFolders(s.folders);
        return folderInfos(s.folders);
      });
    },

    /**
     * A connection of its own that only waits (RFC 2177). It is made under the same rules as every other:
     * nothing is sent before the connection is encrypted and its certificate checked (or matches the pin),
     * and the password or token is asked from main for this one connection and not kept.
     */
    async idle(folder, opts, signal): Promise<void> {
      if (endpoints === undefined) throw notSetUp();
      if (closed) throw new MailConnectorError('unavailable', 'This mailbox has been disconnected.');
      if (signal.aborted) return;
      let client: ImapClient | undefined;
      try {
        const credential = await deps.credentials.get('sync');
        client = await ImapClient.open(endpoints.incoming, credential, endpoints.username, net, signal);
        waiting.add(client);
        if (closed) return;
        if (!client.has('IDLE')) throw new MailIdleUnsupportedError();
        if (isInboxName(folder)) {
          await client.select(INBOX);
        } else {
          const found = folderNamed((await client.list()).filter(selectable), folder);
          if (found === undefined) throw new MailConnectorError('not-found', 'This mailbox has no folder with that name.');
          await client.select(found.name);
        }
        // Round after round until stopped: each round ends itself before the server would drop it.
        while (!signal.aborted && !closed) await client.idle(opts.refreshMs, opts.onChange);
      } catch (err) {
        // Stopped on purpose (the signal, or the mailbox was disconnected): that is an ending, not a failure.
        if (signal.aborted || closed || isMailAbort(err)) return;
        throw err;
      } finally {
        if (client !== undefined) {
          waiting.delete(client);
          client.destroy();
        }
      }
    },

    async close(): Promise<void> {
      closed = true;
      clearTimeout(idleTimer);
      for (const client of waiting) client.destroy();
      waiting.clear();
      await exclusive(async () => {
        const open = session;
        session = undefined;
        if (open !== undefined) await open.client.logout();
      });
    },
  };
  return connector;
}

export const createImapSmtpConnector: MailConnectorFactory = (mailbox, deps) => build(mailbox, deps, {});

/** The same connector with its timeouts and connection keeping adjustable; the factory above uses the defaults. */
export function createTunedImapSmtpConnector(mailbox: MailboxConfig, deps: MailConnectorDeps, tuning: ImapSmtpTuning): MailboxConnector {
  return build(mailbox, deps, tuning);
}
