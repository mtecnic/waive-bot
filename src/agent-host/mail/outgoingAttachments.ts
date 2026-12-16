import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import type { WorkspaceAccess } from '../contracts';
import { sha256Hex } from './payload';

/**
 * The check every file passes before it may leave in a message (E15).
 *
 * A bot may attach only what it could read anyway: a file inside its own
 * workspace or a folder the owner approved for that bot. The path is turned
 * into a real one by the workspace's own resolver first (links and `..`
 * followed), so a link inside the workspace that points at somebody's
 * documents is judged by where it leads.
 *
 * A file whose content is a quarantined mail attachment is refused unless
 * the owner released exactly that file to exactly this bot: otherwise a bot
 * that got hold of the bytes some other way could forward a stranger's
 * attachment the owner never looked at.
 *
 * The bytes returned are the file as it is on disk (P-318): what is hashed
 * here is what is sent, never a preview or a converted copy.
 */

/** One message never carries more than this, whatever the single-file limit says: most mail servers refuse more. */
export const MAX_MESSAGE_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_DRAFT_ATTACHMENTS = 10;

export type OutgoingRefusal = 'outside' | 'not-a-file' | 'too-large' | 'quarantined' | 'unreadable';

export type OutgoingFile =
  | {
      ok: true;
      abs: string;
      rel: string;
      name: string;
      sizeBytes: number;
      sha256: string;
      bytes: Uint8Array;
      /** The file lies in the bot's own folder (not in one it was merely given access to) and is not a file that arrived by mail. */
      own: boolean;
    }
  | { ok: false; code: OutgoingRefusal; message: string };

export interface OutgoingCheck {
  /** As the bot wrote it, or the absolute path stored on a draft. */
  path: string;
  botId: string;
  workspace: Pick<WorkspaceAccess, 'resolve'>;
  maxFileBytes: number;
  isQuarantinedMail(sha256: string): Promise<boolean>;
  isReleased(sha256: string, botId: string): Promise<boolean>;
  /**
   * Whether the file at this path is one the owner handed to the bot from a mail, by where it was copied to.
   * Looked at beside the content, because a file that was handed over and then changed by a byte no longer has
   * the content that is on record. Left out: not looked at.
   */
  wasHandedOver?(abs: string, botId: string): boolean;
}

const no = (code: OutgoingRefusal, message: string): OutgoingFile => ({ ok: false, code, message });

const megabytes = (bytes: number): string => `${Math.max(1, Math.floor(bytes / (1024 * 1024)))} MB`;

export async function readOutgoingFile(input: OutgoingCheck): Promise<OutgoingFile> {
  const resolved = await input.workspace.resolve(input.path, 'read');
  if (!resolved.ok) return no('outside', 'That file is outside the folders this bot may use, so it cannot be attached.');

  let bytes: Uint8Array;
  let size: number;
  try {
    // One handle for the check and the read: the file that is measured is the file that is read.
    const handle = await open(resolved.abs, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile()) return no('not-a-file', 'That is not a file, so it cannot be attached.');
      if (info.size > input.maxFileBytes) return no('too-large', `That file is larger than ${megabytes(input.maxFileBytes)}, the limit for attachments.`);
      bytes = await handle.readFile();
      size = bytes.byteLength;
    } finally {
      await handle.close();
    }
  } catch {
    return no('unreadable', 'That file could not be opened, so it was not attached.');
  }
  // A file that grew between the check and the read is still held to the limit.
  if (size > input.maxFileBytes) return no('too-large', `That file is larger than ${megabytes(input.maxFileBytes)}, the limit for attachments.`);

  const sha256 = sha256Hex(bytes);
  let quarantined: boolean;
  let released = false;
  try {
    quarantined = await input.isQuarantinedMail(sha256);
    if (quarantined) released = await input.isReleased(sha256, input.botId);
  } catch {
    // If the quarantine cannot be asked, the file is not proven clean.
    return no('unreadable', 'That file could not be checked, so it was not attached.');
  }
  if (quarantined && !released) {
    return no('quarantined', 'That file arrived by mail and the owner has not given it to this bot, so it cannot be sent on.');
  }
  let handedOver: boolean;
  try {
    handedOver = input.wasHandedOver?.(resolved.abs, input.botId) === true;
  } catch {
    // Not known whether it came from a mail: not shown to be the bot's own.
    handedOver = true;
  }
  return { ok: true, abs: resolved.abs, rel: resolved.rel, name: basename(resolved.abs), sizeBytes: size, sha256, bytes, own: resolved.insideWorkspace && !quarantined && !handedOver };
}
