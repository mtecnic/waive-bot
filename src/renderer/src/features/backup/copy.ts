import { BACKUP_MIN_PASSWORD, backupPasswordLength } from '../../../../shared/backup';
import type { BackupContents, BackupMade, BackupSizes, DoAgain, PlaceOffer } from '../../../../shared/backup';

/** The words about backups and moving, apart from the page so they can be read and tested on their own. */
export const backupCopy = {
  title: 'Backup and moving',
  intro: 'Puts everything waivebot holds into one file that is locked with a password: your bots and settings, saved keys and passwords, conversations, memory, tasks and drafts. With that file you get it all back, on this PC or on a new one.',

  makeTitle: 'Make a backup',
  password: 'Password for the file',
  passwordAgain: 'The same password again',
  passwordHint: `At least ${BACKUP_MIN_PASSWORD} characters. Write it down and keep it apart from the file: without it nobody can open the file, not even the people who make waivebot. There is no way to get it back.`,
  botFiles: 'Also the files in the bots\' own folders',
  measuring: 'Looking how much that is…',
  make: 'Make a backup…',
  making: 'Making the backup…',
  cancel: 'Cancel',
  notInside: 'Not inside: what you allowed to happen without asking, trusted folders, the sign-ins of the bots\' browser, paired devices, downloaded models, and the copy of your mailboxes, which is fetched again.',

  restoreTitle: 'Restore a backup',
  restoreHint: 'You see what is in the file before anything on this PC changes.',
  choose: 'Choose a backup…',
  chooseOther: 'Choose another file…',
  restorePassword: 'Password of this file',
  open: 'Open it',
  opening: 'Opening and checking the whole file…',
  discard: 'Put it away',

  insideTitle: 'What is in this backup',
  noSecrets: 'This PC has no secure storage, so saved keys and passwords cannot be kept here. Everything else is restored.',
  placesTitle: 'Folders and programs',
  placesHint: 'These were named by their place on the PC the backup was made on. Ticked ones are used as shown here. Everything else is left out, and you choose it again.',
  againTitle: 'What you will have to do again',
  replace: 'Replace what is on this PC',
  replaceHint: 'waivebot closes and opens again with what is in the backup. What is on this PC now is kept in a folder of its own, and waivebot never deletes it. All bots are paused afterwards, until you press Resume.',
  restoring: 'Preparing…',
  restarting: 'waivebot is closing and opens again in a moment.',

  lastTitle: 'The last restore',
  noticeDone: 'The backup was restored, and all bots are paused. First make sure waivebot is closed on the old PC: with both running, both would answer messages and run your tasks twice. Then press Resume all bots.',
  noticePutBack: 'The backup could not be put in place. Nothing was lost: everything on this PC is as it was before.',
  noticeCutOff: 'Restoring the backup was cut off and could not be finished. Nothing was deleted, but some of what was on this PC before is in this folder and not in use:',
  noticeOk: 'I have read this',
  keptIn: 'What was on this PC before is kept in this folder. Delete it yourself when you are sure you do not need it. It holds everything you had, also saved keys and passwords:',
} as const;

