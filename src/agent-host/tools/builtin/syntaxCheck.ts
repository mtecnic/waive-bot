import { dirname, extname, join } from 'node:path';
import * as vm from 'node:vm';

/**
 * A syntax check after a file was written or edited (ledger row P-197), for
 * the file types the app can check itself: JSON, and JavaScript by its
 * extension and the nearest `package.json`. The result is a warning on the
 * tool's answer. It never blocks or undoes the write.
 *
 * No file is ever run to check it: JavaScript is compiled and the compiled
 * code is thrown away.
 *
 * The lesson from the earlier project: its check read every file as
 * CommonJS, so every valid ES module was flagged, and all 104 warnings it
 * ever logged were wrong. Here a module is checked as a module, and where
 * that is not possible (this runtime may not be able to compile modules
 * without running them) or the kind of file cannot be told, nothing is said.
 * A wrong warning costs more than a missing one: the model "fixes" a file
 * that was fine.
 *
 * This file imports nothing from the app and uses only type syntax that can
 * be erased, so a test can load it in a plain Node process that does have
 * the module compiler.
 */
export interface SyntaxFinding {
  /** One plain line for the model: what is wrong and where. */
  message: string;
  line?: number;
  column?: number;
}

export interface SyntaxCheckInput {
  /** Absolute path; decides the language. */
  path: string;
  content: string;
  /** Reads a file near the one checked (a `package.json`). Null when it does not exist or may not be read. */
  readNearby?(abs: string): Promise<string | null>;
}

/** Larger files are not checked: a check must never be what makes a write slow. */
export const MAX_SYNTAX_CHECK_CHARS = 2_000_000;
/** How many folders up a `package.json` is looked for. */
const MAX_PACKAGE_DEPTH = 24;
/** The name errors are reported under, so the line can be read back out of the error. */
const CHECK_NAME = 'checked-file.js';

type Compile = (code: string) => void;

/**
 * As Node loads a CommonJS file: the body of a function with these five
 * names. A bare `new vm.Script` would reject a top-level `return`, which is
 * valid there.
 */
const compileCommonJs: Compile = (code) => {
  vm.compileFunction(code, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: CHECK_NAME });
};

/**
 * Compiles an ES module without linking or running it, where this runtime
 * can (Node offers it only when started with a flag). Undefined where it
 * cannot: then a module is not checked at all.
 */
export function moduleCompiler(): Compile | undefined {
  const Module = (vm as unknown as { SourceTextModule?: new (code: string, options: { identifier: string }) => unknown }).SourceTextModule;
  if (typeof Module !== 'function') return undefined;
  return (code) => {
    new Module(code, { identifier: CHECK_NAME });
  };
}

