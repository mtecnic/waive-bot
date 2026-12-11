import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// Windows and macOS treat names that differ only in case as one file. Two source modules such as
// `Thing.tsx` and `thing.ts` then resolve to the same file there, and the app opens to an empty window.
describe('file names work on a case-insensitive disk', () => {
  it('no two tracked source modules share a name apart from case and extension', () => {
    const files = execFileSync('git', ['ls-files', 'src', 'test', 'scripts'], { encoding: 'utf8' }).split('\n').filter(f => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(f));
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const file of files) {
      const key = file.toLowerCase().replace(/\.(d\.)?[a-z]+$/, '');
      const other = seen.get(key);
      if (other !== undefined) clashes.push(`${other} and ${file}`);
      else seen.set(key, file);
    }
    expect(clashes).toEqual([]);
  });

  it('no two tracked paths differ only in case', () => {
    const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const lower = new Map<string, string>();
    const clashes: string[] = [];
    for (const file of files) {
      const other = lower.get(file.toLowerCase());
      if (other !== undefined) clashes.push(`${other} and ${file}`);
      else lower.set(file.toLowerCase(), file);
    }
    expect(clashes).toEqual([]);
  });
});
