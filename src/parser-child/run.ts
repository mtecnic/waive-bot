import type { DocFormat, ExtractionResult, ParserJob, ParserLimits, ParserReply, PreviewResult, SniffResult } from '../shared/attachments';
import type { BudgetProbes } from './budget';
import { MEMORY_MESSAGE, ParseFailure, createBudget } from './budget';
import { FAULT_MESSAGE, extractFormat } from './extract';
import type { PdfPageImage } from './pdf';
import { previewChars, previewFormat } from './preview';
import type { Sniffed } from './sniff';
import { blockedReason, sniffBytes } from './sniff';

/** What one job produces: the reply, and the pictures of text-less pages as bytes (the supervisor stores them). */
export interface JobOutcome {
  reply: ParserReply;
  pageImages?: PdfPageImage[];
}

function fail(reason: ParseFailure['reason'], message: string, sniff?: SniffResult): { ok: false; reason: ParseFailure['reason']; message: string; sniff?: SniffResult } {
  return { ok: false, reason, message, ...(sniff !== undefined ? { sniff } : {}) };
}

const OFFICE: ReadonlySet<string> = new Set(['docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt']);
const OLD_OFFICE: ReadonlySet<string> = new Set(['doc', 'xls', 'ppt']);

/** The reason a sniffed file is not read at all, or null when a reader may open it. */
function refusal(sniffed: Sniffed): { reason: ParseFailure['reason']; message: string } | null {
  const { sniff, failure } = sniffed;
  if ((sniff.detected === 'legacy-office' || OLD_OFFICE.has(sniff.detected)) && sniff.encrypted) return { reason: 'encrypted', message: 'This document is protected with a password, so it could not be read.' };
  // A container that could not be judged: the reason it could not (a bomb, a password) is the answer. A merely
  // broken one is "damaged" when it claimed to be a document, and an archive otherwise.
  if (failure !== undefined && (failure.reason !== 'malformed' || OFFICE.has(sniff.declared ?? ''))) return { reason: failure.reason, message: failure.message };
  return blockedReason(sniff.detected);
}

/**
 * One job, start to finish. Never throws: every way a hostile file can go
 * wrong inside this process that still leaves it running ends here as a
 * refusal with a reason. (The ways that do not leave it running are the
 * supervisor's to report.)
 */
export async function runJob(job: ParserJob, bytes: Uint8Array, limits: ParserLimits, probes?: Partial<BudgetProbes>): Promise<JobOutcome> {
  const budget = createBudget(limits, bytes.length, probes);
  let sniff: SniffResult | undefined;
  try {
    const sniffed = sniffBytes(bytes, job.declaredName, job.declaredMime, budget);
    sniff = sniffed.sniff;
    if (job.mode === 'sniff') return { reply: { ok: true, sniff } };

    const refused = refusal(sniffed);
    // Blocked kinds stop here: nothing below this line ever sees their bytes.
    if (refused !== null) return { reply: fail(refused.reason, refused.message, sniff) };
    const format = sniff.detected as DocFormat;

    if (job.mode === 'preview') {
      const doc = await previewFormat(format, bytes, sniffed, job, budget);
      if (previewChars(doc) > limits.maxOutputChars) throw new ParseFailure('too-large', 'This file holds more than a preview can show.');
      const reply: PreviewResult = { ok: true, doc };
      return { reply };
    }

    const extracted = await extractFormat(format, bytes, sniffed, job, budget);
    // Refused, not cut: a cut here would be a second, hidden truncation before the one the caller is told about.
    if (extracted.text.length > limits.maxOutputChars) throw new ParseFailure('too-large', 'This file holds more text than can be read from one file.');
    const warnings = [...extracted.warnings];
    if (sniff.mismatch) warnings.unshift('The name of this file does not match what it contains.');
    const reply: ExtractionResult = {
      ok: true,
      sniff,
      format,
      text: extracted.text,
      // The caller counts tokens with the app's own estimator; the parser has none.
      approxTokens: 0,
      ...(extracted.pages !== undefined ? { pages: extracted.pages } : {}),
      ...(extracted.textlessPages !== undefined ? { textlessPages: extracted.textlessPages } : {}),
      warnings,
    };
    return { reply, ...(extracted.pageImages !== undefined && extracted.pageImages.length > 0 ? { pageImages: extracted.pageImages } : {}) };
  } catch (err) {
    if (err instanceof ParseFailure) return { reply: fail(err.reason, err.message, sniff) };
    if (err instanceof RangeError) return { reply: fail('memory', MEMORY_MESSAGE, sniff) };
    return { reply: fail('malformed', FAULT_MESSAGE, sniff) };
  }
}
