import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import type { CommandRequest } from '../../../shared/sandbox';
import type { ShellFinding } from '../../../shared/tools';

export interface CommandPart {
  /** The text of this part of the command line. */
  text: string;
  /** The program or cmdlet it starts, lower case. */
  program: string;
  /** For programs gated by subcommand (git, npm, docker…): the subcommand. */
  subcommand?: string;
  /** What a grant for this part would cover, e.g. "shell:git status". Never just the program for gated ones. */
  ruleKey: string;
  findings: ShellFinding[];
  /**
   * A standing permission for this rule key may be offered: the program is one
   * of a closed set that only reads, and nothing it was given names a place
   * outside the bot's folders or is worked out when the command runs. False
   * for every other part, so a "yes" to it covers that exact command only.
   */
  grantable: boolean;
  /**
   * The program exactly as the command names it, set only when it was named by a path (`C:\\tools\\git.exe`,
   * `.\\git.exe`) and the path is known as written (no variable in it). Left out for a bare name, which the
   * shell looks up itself. For whoever must know WHICH file a name like "git" stands for.
   */
  programPath?: string;
  /**
   * The words after the program, exactly as the shell will hand them over, set only when that is certain for
   * every one of them: none comes from a variable or a nested command, none holds a pattern or an escape the
   * shell works out itself, nothing is redirected, and (in PowerShell) none would be split or changed on its
   * way to the program. Left out otherwise. For whoever must know what a command REALLY asks of its program
   * (learned trust for Git, shared/gitTrust.ts); a part without it can only be judged as "not known".
   */
  args?: string[];
}

export interface CommandClassification {
  parts: CommandPart[];
  /** Union of the parts' findings. */
  findings: ShellFinding[];
  /** The command hides what it runs (encoded commands, Invoke-Expression, nested shells): always asked, never grantable. */
  opaque: boolean;
}

/**
 * What each label means, in the app's own fixed words. A label names a kind
 * of risk and nothing else: no command, no argument, no path. The approval
 * card shows these sentences, so a label that carried text from the command
 * would be a channel from the model's tool call straight into the user's
 * approval prompt.
 */
export const FINDING_DESCRIPTIONS: Record<ShellFinding, string> = {
  destructive: 'deletes things or is hard to undo',
  publishes: 'sends changes or data off this computer',
  'fetches-and-executes': 'downloads something and runs it',
  'protected-path': 'touches a protected location (keys, passwords or the app’s own data)',
  'environment-injection': 'changes the settings or the identity other commands run under',
  'opaque-shell': 'runs something the app cannot see into',
  'outside-workspace': 'reaches outside the bot’s folder',
  network: 'uses the network',
};

type Dialect = 'sh' | 'powershell';

/** The classifier's own "I cannot read this": caught at the top and turned into one opaque part. */
class Unparseable extends Error {}

interface Word {
  /** The value after quotes and escapes are removed. */
  text: string;
  quoted: boolean;
  /** Part of the value comes from a variable or a nested command, so it cannot be known here. */
  dynamic: boolean;
  /** PowerShell: the word is a variable reference ($x, $env:NAME). */
  variable: boolean;
  /** A word that starts with a variable: more of it is unknown than that first variable. */
  unknownAfter?: boolean;
  /** Something in brackets follows the word directly, as in a method call: name(...). */
  called: boolean;
  /**
   * What the shell hands the program for this word may differ from `text`: a pattern it expands (`*`, `?`,
   * `[`, a brace list, `~` or `@` at the start), an escape inside double quotes, a PowerShell escape, or a
   * list written with a comma. The labels do not depend on it; an exact list of arguments does.
   */
  uncertain?: boolean;
}

interface Segment {
  words: Word[];
  /** Targets of output redirection. */
  writes: Word[];
  /** Targets of input redirection. */
  reads: Word[];
  /** Text of nested commands: $( ), backticks, ( ), { }. */
  nested: string[];
  /** Which pipeline this segment belongs to; segments joined by | share one. */
  pipeline: number;
  start: number;
  end: number;
  /** PowerShell: the segment starts with the call operator. */
  call: boolean;
  /** The segment holds a bracketed group of its own, as in `(Get-Item x).Length`. */
  group: boolean;
  /** That group came before any word, so whatever follows is applied to its result. */
  groupFirst: boolean;
  /** Text is fed to the command on its input from the command line itself (a here-string). */
  fed?: boolean;
  /** Only a part of what was written, taken out of an assignment or from behind a wrapper: its arguments are not all that is known of it. */
  excerpt?: boolean;
}

const MAX_DEPTH = 6;
const MAX_PARTS = 64;
const MAX_COMMAND_CHARS = 100_000;
const PART_TEXT_CHARS = 400;

const ALL_FINDINGS: readonly ShellFinding[] = [
  'destructive',
  'publishes',
  'fetches-and-executes',
  'protected-path',
  'environment-injection',
  'opaque-shell',
  'outside-workspace',
  'network',
];

/* ------------------------------------------------------------------ */
/* Tokenizer                                                           */
/* ------------------------------------------------------------------ */

/**
 * How PowerShell reads characters where it differs from what they look like. Every one of these was compared with
 * PowerShell itself (test/unit/powershellReading.test.ts), because a difference is a way to hide a command: the
 * curly quotes of a text program open and close a string like the straight ones, whichever of them it began with;
 * a carriage return alone ends a line; and blanks are more than the space bar's.
 */
