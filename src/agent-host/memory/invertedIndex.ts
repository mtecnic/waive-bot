import type { MemoryScopeId, MemorySearchHit } from '../../shared/memory';

export interface IndexedFile {
  scope: MemoryScopeId;
  path: string;
  content: string;
  hash: string;
}

/** Full-text search over memory files. `sync` brings the index in step with the files it is given (by hash). */
export interface MemoryIndex {
  sync(files: IndexedFile[]): void;
  search(scope: MemoryScopeId, query: string, limit: number): MemorySearchHit[];
}

export const SNIPPET_CHARS = 240;
export const MAX_QUERY_TERMS = 12;

/** Lowercase words without accents, so "cafe" finds "Café". The same rule cuts files and queries. */
export function tokenize(text: string): string[] {
  const plain = text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
  return plain.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The words of a query, without repeats, capped so a pasted paragraph is not a thousand lookups. */
export function queryTerms(query: string): string[] {
  return [...new Set(tokenize(query))].slice(0, MAX_QUERY_TERMS);
}

/** The lines of a file worth indexing, with their 1-based line numbers. */
export function indexableLines(content: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const text = (lines[i] ?? '').trim();
    if (text !== '') out.push({ line: i + 1, text });
  }
  return out;
}

export function snippetOf(text: string): string {
  return text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS - 1)}…` : text;
}

export const fileKey = (scope: string, path: string): string => `${scope}\n${path}`;

interface IndexedLine {
  scope: MemoryScopeId;
  path: string;
  line: number;
  text: string;
  /** Word -> how often it occurs in this line. */
  words: Map<string, number>;
}

/**
 * The fallback when node:sqlite is missing: a plain in-memory index of
 * lines, rebuilt from the files. Memory is a few small Markdown files, so a
 * scan over their lines is fast enough; what matters is that it answers the
 * same questions as the FTS index (one test suite runs against both).
 */
export function createInvertedIndex(): MemoryIndex {
  const files = new Map<string, { hash: string; lines: IndexedLine[] }>();

  return {
    sync(next) {
      const keep = new Set<string>();
      for (const file of next) {
        const key = fileKey(file.scope, file.path);
        keep.add(key);
        if (files.get(key)?.hash === file.hash) continue;
        const lines = indexableLines(file.content).map(({ line, text }): IndexedLine => {
          const words = new Map<string, number>();
          for (const word of tokenize(text)) words.set(word, (words.get(word) ?? 0) + 1);
          return { scope: file.scope, path: file.path, line, text, words };
        });
        files.set(key, { hash: file.hash, lines });
      }
      for (const key of [...files.keys()]) if (!keep.has(key)) files.delete(key);
    },

    search(scope, query, limit) {
      const terms = queryTerms(query);
      if (terms.length === 0 || limit <= 0) return [];
      const candidates: IndexedLine[] = [];
      for (const file of files.values()) {
        for (const line of file.lines) if (line.scope === scope || line.scope === 'shared') candidates.push(line);
      }
      // A word found in few lines says more than one found in all of them.
      const matchesOf = (line: IndexedLine, term: string): number => {
        let n = 0;
        for (const [word, times] of line.words) if (word.startsWith(term)) n += times;
        return n;
      };
      const weight = new Map<string, number>();
      for (const term of terms) {
        const containing = candidates.reduce((sum, line) => sum + (matchesOf(line, term) > 0 ? 1 : 0), 0);
        weight.set(term, Math.log(1 + candidates.length / (1 + containing)) + 0.1);
      }
      const hits: MemorySearchHit[] = [];
      for (const line of candidates) {
        let score = 0;
        for (const term of terms) {
          const n = matchesOf(line, term);
          if (n > 0) score += (weight.get(term) ?? 0) * (1 + Math.log(n));
        }
        if (score > 0) hits.push({ scope: line.scope, path: line.path, snippet: snippetOf(line.text), score, line: line.line });
      }
      hits.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0)));
      return hits.slice(0, limit);
    },
  };
}
