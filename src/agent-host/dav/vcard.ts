import { EmailAddress } from '../../shared/mail';
import { plainText, readLines, splitText } from './lines';
import type { TextLine } from './lines';

/**
 * Contacts as address books keep them (vCard 3 and 4, RFC 2426 and RFC
 * 6350). Only the name, the organisation, email addresses and phone numbers
 * are taken; pictures, notes, birthdays, postal addresses and everything
 * else stay behind. An address or a number that does not look like one is
 * left out, so the only free text in a contact is its name and organisation.
 */

export interface Contact {
  name: string;
  organisation?: string;
  emails: { address: string; kind?: string }[];
  phones: { number: string; kind?: string }[];
}

/** Of one contact. Somebody with more than this is a directory. */
export const MAX_PER_CONTACT = 5;

const KINDS: Readonly<Record<string, string>> = { home: 'home', work: 'work', cell: 'mobile', mobile: 'mobile', iphone: 'mobile', fax: 'fax' };

function kindOf(line: TextLine): string | undefined {
  const types = (line.params.get('TYPE') ?? []).flatMap((value) => value.split(',')).map((value) => value.trim().toLowerCase());
  // "work" and "fax" together is a fax, "home" and "cell" together is a mobile phone.
  for (const wanted of ['fax', 'cell', 'mobile', 'iphone', 'work', 'home']) if (types.includes(wanted)) return KINDS[wanted];
  return undefined;
}

// eslint-disable-next-line no-control-regex -- a name is one line of text, and nothing in it turns the writing around
const oneLine = (text: string, max: number): string => text.replace(/[\u0000-\u001f\u007f\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function numberOf(value: string): string | null {
  // Version 4 writes a number as an address of its own: "tel:+49-30-1234;ext=12".
  const uri = /^tel:([^;]*)(?:;.*?\bext=([0-9]{1,8}))?/i.exec(value.trim());
  const text = uri === null ? oneLine(plainText(value), 60) : `${uri[1] ?? ''}${uri[2] !== undefined ? ` ext. ${uri[2]}` : ''}`;
  return /^(?=(?:.*\d){2})[+0-9][0-9 ()./*#-]{1,38}(?: ext\. \d{1,8})?$|^\([0-9][0-9 ()./*#-]{1,38}$/.test(text) ? text : null;
}

/** Every person or company in a file. Groups are left out: they are lists of others. */
export function readContacts(text: string): Contact[] {
  const lines = readLines(text);
  if (lines === null) return [];
  const out: Contact[] = [];
  let card: TextLine[] | null = null;
  for (const line of lines) {
    if (line.name === 'BEGIN' && line.value.trim().toUpperCase() === 'VCARD') card = [];
    else if (line.name === 'END' && line.value.trim().toUpperCase() === 'VCARD') {
      const contact = card === null ? null : contactOf(card);
      if (contact !== null) out.push(contact);
      card = null;
    } else card?.push(line);
  }
  return out;
}

function contactOf(lines: readonly TextLine[]): Contact | null {
  if (lines.some((line) => (line.name === 'KIND' || line.name === 'X-ADDRESSBOOKSERVER-KIND') && line.value.trim().toLowerCase() === 'group')) return null;
  const first = (name: string): string | undefined => lines.find((line) => line.name === name && line.value.trim() !== '')?.value;
  const parts = splitText(first('N') ?? '', ';').map((part) => oneLine(splitText(part, ',').map(plainText).join(' '), 100));
  // Family; given; further; before ("Dr."); after ("Jr.").
  const built = [parts[3], parts[1], parts[2], parts[0], parts[4]].filter((part) => part !== undefined && part !== '').join(' ');
  const organisation = oneLine(
    splitText(first('ORG') ?? '', ';')
      .map(plainText)
      .filter((part) => part.trim() !== '')
      .join(', '),
    200,
  );
  const emails: Contact['emails'] = [];
  const phones: Contact['phones'] = [];
  for (const line of lines) {
    const kind = kindOf(line);
    if (line.name === 'EMAIL' && emails.length < MAX_PER_CONTACT) {
      const address = EmailAddress.safeParse(plainText(line.value).trim().replace(/^mailto:/i, ''));
      if (address.success && !emails.some((entry) => entry.address === address.data)) emails.push({ address: address.data, ...(kind !== undefined ? { kind } : {}) });
    }
    if (line.name === 'TEL' && phones.length < MAX_PER_CONTACT) {
      const number = numberOf(line.value);
      if (number !== null && !phones.some((entry) => entry.number === number)) phones.push({ number, ...(kind !== undefined ? { kind } : {}) });
    }
  }
  const name = oneLine(plainText(first('FN') ?? ''), 200) || oneLine(built, 200) || organisation || emails[0]?.address || '';
  if (name === '') return null;
  return { name, ...(organisation !== '' && organisation !== name ? { organisation } : {}), emails, phones };
}

/** Letters without their accents and in lower case, so that "Muller" finds "Müller" and "Jose" finds "José". */
export const folded = (text: string): string =>
  text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ø/g, 'o')
    .replace(/ł/g, 'l');

/** The digits of what looks like a phone number, without what stands in front of it at home ("0", "00"); otherwise null. */
export function digitsOf(text: string): string | null {
  if (!/^[+0-9 ()./*#-]+$/.test(text.trim())) return null;
  const digits = text.replace(/\D/g, '').replace(/^0+/, '');
  return digits.length >= 4 ? digits : null;
}

/** Whether every word is somewhere in the contact, or the number is one of its numbers in whichever form. */
export function matches(contact: Contact, query: string): boolean {
  const wanted = digitsOf(query);
  if (wanted !== null) {
    const has = contact.phones.some((phone) => {
      const own = phone.number.replace(/ ext\..*$/, '').replace(/\D/g, '').replace(/^0+/, '');
      return own.includes(wanted) || (own.length >= 7 && wanted.endsWith(own));
    });
    if (has) return true;
  }
  const all = folded([contact.name, contact.organisation ?? '', ...contact.emails.map((entry) => entry.address), ...contact.phones.map((entry) => entry.number)].join('\n'));
  return folded(query)
    .split(/\s+/)
    .filter((word) => word !== '')
    .every((word) => all.includes(word));
}