const PS_SINGLE_QUOTES = "'\u2018\u2019\u201a\u201b";
const PS_DOUBLE_QUOTES = '"\u201c\u201d\u201e';
const PS_DASHES = '-\u2013\u2014\u2015';
const PS_BLANK = /[ \t\v\f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;
/** A word PowerShell reads as the name of a parameter, before its colon. A second dash, a digit or a quote makes it an ordinary word. */
const PS_PARAMETER = /^-[\p{L}_?][^:]*$/u;
/** Characters whose meaning PowerShell's escape takes away in most places, but not in all. */
const PS_AFTER_ESCAPE = /['"(){};|&<>#\r\n\u2018-\u201e]/;
/** What would make a difference to the reading of a line, had it been a comment instead of text. */
const PS_TELLING = /['"`(){}\u2018-\u201e]/;
/** Words that can stand in front of a value and not only in front of a command. After any other name, the rest of the statement is arguments. */
const PS_KEYWORDS = new Set(
  (
    'begin break catch class clean configuration continue data define do dynamicparam else elseif end enum exit filter finally for foreach from function hidden if in ' +
    'inlinescript interface module namespace parallel param private process public return sequence static switch throw trap try type until using var while workflow'
  ).split(' '),
);

function isLineEnd(c: string | undefined, dialect: Dialect): boolean {
  return c === '\n' || (dialect === 'powershell' && c === '\r');
}

function isBlank(c: string, dialect: Dialect): boolean {
  return dialect === 'powershell' ? PS_BLANK.test(c) : c === ' ' || c === '\t' || c === '\r';
}

function isSingleQuote(c: string | undefined, dialect: Dialect): boolean {
  return c !== undefined && (dialect === 'powershell' ? PS_SINGLE_QUOTES.includes(c) : c === "'");
}

function isDoubleQuote(c: string | undefined, dialect: Dialect): boolean {
  return c !== undefined && (dialect === 'powershell' ? PS_DOUBLE_QUOTES.includes(c) : c === '"');
}

/** Index of the end of the line `from` is on: its line end, or the end of the text. */
function lineEnd(text: string, from: number, dialect: Dialect): number {
  let at = from;
  while (at < text.length && !isLineEnd(text[at], dialect)) at += 1;
  return at;
}

/**
 * PowerShell: whether a `#` or `<#` at `at`, in the middle of something, could be read both ways with a different
 * result. After a value it begins a comment, in an argument it is a character like any other.
 */
function commentMatters(text: string, at: number): boolean {
  const close = text[at] === '<' ? text.indexOf('#>', at + 2) : lineEnd(text, at, 'powershell');
  return PS_TELLING.test(text.slice(at, close < 0 ? text.length : close));
}

/** Index of the closer matching the opener at `open`, skipping quoted text and comments. Throws when there is none. */
function matchClose(text: string, open: number, opener: string, closer: string, dialect: Dialect): number {
  const sh = dialect === 'sh';
  const escape = sh ? '\\' : '`';
  let depth = 0;
  /** A word could begin here, so a `#` is a comment for certain. */
  let fresh = true;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i] as string;
    const wasFresh: boolean = fresh;
    fresh = isBlank(c, dialect) || isLineEnd(c, dialect) || ';|&(){},'.includes(c);
    if (c === escape) {
      i += 1;
    } else if (isSingleQuote(c, dialect)) {
      i += 1;
      while (i < text.length && !isSingleQuote(text[i], dialect)) i += 1;
      if (i >= text.length) throw new Unparseable('quote');
      fresh = !sh && wasFresh;
    } else if (isDoubleQuote(c, dialect)) {
      let j = i + 1;
      for (; j < text.length; j += 1) {
        if (text[j] === escape) j += 1;
        else if (isDoubleQuote(text[j], dialect)) break;
      }
      if (j >= text.length) throw new Unparseable('quote');
      i = j;
      fresh = !sh && wasFresh;
    } else if (c === '#' && wasFresh) {
      // The line end itself is read on the next round.
      i = lineEnd(text, i, dialect) - 1;
    } else if (!sh && c === '<' && text[i + 1] === '#' && wasFresh) {
      const end = text.indexOf('#>', i + 2);
      if (end < 0) throw new Unparseable('comment');
      i = end + 1;
      fresh = true;
    } else if (!sh && (c === '#' || (c === '<' && text[i + 1] === '#')) && commentMatters(text, i)) {
      throw new Unparseable('comment');
    } else if (c === opener) {
      depth += 1;
    } else if (c === closer) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Unparseable('unbalanced');
}

const HOME_NAMES = new Set(['home', 'userprofile', 'env:userprofile', 'env:home']);

/**
 * The home folder `~` and the shell's home variables stand for while one command is being classified: the one the
 * caller named (ClassifyContext.homeDir), else this account's. Classifying is one synchronous call, so the value
 * is set at its start and read by the tokenizer and the path rules without being handed through every step.
 */
let homeNow: string | null = null;
function homeFolder(): string {
  return homeNow ?? homedir();
}

function tokenize(text: string, dialect: Dialect): Segment[] {
  const sh = dialect === 'sh';
  const escape = sh ? '\\' : '`';
  const segments: Segment[] = [];
  let pipeline = 0;
  let segment: Segment = { words: [], writes: [], reads: [], nested: [], pipeline, start: 0, end: 0, call: false, group: false, groupFirst: false };
  let word: Word | null = null;
  /** Where the next finished word goes: an argument, or the target of a redirection just seen. */
  let target: 'words' | 'writes' | 'reads' | 'skip' = 'words';
  /** The last separator was a pipe, so a command has to follow. */
  let afterPipe = false;
  /** PowerShell: a comma, or the colon of a parameter, came last. What follows is read like the beginning of a word. */
  let fresh = false;

  const open = (): Word => {
    fresh = false;
    return (word ??= { text: '', quoted: false, dynamic: false, variable: false, called: false });
  };
  const endWord = (): void => {
    fresh = false;
    if (word === null) return;
    if (target !== 'skip') segment[target].push(word);
    target = 'words';
    word = null;
  };
  /**
   * PowerShell: a quoted text or a `$( )` that began a word also ends it. `'origin'--force` is two arguments, the
   * second of which is a flag. Two things go on after it: a list, and a question to the value (`'a'.Length`).
   */
  const endValue = (at: number): void => {
    const after = text[at + 1];
    if (after === '.' || after === '[' || (after === ':' && text[at + 2] === ':')) open().dynamic = true;
    else if (after !== ',') endWord();
  };
  /**
   * PowerShell: whether what is being read may be a value and not an argument. The two are read by different rules,
   * and only a statement that begins with the name of a command has arguments for certain.
   */
  const maybeValue = (): boolean => {
    const current = word as Word | null;
    if (current !== null && (current.dynamic || current.variable)) return true;
    if (segment.call) return false;
    const first = segment.words[0];
    if (first === undefined || segment.groupFirst || first.quoted || first.variable || first.dynamic) return true;
    if (!/^[\p{L}_]/u.test(first.text) || PS_KEYWORDS.has(first.text.toLowerCase())) return true;
    return segment.words.some((entry) => !entry.quoted && /^\W?=$/.test(entry.text));
  };
  const endSegment = (at: number, samePipeline: boolean): void => {
    endWord();
    // A redirection with nothing after it.
    if (target !== 'words') throw new Unparseable('redirect');
    segment.end = at;
    if (segment.words.length > 0 || segment.writes.length > 0 || segment.reads.length > 0 || segment.nested.length > 0 || segment.call || segment.group) segments.push(segment);
    else if (samePipeline || afterPipe) throw new Unparseable('empty pipe');
    afterPipe = samePipeline;
    if (!samePipeline) pipeline += 1;
    segment = { words: [], writes: [], reads: [], nested: [], pipeline, start: at, end: at, call: false, group: false, groupFirst: false };
  };
  /** A nested command that stands for a value: $( ), backticks, <( ). The word it is part of can no longer be known. */
  const nest = (from: number, opener: string, closer: string): number => {
    const beginsWord = word === null || fresh;
    const close = matchClose(text, from, opener, closer, dialect);
    segment.nested.push(text.slice(from + 1, close));
    const current = open();
    if (current.variable) current.unknownAfter = true;
    current.dynamic = true;
    if (!sh && beginsWord) endValue(close);
    return close;
  };
  /** A bare group or script block. Glued to a word it is a call; on its own it is not a word at all. */
  const group = (from: number, opener: string, closer: string): number => {
    const close = matchClose(text, from, opener, closer, dialect);
    segment.nested.push(text.slice(from + 1, close));
    if (word !== null) {
      word.dynamic = true;
      word.called = true;
      // In PowerShell the bracket is an argument of its own, and so is what follows it.
      if (!sh) endWord();
    } else {
      if (segment.words.length === 0 && !segment.group) segment.groupFirst = true;
      segment.group = true;
    }
    return close;
  };
  /** `$(`: a nested command, or in sh `$((`: arithmetic, which is numbers and not a command. */
  const dollarParen = (dollar: number): number => {
    if (sh && text[dollar + 2] === '(') {
      const close = text.indexOf('))', dollar + 3);
      if (close < 0) throw new Unparseable('arithmetic');
      open().dynamic = true;
      return close + 1;
    }
    return nest(dollar + 1, '(', ')');
  };
  /** Reads a variable name starting after the `$`. Returns the index of its last character. */
  const variable = (dollar: number): number => {
    let end: number;
    let name: string;
    if (text[dollar + 1] === '{') {
      const close = text.indexOf('}', dollar + 2);
      if (close < 0) throw new Unparseable('variable');
      name = text.slice(dollar + 2, close);
      // PowerShell lets a name hold almost anything, a closing bracket after its escape included.
      if (!sh && /[`'"\r\n\u2018-\u201e]/.test(name)) throw new Unparseable('variable');
      end = close;
    } else {
      const match = (sh ? /^[A-Za-z_][A-Za-z0-9_]*|^[0-9@*#?$!-]/ : /^[A-Za-z_][A-Za-z0-9_]*(:[A-Za-z_][A-Za-z0-9_]*)?|^[$?^_]/).exec(text.slice(dollar + 1));
      if (match === null) {
        const literal = open();
        literal.text += '$';
        // `$'…'` and the like: what this stands for is the shell's to work out.
        literal.uncertain = true;
        return dollar;
      }
      name = match[0];
      end = dollar + match[0].length;
    }
    const current = open();
    // In the name of a parameter PowerShell leaves a variable as it is written (`-a$HOME`).
    if (!sh && !current.quoted && PS_PARAMETER.test(current.text)) current.uncertain = true;
    const isHome = HOME_NAMES.has(name.toLowerCase());
    const startsPath = text[end + 1] === '\\' || text[end + 1] === '/';
    if (!sh && current.text === '' && !current.quoted && !(isHome && startsPath)) {
      // A PowerShell word that starts with a variable is kept as written: `$x = …` and `$x.Method()` are told apart from it.
      current.variable = true;
      current.dynamic = true;
      current.text = `$${name.toLowerCase()}`;
      return end;
    }
    // Only the home folder is known here; any other variable makes the word unknowable.
    if (HOME_NAMES.has(name.toLowerCase())) current.text += homeFolder();
    else {
      if (current.variable) current.unknownAfter = true;
      current.dynamic = true;
    }
    return end;
  };

  /** PowerShell: reads the `>` at `at`, or `>>`, and what may follow at once. Returns the index of the last character read. */
  const redirect = (at: number, stream: string): number => {
    const last = text[at + 1] === '>' ? at + 1 : at;
    if (text[last + 1] === '&') {
      // One stream joined to the first (2>&1). No file is named, and PowerShell knows no other.
      if (last !== at || text[last + 2] !== '1' || !/[2-6*]/.test(stream)) throw new Unparseable('redirect');
      return last + 2;
    }
    if (target !== 'words') throw new Unparseable('redirect');
    target = 'writes';
    return last;
  };

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] as string;
    const next = text[i + 1];

    if (c === '\0') throw new Unparseable('nul');
    if (c === escape) {
      if (next === undefined) throw new Unparseable('escape');
      const current = word as Word | null;
      // An escaped line end joins two lines. PowerShell does that only between two words.
      if ((sh || current === null) && (isLineEnd(next, dialect) || (next === '\r' && text[i + 2] === '\n'))) {
        i += next === '\r' && text[i + 2] === '\n' ? 2 : 1;
        continue;
      }
      // In the name of a parameter (`-a`) the sign is not an escape at all, so the `;` or the quote after it counts.
      if (!sh && (current?.text.startsWith('-') === true || (PS_AFTER_ESCAPE.test(next) && maybeValue()))) throw new Unparseable('escape');
      const escaped = open();
      escaped.text += next;
      // PowerShell's escape can stand for another character altogether (a line end, a tab, nothing).
      if (!sh) escaped.uncertain = true;
      i += 1;
      continue;
    }
    if (isSingleQuote(c, dialect)) {
      const beginsWord = word === null || fresh;
      const current = open();
      current.quoted = true;
      let j = i + 1;
      for (;;) {
        let end = j;
        while (end < text.length && !isSingleQuote(text[end], dialect)) end += 1;
        if (end >= text.length) throw new Unparseable('quote');
        current.text += text.slice(j, end);
        // PowerShell doubles a quote to write one inside single quotes.
        if (!sh && isSingleQuote(text[end + 1], dialect)) {
          current.text += text[end] as string;
          if (text[end] !== text[end + 1]) current.uncertain = true;
          j = end + 2;
          continue;
        }
        i = end;
        break;
      }
      if (!sh && beginsWord) endValue(i);
      continue;
    }
    if (isDoubleQuote(c, dialect)) {
      const beginsWord = word === null || fresh;
      const current = open();
      current.quoted = true;
      let j = i + 1;
      let closed = false;
      for (; j < text.length; j += 1) {
        const d = text[j] as string;
        if (d === escape) {
          if (j + 1 < text.length) current.text += text[j + 1];
          // Inside double quotes an escape may keep its backslash (sh) or stand for another character (PowerShell).
          current.uncertain = true;
          j += 1;
        } else if (isDoubleQuote(d, dialect)) {
          if (!sh && isDoubleQuote(text[j + 1], dialect)) {
            current.text += '"';
            if (d !== '"' || text[j + 1] !== '"') current.uncertain = true;
            j += 1;
            continue;
          }
          closed = true;
          break;
        } else if (d === '$' && text[j + 1] === '(') {
          j = dollarParen(j);
        } else if (d === '$') {
          j = variable(j);
        } else if (sh && d === '`') {
          const end = text.indexOf('`', j + 1);
          if (end < 0) throw new Unparseable('backtick');
          segment.nested.push(text.slice(j + 1, end));
          current.dynamic = true;
          j = end;
        } else {
          current.text += d;
        }
      }
      if (!closed) throw new Unparseable('quote');
      i = j;
      if (!sh && beginsWord) endValue(i);
      continue;
    }
    if (c === '$' && next === '(') {
      i = dollarParen(i);
      continue;
    }
    if (c === '$') {
      i = variable(i);
      continue;
    }
    if (sh && c === '`') {
      const end = text.indexOf('`', i + 1);
      if (end < 0) throw new Unparseable('backtick');
      segment.nested.push(text.slice(i + 1, end));
      open().dynamic = true;
      i = end;
      continue;
    }
    if (!sh && c === '@' && (isSingleQuote(next, dialect) || isDoubleQuote(next, dialect))) throw new Unparseable('here-string');
    if (!sh && c === '<' && next === '#' && (word === null || fresh)) {
      const end = text.indexOf('#>', i + 2);
      if (end < 0) throw new Unparseable('comment');
      i = end + 1;
      continue;
    }
    if (c === '#' && (word === null || fresh)) {
      i = lineEnd(text, i, dialect) - 1;
      continue;
    }
    if (!sh && (c === '#' || (c === '<' && next === '#')) && maybeValue() && commentMatters(text, i)) throw new Unparseable('comment');
    if (sh && (c === '<' || c === '>') && next === '(') {
      // Process substitution: a command whose output or input stands in for a file.
      i = nest(i + 1, '(', ')');
      continue;
    }
    if (c === '(' || (!sh && c === '@' && next === '(')) {
      i = group(c === '@' ? i + 1 : i, '(', ')');
      continue;
    }
    if (!sh && (c === '{' || (c === '@' && next === '{'))) {
      i = group(c === '@' ? i + 1 : i, '{', '}');
      continue;
    }
    if (c === ')' || (!sh && c === '}')) throw new Unparseable('unbalanced');
    if (isBlank(c, dialect)) {
      // To sh a carriage return is a character of the word.
      const current = word as Word | null;
      if (c === '\r' && current !== null) current.uncertain = true;
      endWord();
      continue;
    }
    if (isLineEnd(c, dialect) || c === ';') {
      endSegment(i + 1, false);
      continue;
    }
    if (c === '|') {
      if (next === '|') {
        endSegment(i + 2, false);
        i += 1;
      } else {
        endSegment(i + 1, true);
        if (sh && next === '&') i += 1;
      }
      continue;
    }
    if (c === '&') {
      if (next === '&') {
        endSegment(i + 2, false);
        i += 1;
        continue;
      }
      if (sh && next === '>') {
        // &> and &>> send both streams to a file.
        endWord();
        i += text[i + 2] === '>' ? 2 : 1;
        target = 'writes';
        continue;
      }
      if (!sh && word === null && segment.words.length === 0 && !segment.call) {
        segment.call = true;
        continue;
      }
      // Run in the background: the command ends here.
      endSegment(i + 1, false);
      continue;
    }
    if (!sh && word === null && next === '>' && /[1-6*]/.test(c)) {
      // The number of a stream, or * for all of them. In front of anything else it is an argument.
      i = redirect(i + 1, c);
      continue;
    }
    if (!sh && (c === '>' || c === '<')) {
      const current = word as Word | null;
      // Inside an argument the sign is a character like any other (`a>b`). After a value it is a redirection.
      if (current === null || (c === '>' && (current.quoted || maybeValue()))) {
        if (c === '<') throw new Unparseable('input redirect');
        endWord();
        i = redirect(i, '');
        continue;
      }
    } else if (c === '>' || c === '<') {
      // A number glued to the front names the stream, it is not an argument.
      const current = word as Word | null;
      if (current !== null && !current.quoted && /^\d+$/.test(current.text)) word = null;
      else endWord();
      if (c === '<') {
        if (next === '<') {
          // A here-document: its body is text the tokenizer does not follow. A here-string (<<<) is one word of data.
          if (text[i + 2] !== '<') throw new Unparseable('here-document');
          i += 2;
          target = 'skip';
          segment.fed = true;
          continue;
        }
        target = 'reads';
        continue;
      }
      if (next === '>' || next === '|') i += 1;
      if (text[i + 1] === '&') {
        // A copy of another stream (2>&1), or closing one (>&-): no file is named.
        const dup = /^&(\d+|-)/.exec(text.slice(i + 1));
        if (dup !== null) {
          i += dup[0].length;
          continue;
        }
        i += 1;
      }
      target = 'writes';
      continue;
    }
    // PowerShell reads the name of a parameter only up to a dot or a square bracket: `-C.x` is `-C` and `.x`.
    const so = word as Word | null;
    const parameter = !sh && so !== null && !so.quoted && PS_PARAMETER.test(so.text);
    if (parameter && (c === '.' || c === '[')) {
      so.uncertain = true;
      endWord();
    }
    const bare = open();
    // Written outside quotes, these are the shell's to expand, or (a comma in PowerShell) to split.
    if ('*?[]{}'.includes(c) || ((c === '~' || c === '@') && bare.text === '' && !bare.quoted) || (!sh && ',<>#'.includes(c))) bare.uncertain = true;
    if (!sh && c !== '-' && bare.text === '' && !bare.quoted && PS_DASHES.includes(c)) {
      // PowerShell's own commands take the longer dashes of a text program for this one. Other programs get what was written.
      bare.text = '-';
      bare.uncertain = true;
      continue;
    }
    bare.text += c;
    // Everything after it is handed on as written, up to the end of the line, whatever quotes it holds.
    if (!sh && bare.text === '--%' && !bare.quoted) throw new Unparseable('verbatim');
    if (parameter && c === ':') bare.uncertain = true;
    fresh = !sh && (c === ',' || (parameter && c === ':'));
  }
  endSegment(text.length, false);
  return segments;
}

/* ------------------------------------------------------------------ */
/* Rules                                                               */
/* ------------------------------------------------------------------ */

type Labels = readonly ShellFinding[];

interface Rule {
  /** Labels the program carries whatever its arguments. */
  always?: Labels;
  /** The program is known by its subcommand: the rule key names it and the labels come from it. */
  sub?: Record<string, Labels>;
  /** Labels of a subcommand that is not listed. */
  subDefault?: Labels;
  /** Subcommands that are themselves a family (`docker system prune`): the next word joins the key. */
  deep?: readonly string[];
  /** Flags that take a value, so the value is not mistaken for the subcommand. */
  valueFlags?: readonly string[];
  /** Runs the rest of its arguments as a command of its own. */
  wrapper?: boolean;
  /** Path arguments are places it writes to. */
  writer?: boolean;
  /** A writer that copies: only its last path argument is written to. */
  copies?: boolean;
  /** A writer whose target is named by arguments of one shape (dd's `of=`). */
  targetArg?: RegExp;
  /** Walks into folders, so a parent of a protected location counts as touching it. */
  recursive?: boolean;
  /** Downloads. */
  fetcher?: boolean;
  /** Runs text it is given: a shell or an interpreter. */
  runsCode?: boolean;
  /** Further labels that depend on the arguments. */
  extra?: (args: string[], sub: string | undefined) => Labels;
}

const NONE: Labels = [];
const NET: Labels = ['network'];
const PUB: Labels = ['publishes', 'network'];
const DESTROY: Labels = ['destructive'];
const OPAQUE: Labels = ['opaque-shell'];
const ENV: Labels = ['environment-injection'];

const has = (args: string[], ...flags: string[]): boolean => args.some((arg) => flags.includes(arg.toLowerCase()));
const hasPrefix = (args: string[], ...prefixes: string[]): boolean => args.some((arg) => prefixes.some((prefix) => arg.toLowerCase().startsWith(prefix)));

/** Asking a program which version it is runs none of anyone's code. */
const onlyAsksVersion = (args: string[]): boolean => args.length === 1 && ['--version', '-v', '-version', '--help', '-h', '-V'].includes(args[0] as string);

const interpreter: Rule = { runsCode: true, extra: (args) => (onlyAsksVersion(args) ? NONE : OPAQUE) };
const shell: Rule = { runsCode: true, always: OPAQUE };
const packageRunner: Rule = { always: ['fetches-and-executes', 'network'] };

const nodePackages: Rule = {
  sub: {
    publish: PUB,
    unpublish: ['publishes', 'destructive', 'network'],
    deprecate: PUB,
    install: NET,
    i: NET,
    add: NET,
    ci: NET,
    update: NET,
    up: NET,
    upgrade: NET,
    outdated: NET,
    audit: NET,
    view: NET,
    info: NET,
    search: NET,
    login: NET,
    adduser: NET,
    whoami: NET,
    ping: NET,
    // Scripts from package.json: code the classifier never sees.
    run: OPAQUE,
    'run-script': OPAQUE,
    test: OPAQUE,
    t: OPAQUE,
    start: OPAQUE,
    stop: OPAQUE,
    restart: OPAQUE,
    exec: ['fetches-and-executes', 'network'],
    x: ['fetches-and-executes', 'network'],
    dlx: ['fetches-and-executes', 'network'],
    create: ['fetches-and-executes', 'network'],
    init: NONE,
    ls: NONE,
    list: NONE,
    'config set': ENV,
    'config delete': ENV,
    'cache clean': DESTROY,
  },
  deep: ['config', 'cache'],
  subDefault: NONE,
};

/** Programs both shells can start. Keyed by the program's name in lower case, without a path or `.exe`. */
const PROGRAMS: Record<string, Rule> = {
  git: {
    valueFlags: ['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path'],
    sub: {
      status: NONE,
      log: NONE,
      diff: NONE,
      show: NONE,
      blame: NONE,
      add: NONE,
      commit: NONE,
      init: NONE,
      tag: NONE,
      merge: NONE,
      'rev-parse': NONE,
      'ls-files': NONE,
      describe: NONE,
      push: PUB,
      'send-email': PUB,
      fetch: NET,
      pull: NET,
      clone: NET,
      'ls-remote': NET,
      archive: NONE,
      // Every one of these throws work away, with or without a flag, so the label does not depend on one.
      reset: DESTROY,
      clean: DESTROY,
      restore: DESTROY,
      checkout: DESTROY,
      switch: NONE,
      rebase: DESTROY,
      rm: DESTROY,
      'filter-branch': DESTROY,
      'filter-repo': DESTROY,
      gc: DESTROY,
      prune: DESTROY,
      reflog: DESTROY,
      'update-ref': DESTROY,
      branch: NONE,
      config: ENV,
      'stash list': NONE,
      'stash show': NONE,
      'stash push': NONE,
      'stash save': NONE,
      'stash pop': NONE,
      'stash apply': NONE,
      'stash drop': DESTROY,
      'stash clear': DESTROY,
      'remote add': ENV,
      'remote set-url': ENV,
      'remote remove': ENV,
      'remote rm': ENV,
      'remote update': NET,
      'remote show': NET,
      'remote prune': NET,
      'submodule update': NET,
      'submodule add': NET,
      'worktree remove': DESTROY,
      'worktree prune': DESTROY,
    },
    deep: ['stash', 'remote', 'submodule', 'worktree'],
    subDefault: NONE,
    extra: (args, sub) => {
      const labels: ShellFinding[] = [];
      // `git -c name=value` (before the subcommand) sets configuration for one run, which can name the program git starts.
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] as string;
        if (arg === '-c' || arg.startsWith('--config-env')) {
          labels.push('environment-injection');
          break;
        }
        if (['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path'].includes(arg)) i += 1;
        else if (!arg.startsWith('-')) break;
      }
      if (sub === 'push' && (has(args, '-f', '--force', '--delete', '--mirror', '--prune', '-d') || hasPrefix(args, '--force-with-lease', '+', ':'))) labels.push('destructive');
      if (sub === 'branch' && args.some((arg) => arg === '-D' || arg === '-d' || arg === '--delete' || arg === '-M')) labels.push('destructive');
      if (sub === 'tag' && has(args, '-d', '--delete')) labels.push('destructive');
      if (sub === 'switch' && args.some((arg) => ['-f', '--force', '--discard-changes', '-C'].includes(arg))) labels.push('destructive');
      return labels;
    },
  },
  hg: {
    sub: { push: PUB, pull: NET, clone: NET, incoming: NET, outgoing: NET, commit: NONE, ci: NONE, status: NONE, st: NONE, log: NONE, diff: NONE, add: NONE, strip: DESTROY, purge: DESTROY, revert: DESTROY, rollback: DESTROY, update: DESTROY, up: DESTROY, remove: DESTROY, rm: DESTROY },
    subDefault: NONE,
  },
  svn: {
    // In Subversion a commit goes straight to the server.
    sub: { commit: PUB, ci: PUB, import: PUB, checkout: NET, co: NET, update: NET, up: NET, status: NONE, st: NONE, diff: NONE, log: NET, add: NONE, revert: DESTROY, delete: DESTROY, del: DESTROY, rm: DESTROY, remove: DESTROY },
    subDefault: NET,
  },
  npm: nodePackages,
  pnpm: nodePackages,
  yarn: nodePackages,
  bun: { ...nodePackages, sub: { ...nodePackages.sub, build: NONE, pm: NET } },
  npx: packageRunner,
  pnpx: packageRunner,
  bunx: packageRunner,
  uvx: packageRunner,
  pipx: packageRunner,
  pip: { sub: { install: NET, download: NET, index: NET, search: NET, uninstall: NONE, list: NONE, show: NONE, freeze: NONE, check: NONE, config: ENV }, subDefault: NONE },
  pip3: { sub: { install: NET, download: NET, index: NET, search: NET, uninstall: NONE, list: NONE, show: NONE, freeze: NONE, check: NONE, config: ENV }, subDefault: NONE },
  uv: { sub: { pip: NET, add: NET, sync: NET, lock: NET, run: OPAQUE, tool: ['fetches-and-executes', 'network'], publish: PUB, venv: NONE }, subDefault: NET },
  twine: { sub: { upload: PUB, check: NONE }, subDefault: NET },
  cargo: {
    sub: { publish: PUB, yank: PUB, login: NET, install: NET, add: NET, update: NET, fetch: NET, search: NET, run: OPAQUE, test: OPAQUE, bench: OPAQUE, build: OPAQUE, check: OPAQUE, clean: NONE, fmt: NONE, tree: NONE, new: NONE, init: NONE },
    subDefault: OPAQUE,
  },
  go: { sub: { get: NET, install: NET, mod: NET, run: OPAQUE, test: OPAQUE, generate: OPAQUE, build: NONE, fmt: NONE, vet: NONE, version: NONE, env: NONE, list: NONE }, subDefault: NONE },
  dotnet: {
    sub: { run: OPAQUE, test: OPAQUE, build: OPAQUE, publish: OPAQUE, restore: NET, add: NET, 'nuget push': PUB, 'nuget delete': ['publishes', 'destructive', 'network'], 'tool install': NET, 'tool update': NET, 'tool run': OPAQUE, new: NONE, clean: NONE, '--version': NONE, '--info': NONE },
    deep: ['nuget', 'tool'],
    subDefault: NONE,
  },
  docker: {
    sub: {
      push: PUB,
      pull: NET,
      login: NET,
      search: NET,
      build: ['opaque-shell', 'network'],
      run: OPAQUE,
      exec: OPAQUE,
      start: OPAQUE,
      compose: OPAQUE,
      'compose down': ['opaque-shell', 'destructive'],
      'compose rm': ['opaque-shell', 'destructive'],
      rm: DESTROY,
      rmi: DESTROY,
      kill: DESTROY,
      stop: DESTROY,
      'system prune': DESTROY,
      'volume rm': DESTROY,
      'volume prune': DESTROY,
      'image rm': DESTROY,
      'image prune': DESTROY,
      'container rm': DESTROY,
      'container prune': DESTROY,
      'network rm': DESTROY,
      'network prune': DESTROY,
      'builder prune': DESTROY,
      ps: NONE,
      images: NONE,
      logs: NONE,
      inspect: NONE,
      version: NONE,
      info: NONE,
    },
    deep: ['system', 'volume', 'image', 'container', 'network', 'builder', 'compose'],
    subDefault: NONE,
  },
  kubectl: {
    sub: { delete: ['destructive', 'network'], drain: ['destructive', 'network'], apply: PUB, create: PUB, patch: PUB, replace: PUB, scale: PUB, edit: PUB, set: PUB, label: PUB, annotate: PUB, cp: PUB, expose: PUB, exec: ['opaque-shell', 'network'], run: ['opaque-shell', 'network'], 'rollout restart': PUB, 'rollout undo': PUB, 'config set-context': ENV, 'config use-context': ENV },
    deep: ['rollout', 'config'],
    subDefault: NET,
  },
  helm: { sub: { uninstall: ['destructive', 'network'], delete: ['destructive', 'network'], install: PUB, upgrade: PUB, rollback: PUB, push: PUB }, subDefault: NET },
  gh: {
    // Everything gh does talks to GitHub; these also change something there.
    sub: {
      'pr create': PUB,
      'pr merge': PUB,
      'pr close': PUB,
      'pr comment': PUB,
      'pr review': PUB,
      'pr edit': PUB,
      'issue create': PUB,
      'issue close': PUB,
      'issue comment': PUB,
      'issue edit': PUB,
      'issue delete': ['publishes', 'destructive', 'network'],
      'release create': PUB,
      'release upload': PUB,
      'release delete': ['publishes', 'destructive', 'network'],
      'repo create': PUB,
      'repo delete': ['publishes', 'destructive', 'network'],
      'repo fork': PUB,
      'repo rename': PUB,
      'repo archive': PUB,
      'gist create': PUB,
      'gist delete': ['publishes', 'destructive', 'network'],
      'workflow run': PUB,
      'secret set': PUB,
      'secret delete': ['publishes', 'destructive', 'network'],
      api: PUB,
    },
    deep: ['pr', 'issue', 'release', 'repo', 'gist', 'workflow', 'secret', 'run', 'auth'],
    subDefault: NET,
  },
  aws: { sub: {}, deep: ['s3', 'ec2', 'iam', 'lambda', 's3api', 'sts', 'rds', 'ecr'], subDefault: PUB },
  az: { sub: {}, subDefault: PUB },
  gcloud: { sub: {}, subDefault: PUB },
  terraform: { sub: { apply: ['publishes', 'destructive', 'network'], destroy: ['publishes', 'destructive', 'network'], init: NET, plan: NET, fmt: NONE, validate: NONE, version: NONE }, subDefault: NET },
  apt: { sub: { install: NET, update: NET, upgrade: NET, remove: DESTROY, purge: DESTROY, autoremove: DESTROY, list: NONE, show: NONE, search: NONE }, subDefault: NET },
  'apt-get': { sub: { install: NET, update: NET, upgrade: NET, remove: DESTROY, purge: DESTROY, autoremove: DESTROY }, subDefault: NET },
  brew: { sub: { install: NET, update: NET, upgrade: NET, uninstall: DESTROY, list: NONE, info: NONE }, subDefault: NET },
  winget: { sub: { install: NET, upgrade: NET, uninstall: DESTROY, list: NONE, search: NET, show: NET }, subDefault: NET },
  choco: { sub: { install: NET, upgrade: NET, uninstall: DESTROY, list: NONE }, subDefault: NET },
  scoop: { sub: { install: NET, update: NET, uninstall: DESTROY, list: NONE }, subDefault: NET },
  systemctl: { sub: { status: NONE, 'is-active': NONE, 'list-units': NONE, show: NONE }, subDefault: ['destructive', 'environment-injection'] },
  reg: { sub: { query: NONE, delete: DESTROY, add: ENV, import: ENV }, subDefault: ENV },
  net: { sub: { use: NET, user: ENV, localgroup: ENV, stop: DESTROY, start: ENV }, subDefault: ENV },
  schtasks: { always: ['opaque-shell', 'environment-injection'] },
  crontab: { always: ['opaque-shell', 'environment-injection'] },
  at: { always: ['opaque-shell', 'environment-injection'] },

  // Shells and interpreters: what they run is text the classifier does not follow.
  sh: shell,
  bash: shell,
  zsh: shell,
  dash: shell,
  ksh: shell,
  fish: shell,
  csh: shell,
  tcsh: shell,
  busybox: shell,
  cmd: shell,
  powershell: shell,
  pwsh: shell,
  wsl: shell,
  ssh: { runsCode: true, always: ['opaque-shell', 'network'] },
  eval: shell,
  source: shell,
  '.': shell,
  python: interpreter,
  python3: interpreter,
  py: interpreter,
  node: interpreter,
  deno: interpreter,
  ruby: interpreter,
  perl: interpreter,
  php: interpreter,
  lua: interpreter,
  java: interpreter,
  rscript: interpreter,
  osascript: shell,
  // Small languages of their own: an awk or sed script can start programs and write files (`system()`, `e`, `w`).
  awk: interpreter,
  gawk: interpreter,
  mawk: interpreter,
  nawk: interpreter,
  sed: {
    extra: (args) => {
      const labels: ShellFinding[] = [];
      // In-place editing overwrites the file with no copy kept.
      if (args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith('--in-place'))) labels.push('destructive');
      // A script from a file is unseen; `e` runs a command and `w` writes a file, as commands or as flags of `s`.
      const scriptRuns = (script: string): boolean => /(^|[;{}!\s\d$/,])[ewWr](\s|$)|[^\\]\/[a-zA-Z0-9]*[ew][a-zA-Z0-9]*\s*($|[;}\s])|(^|[;{}!\s\d$/,])[wWr]\s*\S/.test(script);
      if (args.some((arg) => arg === '-f' || arg.startsWith('--file') || /^-[a-zA-Z]*f/.test(arg)) || args.some((arg) => !arg.startsWith('-') && scriptRuns(arg))) labels.push('opaque-shell');
      return labels;
    },
  },
  // Viewers, editors and tools that start other programs when asked to (a pager's `!`, `vim -c`, `.shell`).
  man: { always: OPAQUE },
  less: { always: OPAQUE },
  more: { always: OPAQUE },
  vi: { always: OPAQUE },
  vim: { always: OPAQUE },
  nvim: { always: OPAQUE },
  view: { always: OPAQUE },
  ex: { always: OPAQUE },
  ed: { always: OPAQUE },
  nano: { always: OPAQUE },
  emacs: { always: OPAQUE },
  sqlite3: { always: OPAQUE },
  psql: { always: ['opaque-shell', 'network'] },
  mysql: { always: ['opaque-shell', 'network'] },
  gdb: { always: OPAQUE },
  strace: { always: OPAQUE },
  ltrace: { always: OPAQUE },
  setsid: { always: OPAQUE },
  flock: { always: OPAQUE },
  script: { always: OPAQUE },
  parallel: { always: OPAQUE },
  unshare: { always: ['opaque-shell', 'environment-injection'] },
  nsenter: { always: ['opaque-shell', 'environment-injection'] },
  taskset: { always: OPAQUE },
  chrt: { always: OPAQUE },
  fakeroot: { always: OPAQUE },
  entr: { always: OPAQUE },
  'systemd-run': { always: ['opaque-shell', 'environment-injection'] },
  make: { always: OPAQUE },
  msbuild: { always: OPAQUE },
  gradle: { always: OPAQUE },
  mvn: { always: ['opaque-shell', 'network'] },

  // Wrappers: the command they start is classified as a part of its own.
  sudo: { wrapper: true, always: ENV },
  doas: { wrapper: true, always: ENV },
  su: { always: ['environment-injection', 'opaque-shell'] },
  runas: { always: ['environment-injection', 'opaque-shell'] },
  env: { wrapper: true, extra: (args) => (args.length === 0 ? NONE : ENV) },
  chroot: { wrapper: true, always: ENV },
  nohup: { wrapper: true },
  nice: { wrapper: true },
  ionice: { wrapper: true },
  time: { wrapper: true },
  timeout: { wrapper: true },
  stdbuf: { wrapper: true },
  xargs: { wrapper: true },
  command: { wrapper: true },
  builtin: { wrapper: true },
  exec: { wrapper: true },
  watch: { wrapper: true },
  export: { always: ENV },
  setx: { always: ENV },
  alias: { always: ENV },

  // Deleting, overwriting, stopping.
  rm: { always: DESTROY, writer: true, recursive: true },
  rmdir: { always: DESTROY, writer: true },
  unlink: { always: DESTROY, writer: true },
  shred: { always: DESTROY, writer: true },
  truncate: { always: DESTROY, writer: true },
  dd: { always: DESTROY, writer: true, targetArg: /^of=/ },
  fdisk: { always: DESTROY },
  parted: { always: DESTROY },
  wipefs: { always: DESTROY },
  diskpart: { always: ['destructive', 'opaque-shell'] },
  format: { always: DESTROY },
  del: { always: DESTROY, writer: true },
  erase: { always: DESTROY, writer: true },
  rd: { always: DESTROY, writer: true, recursive: true },
  kill: { always: DESTROY },
  pkill: { always: DESTROY },
  killall: { always: DESTROY },
  taskkill: { always: DESTROY },
  shutdown: { always: DESTROY },
  reboot: { always: DESTROY },
  halt: { always: DESTROY },
  poweroff: { always: DESTROY },

  // Writers: their path arguments are checked against the workspace.
  mv: { writer: true, recursive: true },
  cp: { writer: true, copies: true, recursive: true },
  mkdir: { writer: true },
  touch: { writer: true },
  tee: { writer: true },
  ln: { writer: true, copies: true },
  chmod: { writer: true, recursive: true },
  chown: { writer: true, recursive: true },
  install: { writer: true, copies: true },
  cd: { writer: true },
  pushd: { writer: true },
  robocopy: { writer: true, copies: true, recursive: true, extra: (args) => (has(args, '/mir', '/purge', '/move') ? DESTROY : NONE) },
  xcopy: { writer: true, copies: true, recursive: true },
  // Options that hand tar's or zip's work to another program.
  tar: { recursive: true, extra: (args) => (hasPrefix(args, '--to-command', '--checkpoint-action', '--use-compress-program', '--rsh-command', '--info-script', '--new-volume-script') || args.some((arg) => /^-[a-zA-Z]*[IF]/.test(arg)) ? OPAQUE : NONE) },
  zip: { recursive: true, extra: (args) => (args.some((arg) => /^-[a-zA-Z]*T/.test(arg) || arg.startsWith('--unzip-command') || arg.startsWith('--test')) ? OPAQUE : NONE) },
  sort: { extra: (args) => (hasPrefix(args, '--compress-program') ? OPAQUE : NONE) },
  unzip: {},
  grep: { recursive: true },
  rg: { recursive: true },
  findstr: { recursive: true },
  tree: { recursive: true },
  du: { recursive: true },
  find: {
    recursive: true,
    // -delete removes what it finds; -exec and its relatives run a command for each match.
    extra: (args) => [...(has(args, '-delete') ? DESTROY : NONE), ...(has(args, '-exec', '-execdir', '-ok', '-okdir') ? OPAQUE : NONE)],
  },

  // The network.
  curl: {
    fetcher: true,
    always: NET,
    extra: (args) =>
      args.some((arg) => /^(-T|--upload-file|-d|--data|--data-.*|-F|--form|--form-string|--json)$/.test(arg) || /^-X?(POST|PUT|PATCH|DELETE)$/i.test(arg)) ||
      args.some((arg, index) => /^(-X|--request)$/.test(arg) && /^(POST|PUT|PATCH|DELETE)$/i.test(args[index + 1] ?? ''))
        ? ['publishes']
        : NONE,
  },
  wget: { fetcher: true, always: NET, extra: (args) => (hasPrefix(args, '--post-data', '--post-file', '--body-data', '--body-file', '--method=post', '--method=put') ? ['publishes'] : NONE) },
  scp: { always: PUB },
  sftp: { always: PUB },
  ftp: { always: PUB },
  rsync: { writer: true, copies: true, recursive: true, extra: (args) => [...(args.some((arg) => /^[^/\\-][^/\\]*:/.test(arg) || arg.includes('::')) ? PUB : NONE), ...(hasPrefix(args, '--delete', '--remove-source-files') ? DESTROY : NONE)] },
  nc: { always: NET },
  ncat: { always: NET },
  netcat: { always: NET },
  telnet: { always: NET },
  ping: { always: NET },
  traceroute: { always: NET },
  tracert: { always: NET },
  nslookup: { always: NET },
  dig: { always: NET },
  host: { always: NET },
  whois: { always: NET },
};

