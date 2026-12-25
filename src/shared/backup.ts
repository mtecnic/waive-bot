import { z } from 'zod';
import type { GatewayPlatform } from './gateway';
import type { PermissionPreset } from './sandbox';

/**
 * A backup of everything waivebot holds, in one file locked with a password,
 * and putting it back, on this PC or on a new one. The work is done in the
 * main process (src/main/backup/); this file is what the page and the main
 * process agree on.
 *
 * Both begin only with the owner's click in the app's own window. No tool, no
 * message and no bot has a way to either, and nothing about them is told to a
 * model.
 */

/** The ending of a backup file. */
export const BACKUP_EXTENSION = 'waivebackup';

/** The shortest password a backup is made with, in characters. */
export const BACKUP_MIN_PASSWORD = 12;
const MAX_PASSWORD = 1024;

/** How many characters a password has as the app reads it: the same letter typed in two ways counts, and works, the same. */
export function backupPasswordLength(password: string): number {
  return [...password.normalize('NFC')].length;
}

export const BackupMakeReq = z
  .object({
    password: z
      .string()
      .max(MAX_PASSWORD)
      .refine((value) => backupPasswordLength(value) >= BACKUP_MIN_PASSWORD, 'The password is too short.'),
    /** Also the files in the bots' own folders. */
    botFiles: z.boolean(),
  })
  .strict();
export type BackupMakeReq = z.infer<typeof BackupMakeReq>;

export const RestoreOpenReq = z.object({ password: z.string().min(1).max(MAX_PASSWORD) }).strict();
export type RestoreOpenReq = z.infer<typeof RestoreOpenReq>;

/** `id` names the opened backup the page showed, `accept` the places it showed and the owner left ticked. No path crosses. */
export const RestoreApplyReq = z.object({ id: z.string().regex(/^[0-9a-f]{16}$/), accept: z.array(z.string().regex(/^p\d{1,4}$/)).max(5000) }).strict();
export type RestoreApplyReq = z.infer<typeof RestoreApplyReq>;

/** How long a name may be on the page, and a path, an address or a command line. The main process cuts them (src/main/backup/shown.ts). */
export const SHOWN_NAME = 80;
export const SHOWN_LINE = 300;
/** How many names one line of the list says. The rest are counted. */
export const SHOWN_NAMES = 50;

/**
 * A name out of a backup as it stands in a sentence of the app: in quotes, with none in it that could end them. The
 * sentence is the app's own and may ask the owner to do something, and nobody who writes a name can go on with it.
 */
export const inQuotes = (name: string): string => `"${name.replace(/["\u00ab\u00bb\u201c-\u201f\u2033\u2036\u275d\u275e\u300c-\u300f\u301d-\u301f\uff02]/g, "'")}"`;

/** The levels a restore takes back to 'auto', and what they are called: which one a bot had is said in the list. */
export const LEVELS_TAKEN_BACK = { trusted: 'Trusted', full: 'Full auto' } as const satisfies Partial<Record<PermissionPreset, string>>;

/** Something the owner has to do again after moving. The page has the words; `names` are what the owner called things, or a path. */
export const DoAgain = z.object({
  what: z.enum([
    // Said again on purpose: nothing that lets something run without asking travels, or counts because a file says so.
    'permissions',
    'levels',
    'network',
    'task-senders',
    'skills',
    'git-switches',
    'publishers',
    'contacts',
    'mail-files',
    'results-chosen',
    'chat-people',
    'variables',
    'mail-rules',
    'sheet-ticks',
    'risk',
    'uncontained',
    'sites',
    'trusted-folders',
    // Switched off by every restore (src/main/backup/switches.ts).
    'servers',
    'engines',
    'chat',
    'voice',
    'memory-meaning',
    'webhooks',
    'sign-in',
    'traces',
    'desktop',
    // An add-on that says it belongs to a package it is not from: taken out.
    'false-packages',
    // Off because there was no room to show them before the owner confirmed (src/main/backup/reach.ts). Only counted.
    'mail-off',
    'models-off',
    'connections-off',
    'tasks-off',
    // Cannot travel.
    'browser',
    'devices',
    'no-secrets',
    'secrets',
    'runner',
    'local-models',
    'other-models',
    // Places on the other computer.
    'own-folder',
    'bot-folder',
    'extra-folder',
    'watched-folder',
    'database',
    'program',
    // Held back so that it does not happen twice.
    'drafts',
    'events',
    'missed',
    'results',
    // Rows of the app's two databases that are not what the app writes (src/main/backup/rows.ts). Only counted.
    'tasks-lost',
    'drafts-lost',
    // Where files went.
    'bot-files',
    'files-left-out',
    'files-too-long',
  ]),
  names: z.array(z.string().max(SHOWN_LINE)).max(SHOWN_NAMES).optional(),
  count: z.number().int().min(0).optional(),
});
export type DoAgain = z.infer<typeof DoAgain>;

