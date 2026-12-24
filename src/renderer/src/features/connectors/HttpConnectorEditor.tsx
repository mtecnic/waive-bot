import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ConnectorAuth, HttpApiConnector, HttpOperation } from '../../../../shared/connectors';
import type { Settings } from '../../../../shared/settings';
import { BotGrants } from './BotGrants';
import type { HandOperation, HandParameter, SecretFields } from './model';
import {
  AUTH_LABELS,
  BODY_ENCODING_LABELS,
  BODY_ENCODING_NOTE,
  METHODS,
  OAUTH_CLIENT_AUTH_LABELS,
  OAUTH_SECRET_NOTE,
  accessMark,
  addressAdvice,
  blankConnector,
  botToSignIn,
  botsUsing,
  checkDraft,
  hostEntryFrom,
  oauthFailureText,
  operationFromHand,
  removeConnector,
  saveConnector,
  secretInputFor,
  sendsContent,
  setBodyEncoding,
  setRaised,
  uniqueConnectorId,
} from './model';
import { TestCallPanel } from './TestCallPanel';

export interface HttpConnectorEditorProps {
  settings: Settings;
  /** Saves settings; false when the save failed. */
  saveSettings: (next: Settings) => Promise<boolean>;
  /** Absent to set up a new connection. */
  saved?: HttpApiConnector;
  onSaved: (connectorId: string) => void;
  onClose: () => void;
}

interface Note {
  ok: boolean;
  text: string;
}

const EMPTY_SECRET: SecretFields = { key: '', username: '', password: '' };
const EMPTY_HAND: HandOperation = { method: 'GET', path: '/', description: '', parameters: [] };

const WHERE_WORDS: Record<HandParameter['in'], string> = { path: 'In the address', query: 'After the "?"', header: 'As a header', body: 'In the content', answer: 'Not sent: picks from the answer' };

function authOfType(type: ConnectorAuth['type'], current: ConnectorAuth): ConnectorAuth {
  if (type === current.type) return current;
  if (type === 'api-key') return { type, in: 'header', name: 'X-Api-Key' };
  if (type === 'oauth2') return { type, authorizationUrl: 'https://', tokenUrl: 'https://', clientId: '', scopes: [], clientAuth: 'none' };
  // Comes with a ready-made connection only; the list below does not offer it to others.
  if (type === 'client-credentials') return current;
  return { type };
}

/**
 * The form for one web service: where it lives, what a bot may do there,
 * which addresses it may reach, how it signs in, and which bots may use it.
 * Sign-in details are typed into write-only boxes: they go to the app's
 * protected store and never come back to this page.
 */
