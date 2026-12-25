/**
 * Every entry of the app's data folder, in one table: whether it is in a
 * backup, what a restore does with the one this PC has, and why. A folder the
 * app starts to use and this table does not name fails a test
 * (test/unit/backup/table.test.ts), so somebody has to decide.
 *
 * The table is also what a backup is read by: a file whose name no row allows
 * is refused, whoever made the backup.
 */

/**
 * 'replace': what this PC has goes to the folder kept from before, and what the backup has takes its place.
 * 'clear': the same, and nothing takes its place. 'keep': it belongs to this PC and stays as it is.
 */
export type OnRestore = 'replace' | 'clear' | 'keep';

/** How a file is read for a backup. 'lines': only up to its last complete line. 'sqlite': through the database's own copy. */
export type HowRead = 'copy' | 'lines' | 'sqlite';

export interface TablePart {
  /** Matched against the path below the entry, with forward slashes. */
  file: RegExp;
  how: HowRead;
}

export interface TableRow {
  /** The name in the data folder. */
  name: string;
  /** Further names that are the same kind of thing. */
  like?: RegExp;
  /** What of it is in a backup. Empty: nothing. */
  parts: readonly TablePart[];
  restore: OnRestore;
  why: string;
}

const SESSION = '[a-zA-Z0-9_-]{1,64}';
/** A folder of files other people made, taken whole. Drafts the app writes beside a file for a moment are not files yet. */
const WHOLE: readonly TablePart[] = [{ file: /^(?!(?:.*\/)?\.(?:incoming|applying)-)(?!.*\.tmp$).+$/, how: 'copy' }];

const inside = (...parts: TablePart[]): readonly TablePart[] => parts;
const NOT: readonly TablePart[] = [];

