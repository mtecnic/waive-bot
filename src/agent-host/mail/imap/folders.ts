/**
 * Folder names. IMAP writes names outside ASCII in "modified UTF-7"
 * (RFC 3501 section 5.1.3); a name received from the server is always sent
 * back exactly as it came, and only decoded to be shown or compared.
 */

import type { MailFolderInfo } from '../../../shared/mail';

export function decodeMailboxName(wire: string): string {
  return wire.replace(/&([^-]*)-/g, (whole: string, b64: string) => {
    if (b64 === '') return '&';
    const bytes = Buffer.from(b64.replace(/,/g, '/'), 'base64');
    if (bytes.length < 2) return whole;
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
    return out;
  });
}

export function encodeMailboxName(name: string): string {
  let out = '';
  let run = '';
  const flush = (): void => {
    if (run === '') return;
    const bytes = Buffer.alloc(run.length * 2);
    for (let i = 0; i < run.length; i += 1) bytes.writeUInt16BE(run.charCodeAt(i), i * 2);
    out += `&${bytes.toString('base64').replace(/\//g, ',').replace(/=+$/, '')}-`;
    run = '';
  };
  for (const unit of name.split('')) {
    const code = unit.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += unit === '&' ? '&-' : unit;
    } else {
      run += unit;
    }
  }
  flush();
  return out;
}

export type FolderRole = 'drafts' | 'sent' | 'trash' | 'junk' | 'archive';

export interface ImapFolder {
  /** The name exactly as the server wrote it; this is what commands are sent with. */
  name: string;
  /** The name decoded for people. */
  display: string;
  delimiter: string | null;
  /** Lower case, with their backslash: "\\sent", "\\noselect". */
  attributes: string[];
}

const ROLE_ATTRIBUTE: Record<FolderRole, string> = { drafts: '\\drafts', sent: '\\sent', trash: '\\trash', junk: '\\junk', archive: '\\archive' };

/**
 * What servers without SPECIAL-USE (RFC 6154) usually call these folders,
 * most likely first. Compared with the last part of the folder's name,
 * ignoring case. These are guesses; a server may name its folders anything.
 */
const ROLE_NAMES: Record<FolderRole, readonly string[]> = {
  drafts: ['drafts', 'draft', 'entwürfe', 'brouillons', 'borradores'],
  sent: ['sent', 'sent items', 'sent messages', 'sent mail', 'gesendet', 'gesendete elemente'],
  trash: ['trash', 'deleted items', 'deleted messages', 'bin', 'deleted', 'papierkorb'],
  junk: ['junk', 'spam', 'junk e-mail', 'junk email', 'bulk mail', 'bulk'],
  archive: ['archive', 'archives', 'archiv', 'all mail'],
};

function leafOf(folder: ImapFolder): string {
  const text = folder.display;
  if (folder.delimiter === null || folder.delimiter === '') return text.toLowerCase();
  const at = text.lastIndexOf(folder.delimiter);
  return (at === -1 ? text : text.slice(at + folder.delimiter.length)).toLowerCase();
}

export function selectable(folder: ImapFolder): boolean {
  return !folder.attributes.includes('\\noselect') && !folder.attributes.includes('\\nonexistent');
}

/** Finds Drafts, Sent, Trash, Junk and Archive: by the server's own marking where it gives one, else by name. */
export function findSpecialFolders(folders: readonly ImapFolder[]): Partial<Record<FolderRole, ImapFolder>> {
  const usable = folders.filter(selectable);
  const found: Partial<Record<FolderRole, ImapFolder>> = {};
  for (const role of Object.keys(ROLE_ATTRIBUTE) as FolderRole[]) {
    const marked = usable.find((folder) => folder.attributes.includes(ROLE_ATTRIBUTE[role]));
    if (marked !== undefined) {
      found[role] = marked;
      continue;
    }
    for (const name of ROLE_NAMES[role]) {
      // A folder the server marked as something else is not a candidate for this role.
      const byName = usable.find((folder) => leafOf(folder) === name && !Object.values(ROLE_ATTRIBUTE).some((attr) => folder.attributes.includes(attr)));
      if (byName !== undefined) {
        found[role] = byName;
        break;
      }
    }
  }
  return found;
}

/** The inbox has one name, in any letter case; a message stored without a folder is in it too. */
export function isInboxName(name: string | undefined | null): boolean {
  return name === undefined || name === null || name.toUpperCase() === 'INBOX';
}

/**
 * The folder a name means, among those the server listed. The owner's settings, a search and a stored
 * message all name a folder as people read it (decoded); the server's own spelling is accepted as well.
 */
export function folderNamed(folders: readonly ImapFolder[], name: string): ImapFolder | undefined {
  return folders.find((folder) => folder.display === name) ?? folders.find((folder) => folder.name === name);
}

/**
 * The server's folders for the owner to choose from: named as people read them, each with what it is for
 * where that is known, the inbox first and the rest in alphabetical order. A folder that only holds other
 * folders is listed as not selectable.
 */
export function folderInfos(folders: readonly ImapFolder[]): MailFolderInfo[] {
  const roles = findSpecialFolders(folders);
  const roleOf = new Map<string, FolderRole>();
  for (const role of Object.keys(roles) as FolderRole[]) {
    const folder = roles[role];
    if (folder !== undefined) roleOf.set(folder.name, role);
  }
  const seen = new Set<string>();
  const out: MailFolderInfo[] = [];
  for (const folder of folders) {
    const inbox = isInboxName(folder.name);
    const name = inbox ? 'INBOX' : folder.display;
    if (name === '' || name.length > 255 || seen.has(name)) continue;
    seen.add(name);
    // "Everything" is said by the server's own marking only; a folder so marked is not also called the archive.
    const special: MailFolderInfo['special'] = inbox ? 'inbox' : folder.attributes.includes('\\all') ? 'all' : roleOf.get(folder.name);
    out.push({ name, ...(special !== undefined ? { special } : {}), selectable: selectable(folder) });
  }
  return out.sort((a, b) => (a.special === 'inbox' ? -1 : b.special === 'inbox' ? 1 : a.name.localeCompare(b.name)));
}
