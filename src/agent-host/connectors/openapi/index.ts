import { ConnectorAuth, HttpApiConnector } from '../../../shared/connectors';
import type { HttpOperation, HttpParameter, OpenApiImportResult } from '../../../shared/connectors';
import { headerParameterAllowed } from '../http/request';
import { YamlError, parseYamlSubset } from './yaml';

/**
 * Turns an API description (OpenAPI 3.0 or 3.1, or Swagger 2.0; JSON or the
 * YAML subset in ./yaml) into a connector draft the owner then reviews.
 *
 * The file is somebody else's text. Nothing in it is fetched, followed or
 * run: only references inside the file itself are resolved, with a depth
 * limit and a cycle guard, and everything taken from it is cut to size.
 * GET and HEAD import as reads and every other method as a write; the owner
 * can raise a read to a write afterwards and can never lower a write.
 */

export const MAX_DESCRIPTION_BYTES = 2 * 1024 * 1024;
export const MAX_OPERATIONS = 100;
const MAX_PARAMETERS = 50;
const MAX_REF_DEPTH = 24;
const MAX_SCHEMA_DEPTH = 10;
/** Nodes copied for one schema. A description can reference the same large part many times over. */
const MAX_SCHEMA_NODES = 4000;
const MAX_SCHEMA_CHARS = 20_000;
const DESCRIPTION_CHARS = 400;
const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;

