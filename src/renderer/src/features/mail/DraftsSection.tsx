import { useCallback, useEffect, useState } from 'react';
import type { BotDefinition } from '../../../../shared/bots';
import type { MailboxConfig, MailDraft } from '../../../../shared/mail';
import { sizeWords } from './approvalText';
import { DRAFT_STATE_COPY, draftEditOf, formOf, sendBlocked } from './mailLogic';
import type { DraftForm } from './mailLogic';

function sameForm(a: DraftForm, b: DraftForm): boolean {
  return a.to === b.to && a.cc === b.cc && a.bcc === b.bcc && a.subject === b.subject && a.text === b.text;
}

function DraftCard(props: { draft: MailDraft; mailbox: MailboxConfig | undefined; botName: string | undefined; onChanged: () => void }) {
  const { draft, mailbox, botName, onChanged } = props;
  const [form, setForm] = useState<DraftForm>(() => formOf(draft));
  const [removed, setRemoved] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A bot may rewrite its draft while the page is open: what is shown is then what is stored.
  useEffect(() => {
    setForm(formOf(draft));
    setRemoved([]);
  }, [draft]);

  const dirty = !sameForm(form, formOf(draft)) || removed.length > 0;
  const locked = draft.state === 'sent';
  const blocked = sendBlocked(draft, dirty);

  const act = async (work: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    try {
      setMessage(await work());
    } catch (err) {
      // The app's own sentence about why a draft could not be saved (a bad address, a mailbox that is gone).
      setMessage(err instanceof Error && err.message !== '' ? err.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : 'That did not work. Nothing was sent.');
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  const save = (): Promise<void> =>
    act(async () => {
      const edit = draftEditOf(draft, form, removed);
      if (!edit.ok) return edit.message;
      await window.waivebot.mail.saveDraft(edit.edit);
      return 'Saved. If this was waiting for your yes, it has to be asked for again as it is now.';
    });

  const askToSend = (): Promise<void> =>
    act(async () => {
      const result = await window.waivebot.mail.requestSend(draft.id);
      if (result.state === 'sent') return 'Sent.';
      if (result.state === 'asked') return 'Look in Approvals: the whole message is shown there, and it is sent when you say yes.';
      return result.message ?? 'This draft cannot be sent as it is.';
    });

  const discard = (): Promise<void> =>
    act(async () => {
      await window.waivebot.mail.discardDraft(draft.id);
      return null;
    });

  const field = (key: keyof DraftForm, label: string) => (
    <label className="mail-field">
      <span>{label}</span>
      <input data-testid={`mail-draft-${key}-${draft.id}`} value={form[key]} disabled={locked || busy} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </label>
  );

  return (
    <li className="card mail-draft" data-testid={`mail-draft-${draft.id}`}>
      <div className="card-head">
        <strong>{draft.subject === '' ? '(no subject)' : draft.subject}</strong>
        <span className={`mail-state mail-state-${draft.state}`} data-testid={`mail-draft-state-${draft.id}`}>
          {DRAFT_STATE_COPY[draft.state]}
        </span>
        <span className="spacer" />
        <span className="muted">
          {botName !== undefined ? `Written by ${botName}` : 'Written by you'} · from {mailbox?.address ?? 'a mailbox that is no longer connected'}
        </span>
      </div>
      {draft.note !== undefined && <p className="muted">{draft.note}</p>}
      {field('to', 'To')}
      {field('cc', 'Cc (copy)')}
      {field('bcc', 'Bcc (hidden copy)')}
      {field('subject', 'Subject')}
      <label className="mail-field">
        <span>Text</span>
        <textarea data-testid={`mail-draft-text-${draft.id}`} rows={8} value={form.text} disabled={locked || busy} onChange={(e) => setForm({ ...form, text: e.target.value })} />
      </label>
      {draft.attachments.length > 0 && (
        <ul className="mail-draft-files">
          {draft.attachments.map((file) => (
            <li key={file.sha256} className={removed.includes(file.sha256) ? 'mail-file-removed' : undefined}>
              <span>
                {file.name} <span className="muted">({sizeWords(file.sizeBytes)})</span>
              </span>
              <span className="mono muted mail-hash">{file.sha256}</span>
              {!locked && (
                <button type="button" className="ghost" disabled={busy} onClick={() => setRemoved(removed.includes(file.sha256) ? removed.filter((hash) => hash !== file.sha256) : [...removed, file.sha256])}>
                  {removed.includes(file.sha256) ? 'Keep' : 'Take off'}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {message !== null && (
        <p className="mail-notice" role="status" data-testid={`mail-draft-message-${draft.id}`}>
          {message}
        </p>
      )}
      {!locked && (
        <div className="row">
          <button type="button" data-testid="mail-draft-save" disabled={busy || !dirty} onClick={() => void save()}>
            Save changes
          </button>
          <button type="button" className="primary" data-testid="mail-draft-ask-send" disabled={busy || blocked !== null} title={blocked ?? 'You are shown the whole message in Approvals before anything is sent.'} onClick={() => void askToSend()}>
            Ask to send
          </button>
          <span className="spacer" />
          <button type="button" className="danger" data-testid="mail-draft-discard" disabled={busy} onClick={() => void discard()}>
            Discard
          </button>
        </div>
      )}
      {!locked && blocked !== null && <p className="muted">{blocked}</p>}
    </li>
  );
}

/** Drafts written by bots or by the owner. Nothing here sends: "Ask to send" raises the same request a bot's send does. */
export function DraftsSection(props: { mailboxes: MailboxConfig[]; bots: BotDefinition[] }) {
  const [drafts, setDrafts] = useState<MailDraft[]>([]);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setDrafts(await window.waivebot.mail.listDrafts());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    return window.waivebot.mail.onChanged(() => void load());
  }, [load]);

  return (
    <div className="mail-drafts">
      <p className="muted">A draft is not sent. To send one, ask here or let the bot ask: either way you are shown the whole message in Approvals first.</p>
      {failed && <p className="mail-notice">The drafts could not be listed just now.</p>}
      {drafts.length === 0 && !failed && (
        <p className="muted" data-testid="mail-drafts-empty">
          There are no drafts.
        </p>
      )}
      <ul className="card-list">
        {drafts.map((draft) => (
          <DraftCard
            key={draft.id}
            draft={draft}
            mailbox={props.mailboxes.find((mailbox) => mailbox.id === draft.mailboxId)}
            botName={draft.botId === undefined ? undefined : (props.bots.find((bot) => bot.id === draft.botId)?.name ?? 'a bot that no longer exists')}
            onChanged={() => void load()}
          />
        ))}
      </ul>
    </div>
  );
}
