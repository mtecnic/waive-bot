import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { domainOfAddress, presetForAddress } from '../../../../shared/mailPresets';
import type { MailServerSuggestion } from '../../../../shared/mailPresets';
import type { OAuthClientSource } from '../../../../shared/oauth';
import type { MailboxConfig, MailboxStatus, MailConnectResult, MailFeatures, MailFolderInfo } from '../../../../shared/mail';
import type { OAuthFlowResult } from '../../../../shared/oauth';
import { hasCalendar } from '../../../../shared/dav';
import { EmptyHint } from '../../shell/EmptyHint';
import { useAppStore } from '../../state/appStore';
import {
  CALENDAR_GRANT_COPY,
  CERT_EXCEPTION_COPY,
  clientIdProblem,
  clientSourceText,
  certificateLines,
  certificateServer,
  DISCONNECT_COPY,
  editImapDraft,
  EMPTY_IMAP_DRAFT,
  FEATURE_COPY,
  featureCaveat,
  folderChoices,
  FOLDERS_COPY,
  foldersSummary,
  IDLE_TOGGLE_LABEL,
  pushStatusWords,
  withFolder,
  featureChange,
  GRANT_COPY,
  grantOf,
  grantOffered,
  imapDraftProblem,
  imapFailureText,
  imapRequestOf,
  oauthFailureText,
  oauthSuccessText,
  PROVIDER_COPY,
  revokeNote,
  SENDER_CHECK_COPY,
  serverNameOf,
  SETUP_GUIDE,
  statusWords,
  SUGGESTION_COPY,
  suggestionLines,
  trustNoteLines,
  UNTESTED_NOTE,
  wholeNumberIn,
  withCertificateException,
  withSuggestion,
  withGrant,
} from './mailboxCopy';
import type { FeatureName, GrantUse, ImapDraft, ProviderChoice } from './mailboxCopy';
import { CalendarAndContacts } from './CalendarAndContacts';
import { setMicrosoftTenant, updateMailbox } from './settingsActions';
import './mailboxes.css';

export interface MailboxesPanelProps {
  /** Called with the new mailbox's id once one has been connected. */
  onConnected?: (mailboxId: string) => void;
}

type OAuthProvider = 'gmail' | 'microsoft';
const FEATURES: readonly FeatureName[] = ['organise', 'send', 'calendar'];
const GRANT_USES: readonly GrantUse[] = ['read', 'draft', 'organise', 'send'];
const READ_ONLY: MailFeatures = { organise: false, send: false, calendar: false };

type SignInPhase = { step: 'idle' } | { step: 'waiting' } | { step: 'done'; result: OAuthFlowResult; reconnect: boolean };

/**
 * One sign-in at a time, in the system browser. The page only learns how it
 * ended: no token, code or secret ever comes back over this call.
 */
function useSignIn(onConnected?: (mailboxId: string) => void) {
  const [phase, setPhase] = useState<SignInPhase>({ step: 'idle' });
  const waiting = useRef(false);

  const start = useCallback(
    async (provider: OAuthProvider, features: MailFeatures, mailboxId?: string): Promise<OAuthFlowResult> => {
      waiting.current = true;
      setPhase({ step: 'waiting' });
      let result: OAuthFlowResult;
      try {
        result = await window.waivebot.mail.connectOAuth({ provider, features, ...(mailboxId !== undefined ? { mailboxId } : {}) });
      } catch {
        result = { ok: false, code: 'exchange-failed', message: 'The sign-in could not be started. Nothing was saved. Try again.' };
      }
      waiting.current = false;
      setPhase({ step: 'done', result, reconnect: mailboxId !== undefined });
      if (result.ok) onConnected?.(result.mailboxId);
      return result;
    },
    [onConnected],
  );
  const cancel = useCallback(() => {
    void window.waivebot.mail.cancelOAuth().catch(() => undefined);
  }, []);
  const reset = useCallback(() => setPhase({ step: 'idle' }), []);

  // Leaving the screen ends a sign-in that is still waiting, so the next one is not refused as "busy".
  useEffect(
    () => () => {
      if (waiting.current) void window.waivebot.mail.cancelOAuth().catch(() => undefined);
    },
    [],
  );
  return { phase, start, cancel, reset };
}

function SignInProgress(props: { phase: SignInPhase; provider: OAuthProvider; onCancel: () => void }) {
  const { phase } = props;
  if (phase.step === 'idle') return null;
  if (phase.step === 'waiting') {
    return (
      <div className="mb-waiting" data-testid="mailbox-oauth-waiting" role="status">
        <span>
          Your browser has opened the {props.provider === 'gmail' ? 'Google' : 'Microsoft'} sign-in page. Finish there, then come back. This waits for five minutes.
        </span>
        <button type="button" data-testid="mailbox-oauth-cancel" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    );
  }
  const { result } = phase;
  return (
    <p
      className={result.ok ? 'mb-result mb-ok' : 'mb-result mb-problem'}
      data-testid="mailbox-oauth-result"
      data-ok={result.ok ? 'true' : 'false'}
      data-code={result.ok ? 'ok' : result.code}
      role="status"
    >
      {result.ok ? oauthSuccessText(result.address, phase.reconnect) : oauthFailureText(result)}
    </p>
  );
}

