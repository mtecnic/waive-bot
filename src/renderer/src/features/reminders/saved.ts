import type { Routine, RoutineTrigger } from '../../../../shared/routines';
import { toLocalInput } from '../routines/schedule';

/**
 * Whose words a reminder holds after the owner has saved it on their form. A new time does not make a bot's words
 * the owner's; other words do.
 */
export function writtenBy(existing: Pick<Routine, 'remind' | 'prompt'> | undefined, prompt: string): 'owner' | 'bot' {
  return existing?.remind === 'bot' && existing.prompt === prompt ? 'bot' : 'owner';
}

/**
 * Whether it is switched on after that. One that was told is switched off, and a new time makes it a new one; one
 * the owner switched off themselves stays off while only its words change. Times are compared as the form has
 * them, to the minute.
 */
export function onAfterSave(existing: Pick<Routine, 'enabled' | 'trigger'> | undefined, trigger: RoutineTrigger): boolean {
  if (existing === undefined || existing.enabled) return true;
  if (trigger.kind !== 'once') return false;
  return existing.trigger.kind !== 'once' || toLocalInput(new Date(existing.trigger.at)) !== toLocalInput(new Date(trigger.at));
}
