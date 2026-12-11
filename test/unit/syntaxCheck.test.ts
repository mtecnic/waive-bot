/**
 * Ledger row P-197: syntax after writes and edits. JSON is parsed;
 * JavaScript is compiled and never run, a module as a module. The earlier
 * project checked every file as CommonJS and so flagged every valid ES
 * module: the rule tested hardest here is that a valid module gets no
 * warning in any runtime.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import type { ToolOutput, ToolRunContext, WorkspaceAccess } from '../../src/agent-host/contracts';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { editFileTool } from '../../src/agent-host/tools/builtin/editApply';
import { writeFileTool } from '../../src/agent-host/tools/builtin/files';
import { checkSyntax, checkSyntaxWith, MAX_SYNTAX_CHECK_CHARS, moduleCompiler, syntaxWarning } from '../../src/agent-host/tools/builtin/syntaxCheck';
import type { SyntaxFinding } from '../../src/agent-host/tools/builtin/syntaxCheck';
import { pathToFileURL } from 'node:url';
import { removeTempDir } from '../fixtures/platform';

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-syntax-')));
afterAll(() => removeTempDir(base));

const VALID_MODULE = "import { readFile } from 'node:fs/promises';\nexport const answer = 42;\nexport default async function load(path) {\n  return readFile(path, 'utf8');\n}\nconst text = await load('a.txt');\nexport { text };\n";
const VALID_COMMONJS = "'use strict';\nconst fs = require('node:fs');\nmodule.exports = function read(path) {\n  return fs.readFileSync(path, 'utf8');\n};\n";
const BROKEN = 'function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0;\n}\n';

/** A stand-in for a runtime that can compile modules: it accepts what the test says is valid. */
const fakeModules = (valid: string[]) => (code: string): void => {
  if (!valid.includes(code)) {
    const err = new SyntaxError('Unexpected token (stand-in)');
    err.stack = 'checked-file.js:2\n  code\n     ^\n\nSyntaxError: Unexpected token (stand-in)';
    throw err;
  }
};
// The check builds the name it asks for with this system's path rules (\w\package.json on Windows); the files
// here are named with forward slashes, so the name asked for is put in that form before it is looked up.
const packages = (files: Record<string, string>) => (abs: string): Promise<string | null> => Promise.resolve(files[abs.replace(/\\/g, '/')] ?? null);
const MODULE_PKG = packages({ '/w/package.json': '{"name":"shop","type":"module"}' });
const COMMONJS_PKG = packages({ '/w/package.json': '{"name":"shop","type":"commonjs"}' });
const UNTYPED_PKG = packages({ '/w/package.json': '{"name":"shop"}' });

