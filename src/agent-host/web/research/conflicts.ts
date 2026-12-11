import { RESEARCH_LIMITS, TOPIC_STOPWORDS } from './rules';

/**
 * Cross-source conflicts (ledger row P-370): places where two sources state
 * a different figure for what looks like the same thing.
 *
 * The earlier project asked a model to find conflicts and trusted whatever
 * JSON came back. Here the check is plain code over the text, so the same
 * pages always give the same report and no page can talk its way out of
 * one. It is deliberately narrow: it sees figures (years, percentages,
 * amounts of money, counts with a unit word), not opinions, and it reports
 * a possible conflict for the bot to look into, never a verdict. The bot is
 * told to report disagreements of every kind itself as well.
 *
 * Every record starts with `reasoning`, like every judgement this module
 * hands out.
 */
export interface SourceConflict {
  reasoning: string;
  /** The numbers of the two sources, as listed. */
  sources: [number, number];
  /** What each one states, as written. A stranger's text: shown inside the data frame only. */
  values: [string, string];
  statements: [string, string];
}

type FigureKind = 'year' | 'percent' | 'money' | 'count';

interface Claim {
  source: number;
  kind: FigureKind;
  value: number;
  shown: string;
  /** The last telling word before the figure ("founded" in "founded in 1998"). */
  lead: string;
  /** For a count: the word after it ("employees"). */
  unit: string;
  /** The telling words of the sentence, without the lead. */
  words: Set<string>;
  sentence: string;
}

const MAX_SENTENCE_CHARS = 240;
const MAX_CLAIMS_PER_SOURCE = 400;

function tellingWords(text: string): string[] {
  const out: string[] = [];
  for (let word of text.toLowerCase().match(/[\p{L}][\p{L}'-]*/gu) ?? []) {
    word = word.replace(/'s$/, '');
    if (word.length < 3 || TOPIC_STOPWORDS.has(word)) continue;
    // Simple plurals are folded, so "employee" and "employees" are one word.
    if (word.length > 4 && word.endsWith('ies')) word = `${word.slice(0, -3)}y`;
    else if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);
    out.push(word);
  }
  return out;
}

const FIGURE = /([$€£]\s?)?(\d{1,3}(?:[,.\u00a0 ]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(\s?%|\s?(?:percent|per cent)\b)?(\s?(?:USD|EUR|GBP|dollars|euros|pounds)\b)?/giu;

function parseNumber(raw: string): number {
  const compact = raw.replace(/[\u00a0 ]/g, '');
  // "1,200" and "1.200" are thousands; "4.5" and "4,5" are decimals.
  if (/^\d{1,3}([,.]\d{3})+$/.test(compact)) return Number(compact.replace(/[,.]/g, ''));
  const grouped = /^(\d{1,3}(?:[,.]\d{3})+)[.,](\d+)$/.exec(compact);
  if (grouped !== null) return Number(`${(grouped[1] ?? '').replace(/[,.]/g, '')}.${grouped[2] ?? ''}`);
  return Number(compact.replace(',', '.'));
}

function claimsOf(source: number, text: string): Claim[] {
  const claims: Claim[] = [];
  for (const raw of text.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.replace(/\s+/g, ' ').trim();
    if (sentence.length < 12 || sentence.length > 600 || !/\d/.test(sentence)) continue;
    const all = tellingWords(sentence);
    for (const match of sentence.matchAll(FIGURE)) {
      const digits = match[2] ?? '';
      const value = parseNumber(digits);
      if (!Number.isFinite(value)) continue;
      const before = tellingWords(sentence.slice(0, match.index));
      const lead = before[before.length - 1];
      if (lead === undefined) continue;
      const after = sentence.slice(match.index + match[0].length);
      let kind: FigureKind;
      let unit = '';
      if (match[3] !== undefined) kind = 'percent';
      else if (match[1] !== undefined || match[4] !== undefined) kind = 'money';
      else if (/^\d{4}$/.test(digits) && value >= 1000 && value <= 2100) kind = 'year';
      else {
        kind = 'count';
        unit = tellingWords(after.slice(0, 40))[0] ?? '';
        // A bare number with no word after it ("page 3", "step 2") says too little to compare.
        if (unit === '') continue;
      }
      claims.push({
        source,
        kind,
        value,
        shown: match[0].trim(),
        lead,
        unit,
        words: new Set(all.filter((word) => word !== lead && word !== unit)),
        sentence: sentence.length > MAX_SENTENCE_CHARS ? `${sentence.slice(0, MAX_SENTENCE_CHARS)}…` : sentence,
      });
      if (claims.length >= MAX_CLAIMS_PER_SOURCE) return claims;
    }
  }
  return claims;
}

function shared(a: Set<string>, b: Set<string>): string[] {
  const out: string[] = [];
  for (const word of a) if (b.has(word)) out.push(word);
  return out;
}

/**
 * Possible conflicts between sources. Two statements are set against each
 * other when they give different figures of the same kind after the same
 * word and are otherwise about the same thing (they share at least two
 * more telling words). Each pair of sources is reported once per subject.
 */
export function findConflicts(sources: readonly { n: number; text: string }[], max: number = RESEARCH_LIMITS.maxConflicts): SourceConflict[] {
  const bySource = sources.map((source) => claimsOf(source.n, source.text));
  const conflicts: SourceConflict[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < bySource.length; i += 1) {
    for (let j = i + 1; j < bySource.length; j += 1) {
      for (const a of bySource[i] ?? []) {
        for (const b of bySource[j] ?? []) {
          if (a.kind !== b.kind || a.lead !== b.lead || a.unit !== b.unit || a.value === b.value) continue;
          const common = shared(a.words, b.words);
          if (common.length < 2) continue;
          // The same source saying both is not a disagreement between sources: if either one also states
          // the other's figure for this subject, the two agree somewhere and it is left alone.
          const agrees = (claims: Claim[], other: Claim): boolean => claims.some((c) => c.kind === other.kind && c.lead === other.lead && c.unit === other.unit && c.value === other.value);
          if (agrees(bySource[i] ?? [], b) || agrees(bySource[j] ?? [], a)) continue;
          const key = `${String(a.source)}|${String(b.source)}|${a.kind}|${a.lead}|${a.unit}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const what = a.kind === 'year' ? 'year' : a.kind === 'percent' ? 'percentage' : a.kind === 'money' ? 'amount' : 'number';
          conflicts.push({
            reasoning: `Both statements give a ${what} after the same word and share ${String(common.length)} more words, but the figures differ.`,
            sources: [a.source, b.source],
            values: [a.shown, b.shown],
            statements: [a.sentence, b.sentence],
          });
          if (conflicts.length >= max) return conflicts;
        }
      }
    }
  }
  return conflicts;
}