/** A size as people read it. */
export function sizeText(bytes: number): string {
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let n = Math.max(0, bytes) / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${n >= 100 || unit === 0 ? Math.ceil(n) : n.toFixed(1)} ${units[unit] ?? 'KB'}`;
}

const many = (count: number, one: string, more: string): string => `${count} ${count === 1 ? one : more}`;

/** Why the button does nothing yet, or null when both fields are right. */
export function passwordProblem(password: string, again: string): string | null {
  if (password === '') return null;
  const length = backupPasswordLength(password);
  if (length < BACKUP_MIN_PASSWORD) return `The password has ${many(length, 'character', 'characters')}. It needs at least ${BACKUP_MIN_PASSWORD}.`;
  if (again !== '' && password.normalize('NFC') !== again.normalize('NFC')) return 'The two passwords are not the same.';
  return null;
}

/** Beside the tick: what the bots' files would add. */
export function botFilesText(sizes: BackupSizes | null): string {
  if (sizes === null) return backupCopy.measuring;
  const { files, bytes } = sizes.botFiles;
  return files === 0 ? 'There are none at the moment.' : `Adds ${many(files, 'file', 'files')}, about ${sizeText(bytes)}. Without them the backup is about ${sizeText(sizes.dataBytes)}.`;
}

/** What the owner reads when a backup is done. */
export function madeText(made: BackupMade): string {
  const inside = [many(made.conversations, 'conversation', 'conversations'), many(made.secrets, 'saved key or password', 'saved keys and passwords')];
  if (made.botFiles !== undefined) inside.push(many(made.botFiles.files, 'file of your bots', 'files of your bots'));
  return `The backup is done: ${made.name}, ${sizeText(made.bytes)}. Inside are your bots and settings, memory and tasks, ${inside.join(', ')}.`;
}

/** What did not make it into the file, or null. */
export function leftOutText(made: BackupMade): string | null {
  const parts: string[] = [];
  if (made.leftOut.count > 0) {
    const shown = made.leftOut.names.slice(0, 5);
    const rest = made.leftOut.count - shown.length;
    parts.push(`Left out because they are links, could not be read or have a name not every PC allows: ${shown.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`);
  }
  if (made.secretsLeftOut.length > 0) parts.push(`The saved keys and passwords of these could not be read and are not inside: ${made.secretsLeftOut.join(', ')}.`);
  return parts.length === 0 ? null : parts.join(' ');
}

const SYSTEMS: Record<BackupContents['system'], string> = { windows: 'a Windows PC', mac: 'a Mac', linux: 'a Linux PC' };

/** `when`: the time the backup was made, written out. */
export function insideText(contents: BackupContents, when: string): string {
  const files = contents.botFiles === undefined ? 'The files in the bots\' folders are not in it.' : `The bots' folders are in it: ${many(contents.botFiles.files, 'file', 'files')}, ${sizeText(contents.botFiles.bytes)}.`;
  return `Made ${when} on ${SYSTEMS[contents.system]} with waivebot ${contents.appVersion}. ${many(contents.bots.length, 'bot', 'bots')}, ${many(contents.conversations, 'conversation', 'conversations')}, ${many(contents.mailboxes, 'mailbox', 'mailboxes')}, ${many(contents.secrets, 'saved key or password', 'saved keys and passwords')}. ${files}`;
}

const PLACE_WORDS: Record<PlaceOffer['what'], string> = {
  'bot-folder': 'the folder it works in',
  'extra-folder': 'another folder it may use',
  'watched-folder': 'a folder it connects to',
  database: 'its database file',
  program: 'the program it starts',
};

export function placeText(place: PlaceOffer): string {
  return `${place.owner}, ${PLACE_WORDS[place.what]}`;
}

/** What is said about the place here. `null`: nothing can be offered. */
export function placeHere(place: PlaceOffer): string {
  if (place.here === undefined) return `was ${place.was}. Where that would be on this PC is not known, or it is not there: choose it again later.`;
  const folder = place.what !== 'database' && place.what !== 'program';
  const state = place.exists !== true ? 'It does not exist yet and is made when it is needed.' : folder ? 'This folder is already on this PC, with what is in it now.' : 'It is already on this PC.';
  return place.here === place.was ? `${place.here}. The same place as before, on this PC. ${state}` : `${place.here} (was ${place.was}). ${state}`;
}

const AGAIN: Record<DoAgain['what'], string> = {
  permissions: 'What you allowed to happen without asking: bots ask you again.',
  'mail-rules': 'Sending mail without asking is off. Switch it on again under Mail for',
  'sheet-ticks': 'Adding rows without asking is off for these spreadsheets',
  risk: 'The risk you accepted has to be accepted again on the page of',
  uncontained: 'These programs run kept apart from the rest of the PC again, until you say otherwise',
  'trusted-folders': 'Trusted folders: you are asked again before a folder\'s own instructions are used.',
  browser: 'Sign in again on the websites your bots use in their browser.',
  devices: 'Pair your phone and other devices again.',
  'no-secrets': 'Enter keys and passwords again. This PC has no secure storage to keep them in.',
  secrets: 'Enter the keys and passwords again for',
  runner: 'Install the built-in model runner again, and download its models.',
  'local-models': 'Install these programs on this PC, with their models',
  'bot-folder': 'Choose a folder for these bots. Until then they cannot work with files or commands',
  'extra-folder': 'Give these bots their other folders again',
  'watched-folder': 'Choose these folders again under Your data',
  database: 'Choose the database file again under Your data',
  program: 'These programs are switched off because they are not at the same place here',
  drafts: 'Mail that waited for your yes is a draft now. Check on the old PC that it was not sent before you send it',
  events: 'Messages and files that waited to start a task were dropped, because the old PC has them too.',
  missed: 'Tasks whose time passed since the backup were not made up, because the old PC may have run them',
  results: 'Results that waited to be sent to you stay with the old PC.',
  'bot-files': 'The files of your bots were put here',
  'files-left-out': 'The files of these bots are still in the backup, because there is no folder here they could go to',
};

/** One line of the list, and the names that go with it. */
export function againText(item: DoAgain): { text: string; names: string[] } {
  const names = item.names ?? [];
  const text = AGAIN[item.what];
  const more = (item.count ?? names.length) - names.length;
  if (names.length === 0) return { text: /[.]$/.test(text) ? text : item.count !== undefined ? `${text} (${item.count}).` : `${text}.`, names: [] };
  return { text: /[.]$/.test(text) ? text : `${text}:`, names: more > 0 ? [...names, `and ${more} more`] : names };
}
