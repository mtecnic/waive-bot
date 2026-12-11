import { attachmentHeader, blockedKindForName, formatForName, formatRow } from '../../../../shared/attachments';
import type { AttachmentSettings, BlockedKind, ExtractionResult } from '../../../../shared/attachments';
import { attachmentLimits } from '../../../../shared/attachmentLimits';
import type { PrepareImageResult } from '../../../../shared/ipc';
import { MAX_PICTURES } from '../chat/pictures';
import type { Picture } from '../chat/pictures';
import { ATTACHMENT_EXTENSIONS, budgetProblem, MAX_ATTACHMENT_BYTES } from '../onboarding/attachments';
import type { Attachment } from '../onboarding/attachments';

// What happens to a file picked or dropped on the chat. Which files exist at
// all is decided by the one format table in src/shared/attachments.ts (the
// picker's `accept` comes from the same table); this module only routes a
// file and words the refusals. The reading is done through what the caller
// hands in, so all of it can be checked without a window.

/** How a file reaches the message. */
export type FileRoute =
  /** A small plain-text file: read by the page itself, as before. */
  | 'text'
  /** A document (PDF, Office, a large or unusual text file): read by the isolated parser. */
  | 'parse'
  /** A picture: checked, and scaled down when large, by the image worker. */
  | 'picture';

export type FileVerdict = { ok: true; route: FileRoute } | { ok: false; message: string };

export interface ComposerLimits {
  attachments: AttachmentSettings;
}

const BLOCKED_COPY: Readonly<Record<BlockedKind, (name: string) => string>> = {
  executable: (name) => `"${name}" is a program, and programs are never opened here.`,
  script: (name) => `"${name}" is a script (a small program), and programs are never opened here.`,
  installer: (name) => `"${name}" is an installer, and programs are never opened here.`,
  shortcut: (name) => `"${name}" is a shortcut to something else, not a document, so it was not opened.`,
  'macro-office': (name) => `"${name}" can carry macros (small programs), so it was not opened; save it without macros (as .docx, .xlsx or .pptx) and try again.`,
  'legacy-office': (name) => `"${name}" is in an old format that cannot be read here; save it as .docx, .xlsx or .pptx and try again.`,
  archive: (name) => `"${name}" is a compressed folder; take the files out and attach them one by one.`,
};

export const REFUSALS = {
  blocked: (name: string, kind: BlockedKind): string => BLOCKED_COPY[kind](name),
  unknownType: (name: string): string => `I can't read "${name}" yet: it is not a kind of file that can be attached.`,
  noPictures: (name: string): string =>
    `I can't read "${name}" yet: pictures can be added when Simple mode is off and a model that can look at pictures is chosen.`,
  tooMany: (name: string, max: number): string => `"${name}" was not attached: one message can carry up to ${String(max)} ${max === 1 ? 'file' : 'files'}.`,
  tooManyPictures: (name: string, max: number): string => `"${name}" was not added: one message can carry up to ${String(max)} pictures.`,
  tooLarge: (name: string, maxMb: number): string => `"${name}" is larger than ${String(maxMb)} MB, the limit set for attachments, so it was not opened.`,
  empty: (name: string): string => `"${name}" is empty, so there was nothing to attach.`,
  unreadable: (name: string): string => `I could not read "${name}", so it was not attached.`,
  noText: (name: string): string => `No text could be read from "${name}", so it was not attached.`,
  totalTooBig: (name: string): string => `"${name}" was not attached: the plain-text files in one message can add up to 1 MB.`,
  /** The parser's or the image worker's own one-sentence reason, with the file's name in front. */
  because: (name: string, reason: string): string => `"${name}" was not attached: ${reason}`,
  /** Every refused file with its own reason, one to a line: the owner has to know which file and why, for each. */
  several: (reasons: readonly string[]): string => `${String(reasons.length)} files were not attached:\n${reasons.join('\n')}`,
} as const;

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/**
 * Whether a file may be attached, and how, from its name and size alone.
 * Nothing has been read yet when this is asked. The name is only a claim:
 * the parser and the image worker look at the bytes and can still refuse.
 */
