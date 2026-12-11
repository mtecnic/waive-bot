import type { AttachmentSettings } from './attachments';

/**
 * The owner's attachment settings as the code that enforces them needs
 * them. One reader, so "25 MB" means the same number of bytes in the page's
 * picker, the main process's first check and the host's.
 */
export interface AttachmentLimits {
  maxFileBytes: number;
  /** Files one chat message may carry. */
  maxPerMessage: number;
  /** How many text-less pages of a scanned PDF the picture model may be shown; 0 when the owner switched that off. */
  visionPages: number;
}

export function attachmentLimits(settings: { attachments: AttachmentSettings }): AttachmentLimits {
  const { maxFileMb, maxPerMessage, visionForScans, visionPageCap } = settings.attachments;
  return { maxFileBytes: maxFileMb * 1024 * 1024, maxPerMessage, visionPages: visionForScans ? visionPageCap : 0 };
}

/** The sentence shown when a file is over the owner's size limit, or null when it is within it. */
export function tooLargeMessage(settings: { attachments: AttachmentSettings }, sizeBytes: number): string | null {
  return sizeBytes > attachmentLimits(settings).maxFileBytes
    ? `This file is larger than ${settings.attachments.maxFileMb} MB, the limit set for attachments, so it was not opened.`
    : null;
}
