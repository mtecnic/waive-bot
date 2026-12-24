import { useEffect, useState } from 'react';
import { DAV_PRESETS } from '../../../../shared/dav';
import type { DavCheckPart, DavCheckResult } from '../../../../shared/dav';
import type { MailboxConfig } from '../../../../shared/mail';
import { DAV_COPY, davChoiceOf, davDraftOf, davDraftProblem, davPresetOf, davRequestOf, davSaveOf, davSummary, withDavTick } from './davCopy';
import type { DavChoice, DavDraft } from './davCopy';

/**
 * Where the calendar and the address book of a password mailbox are, and
 * which of them bots may be allowed to use. The page sends a password it was
 * given for the check and never gets one back; whether the mailbox's own
 * password may go to a new address is asked by the system, outside this page.
 */
export function CalendarAndContacts(props: { mailbox: MailboxConfig }) {
  const { mailbox } = props;
  const id = mailbox.id;
  const { dav } = mailbox;
  const [draft, setDraft] = useState<DavDraft>(() => davDraftOf(mailbox));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [result, setResult] = useState<DavCheckResult | null>(null);
  const [choice, setChoice] = useState<DavChoice>({ calendars: [], addressBooks: [], newEntriesIn: '' });
  const [asking, setAsking] = useState(false);

  // Saved or removed: the form shows what is kept now, and a typed password does not stay on the page.
  // Compared as text, so any other change to the settings does not empty a form that is being filled in.
  const kept = JSON.stringify(davDraftOf(mailbox));
  useEffect(() => setDraft(JSON.parse(kept) as DavDraft), [kept]);

  const edit = (patch: Partial<DavDraft>): void => {
    setDraft((current) => ({ ...current, ...patch }));
    // What was found belongs to the addresses it was found at.
    setResult(null);
    setProblem(null);
    setNote(null);
  };

  const act = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setProblem(null);
    setNote(null);
    try {
      await work();
    } catch {
      setProblem(DAV_COPY.failed);
    } finally {
      setBusy(false);
    }
  };

  const check = (): Promise<void> | void => {
    const wrong = davDraftProblem(draft, dav?.ownPassword === true);
    setResult(null);
    if (wrong !== null) return setProblem(wrong);
    return act(async () => {
      const found = await window.waivebot.mail.checkDav(davRequestOf(id, draft));
      setResult(found);
      setChoice(davChoiceOf(found, mailbox));
      if (!found.ok) setProblem(found.message);
    });
  };

  const save = (): Promise<void> =>
    act(async () => {
      const first = dav === undefined;
      const done = await window.waivebot.mail.saveDav(davSaveOf(id, choice));
      if (!done.ok) return setProblem(done.message ?? DAV_COPY.failed);
      setResult(null);
      setDraft((current) => ({ ...current, password: '' }));
      setNote(first ? DAV_COPY.saved : (done.message ?? DAV_COPY.savedAgain));
    });

  const remove = (): Promise<void> =>
    act(async () => {
      await window.waivebot.mail.removeDav(id);
      setAsking(false);
      setResult(null);
      setNote(DAV_COPY.removed);
    });

  const preset = davPresetOf(mailbox);
  const usedPreset = DAV_PRESETS.find((entry) => entry.calendarUrl === draft.calendarUrl || entry.contactsUrl === draft.contactsUrl);

  const part = (found: DavCheckPart | undefined, kind: 'calendars' | 'addressBooks', heading: string) =>
    found === undefined ? null : (
      <div className="mb-dav-part">
        <p className={found.ok ? undefined : 'mb-result mb-problem'} data-testid={`mailbox-dav-${kind}-message-${id}`}>
          {found.message}
        </p>
        {found.found.length > 0 && (
          <fieldset className="mb-features">
            <legend>{heading}</legend>
            {found.found.map((entry, n) => (
              <label key={entry.href} className="mb-check">
                <input
                  type="checkbox"
                  data-testid={`mailbox-dav-${kind}-${n}-${id}`}
                  data-name={entry.name}
                  checked={choice[kind].includes(entry.href)}
                  onChange={(event) => setChoice((current) => withDavTick(current, kind, entry.href, event.target.checked))}
                />
                <span>{entry.name}</span>
                {entry.readOnly === true && <small className="muted"> ({DAV_COPY.readOnly})</small>}
              </label>
            ))}
          </fieldset>
        )}
      </div>
    );

  const writable = (result?.calendars?.found ?? []).filter((entry) => choice.calendars.includes(entry.href) && entry.readOnly !== true);

  return (
    <details className="mb-advanced mb-dav" data-testid={`mailbox-dav-${id}`}>
      <summary>
        {DAV_COPY.heading}{' '}
        <span className="muted" data-testid={`mailbox-dav-summary-${id}`}>
          {davSummary(mailbox)}
        </span>
      </summary>
      <p className="muted">
        {DAV_COPY.intro} {DAV_COPY.standards}
      </p>
      {preset === undefined && (
        <div className="row">
          {DAV_PRESETS.map((entry) => (
            <button key={entry.id} type="button" className="ghost" data-testid={`mailbox-dav-preset-${entry.id}-${id}`} disabled={busy} onClick={() => edit({ calendarUrl: entry.calendarUrl, contactsUrl: entry.contactsUrl })}>
              Fill in for {entry.name}
            </button>
          ))}
        </div>
      )}
      <label className="mb-field">
        <span>{DAV_COPY.calendarUrl}</span>
        <input data-testid={`mailbox-dav-calendar-url-${id}`} value={draft.calendarUrl} maxLength={500} spellCheck={false} disabled={busy} placeholder="https://" onChange={(event) => edit({ calendarUrl: event.target.value })} />
      </label>
      <label className="mb-field">
        <span>{DAV_COPY.contactsUrl}</span>
        <input data-testid={`mailbox-dav-contacts-url-${id}`} value={draft.contactsUrl} maxLength={500} spellCheck={false} disabled={busy} placeholder="https://" onChange={(event) => edit({ contactsUrl: event.target.value })} />
      </label>
      <p className="muted">{usedPreset !== undefined ? usedPreset.note : DAV_COPY.where}</p>
      <label className="mb-field">
        <span>{DAV_COPY.username}</span>
        <input data-testid={`mailbox-dav-username-${id}`} value={draft.username} maxLength={320} spellCheck={false} disabled={busy} placeholder={mailbox.imap?.username ?? mailbox.address} onChange={(event) => edit({ username: event.target.value })} />
        <small className="muted">{DAV_COPY.usernameHelp}</small>
      </label>
      <label className="mb-check">
        <input type="checkbox" data-testid={`mailbox-dav-own-password-${id}`} checked={draft.ownPassword} disabled={busy} onChange={(event) => edit({ ownPassword: event.target.checked, password: '' })} />
        <span>{DAV_COPY.ownPassword}</span>
      </label>
      {draft.ownPassword && (
        <label className="mb-field">
          <span>{DAV_COPY.password}</span>
          <input
            type="password"
            autoComplete="off"
            data-testid={`mailbox-dav-password-${id}`}
            value={draft.password}
            maxLength={1024}
            disabled={busy}
            placeholder={dav?.ownPassword === true ? DAV_COPY.passwordSaved : ''}
            onChange={(event) => edit({ password: event.target.value })}
          />
          <small className="muted">{DAV_COPY.passwordHelp}</small>
        </label>
      )}
      <div className="row">
        <button type="button" className="primary" data-testid={`mailbox-dav-check-${id}`} disabled={busy} onClick={() => void check()}>
          {busy ? DAV_COPY.checking : DAV_COPY.check}
        </button>
        {dav !== undefined && (
          <button type="button" className="danger" data-testid={`mailbox-dav-remove-${id}`} disabled={busy} onClick={() => setAsking(!asking)}>
            {DAV_COPY.remove}
          </button>
        )}
      </div>
      {asking && dav !== undefined && (
        <div className="mb-confirm" data-testid={`mailbox-dav-remove-ask-${id}`}>
          <p>{DAV_COPY.removeAsk}</p>
          <div className="row">
            <button type="button" className="danger" data-testid={`mailbox-dav-remove-confirm-${id}`} disabled={busy} onClick={() => void remove()}>
              Remove
            </button>
            <button type="button" onClick={() => setAsking(false)}>
              Keep it
            </button>
          </div>
        </div>
      )}
      {problem !== null && (
        <p className="mb-result mb-problem" role="alert" data-testid={`mailbox-dav-problem-${id}`}>
          {problem}
        </p>
      )}
      {part(result?.calendars, 'calendars', DAV_COPY.chooseCalendars)}
      {result?.ok === true && choice.calendars.length > 0 && (
        <label className="mb-field">
          <span>{DAV_COPY.into}</span>
          <select data-testid={`mailbox-dav-into-${id}`} value={choice.newEntriesIn} disabled={busy} onChange={(event) => setChoice((current) => ({ ...current, newEntriesIn: event.target.value }))}>
            <option value="">{DAV_COPY.nowhere}</option>
            {writable.map((entry) => (
              <option key={entry.href} value={entry.href}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {part(result?.contacts, 'addressBooks', DAV_COPY.chooseBooks)}
      {result?.ok === true && (
        <div className="row">
          <button type="button" className="primary" data-testid={`mailbox-dav-save-${id}`} disabled={busy || choice.calendars.length + choice.addressBooks.length === 0} onClick={() => void save()}>
            {DAV_COPY.save}
          </button>
        </div>
      )}
      {note !== null && (
        <p className="muted" role="status" data-testid={`mailbox-dav-note-${id}`}>
          {note}
        </p>
      )}
      <small className="muted">
        {DAV_COPY.limits} {DAV_COPY.untested}
      </small>
    </details>
  );
}
