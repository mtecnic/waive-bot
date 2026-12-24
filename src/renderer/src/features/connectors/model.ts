import type { BotDefinition } from '../../../../shared/bots';
import { HttpApiConnector } from '../../../../shared/connectors';
import type { ConnectorAuth, ConnectorConfig, ConnectorSecretInput, HttpOperation, HttpParameter } from '../../../../shared/connectors';
import { connectorOfTool, connectorToolNames, operationAccess } from '../../../../shared/connectorTools';
import type { Settings } from '../../../../shared/settings';

/**
 * Everything the "Your data" page decides, as plain functions of settings:
 * which bots may use a connection, how an action's read or write mark may
 * change, what goes on the allowed list and what the owner is warned about.
 * The components only draw what these return.
 */

// ----- Bots that may use a connection ---------------------------------------

/** The bots whose own tool list holds at least one of this connection's tools. */
export function botsUsing(settings: Pick<Settings, 'bots'>, connector: ConnectorConfig): string[] {
  const names = new Set(connectorToolNames(connector));
  return settings.bots.filter((bot) => bot.tools.some((tool) => names.has(tool))).map((bot) => bot.id);
}

/**
 * A bot's tool list after the owner ticked or unticked a connection for it.
 * Ticked: every tool of the connection as it is now. Unticked: none of them.
 * Either way, names left over from actions the connection no longer has are
 * dropped, and every other tool of the bot is kept exactly as it was.
 */
export function botToolsFor(bot: Pick<BotDefinition, 'tools'>, connector: ConnectorConfig, allowed: boolean): string[] {
  const rest = bot.tools.filter((tool) => connectorOfTool(tool)?.connectorId !== connector.id);
  return allowed ? [...rest, ...connectorToolNames(connector)] : rest;
}

/**
 * Settings with a connection saved and each bot's tool list brought in line
 * with the ticks. A connection is switched on for a bot here and nowhere
 * else: there is no second list that could disagree with the bot's own.
 */
export function saveConnector(settings: Settings, connector: ConnectorConfig, allowedBots: readonly string[]): Settings {
  const allowed = new Set(allowedBots);
  const exists = settings.connectors.some((entry) => entry.id === connector.id);
  return {
    ...settings,
    connectors: exists ? settings.connectors.map((entry) => (entry.id === connector.id ? connector : entry)) : [...settings.connectors, connector],
    bots: settings.bots.map((bot) => {
      const tools = botToolsFor(bot, connector, allowed.has(bot.id));
      const same = tools.length === bot.tools.length && tools.every((tool, index) => tool === bot.tools[index]);
      return same ? bot : { ...bot, tools };
    }),
  };
}

/**
 * Settings without a connection. Its tool names are taken off every bot too,
 * so a connection created later under the same id does not inherit ticks
 * nobody gave it.
 */
export function removeConnector(settings: Settings, connectorId: string): Settings {
  return {
    ...settings,
    connectors: settings.connectors.filter((entry) => entry.id !== connectorId),
    bots: settings.bots.map((bot) => {
      const tools = bot.tools.filter((tool) => connectorOfTool(tool)?.connectorId !== connectorId);
      return tools.length === bot.tools.length ? bot : { ...bot, tools };
    }),
  };
}

// ----- Ids and names --------------------------------------------------------

/** An id made from a name: lower-case letters, digits and hyphens, starting with a letter, at most 24 characters. */
export function connectorIdFrom(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const lettered = /^[a-z]/.test(slug) ? slug : `api-${slug}`;
  return lettered.slice(0, 24).replace(/-+$/g, '') || 'api';
}

/** `wanted`, or `wanted-2`, `wanted-3`... when a connection already has that id. */
export function uniqueConnectorId(existing: readonly string[], wanted: string): string {
  const taken = new Set(existing);
  const base = connectorIdFrom(wanted);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`;
    const id = `${base.slice(0, 24 - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!taken.has(id)) return id;
  }
  return base;
}

/** A name a tool can carry, from what the owner typed or from the method and address. */
export function operationNameFrom(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 38)
    .replace(/_+$/g, '');
}

