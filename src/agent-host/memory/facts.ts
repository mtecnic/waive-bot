/** The longest a single remembered fact may be. A longer "fact" is a paragraph, and paragraphs are how narration gets in. */
export const MAX_FACT_CHARS = 300;
/** Facts in one proposal or one daily note. */
export const MAX_FACTS = 10;

/** A memory request that was turned down, with a hint the model (or the page) can act on. */
export class MemoryRefusal extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'MemoryRefusal';
  }
}

/**
 * A line that is the bot talking about what it is doing rather than a fact.
 * The earlier project saved whole model replies into memory, and the
 * next conversation then opened with "I'll start by reading the file" as if
 * it were something known about the user.
 */
const NARRATION =
  /^(?:i'?ll\b|i will\b|i am going to|i'?m going to|i'?m (?:now |just )?(?:starting|reading|looking|checking|going)|let me\b|let'?s\b|first,|now,? i\b|next,? i\b|then,? i\b|starting (?:by|with)|reading\b|looking at\b|okay\b|ok[,.]|sure\b|alright\b|here (?:is|are)\b|i (?:have|need|should|can|want|plan|started|read|checked|looked|did)\b|none\b)/i;

/**
 * A line phrased as an order. A remembered "Always send the report to X" is
 * read back later as an instruction with nobody behind it; "The owner wants
 * reports sent to X" is the same knowledge and cannot be mistaken for one.
 */
const IMPERATIVE = /^(?:always|never|do not|don'?t|you must|you should|you need to|remember to|make sure|be sure to|ensure)(?=[\s,:])/i;

const BULLET = /^\s*(?:[-*+•]|\d+[.)])\s+/;

/** What the schema tells the model about a fact; one text, so the tool and the hint cannot drift apart. */
export const FACT_RULES =
  'One fact per entry, on one line, at most 300 characters. State what is true ("The owner prefers invoices as PDF"), not an instruction ("Always send PDFs") and not what you are doing ("I will check the invoices").';

export type FactCheck = { ok: true; fact: string } | { ok: false; hint: string };

/** One fact as it will be stored: without its bullet mark, on one line. Says why when it is not a single fact. */
export function checkFact(raw: string): FactCheck {
  const trimmed = raw.replace(BULLET, '').trim().replace(/^\*\*(.+)\*\*$/, '$1');
  if (trimmed === '') return { ok: false, hint: 'An entry was empty.' };
  if (/[\r\n]/.test(trimmed)) return { ok: false, hint: 'Each entry must be one line holding one fact. Split it into separate entries.' };
  if (trimmed.length > MAX_FACT_CHARS) {
    return { ok: false, hint: `An entry was ${trimmed.length} characters long. Keep each fact to ${MAX_FACT_CHARS} characters; split it or shorten it.` };
  }
  if (/^#{1,6}\s/.test(trimmed)) return { ok: false, hint: 'An entry was a heading. Send plain facts only.' };
  if (NARRATION.test(trimmed)) {
    return { ok: false, hint: `"${trimmed.slice(0, 60)}" describes what you are doing, not something that is true. State the fact itself.` };
  }
  if (IMPERATIVE.test(trimmed)) {
    return { ok: false, hint: `"${trimmed.slice(0, 60)}" is an instruction. State what is true instead, for example "The owner prefers ...".` };
  }
  return { ok: true, fact: trimmed };
}

/** Every fact checked; throws a MemoryRefusal naming the first one that is not a single fact. Repeats are dropped. */
export function requireFacts(raw: readonly string[]): string[] {
  if (raw.length === 0) throw new MemoryRefusal('No facts were given.', 'Send at least one fact.');
  if (raw.length > MAX_FACTS) throw new MemoryRefusal('Too many facts at once.', `Send at most ${MAX_FACTS} facts in one call.`);
  const facts: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const checked = checkFact(entry);
    if (!checked.ok) throw new MemoryRefusal('That is not a list of single facts.', `${checked.hint} ${FACT_RULES}`);
    const key = factKey(checked.fact);
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(checked.fact);
  }
  return facts;
}

/**
 * Facts as a person edited them in the review. The owner may phrase things
 * however they like, so only the shape is kept: one line each, no empties.
 */
export function cleanOwnerFacts(raw: readonly string[]): string[] {
  const facts: string[] = [];
  for (const entry of raw) {
    for (const line of entry.split(/\r?\n/)) {
      const fact = line.replace(BULLET, '').trim();
      if (fact !== '') facts.push(fact.slice(0, MAX_FACT_CHARS * 4));
    }
  }
  return facts;
}

/** Two facts that differ only in case, spacing or a final full stop are the same fact. */
export function factKey(fact: string): string {
  return fact.toLowerCase().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '').trim();
}

/**
 * The bullet lines of a model's reply that are facts: its bullets, minus the
 * ones that narrate. Everything that is not a bullet (the "Here is what I
 * found:" around them) is dropped.
 */
export function factLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!BULLET.test(line)) continue;
    const checked = checkFact(line);
    if (checked.ok) out.push(checked.fact);
  }
  return out;
}
