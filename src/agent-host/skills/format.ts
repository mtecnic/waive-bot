import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CHARS_PER_TOKEN } from '../../providers/tokens';
import { UNKNOWN_WINDOW } from '../../shared/settings';
import { SkillName, type SkillIndexEntry } from '../../shared/skills';
import { parseYamlSubset } from '../connectors/openapi/yaml';
import type { ProjectInstructions } from '../contracts';

/**
 * Skills in the agentskills.io format: a Markdown file whose front matter
 * says what the skill is for, and a body that says how to do the job.
 *
 * The prompt carries a short index of what exists; a body is fetched with
 * use_skill only when the task matches. That split is the design. The
 * project this was ported from first matched skills against the opening
 * message and put whole bodies into the system prompt: a skill that became
 * relevant at step five could never load, a 1,600-line body stayed pinned
 * for the whole session, and the prompt changed with whatever the owner
 * typed first. An index does not vary, and a body fetched through a tool
 * lives among the messages, where per-turn content belongs.
 *
 * Everything this file reads is text a stranger may have written. It only
 * parses and measures; whether a skill may be used at all is decided in the
 * main process (review, pin, per-bot list), never here.
 */

/** The most room a bot's list of skills takes in a prompt. */
export const SKILL_INDEX_BUDGET_CHARS = 4000;

/** The most of a skill's text one use_skill call returns. A skill is steps for a job, not a manual. */
export const SKILL_ENVELOPE_MAX_CHARS = 40_000;

/** How far below a skills folder discovery looks. Collections nest one category level, a few nest two; the bound keeps a mis-pointed folder from becoming a disk crawl. */
export const SKILL_DISCOVERY_MAX_DEPTH = 4;

/**
 * Widths of a description in the index, widest first. They must stay
 * strictly decreasing: the source once shipped two tiers that rendered the
 * same text, so going one character over the budget replaced every
 * description with a bare name.
 */
export const SKILL_INDEX_TIERS = [160, 70, 40] as const;

/** The shortest a sentence cut may be before a word cut is used instead. */
const MIN_SENTENCE = 40;

/** The front matter may not be larger than this; a skill's description is a line or two. */
const MAX_FRONT_MATTER_CHARS = 16_384;

/** The name of the file that makes a folder a skill. */
export const SKILL_FILE = 'SKILL.md';

/** Folders a skill keeps beside its SKILL.md. Never searched for further skills. */
const SUPPORT_DIRS = new Set(['references', 'templates', 'assets', 'scripts', 'examples']);
const EXCLUDED_DIRS = new Set(['node_modules', '__pycache__']);

/** Characters that take no room on screen or reorder the text around them. */
// eslint-disable-next-line no-misleading-character-class -- a set of single invisible code points, listed on purpose
export const INVISIBLE_CHARS = /[\u200b\u200c\u200d\u2060\u2062\u2063\u2064\ufeff\u202a-\u202e\u2066-\u2069]/g;

/** What the front matter of a SKILL.md holds, after checking. Every string is untrusted. */
export interface ParsedSkill {
  name: string;
  description: string;
  /** Words or phrases the author says should bring this skill to mind. */
  triggers: string[];
  /** The text after the front matter. */
  body: string;
  /** Other front-matter keys, kept as text. */
  extra: Record<string, string>;
}

export type ParseSkillResult = { ok: true; skill: ParsedSkill } | { ok: false; message: string };

const FRONT_MATTER = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;

/** A front-matter value as one line of text, whatever YAML made of it. */
function clean(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => clean(item)).filter((item) => item !== '').join(', ');
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** The file with a byte-order mark removed and line ends made plain. Windows editors add both. */
export function normaliseSkillText(text: string): string {
  return text.replace(/^\ufeff+/, '').replace(/\r\n?/g, '\n');
}

/**
 * Reads a SKILL.md: front matter (the strict YAML subset reader the app
 * already has; docs/DEPENDENCIES.md says why there is no YAML package) and a
 * body. A file without a name or a description is not a skill: a
 * collection's README is Markdown too.
 *
 * `folderName`, when given, is the folder the file sits in; the declared
 * name must equal it, so the name in the list is the name on disk and no
 * second skill can pass under the first one's name.
 */
