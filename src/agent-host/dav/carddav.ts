import type { DavCollection } from '../../shared/dav';
import { MailConnectorError } from '../mail/types';
import { forOwner } from './caldav';
import { CARDDAV, DavElsewhereError, DavTooMuchError, propOf } from './client';
import type { DavClient } from './client';
import { digitsOf, matches, readContacts } from './vcard';
import type { Contact } from './vcard';
import { escapeXml } from './xml';

/**
 * The address books of a password mailbox, over the open standard CardDAV
 * (RFC 6352). Reading only: there is no code here that could add or change
 * a contact, and the main process lets no such request through either.
 *
 * NOT TESTED AGAINST A REAL SERVER: exercised against a stand-in only.
 */

export interface FoundContact extends Contact {
  /** The address book's own name, where more than one is in use. */
  book?: string;
}

export interface ContactSearch {
  contacts: FoundContact[];
  /** There may be more that fit than were returned. */
  more: boolean;
  /** An address book was too big to be looked through; only the server's own search was used there. */
  partly: boolean;
}

/** So many answers of a server are looked at for one question. */
const MAX_CARDS = 20_000;
const FIELDS = ['VERSION', 'UID', 'KIND', 'X-ADDRESSBOOKSERVER-KIND', 'FN', 'N', 'ORG', 'EMAIL', 'TEL'];

const question = (filter: string): string =>
  `<?xml version="1.0" encoding="utf-8"?>\n<a:addressbook-query xmlns:d="DAV:" xmlns:a="${CARDDAV}"><d:prop><a:address-data>${FIELDS.map((name) => `<a:prop name="${name}"/>`).join('')}</a:address-data></d:prop>${filter}</a:addressbook-query>`;

/** Every contact has a name to be shown by, so this is all of them. */
const ALL = question('<a:filter><a:prop-filter name="FN"/></a:filter>');

const mentioning = (word: string): string =>
  question(
    `<a:filter test="anyof">${['FN', 'ORG', 'EMAIL', 'NICKNAME'].map((name) => `<a:prop-filter name="${name}"><a:text-match collation="i;unicode-casemap" match-type="contains">${escapeXml(word)}</a:text-match></a:prop-filter>`).join('')}</a:filter>`,
  );

export async function searchContacts(client: DavClient, books: readonly DavCollection[], query: string, limit: number, signal: AbortSignal): Promise<ContactSearch> {
  let partly = false;
  let cut = false;

  const ask = async (book: DavCollection, body: string): Promise<Contact[]> => {
    const { resources } = await client.multistatus({ method: 'REPORT', url: book.href, depth: '1', body }, signal);
    const out: Contact[] = [];
    for (const resource of resources) {
      // A server that gives only a part says so with this status on the address book itself.
      if (resource.status === 507) cut = true;
      const text = propOf(resource, CARDDAV, 'address-data')?.text;
      if (text === undefined) continue;
      if (out.length >= MAX_CARDS) {
        cut = true;
        break;
      }
      out.push(...readContacts(text));
    }
    // Whatever the server took the question to mean, only what fits it is passed on.
    return out.filter((contact) => matches(contact, query));
  };

  const search = async (book: DavCollection): Promise<Contact[]> => {
    // Servers compare letters in their own ways and a phone number only as it was typed. So their search is asked first
    // because it is short, and where it finds nothing, or cannot be asked, the whole address book is looked through here.
    const word = query.split(/\s+/).reduce((longest, entry) => (entry.length > longest.length ? entry : longest), '');
    let searched = false;
    if (digitsOf(query) === null) {
      try {
        const found = await ask(book, mentioning(word));
        if (found.length > 0) return found;
        searched = true;
      } catch (err) {
        const refused = err instanceof MailConnectorError && !(err instanceof DavElsewhereError) && (err.kind === 'protocol' || err.kind === 'auth' || err.kind === 'unavailable');
        if (!refused) throw err;
      }
    }
    try {
      return await ask(book, ALL);
    } catch (err) {
      if (err instanceof DavTooMuchError) {
        if (!searched) throw new MailConnectorError('protocol', 'The address book is bigger than the app reads at once. Try a name or a longer part of one.');
        partly = true;
        return [];
      }
      throw err;
    }
  };

  const found: FoundContact[] = [];
  try {
    for (const book of books) for (const contact of await search(book)) found.push({ ...contact, ...(books.length > 1 && book.name !== '' ? { book: book.name } : {}) });
  } catch (err) {
    throw forOwner(err);
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return { contacts: found.slice(0, limit), more: cut || found.length > limit, partly };
}
