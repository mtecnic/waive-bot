import { isBrokerHandle } from '../../../shared/broker';
import type { ConnectorCredential, HttpApiConnector, HttpOperation, HttpParameter } from '../../../shared/connectors';
import { hostAllowed } from '../../../shared/connectorTools';
import { HOME_DEVICE } from '../../../shared/homeAssistant';
import { SECRET_MASK, secretForms } from '../framing';
import { pathPlaceholders } from './schema';

/**
 * Builds the one request an operation makes, from the connector's settings
 * and the arguments of a call. Pure: nothing here touches the network or a
 * credential's value, so the request shown for approval and the request sent
 * come from the same function and cannot differ.
 */

export interface PlannedRequest {
  method: HttpOperation['method'];
  /** Without any credential. */
  url: string;
  /** Lower-case names. Without any credential. */
  headers: Record<string, string>;
  /** The value the body was built from, when the operation sends one: the JSON value, or the fields of a form. */
  body?: unknown;
  /** The body exactly as it is sent, character for character. */
  bodyText?: string;
}

export type PlanFailure =
  /** A value for the path that could change which address is called. */
  | { ok: false; reason: 'path-value'; parameter: string }
  | { ok: false; reason: 'missing'; parameter: string }
  | { ok: false; reason: 'header-value'; parameter: string }
  /** A date that is not written as a day (2026-03-14) or as a full date and time. */
  | { ok: false; reason: 'date-value'; parameter: string }
  | { ok: false; reason: 'start-value'; parameter: string; startsWith: string }
  /** Not the id of one device of a smart home. */
  | { ok: false; reason: 'device-value'; parameter: string }
  /** A form body holds names and plain values only; `parameter` is the field that was a list or had fields of its own. */
  | { ok: false; reason: 'form-value'; parameter: string }
  /** The address is not one this connector may call. */
  | { ok: false; reason: 'host'; url: string }
  /** Plain http to somewhere the owner did not list as their own network. */
  | { ok: false; reason: 'plaintext'; url: string }
  | { ok: false; reason: 'base' };

export type Plan = { ok: true; request: PlannedRequest } | PlanFailure;

/** Headers the app sets itself, or that would change where a request goes or who it claims to be from. */
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'cookie',
  'authorization',
  'proxy-authorization',
  'content-type',
  'accept-encoding',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
]);
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

/** Whether a header parameter may be set by a call. The connector's own credential header never is. */
export function headerParameterAllowed(name: string, auth: HttpApiConnector['auth']): boolean {
  const lower = name.toLowerCase();
  if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(lower)) return false;
  if (auth.type === 'api-key' && auth.in === 'header' && auth.name.toLowerCase() === lower) return false;
  if (auth.type === 'client-credentials' && auth.header.toLowerCase() === lower) return false;
  return true;
}

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/**
 * Whether the owner's list itself names this exact host and port. The base
 * address alone does not count: reaching the owner's own network, or
 * sending anything unencrypted, takes a line on the list that says so.
 */
export function listedExactly(connector: Pick<HttpApiConnector, 'allowedHosts'>, url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = url.port !== '' ? url.port : (DEFAULT_PORTS[url.protocol] ?? '');
  return connector.allowedHosts.some((entry) => {
    const [entryHost, entryPort] = entry.toLowerCase().split(':');
    if (entryHost !== host) return false;
    return entryPort === undefined ? port === (DEFAULT_PORTS[url.protocol] ?? '') : entryPort === port;
  });
}

/**
 * The two rules every hop of a connector call passes before anything is
 * resolved or sent: the address is on the connector's list, and it is https
 * unless the list names that host itself (the owner's own network, where the
 * page has warned that sign-in details then travel unencrypted).
 */
