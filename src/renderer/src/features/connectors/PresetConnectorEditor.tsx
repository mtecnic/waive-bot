import { useCallback, useEffect, useMemo, useState } from 'react';
import type { HttpApiConnector } from '../../../../shared/connectors';
import type { Settings } from '../../../../shared/settings';
import { keyProblem, presetAllowsChanges, presetConnector, shopAddress, shopAddressShown, withChanges } from '../../../../shared/shopPresets';
import type { ShopPreset } from '../../../../shared/shopPresets';
import { BotGrants } from './BotGrants';
import { botsUsing, removeConnector, saveConnector, uniqueConnectorId } from './model';

export interface PresetConnectorEditorProps {
  preset: ShopPreset;
  settings: Settings;
  /** Saves settings; false when the save failed. */
  saveSettings: (next: Settings) => Promise<boolean>;
  /** Absent to set up a new connection. */
  saved?: HttpApiConnector;
  onSaved: (connectorId: string) => void;
  /** Opens the full form of a web service, with every address and action. */
  onAllSettings: () => void;
  onClose: () => void;
}

/**
 * The short form of a ready-made connection: the shop's address, a key, which
 * bots may use it and whether they may ask for changes. What it saves is an
 * ordinary web-service connection, and it checks it at once, so the owner
 * knows whether the key works before a bot meets it.
 */
