import { useCallback, useEffect, useState } from 'react';
import type { BotDefinition } from '../../../../shared/bots';
import type { MailboxConfig, MailMessageMeta, MailMessageView } from '../../../../shared/mail';
import { PreviewPane } from '../attachments/PreviewPane';
import type { PreviewSource } from '../attachments/PreviewPane';
import { sizeWords } from './approvalText';
import { attachmentWords, folderLabel, folderOptions, givenKey, givenWords, RELEASE_HELD_COPY, WITHHELD_HELP, WITHHELD_MARK, withheldNote } from './mailLogic';

const MESSAGES_SHOWN = 100;

function when(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
}

function who(address: { name?: string | undefined; address: string }): string {
  return address.name !== undefined && address.name !== '' ? `${address.name} <${address.address}>` : address.address;
}

/**
 * The owner's own look at a mailbox: everything that is kept on this
 * computer, including what was held back from the bots. A message is shown
 * as plain text; a link is shown with where it really goes and is not
 * something to click here.
 */
export function MessagesSection(props: { mailboxes: MailboxConfig[]; bots: BotDefinition[] }) {
  const { mailboxes, bots } = props;
  const [mailboxId, setMailboxId] = useState<string>(mailboxes[0]?.id ?? '');
  const [text, setText] = useState('');
  const [withheldOnly, setWithheldOnly] = useState(false);
  const [folder, setFolder] = useState('');
  const [rows, setRows] = useState<MailMessageMeta[]>([]);
  const [open, setOpen] = useState<MailMessageView | null>(null);
  const [preview, setPreview] = useState<PreviewSource | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [releaseTo, setReleaseTo] = useState<string>(bots[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  /** The message the owner is being asked about before it is released from the security filter. */
  const [confirmRelease, setConfirmRelease] = useState<string | null>(null);

  const current = mailboxes.some((mailbox) => mailbox.id === mailboxId) ? mailboxId : (mailboxes[0]?.id ?? '');
  // Only a mailbox that keeps more than its inbox has anything to choose between.
  const folders = folderOptions(mailboxes.find((mailbox) => mailbox.id === current));
  const inFolder = folders.includes(folder) ? folder : '';

  const load = useCallback(async () => {
    if (current === '') {
      setRows([]);
      return;
    }
    try {
      setRows(
        await window.waivebot.mail.listMessages({ mailboxId: current, ...(text.trim() !== '' ? { text: text.trim() } : {}), ...(inFolder !== '' ? { folder: inFolder } : {}), ...(withheldOnly ? { withheldOnly: true } : {}), limit: MESSAGES_SHOWN }),
      );
      setNotice(null);
    } catch {
      setRows([]);
      setNotice('The messages could not be listed just now.');
    }
  }, [current, text, withheldOnly, inFolder]);

  useEffect(() => {
    void load();
  }, [load]);

  // New mail arrives while the page is open.
  useEffect(() => window.waivebot.mail.onChanged((changedId) => void (changedId === current && load())), [current, load]);

  const [given, setGiven] = useState<Record<string, string>>({});

  const releaseHeld = async (message: MailMessageView): Promise<void> => {
    setBusy(true);
    try {
      const result = await window.waivebot.mail.releaseHeld(message.mailboxId, message.messageId);
      setNotice(result.ok ? RELEASE_HELD_COPY.done : result.message);
      if (result.ok) {
        setOpen(await window.waivebot.mail.readMessage(message.mailboxId, message.messageId));
        await load();
      }
    } catch {
      setNotice(RELEASE_HELD_COPY.failed);
    } finally {
      setConfirmRelease(null);
      setBusy(false);
    }
  };

  const read = async (row: MailMessageMeta): Promise<void> => {
    setPreview(null);
    setConfirmRelease(null);
    try {
      const view = await window.waivebot.mail.readMessage(row.mailboxId, row.messageId);
      setOpen(view);
      if (view === null) setNotice('That message is no longer kept on this computer.');
    } catch {
      setNotice('The message could not be opened just now.');
    }
  };

  /** Reads the open message again, so its files show what they are now (opened by a preview, handed to a bot). */
  const refreshOpen = async (message: Pick<MailMessageView, 'mailboxId' | 'messageId'>): Promise<void> => {
    try {
      const view = await window.waivebot.mail.readMessage(message.mailboxId, message.messageId);
      setOpen((shown) => (shown !== null && shown.messageId === message.messageId && view !== null ? view : shown));
    } catch {
      /* what is shown stays; the next click reads it again */
    }
  };

  const release = async (message: MailMessageView, attachmentId: string): Promise<void> => {
    if (releaseTo === '') return;
    setBusy(true);
    try {
      const result = await window.waivebot.mail.releaseAttachment(message.mailboxId, message.messageId, attachmentId, releaseTo);
      const botName = bots.find((bot) => bot.id === releaseTo)?.name ?? 'the bot';
      setNotice(result.ok ? `The file was copied to ${botName}'s folder as ${result.path ?? 'a new file'}.` : (result.message ?? 'The file could not be handed over.'));
      if (result.ok) {
        // The row itself says so too: the banner scrolls away, and the row is where the button is.
        setGiven((current) => ({ ...current, [givenKey(message.messageId, attachmentId)]: givenWords(botName, result.path) }));
        await refreshOpen(message);
      }
    } catch {
      setNotice('The file could not be handed over.');
    } finally {
      setBusy(false);
    }
  };

  if (mailboxes.length === 0) return <p className="muted">Connect a mailbox first. Its messages are then listed here.</p>;

  return (
    <div className="mail-messages">
      <div className="row mail-filter">
        <label className="mail-field">
          <span>Mailbox</span>
          <select data-testid="mail-messages-mailbox" value={current} onChange={(e) => (setMailboxId(e.target.value), setOpen(null))}>
            {mailboxes.map((mailbox) => (
              <option key={mailbox.id} value={mailbox.id}>
                {mailbox.label === mailbox.address ? mailbox.address : `${mailbox.label} (${mailbox.address})`}
              </option>
            ))}
          </select>
        </label>
        {folders.length > 1 && (
          <label className="mail-field">
            <span>Folder</span>
            <select data-testid="mail-messages-folder" value={inFolder} onChange={(e) => (setFolder(e.target.value), setOpen(null))}>
              <option value="">All kept folders</option>
              {folders.map((name) => (
                <option key={name} value={name}>
                  {folderLabel(name)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="mail-field mail-grow">
          <span>Look for</span>
          <input data-testid="mail-messages-search" value={text} maxLength={500} onChange={(e) => setText(e.target.value)} placeholder="A word, a name or an address" />
        </label>
        <label className="mail-check">
          <input type="checkbox" data-testid="mail-messages-withheld-only" checked={withheldOnly} onChange={(e) => setWithheldOnly(e.target.checked)} />
          <span>Only what was kept from bots</span>
        </label>
      </div>
      {notice !== null && (
        <p className="mail-notice" role="status" data-testid="mail-messages-notice">
          {notice}
        </p>
      )}
      <div className="mail-columns">
        <ul className="mail-list" data-testid="mail-message-list">
          {rows.length === 0 && <li className="muted">No messages to show.</li>}
          {rows.map((row) => (
            <li key={row.messageId}>
              <button
                type="button"
                className={`mail-row${open?.messageId === row.messageId ? ' mail-row-open' : ''}${row.unread ? ' mail-row-unread' : ''}`}
                data-testid={`mail-message-${row.messageId}`}
                onClick={() => void read(row)}
              >
                <span className="mail-row-from">{who(row.from)}</span>
                <span className="mail-row-subject">{row.subject === '' ? '(no subject)' : row.subject}</span>
                <span className="muted mail-row-when">
                  {when(row.receivedAt)}
                  {row.hasAttachments ? ' · has files' : ''}
                </span>
                {row.withheld !== undefined && (
                  <span className="mail-withheld" data-testid="mail-withheld-mark" title={WITHHELD_HELP}>
                    {WITHHELD_MARK}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
        <div className="mail-reading" data-testid="mail-reading-pane">
          {open === null ? (
            <p className="muted">Choose a message to read it here.</p>
          ) : (
            <>
              <h3>{open.subject === '' ? '(no subject)' : open.subject}</h3>
              <p className="muted">
                From {who(open.from)} · {when(open.receivedAt)}
              </p>
              <p className="muted">To {open.to.map(who).join(', ') || 'nobody listed'}{open.cc.length > 0 ? ` · Copy to ${open.cc.map(who).join(', ')}` : ''}</p>
              {open.withheld !== undefined && (
                <div className="mail-withheld-note" data-testid="mail-withheld-note">
                  <p>{withheldNote(open.withheld)}</p>
                  {confirmRelease !== open.messageId ? (
                    <button type="button" data-testid="mail-held-release" disabled={busy} onClick={() => setConfirmRelease(open.messageId)}>
                      {RELEASE_HELD_COPY.ask}
                    </button>
                  ) : (
                    <div data-testid="mail-held-release-confirm" role="alertdialog" aria-label={RELEASE_HELD_COPY.ask}>
                      <p>{RELEASE_HELD_COPY.confirm}</p>
                      <div className="row">
                        <button type="button" className="danger" data-testid="mail-held-release-yes" disabled={busy} onClick={() => void releaseHeld(open)}>
                          {RELEASE_HELD_COPY.yes}
                        </button>
                        <button type="button" data-testid="mail-held-release-no" disabled={busy} onClick={() => setConfirmRelease(null)}>
                          {RELEASE_HELD_COPY.no}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {open.withheld === undefined && open.released !== undefined && (
                <p className="muted" data-testid="mail-held-released-note">
                  {RELEASE_HELD_COPY.released}
                </p>
              )}
              {/* Plain text only: nothing a sender wrote is ever treated as markup. */}
              <pre className="mail-text" data-testid="mail-message-text">
                {open.text}
              </pre>
              {open.links.length > 0 && (
                <div className="mail-links">
                  <h4>Links in this message</h4>
                  <p className="muted">Shown with where each one really goes. They are not opened from here.</p>
                  <ul>
                    {open.links.map((link, index) => (
                      <li key={`${index}:${link.href}`} data-testid="mail-link">
                        <span>{link.text === '' ? '(no text)' : link.text}</span>
                        <span className="mono mail-link-href">{link.href}</span>
                        {link.mismatch && <span className="mail-link-warning">The text names a different site than the link goes to.</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {open.attachments.length > 0 && (
                <div className="mail-files">
                  <h4>Files that came with it</h4>
                  {bots.length > 0 && (
                    <label className="mail-field">
                      <span>When you give a file to a bot, give it to</span>
                      <select data-testid="mail-release-bot" value={releaseTo} onChange={(e) => setReleaseTo(e.target.value)}>
                        {bots.map((bot) => (
                          <option key={bot.id} value={bot.id}>
                            {bot.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <ul>
                    {open.attachments.map((file) => {
                      const words = attachmentWords(file);
                      return (
                        <li key={file.id} className="mail-file" data-testid={`mail-attachment-${file.id}`}>
                          <span className="mail-file-name">
                            {file.filename} <span className="muted">({sizeWords(file.sizeBytes)})</span>
                          </span>
                          <span className="muted" data-testid={`mail-attachment-state-${file.id}`}>
                            {given[givenKey(open.messageId, file.id)] ?? words.text}
                          </span>
                          <span className="row">
                            <button
                              type="button"
                              className="ghost"
                              data-testid={`mail-attachment-preview-${file.id}`}
                              disabled={!words.canPreview}
                              onClick={() => setPreview({ kind: 'mail', mailboxId: open.mailboxId, messageId: open.messageId, attachmentId: file.id, name: file.filename })}
                            >
                              Preview
                            </button>
                            <button
                              type="button"
                              data-testid={`mail-attachment-release-${file.id}`}
                              disabled={!words.canRelease || busy || releaseTo === ''}
                              title="Copies the original file into the bot's folder. After that the bot can read it, change it and attach it to mail."
                              onClick={() => void release(open, file.id)}
                            >
                              {given[givenKey(open.messageId, file.id)] !== undefined ? 'Give it to a bot again' : 'Give this file to a bot'}
                            </button>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              {preview !== null && (
                <PreviewPane
                  source={preview}
                  onClose={() => {
                    setPreview(null);
                    // A preview opens the file, so "not opened yet" is no longer true of it.
                    void refreshOpen(open);
                  }}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
