import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoogleSheetsConnector } from '../../../../shared/connectors';
import { SHEETS_MAX_SPREADSHEETS } from '../../../../shared/connectors';
import { nameInQuotes, SHEET_LINK_EXAMPLE, sheetLink, SHEETS_UNASKED_ROWS_A_DAY, shownInFull, spreadsheetName } from '../../../../shared/googleSheets';
import type { Settings } from '../../../../shared/settings';
import { OVERRIDE_LABEL } from '../safety/cardModel';
import { BotGrants } from './BotGrants';
import { botsUsing, removeConnector, saveConnector, uniqueConnectorId } from './model';

/** How this ready-made connection is called and what is said about it, on the list of what can be connected and on its page. */
export const GOOGLE_SHEETS_CHOICE = {
  name: 'Google Sheets',
  about: 'Spreadsheets you keep in Google Sheets, one by one. Bots can read and search the ones you add and, if you allow it, ask to add rows or change cells.',
} as const;

/** What stands beside "Bots may add rows here without asking": what it can lead to, and when the app asks all the same. */
export const TICK_NOTE =
  `Careful: if this spreadsheet is shared, a bot that was tricked could write private things there for those people to read. At most ${String(SHEETS_UNASKED_ROWS_A_DAY)} rows a day go in this way; after that the app asks again. ` +
  'It also asks when a value looks like a formula, holds characters nobody can see, or is nothing but blanks. This is only for adding rows, not for changing cells. It also holds back what else your bots may do: see below.';

/** For all the ticks together: whom they count for, what ends them, and what the rule on risky combinations (shared/trifecta.ts) then holds back. */
export const TICKS_COUNT_FOR =
  'Such a tick counts for every bot you let use this connection below, also when it works while you are away. It ends when you sign in again or sign out, and when you switch changes off or remove the spreadsheet.';
export const TICKS_HOLD_BACK =
  'With a tick these bots read what other people write, see private things and can pass them on without asking you. So the app holds them back elsewhere: on Discord, Telegram and Slack they answer in words only, also to you; they ask before each web page, and their commands and their browser get no internet; and every email waits for your OK, even where a standing rule would have let it through. ' +
  `This is not so for a bot where you ticked “${OVERRIDE_LABEL}” on its page.`;

export interface GoogleSheetsEditorProps {
  settings: Settings;
  /** Saves settings; false when the save failed. */
  saveSettings: (next: Settings) => Promise<boolean>;
  /** Absent to set up a new connection. */
  saved?: GoogleSheetsConnector;
  onSaved: (connectorId: string) => void;
  onClose: () => void;
}

const NOT_SAVED = 'The change could not be saved. Please try again.';

/**
 * Google Sheets: signing in, which spreadsheets, which bots, and whether
 * they may ask for changes. The list of spreadsheets is the whole reach of
 * the connection, and this page is the only place where it is changed.
 *
 * The tick "Bots may add rows here without asking" is not saved with the rest:
 * it has a call of its own, and the main process leaves out one that comes in
 * any other way (main/sheetTicks.ts).
 */
