/**
 * Reads one file's diff text into lines for the review page. The text is
 * what a bot changed in a file: it is only ever cut into lines and shown as
 * text. Nothing here interprets a line's content, and nothing a line says
 * can accept, reject or apply anything.
 */
export type DiffLine =
  | { kind: 'context' | 'add' | 'del'; text: string; oldNo?: number; newNo?: number }
  /** The start of a part of the file: "Around line 12". */
  | { kind: 'hunk'; text: string; oldNo: number; newNo: number }
  /** Something said about the lines, not a line of the file. */
  | { kind: 'note'; text: string };

export interface ParsedPatch {
  lines: DiffLine[];
  additions: number;
  deletions: number;
  /** The diff says the file is not text. */
  binary: boolean;
  /** More lines than the page shows; the rest were left out of `lines`. */
  cut: boolean;
}

/** Enough to read a change by eye; a longer one is accepted or rejected as a whole. */
export const MAX_SHOWN_DIFF_LINES = 2000;

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parsePatch(diff: string, options: { maxLines?: number } = {}): ParsedPatch {
  const maxLines = options.maxLines ?? MAX_SHOWN_DIFF_LINES;
  const out: ParsedPatch = { lines: [], additions: 0, deletions: 0, binary: false, cut: false };
  const rows = diff.replace(/\r\n/g, '\n').split('\n');
  // The text ends with a newline, which is not one more line of the file.
  if (rows[rows.length - 1] === '') rows.pop();
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const push = (line: DiffLine): void => {
    if (out.lines.length < maxLines) out.lines.push(line);
    else out.cut = true;
  };
  for (const row of rows) {
    const hunk = HUNK.exec(row);
    if (hunk !== null) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      push({ kind: 'hunk', text: `Around line ${Math.max(1, newNo)}`, oldNo, newNo });
      continue;
    }
    if (!inHunk) {
      // Everything before the first part is git's heading for the file (names, modes, ids). The page shows
      // the file's name itself and does not repeat it; only "this is not text" matters here.
      if (row === 'GIT binary patch' || row.startsWith('Binary files ')) out.binary = true;
      continue;
    }
    const mark = row[0];
    const text = row.slice(1);
    if (mark === '+') {
      out.additions++;
      push({ kind: 'add', text, newNo });
      newNo++;
    } else if (mark === '-') {
      out.deletions++;
      push({ kind: 'del', text, oldNo });
      oldNo++;
    } else if (mark === '\\') {
      push({ kind: 'note', text: 'The file does not end with a line break here.' });
    } else if (mark === ' ' || row === '') {
      // A context line that is empty in the file sometimes arrives without its leading space.
      push({ kind: 'context', text, oldNo, newNo });
      oldNo++;
      newNo++;
    } else if (row.startsWith('diff --git ')) {
      // The text of one file never holds a second heading; if it does, what follows is not this file's.
      break;
    }
  }
  return out;
}
