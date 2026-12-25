/**
 * Which names a file in a backup may have. A backup is read on another PC,
 * perhaps with another system, and may have been made by somebody else, so a
 * name is refused unless it is a plain relative path everywhere: no way up,
 * no start at a root or a drive, nothing Windows reads as a device or a
 * second stream of a file, nothing it would silently change (a dot or a blank
 * at the end), and no two names that are one file on a system that does not
 * tell capital letters from small ones.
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

/** Two names with the same key may be one file somewhere. */
function keyOf(name: string): string {
  return name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

/** Remembers the names used so far and refuses one that collides, also with a folder on the way to another. */
export class NameBook {
  private readonly files = new Set<string>();
  private readonly folders = new Set<string>();

  /** False when the name is not plain, is there already, or would be a file and a folder at once. */
  add(name: string): boolean {
    if (!isPlainName(name)) return false;
    const key = keyOf(name);
    if (this.files.has(key) || this.folders.has(key)) return false;
    const parts = key.split('/');
    const above: string[] = [];
    for (let i = 1; i < parts.length; i += 1) above.push(parts.slice(0, i).join('/'));
    if (above.some((folder) => this.files.has(folder))) return false;
    for (const folder of above) this.folders.add(folder);
    this.files.add(key);
    return true;
  }

  /** The file under this name was taken back (it changed while it was read) and will come once more. */
  forget(name: string): void {
    this.files.delete(keyOf(name));
  }
}
