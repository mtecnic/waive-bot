import { BACKUP_MIN_PASSWORD, backupPasswordLength } from '../../../../shared/backup';
import type { AddressLine, BackupContents, BackupMade, BackupSizes, ChatLine, DoAgain, PlaceOffer, StartLine } from '../../../../shared/backup';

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
  restoreHint: 'Before anything on this PC changes, you see how much each bot may do without asking, the programs and addresses in the file, and who could write to your bots.',
  choose: 'Choose a backup…',
  chooseOther: 'Choose another file…',
  restorePassword: 'Password of this file',
  open: 'Open it',
  opening: 'Opening and checking the whole file…',
  discard: 'Put it away',

  insideTitle: 'What is in this backup',
  noSecrets: 'This PC has no secure storage, so saved keys and passwords cannot be kept here. Everything else is restored.',
  botsTitle: 'Bots, and how much each may do without asking',
  startsTitle: 'Add-ons and other programs',
  startsHint: 'After restoring, all add-ons and coding programs are off. Switch on only what you know.',
  chatsTitle: 'Messaging bots, and who counts as you there',
  chatsHint: 'After restoring, these are off. If an account here is not yours, do not connect that bot again.',
  addressesTitle: 'Addresses waivebot connects to by itself',
  addressesHint: 'These are not among the services waivebot knows. A model service is sent what you and your bots write to it. If you do not know an address, do not restore this backup.',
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

const START_WORDS: Record<StartLine['what'], string> = { server: 'add-on server', package: 'add-on package', engine: 'coding program', docker: 'the Docker image commands run in' };

/** What stands behind the name of a program. */
export function startText(start: StartLine): string {
  return START_WORDS[start.what];
}

const PLATFORM_WORDS: Record<ChatLine['platform'], string> = { discord: 'Discord', telegram: 'Telegram', slack: 'Slack' };

/** One messaging bot, in parts, because the names in it are somebody else's words and are set apart on the page. */
export function chatText(chat: ChatLine): { platform: string; owner: string | null; ownerId: string; rest: string } {
  const others = [...(chat.others > 0 ? [`${many(chat.others, 'other person', 'other people')} can write to it`] : []), ...(chat.places > 0 ? [`it answers in ${many(chat.places, 'channel or group', 'channels and groups')}`] : [])];
  return {
    platform: PLATFORM_WORDS[chat.platform],
    owner: chat.owner === undefined ? null : (chat.owner.name ?? 'an account without a name'),
    ownerId: chat.owner === undefined ? 'no account counts as you' : `account number ${chat.owner.id}`,
    rest: others.length === 0 ? '' : `. ${others.join(', and ')}`,
  };
}

const ADDRESS_WORDS: Record<AddressLine['what'], string> = { model: 'Model service', mail: 'Mail server of' };

export function addressText(row: AddressLine): string {
  return ADDRESS_WORDS[row.what];
}

/** Under a list that is cut. */
export function moreText(more: number): string {
  return `and ${more} more`;
}

/** Under the list of places, where the rest cannot be ticked. */
export function morePlacesText(more: number): string {
  return `There are ${more} more than can be shown here. They are left out, and you choose them again.`;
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
  sites: 'Bots ask again before they open these websites in their browser',
  servers: 'Add-ons are off, their programs without access to the internet, and each of their tools asks. Under Web and add-ons (not shown in simple mode), switch on again the ones you know',
  engines: 'Coding programs are off, and their changes wait for your review. Under Power tools (not shown in simple mode), pick the file again where you had picked one, and switch on again the ones you know',
  chat: 'Messaging bots are off, and so are using tools and answering requests from a chat. Press "Connect again" on the Messaging page for',
  voice: 'Voice and quick entry are off. Switch them on again in Settings, under Voice.',
  webhooks: 'Other programs on this PC cannot start tasks. Switch that on again under Scheduled tasks, in the task it is for.',
  'sign-in': 'Signing in with ChatGPT is off. Look at its addresses under Power tools (not shown in simple mode), then switch it on again.',
  traces: 'Sending what your bots did to another program is off. Look at the address in Settings, under "How your models are doing", then switch it on again.',
  desktop: 'Working in your other apps is off. Switch it on again under Power tools (not shown in simple mode).',
  uncontained: 'These programs run kept apart from the rest of the PC again, until you say otherwise',
  'trusted-folders': 'Trusted folders: you are asked again before a folder\'s own instructions are used.',
  browser: 'Sign in again on the websites your bots use in their browser.',
  devices: 'Pair your phone and other devices again.',
  'no-secrets': 'Enter keys and passwords again. This PC has no secure storage to keep them in.',
  secrets: 'Enter the keys and passwords again for',
  runner: 'The built-in model runner is off. Start it again, and on a new PC install it and its models first.',
  'local-models': 'Install these programs on this PC, with their models',
  'bot-folder': 'Choose a folder for these bots. Until then they cannot work with files or commands',
  'extra-folder': 'Give these bots their other folders again',
  'watched-folder': 'Choose these folders again under Your data',
  database: 'Choose the database file again under Your data',
  program: 'The files of these add-ons are not at the same place here. Under Web and add-ons (not shown in simple mode), remove each and add it again with the new place',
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