export function uniqueOperationName(existing: readonly string[], wanted: string): string {
  const taken = new Set(existing);
  const base = operationNameFrom(wanted) || 'action';
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `_${n}`;
    const name = `${base.slice(0, 38 - suffix.length).replace(/_+$/g, '')}${suffix}`;
    if (!taken.has(name)) return name;
  }
  return base;
}

// ----- Read or write --------------------------------------------------------

/** What the page says about an action: whether it asks first, and whether the owner can still change that. */
export interface AccessMark {
  access: 'read' | 'write';
  /** False when the mark is a write that cannot be taken back: by its method, or raised and saved. */
  canChange: boolean;
  label: string;
}

type AccessFields = Pick<HttpOperation, 'method' | 'access' | 'accessRaised' | 'graphql'>;

/** A write whatever the owner ticks: by its method (anything but GET, HEAD and a GraphQL question that only reads), or because it was stored as one. */
function writesByNature(operation: AccessFields): boolean {
  return operationAccess({ method: operation.method, access: operation.access, ...(operation.graphql !== undefined ? { graphql: operation.graphql } : {}) }) === 'write';
}

/**
 * `saved` is the action as it is in settings, if it is there. A write by
 * method is always a write. A read the owner raised stays raised once
 * saved; a tick made in this sitting can still be taken back before saving.
 */
export function accessMark(operation: AccessFields, saved?: AccessFields): AccessMark {
  if (writesByNature(operation)) return { access: 'write', canChange: false, label: 'Changes things: asks you first, every time' };
  const locked = saved !== undefined && operationAccess(saved) === 'write';
  if (locked || operation.accessRaised === true) return { access: 'write', canChange: !locked, label: locked ? 'Marked as changing things: asks you first, every time' : 'Will ask you first, every time' };
  return { access: 'read', canChange: true, label: 'Only reads: runs without asking' };
}

/** Raises a read to a write, or takes back a raise that was never saved. A write is never lowered. */
export function setRaised(operation: HttpOperation, raised: boolean, saved?: AccessFields): HttpOperation {
  if (writesByNature(operation)) return operation;
  if (!raised && saved !== undefined && operationAccess(saved) === 'write') return operation;
  if (raised) return { ...operation, accessRaised: true };
  const { accessRaised: _taken, ...rest } = operation;
  void _taken;
  return rest;
}

/**
 * The actions as they may be saved over what is saved now: no action that
 * asks first today stops asking because of an edit or a fresh import of the
 * same description.
 */
export function keepRaised(next: readonly HttpOperation[], saved: readonly HttpOperation[]): HttpOperation[] {
  const before = new Map(saved.map((operation) => [operation.name, operation]));
  return next.map((operation) => {
    const was = before.get(operation.name);
    if (was === undefined || operationAccess(was) !== 'write' || operation.access === 'write') return operation;
    return { ...operation, accessRaised: true };
  });
}

// ----- Addresses ------------------------------------------------------------

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

export type HostEntry = { ok: true; entry: string } | { ok: false; message: string };

/**
 * What the owner typed into "allowed addresses", as a list entry: a host,
 * or a host and a port. A whole address is accepted and cut down to that.
 * Wildcards are not: the list is exact on purpose.
 */
export function hostEntryFrom(text: string): HostEntry {
  const typed = text.trim();
  if (typed === '') return { ok: false, message: 'Enter an address, for example api.example.com.' };
  if (typed.includes('*')) return { ok: false, message: 'Each address is listed exactly. A star for "anything" is not allowed.' };
  let host: string;
  let port: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(typed)) {
    let url: URL;
    try {
      url = new URL(typed);
    } catch {
      return { ok: false, message: 'That address could not be read.' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, message: 'Only web addresses (http or https) can be listed.' };
    host = url.hostname;
    port = url.port;
  } else {
    const match = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(typed);
    if (match === null) return { ok: false, message: 'Enter just the name of the server, with a port if it needs one: for example 192.168.1.20:8080.' };
    host = match[1] ?? '';
    port = match[2] ?? '';
  }
  host = host.toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/.test(host) || host === '') return { ok: false, message: 'That kind of address cannot be listed. Use the name of the server.' };
  if (port !== '' && (Number.parseInt(port, 10) < 1 || Number.parseInt(port, 10) > 65535)) return { ok: false, message: 'That port number does not exist.' };
  return { ok: true, entry: port !== '' ? `${host}:${port}` : host };
}

