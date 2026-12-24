import type { DavCheckPart, DavCheckResult, DavFound } from '../../shared/dav';
import { davUrl, MAX_DAV_COLLECTIONS } from '../../shared/dav';
import { clip, withoutHidden } from '../../shared/plainText';
import { MailConnectorError } from '../mail/types';
import { CALDAV, CARDDAV, createDavClient, DAV, DavElsewhereError, hrefWithin, propOf } from './client';
import type { DavClient, DavClientOptions, DavResource } from './client';
import { childOf, childrenOf } from './xml';

/**
 * From the address the owner typed to the calendars and address books behind
 * it (RFC 6764, RFC 4791 section 6 and RFC 6352 section 7): who is signed in
 * there, where that account keeps its calendars, and what is in that place.
 *
 * Every step is an address the server named, and every one is asked only
 * under the rule in client.ts.
 */

type Kind = 'calendar' | 'contacts';

const SPEC: Readonly<Record<Kind, { ns: string; home: string; type: string; wellKnown: string; one: string; many: string }>> = {
  calendar: { ns: CALDAV, home: 'calendar-home-set', type: 'calendar', wellKnown: '/.well-known/caldav', one: 'calendar', many: 'calendars' },
  contacts: { ns: CARDDAV, home: 'addressbook-home-set', type: 'addressbook', wellKnown: '/.well-known/carddav', one: 'address book', many: 'address books' },
};

/** More homes than this for one account would be another account's. */
const MAX_HOMES = 4;

