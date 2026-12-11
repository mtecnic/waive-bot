import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { coerceArgs, foldObject } from '../../src/agent-host/tools/argShape';

const Delegate = z.object({ goals: z.array(z.string().min(1)).min(1) });

function ok<A>(result: ReturnType<typeof coerceArgs<A>>): A {
  if (!result.ok) throw new Error(`expected success, got: ${result.error}`);
  return result.args;
}

describe('coerceArgs: strings to the schema types (P-333)', () => {
  const Schema = z.object({
    path: z.string(),
    startLine: z.number().int().min(1).optional(),
    ratio: z.number().optional(),
    recursive: z.boolean().optional(),
    options: z.object({ depth: z.number() }).optional(),
  });

  it('reads numbers and booleans sent as text, as a call recovered from text sends them', () => {
    const result = coerceArgs(Schema, { path: 'a.md', startLine: '12', ratio: '0.5', recursive: 'false' });
    expect(result).toMatchObject({ ok: true, args: { path: 'a.md', startLine: 12, ratio: 0.5, recursive: false } });
    expect(result.ok && result.coerced).toHaveLength(3);
    expect(ok(coerceArgs(Schema, { path: 'a.md', recursive: 'TRUE' })).recursive).toBe(true);
  });

  it('reads a JSON string where an object is expected, including a nested numeric string', () => {
    expect(ok(coerceArgs(Schema, { path: 'a', options: '{"depth":"2"}' })).options).toEqual({ depth: 2 });
  });

  it('reads the whole argument object sent as JSON text, and no arguments as an empty object', () => {
    expect(ok(coerceArgs(Schema, '{"path":"a.md"}'))).toEqual({ path: 'a.md' });
    expect(ok(coerceArgs(z.object({ n: z.number().optional() }), undefined))).toEqual({});
  });

  it('leaves a string that is not a number as an error naming the field', () => {
    const result = coerceArgs(Schema, { path: 'a.md', startLine: 'twelve' });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('- startLine:');
    // A fraction is not a line number, and is not rounded into one.
    expect(coerceArgs(Schema, { path: 'a.md', startLine: '1.5' }).ok).toBe(false);
  });

  it('never alters a value that is already the right type, or the object it was given', () => {
    const raw = { path: '007', startLine: 3 };
    const result = coerceArgs(Schema, raw);
    expect(result).toEqual({ ok: true, args: { path: '007', startLine: 3 }, coerced: [] });
    const text = { path: 'a', startLine: '4' };
    coerceArgs(Schema, text);
    expect(text.startLine).toBe('4');
  });
});

describe('coerceArgs: shape repair (P-334; vectors from the earlier project\'s failed calls)', () => {
  it('decodes a JSON-encoded list', () => {
    const args = ok(coerceArgs(Delegate, { goals: '["List the six directories under services/", "Report each config.py"]' }));
    expect(args.goals).toEqual(['List the six directories under services/', 'Report each config.py']);
  });

  it('makes one bare string one item', () => {
    expect(ok(coerceArgs(Delegate, { goals: 'In src/main.js, list the keys of G' })).goals).toEqual(['In src/main.js, list the keys of G']);
  });

  it('folds an object given for a string, keeping everything it carried', () => {
    const args = ok(coerceArgs(Delegate, { goals: [{ goal: 'Where is auth handled?', target: 'src/', pattern: 'login' }] }));
    expect(args.goals).toEqual(['Where is auth handled?\ntarget: src/\npattern: login']);
  });

  it('still fails an object that is not a string in disguise, naming the item', () => {
    const result = coerceArgs(Delegate, { goals: [{ files: ['a.py'] }] });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('goals.0');
  });

  it('does not invent an item from an empty string', () => {
    expect(coerceArgs(Delegate, { goals: '' }).ok).toBe(false);
    expect(coerceArgs(Delegate, { goals: '   ' }).ok).toBe(false);
  });

  it('prefers the first lead key and drops nothing', () => {
    expect(foldObject({ title: 'T', goal: 'G', why: 'W' })).toBe('G\ntitle: T\nwhy: W');
    expect(foldObject({ files: ['a'] })).toBeUndefined();
    expect(foldObject({ text: 'do it', count: 2, empty: '', none: null })).toBe('do it\ncount: 2');
  });

  it('never invents a missing field', () => {
    const result = coerceArgs(z.object({ path: z.string(), content: z.string() }), { path: 'a.md' });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('- content:');
  });

  it('does not repeat the value that was sent back in the error', () => {
    const result = coerceArgs(z.object({ n: z.number() }), { n: 'hunter2-secret-value' });
    expect(!result.ok && result.error).not.toContain('hunter2');
  });
});

describe('coerceArgs: free text is never filtered (P-175, X-46)', () => {
  it('passes awkward names and prose through unchanged', () => {
    const Schema = z.object({ path: z.string(), content: z.string() });
    for (const path of ['draft..md', 'Q;A.md', 'a b/c..d/e.md', "it's.md"]) {
      const content = 'The onset= of symptoms; see ../other and <b onclick=x>this</b>.';
      expect(coerceArgs(Schema, { path, content })).toEqual({ ok: true, args: { path, content }, coerced: [] });
    }
  });
});
