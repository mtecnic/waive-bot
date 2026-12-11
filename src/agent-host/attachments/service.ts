import { EXTRACT_ALLOWANCE_TOKENS, boundText } from '../../shared/attachments';
import type { ExtractionResult, ParserJob, ParserReply, PreviewResult, SniffResult } from '../../shared/attachments';
import { attachmentLimits, tooLargeMessage } from '../../shared/attachmentLimits';
import type { Settings } from '../../shared/settings';
import type { Log } from '../contracts';
import { createExtractCache } from './cache';
import { createQuarantine } from './quarantine';
import type { AttachmentService, DeclaredFile, VisionFallback } from './types';

export interface AttachmentServiceDeps {
  /** attachments/ under the profile folder. */
  dir: string;
  /** The way to the parser: only the main process can start it. */
  link: { runParser(job: ParserJob): Promise<ParserReply> };
  vision?: VisionFallback;
  estimateTokens(text: string): number;
  settings(): Settings;
  now?(): Date;
  log: Log;
}

const GONE = 'This file is no longer kept, so it could not be read.';
const UNAVAILABLE = 'Reading documents is not available on this computer right now.';
const WRONG_ANSWER = 'The reader gave an answer that could not be used.';

const VISION_HEADING = '## Text read from the scanned pages by the picture model';

/** Why the picture model did not read the scanned pages, as the caller is told. */
const VISION_FAILURES: Readonly<Record<'no-vision-model' | 'failed' | 'budget', string>> = {
  'no-vision-model': 'no model that reads pictures is set up',
  failed: 'the model that reads pictures could not read them',
  budget: 'the limit set for this task has been reached',
};

function pagesPhrase(pages: number[]): string {
  const shown = pages.length > 30 ? `${pages.slice(0, 30).join(', ')} and ${pages.length - 30} more` : pages.join(', ');
  return `page${pages.length === 1 ? '' : 's'} ${shown}`;
}

/**
 * Quarantine, type checks, text extraction and previews for files from
 * outside. Everything this returns came out of a file somebody else made:
 * it is untrusted text, whoever asked for it frames it as data, and nothing
 * in it can approve or permit anything.
 */
