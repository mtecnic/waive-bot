/**
 * The seams of the attachment subsystem. Types only.
 *
 * A file from outside is stored once, in the quarantine folder, under the
 * SHA-256 of its content, and is named by that hash everywhere: between the
 * host and the main process no path is ever passed. It is parsed only by
 * the isolated parser child (started by main), and what the parser returns
 * is untrusted text.
 */
import type { ExtractionResult, PreviewResult, SniffResult } from '../../shared/attachments';
import type { ImageMediaType } from '../../shared/events';
import type { ToolImageRef } from '../contracts';

/** Why a quarantined file is being kept. A file with no owner left is deleted. */
export type QuarantineOwner = { kind: 'mail'; mailboxId: string } | { kind: 'web' } | { kind: 'transient' };

export interface DeclaredFile {
  name: string;
  mime?: string;
}

export interface OneShotScope {
  scope: { runId: string; taskId: string; botId: string };
  signal: AbortSignal;
}

export interface AttachmentService {
  /** False when the parser cannot be reached; every call below then answers 'unavailable' in plain words. */
  available(): boolean;
  put(bytes: Uint8Array, owner: QuarantineOwner): Promise<{ sha256: string; sizeBytes: number }>;
  sniff(sha256: string, declared: DeclaredFile): Promise<SniffResult>;
  /**
   * Text of a quarantined file, bounded (see `boundText`). With `vision`, a
   * scanned PDF's text-less pages are read by the picture model, up to the
   * owner's page cap, and the result says so.
   */
  extract(sha256: string, declared: DeclaredFile, opts?: { vision?: OneShotScope }): Promise<ExtractionResult>;
  preview(sha256: string, declared: DeclaredFile): Promise<PreviewResult>;
  /** The original bytes, for sending an attachment on or releasing it to a workspace. Null when it is gone. */
  readOriginal(sha256: string): Promise<Uint8Array | null>;
  /** True while a mailbox still owns the file: such a file reaches a workspace only when the owner releases it. */
  isQuarantinedMail(sha256: string): Promise<boolean>;
  /** Drops an owner's claim on everything it holds; files nobody claims any more are deleted. */
  releaseOwner(owner: QuarantineOwner): Promise<void>;
}

export interface VisionFallback {
  readPages(input: {
    name: string;
    pages: { page: number; sha256: string; mediaType: 'image/png' | 'image/jpeg' }[];
    scope: OneShotScope['scope'];
    signal: AbortSignal;
  }): Promise<
    | {
        ok: true;
        text: string;
        /** The pages text really came back for. Absent from a reader that does not say: then every page shown counts as read. */
        pagesRead?: number[];
        /** Pages that were shown to the picture model and could not be read. */
        pagesFailed?: number[];
      }
    | { ok: false; reason: 'no-vision-model' | 'failed' | 'budget' }
  >;
  /** Drops what was kept about these pictures (the text read from them), when the files themselves are deleted. */
  forget?(hashes: readonly string[]): Promise<void>;
}

export interface ImagePreparer {
  /** A picture ready to send to a model: checked, and scaled down when it is large. Null when it cannot be used. */
  prepare(source: { sha256: string } | { path: string }, opts?: { maxEdge?: number; maxBytes?: number }): Promise<{ mediaType: ImageMediaType; data: string } | null>;
}

/** The loop's hook for tool pictures (see LoopExtras.resolveToolImages). Keys are `toolImageKey(ref)`. */
export type ResolveToolImages = (
  refs: ToolImageRef[],
  owner: { botId: string; sessionId: string },
  signal: AbortSignal,
) => Promise<Map<string, { mediaType: ImageMediaType; data: string }>>;