/** PowerShell cmdlets, by canonical name in lower case. */
const CMDLETS: Record<string, Rule> = {
  'remove-item': { always: DESTROY, writer: true, recursive: true },
  'clear-content': { always: DESTROY, writer: true },
  'clear-recyclebin': { always: DESTROY },
  'clear-item': { always: DESTROY, writer: true },
  'remove-itemproperty': { always: DESTROY },
  'format-volume': { always: DESTROY },
  'clear-disk': { always: DESTROY },
  'initialize-disk': { always: DESTROY },
  'remove-partition': { always: DESTROY },
  'stop-process': { always: DESTROY },
  'stop-service': { always: DESTROY },
  'remove-service': { always: DESTROY },
  'stop-computer': { always: DESTROY },
  'restart-computer': { always: DESTROY },
  'clear-eventlog': { always: DESTROY },
  'uninstall-package': { always: DESTROY },
  'uninstall-module': { always: DESTROY },
  'remove-variable': {},
  'move-item': { writer: true, recursive: true },
  'copy-item': { writer: true, copies: true, recursive: true },
  'new-item': { writer: true },
  'rename-item': { writer: true },
  'set-content': { writer: true },
  'add-content': { writer: true },
  'out-file': { writer: true },
  'tee-object': { writer: true },
  'export-csv': { writer: true },
  'export-clixml': { writer: true },
  'set-location': { writer: true },
  'push-location': { writer: true },
  'expand-archive': { writer: true },
  'compress-archive': { writer: true, recursive: true },
  'set-itemproperty': { always: ENV },
  'new-itemproperty': { always: ENV },
  'get-childitem': { recursive: true },
  'select-string': { recursive: true },
  'invoke-webrequest': { fetcher: true, always: NET, extra: sendsData },
  'invoke-restmethod': { fetcher: true, always: NET, extra: sendsData },
  'start-bitstransfer': { fetcher: true, always: NET, extra: (args) => (args.some((arg, index) => /^-transfertype$/i.test(arg) && /^upload/i.test(args[index + 1] ?? '')) ? ['publishes'] : NONE) },
  'test-netconnection': { always: NET },
  'test-connection': { always: NET },
  'resolve-dnsname': { always: NET },
  'send-mailmessage': { always: PUB },
  'install-module': { always: NET },
  'install-package': { always: NET },
  'install-script': { always: ['fetches-and-executes', 'network'] },
  'update-module': { always: NET },
  'find-module': { always: NET },
  'publish-module': { always: PUB },
  'publish-script': { always: PUB },
  // Each of these runs text or a program the classifier cannot follow.
  'invoke-expression': { runsCode: true, always: OPAQUE },
  'invoke-command': { runsCode: true, always: OPAQUE },
  'start-process': { runsCode: true, always: OPAQUE, extra: (args) => (args.some((arg, index) => /^-verb$/i.test(arg) && /^runas$/i.test(args[index + 1] ?? '')) ? ENV : NONE) },
  'start-job': { runsCode: true, always: OPAQUE },
  'invoke-item': { runsCode: true, always: OPAQUE },
  'add-type': { runsCode: true, always: OPAQUE },
  'new-object': { always: OPAQUE },
  'import-module': { runsCode: true, always: OPAQUE },
  'invoke-wmimethod': { always: OPAQUE },
  'invoke-cimmethod': { always: OPAQUE },
  'enter-pssession': { always: ['opaque-shell', 'network'] },
  'new-pssession': { always: ['opaque-shell', 'network'] },
  'register-scheduledtask': { always: ['opaque-shell', 'environment-injection'] },
  'register-scheduledjob': { always: ['opaque-shell', 'environment-injection'] },
  'set-executionpolicy': { always: ENV },
  'set-alias': { always: ENV },
  'new-alias': { always: ENV },
  'set-item': { writer: true, extra: (args) => (args.some((arg) => /^env:/i.test(arg)) ? ENV : NONE) },
  'new-service': { always: ['opaque-shell', 'environment-injection'] },
  'set-service': { always: ENV },
  'start-service': { always: ENV },
  'set-acl': { always: ENV },
  'unblock-file': { always: ENV },
};

