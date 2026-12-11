import { RELAY_BUILD_FLAGS } from '../../shared/relay';
import type { LicenceStatus, RelayFeatures, RelaySettings } from '../../shared/relay';

/**
 * Whether a relay feature is on. Three switches in a row, and all three
 * must be closed:
 *
 *   the build can do it   (RELAY_BUILD_FLAGS, all false in this version)
 *   AND a valid paid licence is entered
 *   AND the owner switched the relay and that feature on
 *
 * Nothing here can switch on anything the app does without a relay.
 */
export const RELAY_FEATURE_KEYS = ['push', 'mailPush', 'inboundWebhooks', 'remoteApprovals'] as const satisfies readonly (keyof RelayFeatures)[];
export type RelayFeatureKey = (typeof RELAY_FEATURE_KEYS)[number];

export const NO_RELAY_FEATURES: RelayFeatures = { push: false, mailPush: false, inboundWebhooks: false, remoteApprovals: false };

export function licenceAllowsRelay(licence: LicenceStatus): boolean {
  return licence.valid && (licence.tier === 'pro' || licence.tier === 'team');
}

export interface FeatureInputs {
  /** What this build can do at all. Defaults to the shipped flags. */
  build?: Readonly<Record<RelayFeatureKey, boolean>>;
  licence: LicenceStatus;
  settings: RelaySettings;
}

export function relayFeatures(inputs: FeatureInputs): RelayFeatures {
  const build = inputs.build ?? RELAY_BUILD_FLAGS;
  const paid = licenceAllowsRelay(inputs.licence);
  const out: RelayFeatures = { ...NO_RELAY_FEATURES };
  for (const key of RELAY_FEATURE_KEYS) {
    // `=== true` on purpose: a missing or odd value is "off".
    out[key] = build[key] === true && paid && inputs.settings.enabled === true && inputs.settings.features[key] === true;
  }
  return out;
}

/** Why a feature is off, in the order the owner could do something about it. Undefined when it is on. */
export function featureOffReason(key: RelayFeatureKey, inputs: FeatureInputs): string | undefined {
  const build = inputs.build ?? RELAY_BUILD_FLAGS;
  if (build[key] !== true) return 'Not available in this version.';
  if (!licenceAllowsRelay(inputs.licence)) return 'Needs a licence.';
  if (!inputs.settings.enabled) return 'The relay is switched off.';
  if (!inputs.settings.features[key]) return 'Switched off.';
  return undefined;
}
