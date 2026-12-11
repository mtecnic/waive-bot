import { FORMAT_TABLE, formatForName, formatRow } from '../../../../shared/attachments';
import type { ChatImage } from '../../../../shared/ipc';

// Pictures travel beside the message, not inside its text, and only to a
// model that can look at them. Pure helpers; the reading is done by the caller.

export const MAX_PICTURES = 4;
export const MAX_PICTURE_BYTES = 4 * 1024 * 1024;

const TYPES: Record<string, ChatImage['mediaType']> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

/**
 * The `accept` of the picture button: the picture rows of the one format
 * table, not a list of its own. (A GIF is accepted too: its first frame is
 * re-encoded before it is sent.)
 */
export function pictureAccept(): string {
  return FORMAT_TABLE.filter((row) => row.picker && row.family === 'image')
    .flatMap((row) => row.extensions.map((ext) => `.${ext}`))
    .join(',');
}

/** True when the one format table says this file name is a picture. */
export function isPictureName(name: string): boolean {
  const format = formatForName(name);
  return format !== null && formatRow(format).family === 'image';
}

export interface Picture {
  id: string;
  name: string;
  image: ChatImage;
}

/** The picture type of a file by its name, or null when it is not one that can be sent. */
export function pictureType(name: string): ChatImage['mediaType'] | null {
  const dot = name.lastIndexOf('.');
  if (dot === -1) return null;
  return TYPES[name.slice(dot + 1).toLowerCase()] ?? null;
}

export type PictureProblem = 'type' | 'size' | 'count';

/** Why this file cannot be added beside the `waiting` pictures, or null when it can. */
export function pictureProblem(name: string, sizeBytes: number, waiting: number): PictureProblem | null {
  if (pictureType(name) === null) return 'type';
  if (sizeBytes > MAX_PICTURE_BYTES) return 'size';
  return waiting >= MAX_PICTURES ? 'count' : null;
}

/** Base64 of raw bytes, built in slices so a large picture cannot overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const SLICE = 0x8000;
  for (let i = 0; i < bytes.length; i += SLICE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + SLICE));
  }
  return btoa(binary);
}
