import type { z } from 'zod';

export type CoerceResult<A> =
  | { ok: true; args: A; coerced: string[] }
  /** `error` is plain text for the model: which field, what was expected. */
  | { ok: false; error: string };

/**
 * The keys an object written in place of a string carries its text under, in
 * the order they are tried. Each one was seen in a failed call in the earlier
 * projects.
 */
export const LEAD_KEYS = ['goal', 'question', 'task', 'prompt', 'content', 'text', 'description', 'title'] as const;

const NUMERIC = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;

/** Repair passes before giving up. Each pass fixes at least one field, so this only bounds a pathological schema. */
const MAX_PASSES = 6;

type Path = readonly PropertyKey[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getAt(root: unknown, path: Path): unknown {
  let node = root;
  for (const key of path) {
    if (Array.isArray(node) && typeof key === 'number') node = node[key];
    else if (isRecord(node) && typeof key === 'string') node = node[key];
    else return undefined;
  }
  return node;
}

/** Sets a value inside a structure this module owns (a deep copy of the raw arguments). */
function setAt(root: unknown, path: Path, value: unknown): boolean {
  const last = path[path.length - 1];
  const parent = getAt(root, path.slice(0, -1));
  if (Array.isArray(parent) && typeof last === 'number') {
    parent[last] = value;
    return true;
  }
  if (isRecord(parent) && typeof last === 'string') {
    parent[last] = value;
    return true;
  }
  return false;
}

function fieldName(path: Path): string {
  return path.length === 0 ? 'the arguments' : path.map(String).join('.');
}

/**
 * The one string an object written in place of a string means, or undefined.
 * The first lead key that carries text leads; every other field follows as a
 * labelled line, so nothing the model meant to pass on is dropped. An object
 * with no lead key is not a string in disguise, and validation says so.
 */
export function foldObject(item: Record<string, unknown>): string | undefined {
  const lead = LEAD_KEYS.find((key) => typeof item[key] === 'string');
  if (lead === undefined) return undefined;
  const lines = [String(item[lead])];
  for (const [key, value] of Object.entries(item)) {
    if (key === lead || value === null || value === undefined || value === '') continue;
    lines.push(`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
  return lines.join('\n');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** What a value of the wrong shape most plainly meant, for the type the schema expects there; undefined when it is not plain. */
function reshape(value: unknown, expected: string): unknown {
  if (typeof value === 'string') {
    const text = value.trim();
    if (expected === 'number' || expected === 'int') {
      if (!NUMERIC.test(text)) return undefined;
      const n = Number(text);
      return Number.isFinite(n) ? n : undefined;
    }
    if (expected === 'boolean') {
      if (/^true$/i.test(text)) return true;
      if (/^false$/i.test(text)) return false;
      return undefined;
    }
    if (expected === 'array') {
      // An empty string means nothing; making [""] out of it would be inventing an item.
      if (text === '') return undefined;
      const decoded = parseJson(text);
      return Array.isArray(decoded) ? decoded : [value];
    }
    if (expected === 'object' || expected === 'record') {
      const decoded = parseJson(text);
      return isRecord(decoded) ? decoded : undefined;
    }
    return undefined;
  }
  if (expected === 'string' && isRecord(value)) return foldObject(value);
  return undefined;
}

interface IssueLike {
  code?: string;
  path: PropertyKey[];
  message: string;
  expected?: unknown;
  origin?: unknown;
  maximum?: unknown;
  inclusive?: unknown;
}

function describe(issues: readonly IssueLike[]): string {
  const lines: string[] = [];
  for (const issue of issues.slice(0, 8)) {
    const at = fieldName(issue.path);
    // The message is zod's own wording (expected type, limit); the value sent is never repeated back.
    lines.push(`- ${at}: ${issue.message}`);
  }
  if (issues.length > 8) lines.push(`- and ${issues.length - 8} more`);
  return lines.join('\n');
}

/**
 * Validates raw arguments, forgiving only the shape slips models make: a
 * number or boolean sent as a string (every value of a call recovered from
 * text is a string), a single value or a JSON-encoded list where a list is
 * expected, a JSON string where an object is expected, an object where a
 * string is expected, and a number above a stated ceiling. Each of those
 * used to cost a whole round to be told so, and the call sent again was the
 * same intent in the right shape.
 *
 * Only shape is repaired, and only where the intent is plain. Nothing is
 * invented: a missing field stays missing, and anything still invalid is an
 * error the model is given. `coerced` names what was changed, so the result
 * can say so (a lowered limit must not be silent).
 */
export function coerceArgs<A>(schema: z.ZodType<A>, raw: unknown): CoerceResult<A> {
  let value: unknown;
  try {
    // A copy: the caller's object is never altered, and a call with no arguments is an empty object.
    value = raw === undefined || raw === null ? {} : (JSON.parse(JSON.stringify(raw)) as unknown);
  } catch {
    return { ok: false, error: '- the arguments: could not be read as JSON' };
  }
  const coerced: string[] = [];
  if (typeof value === 'string') {
    const decoded = parseJson(value);
    if (isRecord(decoded)) {
      value = decoded;
      coerced.push('the arguments were sent as text and read as JSON');
    }
  }

  let lastIssues: readonly IssueLike[] = [];
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const parsed = schema.safeParse(value);
    if (parsed.success) return { ok: true, args: parsed.data, coerced };
    const issues = parsed.error.issues as readonly IssueLike[];
    lastIssues = issues;
    let repaired = false;
    for (const issue of issues) {
      if (issue.path.length === 0) continue;
      const current = getAt(value, issue.path);
      if (issue.code === 'invalid_type' && typeof issue.expected === 'string') {
        const next = reshape(current, issue.expected);
        if (next !== undefined && setAt(value, issue.path, next)) {
          repaired = true;
          coerced.push(`${fieldName(issue.path)} was read as ${issue.expected === 'array' ? 'a list' : issue.expected === 'string' ? 'text' : `a ${issue.expected}`}`);
        }
      } else if (
        issue.code === 'too_big' &&
        (issue.origin === 'number' || issue.origin === 'int') &&
        issue.inclusive === true &&
        typeof issue.maximum === 'number' &&
        typeof current === 'number'
      ) {
        // Asking for more than the ceiling is over-asking, not a mistake: the ceiling is what it gets.
        if (setAt(value, issue.path, issue.maximum)) {
          repaired = true;
          coerced.push(`${fieldName(issue.path)} was lowered to ${issue.maximum}, the most this tool takes`);
        }
      }
    }
    if (!repaired) break;
  }
  return { ok: false, error: describe(lastIssues) };
}
