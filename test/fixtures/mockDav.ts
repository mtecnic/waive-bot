import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for a calendar and contacts server (CalDAV and CardDAV), with
 * the habits real ones are described as having: a user found through several
 * steps, answers with one status for each group of properties, namespaces
 * under other prefixes, an account that lives on another host of the same
 * provider, version tags that must match, a server that does not work out
 * repeats, one that searches badly, one that answers with a web page.
 *
 * It answers to whatever host name it is called by, so one of them stands
 * for a provider's whole set of hosts. It is NOT any real server, and what
 * works against it has not been shown to work against one.
 */

export interface MockDavItem {
  text: string;
  etag: string;
  /** What is sent when the server is asked to work repeats out itself. */
  expanded?: string;
}

export interface MockDavCollection {
  kind: 'calendar' | 'addressbook' | 'tasks' | 'folder';
  name: string;
  readOnly?: boolean;
  items: Map<string, MockDavItem>;
}

export interface MockDavRequest {
  method: string;
  host: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface MockDavHabits {
  username: string;
  password: string;
  /** Prefix for "DAV:"; '' makes it the namespace of everything without one. */
  prefix: string;
  /** The account is on this host: the address everybody enters names it in its answers. */
  partition?: string;
  /** Sends everything asked of this host on to `redirectTo` with this status. */
  redirect?: { from: string; to: string; status: number };
  /** Where the account is said to be, instead of where it is. */
  principalHref?: string;
  homeHref?: string;
  /** Answers the first address with nothing useful, so that the reserved place has to be tried. */
  onlyWellKnown?: boolean;
  /** Works out repeats when asked; otherwise sends the entry as it is ('ignore') or refuses the question ('refuse'). */
  expand: 'yes' | 'ignore' | 'refuse';
  /** The search of an address book: as asked, never finding anything, or refused. */
  search: 'yes' | 'finds-nothing' | 'refuse';
  /** Sends whole contacts, pictures and all, whatever was asked for. */
  wholeCards?: boolean;
  /** 'weak': the tag of a file is a weak one, and the strong one is a property. 'none': no tag anywhere. */
  tags: 'strong' | 'weak' | 'none';
  challenge: string;
  /** Answers every request with this instead. */
  instead?: { status: number; headers?: Record<string, string>; body?: string };
}

export interface MockDav {
  port: number;
  /** For the app's test hosts: each name leads here. */
  hosts(...names: string[]): Record<string, string>;
  habits: MockDavHabits;
  collections: Map<string, MockDavCollection>;
  requests: MockDavRequest[];
  add(path: string, collection: Omit<MockDavCollection, 'items'>): MockDavCollection;
  put(path: string, name: string, text: string, expanded?: string): MockDavItem;
  close(): Promise<void>;
}

const HOME = '/dav/77/';
const PRINCIPAL = '/principals/77/';

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function startMockDav(options: Partial<MockDavHabits> & { tls?: { key: string; cert: string } } = {}): Promise<MockDav> {
  const { tls, ...over } = options;
  const habits: MockDavHabits = { username: 'owner@shop.example', password: 'made-up-password', prefix: 'D', expand: 'yes', search: 'yes', tags: 'strong', challenge: 'Basic realm="stand-in"', ...over };
  const collections = new Map<string, MockDavCollection>();
  const requests: MockDavRequest[] = [];
  let version = 0;
  const nextTag = (): string => `"v${String((version += 1))}"`;

  const d = (name: string, inner: string | null): string => {
    const full = habits.prefix === '' ? name : `${habits.prefix}:${name}`;
    return inner === null ? `<${full}/>` : `<${full}>${inner}</${full}>`;
  };
  const multistatus = (inner: string): string => {
    const ns = habits.prefix === '' ? 'xmlns="DAV:"' : `xmlns:${habits.prefix}="DAV:"`;
    const name = habits.prefix === '' ? 'multistatus' : `${habits.prefix}:multistatus`;
    return `<?xml version="1.0" encoding="utf-8"?>\n<${name} ${ns} xmlns:CAL="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav">${inner}</${name}>`;
  };
  const response = (href: string, found: string, missing = ''): string =>
    d('response', d('href', esc(href)) + (found !== '' ? d('propstat', d('prop', found) + d('status', 'HTTP/1.1 200 OK')) : '') + (missing !== '' ? d('propstat', d('prop', missing) + d('status', 'HTTP/1.1 404 Not Found')) : ''));

  const describe = (path: string, collection: MockDavCollection): string => {
    const type = d('resourcetype', d('collection', null) + { calendar: '<CAL:calendar/>', tasks: '<CAL:calendar/>', addressbook: '<card:addressbook/>', folder: '' }[collection.kind]);
    const rights = collection.readOnly === true ? ['read'] : ['read', 'write', 'write-content', 'bind', 'unbind'];
    const holds = collection.kind === 'calendar' ? '<CAL:comp name="VEVENT"/><CAL:comp name="VTODO"/>' : collection.kind === 'tasks' ? '<CAL:comp name="VTODO"/>' : '';
    const props =
      type +
      d('displayname', esc(collection.name)) +
      d('current-user-privilege-set', rights.map((right) => d('privilege', d(right, null))).join('')) +
      (holds !== '' ? `<CAL:supported-calendar-component-set>${holds}</CAL:supported-calendar-component-set>` : '');
    return response(path, props, '<CAL:calendar-home-set/>');
  };

  const answer = (seen: MockDavRequest, res: http.ServerResponse): void => {
    const send = (status: number, body = '', headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'application/xml; charset=utf-8', ...headers });
      res.end(body);
    };
    if (habits.instead !== undefined) return send(habits.instead.status, habits.instead.body ?? '', habits.instead.headers);
    const { redirect } = habits;
    if (redirect !== undefined && seen.host === redirect.from) return send(redirect.status, '', { location: `${redirect.to}${seen.path}` });
    if (seen.headers.authorization !== `Basic ${Buffer.from(`${habits.username}:${habits.password}`).toString('base64')}`) return send(401, '', { 'www-authenticate': habits.challenge });