export const DATA_TABLE: readonly TableRow[] = [
  // ----- In the backup -----
  { name: 'settings.json', parts: inside({ file: /^$/, how: 'copy' }), restore: 'replace', why: 'What the owner set up. Left out of it: every tick that lets something run without asking. What a restore switches off or takes back is in switches.ts.' },
  { name: 'vault.json', parts: NOT, restore: 'replace', why: 'Tied to the PC it was written on. The keys and passwords in it travel one by one, inside the locked file only, and are locked again by the PC they come to.' },
  {
    name: 'sessions',
    parts: inside(
      // The notes beside a transcript are read before the transcript, which only grows: so it is never behind them.
      { file: new RegExp(`^${SESSION}\\.(?:state|marks|meta)\\.json$`), how: 'copy' },
      { file: new RegExp(`^${SESSION}\\.jsonl$`), how: 'lines' },
    ),
    restore: 'replace',
    why: 'The conversations. A level chosen for one conversation that let anything through becomes "ask": it was a permission for that moment.',
  },
  {
    name: 'memory',
    parts: inside({ file: /^(?:proposals\.json|[a-z0-9-]{1,64}\/(?:MEMORY|USER|SOUL)\.md|[a-z0-9-]{1,64}\/daily\/\d{4}-\d{2}-\d{2}\.md)$/, how: 'copy' }),
    restore: 'replace',
    why: 'What the bots remember. The search index is made again from it.',
  },
  { name: 'scheduler', parts: inside({ file: /^scheduler\.sqlite$/, how: 'sqlite' }), restore: 'replace', why: 'Scheduled tasks, reminders and their history. The people whose mail could do more in a task are named again after a restore.' },
  { name: 'mail', parts: inside({ file: /^outbox\.sqlite$/, how: 'sqlite' }), restore: 'replace', why: 'Drafts and what was sent. The copy of the mailboxes is fetched again from the mail service.' },
  { name: 'usage', parts: inside({ file: /^usage-\d{4}-\d{2}\.jsonl$/, how: 'lines' }), restore: 'replace', why: 'What the models used, which the spending limits count from.' },
  { name: 'goals', parts: inside({ file: /^goals\.json$/, how: 'copy' }), restore: 'replace', why: 'Goals and how far they got. One that was running is shown as interrupted.' },
  { name: 'flows', parts: inside({ file: /^runs\/[a-z0-9]{8,32}\.json$/, how: 'copy' }), restore: 'replace', why: 'Workflow runs and how far they got.' },
  { name: 'fleet', parts: inside({ file: /^(?:tasks\.json|reports\/[a-zA-Z0-9_-]{1,96}\.md)$/, how: 'copy' }), restore: 'replace', why: 'Background tasks and their reports.' },
  { name: 'reminders', parts: inside({ file: /^due\.json$/, how: 'copy' }), restore: 'replace', why: 'Reminders that came due and were not dealt with.' },
  { name: 'results', parts: inside({ file: /^(?:state|telegram)\.json$/, how: 'copy' }), restore: 'replace', why: 'Which results the owner is sent. What was waiting to be sent is left out: the other PC sends it. Where they are sent is chosen again after a restore.' },
  { name: 'watch', parts: inside({ file: /^watch\.json$/, how: 'copy' }), restore: 'replace', why: 'What watched web pages looked like, so that a change is still a change.' },
  { name: 'skills', parts: WHOLE, restore: 'replace', why: 'Skills. After a restore each waits to be read and approved again.' },
  { name: 'plugins', parts: WHOLE, restore: 'replace', why: 'Add-on packages. Signature and content are checked again at the first start, and what they run is read from the checked files.' },
  { name: 'importer', parts: WHOLE, restore: 'replace', why: 'What was taken over from another app, by name.' },
  { name: 'gateway', parts: inside({ file: /^(?:discord|telegram|slack)\/conversations\.json$/, how: 'copy' }), restore: 'replace', why: 'What was said on messaging services, where the owner has it remembered. Who was waiting to be let in, and how far a service was read, stay behind.' },
  { name: 'attachments', parts: inside({ file: /^owners\.json$/, how: 'copy' }, { file: /^quarantine\/[0-9a-f]{64}$/, how: 'copy' }), restore: 'replace', why: 'Files from outside, only those a conversation or a draft refers to. Text and pictures made from them are made again.' },
  { name: 'audit', parts: NOT, restore: 'keep', why: 'The activity log of a PC is one chain and stays with that PC. The log of the PC the backup was made on comes along as a record, in audit-earlier.' },
  { name: 'audit-earlier', parts: inside({ file: /^\d{8}-\d{6}(?:-\d{1,3})?\/audit\.(?:jsonl|head\.json)$/, how: 'copy' }), restore: 'replace', why: 'Activity logs of earlier PCs, as records. Never added to the log of this one.' },

  // ----- Never in the backup, and not left lying for bots that come from one -----
  { name: 'approvals', parts: NOT, restore: 'clear', why: 'Everything the owner allowed without being asked again, and open requests. Said again on the new PC.' },
  { name: 'trust', parts: NOT, restore: 'clear', why: 'Folders whose instructions the owner trusted. Said again on the new PC.' },
  { name: 'relay', parts: NOT, restore: 'clear', why: 'Paired devices. A pairing is between two devices, so it is made again.' },
  { name: 'Partitions', parts: NOT, restore: 'clear', why: 'Sign-ins and cookies of the bots\' browser. Websites tie them to a computer.' },
  { name: 'watch-folders', parts: NOT, restore: 'clear', why: 'Which files of watched folders were seen. The first look on a new PC only looks, and starts nothing.' },
  { name: 'scratch', parts: NOT, restore: 'clear', why: 'Working files of commands.' },
  { name: 'workspaces', parts: NOT, restore: 'clear', why: 'Deleted files and earlier versions, kept per folder of the other PC.' },
  { name: 'reviews', parts: NOT, restore: 'clear', why: 'Changes waiting for a yes, in copies of folders on the other PC.' },
  { name: 'engine-work', parts: NOT, restore: 'clear', why: 'Working files of coding programs.' },
  { name: 'mcp-work', parts: NOT, restore: 'clear', why: 'Working files of add-on programs, which each program makes itself.' },
  { name: 'web-archive', parts: NOT, restore: 'clear', why: 'Web pages fetched lately.' },
  { name: 'traces', parts: NOT, restore: 'clear', why: 'Times of recent steps, for finding faults.' },
  { name: 'backup', parts: NOT, restore: 'replace', why: 'What this app notes about restoring: written new by each restore.' },

  // ----- This PC's own -----
  { name: 'runtime', parts: NOT, restore: 'keep', why: 'The built-in model runner and its models, downloaded for this PC.' },
  { name: 'win-container', parts: NOT, restore: 'keep', why: 'What was measured about keeping commands apart on this PC. Never taken from another.' },
  { name: 'local-profile', parts: NOT, restore: 'keep', why: 'How models on this PC behaved.' },
  { name: 'timing', parts: NOT, restore: 'keep', why: 'How long commands take on this PC.' },
  { name: 'scan-cache.json', parts: NOT, restore: 'keep', why: 'Model servers found in this PC\'s network.' },
  { name: 'git-no-hooks', parts: NOT, restore: 'keep', why: 'An empty folder git is pointed at.' },
  { name: 'signin', parts: NOT, restore: 'keep', why: 'Sign-ins this copy of the app must no longer use.' },
  { name: 'restore', parts: NOT, restore: 'keep', why: 'A restore being prepared.' },
  { name: 'restore.json', parts: NOT, restore: 'keep', why: 'The note that a restore is to be carried out at the next start.' },
  { name: 'before-restore', like: /^before-restore-\d{8}-\d{6}(?:-\d{1,3})?$/, parts: NOT, restore: 'keep', why: 'What this PC had before a restore. The app never deletes it.' },
  { name: 'from-backup', like: /^from-backup-\d{8}-\d{6}(?:-\d{1,3})?$/, parts: NOT, restore: 'keep', why: 'Files for the bots\' folders out of a backup whose restore was put back. The app never deletes them.' },
  { name: 'settings.json.bad', like: /^(?:settings|vault)\.json\.bad-\d+$/, parts: NOT, restore: 'keep', why: 'A damaged file that was put aside.' },
  {
    name: 'Local State',
    like: /^(?:Preferences|Cookies|Network|Trust Tokens|TransportSecurity|Network Persistent State|DIPS|SharedStorage|WebStorage|Local Storage|Session Storage|IndexedDB|Service Worker|Shared Dictionary|shared_proto_db|databases|blob_storage|VideoDecodeStats|Dictionaries|Crashpad|Crash Reports|logs|lockfile|DevToolsActivePort|Singleton(?:Lock|Cookie|Socket)|(?:Code |GPU|GrShader|Shader|Dawn[A-Za-z]*)?Cache)(?:-journal|-wal|-shm)?$/,
    parts: NOT,
    restore: 'keep',
    why: 'Files of the browser part the app is built on. On Windows the key of this PC\'s secure storage is among them.',
  },
];

