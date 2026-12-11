import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { notesTool } from '../../src/agent-host/tools/builtin/notes';
import { todoTool } from '../../src/agent-host/tools/builtin/todo';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { clampedInt, toToolParameters } from '../../src/agent-host/tools/schema';

type Json = Record<string, unknown>;
const props = (schema: Json): Record<string, Json> => schema['properties'] as Record<string, Json>;

function walk(node: unknown, visit: (key: string, value: unknown, inProperties: boolean) => void, inProperties = false): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    visit(key, value, inProperties);
    walk(value, visit, key === 'properties' && !inProperties);
  }
}

describe('toToolParameters (P-335)', () => {
  const Inner = z.object({ id: z.string(), size: z.int() }).meta({ id: 'Inner', title: 'Inner thing' });
  const Schema = z
    .object({
      path: z.string().describe('Where').meta({ title: 'Path' }),
      title: z.string().optional(),
      note: z.string().nullable().optional(),
      either: z.union([z.number(), z.null()]).optional(),
      count: z.number().int().optional(),
      limit: z.number().int().min(1).max(50).default(10),
      first: Inner,
      second: Inner,
      tags: z.array(z.string()).optional(),
      extra: z.record(z.string(), z.string()).optional(),
    })
    .strict();
  const out = toToolParameters(Schema);

  it('is a plain object schema with no $schema, $ref, $defs, title or additionalProperties', () => {
    expect(out['type']).toBe('object');
    const text = JSON.stringify(out);
    expect(text).not.toContain('$schema');
    expect(text).not.toContain('$ref');
    expect(text).not.toContain('$defs');
    walk(out, (key, _value, inProperties) => {
      if (inProperties) return; // argument names are not schema keywords
      expect(['title', 'additionalProperties', '$schema', '$ref', '$defs', 'propertyNames']).not.toContain(key);
    });
  });

  it('inlines references, so a reused shape is written out both times', () => {
    const inner = { type: 'object', properties: { id: { type: 'string' }, size: { type: 'integer' } }, required: ['id', 'size'] };
    expect(props(out)['first']).toEqual(inner);
    expect(props(out)['second']).toEqual(inner);
  });

  it('keeps an argument that happens to be called title, and descriptions', () => {
    expect(props(out)['title']).toEqual({ type: 'string' });
    expect(props(out)['path']).toEqual({ type: 'string', description: 'Where' });
  });

  it('collapses nullable unions in both spellings', () => {
    expect(props(out)['note']).toEqual({ type: 'string' });
    expect(props(out)['either']).toEqual({ type: 'number' });
  });

  it('drops the integer bounds zod adds and keeps the ones somebody chose', () => {
    expect(props(out)['count']).toEqual({ type: 'integer' });
    expect(props(out)['limit']).toEqual({ type: 'integer', minimum: 1, maximum: 50, default: 10 });
  });

  it('lists as required only what a model must send', () => {
    expect(out['required']).toEqual(['path', 'first', 'second']);
  });

  it('returns a fresh copy each time with stable content', () => {
    const again = toToolParameters(Schema);
    expect(again).toEqual(out);
    expect(again).not.toBe(out);
    (again['properties'] as Json)['path'] = 'edited';
    expect(props(toToolParameters(Schema))['path']).toEqual({ type: 'string', description: 'Where' });
  });

  it('gives a tool with no arguments an empty object schema', () => {
    expect(toToolParameters(z.object({}))).toEqual({ type: 'object', properties: {} });
    expect(toToolParameters(z.string())).toEqual({ type: 'object', properties: {} });
  });
});

describe('schema rules', () => {
  it('no schema of a tool in this module requires a field that can be derived from another (P-179)', () => {
    const todo = toToolParameters(todoTool.schema);
    const item = (props(todo)['items']!['items'] as Json);
    // A step's id is its position unless given; its status starts as pending.
    expect(item['required']).toEqual(['text']);
    expect(todo['required']).toEqual(['items']);
    expect(toToolParameters(notesTool.schema)['required']).toBeUndefined();
    // The original failure: twelve identical refusals for a required `title`.
    expect(JSON.stringify([todo, toToolParameters(notesTool.schema)])).not.toContain('"title"');
  });

  it('clamps an over-asked number where a smaller value is harmless, and says so in the schema (P-180)', () => {
    const Search = z.object({ pattern: z.string(), context: clampedInt(0, 10, 'Lines of context around each match').optional() });
    expect(Search.parse({ pattern: 'x', context: 500 }).context).toBe(10);
    expect(Search.parse({ pattern: 'x', context: 3 }).context).toBe(3);
    // Clamping is for over-asking, not for nonsense.
    expect(Search.safeParse({ pattern: 'x', context: -1 }).success).toBe(false);
    const context = props(toToolParameters(Search))['context']!;
    expect(context['type']).toBe('integer');
    expect(context['minimum']).toBe(0);
    expect(context['maximum']).toBeUndefined();
    expect(context['description']).toContain('at most 10');
    // And a plain `.max()` is honoured the same way by the coercion step, which reports what it did.
    const Plain = z.object({ limit: z.number().int().min(1).max(50) });
    const coerced = coerceArgs(Plain, { limit: 9999 });
    expect(coerced).toEqual({ ok: true, args: { limit: 50 }, coerced: ['limit was lowered to 50, the most this tool takes'] });
    expect(coerceArgs(Plain, { limit: 0 }).ok).toBe(false);
  });
});
