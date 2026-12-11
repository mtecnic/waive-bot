import { CUSTOM_PRESET_ID, PRESETS, findPreset, isLoopbackUrl, normalizeBaseUrl, uniqueProviderId } from '../../../../shared/presets';
import type { AuthKind, ProviderConfig } from '../../../../shared/settings';
import { canonicalBaseUrl } from '../../../../shared/url';

/** What the Add provider form holds while the user edits it. The preset table itself is in shared/presets. */
export interface ProviderDraft {
  presetId: string;
  label: string;
  baseUrl: string;
  auth: AuthKind;
  /** With auth 'custom-header': the header the key is sent in. */
  authHeader?: string;
}

export function providerFromDraft(draft: ProviderDraft, existing: readonly ProviderConfig[]): ProviderConfig {
  const preset = findPreset(draft.presetId);
  const adapter = preset?.adapter ?? 'openai-chat';
  // However the address was typed (with or without /v1, with a pasted
  // endpoint path), an OpenAI-style provider is stored in one form.
  const baseUrl = adapter === 'openai-chat' ? canonicalBaseUrl(draft.baseUrl) : normalizeBaseUrl(draft.baseUrl);
  // Derived from the address rather than the preset: an Ollama URL edited to
  // point at another machine must not be treated as offline-safe.
  const loopback = isLoopbackUrl(baseUrl);
  return {
    id: uniqueProviderId(
      existing.map((p) => p.id),
      draft.presetId,
    ),
    label: draft.label.trim(),
    adapter,
    baseUrl,
    auth: draft.auth,
    ...(draft.auth === 'custom-header' ? { authHeader: (draft.authHeader ?? '').trim() } : {}),
    local: loopback,
    // A typed address that is not this PC is treated as online: only a scan,
    // which checks the address is on the local network, marks one 'network'.
    location: loopback ? 'this-pc' : 'online',
    preset: draft.presetId,
    compat: { ...(preset?.compat ?? {}) },
    enabled: true,
    extraKeyIds: [],
  };
}

/**
 * The form as it starts for a preset. Everything comes from the one preset
 * table; the form adds nothing of its own, so a provider made here cannot
 * differ from the same provider made anywhere else in the app.
 */
export function draftFor(presetId: string): ProviderDraft {
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  return {
    presetId,
    label: preset === undefined || preset.id === CUSTOM_PRESET_ID ? '' : preset.label,
    baseUrl: preset?.baseUrl ?? '',
    // A custom server is most often one on this PC, which needs no key; the form lets the user say otherwise.
    auth: preset === undefined || preset.id === CUSTOM_PRESET_ID ? 'none' : preset.auth,
  };
}
