import { splitModelRef } from '../shared/settings';
import type { ModelRef, ModelRole, ProviderConfig, Settings } from '../shared/settings';
import type { BotDefinition } from '../shared/bots';
import type { Candidate, CompletionPlan } from './failover';
import { findProvider } from './registry';

/** The model assigned to a role; roles the user has not set use the main model. */
export function resolveRole(settings: Settings, role: ModelRole): ModelRef | undefined {
  return settings.roles[role] ?? settings.roles.main;
}

/** Undefined when the referenced provider no longer exists or is switched off. */
export function resolveModel(
  settings: Settings,
  ref: ModelRef,
): { provider: ProviderConfig; modelId: string } | undefined {
  const { providerId, modelId } = splitModelRef(ref);
  const provider = findProvider(settings, providerId);
  if (!provider || !provider.enabled || modelId === '') return undefined;
  return { provider, modelId };
}

/**
 * The ordered list of places one model call may go: the chosen model with
 * each of its provider's credentials, then the user's fallbacks. A pinned
 * plan (the user picked the model by hand) has no fallbacks. Undefined when
 * nothing usable is configured for the role.
 */
export function buildCompletionPlan(
  settings: Settings,
  input: { role: ModelRole; model?: ModelRef; pinned?: boolean; bot?: BotDefinition },
): CompletionPlan | undefined {
  const pinned = input.pinned === true;
  // An explicit model wins; then the bot's own model for its main work; then the role, else the main model.
  const chosen =
    input.model ??
    (input.role === 'main' ? input.bot?.model : settings.roles[input.role]) ??
    input.bot?.model ??
    settings.roles.main;
  if (chosen === undefined) return undefined;

  const refs: ModelRef[] = [chosen];
  if (!pinned) {
    for (const ref of settings.failover.fallbacks) if (!refs.includes(ref)) refs.push(ref);
  }

  const candidates: Candidate[] = [];
  for (const ref of refs) {
    const resolved = resolveModel(settings, ref);
    // A removed or switched-off provider contributes nothing; with fallbacks the call can still go elsewhere.
    if (resolved === undefined) continue;
    // Each entry carries its own model id: a fallback is asked for the model it serves, not for the first one's.
    const keyIds = resolved.provider.auth === 'none' ? [resolved.provider.id] : [resolved.provider.id, ...resolved.provider.extraKeyIds];
    for (const keyId of [...new Set(keyIds)]) {
      candidates.push({ ref, provider: resolved.provider, modelId: resolved.modelId, keyId });
    }
  }
  if (candidates.length === 0) return undefined;
  return { candidates, pinned, role: input.role };
}