/** A host that can never exist, used when the description does not say where the service lives. */
export const PLACEHOLDER_BASE_URL = 'https://address-needed.invalid';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(node: unknown, key: string): unknown {
  return isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex -- control characters have no place in a name or a description
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

class Notes {
  private readonly seen = new Set<string>();
  readonly list: string[] = [];

  add(note: string): void {
    if (this.seen.has(note) || this.list.length >= 40) return;
    this.seen.add(note);
    this.list.push(note);
  }
}

/** Resolves references that point inside the same file. Nothing else is ever looked up. */
class Resolver {
  constructor(
    private readonly root: Json,
    private readonly notes: Notes,
  ) {}

  private pointer(ref: string): unknown {
    if (ref === '#') return this.root;
    if (!ref.startsWith('#/')) return undefined;
    let node: unknown = this.root;
    for (const raw of ref.slice(2).split('/')) {
      let part: string;
      try {
        part = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
      } catch {
        return undefined;
      }
      if (Array.isArray(node)) {
        const index = /^\d{1,6}$/.test(part) ? Number.parseInt(part, 10) : -1;
        node = index >= 0 ? node[index] : undefined;
      } else node = own(node, part);
      if (node === undefined) return undefined;
    }
    return node;
  }

  /**
   * Follows a chain of references to what it finally names. `trail` holds
   * the references being followed right now: meeting one again is a cycle.
   */
  deref(node: unknown, trail: string[] = []): { value: unknown; trail: string[] } {
    let current = node;
    let path = trail;
    for (let hops = 0; hops < MAX_REF_DEPTH; hops += 1) {
      const ref = own(current, '$ref');
      if (typeof ref !== 'string') return { value: current, trail: path };
      if (!ref.startsWith('#')) {
        this.notes.add('Part of the description lives in another file or on the internet. Nothing is fetched during an import, so that part was left out.');
        return { value: undefined, trail: path };
      }
      if (path.includes(ref)) {
        this.notes.add('Part of the description refers to itself. It was cut at that point.');
        return { value: undefined, trail: path };
      }
      const target = this.pointer(ref);
      if (target === undefined) {
        this.notes.add('The description refers to a part that is not in the file. That part was left out.');
        return { value: undefined, trail: path };
      }
      path = [...path, ref];
      current = target;
    }
    this.notes.add('A chain of references in the description was too long to follow. It was cut.');
    return { value: undefined, trail: path };
  }

  /**
   * A schema with its references written out, reduced to what a tool's
   * arguments can express, and bounded in depth and size.
   */
  schema(node: unknown): Json {
    const budget = { nodes: 0 };
    const out = this.copySchema(node, [], 0, budget);
    if (budget.nodes > MAX_SCHEMA_NODES || JSON.stringify(out).length > MAX_SCHEMA_CHARS) {
      this.notes.add('One part of the description was too large to keep in full; it is treated as "any value".');
      return {};
    }
    return out;
  }

  private copySchema(node: unknown, trail: string[], depth: number, budget: { nodes: number }): Json {
    budget.nodes += 1;
    if (budget.nodes > MAX_SCHEMA_NODES) return {};
    const resolved = this.deref(node, trail);
    const schema = resolved.value;
    if (!isObject(schema)) return {};
    if (depth > MAX_SCHEMA_DEPTH) return {};
    const next = (child: unknown): Json => this.copySchema(child, resolved.trail, depth + 1, budget);
    const out: Json = {};

    const type = own(schema, 'type');
    if (typeof type === 'string') out['type'] = type;
    else if (Array.isArray(type)) {
      const named = type.filter((entry): entry is string => typeof entry === 'string' && entry !== 'null');
      if (named.length === 1) out['type'] = named[0];
    }
    const description = text(own(schema, 'description'), DESCRIPTION_CHARS);
    if (description !== '') out['description'] = description;
    const format = own(schema, 'format');
    if (typeof format === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(format)) out['format'] = format;
    for (const key of ['minimum', 'maximum', 'maxLength', 'maxItems'] as const) {
      const value = own(schema, key);
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    }
    const values = own(schema, 'enum');
    if (Array.isArray(values) && values.length > 0 && values.length <= 100) {
      const plain = values.filter((value) => value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean');
      if (plain.length === values.length) out['enum'] = plain.map((value) => (typeof value === 'string' ? value.slice(0, 200) : value));
    }

    // "all of these": the parts are folded into one object, which is what the arguments of a tool can say.
    const allOf = own(schema, 'allOf');
    const properties: Json = {};
    const required = new Set<string>();
    const takeObject = (from: Json): void => {
      const props = own(from, 'properties');
      if (isObject(props)) {
        for (const name of Object.keys(props).slice(0, 100)) {
          if (!Object.hasOwn(properties, name)) properties[name.slice(0, 100)] = props[name];
        }
      }
      const needed = own(from, 'required');
      if (Array.isArray(needed)) for (const name of needed) if (typeof name === 'string') required.add(name.slice(0, 100));
    };
    takeObject(schema);
    if (Array.isArray(allOf)) {
      for (const part of allOf.slice(0, 16)) {
        const inner = this.deref(part, resolved.trail).value;
        if (isObject(inner)) {
          takeObject(inner);
          if (out['type'] === undefined && typeof own(inner, 'type') === 'string') out['type'] = own(inner, 'type');
        }
      }
    }
    const names = Object.keys(properties);
    if (names.length > 0) {
      out['type'] = 'object';
      const copied: Json = {};
      for (const name of names) copied[name] = next(properties[name]);
      out['properties'] = copied;
      const list = [...required].filter((name) => Object.hasOwn(copied, name));
      if (list.length > 0) out['required'] = list;
    }
    const items = own(schema, 'items');
    if (items !== undefined) out['items'] = next(items);
    for (const key of ['oneOf', 'anyOf'] as const) {
      const options = own(schema, key);
      if (Array.isArray(options) && options.length > 0 && options.length <= 8) out[key] = options.map((option) => next(option));
    }
    return out;
  }
}

/** A name a tool can carry: lower-case letters, digits and single underscores, at most 38 characters. */
export function cleanOperationName(raw: string): string {
  const snake = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return snake.slice(0, 38).replace(/_+$/g, '');
}

function uniqueName(wanted: string, taken: Set<string>): string {
  const base = wanted === '' ? 'action' : wanted;
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `_${n}`;
    const name = `${base.slice(0, 38 - suffix.length).replace(/_+$/g, '')}${suffix}`;
    if (!taken.has(name)) return name;
  }
  return base;
}

/** An id for the draft: letters first, because it becomes the first half of every tool name. */
function draftId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const lettered = /^[a-z]/.test(slug) ? slug : `api-${slug}`;
  return lettered.slice(0, 24).replace(/-+$/g, '') || 'api';
}

interface ServerInfo {
  baseUrl: string;
  allowedHosts: string[];
}

function serverFrom(candidate: string, notes: Notes): ServerInfo | null {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') {
    notes.add('The service address in the description held a user name or password. They were removed: sign-in details are entered separately and kept in the vault.');
    url.username = '';
    url.password = '';
  }
  url.hash = '';
  url.search = '';
  const allowedHosts: string[] = [];
  const host = url.hostname.toLowerCase();
  if (/^[a-z0-9.-]+$/.test(host)) allowedHosts.push(url.port !== '' ? `${host}:${url.port}` : host);
  else notes.add('The service address is written in a form that cannot be put on the allowed list. Enter the address by name.');
  if (url.protocol === 'http:') notes.add('The service address starts with http://, which is not encrypted. That only works for an address on your own network; anything on the internet needs https://.');
  return { baseUrl: url.href.replace(/\/+$/, '') || url.origin, allowedHosts };
}

