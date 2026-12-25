import { isEmbeddingModelId } from '../../../../shared/presets';
import type { ModelRef, Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { copy } from '../onboarding/copy';

interface ModelPickerProps {
  settings: Settings;
  /** The model chosen for the open conversation only, if any. */
  pinned?: ModelRef | null;
  /**
   * Present while a conversation is under way: a choice then applies to that
   * conversation alone and leaves the everyday model as it is.
   */
  onPin?: ((model: ModelRef) => void) | undefined;
}

export function ModelPicker({ settings, pinned = null, onPin }: ModelPickerProps) {
  const models = useAppStore((s) => s.models);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const refreshAllModels = useAppStore((s) => s.refreshAllModels);

  const enabled = settings.providers.filter((p) => p.enabled);
  const selected = pinned ?? settings.roles.main ?? '';
  const simple = settings.ui.simpleMode;
  const listed = new Set<string>();
  for (const provider of enabled) {
    for (const model of models[provider.id]?.models ?? []) listed.add(`${provider.id}/${model.id}`);
  }
  const anyLoading = enabled.some((p) => models[p.id]?.status === 'loading');

  return (
    <div className="model-picker">
      <select
        data-testid="model-picker"
        aria-label="Model"
        title={onPin !== undefined ? 'Changes the model for this conversation only' : undefined}
        data-pinned={pinned !== null}
        value={selected}
        disabled={enabled.length === 0}
        onChange={(e) => {
          const value = e.target.value;
          if (value === '') return;
          if (onPin !== undefined) {
            onPin(value);
            return;
          }
          void saveSettings({ ...settings, roles: { ...settings.roles, main: value } });
        }}
      >
        <option value="" disabled>
          {enabled.length === 0 ? copy.noModelYet : 'Choose a model'}
        </option>
        {/* Keeps the saved choice visible while its provider is still loading or unreachable. */}
        {selected !== '' && !listed.has(selected) && <option value={selected}>{simple ? selected.slice(selected.indexOf('/') + 1) : selected} (unavailable)</option>}
        {enabled.map((provider) => {
          const list = models[provider.id];
          return (
            <optgroup key={provider.id} label={provider.label}>
              {(list === undefined || (list.status === 'loading' && list.models.length === 0)) && (
                <option disabled>{provider.label} / loading…</option>
              )}
              {list?.status === 'error' && (
                <option disabled>
                  {provider.label} / could not list models: {list.error ?? 'unknown error'}
                </option>
              )}
              {list?.status === 'ready' && list.models.length === 0 && (
                <option disabled>{provider.label} / no models</option>
              )}
              {(list?.models ?? []).filter((model) => !isEmbeddingModelId(model.id) || `${provider.id}/${model.id}` === selected).map((model) => (
                <option key={model.id} value={`${provider.id}/${model.id}`}>
                  {/* Simple mode names the model and leaves out where it is served from. */}
                  {simple ? model.id : `${provider.label} / ${model.id}`}
                </option>
              ))}
            </optgroup>
          );
        })}
      </select>
      <button
        type="button"
        className="ghost"
        title="Reload model lists"
        aria-label="Reload model lists"
        disabled={enabled.length === 0 || anyLoading}
        onClick={refreshAllModels}
      >
        {anyLoading ? '…' : '↻'}
      </button>
    </div>
  );
}
