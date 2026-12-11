import { estimateTextTokens } from '../../../providers/tokens';
import { RESEARCH_LIMITS } from './rules';

/**
 * Lines that carry what research is after: headings, list items, table
 * rows, and anything with a figure, a quotation or an address.
 */
const SIGNAL_LINE = /^\s*(?:#{1,6}\s|[-*+]\s|\p{Nd}+[.)]\s|\|)|\p{Nd}|["\u201c\u2018']|https?:\/\//u;

const LINE_BREAK = /\r\n|[\n\r\v\f\u2028\u2029]/;

/**
 * Makes findings fit the notes without a model call. Structure and signal
 * (headings, bullets, numbers, quotes, addresses) are kept; filler prose is
 * dropped, longest line first, until the text fits. Order is preserved and
 * a kept line is never cut.
 *
 * The lesson from the earlier project: its first version cut the middle out
 * of long findings (head plus tail). The notes file is the only memory a
 * long research job has once the conversation is compacted, so whatever was
 * in the middle of a batch was lost for good. The cut survives only as the
 * last resort, for one enormous line that no filtering can shrink.
 */
export function compressFindings(text: string, budget: number = RESEARCH_LIMITS.checkpointChars): string {
  if (text.length <= budget) return text;
  const lines = text.split(LINE_BREAK);
  if (lines[lines.length - 1] === '') lines.pop();
  const filler: number[] = [];
  lines.forEach((line, i) => {
    if (line.trim() !== '' && !SIGNAL_LINE.test(line)) filler.push(i);
  });
  // Longest first: the most characters saved per line lost. The sort is stable, so equal lengths keep their order.
  filler.sort((a, b) => (lines[b]?.length ?? 0) - (lines[a]?.length ?? 0));
  const dropped = new Set<number>();
  let size = text.length;
  for (const i of filler) {
    if (size <= budget) break;
    size -= (lines[i]?.length ?? 0) + 1;
    dropped.add(i);
  }
  let result = lines.filter((_, i) => !dropped.has(i)).join('\n');
  if (dropped.size > 0) result += `\n[... ${String(dropped.size)} low-signal ${dropped.size === 1 ? 'line' : 'lines'} left out ...]`;
  if (result.length > budget * 1.5) {
    const head = Math.max(0, budget - 900);
    result = `${result.slice(0, head)}\n[... cut here: the findings were too long to keep whole ...]\n${result.slice(-800)}`;
  }
  return result;
}

/**
 * One source's text cut to its budget in tokens, as the app's one estimator
 * counts them, and to a ceiling in characters as well. The longest
 * beginning that fits is kept (found by halving: the estimate never goes
 * down when text is added), then cut back to a line end where one is near.
 */
export function fitToTokens(text: string, maxTokens: number, maxChars: number): { text: string; truncated: boolean } {
  const ceiling = Math.max(0, Math.min(text.length, Math.floor(maxChars)));
  if (ceiling === text.length && estimateTextTokens(text) <= maxTokens) return { text, truncated: false };
  let low = 0;
  let high = ceiling;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTextTokens(text.slice(0, middle)) <= maxTokens) low = middle;
    else high = middle - 1;
  }
  // Not in the middle of a character that takes two places.
  const code = low > 0 ? text.charCodeAt(low - 1) : 0;
  if (code >= 0xd800 && code <= 0xdbff) low -= 1;
  return fitToBudget(text, low);
}

/**
 * One source's text cut to its budget, at a line end where there is one.
 * Says so when it cut, so half a page is never taken for the whole.
 */
export function fitToBudget(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const cut = text.slice(0, Math.max(0, maxChars));
  const lineEnd = cut.lastIndexOf('\n');
  // A line end in the last fifth is close enough to cut there; otherwise the text is one long run and is cut where it stands.
  const kept = lineEnd > maxChars * 0.8 ? cut.slice(0, lineEnd) : cut;
  return { text: kept.trimEnd(), truncated: true };
}
