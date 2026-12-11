import { factKey } from './facts';

/**
 * The one section of a curated file that the app writes (through a reviewed
 * proposal). Everything outside it is the owner's own writing and is never
 * rewritten, trimmed or reordered by the app.
 */
export const APP_HEADER = '## Learned from conversations';
const APP_HEADER_RE = /^##\s*Learned from conversations\s*$/i;
const HEADER_RE = /^(#{2,6})\s+\S/;
const BULLET_RE = /^\s*[-*+]\s+(\S.*)$/;

export interface Section {
  /** The header line, or null for what comes before the first header. */
  header: string | null;
  level: number;
  /** True for the app's section and anything nested under it. */
  app: boolean;
  /** Exactly as written: joining every `raw` with a newline gives the file back. */
  raw: string;
}

export function splitSections(text: string): Section[] {
  const blocks: { header: string | null; level: number; app: boolean; lines: string[] }[] = [{ header: null, level: 0, app: false, lines: [] }];
  let parentApp = false;
  for (const line of text.split('\n')) {
    const match = HEADER_RE.exec(line);
    const last = blocks[blocks.length - 1];
    if (match === null || last === undefined) {
      last?.lines.push(line);
      continue;
    }
    const level = (match[1] ?? '##').length;
    let app: boolean;
    if (level === 2) {
      app = APP_HEADER_RE.test(line.trim());
      parentApp = app;
    } else {
      app = parentApp;
    }
    blocks.push({ header: line.trim(), level, app, lines: [line] });
  }
  return blocks.map((block) => ({ header: block.header, level: block.level, app: block.app, raw: block.lines.join('\n') }));
}

/** The facts in the app's section, oldest first. */
export function appFacts(text: string): string[] {
  const facts: string[] = [];
  for (const section of splitSections(text)) {
    if (!section.app) continue;
    for (const line of section.raw.split('\n')) {
      const match = BULLET_RE.exec(line);
      if (match?.[1] !== undefined) facts.push(match[1].trim());
    }
  }
  return facts;
}

/** Characters taken by the app's section. */
export function appChars(text: string): number {
  return splitSections(text)
    .filter((section) => section.app)
    .reduce((sum, section) => sum + section.raw.length + 1, 0);
}

const bullets = (facts: readonly string[]): string => facts.map((fact) => `- ${fact}`).join('\n');

/** Where the app's section starts and ends among the sections, or null when the file has none. */
function appRange(sections: Section[]): { start: number; end: number } | null {
  const start = sections.findIndex((section) => section.app && section.level === 2);
  if (start < 0) return null;
  let end = start;
  while (sections[end + 1]?.app === true && (sections[end + 1]?.level ?? 0) > 2) end += 1;
  return { start, end };
}

/** A file that opens with a header has an empty head; it must not add a blank first line when the file is put back together. */
const join = (sections: Section[]): string =>
  sections
    .filter((section, index) => !(index === 0 && section.header === null && section.raw === ''))
    .map((section) => section.raw)
    .join('\n');

/** The file with `facts` added at the end of the app's section (created at the end of the file when missing). */
export function withAppended(text: string, facts: readonly string[]): string {
  if (facts.length === 0) return text;
  const sections = splitSections(text);
  const range = appRange(sections);
  if (range === null) {
    const body = text.replace(/\s+$/, '');
    return `${body}${body === '' ? '' : '\n\n'}${APP_HEADER}\n${bullets(facts)}\n`;
  }
  const before = join(sections.slice(0, range.end + 1)).replace(/\s+$/, '');
  const after = join(sections.slice(range.end + 1));
  return `${before}\n${bullets(facts)}\n${after === '' ? '' : `\n${after}`}`;
}

/** The file with the app's section holding exactly `facts`. The owner's sections keep every byte. */
export function withAppFacts(text: string, facts: readonly string[]): string {
  const sections = splitSections(text);
  const range = appRange(sections);
  if (range === null) return withAppended(text, facts);
  const before = join(sections.slice(0, range.start)).replace(/\s+$/, '');
  const after = join(sections.slice(range.end + 1))
    .replace(/^\n+/, '')
    .replace(/\s+$/, '');
  const section = facts.length === 0 ? '' : `${APP_HEADER}\n${bullets(facts)}`;
  // Only the blank lines between sections are normalised; the text of the owner's sections is untouched.
  const pieces = [before, section, after].filter((piece) => piece !== '');
  return pieces.length === 0 ? '' : `${pieces.join('\n\n')}\n`;
}

/**
 * What a tidy-up keeps of the app's facts: one of each (the newest wording
 * wins its place), and then the newest that fit in `targetChars`. Nothing is
 * rewritten or merged by a model; the owner sees exactly which lines go.
 */
export function tidyFacts(facts: readonly string[], targetChars: number): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (let i = facts.length - 1; i >= 0; i -= 1) {
    const fact = facts[i];
    if (fact === undefined) continue;
    const key = factKey(fact);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.unshift(fact);
  }
  let size = unique.reduce((sum, fact) => sum + fact.length + 3, 0);
  while (unique.length > 1 && size > targetChars) {
    const dropped = unique.shift();
    size -= (dropped?.length ?? 0) + 3;
  }
  return unique;
}

/** Line-level difference, as lines starting with "+ " or "- ". Enough to show which facts come and go. */
export function lineDiff(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  // Longest common subsequence. Memory files are capped at a few hundred lines, so the table stays small.
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] = a[i] === b[j] ? (table[(i + 1) * cols + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) {
      out.push(`- ${a[i] ?? ''}`);
      i += 1;
    } else {
      out.push(`+ ${b[j] ?? ''}`);
      j += 1;
    }
  }
  for (; i < a.length; i += 1) out.push(`- ${a[i] ?? ''}`);
  for (; j < b.length; j += 1) out.push(`+ ${b[j] ?? ''}`);
  // Blank lines that only moved are noise in a list of facts.
  return out.filter((line) => line.slice(2).trim() !== '').join('\n');
}