/** The owner's own app registration: the client id, and for Google the secret that goes with it. */
function ClientSetup(props: { provider: OAuthProvider; onSaved?: () => void }) {
  const { provider } = props;
  const settings = useAppStore((s) => s.settings);
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const guide = SETUP_GUIDE[provider];
  const saved = provider === 'gmail' ? settings?.integrations.oauth.google.clientId : settings?.integrations.oauth.microsoft.clientId;
  const savedTenant = settings?.integrations.oauth.microsoft.tenant ?? 'common';
  const [clientId, setClientId] = useState(saved ?? '');
  const [secret, setSecret] = useState('');
  const [tenant, setTenant] = useState(savedTenant === 'common' ? '' : savedTenant);
  const [hasSecret, setHasSecret] = useState(false);
  const [showSteps, setShowSteps] = useState(saved === undefined);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void window.waivebot.mail
      .hasOAuthClientSecret(provider)
      .then((has) => live && setHasSecret(has))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [provider]);

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const id = clientId.trim();
    const wrong = clientIdProblem(provider, id);
    if (wrong !== null) return setNote(wrong);
    if (provider === 'gmail' && secret === '' && !hasSecret) return setNote('Google also needs the client secret shown next to the client ID.');
    setBusy(true);
    setNote(null);
    try {
      // The secret travels one way only: there is no call that reads it back.
      await window.waivebot.mail.setOAuthClient(provider, id, provider === 'gmail' && secret !== '' ? secret : undefined);
      if (provider === 'microsoft' && !(await setMicrosoftTenant(tenant))) {
        setNote('The client ID was saved, but that directory name is not usable. Leave it empty unless your registration is for one organisation only.');
        return;
      }
      if (secret !== '') setHasSecret(true);
      setSecret('');
      setNote('Saved.');
      props.onSaved?.();
    } catch {
      setNote('That could not be saved. Check that secure storage is available on this computer and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="mb-client" data-testid="mailbox-client-setup" onSubmit={(event) => void save(event)}>
      <p>{guide.intro}</p>
      <div className="row">
        <button type="button" data-testid="mailbox-client-docs" onClick={() => setShowSteps((shown) => !shown)}>
          {showSteps ? 'Hide the steps' : 'Show the steps'}
        </button>
        <button type="button" data-testid="mailbox-client-console" onClick={() => void window.waivebot.app.openExternal(guide.consoleUrl).catch(() => false)}>
          {guide.consoleLabel}
        </button>
      </div>
      {showSteps && (
        <ol className="mb-steps" data-testid="mailbox-client-steps">
          {guide.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      )}
      <label className="mb-field">
        <span>Client ID</span>
        <input data-testid="mailbox-client-id" value={clientId} maxLength={256} spellCheck={false} autoComplete="off" onChange={(event) => setClientId(event.target.value)} />
      </label>
      {provider === 'gmail' && (
        <label className="mb-field">
          <span>Client secret {hasSecret && <em className="muted">(one is saved; leave empty to keep it)</em>}</span>
          <input
            data-testid="mailbox-client-secret"
            type="password"
            value={secret}
            maxLength={512}
            autoComplete="off"
            disabled={vaultAvailable === false}
            onChange={(event) => setSecret(event.target.value)}
          />
          {guide.secretNote !== undefined && <small className="muted">{guide.secretNote}</small>}
        </label>
      )}
      {provider === 'microsoft' && (
        <label className="mb-field">
          <span>Directory (tenant), only for a registration limited to one organisation</span>
          <input data-testid="mailbox-client-tenant" value={tenant} maxLength={64} spellCheck={false} placeholder="leave empty for any Microsoft account" onChange={(event) => setTenant(event.target.value)} />
        </label>
      )}
      <div className="row">
        <button type="submit" className="primary" data-testid="mailbox-client-save" disabled={busy}>
          Save
        </button>
        {note !== null && (
          <span className="muted" data-testid="mailbox-client-note" role="status">
            {note}
          </span>
        )}
      </div>
    </form>
  );
}

function OAuthConnect(props: { provider: OAuthProvider; onConnected?: (mailboxId: string) => void }) {
  const { provider } = props;
  const settings = useAppStore((s) => s.settings);
  const clientId = provider === 'gmail' ? settings?.integrations.oauth.google.clientId : settings?.integrations.oauth.microsoft.clientId;
  const [editClient, setEditClient] = useState(false);
  /** Whether this copy of the app came with a registration for this provider. Asked once; "no" until the answer is in. */
  const [builtin, setBuiltin] = useState(false);
  const { phase, start, cancel } = useSignIn(props.onConnected);
  const copy = PROVIDER_COPY[provider];
  const own = clientId !== undefined && clientId !== '';
  const source: OAuthClientSource = own ? 'own' : builtin ? 'builtin' : 'none';
  const missing = source === 'none';

  useEffect(() => {
    let live = true;
    void window.waivebot.mail
      .builtinOAuthClients()
      .then((has) => live && setBuiltin(has[provider]))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [provider]);

  return (
    <div className="mb-connect" data-testid={`mailbox-connect-${provider}`}>
      <p>{copy.blurb}</p>
      <p className="muted">
        The mailbox is connected for reading only. Sending, tidying up and the calendar are switched on later, one by one, and each asks you again on the provider&apos;s own page.
      </p>
      {missing && (
        <p className="mb-note" data-testid="mailbox-no-client-id">
          Before the first sign-in, the app needs your own registration with {provider === 'gmail' ? 'Google' : 'Microsoft'}.
        </p>
      )}
      {/* Always said: whose registration the sign-in below will use. */}
      <p className="muted" data-testid="mailbox-client-source" data-source={source}>
        {clientSourceText(provider, source, clientId)}
      </p>
      {(missing || editClient) && <ClientSetup provider={provider} onSaved={() => setEditClient(false)} />}
      <div className="row">
        <button type="button" className="primary" data-testid="mailbox-oauth-start" disabled={missing || phase.step === 'waiting'} onClick={() => void start(provider, READ_ONLY)}>
          Sign in with {provider === 'gmail' ? 'Google' : 'Microsoft'}
        </button>
        {!missing && !editClient && (
          <button type="button" className="ghost" data-testid="mailbox-client-edit" onClick={() => setEditClient(true)}>
            {source === 'builtin' ? 'Use my own registration instead' : 'Change the registration'}
          </button>
        )}
        {source === 'own' && builtin && !editClient && (
          // Removing the owner's own client ID (and its secret) is how to go back to the one that came with the app.
          <button type="button" className="ghost" data-testid="mailbox-client-builtin" onClick={() => void window.waivebot.mail.setOAuthClient(provider, '', '').catch(() => undefined)}>
            Use the registration that came with waivebot
          </button>
        )}
      </div>
      <SignInProgress phase={phase} provider={provider} onCancel={cancel} />
      <p className="muted mb-untested" data-testid="mailbox-untested">
        {UNTESTED_NOTE[provider]}
      </p>
    </div>
  );
}

function ImapForm(props: { onConnected?: (mailboxId: string) => void }) {
  const [draft, setDraft] = useState<ImapDraft>(EMPTY_IMAP_DRAFT);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<Extract<MailConnectResult, { ok: false }> | null>(null);
  const [compared, setCompared] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [trust, setTrust] = useState<string[]>([]);
  /** Settings found for the address by a lookup the owner asked for. */
  const [looked, setLooked] = useState<{ address: string; suggestions: MailServerSuggestion[] } | null>(null);
  const [looking, setLooking] = useState(false);
  const [suggestionNote, setSuggestionNote] = useState<string | null>(null);
  const edit = (patch: Partial<ImapDraft>): void => setDraft((current) => editImapDraft(current, patch));

  // What ships with the app is offered at once, from the address alone; a lookup adds what the domain publishes.
  const typedAddress = draft.address.trim().toLowerCase();
  const preset = presetForAddress(typedAddress);
  const offered: MailServerSuggestion[] = looked !== null && looked.address === typedAddress ? looked.suggestions : preset !== null ? [preset] : [];
  const canLookUp = domainOfAddress(typedAddress) !== null;

  const lookUp = async (): Promise<void> => {
    setLooking(true);
    setSuggestionNote(null);
    try {
      const result = await window.waivebot.mail.autodetect(typedAddress);
      setLooked({ address: typedAddress, suggestions: result.suggestions });
      if (!result.suggestions.some((entry) => entry.source === 'srv' || entry.source === 'autoconfig')) setSuggestionNote(SUGGESTION_COPY.nothing);
    } catch {
      setSuggestionNote(SUGGESTION_COPY.failed);
    } finally {
      setLooking(false);
    }
  };

  const submit = async (attempt: ImapDraft): Promise<void> => {
    const wrong = imapDraftProblem(attempt);
    setFailure(null);
    setCompared(false);
    setDone(null);
    setTrust([]);
    if (wrong !== null) return setProblem(wrong);
    setProblem(null);
    setBusy(true);
    try {
      const result = await window.waivebot.mail.connectImap(imapRequestOf(attempt));
      if (result.ok) {
        // The password is not kept on the page a moment longer than it is needed.
        setDraft(EMPTY_IMAP_DRAFT);
        setDone(result.mailboxId);
        setTrust(trustNoteLines(result.trust));
        props.onConnected?.(result.mailboxId);
      } else {
        setFailure(result);
      }
    } catch {
      setProblem('The check could not be run. Mail may not be running; try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  const certificate = failure?.code === 'certificate' ? failure.certificate : undefined;
  const security = (key: 'security' | 'smtpSecurity', testId: string) => (
    <select data-testid={testId} value={draft[key]} onChange={(event) => edit({ [key]: event.target.value === 'starttls' ? 'starttls' : 'tls' })}>
      <option value="tls">Encrypted from the start (TLS)</option>
      <option value="starttls">Encrypted after connecting (STARTTLS)</option>
    </select>
  );

  return (
    <form
      className="mb-imap"
      data-testid="mailbox-imap-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(draft);
      }}
    >
      <p>{PROVIDER_COPY.imap.blurb} The app only ever connects encrypted; there is no option to switch that off.</p>
      <label className="mb-field">
        <span>Email address</span>
        <input data-testid="mailbox-imap-address" type="email" value={draft.address} maxLength={320} autoComplete="off" onChange={(event) => edit({ address: event.target.value })} />
      </label>
      <div className="mb-suggest" data-testid="mailbox-suggestions">
        <div className="row">
          <button type="button" data-testid="mailbox-autodetect" disabled={!canLookUp || looking || busy} onClick={() => void lookUp()}>
            {looking ? SUGGESTION_COPY.lookingUp : SUGGESTION_COPY.lookUp}
          </button>
        </div>
        <small className="muted">{SUGGESTION_COPY.lookUpHelp}</small>
        {suggestionNote !== null && (
          <p className="muted" data-testid="mailbox-suggestion-note" role="status">
            {suggestionNote}
          </p>
        )}
        {offered.map((suggestion) => (
          <div key={`${suggestion.source}:${suggestion.imap.host}:${suggestion.smtp.host}`} className="mb-suggestion" data-testid={`mailbox-suggestion-${suggestion.source}`}>
            <strong>{suggestion.title}</strong>
            <ul>
              {suggestionLines(suggestion).map((line) => (
                <li key={line} className="mono">
                  {line}
                </li>
              ))}
            </ul>
            {suggestion.notes.map((note) => (
              <p key={note} className="muted">
                {note}
              </p>
            ))}
            {/* The owner's own decision: this only fills the form in. Nothing is contacted until "Check and connect". */}
            <button
              type="button"
              data-testid={`mailbox-suggestion-use-${suggestion.source}`}
              disabled={busy}
              onClick={() => {
                setDraft((current) => withSuggestion(current, suggestion));
                setSuggestionNote(SUGGESTION_COPY.used);
              }}
            >
              {SUGGESTION_COPY.use}
            </button>
          </div>
        ))}
      </div>
      <div className="mb-grid">
        <label className="mb-field">
          <span>Incoming server (IMAP)</span>
          <input data-testid="mailbox-imap-host" value={draft.host} maxLength={253} spellCheck={false} placeholder="imap.example.com" onChange={(event) => edit({ host: event.target.value })} />
        </label>
        <label className="mb-field mb-narrow">
          <span>Port</span>
          <input data-testid="mailbox-imap-port" inputMode="numeric" value={draft.port} maxLength={5} onChange={(event) => edit({ port: event.target.value })} />
        </label>
        <label className="mb-field">
          <span>Security</span>
          {security('security', 'mailbox-imap-security')}
        </label>
        <label className="mb-field">
          <span>Outgoing server (SMTP)</span>
          <input data-testid="mailbox-imap-smtp-host" value={draft.smtpHost} maxLength={253} spellCheck={false} placeholder="smtp.example.com" onChange={(event) => edit({ smtpHost: event.target.value })} />
        </label>
        <label className="mb-field mb-narrow">
          <span>Port</span>
          <input data-testid="mailbox-imap-smtp-port" inputMode="numeric" value={draft.smtpPort} maxLength={5} onChange={(event) => edit({ smtpPort: event.target.value })} />
        </label>
        <label className="mb-field">
          <span>Security</span>
          {security('smtpSecurity', 'mailbox-imap-smtp-security')}
        </label>
      </div>
      <label className="mb-field">
        <span>User name (leave empty when it is the email address)</span>
        <input data-testid="mailbox-imap-username" value={draft.username} maxLength={320} autoComplete="off" spellCheck={false} onChange={(event) => edit({ username: event.target.value })} />
      </label>
      <label className="mb-field">
        <span>App password</span>
        <input data-testid="mailbox-imap-password" type="password" value={draft.password} maxLength={1024} autoComplete="off" onChange={(event) => edit({ password: event.target.value })} />
        <small className="muted">Kept in this computer&apos;s secure storage. It is checked with the server before it is saved, and it is never shown again.</small>
      </label>
      <div className="row">
        <button type="submit" className="primary" data-testid="mailbox-imap-submit" disabled={busy}>
          {busy ? 'Checking with the server…' : 'Check and connect'}
        </button>
      </div>
      {(problem !== null || failure !== null) && (
        <p className="mb-result mb-problem" data-testid="mailbox-imap-error" data-code={failure?.code ?? 'form'} data-microsoft={failure?.code === 'auth' ? (failure.microsoftPasswordSignIn ?? '') : ''} role="alert">
          {failure !== null ? imapFailureText(failure) : problem}
        </p>
      )}
      {certificate !== undefined && (
        <div className="mb-cert" data-testid="mailbox-cert">
          <strong>{CERT_EXCEPTION_COPY.title}</strong>
          <p>
            Server: <span className="mono">{certificateServer(draft)}</span>
          </p>
          <dl>
            {certificateLines(certificate).map((line) => (
              <div key={line.label}>
                <dt>{line.label}</dt>
                <dd className="mono" data-testid={line.label.startsWith('Fingerprint') ? 'mailbox-cert-fingerprint' : undefined}>
                  {line.value}
                </dd>
              </div>
            ))}
          </dl>
          <p>{CERT_EXCEPTION_COPY.body}</p>
          <label className="mb-check">
            <input type="checkbox" data-testid="mailbox-cert-compared" checked={compared} onChange={(event) => setCompared(event.target.checked)} />
            <span>{CERT_EXCEPTION_COPY.tick}</span>
          </label>
          <div className="row">
            {/* A second, separate decision: the ordinary button above never makes an exception. */}
            <button
              type="button"
              className="danger"
              data-testid="mailbox-cert-accept"
              disabled={!compared || busy}
              onClick={() => {
                const next = withCertificateException(draft, certificate.sha256);
                setDraft(next);
                void submit(next);
              }}
            >
              {CERT_EXCEPTION_COPY.accept}
            </button>
          </div>
        </div>
      )}
      {done !== null && (
        <p className="mb-result mb-ok" data-testid="mailbox-imap-done" role="status">
          Connected. No bot can use it yet: choose below what each bot may do.
        </p>
      )}
      {done !== null &&
        trust.map((line) => (
          <p key={line} className="mb-result" data-testid="mailbox-imap-trust" role="note">
            {line}
          </p>
        ))}
      <p className="muted mb-untested" data-testid="mailbox-untested">
        {UNTESTED_NOTE.imap}
      </p>
    </form>
  );
}

function NumberSetting(props: { testId: string; label: string; value: number; min: number; max: number; unit: string; onSave: (value: number) => void }) {
  const [text, setText] = useState(String(props.value));
  useEffect(() => setText(String(props.value)), [props.value]);
  const commit = (): void => {
    const value = wholeNumberIn(text, props.min, props.max);
    if (value === null) return setText(String(props.value));
    if (value !== props.value) props.onSave(value);
  };
  return (
    <label className="mb-number">
      <span>{props.label}</span>
      <input data-testid={props.testId} inputMode="numeric" value={text} maxLength={4} onChange={(event) => setText(event.target.value)} onBlur={commit} />
      <span className="muted">
        {props.unit} ({props.min} to {props.max})
      </span>
    </label>
  );
}

/**
 * The name a password mailbox's own server writes its sender checks under.
 * Only "Only from these people" (Scheduled tasks) needs it; without it no
 * sender is ever accepted there, which is the safe default.
 */
function SenderCheckName(props: { mailbox: MailboxConfig }) {
  const { mailbox } = props;
  const saved = mailbox.imap?.authservId ?? '';
  const [text, setText] = useState(saved);
  const [problem, setProblem] = useState(false);
  useEffect(() => setText(saved), [saved]);
  if (mailbox.imap === undefined) return null;
  const commit = (): void => {
    const value = serverNameOf(text);
    if (value === null) return setProblem(true);
    setProblem(false);
    setText(value);
    if (value === saved) return;
    void updateMailbox(mailbox.id, (current) => {
      if (current.imap === undefined) return current;
      const { authservId: _old, ...rest } = current.imap;
      void _old;
      return { ...current, imap: value === '' ? rest : { ...rest, authservId: value } };
    });
  };
  return (
    <details className="mb-advanced" data-testid={`mailbox-sender-check-${mailbox.id}`} open={saved !== '' || undefined}>
      <summary>{SENDER_CHECK_COPY.summary}</summary>
      <label className="mb-field">
        <span>{SENDER_CHECK_COPY.label}</span>
        <input data-testid={`mailbox-sender-check-name-${mailbox.id}`} value={text} maxLength={253} spellCheck={false} placeholder="mx.example.com" onChange={(event) => setText(event.target.value)} onBlur={commit} />
      </label>
      <p className="muted">{SENDER_CHECK_COPY.help}</p>
      {problem && (
        <p className="mb-result mb-problem" role="alert" data-testid={`mailbox-sender-check-error-${mailbox.id}`}>
          {SENDER_CHECK_COPY.invalid}
        </p>
      )}
      {!problem && saved !== '' && (
        <p className="muted" role="status" data-testid={`mailbox-sender-check-saved-${mailbox.id}`}>
          {SENDER_CHECK_COPY.saved}
        </p>
      )}
    </details>
  );
}

/**
 * Which folders besides the inbox are kept, for a password mailbox. The mail server is asked for its folders
 * only when the owner opens the list; what is already ticked is shown from the settings without asking.
 */
export function FolderPicker(props: { mailbox: MailboxConfig }) {
  const { mailbox } = props;
  const id = mailbox.id;
  const [listed, setListed] = useState<MailFolderInfo[] | null>(null);
  const [phase, setPhase] = useState<'closed' | 'loading' | 'ready' | 'failed'>('closed');
  const [note, setNote] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    setPhase('loading');
    try {
      const folders = await window.waivebot.mail.listFolders(id);
      // An empty answer means the server could not be asked: every mailbox has at least its inbox.
      setListed(folders.length > 0 ? folders : null);
      setPhase(folders.length > 0 ? 'ready' : 'failed');
    } catch {
      setListed(null);
      setPhase('failed');
    }
  };

  const tick = (name: string, on: boolean): void => {
    const next = withFolder(mailbox, name, on);
    if (next === null) return setNote(FOLDERS_COPY.full);
    setNote(null);
    void updateMailbox(id, (current) => withFolder(current, name, on) ?? current);
  };

  const choices = folderChoices(listed, mailbox.folders);
  return (
    <details className="mb-advanced mb-folders" data-testid="mailbox-folders" data-mailbox={id} onToggle={(event) => void (event.currentTarget.open && phase === 'closed' && load())}>
      <summary>
        {FOLDERS_COPY.heading} <span className="muted">{foldersSummary(mailbox)}</span>
      </summary>
      <p className="muted">{FOLDERS_COPY.intro}</p>
      {phase === 'loading' && (
        <p className="muted" role="status" data-testid="mailbox-folders-loading">
          {FOLDERS_COPY.loading}
        </p>
      )}
      {phase === 'failed' && (
        <p className="mb-result mb-problem" role="alert" data-testid="mailbox-folders-error">
          {FOLDERS_COPY.failed}{' '}
          <button type="button" className="ghost" data-testid="mailbox-folders-retry" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {phase === 'ready' && choices.length === 0 && <p className="muted">{FOLDERS_COPY.none}</p>}
      <ul className="mb-folder-list">
        {choices.map((choice, n) => (
          <li key={choice.name}>
            <label className="mb-check">
              <input type="checkbox" data-testid={`mailbox-folder-${n}`} data-folder={choice.name} checked={choice.checked} onChange={(event) => tick(choice.name, event.target.checked)} />
              <span>{choice.name}</span>
              {choice.hint !== undefined && <small className="muted"> {choice.hint}</small>}
            </label>
          </li>
        ))}
      </ul>
      {note !== null && (
        <p className="mb-result mb-problem" role="alert" data-testid="mailbox-folders-note">
          {note}
        </p>
      )}
      <small className="muted">{FOLDERS_COPY.untested}</small>
    </details>
  );
}

function MailboxRow(props: { mailbox: MailboxConfig; status: MailboxStatus | undefined }) {
  const { mailbox, status } = props;
  const id = mailbox.id;
  const bots = useAppStore((s) => s.settings?.bots ?? []);
  const { phase, start, cancel, reset } = useSignIn();
  const [pending, setPending] = useState<{ feature: FeatureName; features: MailFeatures; note: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState<'disconnect' | 'purge' | null>(null);
  const [purgeToo, setPurgeToo] = useState(false);
  const [busy, setBusy] = useState(false);
  const words = statusWords(mailbox, status);
  const oauthProvider: OAuthProvider | null = mailbox.provider === 'imap' ? null : mailbox.provider;

  const toggle = (feature: FeatureName, on: boolean): void => {
    reset();
    const change = featureChange(mailbox, feature, on);
    if (change.kind === 'unavailable') return setNote(change.note);
    if (change.kind === 'sign-in') {
      setNote(null);
      return setPending({ feature, features: change.features, note: change.note });
    }
    setPending(null);
    setNote(change.note ?? null);
    void updateMailbox(id, (current) => ({ ...current, features: change.features }));
  };

  const act = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } catch {
      setNote('That did not work. Try again in a moment.');
    } finally {
      setBusy(false);
      setAsking(null);
    }
  };

  return (
    <li className="card mb-row" data-testid={`mailbox-row-${id}`}>
      <div className="card-head">
        <strong>{mailbox.address}</strong>
        <span className="muted">{PROVIDER_COPY[mailbox.provider].name}</span>
        <span className="spacer" />
        <button type="button" data-testid={`mailbox-sync-${id}`} disabled={busy || !mailbox.enabled} onClick={() => void act(() => window.waivebot.mail.syncNow(id))}>
          Check now
        </button>
      </div>
      <p className={`mb-status mb-tone-${words.tone}`} data-testid={`mailbox-status-${id}`} data-state={status?.state ?? 'unknown'}>
        {words.text}
        {/* The words for "sign in again" already say everything; the service's own message would only repeat them. */}
        {status?.message !== undefined && status.message !== '' && words.tone === 'warn' && status.state !== 'needs-sign-in' ? ` ${status.message}` : ''}
      </p>
      {oauthProvider !== null && status?.state === 'needs-sign-in' && (
        <div className="row">
          <button type="button" className="primary" data-testid={`mailbox-signin-${id}`} disabled={phase.step === 'waiting'} onClick={() => void start(oauthProvider, mailbox.features, id)}>
            Sign in again
          </button>
        </div>
      )}

      <fieldset className="mb-features">
        <legend>What this mailbox is connected for (reading is always included)</legend>
        {FEATURES.map((feature) => {
          const caveat = featureCaveat(mailbox.provider, feature);
          return (
            <label key={feature} className="mb-check">
              <input
                type="checkbox"
                data-testid={`mailbox-feature-${feature}-${id}`}
                checked={mailbox.features[feature]}
                disabled={phase.step === 'waiting' || (feature === 'calendar' && !hasCalendar(mailbox))}
                onChange={(event) => toggle(feature, event.target.checked)}
              />
              <span>
                <strong>{FEATURE_COPY[feature].label}.</strong> {FEATURE_COPY[feature].help}
                {caveat !== null && <small className="muted"> {caveat}</small>}
              </span>
            </label>
          );
        })}
        {pending !== null && oauthProvider !== null && phase.step !== 'waiting' && (
          <div className="mb-note" data-testid={`mailbox-feature-pending-${id}`}>
            <p>{pending.note}</p>
            <div className="row">
              <button
                type="button"
                className="primary"
                data-testid={`mailbox-feature-confirm-${id}`}
                onClick={() => {
                  const wanted = pending.features;
                  setPending(null);
                  void start(oauthProvider, wanted, id);
                }}
              >
                Open the sign-in page
              </button>
              <button type="button" onClick={() => setPending(null)}>
                Not now
              </button>
            </div>
          </div>
        )}
        {oauthProvider !== null && <SignInProgress phase={phase} provider={oauthProvider} onCancel={cancel} />}
        {note !== null && (
          <p className="muted" data-testid={`mailbox-note-${id}`} role="status">
            {note}
          </p>
        )}
      </fieldset>

      <fieldset className="mb-grants">
        <legend>What each bot may do with it (nothing until you tick it)</legend>
        {bots.map((bot) => {
          const grant = grantOf(mailbox, bot.id);
          return (
            <div key={bot.id} className="mb-grant-row" data-testid={`mailbox-grant-${id}-${bot.id}`}>
              <span className="mb-grant-bot">{bot.name}</span>
              {GRANT_USES.filter((use) => grantOffered(mailbox, use)).map((use) => (
                <label key={use} className="mb-check">
                  <input
                    type="checkbox"
                    data-testid={`mailbox-grant-${use}-${id}-${bot.id}`}
                    checked={grant[use]}
                    onChange={(event) => void updateMailbox(id, (current) => withGrant(current, bot.id, { [use]: event.target.checked }))}
                  />
                  <span>{GRANT_COPY[use]}</span>
                </label>
              ))}
              {grantOffered(mailbox, 'calendar') && (
                <label className="mb-check">
                  <span>{GRANT_COPY.calendar}</span>
                  <select
                    data-testid={`mailbox-grant-calendar-${id}-${bot.id}`}
                    value={grant.calendar}
                    onChange={(event) => {
                      const value = event.target.value === 'write' ? 'write' : event.target.value === 'read' ? 'read' : 'none';
                      void updateMailbox(id, (current) => withGrant(current, bot.id, { calendar: value }));
                    }}
                  >
                    {(['none', 'read', 'write'] as const).map((level) => (
                      <option key={level} value={level}>
                        {CALENDAR_GRANT_COPY[level]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {grantOffered(mailbox, 'contacts') && (
                <label className="mb-check">
                  <input
                    type="checkbox"
                    data-testid={`mailbox-grant-contacts-${id}-${bot.id}`}
                    checked={grant.contacts === 'read'}
                    onChange={(event) => void updateMailbox(id, (current) => withGrant(current, bot.id, { contacts: event.target.checked ? 'read' : 'none' }))}
                  />
                  <span>{GRANT_COPY.contacts}</span>
                </label>
              )}
            </div>
          );
        })}
        <small className="muted">Being allowed to send still means every message waits for your approval, unless you make a sending rule.</small>
      </fieldset>

      {mailbox.provider === 'imap' && <SenderCheckName mailbox={mailbox} />}
      {mailbox.provider === 'imap' && <FolderPicker mailbox={mailbox} />}
      {mailbox.provider === 'imap' && <CalendarAndContacts mailbox={mailbox} />}

      <div className="row mb-numbers">
        <NumberSetting
          testId={`mailbox-retention-${id}`}
          label="Keep downloaded mail for"
          value={mailbox.retentionDays}
          min={1}
          max={365}
          unit="days"
          onSave={(value) => void updateMailbox(id, (current) => ({ ...current, retentionDays: value }))}
        />
        <NumberSetting
          testId={`mailbox-poll-${id}`}
          label="Check for new mail every"
          value={mailbox.pollMinutes}
          min={1}
          max={120}
          unit="minutes"
          onSave={(value) => void updateMailbox(id, (current) => ({ ...current, pollMinutes: value }))}
        />
      </div>
      {mailbox.provider === 'imap' && (
        <label className="mb-check">
          <input type="checkbox" data-testid={`mailbox-idle-${id}`} checked={mailbox.idle} onChange={(event) => void updateMailbox(id, (current) => ({ ...current, idle: event.target.checked }))} />
          <span>{IDLE_TOGGLE_LABEL}</span>
        </label>
      )}
      <p className="muted" data-testid="mailbox-push-status" data-mailbox={id} data-push={status?.push === undefined ? 'unknown' : String(status.push)}>
        {pushStatusWords(mailbox, status?.push)}
      </p>

      <div className="row">
        <button type="button" className="danger" data-testid={`mailbox-disconnect-${id}`} disabled={busy} onClick={() => setAsking(asking === 'disconnect' ? null : 'disconnect')}>
          Disconnect
        </button>
        <button type="button" data-testid={`mailbox-purge-${id}`} disabled={busy} onClick={() => setAsking(asking === 'purge' ? null : 'purge')}>
          Delete downloaded mail
        </button>
      </div>
      {asking === 'disconnect' && (
        <div className="mb-confirm" data-testid={`mailbox-disconnect-ask-${id}`}>
          <p>
            {DISCONNECT_COPY.ask} {revokeNote(mailbox.provider)}
          </p>
          <label className="mb-check">
            <input type="checkbox" data-testid={`mailbox-disconnect-purge-${id}`} checked={purgeToo} onChange={(event) => setPurgeToo(event.target.checked)} />
            <span>{DISCONNECT_COPY.purge}</span>
          </label>
          <div className="row">
            <button type="button" className="danger" data-testid={`mailbox-disconnect-confirm-${id}`} disabled={busy} onClick={() => void act(() => window.waivebot.mail.disconnect(id, { purge: purgeToo }))}>
              Disconnect
            </button>
            <button type="button" onClick={() => setAsking(null)}>
              Keep it
            </button>
          </div>
        </div>
      )}
      {asking === 'purge' && (
        <div className="mb-confirm" data-testid={`mailbox-purge-ask-${id}`}>
          <p>Delete every message and attachment this app downloaded from this mailbox? Nothing is deleted at your mail provider, and the mailbox stays connected.</p>
          <div className="row">
            <button type="button" className="danger" data-testid={`mailbox-purge-confirm-${id}`} disabled={busy} onClick={() => void act(() => window.waivebot.mail.purge(id))}>
              Delete from this computer
            </button>
            <button type="button" onClick={() => setAsking(null)}>
              Keep it
            </button>
          </div>
        </div>
      )}
      <p className="muted mb-untested" data-testid={`mailbox-untested-${id}`}>
        {UNTESTED_NOTE[mailbox.provider]}
      </p>
    </li>
  );
}

/**
 * Connecting and managing mailboxes: sign in with Google or Microsoft, or
 * enter the details of any other mailbox; choose what the mailbox is
 * connected for and what each bot may do with it.
 *
 * No password, token or client secret is ever read back into this page;
 * the two that are typed here travel one way, to secure storage.
 */
export function MailboxesPanel(props: MailboxesPanelProps) {
  const mailboxes = useAppStore((s) => s.settings?.mail.mailboxes) ?? [];
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const [statuses, setStatuses] = useState<MailboxStatus[]>([]);
  const [adding, setAdding] = useState(false);
  const [choice, setChoice] = useState<ProviderChoice | null>(null);

  useEffect(() => {
    let live = true;
    void window.waivebot.mail
      .status()
      .then((list) => live && setStatuses(list))
      .catch(() => undefined);
    const off = window.waivebot.mail.onStatus((list) => setStatuses(list));
    return () => {
      live = false;
      off();
    };
  }, []);

  const addButton = (
    <button
      type="button"
      className="primary"
      data-testid="mailbox-add"
      disabled={vaultAvailable === false || mailboxes.length >= 16}
      onClick={() => {
        setAdding(true);
        setChoice(null);
      }}
    >
      Connect a mailbox
    </button>
  );

  return (
    <section className="mb-panel" data-testid="mailboxes-panel">
      <h3>Mailboxes</h3>
      {mailboxes.length === 0 && (
        <EmptyHint icon="mail" action={adding ? undefined : addButton}>
          <p className="muted" data-testid="mailbox-none">
            No mailbox is connected. Bots cannot read or send any mail.
          </p>
        </EmptyHint>
      )}
      <ul className="mb-list">
        {mailboxes.map((mailbox) => (
          <MailboxRow key={mailbox.id} mailbox={mailbox} status={statuses.find((entry) => entry.mailboxId === mailbox.id)} />
        ))}
      </ul>
      {vaultAvailable === false && (
        <p className="mb-note" data-testid="mailbox-no-vault">
          Secure storage is not available on this computer, so a mailbox cannot be connected: the app will not keep a sign-in or password anywhere else.
        </p>
      )}
      {!adding ? (
        // With no mailbox yet, the button sits in the panel above that says so.
        mailboxes.length > 0 && <div className="row">{addButton}</div>
      ) : (
        <div className="card mb-add" data-testid="mailbox-add-panel">
          <div className="card-head">
            <strong>Connect a mailbox</strong>
            <span className="spacer" />
            <button type="button" className="ghost" data-testid="mailbox-add-close" onClick={() => setAdding(false)}>
              Close
            </button>
          </div>
          <div className="row" role="group" aria-label="Kind of mailbox">
            {(['gmail', 'microsoft', 'imap'] as const).map((provider) => (
              <button key={provider} type="button" className={choice === provider ? 'primary' : ''} aria-pressed={choice === provider} data-testid={`mailbox-provider-${provider}`} onClick={() => setChoice(provider)}>
                {PROVIDER_COPY[provider].choose}
              </button>
            ))}
          </div>
          {choice === 'gmail' && <OAuthConnect key="gmail" provider="gmail" {...(props.onConnected !== undefined ? { onConnected: props.onConnected } : {})} />}
          {choice === 'microsoft' && <OAuthConnect key="microsoft" provider="microsoft" {...(props.onConnected !== undefined ? { onConnected: props.onConnected } : {})} />}
          {choice === 'imap' && <ImapForm {...(props.onConnected !== undefined ? { onConnected: props.onConnected } : {})} />}
        </div>
      )}
    </section>
  );
}