    const path = seen.path;
    const at = habits.partition !== undefined ? `https://${habits.partition}` : '';
    if (path === '/.well-known/caldav' || path === '/.well-known/carddav') return send(301, '', { location: '/start/' });
    if (seen.method === 'PROPFIND' && (path === '/' || path === '/start/' || path === '/remote.php/dav/')) {
      if (path === '/' && habits.onlyWellKnown === true) return send(404);
      return send(207, multistatus(response(path, d('resourcetype', d('collection', null)) + d('current-user-principal', d('href', habits.principalHref ?? PRINCIPAL)), '<CAL:calendar-home-set/><card:addressbook-home-set/>')));
    }
    if (seen.method === 'PROPFIND' && path === PRINCIPAL) {
      const home = d('href', habits.homeHref ?? `${at}${HOME}`);
      return send(207, multistatus(response(path, d('resourcetype', d('principal', null)) + `<CAL:calendar-home-set>${home}</CAL:calendar-home-set><card:addressbook-home-set>${home}</card:addressbook-home-set>`)));
    }
    if (seen.method === 'PROPFIND' && path === HOME) {
      const here = response(HOME, d('resourcetype', d('collection', null)));
      return send(207, multistatus(here + (seen.headers.depth === '1' ? [...collections].map(([href, entry]) => describe(href, entry)).join('') : '')));
    }
    const own = collections.get(path);
    if (own !== undefined) {
      if (seen.method === 'PROPFIND') return send(207, multistatus(describe(path, own)));
      if (seen.method !== 'REPORT') return send(405);
      if (own.kind === 'calendar') {
        const expand = /expand /.test(seen.body);
        if (expand && habits.expand === 'refuse') return send(403, `<error xmlns="DAV:"><supported-calendar-data xmlns="urn:ietf:params:xml:ns:caldav"/></error>`);
        const range = /time-range start="(\d{8})T\d{6}Z" end="(\d{8})T\d{6}Z"/.exec(seen.body);
        const inRange = (text: string): boolean => {
          // Only entries that take place once are left out by the stand-in, and those by the day they start on.
          const day = /^DTSTART[^:]*:(\d{8})/m.exec(text)?.[1] ?? '';
          return /^R(RULE|DATE|ECURRENCE-ID)/m.test(text) || range === null || (Number(day) >= Number(range[1]) - 1 && Number(day) <= Number(range[2]) + 1);
        };
        const items = [...own.items].filter(([, item]) => inRange(item.text));
        // Asked only which entries there are, it does not send them.
        if (!/calendar-data/.test(seen.body)) return send(207, multistatus(items.map(([name, item]) => response(`${path}${name}`, d('getetag', esc(item.etag)))).join('')));
        return send(207, multistatus(items.map(([name, item]) => response(`${path}${name}`, `<CAL:calendar-data>${esc(expand && habits.expand === 'yes' && item.expanded !== undefined ? item.expanded : item.text)}</CAL:calendar-data>`)).join('')));
      }
      const wanted = [...seen.body.matchAll(/text-match[^>]*>([^<]*)</g)].map((found) => (found[1] ?? '').toLowerCase());
      if (wanted.length > 0 && habits.search === 'refuse') return send(403);
      const items = [...own.items].filter(([, item]) => wanted.length === 0 || (habits.search === 'yes' && wanted.some((word) => item.text.toLowerCase().includes(word))));
      const fields = [...seen.body.matchAll(/prop name="([A-Z-]+)"/g)].map((found) => found[1]);
      const cut = (text: string): string =>
        habits.wholeCards === true || fields.length === 0
          ? text
          : text
              .split(/\r\n(?![ \t])/)
              .filter((line) => /^(BEGIN|END):/.test(line) || line === '' || fields.includes(/^(?:[\w-]+\.)?([\w-]+)/.exec(line)?.[1]?.toUpperCase()))
              .join('\r\n');
      return send(207, multistatus(items.map(([name, item]) => response(`${path}${name}`, `<card:address-data>${esc(cut(item.text))}</card:address-data>`)).join('')));
    }

