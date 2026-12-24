import { dataNote } from '../tools/guardrails';

/**
 * What a connected service or database sends back is somebody else's text:
 * a product description, a customer's note, a field anyone could have typed
 * into. It reaches a model only inside this frame, which names where it came
 * from and says it is information. The frame is a warning layer; what a bot
 * may do is decided by its tool list and by approvals, which no text can
 * change (P-320).
 */

/** How a connector is named in the frame. The name is the owner's own, kept to one plain line. */
export function connectorSource(connectorName: string): string {
  const name = connectorName.replace(/[\r\n[\]"]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `the connected service "${name === '' ? 'unnamed' : name}"`;
}

/** Frames text a connector returned. Applying it twice adds one note. */
export function frameConnectorData(text: string, connectorName: string): string {
  return dataNote(text, connectorSource(connectorName));
}

export const NOT_ANSWERING = 'The service is not answering right now';
/** Said with every outage, so "could not ask" is never read as "asked, and there is nothing" (P-321). */
export const NOT_AN_ANSWER = 'This is an outage or a pause, not an answer: it says nothing about what the service holds, so do not conclude that nothing was found.';

/** The mask shown wherever a credential will be sent: in approvals, in the test panel and in results. */
export const SECRET_MASK = '••••••••';

/**
 * Replaces exact secret values in text. No pattern matching: only the
 * values this call was handed, so ordinary data is never altered.
 */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join(SECRET_MASK);
  }
  return out;
}

/**
 * Every form a credential can take on the wire or in an echo: itself, its
 * percent-encoded form, and (for a user name and password) the Basic value.
 */
export function secretForms(value: string): string[] {
  const forms = new Set<string>([value]);
  try {
    forms.add(encodeURIComponent(value));
  } catch {
    /* a lone surrogate has no encoded form */
  }
  forms.add(Buffer.from(value, 'utf8').toString('base64'));
  return [...forms].filter((form) => form.length >= 4);
}
