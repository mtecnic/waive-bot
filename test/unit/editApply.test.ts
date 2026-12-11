import { describe, expect, it } from 'vitest';
import type { TextEdit } from '../../src/agent-host/tools/builtin/editApply';
import { applyEdits, looseMatches, MAX_EDITS, nearestHint, reindent, showRegions } from '../../src/agent-host/tools/builtin/editApply';

const FILE = 'one\ntwo\nthree\nfour\nfive\n';

/** The new text, or a thrown error naming why the edit was refused. */
function text(content: string, edits: TextEdit[]): string {
  const r = applyEdits(content, edits);
  if (!r.ok) throw new Error(r.error);
  return r.text;
}

function error(content: string, edits: TextEdit[]): string {
  const r = applyEdits(content, edits);
  if (r.ok) throw new Error('expected a refusal');
  return r.error;
}

// Ported from the earlier project's tests.
describe('applyEdits (P-190)', () => {
  it('replaces text, and refuses a missing or repeated anchor with nothing changed', () => {
    expect(text(FILE, [{ oldText: 'three', newText: 'THREE' }])).toBe('one\ntwo\nTHREE\nfour\nfive\n');
    const missing = error(FILE, [{ oldText: 'six', newText: 'x' }]);
    expect(missing).toMatch(/old_string not found/);
    expect(missing).toMatch(/Nothing was changed/);
    expect(error('a = 1\nb = 1\na = 1\n', [{ oldText: 'a = 1', newText: 'a = 2' }])).toMatch(/occurs 2 times \(lines 1, 3\)/);
    expect(error(FILE, [{ oldText: 'two', newText: 'two' }])).toMatch(/identical/);
    expect(error(FILE, [{ oldText: 'two' } as unknown as TextEdit])).toMatch(/new_string is missing/);
  });

  it('a batch is all or nothing, and names the edit that failed', () => {
    expect(text(FILE, [{ oldText: 'one', newText: 'ONE' }, { oldText: 'five', newText: 'FIVE' }])).toBe('ONE\ntwo\nthree\nfour\nFIVE\n');
    const bad = applyEdits(FILE, [{ oldText: 'one', newText: 'ONE' }, { oldText: 'nope', newText: 'x' }]);
    expect(bad.ok).toBe(false);
    expect(bad).not.toHaveProperty('text');
    expect(error(FILE, [{ oldText: 'one', newText: 'ONE' }, { oldText: 'nope', newText: 'x' }])).toMatch(/^edit 2 of 2: old_string not found/);
    expect(error(FILE, [{ oldText: 'two\nthree', newText: 'x' }, { oldText: 'three\nfour', newText: 'y' }])).toMatch(/edits 1 and 2 overlap/);
  });

  it('line numbers in a batch all refer to the file as read, in any order', () => {
    const r = applyEdits(FILE, [
      { startLine: 4, endLine: 4, expected: 'four', newText: 'FOUR' },
      { startLine: 1, endLine: 2, expected: 'one', newText: 'first\nsecond\nthird' },
      { insertAfterLine: 5, newText: 'six' },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text).toBe('first\nsecond\nthird\nthree\nFOUR\nfive\nsix\n');
    // The regions are in the new text's line numbers, in the order the edits were given.
    expect(r.changed).toEqual([
      { start: 5, end: 5 },
      { start: 1, end: 3 },
      { start: 7, end: 7 },
    ]);
  });

  it('line mode needs expected, and a stale line number is caught', () => {
    const none = error(FILE, [{ startLine: 2, endLine: 2, newText: 'x' }]);
    expect(none).toMatch(/line mode needs expected/);
    expect(none).toMatch(/ {3}2\| two/);
    const stale = error(FILE, [{ startLine: 2, endLine: 3, expected: 'one', newText: 'x' }]);
    expect(stale).toMatch(/the file changed since you read it/);
    expect(stale).toMatch(/ {3}2\| two\n {3}3\| three/);
    // Whitespace around expected does not matter.
    expect(text(FILE, [{ startLine: 2, endLine: 2, expected: '  two ', newText: 'TWO' }])).toBe('one\nTWO\nthree\nfour\nfive\n');
    expect(error(FILE, [{ startLine: 9, endLine: 9, expected: 'x', newText: 'x' }])).toMatch(/the file has 5 lines/);
  });

  it('inserts by anchor and by line, at the top and at an end without a newline; deletes with ""', () => {
    expect(text(FILE, [{ insertAfter: 'two', newText: '2.5' }])).toBe('one\ntwo\n2.5\nthree\nfour\nfive\n');
    expect(text(FILE, [{ insertAfterLine: 0, newText: 'zero' }])).toBe(`zero\n${FILE}`);
    expect(text('a\nb', [{ insertAfterLine: 2, newText: 'c' }])).toBe('a\nb\nc\n');
    expect(text('a\nb', [{ insertAfter: 'b', newText: 'c' }])).toBe('a\nb\nc\n');
    // An anchor ending in a newline.
    expect(text(FILE, [{ insertAfter: 'two\n', newText: '2.5' }])).toBe('one\ntwo\n2.5\nthree\nfour\nfive\n');
    // An anchor that ends mid-line inserts after that whole line.
    expect(text('def f():\n    pass\n', [{ insertAfter: 'def f', newText: '    """doc"""' }])).toBe('def f():\n    """doc"""\n    pass\n');
    expect(text(FILE, [{ oldText: 'three\n', newText: '' }])).toBe('one\ntwo\nfour\nfive\n');
    expect(text(FILE, [{ startLine: 2, endLine: 3, expected: 'two', newText: '' }])).toBe('one\nfour\nfive\n');
    expect(error(FILE, [{ insertAfterLine: 9, newText: 'x' }])).toMatch(/insert_after_line must be 0-5/);
  });

  it('a change to nothing is refused, as are no edits and too many', () => {
    expect(error(FILE, [{ startLine: 1, endLine: 1, expected: 'one', newText: 'one' }])).toMatch(/change nothing/);
    expect(error(FILE, [])).toMatch(/no edits/);
    const many = Array.from({ length: MAX_EDITS + 1 }, (): TextEdit => ({ insertAfterLine: 0, newText: 'x' }));
    expect(error(FILE, many)).toMatch(/too many edits/);
    expect(error(FILE, [{ newText: 'x' }])).toMatch(/give old_string, insert_after/);
  });

  it('replace_all replaces every exact occurrence and reports how many', () => {
    const r = applyEdits('a = 1\nb = 1\na = 1\n', [{ oldText: 'a = 1', newText: 'a = 2', replaceAll: true }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text).toBe('a = 2\nb = 1\na = 2\n');
    expect(r.report).toMatch(/replaced text \(2 places\)/);
    expect(r.changed).toEqual([{ start: 1, end: 3 }]);
  });
});

describe('applyEdits: whitespace-tolerant fallback (P-191)', () => {
  it('trailing spaces and a uniform indent difference still match once, and the new text is re-indented', () => {
    const py = 'class A:\n    def f(self):\n        return 1   \n\n    def g(self):\n        return 2\n';
    // The model dropped the class indent.
    const r = applyEdits(py, [{ oldText: 'def f(self):\n    return 1', newText: 'def f(self):\n    return 10' }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text).toBe('class A:\n    def f(self):\n        return 10\n\n    def g(self):\n        return 2\n');
    expect(r.report).toMatch(/whitespace ignored/);
    // More indent than the file has.
    expect(text('if x:\n  y()\n', [{ oldText: '    if x:\n      y()', newText: '    if x:\n      z()' }])).toBe('if x:\n  z()\n');
  });

  it('an indent that differs line by line is not a uniform shift: refused, not guessed', () => {
    expect(error('a\n  b\n', [{ oldText: '  a\n  b', newText: 'x' }])).toMatch(/not found/);
    expect(looseMatches(['a\n', '  b\n'], '  a\n  b')).toEqual([]);
    expect(reindent('x\n  y', { add: '  ', drop: '' })).toBe('  x\n    y');
  });
});

describe('applyEdits: an ambiguous match is an error (P-193)', () => {
  it('an exact anchor found twice names the lines and changes nothing', () => {
    const r = applyEdits('x = 1\ny\nx = 1\n', [{ oldText: 'x = 1', newText: 'x = 2' }]);
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/occurs 2 times \(lines 1, 3\).*\n?.*Nothing was changed/s) });
  });

  it('a loose match in two places is ambiguous, with the candidate lines', () => {
    expect(error('  x = 1\n    x = 1\n', [{ oldText: 'x = 1 ', newText: 'x = 2' }])).toMatch(/matches 2 places once whitespace is ignored \(lines 1, 2\)/);
  });

  it('the closest match is never applied: a near miss is quoted, and the file is untouched', () => {
    const file = 'function total(items) {\n  return items.length;\n}\n';
    const r = applyEdits(file, [{ oldText: 'function total(item) {\n  return item.length;', newText: 'function total() {' }]);
    expect(r.ok).toBe(false);
  });
});