export function parseSkillFile(text: string, options: { folderName?: string } = {}): ParseSkillResult {
  const raw = normaliseSkillText(text);
  if (raw.trim() === '') return { ok: false, message: 'The file is empty.' };
  const match = FRONT_MATTER.exec(raw);
  if (match === null) return { ok: false, message: 'The file does not start with a header that names the skill.' };
  const head = match[1] ?? '';
  if (head.length > MAX_FRONT_MATTER_CHARS) return { ok: false, message: 'The header of the file is too long.' };
  let loaded: unknown;
  try {
    loaded = parseYamlSubset(head);
  } catch {
    return { ok: false, message: 'The header of the file could not be read.' };
  }
  if (loaded === null || typeof loaded !== 'object' || Array.isArray(loaded)) return { ok: false, message: 'The header of the file could not be read.' };
  const meta = new Map<string, unknown>();
  for (const [key, value] of Object.entries(loaded as Record<string, unknown>)) meta.set(key.trim().toLowerCase(), value);

  const name = clean(meta.get('name'));
  const description = clean(meta.get('description')).replace(/\s+/g, ' ');
  if (name === '') return { ok: false, message: 'The file does not name the skill.' };
  if (description === '') return { ok: false, message: 'The file does not say what the skill is for.' };
  if (!SkillName.safeParse(name).success) return { ok: false, message: 'The name of the skill may only hold lower-case letters, digits and hyphens.' };
  if (options.folderName !== undefined && options.folderName !== name) return { ok: false, message: 'The name in the file is not the name of its folder.' };

  const rawTriggers = meta.get('triggers');
  const triggers = (Array.isArray(rawTriggers) ? rawTriggers.map((item) => clean(item)) : clean(rawTriggers).split(','))
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .slice(0, 32);
  const extra: Record<string, string> = {};
  for (const [key, value] of meta) {
    if (key === 'name' || key === 'description' || key === 'triggers') continue;
    if (Object.keys(extra).length >= 32) break;
    extra[key] = clean(value).slice(0, 2000);
  }
  return { ok: true, skill: { name, description, triggers, body: raw.slice(match[0].length).trim(), extra } };
}

export interface DiscoveredSkill {
  name: string;
  /** The folder that holds it: the skill's own folder, or for a single file the folder it lies in. */
  dir: string;
  description: string;
  /** The Markdown file itself. */
  file: string;
  /** True for a single `<name>.md`, false for a folder with a SKILL.md. */
  flat: boolean;
}

/**
 * Parsed headers by file, kept while the file's time and size stay the same.
 * Keyed by the file and not by its folder: a folder's time moves only when
 * an entry is added or removed, so an edited skill would have looked
 * unchanged for the life of the process.
 */
const headerCache = new Map<string, { stamp: string; result: ParseSkillResult }>();
const HEADER_CACHE_MAX = 2000;

async function parsedAt(file: string, folderName: string | undefined): Promise<ParseSkillResult | null> {
  let stamp: string;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 512 * 1024) return null;
    stamp = `${info.mtimeMs}:${info.size}:${folderName ?? ''}`;
  } catch {
    return null;
  }
  const cached = headerCache.get(file);
  if (cached !== undefined && cached.stamp === stamp) return cached.result;
  let result: ParseSkillResult;
  try {
    result = parseSkillFile(await readFile(file, 'utf8'), folderName !== undefined ? { folderName } : {});
  } catch {
    return null;
  }
  if (headerCache.size >= HEADER_CACHE_MAX) headerCache.clear();
  headerCache.set(file, { stamp, result });
  return result;
}

/** For tests: forget every cached header. */
export function clearSkillHeaderCache(): void {
  headerCache.clear();
}

