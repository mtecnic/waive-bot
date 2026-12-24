import { homeActionWords } from '../../../../shared/homeAssistant';
import type { ApprovalDescription } from '../approvals/describers';

/**
 * The words for a connector call in the approvals inbox. Everything shown is
 * copied from the payload the approval is bound to: the method, the whole
 * address, every header (the app has already put a mask where the sign-in
 * details go; there is no secret in the payload to hide) and the whole body.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const METHOD_WORDS: Record<string, string> = {
  GET: 'Read from',
  HEAD: 'Check',
  POST: 'Send new information to',
  PUT: 'Replace something in',
  PATCH: 'Change something in',
  DELETE: 'Delete something from',
};

/** The body as it will be sent: JSON laid out to be read, or the text itself. */
export function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  try {
    return JSON.stringify(body, null, 2) ?? '';
  } catch {
    return String(body);
  }
}

/**
 * A call to one of the owner's own services that changes something. Null
 * when the payload is not a connector call, so the inbox lists it field by
 * field instead of guessing.
 */
export function describeConnectorCall(payload: unknown): ApprovalDescription | null {
  if (!isRecord(payload)) return null;
  const { connectorId, tool, method, url, headers } = payload;
  if (typeof connectorId !== 'string' || typeof tool !== 'string' || typeof method !== 'string' || typeof url !== 'string' || !isRecord(headers)) return null;
  if (!Object.values(headers).every((value): value is string => typeof value === 'string')) return null;

  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    // An address that cannot be read is still shown in full below; only the title goes without a host.
  }
  const lines: ApprovalDescription['lines'] = [
    { label: 'Connection', value: connectorId },
    { label: 'Action', value: tool },
    { label: 'Method', value: method },
    { label: 'Address', value: url },
  ];
  const names = Object.keys(headers).sort();
  if (names.length === 0) lines.push({ label: 'Headers', value: 'None' });
  for (const name of names) lines.push({ label: `Header ${name}`, value: String(headers[name]) });
  if (!('body' in payload) || payload['body'] === undefined) lines.push({ label: 'Content sent', value: 'None' });
  const verb = METHOD_WORDS[method.toUpperCase()] ?? `Send a ${method} request to`;
  return {
    // Read from the address and the content below, never from a name the bot or the connection gave.
    title: homeActionWords(url, payload['body']) ?? `${verb} ${host !== '' ? host : 'a connected service'}`,
    lines,
    ...('body' in payload && payload['body'] !== undefined ? { body: bodyText(payload['body']) } : {}),
  };
}