/** A path in a backup, and what it is on this PC. */
export interface PathHere {
  /** As it was there. */
  was: string;
  /**
   * What is there in its place on this PC, and what is used after a tick. Of a folder or a database file this is the
   * place itself, wherever a link by the old name leads. Without it there is nothing, or nothing a bot may use, and it
   * is chosen again.
   */
  here?: string;
  /** With a program, which is started by the name it has: where that name leads, when it is a link. */
  leads?: string;
}

/** One place named by a path on the PC the backup was made on. Nothing from the backup is ever put into one. */
export interface PlaceOffer extends PathHere {
  id: string;
  what: 'bot-folder' | 'extra-folder' | 'watched-folder' | 'database' | 'program';
  /** The bot, the connection or the add-on it belongs to. */
  owner: string;
  /** The other paths in the command line of a program. All of them are used together, or none is. */
  also?: PathHere[];
  /** Files in this folder may be changed or made. A bot's own folder always allows that. */
  changes?: boolean;
}

/** The files of one bot's folder (or of the bots that shared it), and the new folder made for them. */
export interface FilesLine {
  bots: string[];
  was: string;
  files: number;
  bytes: number;
  /** The new folder. Missing when none can be made on this PC: the files stay in the backup. */
  into?: string;
}

/** A program the backup knows, or an add-on server on the internet. All of them are off after a restore. */
export interface StartLine {
  what: 'server' | 'package' | 'engine' | 'docker';
  name: string;
  /** The command line or the address. Not there for a coding program that is looked for at its usual place. */
  line?: string;
}

/** An address the app connects to with what is in the backup, at the start or when a bot uses it. Whatever is on has all of its addresses here. */
export interface AddressLine {
  what: 'mail' | 'model' | 'connection' | 'search';
  name: string;
  address: string;
  /** One of the services the app itself has in its lists. */
  known?: true;
}

/** A scheduled task that is on, and what starts it. */
export interface TaskLine {
  name: string;
  starts: 'time' | 'mail' | 'file' | 'web';
}

/** A messaging bot in the backup, and who could write to it. It is off after a restore. */
export interface ChatLine {
  platform: GatewayPlatform;
  /** What the bot is called there. */
  bot?: string;
  /** The account that would count as the owner. */
  owner?: { name?: string; id: string };
  /** How many other people it would answer, and in how many channels or groups. */
  others: number;
  places: number;
}

/** A list from the file as the page shows it: its first rows, and how many more there are. */
export interface Shown<T> {
  rows: T[];
  more: number;
}

/** Every text in here that comes from the file is a name, a path, an address or a command line, cut and on one line. */
export interface BackupContents {
  /** Names this opened backup in `RestoreApplyReq`. */
  id: string;
  /** ISO 8601. */
  madeAt: string;
  system: 'windows' | 'mac' | 'linux';
  /** The version of the app that made it. */
  appVersion: string;
  bots: { name: string; /** The level it has after the restore. */ level: PermissionPreset; /** The level lets it do some things without asking. */ acts: boolean; /** The level it had, where that is taken back. */ was?: keyof typeof LEVELS_TAKEN_BACK }[];
  conversations: number;
  mailboxes: number;
  secrets: number;
  /** False when this PC has no secure storage: the restore works, without saved keys and passwords. */
  secretsKept: boolean;
  /** The files of the bots' own folders, when they are in the backup, and where they go. */
  botFiles?: { files: number; bytes: number; folders: FilesLine[] };
  /** Scheduled tasks, on or off, and those of them that go on after Resume. Reminders only show the owner a few words, so those that are on are counted. */
  tasks: { total: number; reminders: number; on: TaskLine[] };
  starts: Shown<StartLine>;
  chats: ChatLine[];
  addresses: AddressLine[];
  /** Those that are not shown are not taken over: they are chosen again. */
  places: Shown<PlaceOffer>;
  again: DoAgain[];
}