function serverOf(root: Json, version: 2 | 3, notes: Notes): ServerInfo {
  let candidate: string | undefined;
  if (version === 3) {
    const servers = own(root, 'servers');
    const first = Array.isArray(servers) ? servers.find((entry) => typeof own(entry, 'url') === 'string') : undefined;
    let url = typeof own(first, 'url') === 'string' ? (own(first, 'url') as string) : undefined;
    if (url !== undefined) {
      const variables = own(first, 'variables');
      // "{region}.example.com" is filled with each variable's default; a variable without one is left for the owner.
      url = url.replace(/\{([^{}]+)\}/g, (whole, name: string) => {
        const fallback = own(own(variables, name), 'default');
        return typeof fallback === 'string' || typeof fallback === 'number' ? String(fallback) : whole;
      });
      candidate = url;
      if (Array.isArray(servers) && servers.length > 1) notes.add('The description lists several service addresses. The first one was used.');
    }
  } else {
    const host = own(root, 'host');
    if (typeof host === 'string' && host !== '') {
      const schemes = own(root, 'schemes');
      const list = Array.isArray(schemes) ? schemes.filter((scheme): scheme is string => typeof scheme === 'string') : [];
      const scheme = list.includes('https') || list.length === 0 ? 'https' : list.includes('http') ? 'http' : 'https';
      const basePath = own(root, 'basePath');
      candidate = `${scheme}://${host}${typeof basePath === 'string' && basePath.startsWith('/') ? basePath : ''}`;
    }
  }
  const server = candidate !== undefined ? serverFrom(candidate.slice(0, 2048), notes) : null;
  if (server !== null) return server;
  notes.add('The description does not say where the service lives. Enter its address before saving.');
  return { baseUrl: PLACEHOLDER_BASE_URL, allowedHosts: [] };
}

function authOf(root: Json, version: 2 | 3, resolver: Resolver, notes: Notes): ConnectorAuth {
  const schemes = version === 3 ? own(own(root, 'components'), 'securitySchemes') : own(root, 'securityDefinitions');
  if (!isObject(schemes)) return { type: 'none' };
  const names = Object.keys(schemes);
  if (names.length === 0) return { type: 'none' };
  // The scheme the description asks for by default, when it names one; otherwise the first it defines.
  const wanted = own(root, 'security');
  const first = Array.isArray(wanted) ? wanted.find((entry) => isObject(entry) && Object.keys(entry).length > 0) : undefined;
  const preferred = isObject(first) ? Object.keys(first).find((name) => Object.hasOwn(schemes, name)) : undefined;
  const chosen = preferred ?? names[0] ?? '';
  if (names.length > 1) notes.add(`The description offers ${names.length} ways to sign in. "${text(chosen, 60)}" was used; change it under "Sign-in" if that is not the one you use.`);
  const scheme = resolver.deref(schemes[chosen]).value;
  const type = own(scheme, 'type');

  const fallbackBearer = (why: string): ConnectorAuth => {
    notes.add(`${why} The connection is set to send a token you paste in; change it under "Sign-in" if the service needs something else.`);
    return { type: 'bearer' };
  };

  if (type === 'apiKey') {
    const where = own(scheme, 'in');
    const name = own(scheme, 'name');
    if ((where === 'header' || where === 'query') && typeof name === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(name)) return { type: 'api-key', in: where, name };
    notes.add('The description asks for a key in a place this app does not send one (a cookie, or an unusual name). Sign-in was left off; set it under "Sign-in".');
    return { type: 'none' };
  }
  if (type === 'basic') return { type: 'basic' };
  if (type === 'http') {
    const how = String(own(scheme, 'scheme') ?? '').toLowerCase();
    if (how === 'basic') return { type: 'basic' };
    if (how === 'bearer') return { type: 'bearer' };
    return fallbackBearer('The description asks for a kind of sign-in this app does not know.');
  }
  if (type === 'oauth2') {
    const flow = version === 3 ? own(own(scheme, 'flows'), 'authorizationCode') : own(scheme, 'flow') === 'accessCode' ? scheme : undefined;
    const authorizationUrl = own(flow, 'authorizationUrl');
    const tokenUrl = own(flow, 'tokenUrl');
    if (typeof authorizationUrl === 'string' && typeof tokenUrl === 'string') {
      const scopes = own(flow, 'scopes');
      const draft = ConnectorAuth.safeParse({
        type: 'oauth2',
        authorizationUrl,
        tokenUrl,
        clientId: 'enter-your-client-id',
        scopes: isObject(scopes) ? Object.keys(scopes).filter((scope) => scope.length >= 1 && scope.length <= 200).slice(0, 50) : [],
      });
      if (draft.success && authorizationUrl.startsWith('https://') && tokenUrl.startsWith('https://')) {
        notes.add('The service signs in through its own page. Enter the client id the service gave you under "Sign-in" before signing in.');
        return draft.data;
      }
    }
    return fallbackBearer('The description asks for a sign-in through the service\'s own page in a form this app cannot do.');
  }
  if (type === 'openIdConnect') return fallbackBearer('The description asks for a sign-in through an identity service, which this app cannot do.');
  return { type: 'none' };
}

