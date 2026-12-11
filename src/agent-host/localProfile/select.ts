import { MIN_AGENT_CONTEXT } from '../../shared/settings';
import type { Settings } from '../../shared/settings';

/**
 * Whether a turn uses the local profile (requirement D5).
 *
 * - 'on': always. The owner said so.
 * - 'off': never.
 * - 'auto': when the model's server is on this computer or the local network
 *   and one conversation can really use less than the standard profile needs.
 *   A local server whose window is not known is treated as small: the budget
 *   works with a guess for it, and the careful way of working is the
 *   one that fits a guess.
 *
 * The rule looks at where the server is and at a measured size, never at a
 * model's name: choosing by "mini" or "7b" in a name misfiles every model
 * that is named differently. It is asked once per turn, after the window is
 * known, so a turn never changes its way of working half-way.
 */
export function wantsLocalProfile(input: {
  setting: Settings['agent']['localProfile'];
  /** The model's provider is on this computer or the local network. */
  providerLocal: boolean;
  /** Tokens one conversation can really use, when known. */
  usableWindow: number | undefined;
}): boolean {
  if (input.setting === 'on') return true;
  if (input.setting === 'off') return false;
  if (!input.providerLocal) return false;
  const window = input.usableWindow;
  if (window === undefined || !Number.isFinite(window) || window <= 0) return true;
  return window < MIN_AGENT_CONTEXT;
}
