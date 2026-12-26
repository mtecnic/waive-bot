import { useCallback, useEffect, useRef, useState } from 'react';
import type { QuickBooksConnector } from '../../../../shared/connectors';
import { shownInFull } from '../../../../shared/googleSheets';
import type { OkMessage, QuickbooksSignOutResult, QuickbooksStatus } from '../../../../shared/ipc';
import { QUICKBOOKS_DEVELOPER_SITE, QUICKBOOKS_RETURN_TO } from '../../../../shared/quickbooks';
import type { Books } from '../../../../shared/quickbooks';
import type { Settings } from '../../../../shared/settings';
import { BotGrants } from './BotGrants';
import { botsUsing, removeConnector, saveConnector, uniqueConnectorId } from './model';

/** How this ready-made connection is called and what is said about it, on the list of what can be connected and on its page. */
export const QUICKBOOKS_CHOICE = {
  name: 'QuickBooks',
  about: 'Your books in QuickBooks Online. Bots can look up customers, invoices, bills and accounts and read four reports. They can change nothing.',
} as const;

const KEYS_ARE_UNDER: Readonly<Record<Books, string>> = { test: 'Development', real: 'Production' };

/** Said next to the bots, because it is decided there: with whom the numbers are shared is a matter of the model a bot uses. */
export const WHERE_IT_GOES =
  'What a bot reads here goes to the model that bot uses. With a model on this computer it stays here. With a hosted model, names, amounts and notes from your books go to that service.';

export interface QuickBooksEditorProps {
  settings: Settings;
  /** Saves settings; false when the save failed. */
  saveSettings: (next: Settings) => Promise<boolean>;
  /** Absent to set up a new connection. */
  saved?: QuickBooksConnector;
  onSaved: (connectorId: string) => void;
  onClose: () => void;
}

const NOT_SAVED = 'The change could not be saved. Please try again.';
const SIGNED_OUT: QuickbooksStatus = { signedIn: false };
const CLIENT_ID = /^[A-Za-z0-9_-]{8,256}$/;

/**
 * QuickBooks: the owner's own app at Intuit, signing in, and which bots.
 *
 * Intuit sends nobody back to a program on this computer when real books are
 * concerned. The owner lands on a page of Intuit's, copies its address and
 * pastes it here; the main process takes it from there. The page never sees
 * a key or a sign-in that is saved, only whether there is one and what the
 * company is called.
 */
