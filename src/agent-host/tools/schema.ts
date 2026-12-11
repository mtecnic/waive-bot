import { z } from 'zod';

/** Keys that tell a model nothing about which arguments to send. */
const STRIP_KEYS = new Set(['$schema', '$id', '$defs', 'definitions', 'title', 'additionalProperties', 'propertyNames', '$comment']);

/** The bounds zod writes for "any safe integer". They are not limits anyone chose, only noise in the prompt. */
const SAFE_INTEGER_BOUNDS = new Set([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]);

/** No tool schema is this deep; the limit only stops a self-referencing schema from recursing for ever. */
const MAX_DEPTH = 16;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveRef(ref: unknown, defs: Json): Json | undefined {
  if (typeof ref !== 'string') return undefined;
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  if (match === null) return undefined;
  const target = defs[match[1] ?? ''];
  return isObject(target) ? target : undefined;
}

function isNullSchema(value: unknown): boolean {
  return isObject(value) && value['type'] === 'null';
}

/**
 * `anyOf: [T, null]` becomes `T`. An optional argument is already expressed
 * by being absent from `required`; a null branch only invites the model to
 * send an explicit null.
 */
function collapseNullable(node: Json): Json | undefined {
  for (const key of ['anyOf', 'oneOf'] as const) {
    const options = node[key];
    if (!Array.isArray(options)) continue;
    const rest = options.filter((option) => !isNullSchema(option));
    if (rest.length !== 1 || rest.length === options.length) continue;
    const only: unknown = rest[0];
    if (!isObject(only)) continue;
    const merged: Json = { ...only };
    for (const [name, value] of Object.entries(node)) if (name !== key) merged[name] = value;
    return merged;
  }
  return undefined;
}

function clean(node: unknown, defs: Json, depth: number, inProperties: boolean): unknown {
  if (depth > MAX_DEPTH) return {};
  if (Array.isArray(node)) return node.map((item) => clean(item, defs, depth + 1, false));
  if (!isObject(node)) return node;

  // The keys of a `properties` object are argument names, not schema keywords: an argument called "title" stays.
  if (inProperties) {
    const out: Json = {};
    for (const [name, value] of Object.entries(node)) out[name] = clean(value, defs, depth + 1, false);
    return out;
  }

  if ('$ref' in node) {
    const target = resolveRef(node['$ref'], defs);
    if (target !== undefined) {
      const merged: Json = { ...target };
      for (const [name, value] of Object.entries(node)) if (name !== '$ref') merged[name] = value;
      return clean(merged, defs, depth + 1, false);
    }
  }

  const collapsed = collapseNullable(node);
  if (collapsed !== undefined) return clean(collapsed, defs, depth + 1, false);

  const out: Json = {};
  for (const [name, value] of Object.entries(node)) {
    if (STRIP_KEYS.has(name)) continue;
    if ((name === 'minimum' || name === 'maximum') && typeof value === 'number' && SAFE_INTEGER_BOUNDS.has(value)) continue;
    if (name === 'type' && Array.isArray(value)) {
      // `type: ["string", "null"]` is the other way zod spells an optional value.
      const types = value.filter((item) => item !== 'null');
      out[name] = types.length === 1 ? types[0] : types;
      continue;
    }
    out[name] = clean(value, defs, depth + 1, name === 'properties');
  }
  return out;
}

const cache = new WeakMap<z.ZodType, string>();

/**
 * The JSON Schema sent to a model for a tool's arguments, derived from its
 * zod schema so the two cannot drift. It is flattened to what local servers'
 * grammar back ends handle well: references inlined, `$schema`, titles and
 * `additionalProperties` removed, nullable unions collapsed, and the integer
 * bounds zod adds on its own left out. Every token of schema noise is a
 * token not spent on the task.
 *
 * The schema describes what a model may send (zod's input side), so a field
 * with a default is optional and a field that is clamped states its real
 * range in its description.
 */
export function toToolParameters(schema: z.ZodType): Record<string, unknown> {
  let text = cache.get(schema);
  if (text === undefined) {
    const raw: unknown = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', cycles: 'ref', reused: 'inline' });
    const root = isObject(raw) ? raw : {};
    const defs: Json = {
      ...(isObject(root['definitions']) ? root['definitions'] : {}),
      ...(isObject(root['$defs']) ? root['$defs'] : {}),
    };
    const cleaned = clean(root, defs, 0, false);
    const out: Json = isObject(cleaned) ? cleaned : {};
    // Function parameters are always an object schema, even for a tool that takes nothing.
    if (out['type'] !== 'object') {
      for (const key of Object.keys(out)) delete out[key];
      out['type'] = 'object';
    }
    if (!isObject(out['properties'])) out['properties'] = {};
    text = JSON.stringify(out);
    cache.set(schema, text);
  }
  // A fresh copy each time: a caller that edits the result must not change what the next request sends.
  return JSON.parse(text) as Record<string, unknown>;
}

/**
 * A whole-number argument where asking for too much is harmless (how many
 * results, how many lines of context): a value above `max` is lowered to
 * `max` instead of being refused, because a refusal costs a whole round and
 * the smaller answer is what the model would have asked for next. The
 * description states the ceiling, so the model knows what it will get.
 * Values below `min` are still errors: clamping is for over-asking, not for
 * nonsense.
 */
export function clampedInt(min: number, max: number, description: string): z.ZodType<number, number> {
  return z
    .number()
    .int()
    .min(min)
    .transform((value) => Math.min(value, max))
    .describe(`${description} (at most ${max}; a larger value is lowered to ${max})`);
}