/**
 * What the app looks for by name in the folders that are taken whole, and in a bot's own folder, as names in a
 * backup. `*` is a name the app gives, in small letters. Everything else in the backup is matched exactly by the
 * table above. names.ts refuses each of these that is written in another way: Windows and macOS would open it all
 * the same, and nothing here would have known it for what it is.
 */
export const LOOKED_FOR: readonly string[] = [
  'data/skills/manifest.json',
  'data/skills/proposals.json',
  'data/skills/revoked.json',
  'data/skills/installed/*/SKILL.md',
  'data/skills/quarantine/*/SKILL.md',
  'data/plugins/installed.json',
  'data/plugins/*/plugin.json',
  'data/plugins/*/plugin.sig',
  'data/plugins/*/skills/*/SKILL.md',
  'data/importer/skills/*',
  'data/importer/records',
  'bots/*/AGENTS.md',
  'bots/*/skills/*/SKILL.md',
  'bots/*/.agents/skills/*/SKILL.md',
];

/** The row an entry of the data folder belongs to. */
export function rowOf(name: string): TableRow | undefined {
  return DATA_TABLE.find((row) => row.name === name || row.like?.test(name) === true);
}

/** Splits `sessions/x.jsonl` into the entry and the path below it. A single file has nothing below. */
function split(path: string): { top: string; below: string } {
  const slash = path.indexOf('/');
  return slash === -1 ? { top: path, below: '' } : { top: path.slice(0, slash), below: path.slice(slash + 1) };
}

/** How a file of the data folder is read for a backup, or null when it is not in one. Also decides what is taken from a backup. */
export function partOf(path: string): TablePart | null {
  const { top, below } = split(path);
  const row = DATA_TABLE.find((entry) => entry.name === top);
  return row?.parts.find((part) => part.file.test(below)) ?? null;
}

/** What a restore moves away on this PC, in the order it is done. */
export function restoredEntries(): { name: string; onRestore: 'replace' | 'clear' }[] {
  return DATA_TABLE.flatMap((row) => (row.restore === 'keep' ? [] : [{ name: row.name, onRestore: row.restore }]));
}