export function createAttachmentService(deps: AttachmentServiceDeps): AttachmentService {
  const now = deps.now ?? ((): Date => new Date());
  const quarantine = createQuarantine({ dir: deps.dir, now, log: deps.log });
  const cache = createExtractCache({ dir: deps.dir, log: deps.log });
  // False after the main process says it cannot start a parser; true again after any answer from one.
  let reachable = true;

  const run = async (job: ParserJob): Promise<ParserReply> => {
    let reply: ParserReply;
    try {
      reply = await deps.link.runParser(job);
    } catch (err) {
      deps.log('the parser could not be asked', err);
      reply = { ok: false, reason: 'unavailable', message: UNAVAILABLE };
    }
    reachable = reply.ok || reply.reason !== 'unavailable';
    return reply;
  };

  const jobFor = (mode: ParserJob['mode'], sha256: string, declared: DeclaredFile): ParserJob => ({
    mode,
    sha256,
    declaredName: declared.name.slice(0, 255),
    ...(declared.mime !== undefined && declared.mime.length <= 100 ? { declaredMime: declared.mime } : {}),
  });

  /** The owner's size limit, read each time: it is a setting, not a constant (P-316). */
  const sizeRefusal = async (sha256: string): Promise<{ ok: false; reason: 'unavailable' | 'too-large'; message: string } | null> => {
    const size = await quarantine.size(sha256);
    if (size === null) return { ok: false, reason: 'unavailable', message: GONE };
    const tooLarge = tooLargeMessage(deps.settings(), size);
    return tooLarge === null ? null : { ok: false, reason: 'too-large', message: tooLarge };
  };

  /** Cuts the text to the allowance with the app's own estimator (P-312) and fills in the token count. */
  const bound = <T extends Extract<ExtractionResult, { ok: true }>>(result: T): T => {
    const bounded = boundText(result.text, EXTRACT_ALLOWANCE_TOKENS, deps.estimateTokens);
    const { truncated: _before, ...rest } = result;
    const omitted = (result.truncated?.omittedChars ?? 0) + (bounded.truncated?.omittedChars ?? 0);
    return { ...rest, text: bounded.text, approxTokens: bounded.approxTokens, ...(omitted > 0 ? { truncated: { omittedChars: omitted } } : {}) } as T;
  };

  const picturesStillKept = async (result: ExtractionResult): Promise<boolean> => {
    if (!result.ok || result.pageImages === undefined) return true;
    for (const image of result.pageImages) if ((await quarantine.size(image.sha256)) === null) return false;
    return true;
  };

  const parse = async (sha256: string, declared: DeclaredFile): Promise<ExtractionResult> => {
    const cached = await cache.get(sha256, declared);
    if (cached !== null && (await picturesStillKept(cached))) return cached;
    const reply = await run(jobFor('extract', sha256, declared));
    let result: ExtractionResult;
    if (!reply.ok) result = reply;
    else if (!('text' in reply)) result = { ok: false, reason: 'crash', message: WRONG_ANSWER };
    else {
      // Pictures of text-less pages were stored by the main process; they live as long as the file they came from.
      for (const image of reply.pageImages ?? []) await quarantine.adopt(image.sha256, sha256).catch((err: unknown) => deps.log('a page picture could not be recorded', err));
      result = bound(reply);
    }
    await cache.set(sha256, declared, result);
    return result;
  };

  return {
    available: () => reachable,

    put: (bytes, owner) => quarantine.put(bytes, owner),

    async sniff(sha256, declared): Promise<SniffResult> {
      const unknown: SniffResult = { detected: 'unknown', declared: null, mismatch: false, macro: false, encrypted: false, sizeBytes: (await quarantine.size(sha256)) ?? 0, sha256 };
      const reply = await run(jobFor('sniff', sha256, declared));
      if ('sniff' in reply && reply.sniff !== undefined) return reply.sniff;
      return unknown;
    },

    async extract(sha256, declared, opts): Promise<ExtractionResult> {
      const refusal = await sizeRefusal(sha256);
      if (refusal !== null) return refusal;
      const parsed = await parse(sha256, declared);
      if (!parsed.ok || parsed.textlessPages === undefined || parsed.textlessPages.length === 0) return parsed;

      // A scan: pages with no text layer. They are read by the picture model only when the caller is a run
      // that may spend on it and the owner left that switched on; otherwise the caller is told, in words.
      const textless = parsed.textlessPages;
      const cap = attachmentLimits(deps.settings()).visionPages;
      const images = (parsed.pageImages ?? []).slice(0, cap);
      const unread = (why: string): ExtractionResult => ({
        ...parsed,
        warnings: [...parsed.warnings, `The text of ${pagesPhrase(textless)} could not be read: ${textless.length === 1 ? 'it is a picture' : 'they are pictures'} of text, and ${why}.`],
      });
      if (opts?.vision === undefined) return unread('pictures are not read at this step');
      if (cap === 0) return unread('reading scanned pages with a picture model is switched off in the settings');
      if (deps.vision === undefined) return unread(VISION_FAILURES['no-vision-model']);
      if (images.length === 0) return unread('no picture of the page could be taken from the file');

      let read: Awaited<ReturnType<VisionFallback['readPages']>>;
      try {
        read = await deps.vision.readPages({ name: declared.name, pages: images, scope: opts.vision.scope, signal: opts.vision.signal });
      } catch (err) {
        deps.log('scanned pages could not be read', err);
        read = { ok: false, reason: 'failed' };
      }
      if (!read.ok) return unread(VISION_FAILURES[read.reason]);
      if (read.text.trim() === '') return unread('the model that reads pictures found no text on them');

      // What is said to have been read is what the reader reports it read, not what it was handed:
      // a page whose picture the model failed on must not be listed as read.
      const shown = images.map((image) => image.page);
      const failed = new Set((read.pagesFailed ?? []).filter((page) => shown.includes(page)));
      const readPages = (read.pagesRead ?? shown).filter((page) => shown.includes(page) && !failed.has(page));
      const skipped = textless.filter((page) => !shown.includes(page));
      const warnings = [...parsed.warnings];
      if (readPages.length > 0) warnings.push(`The text of ${pagesPhrase(readPages)} was read from pictures by a model, so it may contain mistakes.`);
      if (failed.size > 0) warnings.push(`The text of ${pagesPhrase([...failed])} could not be read: the model that reads pictures gave nothing back for ${failed.size === 1 ? 'it' : 'them'}.`);
      if (skipped.length > 0) warnings.push(`The text of ${pagesPhrase(skipped)} was not read: only ${cap} scanned page${cap === 1 ? ' is' : 's are'} read from one file.`);
      return bound({ ...parsed, text: `${parsed.text}\n\n${VISION_HEADING}\n\n${read.text.trim()}`, visionUsed: true, warnings });
    },

    async preview(sha256, declared): Promise<PreviewResult> {
      const refusal = await sizeRefusal(sha256);
      if (refusal !== null) return refusal;
      const reply = await run(jobFor('preview', sha256, declared));
      if (!reply.ok) return { ok: false, reason: reply.reason, message: reply.message };
      return 'doc' in reply ? reply : { ok: false, reason: 'crash', message: WRONG_ANSWER };
    },

    readOriginal: (sha256) => quarantine.readOriginal(sha256),

    isQuarantinedMail: (sha256) => quarantine.ownedByMail(sha256),

    async releaseOwner(owner): Promise<void> {
      // `deleted` holds every file nobody claims any more, the page pictures taken from scans among them.
      const deleted = await quarantine.releaseOwner(owner);
      await cache.forget(deleted);
      await deps.vision?.forget?.(deleted).catch((err: unknown) => deps.log('picture descriptions could not be removed', err));
    },
  };
}
