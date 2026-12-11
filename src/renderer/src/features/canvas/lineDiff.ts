/**
 * A small line diff for the "earlier versions" menu (ledger row P-373):
 * which lines an older version had that the file no longer has, and which
 * the file has now that the older version did not.
 *
 * The longest common run of lines is found with the classic table, after
 * the lines both versions start and end with are set aside (most edits
 * touch a small part of a file, so the table is usually tiny). Past a size
 * bound no table is built and the caller is told the versions are too long
 * to compare, rather than freezing the page on two large files.
 */
export interface DiffLine {
  kind: 'same' | 'removed' | 'added';
  text: string;
  /** Line number in the older version, for `same` and `removed`. */
  oldLine?: number;
  /** Line number in the newer version, for `same` and `added`. */
  newLine?: number;
}

export interface LineDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** True when the versions were too long to compare line by line. `lines` is then empty. */
  tooLong: boolean;
}

/** The most cells the comparison table may have. About 16 MB of numbers at the bound. */
export const MAX_DIFF_CELLS = 4_000_000;

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  // A final line break ends the last line; it does not start an empty one.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function lineDiff(older: string, newer: string, maxCells: number = MAX_DIFF_CELLS): LineDiff {
  const a = splitLines(older);
  const b = splitLines(newer);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const n = endA - start;
  const m = endB - start;
  if (n * m > maxCells) return { lines: [], added: 0, removed: 0, tooLong: true };

  // table[i * (m + 1) + j]: the longest common run of a[start+i..] and b[start+j..].
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[start + i] === b[start + j] ? (table[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
    }
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (let k = 0; k < start; k += 1) lines.push({ kind: 'same', text: a[k] ?? '', oldLine: k + 1, newLine: k + 1 });
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      lines.push({ kind: 'same', text: a[start + i] ?? '', oldLine: start + i + 1, newLine: start + j + 1 });
      i += 1;
      j += 1;
    } else if (i < n && (j >= m || (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0))) {
      // Removed lines come before the added ones that replaced them, as a reader expects.
      lines.push({ kind: 'removed', text: a[start + i] ?? '', oldLine: start + i + 1 });
      removed += 1;
      i += 1;
    } else {
      lines.push({ kind: 'added', text: b[start + j] ?? '', newLine: start + j + 1 });
      added += 1;
      j += 1;
    }
  }
  for (let k = 0; endA + k < a.length; k += 1) lines.push({ kind: 'same', text: a[endA + k] ?? '', oldLine: endA + k + 1, newLine: endB + k + 1 });
  return { lines, added, removed, tooLong: false };
}

/**
 * The diff with long unchanged stretches folded away: each change keeps
 * `context` lines around it, and a `null` marks where lines were left out.
 */
export function foldUnchanged(lines: readonly DiffLine[], context = 3): (DiffLine | null)[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, at) => {
    if (line.kind === 'same') return;
    for (let k = Math.max(0, at - context); k <= Math.min(lines.length - 1, at + context); k += 1) keep[k] = 1;
  });
  const out: (DiffLine | null)[] = [];
  lines.forEach((line, at) => {
    if (keep[at] === 1) out.push(line);
    else if (out.length === 0 || out[out.length - 1] !== null) out.push(null);
  });
  return out;
}