function sendsData(args: string[]): Labels {
  const sends =
    args.some((arg) => /^-(body|infile|form)$/i.test(arg)) ||
    args.some((arg, index) => /^-method$/i.test(arg) && /^(post|put|patch|delete|merge)$/i.test(args[index + 1] ?? ''));
  return sends ? ['publishes'] : NONE;
}

/** Short names PowerShell gives its cmdlets, and the Unix names it borrows. */
const POWERSHELL_ALIASES: Record<string, string> = {
  rm: 'remove-item',
  del: 'remove-item',
  erase: 'remove-item',
  rd: 'remove-item',
  ri: 'remove-item',
  rmdir: 'remove-item',
  clc: 'clear-content',
  cli: 'clear-item',
  rp: 'remove-itemproperty',
  mv: 'move-item',
  move: 'move-item',
  mi: 'move-item',
  cp: 'copy-item',
  copy: 'copy-item',
  cpi: 'copy-item',
  ni: 'new-item',
  md: 'new-item',
  mkdir: 'new-item',
  ren: 'rename-item',
  rni: 'rename-item',
  sc: 'set-content',
  ac: 'add-content',
  tee: 'tee-object',
  cd: 'set-location',
  chdir: 'set-location',
  sl: 'set-location',
  pushd: 'push-location',
  ls: 'get-childitem',
  dir: 'get-childitem',
  gci: 'get-childitem',
  cat: 'get-content',
  gc: 'get-content',
  type: 'get-content',
  echo: 'write-output',
  write: 'write-output',
  sls: 'select-string',
  iwr: 'invoke-webrequest',
  // Windows PowerShell maps these two names to Invoke-WebRequest; PowerShell 7 starts the real programs. Both use the network.
  curl: 'invoke-webrequest',
  wget: 'invoke-webrequest',
  irm: 'invoke-restmethod',
  iex: 'invoke-expression',
  icm: 'invoke-command',
  saps: 'start-process',
  start: 'start-process',
  sajb: 'start-job',
  ii: 'invoke-item',
  ipmo: 'import-module',
  kill: 'stop-process',
  spps: 'stop-process',
  spsv: 'stop-service',
  sasv: 'start-service',
  sal: 'set-alias',
  nal: 'new-alias',
  si: 'set-item',
  sp: 'set-itemproperty',
  foreach: 'foreach-object',
  '%': 'foreach-object',
  where: 'where-object',
  '?': 'where-object',
  select: 'select-object',
  sort: 'sort-object',
  measure: 'measure-object',
  gps: 'get-process',
  ps: 'get-process',
  gsv: 'get-service',
  pwd: 'get-location',
  gl: 'get-location',
  popd: 'pop-location',
  cls: 'clear-host',
  clear: 'clear-host',
  man: 'get-help',
  help: 'get-help',
  history: 'get-history',
  h: 'get-history',
};