export interface BackupMade {
  /** The name of the file, without the place. */
  name: string;
  bytes: number;
  conversations: number;
  secrets: number;
  botFiles?: { files: number; bytes: number };
  /** Files that could not be put in, by name, some of them, and how many in all. */
  leftOut: { names: string[]; count: number };
  /** Saved keys and passwords that could not be read here and so are not in it, by kind. */
  secretsLeftOut: string[];
}

/** `making`, `opening` and `restoring` can be cancelled; from `restarting` on the app closes and starts again. */
export type BackupPhase = 'idle' | 'making' | 'opening' | 'restoring' | 'restarting';

export interface BackupStatus {
  phase: BackupPhase;
  doneBytes: number;
  totalBytes: number;
  /** The file the owner picked to restore from. */
  chosen?: { name: string; bytes: number };
  /** What is inside it, once its password was right and the whole file was checked. */
  contents?: BackupContents;
}

export type BackupMakeResult = { ok: true; made: BackupMade } | { ok: false; cancelled?: true; message: string };
export type BackupStepResult = { ok: true } | { ok: false; cancelled?: true; message: string };

export interface BackupSizes {
  /** Everything but the bots' folders, about. */
  dataBytes: number;
  botFiles: { files: number; bytes: number };
}

/** What the window says after a restore, until the owner has put it away. */
export interface RestoredNote {
  /** 'done': this PC now holds what was in the backup. 'put-back': it did not work out, and everything is as it was before, unless `before` says where the rest is. */
  outcome: 'done' | 'put-back';
  /** When the backup was made, ISO 8601. Not known when what was prepared could not be trusted. */
  madeAt?: string;
  /** The folder with what was on this PC before. Never deleted by the app. */
  before?: string;
  /** After one that was put back: the folders with files out of the backup, which no bot uses. */
  files?: string[];
  again: DoAgain[];
  /** The bar at the top was answered; Settings still has the list. */
  seen: boolean;
}

/** What the main process says when something does not work. Plain sentences: the page shows them as they are. */
export const BACKUP_TEXTS = {
  busy: 'A backup is being made or restored right now. Wait for it to end, or cancel it.',
  cancelled: 'Cancelled.',
  notABackup: 'This file is not a waivebot backup.',
  newerFormat: 'This backup was made by a newer version of waivebot. Install that version here first, then restore.',
  password: 'This password does not open the file. Check it and try again. If you are sure it is right, the file is damaged.',
  damaged: 'The password is right, but the file is damaged or was changed. Nothing on this PC was changed. Use another copy of the backup.',
  badContents: 'The file opened, but what is in it is not what a backup holds. Nothing on this PC was changed.',
  tooLarge: 'This backup is larger than waivebot can restore. Nothing on this PC was changed.',
  tooLargeToMake: 'There is more here than one backup can hold. Try again without the files in the bots\' own folders.',
  noSpace: 'There is not enough free space on this disk. Free some and try again.',
  noSpaceThere: 'There is not enough free space where the backup is being saved. No file was left there.',
  noFile: 'Choose a backup file first.',
  gone: 'This backup is not open any more. Open the file again.',
  changing: 'Some of waivebot\'s own files could not be read, so no backup was made. Try again in a moment.',
  writeFailed: 'The backup could not be saved there. No file was left there. Try another place.',
  readFailed: 'The backup file could not be read. Nothing on this PC was changed.',
  prepareFailed: 'The restore could not be prepared. Nothing on this PC was changed.',
  insideData: 'Choose a place outside waivebot\'s own data folder.',
} as const;

/** The system's own windows, and what a backup is called in them. */
export const BACKUP_WINDOWS = { save: 'Save the backup', open: 'Choose a backup', kind: 'waivebot backup' } as const;

/** Said by a window of the system when a restore could neither be finished nor put back, which leaves nothing the app could start with. */
export const RESTORE_STUCK = {
  title: 'waivebot could not finish restoring',
  text: 'Some of its files are in use or cannot be moved, so waivebot did not start. Nothing was deleted. Restart the PC and open waivebot again: it goes on from where it stopped.',
} as const;

/** What the system's own window asks at the next start, on a PC without secure storage. */
export const RESTORE_ASK = {
  restore: { message: 'Replace what waivebot has on this PC with the backup you opened?', yes: 'Yes, restore' },
  'put-back': { message: 'A restore was cut off. Put back what waivebot had on this PC before it?', yes: 'Yes, put it back' },
  detail: 'waivebot asks here because this PC has no secure storage, so it cannot tell by itself that a restore was started in its window. If you did not start one, choose No.',
  no: 'No',
} as const;
