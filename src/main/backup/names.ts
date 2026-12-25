import { BackupError } from './format';
import { LOOKED_FOR } from './table';

/**
 * Which names a file in a backup may have. A backup is read on another PC,
 * perhaps with another system, and may have been made by somebody else, so a
 * name is refused unless it is a plain relative path everywhere: no way up,
 * no start at a root or a drive, nothing Windows reads as a device or a
 * second stream of a file, nothing it would silently change (a dot or a blank
 * at the end), and no two names that are one file on a system that does not
 * tell capital letters from small ones.
 *
 * For the same reason names are exact. What the app looks for by its name
 * (table.ts) is picked out of a backup to be checked, and `Manifest.json`
 * would be passed on unchecked and then be opened for `manifest.json`.
 */

const MAX_NAME = 1000;
const MAX_PART = 240;
const MAX_DEPTH = 40;

/** Device names of Windows, with or without an ending. The superscript digits count there as digits. */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\.|$)/i;
/** Control characters, both slashes the wrong way round, and what Windows does not allow in a name (`:` opens a second stream). */
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\\:*?"<>|\ufffd]/;

/** True for a relative name with forward slashes that means the same plain file on every system. */
export function isPlainName(name: string): boolean {
  if (name === '' || name.length > MAX_NAME || FORBIDDEN.test(name)) return false;
  // Half a character pair cannot be written out and read back as the same name.
  if (/\p{Cs}/u.test(name)) return false;
  const parts = name.split('/');
  if (parts.length > MAX_DEPTH) return false;
  return parts.every((part) => part !== '' && part !== '.' && part !== '..' && part.length <= MAX_PART && Buffer.byteLength(part, 'utf8') <= 255 && !/[. ]$/.test(part) && !DEVICE.test(part));
}

/** Characters a disk of a Mac can take as not being there. */
const PASSED_OVER = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/** Two parts of a name that come out alike may be one name somewhere. What Windows drops at the end, or takes as a second stream, is in no plain name. */
const fold = (part: string): string => part.normalize('NFC').replace(PASSED_OVER, '').toUpperCase().toLowerCase().normalize('NFC');
const keyOf = (name: string): string => name.split('/').map(fold).join('/');

const KNOWN = LOOKED_FOR.map((path) => path.split('/').map((part) => ({ part, key: fold(part) })));
/** What the app itself calls a skill, a package, a bot, and the number of a bot's folder. */
const GIVEN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The name as the app would write it where it is one the app looks for, as far down as it is. Any other stays as it is. */
export function spelled(name: string): string {
  const parts = name.split('/');
  for (const known of KNOWN) {
    for (const [at, { part, key }] of known.entries()) {
      const here = parts[at];
      if (here === undefined) break;
      const folded = fold(here);
      if (part === '*' ? !GIVEN.test(folded) : folded !== key) break;
      parts[at] = part === '*' ? folded : part;
    }
  }
  return parts.join('/');
}

/** How many characters of names are kept in mind. A backup can hold any number of folders in folders, and each is one to remember. */
const MAX_KEPT = 256 * 1024 * 1024;

/**
 * What every entry of a backup goes through, when it is written and when it is read. Remembers the names used so far
 * and refuses one that collides, also with a folder on the way to another.
 */
export class NameBook {
  private left: number;

  constructor(room = MAX_KEPT) {
    this.left = room;
  }

  private readonly files = new Set<string>();
  private readonly folders = new Set<string>();

  /** False when the name is not plain, not written as the app writes it, there already, or would be a file and a folder at once. */
  add(name: string): boolean {
    if (!isPlainName(name) || spelled(name) !== name) return false;
    const key = keyOf(name);
    if (this.files.has(key) || this.folders.has(key)) return false;
    const parts = key.split('/');
    const above: string[] = [];
    for (let i = 1; i < parts.length; i += 1) above.push(parts.slice(0, i).join('/'));
    if (above.some((folder) => this.files.has(folder))) return false;
    for (const folder of above) this.keep(this.folders, folder);
    this.keep(this.files, key);
    return true;
  }

  private keep(names: Set<string>, key: string): void {
    if (names.has(key)) return;
    this.left -= key.length;
    if (this.left < 0) throw new BackupError('too-large');
    names.add(key);
  }

  /** The file under this name was taken back (it changed while it was read) and will come once more. */
  forget(name: string): void {
    const key = keyOf(name);
    if (this.files.delete(key)) this.left += key.length;
  }
}