const LOOK = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="${CALDAV}" xmlns:a="${CARDDAV}"><d:prop><d:resourcetype/><d:displayname/><d:current-user-principal/><d:principal-URL/><d:current-user-privilege-set/><c:calendar-home-set/><c:supported-calendar-component-set/><a:addressbook-home-set/></d:prop></d:propfind>`;

function isCollection(resource: DavResource, kind: Kind): boolean {
  const spec = SPEC[kind];
  if (childOf(propOf(resource, DAV, 'resourcetype'), spec.ns, spec.type) === undefined) return false;
  if (kind === 'contacts') return true;
  // A list of tasks is a calendar to the server and not to anybody else. One that does not say what it holds is kept.
  const kinds = childrenOf(propOf(resource, CALDAV, 'supported-calendar-component-set'), CALDAV, 'comp');
  return kinds.length === 0 || kinds.some((entry) => entry.attributes.get('name')?.toUpperCase() === 'VEVENT');
}

/** True only where the server lists what the account may do there and nothing in it is a way to add or change. */
function isReadOnly(resource: DavResource): boolean {
  const set = propOf(resource, DAV, 'current-user-privilege-set');
  if (set === undefined) return false;
  const names = childrenOf(set, DAV, 'privilege').flatMap((entry) => entry.children.filter((child) => child.ns === DAV).map((child) => child.name));
  return names.length > 0 && !names.some((name) => name === 'all' || name === 'write' || name === 'write-content' || name === 'bind');
}

/** A name is one line of text, and nothing in it is unseen or turns the writing round: the owner chooses by it. */
function plainName(text: string | undefined, href: string): string {
  const line = (from: string): string => clip(withoutHidden(from.slice(0, 2000)).replace(/\s+/g, ' ').trim(), 200);
  const last = new URL(href).pathname.split('/').filter((part) => part !== '').at(-1) ?? '';
  let named = last;
  try {
    named = decodeURIComponent(last);
  } catch {
    // Shown as it stands in the address.
  }
  return line(text ?? '') || line(named) || 'Without a name';
}

/** An address from an answer, made whole. Whether the app may go there is the client's to say. */
function whole(href: string, base: string): string {
  try {
    return new URL(href, base).href;
  } catch {
    throw new MailConnectorError('protocol', 'The server named an address that is not one.');
  }
}

export async function discover(client: DavClient, kind: Kind, signal: AbortSignal): Promise<DavFound[]> {
  const spec = SPEC[kind];
  const look = (url: string, depth: '0' | '1'): Promise<{ resources: DavResource[]; url: string }> => client.multistatus({ method: 'PROPFIND', url, depth, body: LOOK }, signal);
  const found = new Map<string, DavFound>();
  const take = (resource: DavResource, base: string): void => {
    const href = hrefWithin(client, base, resource.href);
    if (href === null || found.size >= MAX_DAV_COLLECTIONS || !isCollection(resource, kind)) return;
    // Everything in it is found by adding a name to its address, so the address ends the way a folder's does.
    const folder = href.endsWith('/') ? href : `${href}/`;
    found.set(folder, { href: folder, name: plainName(propOf(resource, DAV, 'displayname')?.text, folder), ...(isReadOnly(resource) ? { readOnly: true } : {}), chosen: false });
  };
  const hrefsIn = (resource: DavResource | undefined, ns: string, name: string): string[] => childrenOf(propOf(resource, ns, name), DAV, 'href').map((entry) => entry.text.trim()).filter((text) => text !== '');

  /** What one answer leads to: the collections themselves, or the place they are in. Null when it leads nowhere. */
  const follow = async (at: { resources: DavResource[]; url: string }): Promise<true | null> => {
    const here = at.resources[0];
    if (here === undefined) return null;
    if (isCollection(here, kind)) {
      take(here, at.url);
      return found.size > 0 ? true : null;
    }
    let homes = hrefsIn(here, spec.ns, spec.home).map((href) => ({ href, base: at.url }));
    if (homes.length === 0) {
      const principal = hrefsIn(here, DAV, 'current-user-principal')[0] ?? hrefsIn(here, DAV, 'principal-URL')[0];
      if (principal === undefined) return null;
      const who = await look(whole(principal, at.url), '0');
      homes = hrefsIn(who.resources[0], spec.ns, spec.home).map((href) => ({ href, base: who.url }));
    }
    if (homes.length === 0) return null;
    for (const home of homes.slice(0, MAX_HOMES)) {
      const listed = await look(whole(home.href, home.base), '1');
      for (const resource of listed.resources) take(resource, listed.url);
    }
    return true;
  };

  // The address as typed, then the place the standard reserves for finding the service, then where Nextcloud and its
  // relatives keep it. The first that leads somewhere wins. A refused sign-in or a server that points elsewhere is an
  // answer of its own and ends the search; "nothing here" does not.
  const typed = client.address.endsWith('/') ? client.address : `${client.address}/`;
  let last: unknown = null;
  for (const start of [client.address, new URL(spec.wellKnown, client.address).href, new URL('remote.php/dav/', typed).href]) {
    try {
      if ((await follow(await look(start, '0'))) === true) return [...found.values()];
    } catch (err) {
      if (!(err instanceof MailConnectorError) || err instanceof DavElsewhereError || (err.kind !== 'not-found' && err.kind !== 'protocol' && err.kind !== 'auth')) throw err;
      last ??= err;
    }
  }
  if (last instanceof MailConnectorError && last.kind === 'auth') throw last;
  throw new MailConnectorError('not-found', `The address answered, but there is no ${spec.one} service there.`);
}

/** One of the two addresses, checked. Every outcome is a sentence for the owner. */
async function checkOne(kind: Kind, options: DavClientOptions, signal: AbortSignal): Promise<DavCheckPart> {
  const spec = SPEC[kind];
  const host = davUrl(options.address)?.host ?? 'the server';
  try {
    const found = await discover(createDavClient(options), kind, signal);
    if (found.length === 0) return { ok: false, message: `The sign-in at ${host} worked, but there are no ${spec.many} in this account.`, found };
    return { ok: true, message: `The sign-in at ${host} worked. ${String(found.length)} ${found.length === 1 ? spec.one : spec.many} found.`, found };
  } catch (err) {
    if (err instanceof DavElsewhereError) return { ok: false, message: `${host} pointed to another address (${err.host}). The password goes only to the address you entered, so nothing was sent there. If ${err.host} is right, enter it as the address.`, found: [] };
    const why = err instanceof MailConnectorError ? err.message : 'Something went wrong inside the app.';
    const more = err instanceof MailConnectorError && err.kind === 'needs-sign-in' ? ' Many providers want an app password here, not the normal one, and the whole email address as the user name.' : '';
    return { ok: false, message: `${host}: ${why}${more}`, found: [] };
  }
}

export interface DavCheckInput {
  username: string;
  calendar?: { url: string; handle: string };
  contacts?: { url: string; handle: string };
}

/** The "Check" button: both addresses with the sign-in given, side by side. Never rejects. */
export async function checkDav(input: DavCheckInput, deps: Pick<DavClientOptions, 'fetch' | 'fetchOptions' | 'timeoutMs'>, signal: AbortSignal): Promise<DavCheckResult> {
  const side = (kind: Kind, at: { url: string; handle: string } | undefined): Promise<DavCheckPart | undefined> =>
    at === undefined ? Promise.resolve(undefined) : checkOne(kind, { ...deps, address: at.url, username: input.username, password: at.handle }, signal);
  const [calendars, contacts] = await Promise.all([side('calendar', input.calendar), side('contacts', input.contacts)]);
  const ok = calendars?.ok === true || contacts?.ok === true;
  return {
    ok,
    message: ok ? 'Choose below what your bots may be allowed to use.' : 'Nothing to choose from yet. Nothing was changed.',
    ...(calendars !== undefined ? { calendars } : {}),
    ...(contacts !== undefined ? { contacts } : {}),
  };
}