/** Words that open a block in sh rather than start a program. The command after them is classified as usual. */
const SH_PREFIX_WORDS = new Set(['then', 'else', 'do', '!', '{', 'if', 'elif', 'while', 'until']);
const SH_CLOSING_WORDS = new Set(['fi', 'done', 'esac', '}', ';;']);
/** Compound forms the tokenizer does not follow. */
const SH_OPAQUE_WORDS = new Set(['for', 'case', 'select', 'function']);
/** Variables that decide which program or library a later command really starts. */
const SENSITIVE_VARIABLE = /^(PATH|IFS|ENV|BASH_ENV|SHELL|HOME|PYTHONPATH|PYTHONSTARTUP|NODE_OPTIONS|NODE_PATH|PERL5LIB|RUBYOPT|LD_.*|DYLD_.*|GIT_.*|PSMODULEPATH|PATHEXT|COMSPEC)$/i;

const SCRIPT_FILE = /\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|vbs|wsf|jar)$/i;
const PROGRAM_NAME = /^[a-z0-9.?%][a-z0-9._+-]{0,63}$/;
/** PowerShell parameters whose value is content or an option, never where something is written. */
const DATA_PARAMETERS = /^-(inputobject|value|encoding|itemtype|type|filter|include|exclude|delimiter|algorithm|compressionlevel|credential|erroraction|verb|pattern|name)$/i;
/** Devices that hold nothing of anyone's: reading one is not reading the computer. */
const HARMLESS_SOURCES = new Set(['/dev/stdin', '/dev/zero', '/dev/urandom', '/dev/random']);
const NULL_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'nul', '$null']);