export function HttpConnectorEditor({ settings, saveSettings, saved, onSaved, onClose }: HttpConnectorEditorProps) {
  const [draft, setDraft] = useState<HttpApiConnector | null>(saved ?? null);
  const [importText, setImportText] = useState('');
  const [importNotes, setImportNotes] = useState<string[]>([]);
  const [allowed, setAllowed] = useState<Set<string>>(() => new Set(saved !== undefined ? botsUsing(settings, saved) : []));
  const [hostText, setHostText] = useState('');
  const [hand, setHand] = useState<HandOperation | null>(null);
  const [secret, setSecret] = useState<SecretFields>(EMPTY_SECRET);
  const [secretFor, setSecretFor] = useState<string>('all');
  const [hasSecret, setHasSecret] = useState<Record<string, boolean>>({});
  /** The client secret of the owner's own registration, as typed. It leaves this page for the vault on save and is never read back. */
  const [oauthSecret, setOAuthSecret] = useState('');
  const [hasOAuthSecret, setHasOAuthSecret] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const savedId = saved?.id;
  const savedBots = useMemo(() => (saved !== undefined ? botsUsing(settings, saved) : []), [saved, settings]);

  // Whether each ticked bot has sign-in details that fit the connection as it is saved now. Only yes or no ever comes back.
  const refreshSecrets = useCallback(async (): Promise<void> => {
    if (savedId === undefined) return;
    const found: Record<string, boolean> = {};
    for (const botId of savedBots) {
      try {
        found[botId] = await window.waivebot.connectors.hasSecret(savedId, botId);
      } catch {
        found[botId] = false;
      }
    }
    setHasSecret(found);
    // Yes or no only, and "no" when one was saved for a registration that has since been changed.
    try {
      setHasOAuthSecret(await window.waivebot.connectors.hasOAuthClientSecret(savedId));
    } catch {
      setHasOAuthSecret(false);
    }
  }, [savedId, savedBots]);
  useEffect(() => {
    void refreshSecrets();
  }, [refreshSecrets]);

  // What is saved is the truth: after a save (or a change made elsewhere) the form shows the connection as stored.
  const savedJson = saved !== undefined ? JSON.stringify(saved) : '';
  const savedBotsKey = savedBots.join(',');
  useEffect(() => {
    if (savedJson === '') return;
    setDraft(JSON.parse(savedJson) as HttpApiConnector);
    setAllowed(new Set(savedBotsKey === '' ? [] : savedBotsKey.split(',')));
  }, [savedJson, savedBotsKey]);

  const existingIds = settings.connectors.map((connector) => connector.id);

  // ----- Starting a new connection: import, paste, or by hand ----------------

  const takeImport = async (text: string): Promise<void> => {
    setBusy(true);
    setNote(null);
    try {
      const result = await window.waivebot.connectors.importOpenApi(text);
      if (!result.ok) {
        setNote({ ok: false, text: result.message });
        return;
      }
      // A fresh import over a saved connection keeps its id, its name and where its sign-in details are bound.
      const id = saved?.id ?? uniqueConnectorId(existingIds, result.draft.id);
      setDraft(saved !== undefined ? { ...saved, operations: result.draft.operations } : { ...result.draft, id });
      setImportNotes(result.notes);
      setImportText('');
      setNote({ ok: true, text: `Read ${result.draft.operations.length} ${result.draft.operations.length === 1 ? 'action' : 'actions'} from the description. Nothing is saved until you press Save.` });
    } catch {
      setNote({ ok: false, text: 'The description could not be read. Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  const importFromFile = async (): Promise<void> => {
    try {
      const picked = await window.waivebot.connectors.pickFile('openapi');
      if (picked === null) return;
      if (picked.text === undefined) {
        setNote({ ok: false, text: 'That file could not be read, or is larger than 2 MB.' });
        return;
      }
      await takeImport(picked.text);
    } catch {
      setNote({ ok: false, text: 'The file could not be opened. Please try again.' });
    }
  };

  const importBox = (
    <fieldset className="connector-group">
      <legend>{draft === null ? 'Start from a description of the service' : 'Read the actions again from a description'}</legend>
      <p className="muted">
        Many services publish a description of what they can do (an “OpenAPI” or “Swagger” file). The app reads it on this computer; nothing in it is fetched from the internet or run.
      </p>
      <div className="row">
        <button type="button" data-testid="connector-import-file" disabled={busy} onClick={() => void importFromFile()}>
          Choose a file…
        </button>
        <span className="muted">or paste it here:</span>
      </div>
      <textarea
        rows={5}
        data-testid="connector-import-text"
        value={importText}
        spellCheck={false}
        placeholder={'{ "openapi": "3.0.0", … }'}
        onChange={(e) => setImportText(e.target.value)}
      />
      <div className="row">
        <button type="button" data-testid="connector-import-submit" disabled={busy || importText.trim() === ''} onClick={() => void takeImport(importText)}>
          Read this description
        </button>
      </div>
    </fieldset>
  );

  if (draft === null) {
    return (
      <div className="connector-editor" data-testid="connector-editor">
        <h3>A web service (API)</h3>
        {importBox}
        <fieldset className="connector-group">
          <legend>Or enter it by hand</legend>
          <p className="muted">You name the address of the service and each thing a bot may do there.</p>
          <div className="row">
            <button type="button" data-testid="connector-by-hand" onClick={() => setDraft(blankConnector(existingIds))}>
              Enter by hand
            </button>
          </div>
        </fieldset>
        {note !== null && (
          <p className={note.ok ? 'connector-ok' : 'connector-error'} data-testid="connector-note" role="status">
            {note.text}
          </p>
        )}
        <div className="row">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  // ----- Editing --------------------------------------------------------------

  const patch = (change: Partial<HttpApiConnector>): void => {
    setDraft({ ...draft, ...change });
    setNote(null);
  };
  const savedOperation = (name: string): HttpOperation | undefined => saved?.operations.find((operation) => operation.name === name);
  const advice = addressAdvice(draft);
  const dirty = saved === undefined || JSON.stringify(draft) !== JSON.stringify(saved) || [...allowed].sort().join(',') !== [...savedBots].sort().join(',');

  const addHost = (text: string): void => {
    const entry = hostEntryFrom(text);
    if (!entry.ok) {
      setNote({ ok: false, text: entry.message });
      return;
    }
    if (!draft.allowedHosts.includes(entry.entry)) patch({ allowedHosts: [...draft.allowedHosts, entry.entry] });
    setHostText('');
  };

  const addHandOperation = (): void => {
    if (hand === null) return;
    const built = operationFromHand(hand, draft.operations.map((operation) => operation.name));
    if (!built.ok) {
      setNote({ ok: false, text: built.message });
      return;
    }
    patch({ operations: [...draft.operations, built.operation] });
    setHand(null);
  };

  const save = async (): Promise<void> => {
    const withId = saved !== undefined ? draft : { ...draft, id: uniqueConnectorId(existingIds, draft.name.trim() !== '' ? draft.name : draft.id) };
    const checked = checkDraft(withId, saved);
    if (!checked.ok) {
      setNote({ ok: false, text: checked.message });
      return;
    }
    const connector = checked.connector;
    const typed = secretInputFor(connector.auth, secret);
    setBusy(true);
    try {
      const ok = await saveSettings(saveConnector(settings, connector, [...allowed]));
      if (!ok) {
        setNote({ ok: false, text: 'The connection could not be saved. Please try again.' });
        return;
      }
      let secretNote = '';
      if (typed !== null) {
        // Stored after the connection itself: what is typed is tied to where the connection points as saved.
        const targets = secretFor === 'all' ? [...allowed] : allowed.has(secretFor) ? [secretFor] : [];
        try {
          for (const botId of targets) await window.waivebot.connectors.setSecret(connector.id, botId, typed);
          secretNote = targets.length > 0 ? ' The sign-in details are stored; they cannot be shown again.' : ' Tick a bot to store the sign-in details for it.';
        } catch {
          secretNote = ' The sign-in details could not be stored. Enter them again.';
        }
      }
      if (connector.auth.type === 'oauth2' && connector.auth.clientAuth !== 'none' && oauthSecret !== '') {
        // After the connection itself, like the other sign-in details: the secret is tied to the registration as saved.
        try {
          await window.waivebot.connectors.setOAuthClientSecret(connector.id, oauthSecret);
          secretNote += ' The client secret is stored; it cannot be shown again.';
        } catch {
          secretNote += ' The client secret could not be stored. Check it and enter it again.';
        }
      }
      setOAuthSecret('');
      setSecret(EMPTY_SECRET);
      setNote({ ok: !secretNote.includes('could not'), text: `Saved.${secretNote}` });
      onSaved(connector.id);
    } finally {
      setBusy(false);
    }
  };

  const signIn = async (botId: string): Promise<void> => {
    if (saved === undefined) return;
    setBusy(true);
    try {
      const result = await window.waivebot.connectors.connectOAuth(saved.id, botId);
      setNote({ ok: result.ok, text: result.ok ? 'Signed in.' : oauthFailureText(result.message) });
      await refreshSecrets();
    } catch {
      setNote({ ok: false, text: 'The sign-in did not finish. Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  const check = async (): Promise<void> => {
    const botId = savedBots[0];
    if (saved === undefined || botId === undefined) {
      setNote({ ok: false, text: 'Tick at least one bot and save, then check the connection.' });
      return;
    }
    setBusy(true);
    try {
      const result = await window.waivebot.connectors.verify(saved.id, botId);
      setNote({ ok: result.ok, text: result.message });
    } catch {
      setNote({ ok: false, text: 'The check could not be run. Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (saved === undefined) return;
    setBusy(true);
    try {
      const ok = await saveSettings(removeConnector(settings, saved.id));
      if (ok) onClose();
      else setNote({ ok: false, text: 'The connection could not be deleted. Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  const auth = draft.auth;
  // A name and a secret that belong together, in two boxes.
  const typedPair = auth.type === 'basic' || auth.type === 'client-credentials';
  const needsTypedSecret = auth.type === 'api-key' || auth.type === 'bearer' || typedPair;
  const tickedBots = settings.bots.filter((bot) => allowed.has(bot.id));
  const testOperation = testing !== null ? saved?.operations.find((operation) => operation.name === testing) : undefined;

  return (
    <form
      className="connector-editor"
      data-testid="connector-editor"
      data-connector-id={saved?.id ?? ''}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>{saved !== undefined ? saved.name : 'A new web service'}</h3>

      <label className="connector-field">
        Name
        <input data-testid="connector-name" value={draft.name} maxLength={80} placeholder="for example: Our shop" onChange={(e) => patch({ name: e.target.value })} />
        <span className="muted">What you call this service. Bots see this name too.</span>
      </label>

      <label className="connector-field">
        Address of the service
        <input data-testid="connector-base-url" className="mono" value={draft.baseUrl} maxLength={2048} placeholder="https://api.example.com/v1" autoComplete="off" spellCheck={false} onChange={(e) => patch({ baseUrl: e.target.value.trim() })} />
        <span className="muted">Every action below is an address under this one.</span>
      </label>
      {advice.problems.map((problem) => (
        <p key={problem} className="connector-error" data-testid="connector-address-problem">
          {problem}
        </p>
      ))}

      <label className="connector-check">
        <input type="checkbox" data-testid="connector-enabled" checked={draft.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
        Switched on
      </label>

      <fieldset className="connector-group">
        <legend>Allowed addresses</legend>
        <p className="muted">
          A bot using this connection can reach the service&apos;s own address and the addresses listed here, and nothing else, even if the service tries to send it somewhere else. Each address is listed exactly, with its port if it has one.
        </p>
        <ul className="connector-hosts">
          {draft.allowedHosts.length === 0 && <li className="muted">Only the service&apos;s own address.</li>}
          {draft.allowedHosts.map((host) => (
            <li key={host} className="row" data-testid="connector-host">
              <span className="mono">{host}</span>
              <button type="button" className="ghost" aria-label={`Remove ${host}`} onClick={() => patch({ allowedHosts: draft.allowedHosts.filter((entry) => entry !== host) })}>
                Remove
              </button>
            </li>
          ))}
        </ul>
        <div className="row">
          <input data-testid="connector-host-input" className="mono" value={hostText} placeholder="files.example.com or 192.168.1.20:8080" autoComplete="off" spellCheck={false} onChange={(e) => setHostText(e.target.value)} />
          <button type="button" data-testid="connector-host-add" disabled={hostText.trim() === ''} onClick={() => addHost(hostText)}>
            Add address
          </button>
          {advice.suggestEntry !== undefined && (
            <button type="button" data-testid="connector-host-suggest" onClick={() => addHost(advice.suggestEntry ?? '')}>
              Add {advice.suggestEntry}
            </button>
          )}
        </div>
        {advice.warnings.map((warning) => (
          <p key={warning} className="connector-warning" data-testid="connector-host-warning" role="note">
            {warning}
          </p>
        ))}
      </fieldset>

      <fieldset className="connector-group">
        <legend>What a bot may do there</legend>
        <p className="muted">
          Each line is one action. An action that only reads runs without asking. An action that changes something asks you first and shows you exactly what will be sent, every time, unless the bot is set to Full auto. You can mark a reading action as one that changes things; once saved, that mark stays.
        </p>
        {draft.operations.length === 0 && <p className="muted">No actions yet. Read them from a description, or add one by hand.</p>}
        <table className="connector-ops">
          <tbody>
            {draft.operations.map((operation) => {
              const mark = accessMark(operation, savedOperation(operation.name));
              return (
                <tr key={operation.name} data-testid={`connector-op-${operation.name}`} data-access={mark.access}>
                  <td>
                    <div className="mono">
                      {operation.method} {operation.path}
                    </div>
                    <input
                      className="connector-op-description"
                      aria-label={`What ${operation.name} does`}
                      value={operation.description}
                      maxLength={2000}
                      placeholder="What this action does, in a few words"
                      onChange={(e) => patch({ operations: draft.operations.map((entry) => (entry.name === operation.name ? { ...entry, description: e.target.value } : entry)) })}
                    />
                    <div className="muted">
                      Tool name: <span className="mono">{operation.name}</span>
                    </div>
                  </td>
                  <td>
                    <label className="connector-check">
                      <input
                        type="checkbox"
                        data-testid={`connector-op-access-${operation.name}`}
                        checked={mark.access === 'write'}
                        disabled={!mark.canChange}
                        onChange={(e) => patch({ operations: draft.operations.map((entry) => (entry.name === operation.name ? setRaised(entry, e.target.checked, savedOperation(entry.name)) : entry)) })}
                      />
                      Changes things
                    </label>
                    <div className={mark.access === 'write' ? 'connector-mark-write' : 'muted'}>{mark.label}</div>
                    {sendsContent(operation) && (
                      <label className="connector-field">
                        Content is sent
                        <select
                          data-testid={`connector-op-encoding-${operation.name}`}
                          value={operation.bodyEncoding}
                          title={BODY_ENCODING_NOTE}
                          onChange={(e) => patch({ operations: draft.operations.map((entry) => (entry.name === operation.name ? setBodyEncoding(entry, e.target.value === 'form' ? 'form' : 'json') : entry)) })}
                        >
                          <option value="json">{BODY_ENCODING_LABELS.json}</option>
                          <option value="form">{BODY_ENCODING_LABELS.form}</option>
                        </select>
                      </label>
                    )}
                  </td>
                  <td className="connector-op-buttons">
                    {saved !== undefined && savedOperation(operation.name) !== undefined && (
                      <button type="button" data-testid={`connector-test-${operation.name}`} disabled={dirty} title={dirty ? 'Save your changes first' : undefined} onClick={() => setTesting(operation.name)}>
                        Test call
                      </button>
                    )}
                    <button type="button" className="ghost" aria-label={`Remove ${operation.name}`} onClick={() => patch({ operations: draft.operations.filter((entry) => entry.name !== operation.name) })}>
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {dirty && saved !== undefined && draft.operations.length > 0 && <p className="muted">Save your changes to test them.</p>}
        {testOperation !== undefined && saved !== undefined && !dirty && (
          <TestCallPanel key={testOperation.name} connector={saved} operation={testOperation} bots={settings.bots.filter((bot) => savedBots.includes(bot.id)).map((bot) => ({ id: bot.id, name: bot.name }))} onClose={() => setTesting(null)} />
        )}

        {hand === null ? (
          <div className="row">
            <button type="button" data-testid="connector-op-add" onClick={() => setHand(EMPTY_HAND)}>
              Add an action by hand
            </button>
          </div>
        ) : (
          <div className="connector-hand" data-testid="connector-op-form">
            <div className="row">
              <select data-testid="connector-op-method" aria-label="Kind of action" value={hand.method} onChange={(e) => setHand({ ...hand, method: e.target.value as HandOperation['method'] })}>
                {METHODS.map((method) => (
                  <option key={method} value={method}>
                    {method}
                    {method === 'GET' || method === 'HEAD' ? ' (reads)' : ' (changes things)'}
                  </option>
                ))}
              </select>
              <input data-testid="connector-op-path" className="mono" aria-label="Address of the action" value={hand.path} placeholder="/orders/{id}" autoComplete="off" spellCheck={false} onChange={(e) => setHand({ ...hand, path: e.target.value })} />
            </div>
            {hand.method !== 'GET' && hand.method !== 'HEAD' && (
              <label className="connector-field">
                How the content is sent
                <select data-testid="connector-body-encoding" value={hand.bodyEncoding ?? 'json'} onChange={(e) => setHand({ ...hand, bodyEncoding: e.target.value === 'form' ? 'form' : 'json' })}>
                  <option value="json">{BODY_ENCODING_LABELS.json}</option>
                  <option value="form">{BODY_ENCODING_LABELS.form}</option>
                </select>
                {hand.bodyEncoding === 'form' && <span className="muted">{BODY_ENCODING_NOTE}</span>}
              </label>
            )}
            <input data-testid="connector-op-description" aria-label="What the action does" value={hand.description} maxLength={2000} placeholder="What this action does, for example: Look up one order by its number" onChange={(e) => setHand({ ...hand, description: e.target.value })} />
            <p className="muted">A part in curly brackets, like {'{id}'}, is a value the bot fills in. Other values can be added here:</p>
            {hand.parameters.map((parameter, index) => {
              const change = (next: Partial<HandParameter>): void => setHand({ ...hand, parameters: hand.parameters.map((entry, at) => (at === index ? { ...entry, ...next } : entry)) });
              return (
                <div key={index} className="row" data-testid="connector-op-param">
                  <input aria-label="Name of the value" value={parameter.name} maxLength={100} placeholder="name" autoComplete="off" onChange={(e) => change({ name: e.target.value })} />
                  <select aria-label="Where the value goes" value={parameter.in} onChange={(e) => change({ in: e.target.value as HandParameter['in'] })}>
                    {(['query', 'body', 'header', 'path'] as const).map((where) => (
                      <option key={where} value={where}>
                        {WHERE_WORDS[where]}
                      </option>
                    ))}
                  </select>
                  <select aria-label="Kind of value" value={parameter.kind} onChange={(e) => change({ kind: e.target.value as HandParameter['kind'] })}>
                    <option value="text">Text</option>
                    <option value="number">Number</option>
                    <option value="yes-no">Yes or no</option>
                  </select>
                  <label className="connector-check">
                    <input type="checkbox" checked={parameter.required} onChange={(e) => change({ required: e.target.checked })} />
                    Always needed
                  </label>
                  <button type="button" className="ghost" onClick={() => setHand({ ...hand, parameters: hand.parameters.filter((_, at) => at !== index) })}>
                    Remove
                  </button>
                </div>
              );
            })}
            <div className="row">
              <button type="button" data-testid="connector-op-param-add" onClick={() => setHand({ ...hand, parameters: [...hand.parameters, { name: '', in: 'query', kind: 'text', required: false }] })}>
                Add a value
              </button>
              <span className="spacer" />
              <button type="button" onClick={() => setHand(null)}>
                Cancel
              </button>
              <button type="button" data-testid="connector-op-save" onClick={addHandOperation}>
                Add this action
              </button>
            </div>
          </div>
        )}
      </fieldset>

      {saved !== undefined && importBox}
      {importNotes.length > 0 && (
        <ul className="connector-notes" data-testid="connector-import-notes">
          {importNotes.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      )}

      <fieldset className="connector-group">
        <legend>Sign-in</legend>
        <label className="connector-field">
          How the service knows it is you
          <select data-testid="connector-auth-type" value={auth.type} onChange={(e) => patch({ auth: authOfType(e.target.value as ConnectorAuth['type'], auth) })}>
            {(Object.keys(AUTH_LABELS) as ConnectorAuth['type'][]).filter((type) => type !== 'client-credentials' || auth.type === type).map((type) => (
              <option key={type} value={type}>
                {AUTH_LABELS[type]}
              </option>
            ))}
          </select>
        </label>
        {auth.type === 'api-key' && (
          <div className="row">
            <label className="connector-field">
              The key is sent
              <select data-testid="connector-auth-in" value={auth.in} onChange={(e) => patch({ auth: { ...auth, in: e.target.value === 'query' ? 'query' : 'header' } })}>
                <option value="header">As a header (the usual way)</option>
                <option value="query">In the address</option>
              </select>
            </label>
            <label className="connector-field">
              Under the name
              <input data-testid="connector-auth-name" className="mono" value={auth.name} maxLength={100} autoComplete="off" spellCheck={false} onChange={(e) => patch({ auth: { ...auth, name: e.target.value.trim() } })} />
            </label>
          </div>
        )}
        {auth.type === 'oauth2' && (
          <>
            <label className="connector-field">
              Client id
              <input data-testid="connector-auth-client-id" className="mono" value={auth.clientId === 'enter-your-client-id' ? '' : auth.clientId} maxLength={256} autoComplete="off" spellCheck={false} onChange={(e) => patch({ auth: { ...auth, clientId: e.target.value.trim() } })} />
              <span className="muted">The service gives you this when you register waivebot as an app with it. It is not a secret.</span>
            </label>
            <label className="connector-field">
              Sign-in page
              <input data-testid="connector-auth-authorize" className="mono" value={auth.authorizationUrl} maxLength={2048} autoComplete="off" spellCheck={false} onChange={(e) => patch({ auth: { ...auth, authorizationUrl: e.target.value.trim() } })} />
            </label>
            <label className="connector-field">
              Token address
              <input data-testid="connector-auth-token" className="mono" value={auth.tokenUrl} maxLength={2048} autoComplete="off" spellCheck={false} onChange={(e) => patch({ auth: { ...auth, tokenUrl: e.target.value.trim() } })} />
            </label>
            <label className="connector-field">
              What to ask permission for (one per line)
              <textarea rows={2} data-testid="connector-auth-scopes" className="mono" value={auth.scopes.join('\n')} spellCheck={false} onChange={(e) => patch({ auth: { ...auth, scopes: e.target.value.split(/\s+/).filter((scope) => scope !== '').slice(0, 50) } })} />
            </label>
            <label className="connector-field">
              How the app proves which registration it is
              <select data-testid="connector-oauth-client-auth" value={auth.clientAuth} onChange={(e) => patch({ auth: { ...auth, clientAuth: e.target.value === 'post' ? 'post' : e.target.value === 'basic' ? 'basic' : 'none' } })}>
                {(['none', 'post', 'basic'] as const).map((how) => (
                  <option key={how} value={how}>
                    {OAUTH_CLIENT_AUTH_LABELS[how]}
                  </option>
                ))}
              </select>
            </label>
            {auth.clientAuth !== 'none' && (
              <label className="connector-field">
                Client secret
                <input
                  type="password"
                  data-testid="connector-oauth-secret"
                  data-stored={String(hasOAuthSecret)}
                  value={oauthSecret}
                  maxLength={4096}
                  autoComplete="new-password"
                  placeholder={hasOAuthSecret ? 'Stored. Type here only to replace it.' : ''}
                  onChange={(e) => setOAuthSecret(e.target.value)}
                />
                <span className="muted">{OAUTH_SECRET_NOTE}</span>
              </label>
            )}
            <div className="row">
              <button
                type="button"
                data-testid="connector-oauth-signin"
                disabled={busy || dirty || oauthSecret !== '' || saved === undefined || botToSignIn(savedBots, hasSecret) === undefined || (auth.clientAuth !== 'none' && !hasOAuthSecret)}
                onClick={() => {
                  const botId = botToSignIn(savedBots, hasSecret);
                  if (botId !== undefined) void signIn(botId);
                }}
              >
                {savedBots.length > 0 && savedBots.every((botId) => hasSecret[botId] === true) ? 'Sign in again' : 'Sign in'}
              </button>
              <span className="muted">
                {saved === undefined || dirty || oauthSecret !== ''
                  ? 'Save the connection first.'
                  : savedBots.length === 0
                    ? 'Tick a bot and save, then sign in.'
                    : auth.clientAuth !== 'none' && !hasOAuthSecret
                      ? 'Enter the client secret and save, then sign in.'
                      : savedBots.length > 1
                        ? 'Each bot signs in separately: use “Sign in” beside each bot below.'
                        : 'Opens the service\'s own page in your browser. If the sign-in ends later, sign in again here.'}
              </span>
            </div>
            <p className="muted">Tried against a stand-in only, not against a real service.</p>
          </>
        )}
        {needsTypedSecret && (
          <div className="connector-secret-box">
            {typedPair && (
              <label className="connector-field">
                {auth.type === 'basic' ? 'User name' : 'Client ID'}
                <input data-testid="connector-secret-username" value={secret.username} maxLength={320} autoComplete="off" onChange={(e) => setSecret({ ...secret, username: e.target.value })} />
              </label>
            )}
            <label className="connector-field">
              {auth.type === 'basic' ? 'Password' : auth.type === 'client-credentials' ? 'Client secret' : auth.type === 'api-key' ? 'Key' : 'Token'}
              <input
                type="password"
                data-testid="connector-secret"
                value={typedPair ? secret.password : secret.key}
                maxLength={16_384}
                autoComplete="new-password"
                placeholder={Object.values(hasSecret).some(Boolean) ? 'Stored. Type here only to replace it.' : ''}
                onChange={(e) => setSecret(typedPair ? { ...secret, password: e.target.value } : { ...secret, key: e.target.value })}
              />
              <span className="muted">
                Kept in the app&apos;s protected store, added to a request only as it leaves for the service&apos;s own address, and never shown to a bot or on this page again. If you later change the address, the allowed addresses or the kind of sign-in, it has to be entered again.
              </span>
            </label>
            {tickedBots.length > 1 && (
              <label className="connector-field">
                Store it for
                <select data-testid="connector-secret-for" value={secretFor} onChange={(e) => setSecretFor(e.target.value)}>
                  <option value="all">Every ticked bot</option>
                  {tickedBots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      Only {bot.name}
                    </option>
                  ))}
                </select>
                <span className="muted">Each bot holds its own copy, so you can give different bots different keys.</span>
              </label>
            )}
          </div>
        )}
      </fieldset>

      <BotGrants
        bots={settings.bots}
        allowed={allowed}
        onToggle={(botId, on) => {
          const next = new Set(allowed);
          if (on) next.add(botId);
          else next.delete(botId);
          setAllowed(next);
          setNote(null);
        }}
        status={(botId) => {
          if (auth.type === 'none' || saved === undefined || !savedBots.includes(botId)) return null;
          const stored = hasSecret[botId] === true;
          return (
            <>
              <span className={stored ? 'connector-ok' : 'connector-warning-inline'} data-testid={`connector-bot-secret-${botId}`}>
                {stored ? 'Sign-in details stored' : auth.type === 'oauth2' ? 'Not signed in' : 'Sign-in details needed'}
              </span>
              {auth.type === 'oauth2' && !dirty && (
                <button type="button" data-testid={`connector-bot-signin-${botId}`} disabled={busy} onClick={() => void signIn(botId)}>
                  {stored ? 'Sign in again' : 'Sign in'}
                </button>
              )}
              {stored && (
                <button
                  type="button"
                  className="ghost"
                  disabled={busy}
                  onClick={() => {
                    void window.waivebot.connectors.removeSecret(saved.id, botId).then(refreshSecrets, () => setNote({ ok: false, text: 'The sign-in details could not be removed. Please try again.' }));
                  }}
                >
                  Forget
                </button>
              )}
            </>
          );
        }}
      />

      {note !== null && (
        <p className={note.ok ? 'connector-ok' : 'connector-error'} data-testid="connector-note" role="status">
          {note.text}
        </p>
      )}

      <div className="row connector-actions">
        <button type="submit" className="primary" data-testid="connector-save" disabled={busy}>
          Save
        </button>
        {saved !== undefined && (
          <button type="button" data-testid="connector-verify" disabled={busy || dirty} title={dirty ? 'Save your changes first' : undefined} onClick={() => void check()}>
            Check connection
          </button>
        )}
        <button type="button" onClick={onClose}>
          Close
        </button>
        <span className="spacer" />
        {saved !== undefined &&
          (confirmDelete ? (
            <>
              <span className="muted">Delete this connection and its stored sign-in details?</span>
              <button type="button" className="danger" data-testid="connector-delete-confirm" disabled={busy} onClick={() => void remove()}>
                Yes, delete it
              </button>
              <button type="button" onClick={() => setConfirmDelete(false)}>
                Keep it
              </button>
            </>
          ) : (
            <button type="button" className="danger" data-testid="connector-delete" disabled={busy} onClick={() => setConfirmDelete(true)}>
              Delete
            </button>
          ))}
      </div>
    </form>
  );
}
