import { estimateTextTokens } from '../../providers/tokens';
import type { ExtractionResult } from '../../shared/attachments';

/**
 * Fills in how many tokens a parsed document is, with the app's one
 * estimator (register entry X-36). The parser child has no estimator and
 * answers 0; the page must not work a figure out from the length of the
 * text, so the main process does it here, before the result reaches the
 * page. A figure the parser's caller already set is kept.
 */
export function withTokenEstimate<T extends ExtractionResult>(result: T): T {
  if (!result.ok || result.approxTokens > 0) return result;
  return { ...result, approxTokens: estimateTextTokens(result.text) };
}
