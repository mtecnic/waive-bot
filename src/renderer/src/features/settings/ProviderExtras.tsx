import { useCallback, useEffect, useState } from 'react';
import type { ProviderConfig, Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { errorText } from '../chat/errorMessages';
import { learnedNotes, nextExtraKeyId, withExtraKey, withoutExtraKey, withoutLearned } from './settingsUi';

/**
 * A second key for the same provider, used when the first is refused or over
 * its limit. Write-only like the first: the page can ask whether one is
 * saved, never read it back.
 */
export function ExtraKeyControl({ provider, settings }: { provider: ProviderConfig; settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const keyId = provider.extraKeyIds[0];
  const [saved, setSaved] = useState<boolean | null>(null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (keyId === undefined) {
      setSaved(false);
      return;
    }
    try {
      setSaved(await window.waivebot.vault.hasSecret(keyId));
    } catch {
      setSaved(false);
    }
  }, [keyId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (vaultAvailable === false) return null;

  const save = async (): Promise<void> => {
    if (value === '') return;
    setBusy(true);
    setError(null);
    try {
      const id = keyId ?? nextExtraKeyId(provider, settings.providers);
      // The provider must list the key's name first: the vault ties a key to
      // where it may be sent, and only a listed name has a destination.
      if (keyId === undefined && !(await saveSettings(withExtraKey(settings, provider.id, id)))) {
        setError('The key could not be saved. Please try again.');
        return;
      }
      await window.waivebot.vault.setSecret(id, value);
      setValue('');
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (keyId === undefined) return;
    setBusy(true);
    setError(null);
    try {
      await window.waivebot.vault.deleteSecret(keyId);
      await saveSettings(withoutExtraKey(settings, provider.id, keyId));
      setSaved(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="row key-row"
      data-testid="provider-extra-key"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <span className={saved === true ? 'key-status key-saved' : 'key-status'} data-testid="extra-key-status">
        {saved === null ? 'Checking…' : saved ? 'Second key saved' : 'No second key'}
      </span>
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label="Second API key"
        data-testid="extra-key-input"
        placeholder={saved === true ? 'Replace second key' : 'Second API key (optional)'}
        title="Used when the first key is refused or has reached its limit"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
        }}
      />
      <button type="submit" data-testid="extra-key-save" disabled={busy || value === ''}>
        Save
      </button>
      {saved === true && (
        <button type="button" className="ghost" data-testid="extra-key-remove" disabled={busy} onClick={() => void remove()}>
          Remove
        </button>
      )}
      {error !== null && (
        <span className="inline-error" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}

/** What the app learned from this provider's refusals, with a way to take it back. */
export function LearnedNotes({ provider, settings }: { provider: ProviderConfig; settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const notes = learnedNotes(provider);
  if (notes.length === 0) return null;
  return (
    <div className="settings-learned" data-testid="provider-learned">
      <div className="muted">
        Learned from this provider’s answers, so requests it would refuse are not sent again:
      </div>
      <ul>
        {notes.map((note) => (
          <li key={note} className="mono">
            {note}
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="ghost"
        data-testid="provider-learned-reset"
        title="It is learned again if the provider refuses again"
        onClick={() => {
          void saveSettings(withoutLearned(settings, provider.id));
        }}
      >
        Forget these
      </button>
    </div>
  );
}