/** The list entry that names a base address exactly: host, and the port when the address has one. */
export function entryForBaseUrl(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host)) return null;
    return url.port !== '' ? `${host}:${url.port}` : host;
  } catch {
    return null;
  }
}

/**
 * Whether a host looks like it is on the owner's own computer or network,
 * judged from how it is written. This only decides which warning the page
 * shows; what may really be reached is decided where the connection is
 * made, from the address the name resolves to.
 */
export function looksPrivate(entry: string): boolean {
  const host = (entry.split(':')[0] ?? '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (quad !== null) {
    const [a, b] = [Number(quad[1]), Number(quad[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  // A single word without a dot is a machine on the local network.
  return !host.includes('.');
}

function entryMatches(entry: string, url: URL): boolean {
  const [host, port] = entry.toLowerCase().split(':');
  if (host !== url.hostname.toLowerCase()) return false;
  const urlPort = url.port !== '' ? url.port : (DEFAULT_PORTS[url.protocol] ?? '');
  return port === undefined ? urlPort === (DEFAULT_PORTS[url.protocol] ?? '') : port === urlPort;
}

export interface AddressAdvice {
  /** Things that will stop the connection from working, each with what to do. */
  problems: string[];
  /** Things the owner should know before saving. */
  warnings: string[];
  /** An entry the page can offer to add with one click. */
  suggestEntry?: string;
}

/** What to tell the owner about where a connection points, before they save it. */
export function addressAdvice(connector: Pick<HttpApiConnector, 'baseUrl' | 'allowedHosts' | 'auth'>): AddressAdvice {
  const advice: AddressAdvice = { problems: [], warnings: [] };
  let url: URL;
  try {
    url = new URL(connector.baseUrl);
  } catch {
    advice.problems.push('Enter the address of the service, starting with https://.');
    return advice;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    advice.problems.push('The address has to start with https:// (or http:// for a service on your own network).');
    return advice;
  }
  if (url.hostname.endsWith('.invalid')) advice.problems.push('The description did not say where the service lives. Enter its address.');
  if (url.username !== '' || url.password !== '') advice.problems.push('Take the user name and password out of the address. Sign-in details are entered below and kept in the protected store.');
  const listed = connector.allowedHosts.some((entry) => entryMatches(entry, url));
  const entry = entryForBaseUrl(connector.baseUrl);
  const privateBase = entry !== null && looksPrivate(entry);
  const sendsSecret = connector.auth.type !== 'none';

  if (url.protocol === 'http:') {
    if (!listed) {
      advice.problems.push(
        privateBase
          ? 'This address is not encrypted (http). That is allowed for a service on your own network, once it is on the allowed list below.'
          : 'This address is not encrypted (http). A service on the internet has to be reached with https://; only a service on your own network may use http.',
      );
      if (privateBase && entry !== null) advice.suggestEntry = entry;
    } else if (!privateBase) {
      // Being on the list does not make an address on the internet safe to reach unencrypted: it is refused when the call is made.
      advice.problems.push('This address is not encrypted (http). A service on the internet has to be reached with https://; only a service on your own network may use http.');
    } else {
      advice.warnings.push(
        sendsSecret
          ? 'This connection is not encrypted (http). The sign-in details and everything a bot sends or reads travel across your network where other devices on it could read them. Use https:// if the service offers it.'
          : 'This connection is not encrypted (http). Everything a bot sends or reads travels across your network where other devices on it could read it.',
      );
    }
  } else if (privateBase && !listed) {
    advice.problems.push('This address is on your own computer or network. Bots can only reach it once it is on the allowed list below.');
    if (entry !== null) advice.suggestEntry = entry;
  }
  const privateEntries = connector.allowedHosts.filter((allowed) => looksPrivate(allowed));
  if (privateEntries.length > 0) {
    advice.warnings.push(
      `${privateEntries.join(', ')} ${privateEntries.length === 1 ? 'is' : 'are'} on your own computer or network. Bots that may use this connection can reach ${privateEntries.length === 1 ? 'that address' : 'those addresses'}, which the rest of the internet cannot.`,
    );
  }
  return advice;
}

// ----- Sign-in details ------------------------------------------------------

export const AUTH_LABELS: Record<ConnectorAuth['type'], string> = {
  none: 'No sign-in needed',
  'api-key': 'A key',
  bearer: 'A token',
  basic: 'A user name and password',
  oauth2: "Sign in on the service's own page",
  'client-credentials': 'A client ID and secret of your own app',
};

type OAuthClientAuth = Extract<ConnectorAuth, { type: 'oauth2' }>['clientAuth'];

/** How the app proves which registration it is when it signs in, in the owner's words. */
export const OAUTH_CLIENT_AUTH_LABELS: Record<OAuthClientAuth, string> = {
  none: 'No client secret (the usual for a desktop app)',
  post: 'A client secret, sent with the request',
  basic: 'A client secret, sent as a header',
};

export const OAUTH_SECRET_NOTE =
  'Only if the service gave you a client secret with the client id. It is kept in the app\'s protected store, sent only to the token address above, and never shown again. If you change the client id, the token address or how the secret is sent, enter it again.';

const OAUTH_FAILURE_WORDS: Record<string, string> = {
  cancelled: 'The sign-in was cancelled. Nothing was saved.',
  denied: 'Access was not allowed on the sign-in page, so nothing was saved. Start again and allow what is asked for.',
  timeout: 'Nobody finished the sign-in within five minutes. Nothing was saved.',
  'state-mismatch': 'The answer that came back did not belong to this sign-in, so it was thrown away. Close the browser tab and start again.',
  'issuer-mismatch': 'The answer came from a different sign-in service than the one that was asked, so it was thrown away. Nothing was saved.',
  'exchange-failed': 'The sign-in could not be completed with the service. Nothing was saved. Check the client id, the two addresses and the client secret, then try again.',
  busy: 'Another sign-in is still waiting in the browser. Finish or cancel that one first.',
};

/**
 * What the owner reads when a connection's sign-in did not finish. The main
 * process answers with a short code for the usual endings and with a whole
 * sentence for the others; a code becomes a sentence here.
 */
export function oauthFailureText(message: string | undefined): string {
  if (message === undefined || message === '') return 'The sign-in did not finish. Nothing was saved.';
  return OAUTH_FAILURE_WORDS[message] ?? (/\s/.test(message) ? message : 'The sign-in did not finish. Nothing was saved.');
}

/** The bot the "Sign in" button under the sign-in settings acts for: the first that is not signed in yet, else the first. */
export function botToSignIn(savedBots: readonly string[], hasSecret: Readonly<Record<string, boolean>>): string | undefined {
  return savedBots.find((botId) => hasSecret[botId] !== true) ?? savedBots[0];
}

export interface SecretFields {
  key: string;
  username: string;
  password: string;
}

/** What is stored for a bot, from what the owner typed. Null when what this kind of sign-in needs is not all there. */
export function secretInputFor(auth: ConnectorAuth, fields: SecretFields): ConnectorSecretInput | null {
  switch (auth.type) {
    case 'api-key':
      return fields.key !== '' ? { apiKey: fields.key } : null;
    case 'bearer':
      return fields.key !== '' ? { bearer: fields.key } : null;
    case 'basic':
    case 'client-credentials':
      return fields.username !== '' && fields.password !== '' ? { basic: { username: fields.username, password: fields.password } } : null;
    default:
      return null;
  }
}

// ----- Actions entered by hand ----------------------------------------------

export const METHODS: readonly HttpOperation['method'][] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];

export interface HandParameter {
  name: string;
  in: HttpParameter['in'];
  kind: 'text' | 'number' | 'yes-no';
  required: boolean;
}

export interface HandOperation {
  method: HttpOperation['method'];
  path: string;
  description: string;
  parameters: HandParameter[];
  /** How the content is sent. Absent means JSON. */
  bodyEncoding?: HttpOperation['bodyEncoding'];
}

/** How an action's content can be sent, in the owner's words. */
export const BODY_ENCODING_LABELS: Record<HttpOperation['bodyEncoding'], string> = {
  json: 'As JSON (the usual way)',
  form: 'As a web form',
};

export const BODY_ENCODING_NOTE = 'A web form holds names and plain values only (text, a number, yes or no). A list, or a value with fields of its own, cannot be sent that way and is refused.';

/** Whether an action sends content at all: one that only reads does not. */
export function sendsContent(operation: Pick<HttpOperation, 'method'>): boolean {
  return operation.method !== 'GET' && operation.method !== 'HEAD';
}

export function setBodyEncoding(operation: HttpOperation, encoding: HttpOperation['bodyEncoding']): HttpOperation {
  return { ...operation, bodyEncoding: sendsContent(operation) ? encoding : 'json' };
}

const KIND_SCHEMA: Record<HandParameter['kind'], Record<string, unknown>> = { text: { type: 'string' }, number: { type: 'number' }, 'yes-no': { type: 'boolean' } };

export function placeholdersIn(path: string): string[] {
  const names: string[] = [];
  for (const match of path.matchAll(/\{([^{}]+)\}/g)) {
    const name = match[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

export type BuiltOperation = { ok: true; operation: HttpOperation } | { ok: false; message: string };

/** An action from the "add by hand" form. GET and HEAD read; every other method changes things and asks first. */
export function operationFromHand(hand: HandOperation, existingNames: readonly string[]): BuiltOperation {
  const path = hand.path.trim();
  if (!path.startsWith('/')) return { ok: false, message: 'The address of an action starts with "/", for example /orders or /orders/{id}.' };
  if (/[\s?#]/.test(path)) return { ok: false, message: 'Leave out spaces, "?" and "#". Values that go after a "?" are added below as values of the action.' };
  const parameters: HttpParameter[] = [];
  const seen = new Set<string>();
  // Every {placeholder} is a value the bot must give, whether or not it was listed.
  for (const name of placeholdersIn(path)) {
    seen.add(name);
    const listed = hand.parameters.find((parameter) => parameter.name.trim() === name);
    parameters.push({ name, in: 'path', required: true, schema: KIND_SCHEMA[listed?.kind ?? 'text'] });
  }
  for (const parameter of hand.parameters) {
    const name = parameter.name.trim();
    if (name === '' || seen.has(name)) continue;
    if (name.length > 100) return { ok: false, message: 'The name of a value is too long.' };
    if (parameter.in === 'path') return { ok: false, message: `"${name}" is marked as part of the address, but the address has no {${name}} in it.` };
    if (parameter.in === 'header' && !/^[A-Za-z0-9_-]+$/.test(name)) return { ok: false, message: `"${name}" cannot be used as the name of a header.` };
    if (parameter.in === 'body' && (hand.method === 'GET' || hand.method === 'HEAD')) return { ok: false, message: 'An action that only reads sends no content. Choose another kind of action, or put the value in the address.' };
    seen.add(name);
    parameters.push({ name, in: parameter.in, required: parameter.required, schema: KIND_SCHEMA[parameter.kind] });
  }
  const name = uniqueOperationName(existingNames, `${hand.method} ${path.replace(/[{}]/g, '')}`);
  const operation: HttpOperation = {
    name,
    description: hand.description.trim().slice(0, 2000),
    method: hand.method,
    path,
    parameters,
    // An action that only reads sends no content, so the choice means nothing for it.
    bodyEncoding: hand.method === 'GET' || hand.method === 'HEAD' ? 'json' : (hand.bodyEncoding ?? 'json'),
    access: hand.method === 'GET' || hand.method === 'HEAD' ? 'read' : 'write',
  };
  return { ok: true, operation };
}

// ----- Test calls -----------------------------------------------------------

export interface TestField {
  name: string;
  label: string;
  required: boolean;
  /** How the typed text becomes a value. */
  kind: 'text' | 'number' | 'yes-no' | 'json';
  hint?: string;
}

function kindOf(schema: Record<string, unknown>): TestField['kind'] {
  const type = schema['type'];
  if (type === 'integer' || type === 'number') return 'number';
  if (type === 'boolean') return 'yes-no';
  if (type === 'string' || type === undefined) return Array.isArray(schema['enum']) || type === 'string' ? 'text' : 'json';
  return 'json';
}

const PLACE_WORDS: Record<HttpParameter['in'], string> = { path: 'in the address', query: 'after the "?"', header: 'as a header', body: 'in the content' };

/** The boxes of the test panel for one action: one per value, plus the content when the action takes a described one. */
export function testFields(operation: Pick<HttpOperation, 'path' | 'parameters' | 'bodySchema'>): TestField[] {
  const fields: TestField[] = [];
  const seen = new Set<string>();
  for (const parameter of operation.parameters) {
    if (seen.has(parameter.name)) continue;
    seen.add(parameter.name);
    fields.push({
      name: parameter.name,
      label: `${parameter.name} (${PLACE_WORDS[parameter.in]})`,
      required: parameter.required || parameter.in === 'path',
      kind: parameter.in === 'path' ? 'text' : kindOf(parameter.schema),
      ...(parameter.description !== undefined ? { hint: parameter.description } : {}),
    });
  }
  for (const name of placeholdersIn(operation.path)) {
    if (seen.has(name)) continue;
    seen.add(name);
    fields.push({ name, label: `${name} (in the address)`, required: true, kind: 'text' });
  }
  if (operation.bodySchema !== undefined && !seen.has('body')) fields.push({ name: 'body', label: 'Content to send (JSON)', required: false, kind: 'json', hint: 'For example {"item": "Chair", "quantity": 1}' });
  return fields;
}

export type TestArgs = { ok: true; args: Record<string, unknown> } | { ok: false; message: string };

/** The typed text of the test panel as the values of a call. An empty box is a value that is not sent. */
export function testArgs(fields: readonly TestField[], typed: Readonly<Record<string, string>>): TestArgs {
  const args: Record<string, unknown> = {};
  for (const field of fields) {
    const text = (typed[field.name] ?? '').trim();
    if (text === '') {
      if (field.required) return { ok: false, message: `Enter a value for "${field.name}".` };
      continue;
    }
    if (field.kind === 'number') {
      const n = Number(text);
      if (!Number.isFinite(n)) return { ok: false, message: `"${field.name}" has to be a number.` };
      args[field.name] = n;
    } else if (field.kind === 'yes-no') {
      if (!/^(yes|no|true|false)$/i.test(text)) return { ok: false, message: `For "${field.name}", enter yes or no.` };
      args[field.name] = /^(yes|true)$/i.test(text);
    } else if (field.kind === 'json') {
      try {
        args[field.name] = JSON.parse(text) as unknown;
      } catch {
        return { ok: false, message: `"${field.name}" has to be written as JSON, for example {"name": "value"}.` };
      }
    } else args[field.name] = text;
  }
  return { ok: true, args };
}

// ----- Saving ---------------------------------------------------------------

export type CheckedDraft = { ok: true; connector: HttpApiConnector } | { ok: false; message: string };

const FIELD_WORDS: Record<string, string> = { name: 'Give the connection a name.', baseUrl: 'Enter the address of the service, starting with https://.', allowedHosts: 'One of the allowed addresses cannot be used.', operations: 'One of the actions has something that cannot be saved.', auth: 'The sign-in settings are not complete.', id: 'The connection could not be given an id. Change its name a little.' };

/** A draft checked before it is saved: against the settings format, and against the things that would stop it working. */
export function checkDraft(draft: HttpApiConnector, saved?: HttpApiConnector): CheckedDraft {
  const parsed = HttpApiConnector.safeParse({ ...draft, name: draft.name.trim(), operations: keepRaised(draft.operations, saved?.operations ?? []) });
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? '');
    return { ok: false, message: FIELD_WORDS[field] ?? 'Something in this connection cannot be saved. Check the fields above.' };
  }
  const connector = parsed.data;
  const names = connector.operations.map((operation) => operation.name);
  if (new Set(names).size !== names.length) return { ok: false, message: 'Two actions have the same name. Rename or remove one of them.' };
  if (connector.auth.type === 'oauth2' && connector.auth.clientId === 'enter-your-client-id') return { ok: false, message: 'Enter the client id the service gave you under "Sign-in".' };
  const advice = addressAdvice(connector);
  const first = advice.problems[0];
  if (first !== undefined) return { ok: false, message: first };
  return { ok: true, connector };
}

/** An empty connection for "enter by hand". */
export function blankConnector(existingIds: readonly string[]): HttpApiConnector {
  return { kind: 'http-api', id: uniqueConnectorId(existingIds, 'my-service'), name: '', enabled: true, baseUrl: 'https://', allowedHosts: [], auth: { type: 'none' }, operations: [] };
}
