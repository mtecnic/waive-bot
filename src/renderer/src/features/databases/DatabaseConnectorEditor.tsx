import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { ConnectorSecretInput, DatabaseConnector, DatabaseEngine } from '../../../../shared/connectors';
import { defaultDbPort } from '../../../../shared/connectors';
import { useAppStore } from '../../state/appStore';
import { connectorFromDraft, COPY, draftOf, editDraft, EMPTY_SECRETS, ENGINE_CHOICES, engineChoice, fingerprintWords, probeTarget, READ_ONLY_ADVICE, secretInputOf } from './dbCopy';
import type { EditorDraft, SecretDraft } from './dbCopy';
import './databases.css';

export interface DatabaseConnectorEditorProps {
  /** Absent to set up a new connection. */
  connector?: DatabaseConnector;
  onSave: (connector: DatabaseConnector) => void;
  onCancel: () => void;
  /**
   * Given by a screen that can store sign-in details right after saving
   * (they are kept per bot, in the app's safe). When absent the form asks
   * for no password or key and says where to enter them.
   */
  onSecrets?: (input: ConnectorSecretInput) => void;
}

type Probe = { step: 'idle' } | { step: 'asking' } | { step: 'seen'; fingerprint: string; keyType: string } | { step: 'failed'; message: string };

/** The advice on creating a login that can only read, with the commands to hand to whoever runs the database. */
export function LoginAdviceBox({ engine }: { engine: DatabaseEngine }) {
  const advice = READ_ONLY_ADVICE[engine];
  return (
    <div className="db-advice" data-testid="db-readonly-advice">
      <strong>Use a login that can only read</strong>
      <p>{advice.intro}</p>
      {advice.commands.length > 0 && <pre className="db-code">{advice.commands.join('\n')}</pre>}
      <p className="muted">{advice.after}</p>
    </div>
  );
}

/**
 * The form for one database connection: which database, how to reach it
 * (directly or through a secure tunnel), and whether changes are allowed.
 * Changes are off unless the owner switches them on here.
 */
