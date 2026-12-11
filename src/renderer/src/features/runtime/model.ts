import type { HardwareInfo, ManagedRuntimeSettings, ManagedRuntimeStatus } from '../../../../shared/runtime';
import { MIN_LOCAL_CONTEXT } from '../../../../shared/settings';

/**
 * The choices and the advice of the runner panel, kept apart from the
 * component so they can be tested without a page.
 */

/** The amounts offered. The setting accepts anything in between; a short list is easier to choose from. */
export const CONTEXT_CHOICES: readonly number[] = [8192, 16_384, 32_768, 65_536, 131_072];

const GIB = 1024 ** 3;

/**
 * A starting amount for this computer's memory. A rule of thumb, not a
 * measurement: how much memory a window costs depends on the model, which
 * the app does not know before it is loaded. It errs low, because a runner
 * that runs out of memory stops, while one with a smaller window works.
 *
 * Never below what bots need to use tools (the local profile's minimum):
 * a smaller amount is offered in the list but never suggested.
 */
export function suggestedContext(hw: Pick<HardwareInfo, 'ramBytes'> | null): number {
  const ram = hw?.ramBytes ?? 0;
  if (ram >= 48 * GIB) return 65_536;
  if (ram >= 16 * GIB) return 32_768;
  return MIN_LOCAL_CONTEXT;
}

/** The choices to show: the list, plus the saved amount when it is not on it (it was set some other way and must stay visible). */
export function contextChoices(current: number): number[] {
  return [...new Set([...CONTEXT_CHOICES, current])].sort((a, b) => a - b);
}

/** One sentence of advice next to the amount. */
export function contextAdvice(hw: Pick<HardwareInfo, 'ramBytes'> | null, chosen: number): string {
  const ram = hw?.ramBytes ?? 0;
  const suggested = suggestedContext(hw);
  const say = (n: number): string => n.toLocaleString('en-US');
  if (!(ram > 0)) return `waivebot could not read how much memory this computer has. ${say(suggested)} is a safe place to start.`;
  const gb = Math.round(ram / GIB);
  if (chosen < MIN_LOCAL_CONTEXT) return `Bots need at least ${say(MIN_LOCAL_CONTEXT)} to work with tools. With less they can only chat.`;
  if (chosen > suggested) return `This computer has ${gb.toString()} GB of memory. ${say(chosen)} may be too much for it; if the runner stops while loading, choose ${say(suggested)}.`;
  if (chosen === suggested) return `This computer has ${gb.toString()} GB of memory. ${say(suggested)} is a good place to start.`;
  return `This computer has ${gb.toString()} GB of memory and could probably manage ${say(suggested)}.`;
}

/** What this computer has, in one line. */
export function hardwareLine(hw: HardwareInfo | null): string {
  if (hw === null) return '';
  const parts: string[] = [];
  if (hw.ramBytes > 0) parts.push(`${Math.round(hw.ramBytes / GIB).toString()} GB of memory`);
  if (hw.cpuCores > 0) parts.push(`${hw.cpuCores.toString()} processor cores`);
  const cards = hw.gpus.map((gpu) => gpu.name).filter((name): name is string => name !== undefined && name !== '');
  parts.push(cards.length > 0 ? `graphics: ${[...new Set(cards)].join(', ')}` : hw.gpus.length > 0 ? 'a graphics card' : 'no graphics card found');
  return `This computer: ${parts.join(', ')}.`;
}

/** The last part of a path, for showing which file was chosen without the whole path. */
export function fileName(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return path.slice(cut + 1);
}

export const isRunning = (status: ManagedRuntimeStatus): boolean => status.state === 'starting' || status.state === 'ready';
export const isBusy = (status: ManagedRuntimeStatus): boolean => status.state === 'starting' || status.state === 'downloading';

/**
 * Whether Start has something to start: the host says so ('installed' and
 * the states after it), or the owner has chosen both files and the host has
 * not caught up with the saved settings yet.
 */
export function canStart(settings: ManagedRuntimeSettings, status: ManagedRuntimeStatus): boolean {
  if (isRunning(status) || status.state === 'downloading') return false;
  if (status.state !== 'not-set-up') return true;
  return settings.binaryPath !== undefined && settings.modelPath !== undefined;
}
