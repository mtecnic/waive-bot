/** URL helpers that must behave identically in the page and in the agent host. */

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** Endpoint paths people paste by mistake when asked for a server address. */
const ENDPOINT_SUFFIX = /\/(chat\/completions|completions|responses|embeddings|models|messages)$/i;

/**
 * The one stored form of an OpenAI-style base URL, whatever was typed: with
 * or without `/v1`, with trailing slashes, or with a whole endpoint path such
 * as `/v1/chat/completions`. A bare host gets `/v1`; a path the user chose on
 * purpose (a proxy prefix, Google's `/v1beta/openai`) is kept.
 *
 * Only the path changes. Secret bindings use the origin, so normalising here
 * never moves a saved key to another destination.
 */
export function canonicalBaseUrl(input: string): string {
  let text = input.trim();
  if (text === '') return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return normalizeBaseUrl(input);
  }
  let path = url.pathname.replace(/\/+$/, '');
  // More than one may be stacked ("/v1/chat/completions/"); strip until none is left.
  while (ENDPOINT_SUFFIX.test(path)) path = path.replace(ENDPOINT_SUFFIX, '').replace(/\/+$/, '');
  // A doubled version segment is always a paste accident.
  path = path.replace(/(\/v\d+[a-z0-9]*)(?:\1)+(?=\/|$)/gi, '$1');
  if (path === '') path = '/v1';
  return `${url.protocol}//${url.host}${path}`;
}

/** Where chat completions are posted for a base URL in any typed form. `/v1` never becomes `/v1/v1`. */
export function chatCompletionsUrl(baseUrl: string): string {
  return `${canonicalBaseUrl(baseUrl)}/chat/completions`;
}

/** Same server regardless of trailing slash or which loopback name was typed. */
export function sameEndpoint(a: string, b: string): boolean {
  const canon = (u: string): string =>
    normalizeBaseUrl(u)
      .toLowerCase()
      .replace(/^(https?:\/\/)(localhost|\[::1\])(?=[:/]|$)/, '$1127.0.0.1');
  return canon(a) === canon(b);
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Every character but the ones that mean nothing in an address is written as its code: also the five `encodeURIComponent` leaves. */
export function encodeStrict(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