export function DatabaseConnectorEditor({ connector, onSave, onCancel, onSecrets }: DatabaseConnectorEditorProps) {
  const settings = useAppStore((state) => state.settings);
  const [draft, setDraft] = useState<EditorDraft>(() => draftOf(connector));
  const [secrets, setSecrets] = useState<SecretDraft>(EMPTY_SECRETS);
  const [probe, setProbe] = useState<Probe>({ step: 'idle' });
  const [problem, setProblem] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  // A certificate trusted from "Check the connection" (below this form) is stored at once. The form takes it over,
  // so that saving the form afterwards does not drop it.
  const storedPin = connector?.tlsPinnedCertSha256 ?? '';
  useEffect(() => {
    setDraft((current) => (current.tlsPin === storedPin ? current : { ...current, tlsPin: storedPin }));
  }, [storedPin]);

  const change = (patch: Partial<EditorDraft>): void => {
    setDraft((current) => editDraft(current, patch));
    setProblem(null);
    // A fingerprint that was read belongs to the server it was read from.
    if (patch.tunnelHost !== undefined || patch.tunnelPort !== undefined) setProbe({ step: 'idle' });
  };
  const choice = engineChoice(draft.engine);
  const server = draft.engine !== 'sqlite';
  const target = probeTarget(draft);

  const pickFile = async (): Promise<void> => {
    setPicking(true);
    try {
      const picked = await window.waivebot.connectors.pickFile('sqlite');
      if (picked !== null) change({ file: picked.path });
    } catch {
      setProblem('The file could not be chosen. Try again.');
    } finally {
      setPicking(false);
    }
  };

  const pickKey = async (): Promise<void> => {
    try {
      const picked = await window.waivebot.connectors.pickFile('ssh-key');
      if (picked?.text !== undefined) setSecrets((current) => ({ ...current, tunnelKey: picked.text ?? '' }));
      else if (picked !== null) setProblem('That file could not be read as a key.');
    } catch {
      setProblem('The key file could not be chosen. Try again.');
    }
  };

  const checkServer = async (): Promise<void> => {
    if (target === null) return;
    setProbe({ step: 'asking' });
    try {
      const result = await window.waivebot.connectors.probeHostKey(target.host, target.port);
      setProbe(result.ok ? { step: 'seen', fingerprint: result.fingerprint, keyType: result.keyType } : { step: 'failed', message: result.message });
    } catch {
      setProbe({ step: 'failed', message: 'The server could not be checked. Try again.' });
    }
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const taken = (settings?.connectors ?? []).map((entry) => entry.id);
    const built = connectorFromDraft(draft, connector, taken);
    if (!built.ok) {
      setProblem(built.message);
      return;
    }
    onSave(built.connector);
    const typed = secretInputOf(secrets);
    if (typed !== null) onSecrets?.(typed);
    // Typed secrets are not kept on the page a moment longer than needed.
    setSecrets(EMPTY_SECRETS);
  };

  return (
    <form className="db-editor" data-testid="db-editor" onSubmit={submit}>
      <label className="db-field">
        <span>Name</span>
        <input data-testid="db-name" value={draft.name} maxLength={80} placeholder="For example: Shop orders" onChange={(e) => change({ name: e.target.value })} />
      </label>

      <label className="db-field">
        <span>Kind of database</span>
        <select data-testid="db-engine" value={draft.engine} onChange={(e) => change({ engine: e.target.value as DatabaseEngine })}>
          {ENGINE_CHOICES.map((option) => (
            <option key={option.engine} value={option.engine}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <p className="muted db-note" data-testid="db-engine-note">
        {choice.note}
      </p>

      {!server && (
        <div className="db-field">
          <span>Database file</span>
          <div className="db-row">
            <button type="button" data-testid="db-file-pick" disabled={picking} onClick={() => void pickFile()}>
              Choose file…
            </button>
            <span className="db-path" data-testid="db-file">
              {draft.file === '' ? 'No file chosen yet' : draft.file}
            </span>
          </div>
        </div>
      )}

      {server && (
        <>
          <div className="db-grid">
            <label className="db-field">
              <span>Server address</span>
              <input data-testid="db-host" value={draft.host} maxLength={253} placeholder="db.example.com or 192.168.1.20" onChange={(e) => change({ host: e.target.value })} />
            </label>
            <label className="db-field db-narrow">
              <span>Port</span>
              <input data-testid="db-port" inputMode="numeric" value={draft.port} placeholder={String(defaultDbPort(draft.engine))} onChange={(e) => change({ port: e.target.value })} />
            </label>
          </div>
          <div className="db-grid">
            <label className="db-field">
              <span>Database name</span>
              <input data-testid="db-database" value={draft.database} maxLength={128} onChange={(e) => change({ database: e.target.value })} />
            </label>
            <label className="db-field">
              <span>User name</span>
              <input data-testid="db-username" value={draft.username} maxLength={128} placeholder="waivebot_reader" onChange={(e) => change({ username: e.target.value })} />
            </label>
          </div>
          {onSecrets !== undefined && (
            <label className="db-field">
              <span>Password</span>
              <input data-testid="db-password" type="password" autoComplete="off" value={secrets.dbPassword} placeholder={connector !== undefined ? 'Leave empty to keep the saved one' : ''} onChange={(e) => setSecrets({ ...secrets, dbPassword: e.target.value })} />
            </label>
          )}
          <label className="db-check">
            <input data-testid="db-tls" type="checkbox" checked={draft.tls === 'verify'} onChange={(e) => change({ tls: e.target.checked ? 'verify' : 'off' })} />
            <span>Encrypt the connection and check that the server is the right one (recommended)</span>
          </label>
          {draft.tls === 'off' && (
            <p className="db-warning" data-testid="db-tls-warning">
              {COPY.noTls}
            </p>
          )}
          {draft.tls === 'verify' && draft.tlsPin !== '' && (
            <div className="db-fingerprint" data-testid="db-cert-pinned">
              <span>{COPY.certPinned}</span>
              <code>{fingerprintWords(draft.tlsPin)}</code>
              <div className="db-row">
                <button type="button" data-testid="db-cert-forget" onClick={() => change({ tlsPin: '' })}>
                  {COPY.certForget}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      <LoginAdviceBox engine={draft.engine} />

      <label className="db-check">
        <input data-testid="db-allow-writes" type="checkbox" checked={draft.allowWrites} onChange={(e) => change({ allowWrites: e.target.checked })} />
        <span>{COPY.allowWrites}</span>
      </label>
      <p className={draft.allowWrites ? 'db-warning' : 'muted db-note'} data-testid="db-allow-writes-note">
        {draft.allowWrites ? COPY.allowWritesWarning : COPY.allowWritesOff}
      </p>

      <div className="db-grid">
        <label className="db-field">
          <span>{COPY.rowLimit}</span>
          <input data-testid="db-max-rows" inputMode="numeric" value={draft.maxRows} onChange={(e) => change({ maxRows: e.target.value })} />
          <span className="muted">{COPY.rowLimitHelp}</span>
        </label>
        <label className="db-field">
          <span>{COPY.timeLimit}</span>
          <input data-testid="db-timeout" inputMode="numeric" value={draft.timeoutSeconds} onChange={(e) => change({ timeoutSeconds: e.target.value })} />
          <span className="muted">{COPY.timeLimitHelp}</span>
        </label>
      </div>

      {server && (
        <fieldset className="db-tunnel">
          <label className="db-check">
            <input data-testid="db-tunnel-toggle" type="checkbox" checked={draft.tunnelOn} onChange={(e) => change({ tunnelOn: e.target.checked })} />
            <span>{COPY.tunnelToggle}</span>
          </label>
          {draft.tunnelOn && (
            <>
              <p className="muted">{COPY.tunnelHelp}</p>
              <p className="muted db-note">{COPY.tunnelUntested}</p>
              <div className="db-grid">
                <label className="db-field">
                  <span>Address of that computer</span>
                  <input data-testid="db-tunnel-host" value={draft.tunnelHost} maxLength={253} onChange={(e) => change({ tunnelHost: e.target.value })} />
                </label>
                <label className="db-field db-narrow">
                  <span>Port</span>
                  <input data-testid="db-tunnel-port" inputMode="numeric" value={draft.tunnelPort} onChange={(e) => change({ tunnelPort: e.target.value })} />
                </label>
              </div>
              <label className="db-field">
                <span>User name on that computer</span>
                <input data-testid="db-tunnel-user" value={draft.tunnelUser} maxLength={100} onChange={(e) => change({ tunnelUser: e.target.value })} />
              </label>

              <p className="muted">{COPY.probeHelp}</p>
              <div className="db-row">
                <button type="button" data-testid="db-tunnel-probe" disabled={target === null || probe.step === 'asking'} onClick={() => void checkServer()}>
                  {probe.step === 'asking' ? 'Checking…' : COPY.probe}
                </button>
              </div>
              {probe.step === 'failed' && (
                <p className="db-warning" data-testid="db-tunnel-probe-error">
                  {probe.message}
                </p>
              )}
              {probe.step === 'seen' && (
                <div className="db-fingerprint">
                  <span>
                    This server’s fingerprint ({probe.keyType}):
                  </span>
                  <code data-testid="db-tunnel-fingerprint">{probe.fingerprint}</code>
                  {draft.tunnelFingerprint !== '' && draft.tunnelFingerprint !== probe.fingerprint && (
                    <p className="db-warning" data-testid="db-tunnel-changed">
                      This is not the fingerprint that was confirmed before ({draft.tunnelFingerprint}). Only confirm it if you know the server was replaced or reinstalled.
                    </p>
                  )}
                  {draft.tunnelFingerprint !== probe.fingerprint && (
                    <button type="button" data-testid="db-tunnel-confirm" onClick={() => change({ tunnelFingerprint: probe.fingerprint })}>
                      {COPY.confirm}
                    </button>
                  )}
                </div>
              )}
              {draft.tunnelFingerprint !== '' && (
                <p className="db-ok" data-testid="db-tunnel-pinned">
                  {COPY.pinned} <code>{draft.tunnelFingerprint}</code>
                </p>
              )}

              <label className="db-field">
                <span>Sign in to that computer with</span>
                <select data-testid="db-tunnel-auth" value={draft.tunnelAuth} onChange={(e) => change({ tunnelAuth: e.target.value === 'password' ? 'password' : 'key' })}>
                  <option value="key">A private key (recommended)</option>
                  <option value="password">A password</option>
                </select>
              </label>
              {onSecrets !== undefined && draft.tunnelAuth === 'key' && (
                <>
                  <label className="db-field">
                    <span>Private key (paste it, or choose the file)</span>
                    <textarea data-testid="db-tunnel-key" className="db-key" rows={4} spellCheck={false} autoComplete="off" value={secrets.tunnelKey} placeholder={connector?.tunnel !== undefined ? 'Leave empty to keep the saved one' : '-----BEGIN OPENSSH PRIVATE KEY-----'} onChange={(e) => setSecrets({ ...secrets, tunnelKey: e.target.value })} />
                  </label>
                  <div className="db-row">
                    <button type="button" data-testid="db-tunnel-key-pick" onClick={() => void pickKey()}>
                      Choose key file…
                    </button>
                  </div>
                  <label className="db-field">
                    <span>Passphrase of the key, if it has one</span>
                    <input data-testid="db-tunnel-passphrase" type="password" autoComplete="off" value={secrets.tunnelPassphrase} onChange={(e) => setSecrets({ ...secrets, tunnelPassphrase: e.target.value })} />
                  </label>
                </>
              )}
              {onSecrets !== undefined && draft.tunnelAuth === 'password' && (
                <label className="db-field">
                  <span>Password for that computer</span>
                  <input data-testid="db-tunnel-password" type="password" autoComplete="off" value={secrets.tunnelPassword} onChange={(e) => setSecrets({ ...secrets, tunnelPassword: e.target.value })} />
                </label>
              )}
            </>
          )}
        </fieldset>
      )}

      {onSecrets === undefined && server && (
        <p className="muted db-note" data-testid="db-secrets-later">
          {COPY.secretsLater}
        </p>
      )}
      {problem !== null && (
        <p className="db-warning" role="alert" data-testid="db-problem">
          {problem}
        </p>
      )}
      <div className="db-row">
        <button type="submit" className="primary" data-testid="db-save">
          Save
        </button>
        <button type="button" data-testid="db-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
