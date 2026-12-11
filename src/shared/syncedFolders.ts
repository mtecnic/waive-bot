/**
 * Whether a folder lies inside one that a sync program keeps copying to the
 * internet: OneDrive, Dropbox, Google Drive or iCloud Drive. Decided from
 * the path alone (the names these programs give their folders), plus, for
 * OneDrive on Windows, the folders the system itself names in its
 * environment. Nothing is looked up on disk and nothing here loads Node, so
 * the page and the main process answer the same way.
 *
 * Why it matters: a bot writes many small files quickly and replaces them in
 * place. A sync program opens each one as it changes, which on Windows makes
 * the next write fail for a moment ("the file is in use"), and when the same
 * folder is synced to another computer it produces "conflicted copy" files
 * next to the bot's own. The app waits such moments out (shared/fsRetry.ts),
 * but a bot's own commands do not.
 *
 * NOT VERIFIED against real installs of these programs: the names are the
 * ones each maker documents.
 */
export type SyncService = 'OneDrive' | 'Dropbox' | 'Google Drive' | 'iCloud Drive';

/** The parts of a path, whichever separator it is written with. */
function parts(path: string): string[] {
  return path.split(/[\\/]+/).filter((part) => part !== '');
}

/**
 * The names each program gives its folder, as one part of a path.
 * OneDrive: `OneDrive`, `OneDrive - Company` (work accounts), `OneDrive-Personal` (macOS, under CloudStorage).
 * Dropbox: `Dropbox`, `Dropbox (Company)`, `Dropbox-Company`.
 * Google Drive: `Google Drive`, `GoogleDrive-name@…` (macOS), `My Drive` under a drive letter of its own is
 * not recognisable from the path and is left out.
 * iCloud Drive: `iCloudDrive` (Windows), `Mobile Documents` and `com~apple~CloudDocs` (macOS).
 */
const SEGMENTS: readonly [SyncService, RegExp][] = [
  ['OneDrive', /^onedrive(?:$|[ -])/i],
  ['Dropbox', /^dropbox(?:$|[ -])/i],
  ['Google Drive', /^google ?drive(?:$|[ -])/i],
  ['iCloud Drive', /^(?:icloud ?drive|mobile documents|com~apple~clouddocs)$/i],
];

/** Whether `child` is `parent` or below it, comparing part by part without case (Windows paths and macOS names). */
function isUnder(child: string, parent: string): boolean {
  const a = parts(child);
  const b = parts(parent);
  if (b.length === 0 || a.length < b.length) return false;
  return b.every((part, i) => part.toLowerCase() === (a[i] ?? '').toLowerCase());
}

/** The variables Windows sets to the folder(s) OneDrive syncs: the personal one, and a work or school one. */
export const ONEDRIVE_ENV_NAMES: readonly string[] = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'];

function envValue(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (value !== undefined && key.toUpperCase() === upper) return value;
  return undefined;
}

/**
 * The sync program whose folder `path` lies in, or null. `env` is only read for the OneDrive variables, and
 * only matters where OneDrive's folder was given a name of the owner's own.
 */
export function syncServiceOf(path: string, env: Readonly<Record<string, string | undefined>> = {}): SyncService | null {
  if (path === '') return null;
  for (const name of ONEDRIVE_ENV_NAMES) {
    const root = envValue(env, name);
    if (root !== undefined && root.trim() !== '' && isUnder(path, root)) return 'OneDrive';
  }
  for (const part of parts(path)) {
    for (const [service, pattern] of SEGMENTS) if (pattern.test(part)) return service;
  }
  return null;
}

/** Whether the Documents folder itself has been moved into OneDrive ("known folder move"), which many Windows PCs do at set-up. */
export function isOneDriveDocuments(documentsDir: string, env: Readonly<Record<string, string | undefined>> = {}): boolean {
  return syncServiceOf(documentsDir, env) === 'OneDrive';
}

/** What the bot page is told about one bot's folder. */
export interface BotFolderInfo {
  /** The folder the bot works in: the one chosen for it, or its default. Null when it could not be worked out. */
  path: string | null;
  /** The sync program that folder lies in, or null. */
  synced: SyncService | null;
}