function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** A first line starting with `#!` becomes an empty line, so line numbers stay true. */
function withoutHashbang(text: string): string {
  return text.startsWith('#!') ? text.replace(/^#![^\n]*/, '') : text;
}

function syntaxError(compile: Compile, code: string): SyntaxFinding | null {
  try {
    compile(code);
    return null;
  } catch (err) {
    // Only a syntax error is a finding. Anything else is this check failing, which is not the file's fault.
    if (!(err instanceof Error) || err.name !== 'SyntaxError') return null;
    const finding: SyntaxFinding = { message: '' };
    const stack = typeof err.stack === 'string' ? err.stack.split('\n') : [];
    // A script's error opens with "name:line", the source line and a caret. A module's error names no place.
    const at = /^checked-file\.js:(\d+)$/.exec(stack[0] ?? '');
    if (at !== null) {
      finding.line = Number(at[1]);
      const caret = (stack[2] ?? '').indexOf('^');
      if (caret >= 0) finding.column = caret + 1;
    }
    const what = err.message.replace(/\s+/g, ' ').slice(0, 200);
    finding.message = finding.line === undefined ? `JavaScript syntax error: ${what}` : `JavaScript syntax error on line ${finding.line}: ${what}`;
    return finding;
  }
}

function jsonError(content: string): SyntaxFinding | null {
  try {
    JSON.parse(withoutBom(content));
    return null;
  } catch (err) {
    const what = err instanceof Error ? err.message.replace(/\s+/g, ' ').slice(0, 200) : 'it cannot be read';
    const finding: SyntaxFinding = { message: `not valid JSON: ${what}` };
    // Where the parser says where (not every version does), the place is passed on.
    const place = /line (\d+) column (\d+)/.exec(what);
    const position = /position (\d+)/.exec(what);
    if (place !== null) {
      finding.line = Number(place[1]);
      finding.column = Number(place[2]);
    } else if (position !== null) {
      const before = withoutBom(content).slice(0, Number(position[1]));
      finding.line = before.split('\n').length;
      finding.column = before.length - before.lastIndexOf('\n');
    }
    return finding;
  }
}

/** What the nearest `package.json` says its `.js` files are; 'unknown' when there is none, it cannot be read, or it does not say. */
async function packageKind(path: string, readNearby: SyntaxCheckInput['readNearby']): Promise<'module' | 'commonjs' | 'unknown'> {
  if (readNearby === undefined) return 'unknown';
  let dir = dirname(path);
  for (let depth = 0; depth < MAX_PACKAGE_DEPTH; depth += 1) {
    let text: string | null;
    try {
      text = await readNearby(join(dir, 'package.json'));
    } catch {
      text = null;
    }
    if (text !== null) {
      // The nearest one decides, as it does for Node; one that cannot be parsed decides nothing.
      try {
        const type = (JSON.parse(withoutBom(text)) as { type?: unknown } | null)?.type;
        return type === 'module' ? 'module' : type === 'commonjs' ? 'commonjs' : 'unknown';
      } catch {
        return 'unknown';
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

/** Words only a module (or a file Node would detect as one) can use at its top level. */
const MODULE_WORDS = /\b(import|export|await)\b/;

/**
 * The check with the module compiler handed in, so both kinds of runtime can
 * be tested from one. `checkSyntax` is this with whatever the runtime has.
 */
export async function checkSyntaxWith(input: SyntaxCheckInput, compileModule: Compile | undefined): Promise<SyntaxFinding | null> {
  try {
    // The file's text, by another name than the one chat messages use for theirs.
    const { content: source, path } = input;
    if (typeof source !== 'string' || source.length > MAX_SYNTAX_CHECK_CHARS) return null;
    const ext = extname(path).toLowerCase();
    if (ext === '.json') return jsonError(source);
    if (ext !== '.js' && ext !== '.cjs' && ext !== '.mjs') return null;

    const code = withoutHashbang(withoutBom(source));
    const asModule = (): SyntaxFinding | null => (compileModule === undefined ? null : syntaxError(compileModule, code));
    if (ext === '.cjs') return syntaxError(compileCommonJs, code);
    if (ext === '.mjs') return asModule();

    const kind = await packageKind(path, input.readNearby);
    if (kind === 'module') return asModule();
    if (kind === 'commonjs') return syntaxError(compileCommonJs, code);
    // No package says what this `.js` is. Node itself reads such a file as a module when it uses module syntax,
    // so a finding counts only when the file is wrong both ways; where modules cannot be compiled here, only
    // when nothing in it could be module syntax.
    const asScript = syntaxError(compileCommonJs, code);
    if (asScript === null) return null;
    if (compileModule !== undefined) return syntaxError(compileModule, code) === null ? null : asScript;
    return MODULE_WORDS.test(code) ? null : asScript;
  } catch {
    // A check that broke says nothing.
    return null;
  }
}

/** Null when the content is fine, the file type is not one that is checked, or it cannot be checked here. */
export function checkSyntax(input: SyntaxCheckInput): Promise<SyntaxFinding | null> {
  return checkSyntaxWith(input, moduleCompiler());
}

/** The line a file tool adds to its answer for a finding. `afterEdit`: the edit is what broke it. */
export function syntaxWarning(path: string, finding: SyntaxFinding, afterEdit: boolean): string {
  if (extname(path).toLowerCase() === '.json') {
    return afterEdit
      ? 'WARNING: the file no longer parses as JSON after this edit. Check the changed lines above.'
      : 'WARNING: this file does not parse as JSON. Read it back and correct it if it is meant to be valid JSON.';
  }
  return afterEdit
    ? `WARNING: after this edit the file has a ${finding.message}. The edit was saved. Check the changed lines above and correct it.`
    : `WARNING: this file has a ${finding.message}. It was saved as you sent it. Read ${finding.line === undefined ? 'it' : 'that line'} back and correct it.`;
}