describe('P-197: this runtime', () => {
  it('executes nothing it checks: a file with a side effect at its top level leaves no trace', async () => {
    const marker = join(base, 'ran.txt');
    const code = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\nglobalThis.__syntaxCheckRan = true;\n`;
    expect(await checkSyntax({ path: '/w/a.cjs', content: code })).toBeNull();
    expect(await checkSyntax({ path: '/w/a.js', content: code })).toBeNull();
    expect(() => readFileSync(marker)).toThrow();
    expect((globalThis as { __syntaxCheckRan?: boolean }).__syntaxCheckRan).toBeUndefined();
  });

  it('a valid ES module never gets a warning, whatever it is called and wherever it lies (the earlier project flagged all of them)', async () => {
    for (const readNearby of [undefined, MODULE_PKG, UNTYPED_PKG]) {
      for (const path of ['/w/a.mjs', '/w/a.js', '/w/src/deep/a.js']) {
        expect(await checkSyntax({ path, content: VALID_MODULE, ...(readNearby !== undefined ? { readNearby } : {}) }), path).toBeNull();
      }
    }
  });

  it('whether modules can be compiled here is found out, not assumed', () => {
    const compile = moduleCompiler();
    // Under a plain Node there is no module compiler; either way the answer is one of the two.
    expect(compile === undefined || typeof compile === 'function').toBe(true);
  });
});

describe('P-197: JSON', () => {
  it('valid JSON, with or without a byte-order mark, is fine', async () => {
    expect(await checkSyntax({ path: '/w/a.json', content: '{"a": [1, 2, 3]}' })).toBeNull();
    expect(await checkSyntax({ path: '/w/A.JSON', content: '﻿{"a": 1}\n' })).toBeNull();
  });

  it('broken JSON is a finding', async () => {
    const finding = await checkSyntax({ path: '/w/a.json', content: '{\n  "a": 1,\n  "b": \n}' });
    expect(finding?.message).toMatch(/^not valid JSON: /);
  });
});

describe('P-197: JavaScript by extension and package', () => {
  const NONE = undefined;
  const ALL = fakeModules([VALID_MODULE]);
  type Row = { name: string; path: string; content: string; readNearby?: (abs: string) => Promise<string | null>; modules: typeof ALL | undefined; finding: boolean };
  const rows: Row[] = [
    // .cjs is always a script.
    { name: '.cjs, valid', path: '/w/a.cjs', content: VALID_COMMONJS, modules: NONE, finding: false },
    { name: '.cjs, broken', path: '/w/a.cjs', content: BROKEN, modules: NONE, finding: true },
    { name: '.cjs with a top-level return (valid in CommonJS)', path: '/w/a.cjs', content: "if (!process.env.X) return;\nconsole.log('x');\n", modules: NONE, finding: false },
    { name: '.cjs with module syntax is wrong', path: '/w/a.cjs', content: VALID_MODULE, modules: ALL, finding: true },
    { name: '.cjs starting with #!', path: '/w/a.cjs', content: `#!/usr/bin/env node\n${VALID_COMMONJS}`, modules: NONE, finding: false },
    // .mjs is always a module.
    { name: '.mjs, valid, modules can be compiled', path: '/w/a.mjs', content: VALID_MODULE, modules: ALL, finding: false },
    { name: '.mjs, broken, modules can be compiled', path: '/w/a.mjs', content: BROKEN, modules: ALL, finding: true },
    { name: '.mjs, valid, modules cannot be compiled: nothing is said', path: '/w/a.mjs', content: VALID_MODULE, modules: NONE, finding: false },
    { name: '.mjs, broken, modules cannot be compiled: nothing is said', path: '/w/a.mjs', content: BROKEN, modules: NONE, finding: false },
    // .js under "type": "module".
    { name: '.js in a module package, valid', path: '/w/src/a.js', content: VALID_MODULE, readNearby: MODULE_PKG, modules: ALL, finding: false },
    { name: '.js in a module package, broken', path: '/w/src/a.js', content: BROKEN, readNearby: MODULE_PKG, modules: ALL, finding: true },
    { name: '.js in a module package, modules cannot be compiled: nothing is said', path: '/w/src/a.js', content: BROKEN, readNearby: MODULE_PKG, modules: NONE, finding: false },
    // .js under "type": "commonjs".
    { name: '.js in a CommonJS package, valid', path: '/w/a.js', content: VALID_COMMONJS, readNearby: COMMONJS_PKG, modules: NONE, finding: false },
    { name: '.js in a CommonJS package, broken', path: '/w/a.js', content: BROKEN, readNearby: COMMONJS_PKG, modules: NONE, finding: true },
    // .js with nothing saying what it is.
    { name: '.js with no package, valid script', path: '/w/a.js', content: VALID_COMMONJS, modules: NONE, finding: false },
    { name: '.js with no package, broken and no module word in it', path: '/w/a.js', content: BROKEN, modules: NONE, finding: true },
    { name: '.js with no package, a valid module, modules cannot be compiled', path: '/w/a.js', content: VALID_MODULE, modules: NONE, finding: false },
    { name: '.js with no package, a valid module, modules can be compiled', path: '/w/a.js', content: VALID_MODULE, modules: ALL, finding: false },
    { name: '.js with no package, wrong both ways', path: '/w/a.js', content: `import x from 'y';\n${BROKEN}`, modules: ALL, finding: true },
    { name: '.js with no package, module words and broken, modules cannot be compiled: nothing is said', path: '/w/a.js', content: `import x from 'y';\n${BROKEN}`, modules: NONE, finding: false },
    { name: '.js under a package that does not say', path: '/w/a.js', content: VALID_MODULE, readNearby: UNTYPED_PKG, modules: NONE, finding: false },
    // Not checked at all.
    { name: 'TypeScript is not checked', path: '/w/a.ts', content: BROKEN, modules: ALL, finding: false },
    { name: 'JSX is not checked', path: '/w/a.jsx', content: BROKEN, modules: ALL, finding: false },
    { name: 'text is not checked', path: '/w/notes.txt', content: '{{{', modules: ALL, finding: false },
    { name: 'a very large file is not checked', path: '/w/a.cjs', content: `${BROKEN}${' '.repeat(MAX_SYNTAX_CHECK_CHARS)}`, modules: ALL, finding: false },
  ];
  it.each(rows)('$name', async ({ path, content, readNearby, modules, finding }) => {
    const got = await checkSyntaxWith({ path, content, ...(readNearby !== undefined ? { readNearby } : {}) }, modules);
    expect(got !== null).toBe(finding);
  });

  it('the nearest package.json decides, not one further up', async () => {
    const nested = packages({ '/w/package.json': '{"type":"module"}', '/w/tools/package.json': '{"type":"commonjs"}' });
    expect(await checkSyntaxWith({ path: '/w/tools/run.js', content: BROKEN, readNearby: nested }, undefined)).not.toBeNull();
    expect(await checkSyntaxWith({ path: '/w/src/run.js', content: BROKEN, readNearby: nested }, undefined)).toBeNull();
  });

  it('a package.json that cannot be read or parsed decides nothing', async () => {
    const broken = packages({ '/w/package.json': '{not json' });
    const throws = (): Promise<string | null> => Promise.reject(new Error('no access'));
    for (const readNearby of [broken, throws]) expect(await checkSyntaxWith({ path: '/w/a.js', content: VALID_MODULE, readNearby }, undefined)).toBeNull();
  });

  it('a finding names the line', async () => {
    const finding = (await checkSyntax({ path: '/w/a.cjs', content: BROKEN })) as SyntaxFinding;
    expect(finding.line).toBe(2);
    expect(finding.column).toBeGreaterThan(1);
    expect(finding.message).toMatch(/^JavaScript syntax error on line 2: /);
    // The #! line keeps its place, so the line number is the file's own.
    expect((await checkSyntax({ path: '/w/a.cjs', content: `#!/usr/bin/env node\n${BROKEN}` }))?.line).toBe(3);
  });

  it('a compiler that fails for another reason than syntax says nothing', async () => {
    const crashing = (): void => {
      throw new RangeError('out of memory');
    };
    expect(await checkSyntaxWith({ path: '/w/a.mjs', content: VALID_MODULE }, crashing)).toBeNull();
  });
});

describe('P-197: a real module compiler (a second Node process started with the flag that offers it)', () => {
  const run = promisify(execFile);
  const file = resolve(__dirname, '..', '..', 'src', 'agent-host', 'tools', 'builtin', 'syntaxCheck.ts');
  const script = `
    const { checkSyntax, moduleCompiler } = await import(${JSON.stringify(pathToFileURL(file).href)});
    const cases = JSON.parse(process.env.CASES);
    const out = { compiler: moduleCompiler() !== undefined, findings: [] };
    for (const c of cases) out.findings.push(await checkSyntax({ path: c.path, content: c.content }));
    console.log(JSON.stringify(out));
  `;
  const cases = [
    { path: '/w/a.mjs', content: VALID_MODULE },
    { path: '/w/a.mjs', content: BROKEN },
    { path: '/w/a.mjs', content: `export const a = 1;\nexport const a = 2;\n` },
    { path: '/w/a.js', content: VALID_MODULE },
    { path: '/w/a.js', content: `import x from 'y';\n${BROKEN}` },
    { path: '/w/side.mjs', content: `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(base, 'module-ran.txt'))}, 'ran');\n` },
  ];

  it('checks a module as a module: valid ones pass, broken ones are found, and nothing runs', async (ctx) => {
    let stdout: string;
    try {
      ({ stdout } = await run(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', script], { env: { ...process.env, CASES: JSON.stringify(cases) }, timeout: 30_000 }));
    } catch (err) {
      // A Node that cannot load a .ts file directly cannot run this check; the table above still holds.
      if (/ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension/.test(String((err as { stderr?: string }).stderr ?? err))) return ctx.skip();
      throw err;
    }
    const out = JSON.parse(stdout) as { compiler: boolean; findings: (SyntaxFinding | null)[] };
    expect(out.compiler).toBe(true);
    expect(out.findings[0]).toBeNull();
    // The module compiler names no line; the message is still the parser's own.
    expect(out.findings[1]?.message).toMatch(/^JavaScript syntax error: missing \)/);
    expect(out.findings[2]?.message).toMatch(/already been declared/);
    expect(out.findings[3]).toBeNull();
    expect(out.findings[4]?.message).toMatch(/^JavaScript syntax error/);
    expect(out.findings[5]).toBeNull();
    expect(() => readFileSync(join(base, 'module-ran.txt'))).toThrow();
  });
});

describe('P-197: write_file and edit_file carry the warning, and the write still happens', () => {
  function rig(name: string) {
    const dir = join(base, name);
    const root = join(dir, 'workspace');
    mkdirSync(root, { recursive: true });
    const workspace: WorkspaceAccess = {
      root,
      resolve: (input) => {
        const abs = resolve(root, input);
        const rel = relative(root, abs);
        const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
        return Promise.resolve(inside ? { ok: true, abs, rel, insideWorkspace: true } : { ok: false, refusal: 'outside' });
      },
      relative: (abs) => relative(root, abs),
    };
    const policy = { botId: 'assistant', workspaceRoot: root, stateDir: join(dir, 'state'), scratchDir: join(dir, 'scratch'), readablePaths: [], writablePaths: [], deniedPaths: [], readOnlyPaths: [] };
    const ctx = { botId: 'assistant', taskId: 'task-1', sessionId: 's1', unattended: false, signal: new AbortController().signal, policy, workspace, services: {}, readTracker: { staleSince: () => Promise.resolve(false), hashAtRead: () => undefined, onWrite: () => undefined } } as unknown as ToolRunContext;
    const write = (path: string, content: string): Promise<ToolOutput> => {
      const parsed = coerceArgs(writeFileTool.schema, { path, content });
      if (!parsed.ok) throw new Error(parsed.error);
      return writeFileTool.run(parsed.args, ctx);
    };
    const edit = (path: string, oldText: string, newText: string): Promise<ToolOutput> => {
      const parsed = coerceArgs(editFileTool.schema, { path, edits: [{ old_string: oldText, new_string: newText }] });
      if (!parsed.ok) throw new Error(parsed.error);
      return editFileTool.run(parsed.args, ctx);
    };
    return { root, write, edit };
  }

  it('write_file: broken JSON keeps the warning it always had', async () => {
    const { root, write } = rig('write-json');
    const out = await write('data.json', '{"a": }');
    expect(out.ok).toBe(true);
    expect(out.modelText).toContain('WARNING: this file does not parse as JSON. Read it back and correct it if it is meant to be valid JSON.');
    expect(readFileSync(join(root, 'data.json'), 'utf8')).toBe('{"a": }');
    expect((await write('ok.json', '{"a": 1}')).modelText).not.toContain('WARNING');
  });

  it('write_file: a broken script is written and warned about with its line', async () => {
    const { root, write } = rig('write-cjs');
    const out = await write('total.cjs', BROKEN);
    expect(out.ok).toBe(true);
    expect(out.modelText).toContain('WARNING: this file has a JavaScript syntax error on line 2:');
    expect(readFileSync(join(root, 'total.cjs'), 'utf8')).toBe(BROKEN);
  });

  it('write_file: a valid ES module gets no warning, as .mjs and as .js under "type": "module" read from the folder itself', async () => {
    const { root, write } = rig('write-esm');
    writeFileSync(join(root, 'package.json'), '{"name":"shop","type":"module"}');
    mkdirSync(join(root, 'src'));
    for (const path of ['load.mjs', 'load.js', 'src/load.js']) {
      const out = await write(path, VALID_MODULE);
      expect(out.ok, path).toBe(true);
      expect(out.modelText, path).not.toContain('WARNING');
    }
    // And a valid script in a CommonJS folder next door is not confused by the module package above it.
    mkdirSync(join(root, 'tools'));
    writeFileSync(join(root, 'tools', 'package.json'), '{"type":"commonjs"}');
    expect((await write('tools/run.js', VALID_COMMONJS)).modelText).not.toContain('WARNING');
    expect((await write('tools/bad.js', BROKEN)).modelText).toContain('JavaScript syntax error on line 2');
  });

  it('edit_file: warns only about what the edit broke', async () => {
    const { root, write, edit } = rig('edit');
    await write('total.cjs', VALID_COMMONJS);
    const broke = await edit('total.cjs', "return fs.readFileSync(path, 'utf8');", "return fs.readFileSync(path, 'utf8';");
    expect(broke.ok).toBe(true);
    expect(broke.modelText).toContain('WARNING: after this edit the file has a JavaScript syntax error on line 4:');
    expect(readFileSync(join(root, 'total.cjs'), 'utf8')).toContain("'utf8';");
    // Already broken before: a further edit elsewhere is not blamed.
    const again = await edit('total.cjs', "'use strict';", "'use strict'; // shop");
    expect(again.ok).toBe(true);
    expect(again.modelText).not.toContain('WARNING');
    // Mended: no warning.
    expect((await edit('total.cjs', "'utf8';", "'utf8');")).modelText).not.toContain('WARNING');
  });

  it('edit_file: JSON keeps the warning it always had', async () => {
    const { write, edit } = rig('edit-json');
    await write('data.json', '{"a": 1}');
    expect((await edit('data.json', '1}', '}')).modelText).toContain('WARNING: the file no longer parses as JSON after this edit. Check the changed lines above.');
  });

  it('syntaxWarning words a finding for each case', () => {
    const finding = { message: 'JavaScript syntax error on line 2: Unexpected token', line: 2 };
    expect(syntaxWarning('/w/a.cjs', finding, false)).toBe('WARNING: this file has a JavaScript syntax error on line 2: Unexpected token. It was saved as you sent it. Read that line back and correct it.');
    expect(syntaxWarning('/w/a.cjs', finding, true)).toContain('after this edit');
    expect(syntaxWarning('/w/a.json', { message: 'not valid JSON: x' }, false)).toContain('does not parse as JSON');
  });
});
