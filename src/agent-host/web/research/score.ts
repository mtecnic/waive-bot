import { KIND_SIGNALS, RESEARCH_SCORING } from './rules';
import type { ResearchKind } from './rules';

/**
 * One search result's rank, with the reason first. Every record this module
 * hands out that states a judgement starts with `reasoning`: a reader (a
 * person or a model writing such a record) decides why before it commits to
 * the verdict. The earlier project learned that the hard way: with the
 * boolean first, its classifier wrote "true" and then a reason that said
 * the opposite.
 */
export interface SourceScore {
  reasoning: string;
  composite: number;
  authority: number;
  relevance: number;
  recency: number;
  quality: number;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const clamp = (n: number, low: number, high: number): number => Math.max(low, Math.min(high, n));

function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** True for the name itself and for anything under it: `news.bbc.com` is under `bbc.com`, `notbbc.com` is not. */
const isUnder = (host: string, name: string): boolean => host === name || host.endsWith(`.${name}`);

export function authorityOf(url: string): { score: number; why: string } {
  const host = hostOfUrl(url);
  if (host === '') return { score: RESEARCH_SCORING.unknownHost, why: 'the address could not be read' };
  // The earlier scorer tested whether a known name appeared anywhere in the host, so "gov" matched
  // "governmentjobs.example". Here a name counts only as the host or a parent of it.
  for (const [name, score] of Object.entries(RESEARCH_SCORING.authorityHosts)) {
    if (isUnder(host, name)) return { score, why: `${name} is a known source` };
  }
  for (const [suffix, score] of RESEARCH_SCORING.authoritySuffixes) {
    if (host.endsWith(suffix)) return { score, why: `a ${suffix} site` };
  }
  return { score: RESEARCH_SCORING.unknownHost, why: 'an unknown site' };
}

function relevanceOf(title: string, snippet: string, query: string): { score: number; matched: number; terms: number } {
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term !== '');
  if (terms.length === 0) return { score: 0, matched: 0, terms: 0 };
  const t = title.toLowerCase();
  const s = snippet.toLowerCase();
  const inTitle = terms.filter((term) => t.includes(term)).length;
  const inSnippet = terms.filter((term) => s.includes(term)).length;
  const r = RESEARCH_SCORING.relevance;
  let score = (inTitle / terms.length) * r.titleShare + (inSnippet / terms.length) * r.snippetShare;
  const phrase = terms.join(' ');
  if (t.includes(phrase)) score += r.phraseInTitle;
  else if (s.includes(phrase)) score += r.phraseInSnippet;
  return { score: Math.min(score, 1), matched: terms.filter((term) => t.includes(term) || s.includes(term)).length, terms: terms.length };
}

function recencyOf(text: string, thisYear: number): { score: number; year?: number } {
  let newest: number | undefined;
  for (const match of text.matchAll(/\b(19|20)\d{2}\b/g)) {
    const year = Number(match[0]);
    // A year in the future is not a date of writing.
    if (year <= thisYear && (newest === undefined || year > newest)) newest = year;
  }
  if (newest !== undefined) {
    const age = thisYear - newest;
    return { score: RESEARCH_SCORING.recencyByAge[age] ?? RESEARCH_SCORING.recencyOlder, year: newest };
  }
  const lower = text.toLowerCase();
  if (RESEARCH_SCORING.recencyWords.some((word) => new RegExp(`\\b${word}\\b`).test(lower))) return { score: RESEARCH_SCORING.recencyWordScore };
  return { score: RESEARCH_SCORING.recencyUnknown };
}

function qualityOf(text: string): number {
  const lower = text.toLowerCase();
  let score: number = RESEARCH_SCORING.qualityBase;
  for (const group of RESEARCH_SCORING.qualityWords) if (group.words.some((word) => lower.includes(word))) score += group.add;
  for (const word of RESEARCH_SCORING.lowQualityWords) if (lower.includes(word)) score -= RESEARCH_SCORING.lowQualityPenalty;
  return clamp(score, 0.1, 1);
}

/**
 * Ranks one result from what the search service said about it. Nothing is
 * fetched. The title and the excerpt are a stranger's words: they are
 * counted, never quoted, so `reasoning` holds only the app's own words, the
 * site's name and numbers.
 */
export function scoreSource(result: { title: string; url: string; snippet: string }, query: string, now: Date): SourceScore {
  const authority = authorityOf(result.url);
  const relevance = relevanceOf(result.title, result.snippet, query);
  const recency = recencyOf(`${result.title} ${result.snippet} ${result.url}`, now.getUTCFullYear());
  const quality = qualityOf(`${result.title} ${result.snippet}`);
  const w = RESEARCH_SCORING.weights;
  const composite = authority.score * w.authority + relevance.score * w.relevance + recency.score * w.recency + quality * w.quality;
  const reasoning = [
    authority.why,
    `${String(relevance.matched)} of ${String(relevance.terms)} search words appear in its title or excerpt`,
    recency.year !== undefined ? `the newest year it names is ${String(recency.year)}` : 'it names no year',
  ].join('; ');
  return { reasoning, composite: round3(composite), authority: round3(authority.score), relevance: round3(relevance.score), recency: round3(recency.score), quality: round3(quality) };
}

/** What kind of research a topic asks for, when the bot did not say. The reason comes first. */
export function classifyTopic(topic: string): { reasoning: string; kind: ResearchKind } {
  const words = new Set(topic.toLowerCase().match(/[\p{L}\p{N}.]+/gu) ?? []);
  for (const signal of KIND_SIGNALS) {
    const hit = signal.words.find((word) => words.has(word));
    if (hit !== undefined) return { reasoning: `${signal.why} (it contains "${hit}")`, kind: signal.kind };
  }
  return { reasoning: 'the topic asks what is known about one subject', kind: 'investigate' };
}
