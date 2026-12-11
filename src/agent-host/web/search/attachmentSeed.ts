/**
 * Search with attachments (ledger row P-369): what a picture was described
 * as, and the telling words of a document, can seed a search query, so
 * "find out more about this" works on a file. Everything that goes in is
 * untrusted text from a file; what comes out is only ever a search query
 * (bounded, one line), never an instruction.
 *
 * Ported from the earlier project's attachment context extractor: words are
 * counted, common ones dropped, names and abbreviations weighted up, and
 * the top few are added after what was asked. Three things differ on
 * purpose. The words are returned as a list as well, so the owner is shown
 * exactly what was sent. A seed word is letters, digits and hyphens only,
 * so a file cannot smuggle a search operator ("site:", quotes, a minus) or
 * a line break into the query. And the order is fixed (the original took
 * its names from an unordered set, so the same file gave different
 * queries on different runs).
 */
export interface AttachmentSeedInput {
  /** What the bot asked to search for. */
  query: string;
  /** Descriptions a vision model wrote of pictures in the conversation. Untrusted. */
  imageDescriptions?: readonly string[];
  /** Text extracted from documents in the conversation. Untrusted. */
  documentTexts?: readonly string[];
  /** The longest query the result may be. */
  maxChars: number;
}

/** The limits and weights, as data. */
export const SEED_RULES = {
  /** Words taken from one picture's description. */
  imageWords: 5,
  /** Words taken from the documents together. */
  documentWords: 5,
  /** Names and abbreviations put first among a document's words. */
  leadingNames: 3,
  /** What a word counts extra for when the document also writes it as a name or an abbreviation. */
  nameBoost: 3,
  /** Only this much of a document is counted; the telling words of a file are in its first pages. */
  maxDocumentChars: 200_000,
  minWordLength: 3,
  maxWordLength: 40,
} as const;

const STOPWORDS: ReadonlySet<string> = new Set(
  (
    'the a an and or but in on at to for of with by from as is was are were been be have has had do does did will would should ' +
    'could may might can this that these those it they them their we you your our i me my not no yes its also than then there ' +
    'here which who what when where how why all any each more most other some such only own same very just into over under'
  ).split(' '),
);

/** A word as it may go into a query: letters, digits and inner hyphens. Null when nothing usable is left. */
function cleanWord(raw: string): string | null {
  const word = raw
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}-]+/gu, '')
    .replace(/^-+|-+$/g, '');
  if (word.length < SEED_RULES.minWordLength || word.length > SEED_RULES.maxWordLength) return null;
  if (STOPWORDS.has(word.toLowerCase())) return null;
  return word;
}

/** The first few usable words of a short description, in the order they were written. */
export function descriptionKeywords(text: string, max: number = SEED_RULES.imageWords): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of text.split(/[,\s]+/)) {
    const word = cleanWord(part);
    if (word === null || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    out.push(word);
    if (out.length >= max) break;
  }
  return out;
}

/** The telling words of a document: its most frequent words, names and abbreviations weighted up and put first. */
export function documentKeywords(text: string, max = 10): string[] {
  const body = text.slice(0, SEED_RULES.maxDocumentChars);
  const counts = new Map<string, number>();
  for (const match of body.toLowerCase().matchAll(/[\p{L}][\p{L}\p{N}-]*/gu)) {
    const word = cleanWord(match[0]);
    if (word !== null) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  // Names (a capital then lower case) and abbreviations (two to six capitals), in the order they first appear.
  const names: string[] = [];
  const seenNames = new Set<string>();
  for (const match of body.matchAll(/\b(?:\p{Lu}\p{Ll}+|\p{Lu}{2,6})\b/gu)) {
    const word = cleanWord(match[0]);
    if (word === null) continue;
    const key = word.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    names.push(word);
    const count = counts.get(key);
    // Only a name the document comes back to is weighted up. The original boosted every capitalised word,
    // so the first word of each sentence ("Dear", "Thank") outranked what the document was about.
    if (count !== undefined && count >= 2) counts.set(key, count + SEED_RULES.nameBoost);
  }
  // Highest count first; equal counts keep the order of first appearance (Map order), so the result is stable.
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([word]) => word);
  // The repeated names lead, written as the document writes them.
  const leading = names.filter((name) => (counts.get(name.toLowerCase()) ?? 0) >= 2 + SEED_RULES.nameBoost).slice(0, SEED_RULES.leadingNames);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const word of [...leading, ...ranked]) {
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= max) break;
  }
  return out;
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The query with words from the attachments added after it. What the bot
 * asked for always comes first and is never cut to make room for a seed
 * word; a word that does not fit whole is left out.
 */
export function seedQueryFromAttachments(input: AttachmentSeedInput): { query: string; added: string[] } {
  const max = Math.max(0, Math.floor(input.maxChars));
  const base = oneLine(input.query).slice(0, max);
  const have = new Set(base.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []);
  const candidates: string[] = [];
  // The first picture is usually the one meant; every further one adds less and costs query length.
  const firstPicture = (input.imageDescriptions ?? []).find((text) => text.trim() !== '');
  if (firstPicture !== undefined) candidates.push(...descriptionKeywords(firstPicture));
  const documents = (input.documentTexts ?? []).filter((text) => text.trim() !== '');
  if (documents.length > 0) candidates.push(...documentKeywords(documents.join('\n')).slice(0, SEED_RULES.documentWords));

  const added: string[] = [];
  let query = base;
  for (const word of candidates) {
    const key = word.toLowerCase();
    if (have.has(key)) continue;
    const next = query === '' ? word : `${query} ${word}`;
    if (next.length > max) continue;
    have.add(key);
    added.push(word);
    query = next;
  }
  return { query, added };
}