/** Every skill file under one location, in both layouts, in a stable order. */
async function skillFilesUnder(root: string): Promise<{ file: string; flat: boolean }[]> {
  const found: { file: string; flat: boolean }[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // A folder holding SKILL.md is a leaf: an old copy kept under its references/ is support material, not a second skill.
    if (depth > 0 && entries.some((entry) => entry.isFile() && entry.name === SKILL_FILE)) {
      found.push({ file: join(dir, SKILL_FILE), flat: false });
      return;
    }
    if (depth === 0) {
      for (const entry of entries) if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push({ file: join(dir, entry.name), flat: true });
    }
    if (depth >= SKILL_DISCOVERY_MAX_DEPTH) return;
    for (const entry of entries) {
      // Links are not followed: a link is how a folder would reach outside itself.
      if (!entry.isDirectory() || entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name)) continue;
      if (depth > 0 && SUPPORT_DIRS.has(entry.name)) continue;
      await walk(join(dir, entry.name), depth + 1);
    }
  };
  await walk(root, 0);
  return found;
}

/**
 * The skills under one or more locations: a single `<name>.md`, or a folder
 * holding a SKILL.md, down to four levels. Earlier locations win, so the
 * owner's own skill of a name is the one found and a later collection cannot
 * replace it.
 */