export function routeFile(name: string, sizeBytes: number, waiting: { attachments: number; pictures: number }, limits: ComposerLimits, picturesAllowed: boolean): FileVerdict {
  // Asked first: a `.js` file is readable code in a workspace and a script when it is dropped in from outside.
  const blocked = blockedKindForName(name);
  if (blocked !== null) return { ok: false, message: REFUSALS.blocked(name, blocked) };
  const format = formatForName(name);
  if (format === null) return { ok: false, message: REFUSALS.unknownType(name) };
  const picture = formatRow(format).family === 'image';
  if (picture && !picturesAllowed) return { ok: false, message: REFUSALS.noPictures(name) };
  const { maxFileBytes, maxPerMessage } = attachmentLimits(limits);
  if (waiting.attachments + waiting.pictures >= maxPerMessage) return { ok: false, message: REFUSALS.tooMany(name, maxPerMessage) };
  if (picture && waiting.pictures >= MAX_PICTURES) return { ok: false, message: REFUSALS.tooManyPictures(name, MAX_PICTURES) };
  if (sizeBytes > maxFileBytes) return { ok: false, message: REFUSALS.tooLarge(name, limits.attachments.maxFileMb) };
  if (sizeBytes === 0) return { ok: false, message: REFUSALS.empty(name) };
  if (picture) return { ok: true, route: 'picture' };
  // Small plain-text files keep the path they always had; everything else is the parser's.
  const plain = (ATTACHMENT_EXTENSIONS as readonly string[]).includes(extensionOf(name)) && sizeBytes <= MAX_ATTACHMENT_BYTES;
  return { ok: true, route: plain ? 'text' : 'parse' };
}

/** A parsed document as it waits in the composer: its text under the line that names the file, format and size. */
export function documentAttachment(id: string, name: string, bytes: Uint8Array, result: Extract<ExtractionResult, { ok: true }>): Attachment {
  const notes: string[] = [];
  if (result.visionUsed === true) notes.push('Some pages were pictures of text and were read by the picture model, so there can be reading mistakes.');
  if (result.truncated !== undefined) notes.push('The file is long, so only part of it is attached.');
  // The size in the header is counted by the main process with the app's one estimator (src/providers/tokens.ts,
  // filled in by `withTokenEstimate` before the parsed document reaches the page). The page never works one out
  // from the length of the text (X-36).
  const approxTokens = result.approxTokens;
  return {
    id,
    name,
    text: result.text,
    header: attachmentHeader(name, result.format, approxTokens),
    original: { name, bytes },
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
}

/** A picked or dropped file, as far as this module touches it. A browser `File` fits. */
export interface FileLike {
  name: string;
  size: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface AddFilesDeps {
  /** The page's bridge to the parser and the image worker. */
  api: {
    extract(name: string, bytes: Uint8Array): Promise<ExtractionResult>;
    prepareImage(name: string, bytes: Uint8Array): Promise<PrepareImageResult>;
  };
  limits: ComposerLimits;
  /** A model that can look at pictures is set, and the mode shows pictures. */
  picturesAllowed: boolean;
  newId(): string;
}

export interface WaitingFiles {
  attachments: Attachment[];
  pictures: Picture[];
}

export interface AddFilesResult extends WaitingFiles {
  /** One sentence about what was not attached, or null when everything was. */
  refusal: string | null;
  /** Something worth knowing about a file that WAS attached (a scan read by the picture model, a long file cut short). */
  note: string | null;
}

/**
 * Adds files to the ones already waiting. A file that is refused changes
 * nothing: it is not attached in part, and nothing of it is sent. Files are
 * taken one after another, so the count limit sees the ones added a moment ago.
 */
export async function addFiles(files: readonly FileLike[], waiting: WaitingFiles, deps: AddFilesDeps): Promise<AddFilesResult> {
  const attachments = [...waiting.attachments];
  const pictures = [...waiting.pictures];
  const refusals: string[] = [];
  let note: string | null = null;

  for (const file of files) {
    const verdict = routeFile(file.name, file.size, { attachments: attachments.length, pictures: pictures.length }, deps.limits, deps.picturesAllowed);
    if (!verdict.ok) {
      refusals.push(verdict.message);
      continue;
    }
    try {
      if (verdict.route === 'text') {
        // Checked before reading: a file that will not fit is never loaded.
        if (budgetProblem(attachments.filter((a) => a.header === undefined), file.size) === 'total') {
          refusals.push(REFUSALS.totalTooBig(file.name));
          continue;
        }
        const text = await file.text();
        attachments.push({ id: deps.newId(), name: file.name, text, original: { name: file.name, bytes: new TextEncoder().encode(text) } });
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (verdict.route === 'picture') {
        const prepared = await deps.api.prepareImage(file.name, bytes);
        if (!prepared.ok) refusals.push(REFUSALS.because(file.name, prepared.message));
        else pictures.push({ id: deps.newId(), name: file.name, image: prepared.image });
        continue;
      }
      const result = await deps.api.extract(file.name, bytes);
      if (!result.ok) refusals.push(REFUSALS.because(file.name, result.message));
      else if (result.text.trim() === '') refusals.push(REFUSALS.noText(file.name));
      else {
        const added = documentAttachment(deps.newId(), file.name, bytes, result);
        attachments.push(added);
        note = added.note ?? note;
      }
    } catch {
      refusals.push(REFUSALS.unreadable(file.name));
    }
  }

  const last = refusals[refusals.length - 1];
  const refusal = last === undefined ? null : refusals.length === 1 ? last : REFUSALS.several(refusals);
  return { attachments, pictures, refusal, note };
}