/** Of the room, at most this share goes to the owner's own sections while newer learned facts wait. */
const OWNER_SHARE = 0.6;
/** Room kept for the line saying that more exists. */
const NOTE_ROOM = 90;
/** A section is shown in part only when at least this much of it fits. */
const MIN_PART_CHARS = 120;
const MORE_NOTE = '(There is more in memory than is shown here: memory_search finds the rest.)';

const TITLES: Record<string, string> = {
  'SOUL.md': 'Who you are',
  'USER.md': 'About the owner',
  'MEMORY.md': 'What is known',
};

interface Unit {
  file: number;
  order: number;
  text: string;
  chosen: boolean;
  part?: string;
}

/**
 * The part of a scope's curated memory that goes into a prompt.
 *
 * Everything when it fits. Otherwise the newest wins: within each file the
 * owner's sections are picked from the last one written back to the first,
 * and learned facts from the newest back, so what was just learned is what
 * the bot sees. (The earlier project showed the first 3,000
 * characters, which hid exactly that.) The owner's own writing is favoured:
 * it is picked first, but only up to a share of the room while learned
 * facts are waiting, so a long hand-written file cannot crowd out
 * everything recent.
 *
 * Learned facts are listed newest first; the owner's sections keep the
 * order they have in the file. Daily logs are never included.
 */
export function sliceForPrompt(files: readonly { path: string; content: string }[], budgetChars: number): string {
  const present = files.filter(({ content: body }) => body.trim() !== '');
  if (present.length === 0 || budgetChars <= 0) return '';

  const owner: Unit[] = [];
  const learned: { file: number; fact: string; chosen: boolean }[] = [];
  present.forEach((file, index) => {
    let order = 0;
    for (const section of splitSections(file.content)) {
      if (section.app) continue;
      const text = section.raw.replace(/\s+$/, '').replace(/^\n+/, '');
      if (text.trim() !== '') owner.push({ file: index, order: order++, text, chosen: false });
    }
    for (const fact of appFacts(file.content)) learned.push({ file: index, fact, chosen: false });
  });

  const titleOf = (index: number): string => `## ${TITLES[present[index]?.path ?? ''] ?? present[index]?.path ?? 'Notes'}`;
  const titleCost = present.reduce((sum, _file, index) => sum + titleOf(index).length + 2, 0);
  const LEARNED_LABEL = 'Learned from conversations (newest first):';

  const render = (): string => {
    const parts: string[] = [];
    present.forEach((_file, index) => {
      const shown = owner.filter((unit) => unit.file === index && (unit.chosen || unit.part !== undefined)).sort((a, b) => a.order - b.order);
      const facts = learned.filter((entry) => entry.file === index && entry.chosen).reverse();
      if (shown.length === 0 && facts.length === 0) return;
      const body = shown.map((unit) => unit.part ?? unit.text);
      if (facts.length > 0) body.push(`${LEARNED_LABEL}\n${facts.map((entry) => `- ${entry.fact}`).join('\n')}`);
      parts.push(`${titleOf(index)}\n${body.join('\n\n')}`);
    });
    return parts.join('\n\n');
  };

  // Everything fits: show it all.
  for (const unit of owner) unit.chosen = true;
  for (const entry of learned) entry.chosen = true;
  const whole = render();
  if (whole.length <= budgetChars) return whole;
  for (const unit of owner) unit.chosen = false;
  for (const entry of learned) entry.chosen = false;

  let room = budgetChars - NOTE_ROOM - titleCost - (learned.length > 0 ? LEARNED_LABEL.length + 3 : 0);
  const pickOwner = (limit: number): void => {
    let used = 0;
    // Files in the order given (who the bot is, then the owner, then what is known); within a file, newest first.
    for (let file = 0; file < present.length; file += 1) {
      const units = owner.filter((unit) => unit.file === file).sort((a, b) => b.order - a.order);
      for (const unit of units) {
        const cost = unit.text.length + 2;
        if (unit.chosen || cost > room || used + cost > limit) continue;
        unit.chosen = true;
        room -= cost;
        used += cost;
      }
    }
  };
  pickOwner(learned.length > 0 ? Math.floor(room * OWNER_SHARE) : Number.POSITIVE_INFINITY);
  for (let i = learned.length - 1; i >= 0; i -= 1) {
    const entry = learned[i];
    if (entry === undefined) continue;
    const cost = entry.fact.length + 3;
    // Newest first, and stop at the first that does not fit: skipping it for an older, shorter one would break "newest".
    if (cost > room) break;
    entry.chosen = true;
    room -= cost;
  }
  // Whatever the learned facts left over goes back to the owner's sections.
  pickOwner(Number.POSITIVE_INFINITY);
  const skipped = owner.filter((unit) => !unit.chosen);
  const largest = skipped.reduce<Unit | undefined>((best, unit) => (best === undefined || unit.text.length > best.text.length ? unit : best), undefined);
  if (largest !== undefined && room - 2 >= MIN_PART_CHARS) {
    const max = room - 2;
    let end = largest.text.lastIndexOf('\n', max);
    if (end < max / 2) end = Math.max(largest.text.lastIndexOf(' ', max), Math.floor(max / 2));
    largest.part = `${largest.text.slice(0, end).replace(/\s+$/, '')} …`;
  }
  const out = render();
  return out === '' ? '' : `${out}\n\n${MORE_NOTE}`;
}