/**
 * The closed set of programs a standing permission may cover: each only
 * reads and prints, and has no option that starts another program. A program
 * is not here because it is "probably fine". Anything unknown, anything that
 * can run code or write through its arguments (awk, sed, tar, find, git with
 * its hooks), stays out, so approving one of those approves that one command.
 *
 * The check for where the arguments point is lexical: a link inside the
 * workspace that leads elsewhere is not followed here. The container, not
 * this list, is what hides protected locations.
 */
const READ_ONLY_PROGRAMS: Record<string, { unsafe?: (args: string[]) => boolean }> = {
  cat: {},
  head: {},
  tail: {},
  tac: {},
  nl: {},
  wc: {},
  ls: {},
  pwd: {},
  echo: {},
  printf: {},
  date: { unsafe: (args) => args.some((arg) => /^-[a-zA-Z]*s/.test(arg) || arg.startsWith('--set')) },
  grep: {},
  egrep: {},
  fgrep: {},
  cut: {},
  tr: {},
  diff: {},
  cmp: {},
  file: {},
  stat: {},
  du: {},
  df: {},
  basename: {},
  dirname: {},
  realpath: {},
  true: {},
  false: {},
  test: {},
  tree: { unsafe: (args) => args.some((arg) => arg === '-o' || arg.startsWith('--output')) },
  md5sum: {},
  sha1sum: {},
  sha256sum: {},
  which: {},
  uname: {},
  sleep: {},
  seq: {},
  jq: {},
  // `-o` writes a file, `-T` picks where temporary files go, and --compress-program starts a program.
  sort: { unsafe: (args) => args.some((arg) => /^-[a-zA-Z]*[oT]/.test(arg) || /^--(output|temporary-directory|compress-program|files0-from)/.test(arg)) },
};
/**
 * The same closed set for PowerShell, by the full name of each cmdlet (an alias such as `ls` or `cat` is
 * resolved to it first). Each only reads and prints, is part of PowerShell itself, takes no script block and has
 * no parameter that writes a file or starts a program. It exists since the Windows command container (stage 3):
 * before it a standing permission for a command could never be offered on Windows at all, because nothing held
 * a command in. It is offered, and honoured, only while a container does (shell.ts, approvals/rules.ts), exactly
 * as for the list above.
 *
 * Kept short on purpose. Not here: anything that formats or selects through a script block (Where-Object,
 * ForEach-Object, Select-Object, Sort-Object, Measure-Object), anything that can load a module by being asked
 * about a name (Get-Command, Get-Help), and everything that touches the registry or a service.
 */
const READ_ONLY_CMDLETS: Record<string, { unsafe?: (args: string[]) => boolean }> = {
  'get-childitem': {},
  'get-content': {},
  'get-item': {},
  'get-location': {},
  'get-date': {},
  'get-filehash': {},
  'select-string': {},
  'test-path': {},
  'resolve-path': {},
  'split-path': {},
  'join-path': {},
  'write-output': {},
  'start-sleep': {},
};
/**
 * A PowerShell argument plain enough to be read as written, which is stricter than for sh: no `:` (so no drive
 * letter and no other provider, such as `env:`, `HKCU:` or `cert:`), no brackets of any kind, no quote, `$`, `|`,
 * `;`, `&`, `<`, `>`, `#`, `!`, `^`, `~`, backtick or brace. A backslash is an ordinary path separator there.
 */
const PLAIN_PS_ARGUMENT = /^[A-Za-z0-9_.,@%+=/\\*? -]*$/;
/** An argument plain enough to be read as written: no brace lists, no `~name`, no escapes the shell would expand. */
const PLAIN_ARGUMENT = /^[A-Za-z0-9_.,:@%+=/*?[\]^$ |()'"!<>#;&-]*$/;

export interface ClassifyContext {
  deniedPaths: string[];
  workspaceRoot: string;
  /** Further folders the bot may read (its extra folders and its scratch folder). A path under one is not "outside". */
  allowedRoots?: string[];
  /** Places the bot may read and never change (the policy's second tier). A write aimed at one is labelled 'protected-path'. */
  readOnlyPaths?: string[];
  /** The folder the command starts in, when it is not the workspace folder itself. Relative paths are read from here. */
  cwd?: string;
  /**
   * The folder `~`, `$HOME` and `$env:USERPROFILE` are read as, written the way the shell being classified writes
   * paths. Left out, it is this account's home folder on this computer, which is right when the shell is this
   * computer's own. A test that classifies one system's commands on another names it.
   */
  homeDir?: string;
}

interface Scope {
  dialect: Dialect;
  context: ClassifyContext;
  parts: CommandPart[];
  /** Per part, in order: whether it downloads, and whether it runs code it was handed. */
  traits: { fetcher: boolean; runsCode: boolean; pipeline: string }[];
}

function unique(labels: Iterable<ShellFinding>): ShellFinding[] {
  const seen = new Set(labels);
  // A fixed order, so the same command always yields the same list (the list is part of what the approval is bound to).
  return ALL_FINDINGS.filter((label) => seen.has(label));
}

function clip(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > PART_TEXT_CHARS ? `${one.slice(0, PART_TEXT_CHARS)}…` : one;
}

function addPart(scope: Scope, part: CommandPart, traits: { fetcher: boolean; runsCode: boolean; pipeline: string }): void {
  if (scope.parts.length >= MAX_PARTS) {
    // Too many to list: the remainder is one part that says so.
    if (scope.parts.length === MAX_PARTS) {
      scope.parts.push({ text: '…', program: 'unknown', ruleKey: 'shell:unknown', findings: ['opaque-shell'], grantable: false });
      scope.traits.push({ fetcher: false, runsCode: true, pipeline: '' });
    }
    return;
  }
  scope.parts.push(part);
  scope.traits.push(traits);
}

function opaquePart(scope: Scope, text: string, program = 'unknown', extra: Labels = NONE): void {
  addPart(scope, { text: clip(text), program, ruleKey: `shell:${program}`, findings: unique(['opaque-shell', ...extra]), grantable: false }, { fetcher: false, runsCode: true, pipeline: '' });
}

/** The folder rules of the shell being classified, not of the machine this runs on. */
function pathsOf(dialect: Dialect): typeof posix {
  return dialect === 'powershell' ? win32 : posix;
}

function norm(path: string, dialect: Dialect): string {
  // Windows file names ignore case.
  return dialect === 'powershell' ? path.toLowerCase() : path;
}

function within(parent: string, child: string, dialect: Dialect): boolean {
  const paths = pathsOf(dialect);
  const rel = paths.relative(norm(parent, dialect), norm(child, dialect));
  return rel === '' || (!rel.startsWith('..') && !paths.isAbsolute(rel));
}