export function hopAllowed(connector: Pick<HttpApiConnector, 'baseUrl' | 'allowedHosts'>, url: URL): 'ok' | 'host' | 'plaintext' {
  if (!hostAllowed(connector, url.href)) return 'host';
  if (url.protocol !== 'https:' && !listedExactly(connector, url)) return 'plaintext';
  return 'ok';
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

/**
 * A path value is one segment and nothing else. `/`, `?` and `#` would make
 * it more than one segment or end the path; a backslash is read as `/` by
 * address parsers; `.` and `..` are folded away by them, which would walk the
 * request to another path than the one the owner saw in the description.
 */
function pathValueOk(text: string): boolean {
  if (text === '' || text.length > 500) return false;
  if (text === '.' || text === '..') return false;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what must not be in an address
  return !/[/?#\\\u0000-\u001f\u007f]/.test(text);
}

function queryValues(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((item) => queryValues(item));
  const text = scalarText(value);
  return [text ?? JSON.stringify(value)];
}

/** The most fields one form body may hold. */
export const MAX_FORM_FIELDS = 200;

/**
 * A body as `application/x-www-form-urlencoded`: names and plain values
 * (text, a number, yes or no), in the order they were given. A list or a
 * value with fields of its own is refused, not flattened: services disagree
 * on how those are written (`a[]=1`, `a.b=1`, `a[b]=1`), and a guess would
 * be a request the owner did not describe. A field without a value is left
 * out. The encoding is the URL standard's own (a space becomes `+`, the
 * rest outside letters, digits and `*-._` becomes %XX of its UTF-8 bytes).
 */
export function encodeFormBody(body: unknown): { ok: true; text: string } | { ok: false; parameter: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, parameter: 'body' };
  const pairs: [string, string][] = [];
  for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    const text = scalarText(value);
    if (text === null || name === '' || pairs.length >= MAX_FORM_FIELDS) return { ok: false, parameter: name === '' ? 'body' : name };
    pairs.push([name, text]);
  }
  return { ok: true, text: new URLSearchParams(pairs).toString() };
}

/**
 * A day as the service takes it. A day alone means its first moment on this
 * computer, which is the owner's day; a full date and time is taken as it is.
 */
export function dateForWire(value: unknown, as: NonNullable<HttpParameter['dateAs']>): string | null {
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value.trim()) : null;
  if (match === null) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const text = match[4] === undefined ? `${match[0]}T00:00:00` : match[0];
  // Without a zone the text is local time, by the language's own rule.
  const at = new Date(text).getTime();
  if (Number.isNaN(at)) return null;
  return as === 'unix-seconds' ? String(Math.floor(at / 1000)) : text;
}