export function PresetConnectorEditor({ preset, settings, saveSettings, saved, onSaved, onAllSettings, onClose }: PresetConnectorEditorProps) {
  const [name, setName] = useState(saved?.name ?? preset.name);
  const [address, setAddress] = useState(saved !== undefined ? shopAddressShown(saved.baseUrl) : '');
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [changes, setChanges] = useState(saved !== undefined && presetAllowsChanges(preset, saved.operations));
  const [allowed, setAllowed] = useState<Set<string>>(() => new Set(saved !== undefined ? botsUsing(settings, saved) : []));
  const [hasKey, setHasKey] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const savedId = saved?.id;
  const savedBots = useMemo(() => (saved !== undefined ? botsUsing(settings, saved) : []), [saved, settings]);

  // Only yes or no ever comes back; a key that was stored for another address counts as none.
  const refreshKeys = useCallback(async (): Promise<Record<string, boolean>> => {
    const found: Record<string, boolean> = {};
    if (savedId !== undefined) for (const botId of savedBots) found[botId] = await window.waivebot.connectors.hasSecret(savedId, botId).catch(() => false);
    setHasKey(found);
    return found;
  }, [savedId, savedBots]);
  useEffect(() => {
    void refreshKeys();
  }, [refreshKeys]);

  const typedKey = secret.trim() !== '' || username.trim() !== '';
  const anyStored = Object.values(hasKey).some(Boolean);
  const fail = (text: string): void => setNote({ ok: false, text });

  const save = async (): Promise<void> => {
    // An address nobody touched stays as it is saved, also one the owner changed under "All settings".
    const where = saved !== undefined && address === shopAddressShown(saved.baseUrl) ? { ok: true as const, baseUrl: saved.baseUrl, allowedHosts: undefined } : shopAddress(preset, address);
    if (!where.ok) return fail(where.message);
    if (name.trim() === '') return fail('Give the connection a name.');
    if (allowed.size === 0) return fail('Tick at least one bot that may use it.');
    // A bot without a stored key needs one now: each holds its own copy.
    const missing = [...allowed].filter((botId) => hasKey[botId] !== true || saved?.baseUrl !== where.baseUrl);
    if (typedKey || missing.length > 0) {
      if (!typedKey) return fail(saved === undefined ? 'Enter the key.' : 'Enter the key again: a bot you ticked has none yet, or the address has changed.');
      const problem = keyProblem(preset, { username, secret });
      if (problem !== null) return fail(problem);
    }
    setBusy(true);
    setNote(null);
    try {
      const connector: HttpApiConnector =
        saved !== undefined
          ? { ...saved, name: name.trim(), baseUrl: where.baseUrl, ...(where.allowedHosts !== undefined ? { allowedHosts: where.allowedHosts } : {}), operations: withChanges(preset, saved.operations, changes) }
          : presetConnector(preset, { id: uniqueConnectorId(settings.connectors.map((entry) => entry.id), name), name: name.trim(), baseUrl: where.baseUrl, ...(where.allowedHosts !== undefined ? { allowedHosts: where.allowedHosts } : {}), changes });
      if (!(await saveSettings(saveConnector(settings, connector, [...allowed])))) return fail('The connection could not be saved. Please try again.');
      onSaved(connector.id);
      if (typedKey) {
        // After the connection itself: a key is tied to where the connection points as saved.
        const input = preset.keyLabels.username !== undefined ? { basic: { username: username.trim(), password: secret.trim() } } : { bearer: secret.trim() };
        try {
          for (const botId of allowed) await window.waivebot.connectors.setSecret(connector.id, botId, input);
        } catch {
          return fail('The connection is saved, but the key could not be stored. Enter it again.');
        }
        setUsername('');
        setSecret('');
      }
      const first = [...allowed][0] ?? '';
      const result = await window.waivebot.connectors.verify(connector.id, first).catch(() => null);
      if (result === null) fail('Saved. The check could not be run. Press the button again to repeat it.');
      else setNote({ ok: result.ok, text: result.ok ? `Saved, and it works: ${result.message}` : `Saved, but it does not work yet. ${result.message}` });
      setHasKey(Object.fromEntries([...allowed].map((botId) => [botId, true])));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (saved === undefined) return;
    setBusy(true);
    try {
      if (await saveSettings(removeConnector(settings, saved.id))) onClose();
      else fail('The connection could not be deleted. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const stored = anyStored ? 'Stored. Type here only to replace it.' : '';
  return (
    <form
      className="connector-editor"
      data-testid="preset-editor"
      data-preset={preset.id}
      data-connector-id={saved?.id}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>{saved !== undefined ? saved.name : preset.name}</h3>
      <p className="muted">{preset.about}</p>

      <fieldset className="connector-group">
        <legend>Your {preset.baseUrl === undefined ? (preset.place ?? 'shop') : 'account'}</legend>
        <label className="connector-field">
          Name of this connection
          <input data-testid="preset-name" value={name} maxLength={80} autoComplete="off" onChange={(e) => setName(e.target.value)} />
        </label>
        {preset.baseUrl === undefined && (
          <label className="connector-field">
            {preset.addressLabel ?? 'Address of the shop'}
            <input data-testid="preset-address" className="mono" value={address} maxLength={2000} placeholder={preset.addressHint ?? 'https://shop.example.com'} autoComplete="off" spellCheck={false} onChange={(e) => setAddress(e.target.value)} />
            {preset.addressNote !== undefined && <span className="muted">{preset.addressNote}</span>}
          </label>
        )}
      </fieldset>

      <fieldset className="connector-group">
        <legend>The key</legend>
        <ol className="connector-steps">
          {preset.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {preset.keyLabels.username !== undefined && (
          <label className="connector-field">
            {preset.keyLabels.username}
            <input data-testid="preset-username" className="mono" value={username} maxLength={320} placeholder={stored} autoComplete="off" spellCheck={false} onChange={(e) => setUsername(e.target.value)} />
          </label>
        )}
        <label className="connector-field">
          {preset.keyLabels.secret}
          <input type="password" data-testid="preset-secret" value={secret} maxLength={16_384} placeholder={stored} autoComplete="new-password" onChange={(e) => setSecret(e.target.value)} />
          <span className="muted">Kept in the app&apos;s protected store, sent to {preset.baseUrl === undefined && preset.place === undefined ? 'your shop' : preset.name} only, and never shown to a bot or on this page again.</span>
        </label>
      </fieldset>

      <fieldset className="connector-group">
        <legend>What bots may do</legend>
        <p className="muted">Bots you tick below can look things up without asking.</p>
        {preset.changesNote !== undefined ? (
          <label className="connector-check">
            <input type="checkbox" data-testid="preset-changes" checked={changes} onChange={(e) => setChanges(e.target.checked)} />
            <span>
              {preset.changesLabel ?? 'They may also ask to change things'}
              <span className="muted connector-check-note">{preset.changesNote}</span>
            </span>
          </label>
        ) : (
          <p className="muted">They cannot change anything there.</p>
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
        status={(botId) => (saved !== undefined && savedBots.includes(botId) ? <span className={hasKey[botId] === true ? 'connector-ok' : 'connector-warning-inline'}>{hasKey[botId] === true ? 'Key stored' : 'Key needed'}</span> : null)}
      />

      {note !== null && (
        <p className={note.ok ? 'connector-ok' : 'connector-error'} data-testid="connector-note" role="status">
          {note.text}
        </p>
      )}

      <div className="row connector-actions">
        <button type="submit" className="primary" data-testid="preset-save" disabled={busy}>
          {busy ? 'Checking…' : 'Save and check'}
        </button>
        <button type="button" onClick={onClose}>
          Close
        </button>
        <span className="spacer" />
        {saved !== undefined && !confirmDelete && (
          <>
            <button type="button" className="ghost" data-testid="preset-all-settings" onClick={onAllSettings}>
              All settings
            </button>
            <button type="button" className="danger" data-testid="connector-delete" disabled={busy} onClick={() => setConfirmDelete(true)}>
              Delete
            </button>
          </>
        )}
        {confirmDelete && (
          <>
            <span className="muted">Delete this connection and its stored key? Nothing in {preset.name} is touched.</span>
            <button type="button" className="danger" data-testid="connector-delete-confirm" disabled={busy} onClick={() => void remove()}>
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