    const folder = path.slice(0, path.lastIndexOf('/') + 1);
    const name = path.slice(folder.length);
    const inside = collections.get(folder);
    if (inside === undefined || name === '') return send(404);
    const item = inside.items.get(name);
    const tag = (of: MockDavItem): Record<string, string> => (habits.tags === 'none' ? {} : { etag: habits.tags === 'weak' ? `W/${of.etag}` : of.etag });
    switch (seen.method) {
      case 'GET':
        return item === undefined ? send(404) : send(200, item.text, { 'content-type': 'text/calendar; charset=utf-8', ...tag(item) });
      case 'PROPFIND':
        return item === undefined ? send(404) : send(207, multistatus(habits.tags === 'none' ? response(path, '', d('getetag', null)) : response(path, d('getetag', esc(item.etag)))));
      case 'PUT':
        if (inside.readOnly === true) return send(403);
        if (seen.headers['if-none-match'] === '*' && item !== undefined) return send(412);
        if (seen.headers['if-match'] !== undefined && seen.headers['if-match'] !== item?.etag) return send(412);
        inside.items.set(name, { text: seen.body, etag: nextTag() });
        return send(item === undefined ? 201 : 204, '', tag(inside.items.get(name) as MockDavItem));
      case 'DELETE':
        if (inside.readOnly === true) return send(403);
        if (item === undefined) return send(404);
        if (seen.headers['if-match'] !== undefined && seen.headers['if-match'] !== item.etag) return send(412);
        inside.items.delete(name);
        return send(204);
      default:
        return send(405);
    }
  };

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const seen: MockDavRequest = { method: req.method ?? '', host: (req.headers.host ?? '').replace(/:\d+$/, ''), path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(seen);
      answer(seen, res);
    });
  };
  const server = tls === undefined ? http.createServer(handler) : https.createServer(tls, handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    hosts: (...names) => Object.fromEntries(names.map((name) => [name, `127.0.0.1:${String(port)}`])),
    habits,
    collections,
    requests,
    add(path, collection) {
      const made: MockDavCollection = { ...collection, items: new Map() };
      collections.set(path, made);
      return made;
    },
    put(path, name, text, expanded) {
      const item: MockDavItem = { text, etag: nextTag(), ...(expanded !== undefined ? { expanded } : {}) };
      const collection = collections.get(path);
      if (collection === undefined) throw new Error(`the stand-in has no ${path}`);
      collection.items.set(name, item);
      return item;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** One calendar file, the way a program writes it. */
export function icsOf(...lines: string[]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Stand-in//EN', 'BEGIN:VEVENT', ...lines, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
}

export function vcfOf(...lines: string[]): string {
  return ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD', ''].join('\r\n');
}