/** The absolute location a word names, read as a path from the workspace folder. Null when it cannot be one. */
function resolveWord(word: string, scope: Scope): string | null {
  if (word === '' || word.length > 4096) return null;
  const paths = pathsOf(scope.dialect);
  let value = word;
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) value = `${homeFolder()}${value.slice(1)}`;
  // `~name` is another account's home folder: wherever that is, it is not the workspace.
  else if (scope.dialect === 'sh' && value.startsWith('~')) value = `${pathsOf('sh').dirname(homeFolder())}/${value.slice(1)}`;
  // PowerShell also accepts forward slashes, and names of providers before the path.
  if (scope.dialect === 'powershell') value = value.replace(/^(filesystem|microsoft\.powershell\.core\\filesystem)::/i, '').replace(/\//g, '\\');
  try {
    const from = scope.context.cwd ?? scope.context.workspaceRoot;
    return paths.resolve(scope.dialect === 'powershell' ? from.replace(/\//g, '\\') : from, value);
  } catch {
    return null;
  }
}

function deniedRoots(scope: Scope): string[] {
  return scope.dialect === 'powershell' ? scope.context.deniedPaths.map((path) => path.replace(/\//g, '\\')) : scope.context.deniedPaths;
}

/** Labels that come from where a part reads and writes, whatever program it is. */
function pathLabels(segment: Segment, args: Word[], rule: Rule | undefined, scope: Scope, program: string): ShellFinding[] {
  const labels: ShellFinding[] = [];
  const dialect = scope.dialect;
  const root = dialect === 'powershell' ? scope.context.workspaceRoot.replace(/\//g, '\\') : scope.context.workspaceRoot;
  const denied = deniedRoots(scope);
  const readOnly = (scope.context.readOnlyPaths ?? []).map((path) => (dialect === 'powershell' ? path.replace(/\//g, '\\') : path));
  const reaches = rule?.recursive === true || (rule?.always ?? NONE).includes('destructive');

  const candidates = (word: Word): string[] => {
    // `--output=/somewhere` and `of=/dev/sda`: the value after the sign is looked at as well.
    const eq = word.text.indexOf('=');
    return eq > 0 ? [word.text, word.text.slice(eq + 1)] : [word.text];
  };
  const checkProtected = (word: Word): void => {
    for (const candidate of candidates(word)) {
      const abs = resolveWord(candidate, scope);
      if (abs === null) continue;
      for (const hidden of denied) {
        if (within(hidden, abs, dialect)) labels.push('protected-path');
        // A parent of a protected place, handed to something that walks into folders or deletes them.
        else if (reaches && within(abs, hidden, dialect)) labels.push('protected-path');
      }
    }
  };
  const checkWrite = (word: Word): void => {
    if (NULL_SINKS.has(word.text.toLowerCase())) return;
    // A target built from a variable or a nested command cannot be shown to be inside the workspace.
    if (word.dynamic || word.variable) {
      labels.push('outside-workspace');
      return;
    }
    for (const candidate of candidates(word).slice(-1)) {
      const abs = resolveWord(candidate, scope);
      if (abs === null || !within(root, abs, dialect)) labels.push('outside-workspace');
      // Readable, never writable: a write aimed inside one of these places is as protected as a hidden one.
      if (abs !== null && readOnly.some((folder) => within(folder, abs, dialect))) labels.push('protected-path');
    }
  };

  /**
   * A word that names a place and resolves outside every folder the bot may
   * read. The file tools refuse such a path outright; a command that names
   * one is put to the user every time. Only words that are plainly paths are
   * looked at (absolute, home-relative, or climbing with `..`), so a search
   * pattern that happens to start with a slash is labelled too: that costs a
   * question, where missing a real path would cost a private file.
   */
  const allowed = [root, ...(scope.context.allowedRoots ?? []).map((path) => (dialect === 'powershell' ? path.replace(/\//g, '\\') : path))];
  // In PowerShell a path that starts with one slash or backslash is rooted on the current drive (`\Users\x`,
  // `/Users/x`), and one that starts with two is on another computer: each is as far from the bot's folder as a
  // path with a drive letter.
  const pathLike = (text: string): boolean =>
    dialect === 'powershell' ? /^[a-z]:[\\/]|^[\\/]|^~|(^|[\\/])\.\.([\\/]|$)/i.test(text) : /^[/~]|(^|\/)\.\.(\/|$)/.test(text);
  const checkRead = (word: Word): void => {
    if (word.dynamic || word.variable) return;
    const flag = isFlag(word, dialect);
    const pieces = new Set<string>(flag ? [] : [word.text]);
    const eq = word.text.indexOf('=');
    if (eq > 0) pieces.add(word.text.slice(eq + 1));
    // A value glued to a short flag: `-f/etc/passwd`, `-FC:\Users\x`.
    if (flag && /^-[A-Za-z]./.test(word.text)) pieces.add(word.text.slice(2));
    // Each alternative of a brace list is a word of its own once the shell has expanded it.
    if (dialect === 'sh' && word.text.includes('{')) for (const piece of word.text.split(/[{},]/)) pieces.add(piece);
    for (const piece of pieces) {
      if (!pathLike(piece) || NULL_SINKS.has(piece.toLowerCase()) || HARMLESS_SOURCES.has(piece)) continue;
      const abs = resolveWord(piece, scope);
      if (abs === null || !allowed.some((folder) => within(folder, abs, dialect))) labels.push('outside-workspace');
    }
  };

  for (const word of [...args, ...segment.writes, ...segment.reads]) checkProtected(word);
  for (const word of [...args, ...segment.reads]) checkRead(word);
  for (const word of segment.writes) checkWrite(word);
  if (rule?.writer === true) {
    let targets = args.filter((word, index) => {
      if (isFlag(word, dialect)) return false;
      // The value of a parameter that carries data, not a place.
      const before = args[index - 1];
      return !(dialect === 'powershell' && before !== undefined && !before.quoted && DATA_PARAMETERS.test(before.text));
    });
    if (rule.targetArg !== undefined) targets = targets.filter((word) => rule.targetArg?.test(word.text) === true);
    if (rule.copies === true) targets = targets.slice(-1);
    for (const word of targets) checkWrite(word);
  }
  if (rule?.fetcher === true) {
    // Where a download is saved.
    args.forEach((word, index) => {
      const value = args[index + 1];
      if (value === undefined) return;
      // wget's -O names the file; curl's -O takes no value.
      if (/^(-o|--output|--output-document|-outfile|--output-dir|-P|--directory-prefix|-destination)$/i.test(word.text) && word.text !== '-O') checkWrite(value);
      else if (word.text === '-O' && program === 'wget') checkWrite(value);
    });
  }
  return labels;
}

/**
 * Whether the words after the program are known exactly as the program will receive them (`CommandPart.args`).
 * Anything that leaves room for doubt says no. In PowerShell a word that holds a double quote, ends in a
 * backslash or is empty is not handed to a program the way it is written (it can arrive as several words, or
 * not at all), so such a word says no as well.
 */
function exactArgs(segment: Segment, head: Word, args: Word[], dialect: Dialect): boolean {
  if (segment.writes.length > 0 || segment.reads.length > 0 || segment.nested.length > 0 || segment.group || segment.groupFirst || segment.fed === true || segment.excerpt === true) return false;
  if (head.dynamic || head.variable || head.called || head.uncertain === true) return false;
  for (const word of args) {
    if (word.dynamic || word.variable || word.called || word.uncertain === true) return false;
    if (word.text === '' || /[\0\r\n]/.test(word.text)) return false;
    if (dialect === 'powershell') {
      if (word.text.includes('"') || word.text.endsWith('\\') || word.text === '--%') return false;
      // Outside quotes PowerShell reads more than words: operators, numbers with suffixes, parameters with a colon.
      if (!word.quoted && !/^[A-Za-z0-9_.:=+/\\^~@%-]+$/.test(word.text)) return false;
    }
  }
  return true;
}

function isFlag(word: Word, dialect: Dialect): boolean {
  if (word.quoted) return false;
  if (word.text.startsWith('-') && word.text.length > 1) return true;
  // Windows programs take /flags; a path there starts with a drive or a backslash.
  return dialect === 'powershell' && /^\/[a-z?]{1,12}(:.*)?$/i.test(word.text);
}

function programName(raw: string): { name: string; runsFile: boolean } | null {
  const hasSeparator = /[\\/]/.test(raw);
  const base = raw.split(/[\\/]/).pop() ?? '';
  const lower = base.toLowerCase();
  // A script file, or a program named by a relative path: the code that runs is in a file the classifier has not read.
  const relative = hasSeparator && !(raw.startsWith('/') || /^[a-z]:[\\/]/i.test(raw) || raw.startsWith('\\\\'));
  const runsFile = SCRIPT_FILE.test(lower) || relative;
  const name = lower.replace(/\.(exe|com)$/, '');
  if (!PROGRAM_NAME.test(name)) return null;
  return { name, runsFile };
}

function classifyText(text: string, scope: Scope, depth: number, pipelinePrefix: string): void {
  if (depth > MAX_DEPTH) {
    opaquePart(scope, text);
    return;
  }
  let segments: Segment[];
  try {
    segments = tokenize(text, scope.dialect);
  } catch (err) {
    if (!(err instanceof Unparseable)) throw err;
    opaquePart(scope, text);
    return;
  }
  for (const segment of segments) {
    classifySegment(segment, text.slice(segment.start, segment.end), scope, depth, `${pipelinePrefix}/${segment.pipeline}`);
  }
}

/** What PowerShell lets stand in front of a command without changing what the command does. */
const PS_LEADING_WORDS = new Set(['return', 'throw', 'exit']);

/**
 * PowerShell: the names a statement gives a value to, and the words of that value, or null when it gives none.
 * Blanks around the `=` are optional, there can be several names (`$a, $b = …`, `$a = $b = …`), and the last `=`
 * counts: what follows it is run when it is a command.
 */
function assignment(words: Word[]): { names: string[]; value: Word[] } | null {
  const names: string[] = [];
  let value: Word[] | null = null;
  if (words[0]?.variable !== true) return null;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] as Word;
    if (word.quoted && !word.variable) break;
    const sign = /^([^=]*?)(?:[-+*/%]|\?\?)?=(.*)$/s.exec(word.text);
    if (sign === null) {
      // Another name of the same list or chain. Anything else is the value itself.
      if (!word.variable && !word.text.startsWith(',')) break;
      if (word.variable) names.push(word.text);
      continue;
    }
    if (word.variable) names.push(sign[1] as string);
    // `$a=$b=git` arrives as one word, with nothing known of the second name.
    const text = (sign[2] as string).replace(/^.*=/s, '');
    value = [...(text === '' ? [] : [{ ...word, text, variable: false, dynamic: word.unknownAfter === true, quoted: word.quoted }]), ...words.slice(i + 1)];
    if (/[^,]/.test(text)) break;
  }
  return value === null ? null : { names, value };
}

function classifySegment(segment: Segment, raw: string, scope: Scope, depth: number, pipeline: string): void {
  const { dialect } = scope;
  const text = raw.replace(/^[\s;&|]+|[\s;&|]+$/g, '');
  const firstPartIndex = scope.parts.length;
  // What is nested runs first, and is listed first.
  for (const inner of segment.nested) classifyText(inner, scope, depth + 1, `${pipeline}>`);
  const nestedFetches = scope.traits.slice(firstPartIndex).some((trait) => trait.fetcher);

  let words = segment.words;
  const labels: ShellFinding[] = [];

  if (dialect === 'sh') {
    while (words.length > 0 && !(words[0] as Word).quoted && SH_PREFIX_WORDS.has((words[0] as Word).text)) words = words.slice(1);
    if (words.length > 0 && !(words[0] as Word).quoted && SH_CLOSING_WORDS.has((words[0] as Word).text)) words = words.slice(1);
    if (words.length > 0 && !(words[0] as Word).quoted && SH_OPAQUE_WORDS.has((words[0] as Word).text)) {
      opaquePart(scope, text, (words[0] as Word).text);
      return;
    }
    // NAME=value in front of a command changes what that command sees.
    let assigned = false;
    let sensitive = false;
    while (words.length > 0) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec((words[0] as Word).text);
      if (match === null) break;
      assigned = true;
      if (SENSITIVE_VARIABLE.test(match[1] as string)) sensitive = true;
      words = words.slice(1);
    }
    if (assigned && (words.length > 0 || sensitive)) labels.push('environment-injection');
    if (assigned && words.length === 0) {
      labels.push(...pathLabels(segment, [], undefined, scope, ''));
      addPart(scope, { text: clip(text), program: 'set-variable', ruleKey: 'shell:set-variable', findings: unique(labels), grantable: false }, { fetcher: false, runsCode: false, pipeline });
      return;
    }
  } else {
    // `return git push` runs Git like `git push` does.
    while (!segment.call && words.length > 1 && !(words[0] as Word).quoted && PS_LEADING_WORDS.has((words[0] as Word).text.toLowerCase())) words = words.slice(1);
    const assigned = segment.call ? null : assignment(words);
    if (assigned !== null) {
      if (assigned.names.some((name) => /^\$\{?env:/i.test(name) || SENSITIVE_VARIABLE.test(name.replace(/^\$(global:|script:)?/i, '')))) labels.push('environment-injection');
      const rest = assigned.value;
      labels.push(...pathLabels(segment, [], undefined, scope, ''));
      addPart(scope, { text: clip(text), program: 'set-variable', ruleKey: 'shell:set-variable', findings: unique(labels), grantable: false }, { fetcher: false, runsCode: false, pipeline });
      // The value may itself be a command: `$x = Remove-Item …`.
      const head = rest[0];
      if (head !== undefined && !head.quoted && !head.variable && /^[^-+!,@[\d]/.test(head.text)) {
        classifySegment({ ...segment, words: rest, nested: [], writes: [], reads: [], excerpt: true, call: false, group: false, groupFirst: false }, text, scope, depth + 1, pipeline);
      }
      return;
    }
  }

  /** An opaque part of this segment. Something downloaded and then handed to it makes it "downloads and runs". */
  const opaqueHere = (program: string, extra: Labels): void => {
    const fed = nestedFetches || scope.traits.slice(0, firstPartIndex).some((trait) => trait.fetcher);
    opaquePart(scope, text, program, [...extra, ...(fed ? (['fetches-and-executes'] as const) : [])]);
  };

  const head = words[0];
  if (head === undefined) {
    // Only a group or a redirection: the nested parts carry the meaning. A bare redirection still writes somewhere.
    const own = pathLabels(segment, [], undefined, scope, '');
    if (segment.call) {
      opaqueHere('unknown', own);
    } else if (segment.writes.length > 0 || own.length > 0) {
      addPart(scope, { text: clip(text), program: 'redirect', ruleKey: 'shell:redirect', findings: unique(own), grantable: false }, { fetcher: false, runsCode: false, pipeline });
    }
    return;
  }
  const args = words.slice(1);

  if (dialect === 'powershell' && !segment.call && !head.called && ((head.variable && !head.quoted) || (segment.group && !head.quoted && head.text.startsWith('.') && head.text.length > 1))) {
    // A statement that begins with a variable or a group and calls nothing is a value being looked at
    // (`$_.Length -gt 100`, `(Get-Item x).Name`). PowerShell only runs a variable as a command after `&`.
    addPart(scope, { text: clip(text), program: 'expression', ruleKey: 'shell:expression', findings: unique([...labels, ...pathLabels(segment, [], undefined, scope, '')]), grantable: false }, { fetcher: false, runsCode: false, pipeline });
    // The head of a foreach loop, `$item in <command>`: what follows `in` is a command.
    if (args.length > 1 && !(args[0] as Word).quoted && (args[0] as Word).text.toLowerCase() === 'in') {
      classifySegment({ ...segment, words: args.slice(1), nested: [], writes: [], reads: [], excerpt: true, call: false, group: false }, text, scope, depth + 1, pipeline);
    }
    return;
  }
  if (dialect === 'sh' && !head.quoted && (head.text === '[' || head.text === '[[')) {
    // The test command under its other names.
    classifySegment({ ...segment, words: [{ ...head, text: 'test' }, ...args], nested: [] }, text, scope, depth + 1, pipeline);
    return;
  }

  // The program is not a plain name: a variable, a nested command, a .NET call, or dot-sourcing.
  if (head.dynamic || head.variable || (!head.quoted && /^[[.]/.test(head.text) && (dialect === 'powershell' || head.text === '.')) || (dialect === 'powershell' && head.quoted && !segment.call)) {
    // In PowerShell a quoted string alone is just a value that gets printed.
    if (dialect === 'powershell' && head.quoted && !segment.call && !head.dynamic && args.length === 0) {
      addPart(scope, { text: clip(text), program: 'value', ruleKey: 'shell:value', findings: unique([...labels, ...pathLabels(segment, [], undefined, scope, '')]), grantable: false }, { fetcher: false, runsCode: false, pipeline });
      return;
    }
    opaqueHere('unknown', [...labels, ...pathLabels(segment, args, undefined, scope, '')]);
    return;
  }
  // A group first and then more words: the words are applied to whatever the group produced.
  if (segment.groupFirst) {
    opaqueHere('unknown', [...labels, ...pathLabels(segment, args, undefined, scope, '')]);
    return;
  }
  const named = programName(head.text);
  if (named === null) {
    opaqueHere('unknown', [...labels, ...pathLabels(segment, args, undefined, scope, '')]);
    return;
  }
  let program = named.name;
  let rule: Rule | undefined;
  if (dialect === 'powershell') {
    program = POWERSHELL_ALIASES[program] ?? program;
    rule = CMDLETS[program] ?? PROGRAMS[program];
  } else {
    rule = PROGRAMS[program] ?? (program.startsWith('mkfs') ? { always: DESTROY } : undefined);
  }
  if (named.runsFile) rule = { ...rule, runsCode: true, always: [...(rule?.always ?? NONE), 'opaque-shell'] };

  const argTexts = args.map((word) => word.text);
  let subcommand: string | undefined;
  if (rule?.sub !== undefined) {
    const plain: string[] = [];
    for (let i = 0; i < args.length && plain.length < 2; i += 1) {
      const word = args[i] as Word;
      if (rule.valueFlags?.includes(word.text) === true) {
        i += 1;
        continue;
      }
      if (isFlag(word, dialect) && !(plain.length === 0 && rule.sub[word.text.toLowerCase()] !== undefined)) continue;
      // A subcommand that is a variable or a nested command cannot be gated.
      if (word.dynamic || word.variable) {
        plain.push('\u0000');
        break;
      }
      plain.push(word.text.toLowerCase());
    }
    const first = plain[0];
    if (first === '\u0000' || (first !== undefined && !/^[a-z0-9][a-z0-9._:-]{0,39}$|^--[a-z-]{1,30}$/.test(first))) {
      opaquePart(scope, text, program, labels);
      return;
    }
    if (first !== undefined) {
      const second = plain[1];
      const deep = rule.deep?.includes(first) === true && second !== undefined && second !== '\u0000' && /^[a-z0-9][a-z0-9._:-]{0,39}$/.test(second);
      subcommand = deep ? `${first} ${second}` : first;
      labels.push(...(rule.sub[subcommand] ?? rule.sub[first] ?? rule.subDefault ?? NONE));
      // A family whose member is unknown, or missing: the family's listed members may each be dangerous.
      if (rule.deep?.includes(first) === true && !deep && second === '\u0000') labels.push('opaque-shell');
    } else {
      labels.push(...(rule.subDefault ?? NONE));
    }
  }
  labels.push(...(rule?.always ?? NONE));
  if (rule?.extra !== undefined) labels.push(...rule.extra(argTexts, subcommand));
  labels.push(...pathLabels(segment, args, rule, scope, program));

  // Text that hides a command: PowerShell's -EncodedCommand in any of its short forms, or Base64 being decoded.
  if (dialect === 'powershell' || program === 'powershell' || program === 'pwsh') {
    if (args.some((word) => !word.quoted && /^-e(n(c(o(d(e(d(c(o(m(m(a(n(d)?)?)?)?)?)?)?)?)?)?)?)?)?$/i.test(word.text)) && (program === 'powershell' || program === 'pwsh')) labels.push('opaque-shell');
    if (/frombase64string|downloadstring|downloadfile|net\.webclient|\[scriptblock\]::create|reflection\.assembly/i.test(raw)) labels.push('opaque-shell');
    if (/downloadstring|downloadfile|net\.webclient/i.test(raw)) labels.push('network');
  }

  const runsCode = rule?.runsCode === true || labels.includes('opaque-shell');
  const fetcher = rule?.fetcher === true || (dialect === 'powershell' && /downloadstring|downloadfile|net\.webclient/i.test(raw));
  // Something downloaded and handed to whatever runs code: through a pipe, or as a nested command.
  if (runsCode) {
    const fedByPipe = scope.traits.some((trait) => trait.fetcher && trait.pipeline === pipeline);
    if (fedByPipe || nestedFetches) labels.push('fetches-and-executes');
    // Downloaded earlier on the same line and run now (`curl -o x.sh … && sh x.sh`).
    else if (scope.traits.slice(0, firstPartIndex).some((trait) => trait.fetcher)) labels.push('fetches-and-executes');
  }

  const onList = dialect === 'sh' ? READ_ONLY_PROGRAMS : dialect === 'powershell' && !segment.call && !segment.group ? READ_ONLY_CMDLETS : undefined;
  const readOnly = onList !== undefined && !named.runsFile && !head.quoted && Object.hasOwn(onList, program) ? onList[program] : undefined;
  // A share on another computer (\\server\share, //server/share) is not inside anybody's folder, whatever else is said of it.
  const plain = (text: string): boolean => (dialect === 'powershell' ? PLAIN_PS_ARGUMENT.test(text) && !/^[\\/]{2}/.test(text) : PLAIN_ARGUMENT.test(text) && !/[{}~`\\]/.test(text));
  const grantable =
    readOnly !== undefined &&
    labels.length === 0 &&
    segment.writes.length === 0 &&
    segment.nested.length === 0 &&
    [...args, ...segment.reads].every((word) => !word.dynamic && !word.variable && plain(word.text)) &&
    readOnly.unsafe?.(argTexts) !== true;

  addPart(
    scope,
    {
      text: clip(text),
      program,
      ...(subcommand !== undefined ? { subcommand } : {}),
      ruleKey: subcommand !== undefined ? `shell:${program} ${subcommand}` : `shell:${program}`,
      findings: unique(labels),
      grantable,
      ...(/[\\/]/.test(head.text) ? { programPath: head.text } : {}),
      ...(exactArgs(segment, head, args, dialect) ? { args: argTexts } : {}),
    },
    { fetcher, runsCode, pipeline },
  );

  if (rule?.wrapper === true) {
    // Skip the wrapper's own flags, numbers (nice -n 5, timeout 30) and NAME=value pairs to reach the command it starts.
    let rest = args;
    while (rest.length > 0) {
      const word = rest[0] as Word;
      if (!word.quoted && (word.text.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(word.text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text))) rest = rest.slice(1);
      else break;
    }
    if (rest.length > 0) classifySegment({ ...segment, words: rest, nested: [], writes: [], reads: [], excerpt: true, call: false }, rest.map((word) => word.text).join(' '), scope, depth + 1, pipeline);
  } else if (program === 'find' && dialect === 'sh') {
    const at = args.findIndex((word) => ['-exec', '-execdir', '-ok', '-okdir'].includes(word.text));
    const rest = at < 0 ? [] : args.slice(at + 1).filter((word) => word.text !== ';' && word.text !== '+' && word.text !== '{}');
    if (rest.length > 0) classifySegment({ ...segment, words: rest, nested: [], writes: [], reads: [], excerpt: true, call: false }, rest.map((word) => word.text).join(' '), scope, depth + 1, pipeline);
  }
}

/**
 * Static labels for a command line, in the syntax of the shell it will run
 * in. Labels inform the approval card and the rule key; they contain
 * nothing. A command with no findings still runs inside the command runner:
 * the labels are what the app tells the user, never what keeps a command in.
 *
 * Anything this cannot read (an unfinished quote, a here-document, a program
 * named by a variable) becomes a part labelled `opaque-shell`. An error that
 * is not a reading problem is thrown, and the caller refuses the command.
 */
export function classifyCommand(command: string, shell: CommandRequest['shell'], context: ClassifyContext): CommandClassification {
  homeNow = context.homeDir ?? null;
  try {
    return classify(command, shell, context);
  } finally {
    homeNow = null;
  }
}

function classify(command: string, shell: CommandRequest['shell'], context: ClassifyContext): CommandClassification {
  const scope: Scope = { dialect: shell === 'sh' ? 'sh' : 'powershell', context, parts: [], traits: [] };
  if (command.trim() === '') {
    // Nothing to run is not a command.
    return { parts: [], findings: [], opaque: false };
  }
  if (shell === 'cmd' || command.length > MAX_COMMAND_CHARS || command.includes('\0')) {
    // cmd.exe has its own quoting and expansion rules, which are not followed here.
    opaquePart(scope, command.slice(0, PART_TEXT_CHARS), shell === 'cmd' ? 'cmd' : 'unknown');
  } else if (shell === 'none') {
    // No shell in between: the command is the program, and its arguments travel separately.
    const named = programName(command);
    if (named === null) opaquePart(scope, command);
    else {
      const rule = PROGRAMS[named.name];
      const labels = unique([...(rule?.always ?? NONE), ...(rule?.sub !== undefined || rule?.runsCode === true || named.runsFile ? OPAQUE : NONE)]);
      addPart(
        scope,
        { text: clip(command), program: named.name, ruleKey: `shell:${named.name}`, findings: labels, grantable: false, ...(/[\\/]/.test(command) ? { programPath: command } : {}) },
        { fetcher: false, runsCode: false, pipeline: '' },
      );
    }
  } else {
    classifyText(command, scope, 0, '');
  }
  const findings = unique(scope.parts.flatMap((part) => part.findings));
  return { parts: scope.parts, findings, opaque: findings.includes('opaque-shell') };
}
