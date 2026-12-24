import type { DavCollection } from '../../shared/dav';
import { MailConnectorError } from '../mail/types';
import { forOwner } from './caldav';
import { CARDDAV, DavElsewhereError, DavTooMuchError, propOf } from './client';
import type { DavClient } from './client';
import { digitsOf, isGroup, matches, readContacts } from './vcard';
import type { Contact } from './vcard';
import { Question, TooMuchWorkError } from './work';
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
  /** So many files in the address books could not be read, or take more to work out than they should. The rest was searched. */
  leftOut: number;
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

export async function searchContacts(client: DavClient, books: readonly DavCollection[], query: string, limit: number, signal: AbortSignal, clock?: () => number): Promise<ContactSearch> {
  let partly = false;
  let cut = false;
  let leftOut = 0;
  const work = new Question(clock);

  const ask = async (book: DavCollection, body: string): Promise<{ fit: Contact[]; left: number }> => {
    const { resources } = await client.multistatus({ method: 'REPORT', url: book.href, depth: '1', body }, signal);
    // Whatever the server took the question to mean, only what fits it is passed on.
    const fit: Contact[] = [];
    let looked = 0;
    let left = 0;
    for (const resource of resources) {
      // A server that gives only a part says so with this status on the address book itself.
      if (resource.status === 507) cut = true;
      const text = propOf(resource, CARDDAV, 'address-data')?.text;
      if (text === undefined) continue;
      if (looked >= MAX_CARDS) {
        cut = true;
        break;
      }
      await work.pause(signal, () => new MailConnectorError('unavailable', 'The request was stopped.'));
      try {
        const allowance = work.entry();
        const contacts = readContacts(text, allowance);
        if (contacts.length === 0 && !isGroup(text)) left += 1;
        for (const contact of contacts) {
          looked += 1;
          // Comparing a contact with what is looked for takes the letters of both apart.
          allowance.step(200);
          if (matches(contact, query)) fit.push(contact);
        }
      } catch (err) {
        if (!(err instanceof TooMuchWorkError)) throw err;
        left += 1;
      }
    }
    return { fit, left };
  };

  const search = async (book: DavCollection): Promise<Contact[]> => {
    // Servers compare letters in their own ways and a phone number only as it was typed. So their search is asked first
    // because it is short, and where it finds nothing, or cannot be asked, the whole address book is looked through here.
    const word = query.split(/\s+/).reduce((longest, entry) => (entry.length > longest.length ? entry : longest), '');
    let searched = false;
    if (digitsOf(query) === null) {
      try {
        const { fit, left } = await ask(book, mentioning(word));
        if (fit.length > 0) {
          leftOut += left;
          return fit;
        }
        searched = true;
      } catch (err) {
        const refused = err instanceof MailConnectorError && !(err instanceof DavElsewhereError) && (err.kind === 'protocol' || err.kind === 'auth' || err.kind === 'unavailable');
        if (!refused) throw err;
      }
    }
    try {
      const { fit, left } = await ask(book, ALL);
      leftOut += left;
      return fit;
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
  return { contacts: found.slice(0, limit), more: cut || found.length > limit, partly, leftOut };
}