export function QuickBooksEditor({ settings, saveSettings, saved, onSaved, onClose }: QuickBooksEditorProps) {
  const [name, setName] = useState(saved?.name ?? QUICKBOOKS_CHOICE.name);
  const [books, setBooks] = useState<Books>(saved?.books ?? 'test');
  const [clientId, setClientId] = useState(saved?.clientId ?? '');
  const [secret, setSecret] = useState('');
  const [hasSecret, setHasSecret] = useState(false);
  const [status, setStatus] = useState<QuickbooksStatus>(SIGNED_OUT);
  const [address, setAddress] = useState('');
  /** The address was the right one; what is left of the sign-in is between the app and Intuit. */
  const [handedOver, setHandedOver] = useState(false);
  /** Cancel was pressed. What Intuit was asked by then is still waited for, so that nothing is left there. */
  const [cancelling, setCancelling] = useState(false);
  const [showSteps, setShowSteps] = useState(saved?.clientId === undefined);
  const [busy, setBusy] = useState<'none' | 'saving' | 'signing-in'>('none');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The owner has read that this sign-in could not be ended. Deleting the connection goes ahead all the same then. */
  const toldNotEnded = useRef(false);

  // A sign-in can take minutes. What is saved afterwards is put into the settings as they are by then.
  const latest = useRef(settings);
  useEffect(() => {
    latest.current = settings;
  }, [settings]);

  const savedId = saved?.id;
  const allowed = new Set(saved !== undefined ? botsUsing(settings, saved) : []);

  // Yes or no, and the name of the company. With other books or another client id both read as "no".
  const refresh = useCallback(async (id: string | undefined): Promise<QuickbooksStatus> => {
    const now = id === undefined ? SIGNED_OUT : await window.waivebot.connectors.quickbooksStatus(id).catch(() => SIGNED_OUT);
    setStatus(now);
    setHasSecret(id !== undefined && (await window.waivebot.connectors.hasOAuthClientSecret(id).catch(() => false)));
    return now;
  }, []);
  /** A sign-in under way, until it has ended, and then how. The owner may have started it, looked at something else, and come back with the address. */
  const watching = useRef(false);
  const watch = useCallback(
    async (id: string, ends: Promise<OkMessage | null>): Promise<void> => {
      watching.current = true;
      setHandedOver(false);
      setCancelling(false);
      setBusy('signing-in');
      try {
        const result = await ends;
        setAddress('');
        await refresh(id);
        if (result === null) return;
        setNote(result.ok ? { ok: true, text: 'You are signed in. Tick the bots that may read these books.' } : { ok: false, text: result.message ?? 'The sign-in did not finish. Nothing was saved.' });
      } finally {
        watching.current = false;
        setBusy('none');
      }
    },
    [refresh],
  );
  useEffect(() => {
    void refresh(savedId).then((now) => {
      if (savedId !== undefined && now.waiting === true && !watching.current) void watch(savedId, window.waivebot.connectors.quickbooksSignInEnds(savedId).catch(() => null));
    });
  }, [refresh, watch, savedId, saved?.books, saved?.clientId]);

  const say = (ok: boolean, text: string): void => setNote({ ok, text });

  /** Stores the connection as it is by now, with one thing changed. */
  const store = async (id: string, change: (now: QuickBooksConnector) => QuickBooksConnector, bots?: readonly string[]): Promise<boolean> => {
    const now = latest.current.connectors.find((entry): entry is QuickBooksConnector => entry.id === id && entry.kind === 'quickbooks');
    if (now === undefined) return false;
    const next = saveConnector(latest.current, change(now), bots ?? botsUsing(latest.current, now));
    if (!(await saveSettings(next))) return false;
    latest.current = next;
    return true;
  };

  /** Saves the form, and the secret if one was entered. Null when that did not work; the reason is on the page. */
  const saveForm = async (): Promise<string | null> => {
    const wrong = (text: string): null => {
      say(false, text);
      return null;
    };
    if (name.trim() === '') return wrong('Give the connection a name.');
    const client = clientId.trim();
    if (client !== '' && !CLIENT_ID.test(client)) return wrong('That does not look like a client id. Copy it whole from your app at Intuit: letters and digits, no spaces.');
    const fields = { name: name.trim(), books, ...(client !== '' ? { clientId: client } : {}) };
    let id = savedId;
    if (id === undefined) {
      id = uniqueConnectorId(latest.current.connectors.map((entry) => entry.id), name);
      const next = saveConnector(latest.current, { kind: 'quickbooks', id, enabled: true, ...fields }, []);
      if (!(await saveSettings(next))) return wrong(NOT_SAVED);
      latest.current = next;
      onSaved(id);
    } else if (!(await store(id, (now) => ({ kind: 'quickbooks', id: now.id, enabled: now.enabled, ...fields })))) {
      return wrong(NOT_SAVED);
    }
    if (secret.trim() !== '') {
      if (client === '') return wrong('Saved, but not the client secret: enter the client id as well.');
      try {
        await window.waivebot.connectors.setOAuthClientSecret(id, secret.trim());
      } catch {
        return wrong('The client secret could not be saved. Copy it whole from your app at Intuit, and check that secure storage is available on this computer.');
      }
      setSecret('');
      setHasSecret(true);
    }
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
      setAddress('');
      toldNotEnded.current = false;
      await watch(id, window.waivebot.connectors.quickbooksSignIn(id).catch(() => ({ ok: false, message: 'The sign-in could not be started. Please try again.' })));
    });

  /** Hands the address over. When it was the right one, the sign-in above goes on and says how it ended. */
  const paste = async (): Promise<void> => {
    if (savedId === undefined) return;
    setNote(null);
    const result = await window.waivebot.connectors.quickbooksPaste(savedId, address).catch(() => ({ ok: false, message: 'The address could not be taken over. Please try again.' }));
    if (result.ok) setHandedOver(true);
    else say(false, result.message ?? 'That is not the right address.');
  };

  const save = (): Promise<void> =>
    run('saving', async () => {
      const id = await saveForm();
      if (id === null) return;
      if (!(await refresh(id)).signedIn) return say(false, 'Saved. Bots cannot use it until you sign in with Intuit above.');
      // The check runs as a bot that may use the connection: for any other one it is refused, as it should be.
      const now = latest.current.connectors.find((entry) => entry.id === id);
      const checkAs = now === undefined ? undefined : botsUsing(latest.current, now)[0];
      if (checkAs === undefined) return say(true, 'Saved. Tick a bot above to let it use this connection.');
      const result = await window.waivebot.connectors.verify(id, checkAs).catch(() => null);
      // The check may have been the first to hear that Intuit no longer accepts the sign-in.
      await refresh(id);
      if (result === null) say(false, 'Saved. The check could not be run. Press the button again to repeat it.');
      else say(result.ok, result.ok ? `Saved, and it works. ${result.message}` : `Saved, but it does not work yet. ${result.message}`);
    });

  const endSignIn = (id: string): Promise<QuickbooksSignOutResult> => window.waivebot.connectors.quickbooksSignOut(id).catch(() => ({ ok: false, message: 'Signing out did not work. Please try again.' }));

  const signOut = (): Promise<void> =>
    run('saving', async () => {
      if (savedId === undefined) return;
      const result = await endSignIn(savedId);
      if ((await refresh(savedId)).signedIn || !result.ok) say(false, result.message ?? 'Signing out did not work. Please try again.');
      else say(true, result.message ?? 'Signed out.');
    });

  const remove = (): Promise<void> =>
    run('saving', async () => {
      if (savedId === undefined) return;
      // Ended at Intuit too: once the connection is gone, nobody here knows the sign-in any more that would have to be ended.
      // When that did not work, the owner hears it while there is still a page to say it on.
      if (status.signedIn && !toldNotEnded.current) {
        const result = await endSignIn(savedId);
        if (!result.ok || result.atIntuit === 'not-confirmed') {
          toldNotEnded.current = true;
          await refresh(savedId);
          setConfirmDelete(false);
          return say(false, `${result.message ?? ''} The connection is still here: press Delete again to remove it.`.trim());
        }
      }
      if (await saveSettings(removeConnector(latest.current, savedId))) onClose();
      else say(false, 'The connection could not be deleted. Please try again.');
    });

  const idle = busy === 'none';
  const changed = saved !== undefined && (books !== saved.books || clientId.trim() !== (saved.clientId ?? ''));
  const signedIn = status.signedIn && !changed;
  const lapsed = signedIn && status.signedIn && status.lapsed === true;
  const under = KEYS_ARE_UNDER[books];
  return (
    <form
      className="connector-editor"
      data-testid="quickbooks-editor"
      data-connector-id={savedId}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>{saved?.name ?? QUICKBOOKS_CHOICE.name}</h3>
      <p className="muted">{QUICKBOOKS_CHOICE.about}</p>

      <fieldset className="connector-group">
        <legend>Which books</legend>
        <label className="connector-field">
          Name of this connection
          <input data-testid="preset-name" value={name} maxLength={80} autoComplete="off" onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="connector-check">
          <input type="radio" name="quickbooks-books" data-testid="quickbooks-books-test" checked={books === 'test'} disabled={!idle} onChange={() => setBooks('test')} />
          <span>
            Intuit&apos;s test company
            <span className="muted connector-check-note">Made-up customers and invoices to try things with. It is free and comes with your developer account. Start here.</span>
          </span>
        </label>
        <label className="connector-check">
          <input type="radio" name="quickbooks-books" data-testid="quickbooks-books-real" checked={books === 'real'} disabled={!idle} onChange={() => setBooks('real')} />
          <span>
            My real books
            <span className="muted connector-check-note">Needs keys of their own, which Intuit gives out after a questionnaire. Switching between the two needs the other keys and a new sign-in.</span>
          </span>
        </label>
      </fieldset>

      <fieldset className="connector-group">
        <legend>Your own app at Intuit</legend>
        <p className="muted">Intuit gives access to programs that are registered with it. You register one of your own, for yourself. That way nobody else stands between this computer and your books.</p>
        <div className="row">
          <button type="button" data-testid="quickbooks-steps-toggle" onClick={() => setShowSteps((shown) => !shown)}>
            {showSteps ? 'Hide the steps' : 'Show the steps'}
          </button>
          <button type="button" data-testid="quickbooks-developer-site" onClick={() => void window.waivebot.app.openExternal(QUICKBOOKS_DEVELOPER_SITE).catch(() => false)}>
            Open Intuit&apos;s developer page
          </button>
        </div>
        {showSteps && (
          <ol className="connector-steps" data-testid="quickbooks-steps">
            <li>Sign in on Intuit&apos;s developer page, or make a free account there. The test company is made along with it.</li>
            <li>Under &quot;My Hub&quot; choose &quot;App dashboard&quot;. Press the card with the plus sign, give the app a name of your own, and choose &quot;Accounting&quot; as its scope.</li>
            <li>
              Open the app. Under &quot;Settings&quot; choose &quot;Redirect URIs&quot;, then &quot;{under}&quot;, then &quot;Add URI&quot;. Enter this address exactly as it is, and save:
              <input className="mono" data-testid="quickbooks-return-address" readOnly value={QUICKBOOKS_RETURN_TO} aria-label="The address to enter at Intuit" onFocus={(e) => e.target.select()} />
            </li>
            {books === 'real' && (
              <li>
                Under &quot;Keys and credentials&quot; choose &quot;Production&quot;. Intuit first wants to know more about your app and has you fill in a questionnaire, also when only you use it. Its answer can take a while. It also asks whether your data goes to an AI model outside your company: that depends on
                the model your bots use here. Changing the books is not possible with this connection.
              </li>
            )}
            <li>
              Under &quot;Keys and credentials&quot; choose &quot;{under}&quot; and switch on &quot;Show credentials&quot;. Copy both into the fields below.
            </li>
          </ol>
        )}
        <label className="connector-field">
          Client ID
          <input data-testid="quickbooks-client-id" className="mono" value={clientId} maxLength={256} autoComplete="off" spellCheck={false} disabled={!idle} onChange={(e) => setClientId(e.target.value)} />
        </label>
        <label className="connector-field">
          <span>Client secret {hasSecret && !changed && <em className="muted">(one is saved; leave empty to keep it)</em>}</span>
          <input data-testid="quickbooks-client-secret" type="password" value={secret} maxLength={512} autoComplete="off" disabled={!idle} onChange={(e) => setSecret(e.target.value)} />
        </label>
      </fieldset>

      <fieldset className="connector-group">
        <legend>Your QuickBooks sign-in</legend>
        <p className="muted">
          You sign in on Intuit&apos;s own page in your browser, as someone who may manage the company, and choose the company there. Intuit has no permission for reading only, so its page says the app may also change things. This app does not: every request is checked, and only reading goes out.
        </p>
        <div className="row">
          <span className={signedIn && !lapsed ? 'connector-ok' : 'connector-warning-inline'} data-testid="quickbooks-signed-in" data-signed-in={lapsed ? 'lapsed' : signedIn ? 'yes' : 'no'}>
            {status.signedIn && signedIn ? (
              <>
                {lapsed ? 'No longer signed in to ' : 'Signed in to '}
                <bdi>{status.company.name !== undefined ? shownInFull(status.company.name) : `company ${status.company.id}`}</bdi>
              </>
            ) : (
              'Not signed in'
            )}
          </span>
          <button type="button" className={signedIn && !lapsed ? '' : 'primary'} data-testid="quickbooks-sign-in" disabled={!idle} onClick={() => void signIn()}>
            {busy === 'signing-in' ? (handedOver ? 'Finishing at Intuit…' : 'Waiting for the address…') : signedIn ? 'Sign in again' : 'Sign in with Intuit'}
          </button>
          {busy === 'signing-in' && (
            <button
              type="button"
              data-testid="quickbooks-sign-in-cancel"
              disabled={cancelling}
              onClick={() => {
                if (savedId === undefined) return;
                setCancelling(true);
                void window.waivebot.connectors.quickbooksCancel(savedId).catch(() => setCancelling(false));
              }}
            >
              {cancelling ? 'Cancelling…' : 'Cancel'}
            </button>
          )}
          {signedIn && idle && (
            <button type="button" className="ghost" data-testid="quickbooks-sign-out" onClick={() => void signOut()}>
              Sign out
            </button>
          )}
        </div>
        {lapsed && (
          <p className="connector-error" data-testid="quickbooks-lapsed">
            Intuit no longer accepts this sign-in, so bots cannot read these books. Sign in again. Intuit also says this when it has a fault of its own; if you signed in only lately, wait a few minutes and press &quot;Save and check&quot; first.
          </p>
        )}
        {status.signedIn && status.unsaved === true && (
          <p className="connector-error" data-testid="quickbooks-unsaved">
            The renewed sign-in could not be saved on this computer, so bots cannot read these books right now. The app tries again the next time a bot needs it. If it does not work until you close the app, sign in again.
          </p>
        )}
        {busy === 'signing-in' && !handedOver && savedId !== undefined && (
          <label className="connector-field">
            The address you landed on
            <span className="row">
              <input
                data-testid="quickbooks-address"
                className="mono"
                value={address}
                maxLength={16_384}
                autoComplete="off"
                spellCheck={false}
                placeholder="https://developer.intuit.com/…"
                onChange={(e) => setAddress(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  if (address.trim() !== '') void paste();
                }}
              />
              <button type="button" data-testid="quickbooks-paste" disabled={address.trim() === ''} onClick={() => void paste()}>
                Finish
              </button>
            </span>
            <span className="muted">After you allowed access, your browser shows a page of Intuit&apos;s. Press nothing on that page: that could use up the sign-in. Copy the whole address from the address bar there and paste it here within ten minutes. Give this address to nobody else.</span>
          </label>
        )}
      </fieldset>

      {saved !== undefined && (
        <>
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
          <p className="muted" data-testid="quickbooks-where-it-goes">
            {WHERE_IT_GOES}
          </p>
        </>
      )}

      {note !== null && (
        <p className={note.ok ? 'connector-ok' : 'connector-error'} data-testid="connector-note" role="status">
          {note.text}
        </p>
      )}

      <div className="row connector-actions">
        <button type="submit" className={saved !== undefined ? 'primary' : ''} data-testid="preset-save" disabled={!idle}>
          {busy === 'saving' ? 'Checking…' : 'Save and check'}
        </button>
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
            <span className="muted">Delete this connection and its sign-in? Your books are not touched.</span>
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