interface RawParameter {
  name: string;
  in: string;
  node: Json;
}

function parametersOf(list: unknown, resolver: Resolver): RawParameter[] {
  if (!Array.isArray(list)) return [];
  const out: RawParameter[] = [];
  for (const entry of list.slice(0, 200)) {
    const node = resolver.deref(entry).value;
    const name = own(node, 'name');
    const where = own(node, 'in');
    if (!isObject(node) || typeof name !== 'string' || name === '' || typeof where !== 'string') continue;
    out.push({ name, in: where, node });
  }
  return out;
}

function jsonContentSchema(content: unknown): { found: boolean; schema?: unknown } {
  if (!isObject(content)) return { found: false };
  const types = Object.keys(content);
  const json = types.find((type) => /^application\/json\b/i.test(type)) ?? types.find((type) => /[/+]json\b/i.test(type)) ?? types.find((type) => type === '*/*');
  if (json === undefined) return { found: false };
  return { found: true, schema: own(content[json], 'schema') };
}

export function importOpenApi(source: string): OpenApiImportResult {
  if (typeof source !== 'string' || source.trim() === '') return { ok: false, message: 'There is nothing to import: the description is empty.' };
  if (Buffer.byteLength(source, 'utf8') > MAX_DESCRIPTION_BYTES) return { ok: false, message: 'The description is larger than 2 MB, which is more than is imported in one go. Import a smaller description, or add the actions you need by hand.' };

  let root: unknown;
  // A file saved by some editors starts with an invisible byte-order mark.
  const trimmed = (source.charCodeAt(0) === 0xfeff ? source.slice(1) : source).trimStart();
  if (trimmed.startsWith('{')) {
    try {
      root = JSON.parse(trimmed);
    } catch {
      return { ok: false, message: 'The description looks like JSON but could not be read. Check that the whole file was copied.' };
    }
  } else {
    try {
      root = parseYamlSubset(source);
    } catch (err) {
      if (err instanceof YamlError) return { ok: false, message: `The description could not be read: ${err.message}` };
      return { ok: false, message: 'The description could not be read. Save the file as JSON and import that instead.' };
    }
  }
  if (!isObject(root)) return { ok: false, message: 'This does not look like an API description (an OpenAPI or Swagger file).' };

  const openapi = own(root, 'openapi');
  const swagger = own(root, 'swagger');
  let version: 2 | 3;
  if ((typeof openapi === 'string' && /^3\.[01](\.|$)/.test(openapi)) || openapi === 3 || openapi === 3.1) version = 3;
  else if (swagger === '2.0' || swagger === 2) version = 2;
  else if (openapi !== undefined || swagger !== undefined) return { ok: false, message: 'This description is written for a version this app does not read. OpenAPI 3.0 and 3.1 and Swagger 2.0 can be imported.' };
  else return { ok: false, message: 'This does not look like an API description (an OpenAPI or Swagger file).' };

  const notes = new Notes();
  const resolver = new Resolver(root, notes);
  const title = text(own(own(root, 'info'), 'title'), 80) || 'Imported service';
  const server = serverOf(root, version, notes);
  const auth = authOf(root, version, resolver, notes);

  const paths = own(root, 'paths');
  if (!isObject(paths)) return { ok: false, message: 'The description lists no addresses ("paths"), so there is nothing to import.' };

  const operations: HttpOperation[] = [];
  const taken = new Set<string>();
  let total = 0;
  for (const path of Object.keys(paths)) {
    const item = resolver.deref(paths[path]).value;
    if (!isObject(item)) continue;
    if (!path.startsWith('/') || path.length > 2000) {
      notes.add('An address in the description does not start with "/" or is too long. It was left out.');
      continue;
    }
    const shared = parametersOf(own(item, 'parameters'), resolver);
    for (const method of METHODS) {
      const operation = own(item, method);
      if (!isObject(operation)) continue;
      total += 1;
      if (operations.length >= MAX_OPERATIONS) continue;

      // The operation's own parameters replace the address-level ones of the same name and place.
      const merged = new Map<string, RawParameter>();
      for (const parameter of [...shared, ...parametersOf(own(operation, 'parameters'), resolver)]) merged.set(`${parameter.in}\u0000${parameter.name}`, parameter);

      const parameters: HttpParameter[] = [];
      let bodySchema: Json | undefined;
      let unsupportedBody = false;
      const names = new Set<string>();
      for (const parameter of merged.values()) {
        if (parameter.in === 'body') {
          // Swagger 2.0 writes the body as a parameter.
          bodySchema = resolver.schema(own(parameter.node, 'schema'));
          continue;
        }
        if (parameter.in === 'formData') {
          unsupportedBody = true;
          continue;
        }
        if (parameter.in === 'cookie') {
          notes.add('Some actions take a cookie. Cookies are not sent by this app, so that value was left out.');
          continue;
        }
        if (parameter.in !== 'path' && parameter.in !== 'query' && parameter.in !== 'header') continue;
        // Sign-in and content headers are set by the app, never by a call.
        if (parameter.in === 'header' && !headerParameterAllowed(parameter.name, auth)) continue;
        if (parameter.in === 'query' && auth.type === 'api-key' && auth.in === 'query' && auth.name === parameter.name) continue;
        if (parameter.name.length > 100 || names.has(parameter.name) || parameter.name === 'body') {
          notes.add('A value with an over-long or repeated name was left out of an action.');
          continue;
        }
        if (parameters.length >= MAX_PARAMETERS) {
          notes.add(`An action takes more than ${MAX_PARAMETERS} values. The first ${MAX_PARAMETERS} were kept.`);
          break;
        }
        names.add(parameter.name);
        // 3.x keeps the value's shape under "schema"; 2.0 writes type and friends on the parameter itself.
        const declared = own(parameter.node, 'schema') ?? jsonContentSchema(own(parameter.node, 'content')).schema ?? parameter.node;
        const { description: _inSchema, ...schema } = resolver.schema(declared);
        const description = text(own(parameter.node, 'description'), DESCRIPTION_CHARS) || (typeof _inSchema === 'string' ? _inSchema : '');
        parameters.push({
          name: parameter.name,
          in: parameter.in,
          required: parameter.in === 'path' ? true : own(parameter.node, 'required') === true,
          schema,
          ...(description !== '' ? { description } : {}),
        });
      }

      if (version === 3) {
        const requestBody = resolver.deref(own(operation, 'requestBody')).value;
        if (isObject(requestBody)) {
          const json = jsonContentSchema(own(requestBody, 'content'));
          if (json.found) bodySchema = resolver.schema(json.schema);
          else unsupportedBody = true;
        }
      }
      if (unsupportedBody) {
        notes.add('Some actions send a form or a file upload, which this app does not do. They were left out.');
        continue;
      }
      if (method === 'get' || method === 'head') bodySchema = undefined;

      const fromId = cleanOperationName(text(own(operation, 'operationId'), 200));
      const fallback = cleanOperationName(`${method} ${path.replace(/[{}]/g, '')}`);
      const name = uniqueName(fromId !== '' ? fromId : fallback, taken);
      taken.add(name);
      const summary = text(own(operation, 'summary'), DESCRIPTION_CHARS);
      const detail = text(own(operation, 'description'), DESCRIPTION_CHARS);
      const description = (summary !== '' && detail !== '' && detail !== summary ? `${summary}. ${detail}` : summary || detail).slice(0, DESCRIPTION_CHARS);
      const upper = method.toUpperCase() as HttpOperation['method'];
      operations.push({
        name,
        description,
        method: upper,
        path,
        parameters,
        ...(bodySchema !== undefined ? { bodySchema } : {}),
        // An imported action sends JSON until the owner says it is a web form.
        bodyEncoding: 'json',
        // Only the two methods that by definition change nothing are reads. The owner can raise one, never lower one.
        access: upper === 'GET' || upper === 'HEAD' ? 'read' : 'write',
      });
    }
  }
  if (total > MAX_OPERATIONS) notes.add(`The description lists ${total} actions. The first ${MAX_OPERATIONS} were imported; delete the ones you do not need, or import a smaller description.`);
  if (operations.length === 0) return { ok: false, message: 'No action in the description could be imported.' };
  notes.add('The explanations of each action come from the file. Bots read them to decide when to use an action, so look them over before saving.');

  const draft = HttpApiConnector.safeParse({
    kind: 'http-api',
    id: draftId(title),
    name: title,
    enabled: true,
    baseUrl: server.baseUrl,
    allowedHosts: server.allowedHosts,
    auth,
    operations,
  });
  if (!draft.success) return { ok: false, message: 'The description was read, but what it describes does not fit a connection in this app. Add the actions you need by hand instead.' };
  return { ok: true, draft: draft.data, notes: notes.list };
}
