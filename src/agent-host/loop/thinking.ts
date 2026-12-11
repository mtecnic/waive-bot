import { runtimeReasoningFor } from '../../providers/reasoningMap';
import type { ProviderConfig } from '../../shared/settings';
import type { LoopProfile } from '../profile';

/**
 * How often a model thinks, as a dial separate from how hard it thinks.
 *
 * Measured in the earlier project on one 50-step turn: 38.1
 * minutes went to the model and 0.2 to tools, and 438,795 characters of
 * reasoning were produced and then thrown away (reasoning is never sent
 * back). More than half of the steps were a bare tool call: the model
 * deliberated, said nothing and read the next file. Round trips are the
 * whole cost on a PC, so the local profile thinks only at the two moments
 * where being wrong is expensive: understanding the request, and working
 * out why something just failed.
 *
 * None of this is ever told to the model. It is a request setting, not an
 * instruction.
 */

/** Why this request is being made. */
export type StepKind =
  /** The first model call of a turn: it has to understand the request. */
  | 'opening'
  /** A follow-up after tool calls that all worked. Usually "read the next file". */
  | 'routine'
  /** A follow-up after a tool call failed. */
  | 'recovering';

/**
 * What the request says about thinking on this step.
 *
 * - The chat's own switch, when it is 'on' or 'off', always wins.
 * - With the switch on 'auto' and the dial on 'model-default', nothing is
 *   sent and the model keeps its own default.
 * - With the dial on 'hybrid', routine steps are sent with thinking off;
 *   opening and recovering steps send nothing, so the model thinks as it
 *   would by default (sending nothing there keeps those requests exactly as
 *   they were before the dial existed).
 * - The dial only applies where the server can really switch thinking;
 *   elsewhere the request is unchanged, because a setting that silently
 *   does nothing is worse than none.
 *
 * How hard to think (the effort setting) is not decided here.
 */
export function thinkingForStep(input: {
  control: 'off' | 'auto' | 'on';
  dial: LoopProfile['thinkingDial'];
  step: StepKind;
  canSwitch: boolean;
}): 'off' | 'on' | undefined {
  if (input.control !== 'auto') return input.control;
  if (input.dial !== 'hybrid' || !input.canSwitch) return undefined;
  return input.step === 'routine' ? 'off' : undefined;
}

/** Whether a request to this provider can switch thinking off for one call (see providers/reasoningMap.ts). */
export function canSwitchThinking(provider: Pick<ProviderConfig, 'preset' | 'local' | 'compat'> | undefined): boolean {
  if (provider === undefined) return false;
  const runtime = runtimeReasoningFor(provider);
  return (runtime.thinkingKwargs && provider.local) || runtime.offEffort !== undefined;
}
