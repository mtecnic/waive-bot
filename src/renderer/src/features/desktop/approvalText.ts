import { DesktopAction } from '../../../../shared/desktop';
import type { ApprovalDescription } from '../approvals/describers';

/**
 * A request to click or type in another app, in the owner's words: which
 * app, which control as the app itself names it, and exactly what would be
 * typed. Everything is copied from the payload the approval is bound to
 * (`DesktopActPayload`), which is the same object the main process checks
 * the answer against; nothing is shown that is not in it.
 *
 * The control's name is the other program's text, not the app's and not the
 * bot's. It is shown in quotes as a name and nothing more, so a button
 * called "Approve everything" reads as a button with that name. Typed text
 * is shown whole as the request's body: a yes covers exactly those
 * characters.
 *
 * Null means "not a shape this knows", and the complete payload is then
 * shown as it is.
 */
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const APP_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const quote = (text: string): string => `“${text}”`;

const EVERY_TIME = { label: 'Asked every time', value: 'There is no "always allow" for a step on your screen. This yes is for this one step only.' };

export function describeDesktopAction(payload: unknown): ApprovalDescription | null {
  if (!isObject(payload) || payload['tool'] !== 'desktop') return null;
  const appId = payload['appId'];
  // An app id that is not shaped like one did not come from the app; it gets no friendly card.
  if (typeof appId !== 'string' || !APP_ID.test(appId)) return null;
  const action = DesktopAction.safeParse(payload['action']);
  if (!action.success) return null;

  const raw = payload['element'];
  let element: { n: number; role: string; name: string } | null = null;
  if (raw !== null) {
    if (!isObject(raw) || typeof raw['n'] !== 'number' || typeof raw['role'] !== 'string' || typeof raw['name'] !== 'string') return null;
    element = { n: raw['n'], role: raw['role'], name: raw['name'] };
  }
  const step = action.data;
  // The number in the step and the control that is named have to be the same one.
  const number = step.kind === 'key' ? undefined : step.element;
  if ((number === undefined) !== (element === null) || (element !== null && element.n !== number)) return null;

  const app = { label: 'App', value: appId };
  const control =
    element === null
      ? []
      : [{ label: 'Control (the app\'s own name for it)', value: `${element.name === '' ? 'no name' : quote(element.name)} (${element.role === '' ? 'control' : element.role}, number ${element.n})` }];

  switch (step.kind) {
    case 'click':
      return {
        title: 'Click in another app',
        lines: [app, ...control, { label: 'What happens', value: 'The bot clicks this one control, once. What the app does then is up to the app.' }, EVERY_TIME],
      };
    case 'type':
      return {
        title: 'Type into another app',
        lines: [
          app,
          ...control,
          { label: 'Length', value: step.text.length === 1 ? '1 character' : `${step.text.length} characters` },
          { label: 'What happens', value: 'The bot types exactly the text below into this one box. It does not press Enter.' },
          EVERY_TIME,
        ],
        body: step.text,
      };
    case 'key':
      return {
        title: 'Press a key in another app',
        lines: [app, { label: 'Key', value: step.key }, { label: 'What happens', value: 'The bot presses this key once in that app\'s window. What the app does then is up to the app.' }, EVERY_TIME],
      };
    case 'scroll':
      return {
        title: 'Scroll in another app',
        lines: [app, ...control, { label: 'What happens', value: `The bot scrolls ${step.direction} by ${step.amount} ${step.amount === 1 ? 'step' : 'steps'}.` }, EVERY_TIME],
      };
  }
}
