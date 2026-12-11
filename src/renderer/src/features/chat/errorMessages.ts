import type { ProviderError, ProviderErrorKind } from '../../../../shared/events';
import { serverErrorSentence } from '../../../../shared/modelErrors';

const MESSAGES: Record<ProviderErrorKind, string> = {
  auth: 'The provider rejected the API key. Add or check the API key in Settings.',
  rate_limit: 'The provider is rate limiting requests. Wait a moment and try again.',
  overloaded: 'The model server is overloaded. Try again shortly.',
  // Only when the server gave nothing to name: describeError puts the server's own short name in.
  server_error: "The model server reported an error. Trying again is unlikely to help; check the server's log.",
  timeout: 'The model took too long to respond. Try again.',
  billing: "The provider refused the request for billing reasons. Check the account's credit or plan.",
  model_not_found: 'The provider does not know this model. Pick another model.',
  context_overflow:
    'The conversation is too long for this model. Start a new chat or load the model with a larger context.',
  bad_request: 'The provider rejected the request.',
  refusal: 'The model declined to answer.',
  network: 'Could not reach the model server. Is it running?',
  unknown: 'Something went wrong while talking to the model.',
};

export function describeError(error: ProviderError): string {
  const base = MESSAGES[error.kind];
  // The name of the fault is the one thing the owner can look up in the server's log, so it is part of the
  // sentence in every mode. It is one short line the provider layer already cleaned of the key.
  if (error.kind === 'server_error') return serverErrorSentence(error);
  if (error.kind === 'rate_limit' && error.retryAfterMs !== undefined) {
    const seconds = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
    return `The provider is rate limiting requests. Try again in ${seconds} s.`;
  }
  return base;
}

/**
 * True when `error.message` is text from the wire (an HTTP status line and
 * body, a socket error) rather than a sentence the app wrote. Such text is
 * for someone debugging a server; in simple mode it is left out.
 */
export function hasRawDetail(error: ProviderError): boolean {
  return error.status !== undefined || /^(?:HTTP \d|Network error:|Request timed out:)/.test(error.message);
}

export interface ErrorWords {
  /** The plain sentence. */
  headline: string;
  /** A second line: the app's own explanation, or the raw text when it may be shown. */
  detail?: string;
  /** Settings is where this is fixed (a key, a server address, a model). */
  offerSettings: boolean;
}

/**
 * What the chat shows for a failed turn. A refusal the app itself raised
 * ("This bot no longer exists") is its own headline: putting "The provider
 * rejected the request" above it blamed a server that was never asked.
 */
export function errorWords(error: ProviderError, simple: boolean): ErrorWords {
  const offerSettings = error.kind === 'auth' || error.kind === 'network' || error.kind === 'model_not_found';
  const raw = hasRawDetail(error);
  if (error.kind === 'bad_request' && !raw && error.message.trim() !== '') return { headline: error.message, offerSettings };
  const headline = describeError(error);
  if (error.message === '' || (raw && simple)) return { headline, offerSettings };
  return { headline, detail: error.message, offerSettings };
}

/** Strips Electron's wrapper from errors thrown across ipcRenderer.invoke. */
export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
}