export function GoogleSheetsEditor({ settings, saveSettings, saved, onSaved, onClose }: GoogleSheetsEditorProps) {
  const [name, setName] = useState(saved?.name ?? GOOGLE_SHEETS_CHOICE.name);
  const [changes, setChanges] = useState(saved?.allowChanges ?? false);
  const [signedIn, setSignedIn] = useState(false);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState<'none' | 'saving' | 'signing-in' | 'looking-up'>('none');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // A sign-in or a look-up can take minutes. What is saved afterwards is put into the settings as they are by then.
  const latest = useRef(settings);
  useEffect(() => {
    latest.current = settings;
  }, [settings]);

  const savedId = saved?.id;
  const savedChanges = saved?.allowChanges;
  const anyBot = settings.bots[0]?.id ?? 'none';
  const allowed = new Set(saved !== undefined ? botsUsing(settings, saved) : []);
  const full = (saved?.spreadsheets.length ?? 0) >= SHEETS_MAX_SPREADSHEETS;

  // Only yes or no ever comes back. A sign-in for reading only counts as none once changes are allowed, and the other way round.
  const refresh = useCallback(async (): Promise<boolean> => {
    const has = savedId !== undefined && (await window.waivebot.connectors.hasSecret(savedId, anyBot).catch(() => false));
    setSignedIn(has);
    return has;
  }, [savedId, anyBot]);
  useEffect(() => {
    void refresh();
  }, [refresh, savedChanges]);

  const say = (ok: boolean, text: string): void => setNote({ ok, text });

  /** Stores the connection as it is by now, with one thing changed. */
  const store = async (id: string, change: (now: GoogleSheetsConnector) => GoogleSheetsConnector, bots?: readonly string[]): Promise<boolean> => {
    const now = latest.current.connectors.find((entry): entry is GoogleSheetsConnector => entry.id === id && entry.kind === 'google-sheets');
    if (now === undefined) return false;
    const next = saveConnector(latest.current, change(now), bots ?? botsUsing(latest.current, now));
    if (!(await saveSettings(next))) return false;
    latest.current = next;
    return true;
  };

  /** Saves the name and what bots may do. Null when that did not work; the reason is on the page. */
  const saveForm = async (): Promise<string | null> => {
    if (name.trim() === '') {
      say(false, 'Give the connection a name.');
      return null;
    }
    if (savedId !== undefined) {
      if (await store(savedId, (now) => ({ ...now, name: name.trim(), allowChanges: changes }))) return savedId;
      say(false, NOT_SAVED);
      return null;
    }
    const id = uniqueConnectorId(latest.current.connectors.map((entry) => entry.id), name);
    const next = saveConnector(latest.current, { kind: 'google-sheets', id, name: name.trim(), enabled: true, spreadsheets: [], allowChanges: changes }, []);
    if (!(await saveSettings(next))) {
      say(false, NOT_SAVED);
      return null;
    }
    latest.current = next;
    onSaved(id);
    return id;
  };

  const run = async (what: typeof busy, work: () => Promise<void>): Promise<void> => {
    if (busy !== 'none') return;
    setBusy(what);
    setNote(null);
    try {
      await work();
    } finally {
      setBusy('none');
    }
  };

  const signIn = (): Promise<void> =>
    run('signing-in', async () => {
      const id = await saveForm();
      if (id === null) return;
      const ticked = latest.current.connectors.some((entry) => entry.id === id && entry.kind === 'google-sheets' && entry.spreadsheets.some((sheet) => sheet.addRowsUnasked === true));
      const result = await window.waivebot.connectors.sheetsSignIn(id).catch(() => ({ ok: false, message: 'The sign-in could not be started. Please try again.' }));
      setSignedIn(await window.waivebot.connectors.hasSecret(id, anyBot).catch(() => false));
      if (result.ok) say(true, ticked ? 'You are signed in. Bots ask again before they add rows: set the ticks below again where you want them.' : 'You are signed in. Now add the spreadsheets that bots may use.');
      else say(false, result.message ?? 'The sign-in did not finish. Nothing was saved.');
    });

  const save = (): Promise<void> =>
    run('saving', async () => {
      const id = await saveForm();
      if (id === null) return;
      const has = await window.waivebot.connectors.hasSecret(id, anyBot).catch(() => false);
      setSignedIn(has);
      if (!has) return say(false, 'Saved. Bots cannot use it until you sign in with Google above.');
      // The check runs as a bot that may use the connection: for any other one it is refused, as it should be.
      const now = latest.current.connectors.find((entry) => entry.id === id);
      const checkAs = now === undefined ? undefined : botsUsing(latest.current, now)[0];
      if (checkAs === undefined) return say(true, 'Saved. Tick a bot above to let it use this connection.');
      const result = await window.waivebot.connectors.verify(id, checkAs).catch(() => null);
      if (result === null) say(false, 'Saved. The check could not be run. Press the button again to repeat it.');
      else say(result.ok, result.ok ? `Saved, and it works. ${result.message}` : `Saved, but it does not work yet. ${result.message}`);
    });

  const signOut = (): Promise<void> =>
    run('saving', async () => {
      if (savedId === undefined) return;
      await window.waivebot.connectors.sheetsSignOut(savedId).catch(() => undefined);
      if (await refresh()) say(false, 'Signing out did not work. Please try again.');
      else say(true, 'Signed out. The app has forgotten the sign-in. You can also take the access back in your Google account.');
    });

  const add = (): Promise<void> =>
    run('looking-up', async () => {
      if (savedId === undefined) return;
      const found = await window.waivebot.connectors.sheetsLookUp(savedId, link).catch(() => null);
      if (found === null) return say(false, 'The link could not be looked up. Please try again.');
      if (!found.ok) return say(false, found.message);
      const { id, title, tabs } = found;
      const there = latest.current.connectors.find((entry) => entry.id === savedId);
      const already = there?.kind === 'google-sheets' ? there.spreadsheets.find((sheet) => sheet.id === id) : undefined;
      if (already !== undefined) return say(false, `This spreadsheet is in the list already, as ${nameInQuotes(already.name)}.`);
      const stored = await store(savedId, (now) => ({ ...now, spreadsheets: [...now.spreadsheets, { id, name: spreadsheetName(title, now.spreadsheets.map((sheet) => sheet.name)), tabs }] }));
      if (!stored) return say(false, NOT_SAVED);
      setLink('');
      say(true, `Added ${nameInQuotes(title)}.`);
    });

  /** The name and the tabs as they are now. A name a bot knows changes only here, when the owner asks for it. */
  const lookAgain = (sheetId: string): Promise<void> =>
    run('looking-up', async () => {
      if (savedId === undefined) return;
      const found = await window.waivebot.connectors.sheetsLookUp(savedId, sheetLink(sheetId)).catch(() => null);
      if (found === null) return say(false, 'The spreadsheet could not be looked up. Please try again.');
      if (!found.ok) return say(false, found.message);
      const stored = await store(savedId, (now) => ({
        ...now,
        spreadsheets: now.spreadsheets.map((sheet) => (sheet.id !== sheetId ? sheet : { ...sheet, name: spreadsheetName(found.title, now.spreadsheets.filter((other) => other.id !== sheetId).map((other) => other.name)), tabs: found.tabs })),
      }));
      say(stored, stored ? 'The name and the tabs are up to date.' : NOT_SAVED);
    });

  const letAddRows = (sheetId: string, on: boolean): Promise<void> =>
    run('saving', async () => {
      if (savedId === undefined) return;
      const result = await window.waivebot.connectors.sheetsLetAddRows(savedId, sheetId, on).catch(() => ({ ok: false, message: NOT_SAVED }));
      if (!result.ok) say(false, result.message ?? NOT_SAVED);
      else say(true, on ? 'Saved. Bots add rows to this spreadsheet without asking you.' : 'Saved. Bots ask you again before they add rows to this spreadsheet.');
    });

  const removeSheet = (sheetId: string): Promise<void> =>
    run('saving', async () => {
      if (savedId === undefined) return;
      const stored = await store(savedId, (now) => ({ ...now, spreadsheets: now.spreadsheets.filter((sheet) => sheet.id !== sheetId) }));
      say(stored, stored ? 'Removed from the list. The spreadsheet itself is not touched.' : NOT_SAVED);
    });

  const remove = (): Promise<void> =>
    run('saving', async () => {
      if (savedId === undefined) return;
      if (await saveSettings(removeConnector(latest.current, savedId))) onClose();
      else say(false, 'The connection could not be deleted. Please try again.');
    });

  const idle = busy === 'none';
  return (
    <form
      className="connector-editor"
      data-testid="sheets-editor"
      data-connector-id={savedId}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>{saved?.name ?? GOOGLE_SHEETS_CHOICE.name}</h3>
      <p className="muted">{GOOGLE_SHEETS_CHOICE.about}</p>

      <fieldset className="connector-group">
        <legend>What bots may do</legend>
        <label className="connector-field">
          Name of this connection
          <input data-testid="preset-name" value={name} maxLength={80} autoComplete="off" onChange={(e) => setName(e.target.value)} />
        </label>
        <p className="muted">Bots you tick below can read and search the spreadsheets in your list without asking.</p>
        <label className="connector-check">
          <input type="checkbox" data-testid="preset-changes" checked={changes} disabled={!idle} onChange={(e) => setChanges(e.target.checked)} />
          <span>
            Let bots ask for changes
            <span className="muted connector-check-note">They can then ask to add rows and to change cells. You see the exact values first, and for a cell also what it holds now. Only for adding rows you can choose, for each spreadsheet below, not to be asked. They can never delete, clear, format or share anything. Switching this on or off needs a new sign-in with Google.</span>
          </span>
        </label>
      </fieldset>

      <fieldset className="connector-group">
        <legend>Your Google account</legend>
        <p className="muted">
          You sign in on Google&apos;s own page in your browser. Google can only give a permission for all your spreadsheets: {changes ? 'to see, edit, create and delete them' : 'to see them, without changing anything'}. This app uses it for the spreadsheets in the list below and for no others, {changes ? 'and only to read, to add rows and to change cells' : 'and only to read'}.
        </p>
        <div className="row">
          <span className={signedIn ? 'connector-ok' : 'connector-warning-inline'} data-testid="sheets-signed-in" data-signed-in={signedIn ? 'yes' : 'no'}>
            {signedIn ? 'Signed in' : 'Not signed in'}
          </span>
          <button type="button" className={signedIn ? '' : 'primary'} data-testid="sheets-sign-in" disabled={!idle} onClick={() => void signIn()}>
            {busy === 'signing-in' ? 'Waiting for your browser…' : signedIn ? 'Sign in again' : 'Sign in with Google'}
          </button>
          {busy === 'signing-in' && (
            <button type="button" data-testid="sheets-sign-in-cancel" onClick={() => void window.waivebot.mail.cancelOAuth().catch(() => undefined)}>
              Cancel
            </button>
          )}
          {signedIn && idle && (
            <button type="button" className="ghost" data-testid="sheets-sign-out" onClick={() => void signOut()}>
              Sign out
            </button>
          )}
        </div>
      </fieldset>

      {saved !== undefined && (
        <fieldset className="connector-group">
          <legend>Spreadsheets</legend>
          <p className="muted">Only these can be reached, and only you can change this list. At most {SHEETS_MAX_SPREADSHEETS}.</p>
          {saved.spreadsheets.length > 0 && (
            <ul className="connector-bots" data-testid="sheets-list">
              {saved.spreadsheets.map((sheet) => (
                <li key={sheet.id} data-testid="sheets-row">
                  <div className="row">
                    <strong>
                      <bdi>{shownInFull(sheet.name)}</bdi>
                    </strong>
                    <span className="spacer" />
                    <button type="button" className="ghost" data-testid="sheets-look-again" disabled={!idle || !signedIn} onClick={() => void lookAgain(sheet.id)}>
                      Look up again
                    </button>
                    <button type="button" className="ghost" data-testid="sheets-remove" disabled={!idle} onClick={() => void removeSheet(sheet.id)}>
                      Remove
                    </button>
                  </div>
                  <span className="muted" data-testid="sheets-tabs">
                    {sheet.tabs.length === 1 ? 'Tab: ' : 'Tabs: '}
                    {sheet.tabs.map((tab, index) => (
                      <span key={index}>
                        {index > 0 && ', '}
                        <bdi>{nameInQuotes(tab, 100)}</bdi>
                      </span>
                    ))}
                  </span>
                  {saved.allowChanges && (
                    <label className="connector-check">
                      <input
                        type="checkbox"
                        data-testid="sheets-add-unasked"
                        checked={sheet.addRowsUnasked === true}
                        disabled={!idle || (!signedIn && sheet.addRowsUnasked !== true)}
                        onChange={(e) => void letAddRows(sheet.id, e.target.checked)}
                      />
                      <span>
                        Bots may add rows here without asking
                        <span className="muted connector-check-note">{TICK_NOTE}</span>
                      </span>
                    </label>
                  )}
                </li>
              ))}
            </ul>
          )}
          {saved.allowChanges && saved.spreadsheets.length > 0 && (
            <>
              <p className="muted">{TICKS_COUNT_FOR}</p>
              <p className="muted" data-testid="sheets-tick-holds-back">
                {TICKS_HOLD_BACK}
              </p>
            </>
          )}
          {!signedIn && <p className="muted">Sign in first. Then you can add spreadsheets here.</p>}
          {full ? (
            <p className="muted">The list is full. Remove a spreadsheet to add another one.</p>
          ) : (
            <label className="connector-field">
              Link of a spreadsheet
              <span className="row">
                <input
                  data-testid="sheets-link"
                  className="mono"
                  value={link}
                  maxLength={2048}
                  placeholder={SHEET_LINK_EXAMPLE}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={!signedIn}
                  onChange={(e) => setLink(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    if (link.trim() !== '') void add();
                  }}
                />
                <button type="button" data-testid="sheets-add" disabled={!idle || !signedIn || link.trim() === ''} onClick={() => void add()}>
                  {busy === 'looking-up' ? 'Looking it up…' : 'Add'}
                </button>
              </span>
              <span className="muted">Open the spreadsheet in your browser and copy the whole address.</span>
            </label>
          )}
        </fieldset>
      )}

      {saved !== undefined && (
        <BotGrants
          bots={settings.bots}
          allowed={allowed}
          disabled={!idle}
          onToggle={(botId, on) => {
            const next = new Set(allowed);
            if (on) next.add(botId);
            else next.delete(botId);
            void run('saving', async () => {
              if (!(await store(saved.id, (now) => now, [...next]))) say(false, NOT_SAVED);
            });
          }}
        />
      )}

      {note !== null && (
        <p className={note.ok ? 'connector-ok' : 'connector-error'} data-testid="connector-note" role="status">
          {note.text}
        </p>
      )}

      <div className="row connector-actions">
        {saved !== undefined && (
          <button type="submit" className="primary" data-testid="preset-save" disabled={!idle}>
            {busy === 'saving' ? 'Checking…' : 'Save and check'}
          </button>
        )}
        <button type="button" onClick={onClose}>
          Close
        </button>
        <span className="spacer" />
        {saved !== undefined && !confirmDelete && (
          <button type="button" className="danger" data-testid="connector-delete" disabled={!idle} onClick={() => setConfirmDelete(true)}>
            Delete
          </button>
        )}
        {confirmDelete && (
          <>
            <span className="muted">Delete this connection and its sign-in? Your spreadsheets are not touched.</span>
            <button type="button" className="danger" data-testid="connector-delete-confirm" disabled={!idle} onClick={() => void remove()}>
              Yes, delete it
            </button>
            <button type="button" onClick={() => setConfirmDelete(false)}>
              Keep it
            </button>
          </>
        )}
      </div>
    </form>
  );
}
