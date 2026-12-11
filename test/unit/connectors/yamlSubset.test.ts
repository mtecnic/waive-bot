/**
 * The small YAML reader used to import API descriptions: what it reads, and
 * what it refuses with a message that says to save the file as JSON.
 */
import { describe, expect, it } from 'vitest';
import { YamlError, parseYamlSubset } from '../../../src/agent-host/connectors/openapi/yaml';

const read = (text: string): unknown => parseYamlSubset(text);
const failure = (text: string): string => {
  try {
    parseYamlSubset(text);
  } catch (err) {
    expect(err).toBeInstanceOf(YamlError);
    return (err as YamlError).message;
  }
  throw new Error('expected the text to be refused');
};

describe('the YAML subset: what is read', () => {
  it('block maps and lists, nested, with comments and blank lines', () => {
    expect(
      read(`# a comment
name: Shop   # trailing comment
nested:
  a: 1

  b:
    - x
    - y
list:
- one
- two
empty:
last: end
`),
    ).toEqual({ name: 'Shop', nested: { a: 1, b: ['x', 'y'] }, list: ['one', 'two'], empty: null, last: 'end' });
  });

  it('lists of maps, maps in list items, and lists in lists', () => {
    expect(
      read(`items:
  - name: id
    in: path
    schema:
      type: integer
  - name: q
    in: query
  -
    name: late
  - - a
    - b
`),
    ).toEqual({ items: [{ name: 'id', in: 'path', schema: { type: 'integer' } }, { name: 'q', in: 'query' }, { name: 'late' }, ['a', 'b']] });
  });

  it('plain scalars: text, numbers, yes/no and nothing, with keys always text', () => {
    expect(read('a: 12\nb: -3.5\nc: true\nd: False\ne: null\nf: ~\ng: 1e3\nh: 3.0.3\ni: 0x1f\nj: 12abc\n200: ok\ntrue: yes\n')).toEqual({
      a: 12,
      b: -3.5,
      c: true,
      d: false,
      e: null,
      f: null,
      g: 1000,
      h: '3.0.3',
      i: '0x1f',
      j: '12abc',
      '200': 'ok',
      true: 'yes',
    });
  });

  it('values that hold colons, slashes, braces and hashes without being structure', () => {
    expect(read('url: https://shop.example.test:8443/api\npath: /items/{id}\nref: \'#/components/schemas/A\'\ntag: a#b\ntime: 12:30\n/items/{id}:\n  get: x\n')).toEqual({
      url: 'https://shop.example.test:8443/api',
      path: '/items/{id}',
      ref: '#/components/schemas/A',
      tag: 'a#b',
      time: '12:30',
      '/items/{id}': { get: 'x' },
    });
  });

  it('quoted scalars with their escapes, quoted keys, and quoted text over several lines', () => {
    expect(read(`a: "line\\nbreak \\"q\\" \\u00e9 \\x41"\nb: 'it''s # not a comment'\n"key: with colon": 1\n'200': ok\nc: "first\n  second"\nd: ""\n`)).toEqual({
      a: 'line\nbreak "q" é A',
      b: "it's # not a comment",
      'key: with colon': 1,
      '200': 'ok',
      c: 'first second',
      d: '',
    });
  });

  it('flow collections, nested, quoted inside, and over several lines', () => {
    expect(read(`a: [1, two, "three, four", [5], {k: v}]\nb: {type: integer, enum: [1, 2], "x y": 'z', none: }\nc: []\nd: {}\ne: [a,\n  b,\n  c]\n- ignored: no\n`.replace('- ignored: no\n', ''))).toEqual({
      a: [1, 'two', 'three, four', [5], { k: 'v' }],
      b: { type: 'integer', enum: [1, 2], 'x y': 'z', none: null },
      c: [],
      d: {},
      e: ['a', 'b', 'c'],
    });
    expect(read('[a, b]')).toEqual(['a', 'b']);
  });

  it('| keeps line breaks, > folds them, and - + choose what happens to the end', () => {
    const doc = read(`literal: |
  first line
    indented
  # not a comment

  last
folded: >
  one
  two

  three
stripped: |-
  no newline
kept: |+
  two newlines

after: x
`) as Record<string, string>;
    expect(doc['literal']).toBe('first line\n  indented\n# not a comment\n\nlast\n');
    expect(doc['folded']).toBe('one two\nthree\n');
    expect(doc['stripped']).toBe('no newline');
    expect(doc['kept']).toBe('two newlines\n\n');
    expect(doc['after']).toBe('x');
  });

  it('a plain text that runs on over deeper lines, a document marker, and Windows line ends', () => {
    expect(read('---\ndescription: This goes\n  on for a while\nnext: 1\n...\n')).toEqual({ description: 'This goes on for a while', next: 1 });
    expect(read('a: 1\r\nb:\r\n  - x\r\n')).toEqual({ a: 1, b: ['x'] });
    expect(read('\uFEFFa: 1')).toEqual({ a: 1 });
    expect(read('')).toBeNull();
    expect(read('just text')).toBe('just text');
  });

  it('a key named like a prototype property is plain data', () => {
    const doc = read('__proto__:\n  polluted: yes\nconstructor: 1\n') as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(['__proto__', 'constructor']);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});

describe('the YAML subset: what is refused, with a way forward', () => {
  it.each([
    ['an anchor', 'base: &base\n  a: 1\n', 'anchor'],
    ['an alias', 'a: *base\n', 'alias'],
    ['a merge key', 'a:\n  <<: {b: 1}\n', 'merge key'],
    ['a tag', 'a: !!binary abc\n', 'tag'],
    ['a tag on a document', '--- !something\na: 1\n', '---'],
    ['an anchor in a flow list', 'a: [&x 1, *x]\n', 'anchor'],
    ['an alias as a list item', 'list:\n  - *item\n', 'alias'],
    ['a second document', 'a: 1\n---\nb: 2\n', 'more than one document'],
    ['a directive', '%YAML 1.2\n---\na: 1\n', 'directive'],
    ['a complex key', '? a\n: b\n', '"?"'],
  ])('%s is refused and the message says to save the file as JSON', (_label, text, word) => {
    const message = failure(text);
    expect(message).toContain(word);
    expect(message).toContain('Save the file as JSON');
    expect(message).toMatch(/\(line \d+\)$/);
  });

  it.each([
    ['a tab for indentation', 'a:\n\tb: 1\n'],
    ['a name used twice', 'a: 1\na: 2\n'],
    ['a name used twice in braces', 'a: {b: 1, b: 2}\n'],
    ['lines that do not line up', 'a:\n    b: 1\n  c: 2\n'],
    ['a deeper line with nothing to belong to', 'a: 1\n  b: 2\n'],
    ['an unclosed quote', 'a: "never closed\n'],
    ['an unclosed bracket', 'a: [1, 2\n'],
    ['mismatched brackets', 'a: [1, 2}\n'],
    ['text after a closing quote', 'a: "x" y\n'],
    ['an escape that does not exist', 'a: "\\q"\n'],
    ['a list item where a name was expected', 'a: 1\n- b\n'],
  ])('%s is refused, never guessed at', (_label, text) => {
    expect(failure(text)).toMatch(/\(line \d+\)$/);
  });

  it('nesting without end is refused instead of exhausting the stack', () => {
    expect(failure(`a: ${'['.repeat(500)}${']'.repeat(500)}\n`)).toContain('nested too deeply');
    const deep = Array.from({ length: 200 }, (_, i) => `${' '.repeat(i)}k:`).join('\n');
    expect(failure(`${deep}\n`)).toContain('nested too deeply');
  });
});
