import { z } from 'zod';
import type { HttpOperation } from '../../../shared/connectors';

/**
 * Turns the JSON Schema of an operation's parameters into the zod schema
 * every tool has. The description of an API is somebody else's file, so only
 * a small, known part of JSON Schema is understood; anything else becomes
 * "any value", which the service itself then accepts or rejects. Nothing in a
 * schema is executed: `pattern` and `format` are not turned into checks.
 */

const MAX_DEPTH = 8;
const MAX_PROPERTIES = 100;
const MAX_ENUM = 100;
const MAX_UNION = 8;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeOf(schema: Json): string | undefined {
  const type = schema['type'];
  if (typeof type === 'string') return type;
  // OpenAPI 3.1 writes a nullable string as ["string", "null"].
  if (Array.isArray(type)) return type.find((entry): entry is string => typeof entry === 'string' && entry !== 'null');
  if (isObject(schema['properties'])) return 'object';
  if (schema['items'] !== undefined) return 'array';
  return undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function build(schema: unknown, depth: number): z.ZodType {
  if (!isObject(schema) || depth > MAX_DEPTH) return z.unknown();

  const values = schema['enum'];
  if (Array.isArray(values) && values.length > 0 && values.length <= MAX_ENUM) {
    const literals = values.filter((value): value is string | number | boolean | null => value === null || ['string', 'number', 'boolean'].includes(typeof value));
    if (literals.length === values.length) return z.union(literals.map((value) => z.literal(value)));
  }

  for (const key of ['oneOf', 'anyOf'] as const) {
    const options = schema[key];
    if (Array.isArray(options) && options.length > 0) {
      if (options.length > MAX_UNION) return z.unknown();
      const built = options.map((option) => build(option, depth + 1));
      return built.length === 1 ? (built[0] ?? z.unknown()) : z.union(built);
    }
  }

  switch (typeOf(schema)) {
    case 'string': {
      let text = z.string();
      const max = finite(schema['maxLength']);
      if (max !== undefined && max >= 0) text = text.max(max);
      return text;
    }
    case 'integer':
    case 'number': {
      let n = typeOf(schema) === 'integer' ? z.number().int() : z.number();
      const min = finite(schema['minimum']);
      const max = finite(schema['maximum']);
      if (min !== undefined) n = n.min(min);
      if (max !== undefined) n = n.max(max);
      return n;
    }
    case 'boolean':
      return z.boolean();
    case 'array': {
      let list = z.array(build(schema['items'], depth + 1));
      const max = finite(schema['maxItems']);
      if (max !== undefined && max >= 0) list = list.max(max);
      return list;
    }
    case 'object': {
      const properties = isObject(schema['properties']) ? schema['properties'] : {};
      const names = Object.keys(properties).slice(0, MAX_PROPERTIES);
      const required = new Set(Array.isArray(schema['required']) ? schema['required'].filter((name): name is string => typeof name === 'string') : []);
      const shape: Record<string, z.ZodType> = {};
      for (const name of names) {
        const field = describe(build(properties[name], depth + 1), properties[name]);
        shape[name] = required.has(name) ? field : field.optional();
      }
      // A body often holds more than its description lists; what is not described is passed through as sent.
      return z.looseObject(shape);
    }
    default:
      return z.unknown();
  }
}

function describe(type: z.ZodType, schema: unknown): z.ZodType {
  const text = isObject(schema) && typeof schema['description'] === 'string' ? schema['description'].replace(/\s+/g, ' ').trim().slice(0, 500) : '';
  return text === '' ? type : type.describe(text);
}

/** The zod form of one JSON Schema. Unknown constructs accept any value. */
export function zodFromJsonSchema(schema: unknown): z.ZodType {
  return describe(build(schema, 0), schema);
}

/** The names of the `{placeholders}` in a path template, in order, each once. */
export function pathPlaceholders(path: string): string[] {
  const names: string[] = [];
  for (const match of path.matchAll(/\{([^{}]+)\}/g)) {
    const name = match[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

/** A value that can stand in a path, a query or a header: text, a number or yes/no. */
const Scalar = z.union([z.string(), z.number(), z.boolean()]);

/**
 * The arguments of an operation's tool: one field per parameter, plus `body`
 * where the operation takes a described body. The field names and the rule
 * "first meaning wins" are those of `operationParametersSchema`, which the
 * page uses to draw the test form, so the two agree.
 *
 * Every `{placeholder}` of the path is a required argument whether or not
 * the description lists it: a path with a hole in it is never sent.
 */
export function argsSchemaFor(operation: Pick<HttpOperation, 'path' | 'parameters' | 'bodySchema'>): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {};
  const inPath = new Set(pathPlaceholders(operation.path));
  for (const parameter of operation.parameters) {
    if (Object.hasOwn(shape, parameter.name)) continue;
    const isPath = parameter.in === 'path';
    // One of a few named values stays that also in an address; anything else there is one plain value.
    let field: z.ZodType = isPath && !Array.isArray(parameter.schema['enum']) ? Scalar : zodFromJsonSchema(parameter.schema);
    const text = (parameter.description ?? (typeof parameter.schema['description'] === 'string' ? parameter.schema['description'] : '')).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (text !== '') field = field.describe(text);
    shape[parameter.name] = parameter.required || (isPath && inPath.has(parameter.name)) ? field : field.optional();
  }
  for (const name of inPath) {
    if (!Object.hasOwn(shape, name)) shape[name] = Scalar.describe(`The value for {${name}} in the address`);
  }
  if (operation.bodySchema !== undefined && !Object.hasOwn(shape, 'body')) {
    shape['body'] = zodFromJsonSchema(operation.bodySchema).describe('What is sent to the service');
  }
  return z.object(shape) as z.ZodType<Record<string, unknown>>;
}
