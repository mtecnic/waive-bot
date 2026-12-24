import type { WakeStatus } from '../../../../shared/background';

/** The words of "wake this computer for it", apart from the form so they can be tested on their own. */
export const WAKE_COPY = {
  label: 'If this computer is asleep, wake it for this',
  what: 'It is woken a minute before, stays awake while a bot works, and may then go back to sleep as usual. waivebot has to be running and you have to be signed in; a computer that is switched off stays off.',
  remind: 'A reminder shown on a computer nobody sits at helps little. This is for reminders that are also sent to you.',
  notAllowed: 'The power plan of this computer does not allow it now, so it will not wake.',
  notOnBattery: 'On battery the power plan of this computer does not allow it, so it wakes only while it is plugged in.',
  how: 'To allow it, open in Windows: Control Panel, Power Options, Change plan settings, Change advanced power settings, Sleep, Allow wake timers.',
  /** On the task's line in the list. */
  inList: 'wakes this computer',
} as const;

/** What the owner is told about the power plan, or null when there is nothing in the way. */
export function wakeProblem(status: WakeStatus): string | null {
  if (status.allowedPlugged === false) return WAKE_COPY.notAllowed;
  return status.allowedBattery === false ? WAKE_COPY.notOnBattery : null;
}