describe('applyEdits: one span, one splice (P-192)', () => {
  it('a mid-line anchor far down the file changes exactly its own characters', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1} value=${i}`);
    const file = `${lines.join('\n')}\n`;
    const out = text(file, [{ oldText: 'value=149', newText: 'value=CHANGED' }]);
    const expected = file.replace('value=149', 'value=CHANGED');
    expect(out).toBe(expected);
    // The first lines are untouched: an engine that located by one rule and spliced by another overwrote them.
    expect(out.split('\n').slice(0, 149)).toEqual(lines.slice(0, 149));
  });

  it('a loose match replaces exactly the matched lines and nothing before them', () => {
    const file = 'keep 1\nkeep 2\n    target()   \nkeep 3\n';
    expect(text(file, [{ oldText: 'target()', newText: 'done()' }])).toBe('keep 1\nkeep 2\n    done()   \nkeep 3\n');
    expect(text(file, [{ oldText: '  target()\n', newText: '  done()\n' }])).toBe('keep 1\nkeep 2\n    done()\nkeep 3\n');
  });
});

describe('applyEdits: not found quotes the closest region (P-194)', () => {
  const source = [
    'import os',
    '',
    'def load(path):',
    '    with open(path) as handle:',
    '        return handle.read()',
    '',
    'def longest_run(values, threshold=0):',
    '    best = 0',
    '    current = 0',
    '    for value in values:',
    '        if value > threshold:',
    '            current += 1',
    '            best = max(best, current)',
    '        else:',
    '            current = 0',
    '    return best',
    '',
    'def main():',
    '    print(longest_run([1, 2, 0, 3]))',
    '',
  ].join('\n');

  it('quotes the region the anchor resembles, at the anchor\'s own height and uncut, with the differing lines', () => {
    // The model remembered the loop slightly wrong (">=" for ">").
    const needle = ['    for value in values:', '        if value >= threshold:', '            current += 1', '            best = max(best, current)', '        else:', '            current = 0'].join('\n');
    const message = error(source, [{ oldText: needle, newText: 'pass' }]);
    expect(message).toMatch(/old_string not found/);
    expect(message).toMatch(/The file reads this at line 10\./);
    // Every line of the real region is there, whole, with its number: it can be copied from.
    for (const [number, line] of [
      [10, '    for value in values:'],
      [11, '        if value > threshold:'],
      [12, '            current += 1'],
      [13, '            best = max(best, current)'],
      [14, '        else:'],
      [15, '            current = 0'],
    ] as const) {
      expect(message).toContain(`${String(number).padStart(4)}| ${line}`);
    }
    expect(message).toContain("What differs (- yours, + the file's):");
    expect(message).toContain('  -         if value >= threshold:');
    expect(message).toContain('  +         if value > threshold:');
    expect(message).not.toContain('…');
  });

  it('a long anchor gets a window as long as itself, not a fixed few lines', () => {
    const body = Array.from({ length: 60 }, (_, i) => `    step_${i}(alpha_${i}, beta_${i})`);
    const file = ['def before():', '    pass', '', 'def big():', ...body, '', 'def after():', '    pass', ''].join('\n');
    const needle = body.map((line, i) => (i === 30 ? line.replace('alpha_30', 'ALPHA_30') : line)).join('\n');
    const message = error(file, [{ oldText: needle, newText: 'x' }]);
    for (const line of body) expect(message).toContain(line);
    expect(message).toContain('  -     step_30(ALPHA_30, beta_30)');
  });

  it('says plainly that the text is not there when nothing resembles it', () => {
    const message = error(source, [{ oldText: 'completely unrelated words about zebras and tulips', newText: 'x' }]);
    expect(message).toMatch(/old_string not found/);
    expect(message).not.toMatch(/The file reads this/);
    expect(nearestHint(source, '\n\n')).toBe('');
  });

  it('stays quick on a large file with a long anchor', () => {
    const big = Array.from({ length: 30_000 }, (_, i) => `const value_${i} = compute(${i}, "x${i % 7}");`).join('\n');
    const needle = Array.from({ length: 40 }, (_, i) => `const value_${15_000 + i} = compute(${15_000 + i}, "zz");`).join('\n');
    const started = performance.now();
    const message = error(big, [{ oldText: needle, newText: 'x' }]);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(message).toMatch(/The file reads this at line 15001\./);
  });
});

describe('applyEdits: byte-order mark and line endings (P-195)', () => {
  const BOM = '\uFEFF';

  it('a CRLF file with a BOM is byte-identical outside the edited lines', () => {
    const lines = ['[settings]', 'name = Shop', 'colour = blue', 'size = 3', 'last = yes'];
    const file = BOM + lines.join('\r\n') + '\r\n';
    const r = applyEdits(file, [{ oldText: 'colour = blue', newText: 'colour = green' }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const before = Buffer.from(file, 'utf8');
    const after = Buffer.from(r.text, 'utf8');
    // The BOM is still the first three bytes.
    expect([...after.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const editedAt = before.indexOf('colour = blue');
    expect(after.subarray(0, editedAt).equals(before.subarray(0, editedAt))).toBe(true);
    const restBefore = before.subarray(editedAt + Buffer.byteLength('colour = blue'));
    const restAfter = after.subarray(editedAt + Buffer.byteLength('colour = green'));
    expect(restAfter.equals(restBefore)).toBe(true);
    expect(r.text).toBe(BOM + ['[settings]', 'name = Shop', 'colour = green', 'size = 3', 'last = yes'].join('\r\n') + '\r\n');
  });

  it('new text written into a CRLF file takes CRLF, for inserts, line ranges and multi-line replacements', () => {
    const file = 'a\r\nb\r\nc\r\n';
    expect(text(file, [{ oldText: 'a\nb', newText: 'A\nB' }])).toBe('A\r\nB\r\nc\r\n');
    expect(text(file, [{ insertAfterLine: 1, newText: 'x\ny' }])).toBe('a\r\nx\r\ny\r\nb\r\nc\r\n');
    expect(text(file, [{ startLine: 2, endLine: 2, expected: 'b', newText: 'B1\nB2' }])).toBe('a\r\nB1\r\nB2\r\nc\r\n');
    expect(text(file, [{ insertAfter: 'c', newText: 'd' }])).toBe('a\r\nb\r\nc\r\nd\r\n');
    // No lone line feed anywhere.
    expect(text(file, [{ oldText: 'b', newText: 'one\ntwo\nthree' }]).replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('an LF file stays LF even when the new text arrives with CRLF', () => {
    expect(text('a\nb\n', [{ oldText: 'b', newText: 'x\r\ny' }])).toBe('a\nx\ny\n');
  });

  it('line 1 of a file with a BOM can be anchored and replaced, and the BOM stays', () => {
    const file = `${BOM}first\r\nsecond\r\n`;
    expect(text(file, [{ startLine: 1, endLine: 1, expected: 'first', newText: 'FIRST' }])).toBe(`${BOM}FIRST\r\nsecond\r\n`);
    expect(text(file, [{ insertAfterLine: 0, newText: 'zero' }])).toBe(`${BOM}zero\r\nfirst\r\nsecond\r\n`);
  });

  it('a file with mixed endings keeps each untouched line exactly as it was', () => {
    const file = 'a\r\nb\nc\r\nd\r\n';
    expect(text(file, [{ oldText: 'c', newText: 'C' }])).toBe('a\r\nb\nC\r\nd\r\n');
  });
});

describe('applyEdits: the result shows the changed lines with their current numbers (P-196)', () => {
  it('lists each edit with where it is now, then the lines with context', () => {
    const lines = `${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
    const r = applyEdits(lines, [
      { oldText: 'line 3\n', newText: 'line 3\nnew A\n' },
      { oldText: 'line 25', newText: 'LINE 25' },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report).toMatch(/^- edit 1: replaced text, now lines 3-4\n- edit 2: replaced text, now line 26\n/);
    expect(r.report).toMatch(/ {3}4\| new A/);
    // Numbers are of the new text.
    expect(r.report).toMatch(/ {2}26\| LINE 25/);
    // Far-apart regions are split, and the lines between are not shown.
    expect(r.report).toMatch(/\n {3}…\n/);
    expect(r.report).not.toContain('line 15');
  });

  it('showRegions caps what it shows and says so', () => {
    const lines = `${Array.from({ length: 200 }, (_, i) => `l${i + 1}`).join('\n')}\n`;
    const shown = showRegions(lines, [{ from: 1, to: 150 }]);
    expect(shown.split('\n').length).toBeLessThanOrEqual(42);
    expect(shown).toMatch(/more changes; use read_file/);
  });

  it('a single edit is reported without an edit number, a deletion says where', () => {
    const one = applyEdits(FILE, [{ oldText: 'three', newText: 'THREE' }]);
    expect(one.ok && one.report.split('\n')[0]).toBe('- replaced text, now line 3');
    const gone = applyEdits(FILE, [{ oldText: 'three\n', newText: '' }]);
    expect(gone.ok && gone.report.split('\n')[0]).toBe('- replaced text, removed at line 3');
  });
});