export function planRequest(connector: HttpApiConnector, operation: HttpOperation, args: Record<string, unknown>): Plan {
  let base: URL;
  try {
    base = new URL(connector.baseUrl);
  } catch {
    return { ok: false, reason: 'base' };
  }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username !== '' || base.password !== '') return { ok: false, reason: 'base' };

  let path = operation.path;
  for (const name of pathPlaceholders(operation.path)) {
    let raw = args[name];
    if (raw === undefined || raw === null) return { ok: false, reason: 'missing', parameter: name };
    const dateAs = operation.parameters.find((parameter) => parameter.name === name && parameter.in === 'path')?.dateAs;
    if (dateAs !== undefined) {
      raw = dateForWire(raw, dateAs);
      if (raw === null) return { ok: false, reason: 'date-value', parameter: name };
    }
    const text = scalarText(raw);
    if (text === null || !pathValueOk(text)) return { ok: false, reason: 'path-value', parameter: name };
    path = path.split(`{${name}}`).join(encodeURIComponent(text));
  }
  const prefix = base.pathname.replace(/\/+$/, '');
  const url = new URL(base.href);
  url.hash = '';
  // Some services take a question from the address before the one in the body, and only the body's was looked at.
  if (operation.graphql !== undefined) url.search = '';
  url.pathname = `${prefix}${path}`;
  // Whatever the template held, the address stays under the base address.
  if (url.origin !== base.origin || !(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) return { ok: false, reason: 'host', url: url.href };

  const headers: Record<string, string> = { accept: 'application/json, */*;q=0.5', 'user-agent': 'waivebot/1 (connector)' };
  const bodyFields: Record<string, unknown> = {};
  let hasBodyFields = false;
  const seen = new Set<string>();
  for (const parameter of operation.parameters) {
    if (seen.has(parameter.name)) continue;
    seen.add(parameter.name);
    let value = args[parameter.name];
    if (parameter.startsWith !== undefined && value !== undefined && value !== null && !(typeof value === 'string' && value.startsWith(parameter.startsWith))) {
      return { ok: false, reason: 'start-value', parameter: parameter.name, startsWith: parameter.startsWith };
    }
    // One device per call, by its whole id: what is approved, and what "Always" is given for, names exactly that one.
    if (connector.preset === 'home-assistant' && parameter.name === 'entity_id' && value !== undefined && value !== null && !(typeof value === 'string' && HOME_DEVICE.test(value))) return { ok: false, reason: 'device-value', parameter: parameter.name };
    // Used on the answer (./home) and never sent.
    if (parameter.in === 'path' || parameter.in === 'answer') continue;
    if (value === undefined || value === null) {
      if (parameter.required) return { ok: false, reason: 'missing', parameter: parameter.name };
      continue;
    }
    if (parameter.dateAs !== undefined) {
      value = dateForWire(value, parameter.dateAs);
      if (value === null) return { ok: false, reason: 'date-value', parameter: parameter.name };
    }
    if (parameter.in === 'query') {
      for (const text of queryValues(value)) url.searchParams.append(parameter.sendAs ?? parameter.name, text);
    } else if (parameter.in === 'header') {
      if (!headerParameterAllowed(parameter.name, connector.auth)) continue;
      const text = scalarText(value);
      // eslint-disable-next-line no-control-regex -- a line break in a header value would start another header
      if (text === null || text.length > 4000 || /[\u0000-\u001f\u007f]/.test(text)) return { ok: false, reason: 'header-value', parameter: parameter.name };
      headers[parameter.name.toLowerCase()] = text;
    } else {
      bodyFields[parameter.sendAs ?? parameter.name] = value;
      hasBodyFields = true;
    }
  }
  // Set last, so nothing a call sends can stand in for them.
  for (const entry of operation.fixed ?? []) {
    if (entry.in === 'query') url.searchParams.set(entry.name, entry.value);
    // eslint-disable-next-line no-control-regex -- as for a header a call sends
    else if (headerParameterAllowed(entry.name, connector.auth) && !/[\u0000-\u001f\u007f]/.test(entry.value)) headers[entry.name.toLowerCase()] = entry.value;
  }

  const sendsBody = operation.method !== 'GET' && operation.method !== 'HEAD';
  let body: unknown;
  if (sendsBody) {
    const whole = operation.bodySchema !== undefined && !seen.has('body') ? args['body'] : undefined;
    if (hasBodyFields) body = typeof whole === 'object' && whole !== null && !Array.isArray(whole) ? { ...(whole as Record<string, unknown>), ...bodyFields } : bodyFields;
    else if (whole !== undefined) body = whole;
    // The question is the connection's own; what a call sends are only the values to put into it. They come first, so an owner who is asked reads them first.
    if (operation.graphql !== undefined) body = { variables: bodyFields, query: operation.graphql };
  }

  const allowed = hopAllowed(connector, url);
  if (allowed !== 'ok') return { ok: false, reason: allowed, url: url.href };

  const request: PlannedRequest = { method: operation.method, url: url.href, headers };
  if (body !== undefined && operation.bodyEncoding === 'form') {
    const form = encodeFormBody(body);
    if (!form.ok) return { ok: false, reason: 'form-value', parameter: form.parameter };
    request.body = body;
    request.bodyText = form.text;
    headers['content-type'] = 'application/x-www-form-urlencoded';
  } else if (body !== undefined) {
    request.body = body;
    request.bodyText = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  return { ok: true, request };
}

/** Whether a hop goes to the connector's own address: the only place its credential is ever sent. */
export function isOwnOrigin(connector: Pick<HttpApiConnector, 'baseUrl'>, url: URL): boolean {
  try {
    return new URL(connector.baseUrl).origin === url.origin;
  } catch {
    return false;
  }
}

export interface Attached {
  url: string;
  headers: Record<string, string>;
  /** Every value that must never appear in a result, in every form it can take on the wire. */
  secrets: string[];
}

/**
 * Adds the credential to one hop, at the last moment before it is sent.
 * Null when the connector needs a credential and none of the right kind was
 * released: the call is then not made at all, never made without it.
 */
export function attachCredential(auth: HttpApiConnector['auth'], url: string, headers: Record<string, string>, credential: ConnectorCredential): Attached | null {
  const out: Attached = { url, headers: { ...headers }, secrets: [] };
  switch (auth.type) {
    case 'none':
      return out;
    case 'api-key': {
      const key = credential.apiKey;
      if (key === undefined) return null;
      out.secrets.push(...secretForms(key));
      if (auth.in === 'header') out.headers[auth.name.toLowerCase()] = key;
      else {
        const withKey = new URL(url);
        withKey.searchParams.delete(auth.name);
        withKey.searchParams.append(auth.name, key);
        out.url = withKey.href;
      }
      return out;
    }
    case 'client-credentials': {
      const token = credential.apiKey;
      if (token === undefined) return null;
      out.secrets.push(...secretForms(token));
      out.headers[auth.header.toLowerCase()] = token;
      return out;
    }
    case 'bearer': {
      const token = credential.bearer;
      if (token === undefined) return null;
      out.secrets.push(...secretForms(token));
      out.headers['authorization'] = `Bearer ${token}`;
      return out;
    }
    case 'basic': {
      const basic = credential.basic;
      if (basic === undefined) return null;
      const encoded = Buffer.from(`${basic.username}:${basic.password}`, 'utf8').toString('base64');
      out.secrets.push(...secretForms(basic.password), encoded);
      out.headers['authorization'] = `Basic ${encoded}`;
      return out;
    }
    case 'oauth2': {
      const token = credential.oauth?.accessToken;
      if (token === undefined) return null;
      out.secrets.push(...secretForms(token));
      out.headers['authorization'] = `Bearer ${token}`;
      return out;
    }
  }
}

/**
 * Whether the part of the credential this connector signs in with is a
 * broker handle and not the secret itself (D3). A request carrying a handle
 * means something only when the main process makes it; sent directly it
 * would hand the far side a string that signs nobody in.
 */
export function credentialIsHandle(auth: HttpApiConnector['auth'], credential: ConnectorCredential): boolean {
  switch (auth.type) {
    case 'none':
      return false;
    case 'api-key':
    case 'client-credentials':
      return isBrokerHandle(credential.apiKey);
    case 'bearer':
      return isBrokerHandle(credential.bearer);
    case 'basic':
      return isBrokerHandle(credential.basic?.password);
    case 'oauth2':
      return isBrokerHandle(credential.oauth?.accessToken);
  }
}

export interface DisplayRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** For a JSON body the value itself; for a form body the encoded text, exactly as it is sent. */
  body?: unknown;
}

