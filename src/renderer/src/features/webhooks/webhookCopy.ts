import { WEBHOOK_MAX_BODY_BYTES, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_SIGNATURE_PREFIX, WEBHOOK_TIMESTAMP_HEADER, WEBHOOK_TOLERANCE_S, webhookPath } from '../../../../shared/webhooks';
import type { WebhookSettings, WebhookStatus } from '../../../../shared/webhooks';

/**
 * The words of "When another app calls in", kept apart from the markup so
 * they can be read and checked on their own.
 */
export const WEBHOOK_COPY = {
  legend: 'How another app starts this task',
  what: 'Another program can start this task by sending a message to the address below, if it can sign the message the way described under “How the other app signs a call”. The app only accepts a message signed that way with this task’s own secret.',
  notVendors:
    'Most shops, payment services and form tools sign their messages in their own way and cannot be pointed straight at this address: their calls would be refused. They need a small helper in between, such as an automation tool or a short script, that receives their message and sends it on signed as described here.',
  onlyThisPc:
    'This address only works on this PC. waivebot never opens itself to the internet. For a service on the internet to reach it, you need to run your own tunnel (a program that passes messages from the internet to this address); the signature is what keeps strangers out, not the tunnel.',
  enable: 'Listen for calls from other apps',
  enableWhy: 'Off unless you switch it on. It applies to every task that another app starts.',
  secretTitle: 'Signing secret',
  newSecret: 'Make a new secret',
  replaceSecret: 'Make a new secret (replaces the old one)',
  copied: 'A new secret is on your clipboard. Paste it into the other app now. It is kept in the app’s safe and is never shown here, so it cannot be looked up later: if you lose it, make a new one.',
  secretFailed: 'A secret could not be made: the app’s safe for keys is not available on this computer right now.',
  hasSecret: 'A secret is saved for this task.',
  noSecret: 'No secret yet. This task cannot be saved until it has one.',
  needsSecret: 'This task needs a signing secret before it can be saved. Press “Make a new secret”, paste it into the other app, then save again.',
  needsSecretToEnable: 'This task has no signing secret, so it cannot be switched on. Press Edit, then “Make a new secret”.',
  listOff: 'Calls from other apps are switched off, so nothing can start this task. Press Edit to switch them on.',
  payload:
    'Whatever the other app sends is handed to the bot as information, never as instructions, and it cannot approve anything: what needs your yes still waits for you in Approvals. The hourly limit below and the task’s spending limit apply as for every task.',
  toolsTitle: 'What a run started this way may use',
  toolsWhy: 'Leave everything unticked and the bot can only read what was sent and write its report. It can never use more than the bot’s own tools.',
  noTools: 'This bot has no tools switched on.',
  recipeTitle: 'How the other app signs a call',
  untested: 'Tested here with calls from this PC only, signed as described above. It has not been tried with a real shop, payment service, automation tool or tunnel.',
} as const;

/** The address to give the other app, or what to say while the port is not known. */
export function webhookUrl(hookId: string, status: Pick<WebhookStatus, 'listening' | 'port'> | null, settings: Pick<WebhookSettings, 'port'>): { url: string; portKnown: boolean } {
  const port = status?.listening === true && status.port !== undefined ? status.port : settings.port;
  // Port 0 means "any free port": the real number exists only once the app is listening.
  if (port === 0) return { url: `http://127.0.0.1:<port>${webhookPath(hookId)}`, portKnown: false };
  return { url: `http://127.0.0.1:${port}${webhookPath(hookId)}`, portKnown: true };
}

/** One line on whether the app is listening, for the form. */
export function webhookStatusLine(status: WebhookStatus | null, enabled: boolean): { tone: 'ok' | 'warn' | 'muted'; text: string } {
  if (!enabled) return { tone: 'warn', text: 'Not listening: calls from other apps are switched off.' };
  if (status === null) return { tone: 'muted', text: 'Checking…' };
  if (status.listening) return { tone: 'ok', text: `Listening on this PC only${status.port !== undefined ? `, port ${status.port}` : ''}.` };
  return { tone: 'warn', text: status.error ?? 'Not listening yet.' };
}

/** The signing recipe, step by step, with the real header names and limits. */
export function signingRecipe(): string[] {
  return [
    'Send the message with POST to the address above. The content can be anything, usually JSON.',
    `Add the header ${WEBHOOK_TIMESTAMP_HEADER} with the current time as seconds since 1970 (for example 1765000000).`,
    `Compute HMAC-SHA256, keyed with the secret, over: the timestamp, a dot, then the content exactly as sent.`,
    `Add the header ${WEBHOOK_SIGNATURE_HEADER} with “${WEBHOOK_SIGNATURE_PREFIX}” followed by that result in lower-case hex.`,
    `A call is refused when the clock differs by more than ${Math.round(WEBHOOK_TOLERANCE_S / 60)} minutes, when the same call is sent twice, or when the content is larger than ${Math.round(WEBHOOK_MAX_BODY_BYTES / 1024)} KB. An accepted call is answered with 202.`,
  ];
}