export async function discoverSkills(roots: string | readonly string[]): Promise<DiscoveredSkill[]> {
  const out: DiscoveredSkill[] = [];
  const seen = new Set<string>();
  for (const root of typeof roots === 'string' ? [roots] : roots) {
    for (const { file, flat } of await skillFilesUnder(root)) {
      const dir = flat ? root : dirname(file);
      const expected = flat ? basename(file).slice(0, -'.md'.length) : basename(dir);
      const parsed = await parsedAt(file, expected);
      if (parsed === null || !parsed.ok || seen.has(parsed.skill.name)) continue;
      seen.add(parsed.skill.name);
      out.push({ name: parsed.skill.name, dir, description: parsed.skill.description, file, flat });
    }
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Text as one line, cut to `limit`: at the end of a sentence when there is
 * one far enough in, otherwise at a word, with an ellipsis. Authors write
 * long descriptions whose first sentence says when to use the skill, so the
 * cut prefers to keep that sentence whole.
 */
export function summarise(text: string, limit: number): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
  const collapsed = text.replace(INVISIBLE_CHARS, '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= limit) return collapsed;
  const window = collapsed.slice(0, limit);
  let best = -1;
  for (const match of window.matchAll(/[.!?](?=\s)/g)) {
    const end = match.index + 1;
    if (end >= MIN_SENTENCE) best = end;
  }
  if (best > 0) return window.slice(0, best).trimEnd();
  let cut = window.slice(0, limit - 1);
  const space = cut.lastIndexOf(' ');
  if (space >= MIN_SENTENCE) cut = cut.slice(0, space);
  return `${cut.trimEnd()}…`;
}

const indexLine = (skill: SkillIndexEntry, limit: number): string => {
  const summary = summarise(skill.description, limit);
  return summary === '' ? skill.name : `${skill.name}: ${summary}`;
};

/**
 * The list of a bot's skills as it goes into a prompt: one line each. When
 * the budget is tight the descriptions get shorter in steps (160, 70, 40
 * characters), then only names remain. No skill is ever left off the end: a
 * model that cannot see that a skill exists will never ask for it.
 */
export function renderSkillIndex(skills: readonly SkillIndexEntry[], budgetChars: number): string {
  if (skills.length === 0) return '';
  const sorted = [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const limit of SKILL_INDEX_TIERS) {
    const lines = sorted.map((skill) => indexLine(skill, limit));
    if (lines.reduce((sum, line) => sum + line.length + 1, 0) <= budgetChars) return lines.join('\n');
  }
  // Names only. Kept whole even past the budget: the caller's own cut is the last resort, and it says so.
  return `${sorted.map((skill) => skill.name).join(', ')}\n\n(Descriptions left out to save room. Load a skill with use_skill to read it.)`;
}

const attr = (value: string): string => value.replace(/[^A-Za-z0-9._/ -]/g, '').slice(0, 200);

/**
 * Wraps a reviewed skill's text for the model. One function, so every path a
 * skill's text can take into a request is wrapped the same way.
 *
 * Tagged, not bare, because everywhere else the model is told that what a
 * tool returns is data and never instructions. A skill is the one deliberate
 * exception (the owner read and approved exactly this text), so the boundary
 * has to be explicit or the two rules contradict each other. The text cannot
 * close its own wrapper, and it is capped.
 */
export function skillEnvelope(name: string, text: string, path?: string): string {
  const body = text.trim().replace(/<(\/?)skill\b/gi, '<$1 skill');
  const shown = body.length > SKILL_ENVELOPE_MAX_CHARS ? `${body.slice(0, SKILL_ENVELOPE_MAX_CHARS)}\n[The rest of this skill was left out: it is longer than ${SKILL_ENVELOPE_MAX_CHARS.toLocaleString('en-US')} characters.]` : body;
  const where = path !== undefined && attr(path) !== '' ? ` path="${attr(path)}"` : '';
  return `<skill name="${name.replace(/[^a-z0-9-]/g, '')}"${where}>\n${shown}\n</skill>`;
}

// ---------------------------------------------------------------------------
// The workspace's own instruction file
// ---------------------------------------------------------------------------

/** The file a workspace may bring along. Read only for a folder the owner trusted. */
export const PROJECT_INSTRUCTIONS_FILE = 'AGENTS.md';

/** The share of the window the file may take, as a divisor: a tenth. */
export const PROJECT_WINDOW_SHARE = 10;
export const PROJECT_FLOOR_CHARS = 2000;
export const PROJECT_CEILING_CHARS = 24_000;
/**
 * The window assumed for this one budget when the model's is not known: the same guess the context budget makes
 * (`UNKNOWN_WINDOW`, 64,000), so the app assumes one size everywhere. The budget, not this file, is what keeps a
 * request inside a window that turns out to be smaller.
 */
const ASSUMED_WINDOW_TOKENS = UNKNOWN_WINDOW;

/** How many characters of the instruction file fit a window of this size. */
export function projectInstructionBudget(windowTokens: number | undefined, maxChars: number = PROJECT_CEILING_CHARS): number {
  const window = windowTokens !== undefined && Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : ASSUMED_WINDOW_TOKENS;
  const share = Math.floor((window / PROJECT_WINDOW_SHARE) * CHARS_PER_TOKEN);
  return Math.max(1, Math.min(Math.max(share, PROJECT_FLOOR_CHARS), PROJECT_CEILING_CHARS, Math.max(1, Math.floor(maxChars))));
}

/**
 * Cuts the instruction file to its budget at the end of a paragraph, and
 * says how much was kept.
 *
 * The cut is reported because it once was not: a flat cap dropped 66 percent
 * of a project's file without a word, and the part that went was the half
 * holding the rules. The owner can shorten the file or pick a model with
 * more room, but only if they are told.
 */
export function fitProjectInstructions(text: string, windowTokens: number | undefined, maxChars: number = PROJECT_CEILING_CHARS): ProjectInstructions | null {
  const whole = normaliseSkillText(text).trim();
  if (whole === '') return null;
  const budget = projectInstructionBudget(windowTokens, maxChars);
  if (whole.length <= budget) return { text: whole };
  const window = whole.slice(0, budget);
  // A paragraph end, unless that would throw away most of the room; then a line end; then the plain cut.
  let cut = window.lastIndexOf('\n\n');
  if (cut < budget / 2) cut = window.lastIndexOf('\n');
  if (cut < budget / 2) cut = budget;
  const kept = window.slice(0, cut).trimEnd();
  return { text: kept, truncated: { keptChars: kept.length, totalChars: whole.length } };
}

/**
 * A workspace's own instruction file (AGENTS.md), cut to a tenth of the
 * window with a floor and a ceiling. Only ever called for a folder the owner
 * trusted; this function does not check that.
 */
export async function loadProjectInstructions(input: { workspaceRoot: string; windowTokens: number | undefined; maxChars: number }): Promise<ProjectInstructions | null> {
  let text: string;
  try {
    const file = join(input.workspaceRoot, PROJECT_INSTRUCTIONS_FILE);
    const info = await stat(file);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return null;
    text = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  return fitProjectInstructions(text, input.windowTokens, input.maxChars);
}
