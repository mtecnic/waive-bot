import { useCallback, useEffect, useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import type { SignInStatus } from '../../../../shared/signin';
import { useAppStore } from '../../state/appStore';
import { formFromSettings, routeFromForm, SIGNIN_COPY, statusText, withoutSignInProvider, withRoute, withSignInProvider } from './model';
import type { SignInForm } from './model';
import './signin.css';

/**
 * "Sign in with ChatGPT" on the Power tools page: a status line, the
 * details from the owner's own enrolment, Sign in and Sign out.
 *
 * Nothing secret is ever in this component. The sign-in happens in the
 * system browser, started and finished by the main process, which keeps the
 * result in its protected store. What comes back here is a yes or a no and
 * a sentence.
 */
export function SignInView({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [form, setForm] = useState<SignInForm>(() => formFromSettings(settings));
  const [status, setStatus] = useState<SignInStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // What is saved is the truth: after a save (or a change made by the main process) the form shows it.
  const savedJson = JSON.stringify(formFromSettings(settings));
  useEffect(() => setForm(JSON.parse(savedJson) as SignInForm), [savedJson]);
  const dirty = JSON.stringify(form) !== savedJson;

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setStatus(await window.waivebot.signIn.status('chatgpt'));
    } catch {
      setStatus({ route: 'chatgpt', configured: false, signedIn: false, disabledReason: 'The app could not check this sign-in just now.' });
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh, savedJson]);

  const set = (patch: Partial<SignInForm>): void => {
    setForm((current) => ({ ...current, ...patch }));
    setMessage(null);
  };

  const save = async (): Promise<void> => {
    const built = routeFromForm(form);
    if (!built.ok) return setMessage({ ok: false, text: built.message });
    setBusy(true);
    try {
      const current = useAppStore.getState().settings ?? settings;
      const ok = await saveSettings(withRoute(current, built.route));
      setMessage(ok ? { ok: true, text: status?.signedIn === true ? `Saved. ${SIGNIN_COPY.resign}` : 'Saved.' } : { ok: false, text: 'The details could not be saved. Check the addresses and try again.' });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const start = async (): Promise<void> => {
    setWaiting(true);
    setMessage(null);
    try {
      const result = await window.waivebot.signIn.start('chatgpt');
      if (!result.ok) {
        setMessage({ ok: false, text: result.message });
        return;
      }
      // The main process adds the provider entry itself. Should this build's not have, the same entry is added here.
      const current = await window.waivebot.settings.get().catch(() => useAppStore.getState().settings);
      if (current !== null && !current.providers.some((provider) => provider.signIn === 'chatgpt')) {
        const next = withSignInProvider(current);
        if (next !== null) await saveSettings(next);
      } else if (current !== null) {
        useAppStore.getState().acceptSettings(current);
      }
      setMessage({ ok: true, text: 'Signed in.' });
    } catch {
      setMessage({ ok: false, text: 'The sign-in did not finish. Nothing was saved.' });
    } finally {
      setWaiting(false);
      await refresh();
    }
  };

  const signOut = async (): Promise<void> => {
    setBusy(true);
    try {
      await window.waivebot.signIn.signOut('chatgpt');
      const current = await window.waivebot.settings.get().catch(() => useAppStore.getState().settings);
      if (current !== null && current.providers.some((provider) => provider.signIn === 'chatgpt')) await saveSettings(withoutSignInProvider(current));
      else if (current !== null) useAppStore.getState().acceptSettings(current);
      setMessage({ ok: true, text: 'Signed out. The saved sign-in was deleted from this computer.' });
    } catch {
      setMessage({ ok: false, text: 'The sign-out could not be completed. Please try again.' });
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const canStart = status?.configured === true && !dirty && !busy;
  return (
    <section className="power-panel signin-view" data-testid="signin-view" aria-labelledby="signin-title">
      <h3 id="signin-title">{SIGNIN_COPY.title}</h3>
      <p className="muted">{SIGNIN_COPY.intro}</p>
      <p className="signin-status" data-testid="signin-status" data-configured={status === null ? 'unknown' : String(status.configured)} data-signed-in={status === null ? 'unknown' : String(status.signedIn)} role="status">
        {statusText(status)}
      </p>
      {status?.configured !== true && (
        <p className="muted" data-testid="signin-unavailable">
          {SIGNIN_COPY.off}
        </p>
      )}
      <p className="muted" data-testid="signin-needs">
        {SIGNIN_COPY.needs}
      </p>
      <p className="signin-untested" data-testid="signin-untested">
        {SIGNIN_COPY.untested}
      </p>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="signin-fields">
          <label>
            Client id
            <input type="text" className="mono" data-testid="signin-client-id" value={form.clientId} maxLength={256} autoComplete="off" spellCheck={false} onChange={(event) => set({ clientId: event.target.value })} />
            <span className="muted">From your enrolment. It is not a secret.</span>
          </label>
          <label>
            Sign-in page
            <input type="text" className="mono" data-testid="signin-auth-url" value={form.authUrl} maxLength={2048} placeholder="https://" autoComplete="off" spellCheck={false} onChange={(event) => set({ authUrl: event.target.value })} />
          </label>
          <label>
            Token address
            <input type="text" className="mono" data-testid="signin-token-url" value={form.tokenUrl} maxLength={2048} placeholder="https://" autoComplete="off" spellCheck={false} onChange={(event) => set({ tokenUrl: event.target.value })} />
          </label>
          <label>
            Address for model requests
            <input type="text" className="mono" data-testid="signin-api-url" value={form.apiBaseUrl} maxLength={2048} placeholder="https://" autoComplete="off" spellCheck={false} onChange={(event) => set({ apiBaseUrl: event.target.value })} />
            <span className="muted">The sign-in is only ever sent to this address.</span>
          </label>
        </div>
        <details className="signin-more">
          <summary>More details, if your enrolment names them</summary>
          <label>
            Sign-out address (optional)
            <input type="text" className="mono" data-testid="signin-revoke-url" value={form.revokeUrl} maxLength={2048} placeholder="https://" autoComplete="off" spellCheck={false} onChange={(event) => set({ revokeUrl: event.target.value })} />
            <span className="muted">With it, signing out here also withdraws the sign-in at the service.</span>
          </label>
          <label>
            Permissions to ask for (optional, separated by spaces)
            <input type="text" className="mono" data-testid="signin-scopes" value={form.scopes} maxLength={2000} autoComplete="off" spellCheck={false} onChange={(event) => set({ scopes: event.target.value })} />
          </label>
          <label>
            How model requests are sent
            <select data-testid="signin-adapter" value={form.adapter} onChange={(event) => set({ adapter: event.target.value === 'openai-chat' ? 'openai-chat' : 'openai-responses' })}>
              <option value="openai-responses">The newer way (Responses)</option>
              <option value="openai-chat">The older way (Chat Completions)</option>
            </select>
          </label>
        </details>
        <label className="signin-switch">
          <input type="checkbox" data-testid="signin-enabled" checked={form.enabled} onChange={(event) => set({ enabled: event.target.checked })} />
          Switch this sign-in on
        </label>
        <div className="signin-actions">
          <button type="submit" data-testid="signin-save" disabled={busy || waiting || !dirty}>
            Save details
          </button>
          {waiting ? (
            <>
              <span className="muted">Finish signing in in your browser…</span>
              <button type="button" data-testid="signin-cancel" onClick={() => void window.waivebot.signIn.cancel().catch(() => undefined)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="primary" data-testid="signin-start" disabled={!canStart} onClick={() => void start()}>
              {status?.signedIn === true ? 'Sign in again' : 'Sign in'}
            </button>
          )}
          <button type="button" data-testid="signin-out" disabled={busy || waiting || status?.signedIn !== true} onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </form>
      {dirty && status?.signedIn === true && <p className="muted signin-message">{SIGNIN_COPY.resign}</p>}
      {message !== null && (
        <p className={`signin-message ${message.ok ? 'key-saved' : 'muted'}`} data-testid="signin-message" role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      )}
      <p className="muted">{SIGNIN_COPY.secrets}</p>
      <p className="muted" data-testid="signin-others">
        {SIGNIN_COPY.others}
      </p>
    </section>
  );
}
