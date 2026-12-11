import { RESEARCH_KINDS, TOPIC_STOPWORDS } from './rules';
import type { ResearchKind } from './rules';
import type { SourceScore } from './score';

/**
 * The research folder: `research/<slug>/` in the bot's own folder, holding
 * `brief.md` (what is being researched), `notes.md` (findings, appended by
 * checkpoints) and `sources.json` (every page that was looked at). The
 * files are the job's memory: a long job loses its conversation to
 * compaction, and goes on from the notes.
 *
 * This file is the folder's shapes and texts only. Reading and writing is
 * done by the tools, through the bot's own folder rules.
 */
export const RESEARCH_ROOT = 'research';
export const BRIEF_FILE = 'brief.md';
export const NOTES_FILE = 'notes.md';
export const SOURCES_FILE = 'sources.json';
export const REPORT_FILE = 'report.md';

const MAX_SLUG_CHARS = 40;

/** A folder name from a topic: lower case letters and digits, hyphens between. Never empty. */
export function researchSlug(topic: string): string {
  const slug = topic
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_SLUG_CHARS)
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'topic' : slug;
}

/** `research/<slug>` and nothing else: what a checkpoint accepts as a folder. */
export const RESEARCH_FOLDER_PATTERN = /^research\/[a-z0-9][a-z0-9-]{0,47}$/;

/** A topic's distinctive words: lower case, hyphenated compounds kept whole, simple plurals folded. */
export function topicWords(text: string): Set<string> {
  const out = new Set<string>();
  for (let word of text.toLowerCase().match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) ?? []) {
    word = word.replace(/'s$/, '');
    if (word.length < 2 || TOPIC_STOPWORDS.has(word)) continue;
    if (word.length > 4 && word.endsWith('ies')) word = `${word.slice(0, -3)}y`;
    else if (word.length > 2 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);
    out.add(word);
  }
  return out;
}

/**
 * Is `requested` the research already under way on `current`? At least
 * three quarters of the shorter topic's words are in the other one, so the
 * owner's request word for word and the bot's short name for it still
 * match, and a new topic that shares a word or two does not. With nothing
 * to compare it counts as the same.
 */
export function sameTopic(current: string, requested: string): boolean {
  const a = topicWords(current);
  const b = topicWords(requested);
  if (a.size === 0 || b.size === 0) return true;
  let shared = 0;
  for (const word of b) if (a.has(word)) shared += 1;
  return shared * 4 >= Math.min(a.size, b.size) * 3;
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export function briefText(input: { topic: string; kind: ResearchKind; kindReasoning: string; constraints: string; started: Date }): string {
  return (
    '# Research brief\n\n' +
    `**Topic**: ${oneLine(input.topic, 500)}\n\n` +
    `**Kind**: ${input.kind} (${input.kindReasoning})\n\n` +
    `**Constraints**: ${input.constraints.trim() === '' ? 'None given' : oneLine(input.constraints, 1000)}\n\n` +
    `**Started**: ${input.started.toISOString().slice(0, 16).replace('T', ' ')} UTC\n\n` +
    '**Status**: in progress\n'
  );
}

/** The topic a brief names; '' when it names none. */
export function briefTopic(content: string): string {
  return /^\*\*Topic\*\*:[ \t]*(.*)$/m.exec(content)?.[1]?.trim() ?? '';
}

export function briefKind(content: string): ResearchKind | undefined {
  const named = /^\*\*Kind\*\*:[ \t]*([a-z]+)/m.exec(content)?.[1];
  return RESEARCH_KINDS.find((kind) => kind === named);
}

export const NOTES_HEADER = '# Research notes\n\nFindings are appended here by research_checkpoint. Read this file back before writing the report.\n';

/** One page that was looked at. `score` is absent for a source a checkpoint named without a search. */
export interface SourceRecord {
  n: number;
  url: string;
  title: string;
  /** ISO date the source was first listed. */
  found: string;
  /** Whether its text was read, and if not, why (in the app's words). */
  read: boolean;
  note?: string;
  score?: SourceScore;
}

export interface SourcesFile {
  topic: string;
  sources: SourceRecord[];
}

/** Reads `sources.json` leniently: the bot can edit the file, so anything that is not a source is dropped. */
export function parseSources(text: string, topic: string): SourcesFile {
  const out: SourcesFile = { topic, sources: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  if (typeof raw !== 'object' || raw === null) return out;
  const file = raw as Record<string, unknown>;
  if (typeof file['topic'] === 'string' && file['topic'] !== '') out.topic = file['topic'];
  if (!Array.isArray(file['sources'])) return out;
  for (const item of file['sources'] as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const s = item as Record<string, unknown>;
    if (typeof s['url'] !== 'string' || s['url'] === '') continue;
    out.sources.push({
      n: out.sources.length + 1,
      url: s['url'],
      title: typeof s['title'] === 'string' ? s['title'] : '',
      found: typeof s['found'] === 'string' ? s['found'] : '',
      read: s['read'] === true,
      ...(typeof s['note'] === 'string' ? { note: s['note'] } : {}),
      ...(typeof s['score'] === 'object' && s['score'] !== null ? { score: s['score'] as SourceScore } : {}),
    });
  }
  return out;
}

/** Adds sources that are not listed yet (by address) and returns the records of all that were asked for, in order. */
export function mergeSources(file: SourcesFile, incoming: readonly Omit<SourceRecord, 'n'>[]): SourceRecord[] {
  const out: SourceRecord[] = [];
  for (const source of incoming) {
    const title = oneLine(source.title, 160);
    const have = file.sources.find((existing) => existing.url === source.url);
    if (have !== undefined) {
      // A later look that read the page replaces an earlier one that did not.
      if (source.read && !have.read) {
        have.read = true;
        delete have.note;
      }
      if (have.title === '' && title !== '') have.title = title;
      if (have.score === undefined && source.score !== undefined) have.score = source.score;
      out.push(have);
      continue;
    }
    const record: SourceRecord = { ...source, title, n: file.sources.length + 1 };
    file.sources.push(record);
    out.push(record);
  }
  return out;
}

export const sourcesText = (file: SourcesFile): string => `${JSON.stringify(file, null, 2)}\n`;

export function checkpointEntry(input: { at: Date; phase: string; findings: string; urls: readonly string[]; conflicts: readonly string[]; confidence?: number }): string {
  const lines = ['', '---', `### Checkpoint [${input.at.toISOString().slice(0, 16).replace('T', ' ')} UTC] (${oneLine(input.phase, 40) || 'gather'})`, input.findings, ''];
  if (input.conflicts.length > 0) {
    lines.push('**Sources disagree**:');
    for (const conflict of input.conflicts) lines.push(`  - ${oneLine(conflict, 500)}`);
    lines.push('');
  }
  if (input.confidence !== undefined) lines.push(`**Confidence**: ${String(Math.round(input.confidence * 100))}%`, '');
  lines.push('**Sources**:');
  if (input.urls.length === 0) lines.push('  - (none named)');
  for (const url of input.urls) lines.push(`  - ${oneLine(url, 2048)}`);
  return `${lines.join('\n')}\n`;
}