/** Whether a planned request carries a form body and not a JSON one. */
export function isFormRequest(request: Pick<PlannedRequest, 'headers'>): boolean {
  return request.headers['content-type'] === 'application/x-www-form-urlencoded';
}

/**
 * The request as the owner is shown it: exactly what will be sent, with the
 * mask standing where the credential will go. It is built without the
 * credential, so there is nothing in it to leak, and it is the same every
 * time for the same call, which is what an approval is bound to.
 */
export function displayRequest(connector: Pick<HttpApiConnector, 'auth'>, request: PlannedRequest): DisplayRequest {
  const headers = { ...request.headers };
  let url = request.url;
  const auth = connector.auth;
  if (auth.type === 'api-key' && auth.in === 'header') headers[auth.name.toLowerCase()] = SECRET_MASK;
  else if (auth.type === 'client-credentials') headers[auth.header.toLowerCase()] = SECRET_MASK;
  else if (auth.type === 'api-key') url = `${url}${url.includes('?') ? '&' : '?'}${encodeURIComponent(auth.name)}=${SECRET_MASK}`;
  else if (auth.type === 'bearer' || auth.type === 'oauth2') headers['authorization'] = `Bearer ${SECRET_MASK}`;
  else if (auth.type === 'basic') headers['authorization'] = `Basic ${SECRET_MASK}`;
  // A form body is shown as the text that leaves, not as the fields it was built from: what is approved is what is sent.
  const body = isFormRequest(request) ? request.bodyText : request.body;
  return { method: request.method, url, headers, ...(body !== undefined ? { body } : {}) };
}
