import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const SRC = join(ROOT, 'src');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

const rel = (path: string): string => relative(ROOT, path).split(sep).join('/');

describe('settings never come from the environment', () => {
  /**
   * The only two places that may read an app-specific environment variable:
   * the test-override reader, and the cipher selection next to the cipher it
   * guards. Both ignore the environment in a packaged build.
   */
  const ALLOWED = new Set(['src/main/testOverrides.ts', 'src/main/safeStorageCipher.ts']);

  it('no other source file reads a WAIVEBOT_ variable', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !ALLOWED.has(rel(file)))
      .filter((file) => /WAIVEBOT_[A-Z0-9_]+/.test(readFileSync(file, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('the two readers check for a packaged build before they look', () => {
    expect(readFileSync(join(SRC, 'main/testOverrides.ts'), 'utf8')).toMatch(/if \(isPackaged\) return out;/);
    expect(readFileSync(join(SRC, 'main/safeStorageCipher.ts'), 'utf8')).toMatch(/!app\.isPackaged && process\.env\.WAIVEBOT_/);
  });

  it('the agent host and the provider layer do not read process.env for configuration', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => /^src\/(agent-host|providers|shared|renderer|preload|parser-child)\//.test(rel(file)))
      // The command runner builds a child's environment from the host's; that is its job.
      .filter((file) => !rel(file).startsWith('src/agent-host/sandbox/'))
      .filter((file) => /process\.env\b/.test(readFileSync(file, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('processes are started only by the command runner', () => {
  it('no file outside src/agent-host/sandbox mentions child_process in the host or the provider layer', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => /^src\/(agent-host|providers)\//.test(rel(file)))
      .filter((file) => !rel(file).startsWith('src/agent-host/sandbox/'))
      .filter((file) => /child_process/.test(readFileSync(file, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('files are renamed only through the retrying helper (src/shared/fsRetry.ts)', () => {
  /**
   * On Windows a rename onto, or of, a file another program holds for a moment fails with EPERM, EBUSY or
   * EACCES. The two files below bind the system's rename to the retries; nothing else in src/ may call it.
   */
  const ALLOWED = new Set(['src/main/fsRetry.ts', 'src/agent-host/fsRetry.ts']);

  /** Comments left out, so that prose about renaming does not count. */
  const code = (file: string): string => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /** Any way of reaching fs.rename: by name from an fs import, or as a member of whatever the module was imported as. */
  const direct = (text: string): string[] => {
    const hits: string[] = [];
    for (const match of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/g)) {
      if (/(^|[\s,])rename(Sync)?(\s+as\s+\w+)?\s*(,|$)/.test(match[1] ?? '')) hits.push('imports rename from fs');
    }
    if (/\b(?:fs|fsp|fsPromises|promises)\s*\.\s*rename(?:Sync)?\b/.test(text)) hits.push('calls fs.rename');
    if (/\brenameSync\s*\(/.test(text)) hits.push('calls renameSync');
    return hits;
  };

  it('recognises the forms it is meant to catch', () => {
    expect(direct("import { mkdir, rename } from 'node:fs/promises';")).toEqual(['imports rename from fs']);
    expect(direct("import { renameSync as mv } from 'fs';\nmv(a, b);")).toEqual(['imports rename from fs']);
    expect(direct("import * as fs from 'node:fs';\nfs.renameSync(a, b);")).toEqual(['calls fs.rename', 'calls renameSync']);
    expect(direct("import { promises } from 'node:fs';\nawait promises.rename(a, b);")).toEqual(['calls fs.rename']);
    expect(direct("import { renameWithRetry } from './fsRetry';\nawait renameWithRetry(a, b);")).toEqual([]);
    expect(direct("import { mkdir } from 'node:fs/promises';\nconst text = 'Move or rename yours';")).toEqual([]);
  });

  it('no source file outside the two bindings calls the system\'s rename', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !ALLOWED.has(rel(file)))
      .flatMap((file) => direct(code(file)).map((why) => `${rel(file)}: ${why}`));
    expect(offenders).toEqual([]);
  });

  it('the two bindings are there and bind the shared logic', () => {
    for (const file of ALLOWED) expect(readFileSync(join(ROOT, file), 'utf8'), file).toMatch(/createFsRetry\(REAL_RETRY_OPS\)/);
  });
});

describe('each outside dependency stays in its one folder (docs/DEPENDENCIES.md)', () => {
  /** Any way of naming a package in source: an import, a dynamic import or a require. */
  const mentions = (pkg: string, file: string): boolean =>
    new RegExp(`(?:from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)['"]${pkg}(?:/[^'"]*)?['"]`).test(readFileSync(file, 'utf8'));

  it('unpdf (and the PDF.js it bundles) is imported only by the parser child', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !rel(file).startsWith('src/parser-child/'))
      .filter((file) => mentions('unpdf', file) || mentions('pdfjs-dist', file))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('ssh2 is imported only by the tunnel folder of the agent host', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !rel(file).startsWith('src/agent-host/connectors/tunnel/'))
      .filter((file) => mentions('ssh2', file))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('the list of runtime dependencies is exactly the documented one', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['react', 'react-dom', 'ssh2', 'unpdf', 'zod', 'zustand']);
    const doc = readFileSync(join(ROOT, 'docs/DEPENDENCIES.md'), 'utf8');
    for (const name of Object.keys(pkg.dependencies)) expect(doc, name).toContain(`\`${name}\``);
  });
});

describe('lint rules that guard the boundaries', () => {
  const eslint = new ESLint({ cwd: ROOT });
  const lint = async (code: string, file: string): Promise<string[]> => {
    const results = await eslint.lintText(code, { filePath: join(ROOT, file) });
    return results.flatMap((result) => result.messages.filter((m) => m.severity === 2).map((m) => m.ruleId ?? ''));
  };

  it('refuses a process import in the agent host and the provider layer, by any route', async () => {
    const forms = [
      "import { spawn } from 'node:child_process';\nexport const x = spawn;\n",
      "import { exec } from 'child_process';\nexport const x = exec;\n",
      "export const x = (): Promise<unknown> => import('node:child_process');\n",
      "export const x = (): unknown => process.getBuiltinModule('node:child_process');\n",
    ];
    for (const code of forms) {
      for (const file of ['src/agent-host/tools/example.ts', 'src/agent-host/index.ts', 'src/providers/example.ts']) {
        const rules = await lint(code, file);
        expect(rules.some((r) => r === 'no-restricted-imports' || r === 'no-restricted-syntax'), `${file}: ${code}`).toBe(true);
      }
    }
  }, 60_000);

  it('gives the parser child nothing but computation: no files, network, processes, Electron or other app code', async () => {
    const file = 'src/parser-child/example.ts';
    const refused = [
      "import { readFileSync } from 'node:fs';\nexport const x = readFileSync;\n",
      "import { connect } from 'node:net';\nexport const x = connect;\n",
      "import { connect } from 'node:tls';\nexport const x = connect;\n",
      "import { request } from 'node:http';\nexport const x = request;\n",
      "import { request } from 'node:https';\nexport const x = request;\n",
      "import { createSocket } from 'node:dgram';\nexport const x = createSocket;\n",
      "import { lookup } from 'node:dns';\nexport const x = lookup;\n",
      "import { Worker } from 'node:worker_threads';\nexport const x = Worker;\n",
      "import cluster from 'node:cluster';\nexport const x = cluster;\n",
      "import { spawn } from 'node:child_process';\nexport const x = spawn;\n",
      "import { spawn } from 'child_process';\nexport const x = spawn;\n",
      "import { app } from 'electron';\nexport const x = app;\n",
      "import { Vault } from '../main/vault';\nexport const x = Vault;\n",
      "import { openSqlite } from '../agent-host/storage/sqlite';\nexport const x = openSqlite;\n",
      "import { getAdapter } from '../providers/registry';\nexport const x = getAdapter;\n",
      "import { Client } from 'ssh2';\nexport const x = Client;\n",
      "export const x = (): Promise<unknown> => import('node:fs');\n",
      "export const x = (): unknown => require('node:net');\n",
      "export const x = (): unknown => process.getBuiltinModule('node:fs');\n",
    ];
    for (const code of refused) {
      const rules = await lint(code, file);
      expect(rules.some((r) => r === 'no-restricted-imports' || r === 'no-restricted-syntax'), code).toBe(true);
    }
    const allowed = [
      "import { extractText } from 'unpdf';\nexport const x = extractText;\n",
      "import { inflateRawSync } from 'node:zlib';\nexport const x = inflateRawSync;\n",
      "import { createHash } from 'node:crypto';\nexport const x = createHash;\n",
      "import { Buffer } from 'node:buffer';\nexport const x = Buffer;\n",
      "import { TextDecoder } from 'node:util';\nexport const x = TextDecoder;\n",
      "import { StringDecoder } from 'node:string_decoder';\nexport const x = StringDecoder;\n",
      "import { PARSER_LIMITS } from '../shared/attachments';\nexport const x = PARSER_LIMITS;\n",
      "import { y } from './zip';\nexport const x = y;\n",
      "import { y } from './formats/docx';\nexport const x = y;\n",
    ];
    for (const code of allowed) expect(await lint(code, file), code).toEqual([]);
    // unpdf and ssh2 are refused everywhere they do not belong by the import scan above; the host's own rules still hold.
    expect(await lint("import { spawn } from 'node:child_process';\nexport const x = spawn;\n", 'src/agent-host/connectors/tunnel/example.ts')).toContain('no-restricted-imports');
  }, 120_000);

  it('allows it inside the command runner, and only there', async () => {
    const code = "import { spawn } from 'node:child_process';\nexport const x = spawn;\n";
    expect(await lint(code, 'src/agent-host/sandbox/example.ts')).toEqual([]);
  }, 60_000);

  it('refuses markup built from text in the page', async () => {
    const jsx = 'export function X({ html }: { html: string }) {\n  return <div dangerouslySetInnerHTML={{ __html: html }} />;\n}\n';
    expect(await lint(jsx, 'src/renderer/src/features/chat/Example.tsx')).toContain('no-restricted-syntax');
    const dom = 'export function set(el: HTMLElement, text: string): void {\n  el.innerHTML = text;\n}\n';
    expect(await lint(dom, 'src/renderer/src/features/chat/example.ts')).toContain('no-restricted-syntax');
    const plain = 'export function X({ text }: { text: string }) {\n  return <div>{text}</div>;\n}\n';
    expect(await lint(plain, 'src/renderer/src/features/chat/Example.tsx')).toEqual([]);
  }, 60_000);

  it('refuses string methods on message content, which may be a list of parts', async () => {
    const head = "import type { ChatMessage } from '../shared/events';\n";
    const raw = `${head}export const n = (m: ChatMessage): number => m.content.length;\n`;
    expect(await lint(raw, 'src/agent-host/example.ts')).toContain('no-restricted-syntax');
    expect(await lint(raw, 'src/providers/example.ts')).toContain('no-restricted-syntax');
    const viaHelper = "import { textOf } from '../shared/events';\nimport type { ChatMessage } from '../shared/events';\nexport const n = (m: ChatMessage): number => textOf(m).length;\n";
    expect(await lint(viaHelper, 'src/agent-host/example.ts')).toEqual([]);
  }, 60_000);

  it('still keeps the renderer away from Node and the agent host away from main', async () => {
    expect(await lint("import { readFileSync } from 'node:fs';\nexport const x = readFileSync;\n", 'src/renderer/src/example.ts')).toContain(
      'no-restricted-imports',
    );
    expect(await lint("import { Vault } from '../main/vault';\nexport const x = Vault;\n", 'src/agent-host/example.ts')).toContain(
      'no-restricted-imports',
    );
    expect(await lint("import { Vault } from '../../main/vault';\nexport const x = Vault;\n", 'src/agent-host/sandbox/example.ts')).toContain(
      'no-restricted-imports',
    );
  }, 60_000);
});

describe('nothing is configured twice or configured and ignored', () => {
  interface ZodDef {
    type: string;
    shape?: Record<string, { def: ZodDef }>;
    innerType?: { def: ZodDef };
    element?: { def: ZodDef };
    valueType?: { def: ZodDef };
    options?: { def: ZodDef }[];
    in?: { def: ZodDef };
    out?: { def: ZodDef };
  }

  /** Every key name that can appear in a settings file, read from the schema itself. */
  function keysOf(def: ZodDef, into: Set<string>): void {
    if (def.type === 'object') {
      for (const [key, child] of Object.entries(def.shape ?? {})) {
        into.add(key);
        keysOf(child.def, into);
      }
    }
    if (def.innerType !== undefined) keysOf(def.innerType.def, into);
    if (def.element !== undefined) keysOf(def.element.def, into);
    if (def.valueType !== undefined) keysOf(def.valueType.def, into);
    for (const option of def.options ?? []) keysOf(option.def, into);
    // A schema with a migration step in front of it is a pipe: the keys are on its far side.
    if (def.in !== undefined) keysOf(def.in.def, into);
    if (def.out !== undefined) keysOf(def.out.def, into);
  }

  it('every key of the settings schema is read by code outside the schema files (a stored setting nobody reads is a lie to the user)', async () => {
    const { Settings } = await import('../../src/shared/settings');
    const keys = new Set<string>();
    keysOf((Settings as unknown as { def: ZodDef }).def, keys);
    // A sanity check on the walk itself: keys from the top, from a nested object and from inside an array.
    for (const expected of ['providers', 'simpleMode', 'perTaskTokens', 'delegateTo', 'expiryMinutes', 'fallbacks']) expect(keys.has(expected)).toBe(true);
    // And keys of the sections added in phase 2, down to the inside of a union and of a record's values.
    for (const expected of ['allowTools', 'userPolicies', 'tier', 'envAllowlist', 'toolAllowlist', 'keepSignIns', 'trustedPublishers', 'otlpEndpoint', 'contextTokens', 'localProfile', 'contextOverrides', 'members']) expect(keys.has(expected), expected).toBe(true);

    // Where a key is defined (the schemas) does not count as reading it.
    const schemaFiles = new Set(['settings', 'bots', 'budgets', 'ids', 'sandbox', 'discord', 'models', 'mail', 'connectors', 'attachments', 'oauth', 'calendar', 'workflows', 'routines', 'gateway', 'mcp', 'skills', 'browser', 'search', 'runtime', 'fleet', 'traces', 'webhooks', 'plugins', 'engines', 'flows', 'desktop', 'voice', 'relay', 'signin', 'background'].map((name) => `src/shared/${name}.ts`));
    const code = sourceFiles(SRC)
      .filter((file) => !schemaFiles.has(rel(file)))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    const unread = [...keys].filter((key) => {
      const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Read as a property (settings.x, bot?.x), by name (['x']), or taken out by destructuring ({ x } / { x: y }).
      return !new RegExp(`\\??\\.${k}\\b|\\[['"]${k}['"]\\]|[{,]\\s*${k}\\s*[:,}]`).test(code);
    });
    expect(unread).toEqual([]);
  });

  it('the page tells zod not to probe eval before any schema module is loaded (no policy error in the console at start)', () => {
    const main = readFileSync(join(SRC, 'renderer/src/main.tsx'), 'utf8');
    const firstImport = /^import .*$/m.exec(main)?.[0];
    expect(firstImport).toBe("import './zodConfig';");
    expect(readFileSync(join(SRC, 'renderer/src/zodConfig.ts'), 'utf8')).toContain('z.config({ jitless: true })');
  });

  it('no token count is worked out as length / 4 anywhere but in the one estimator (X-36)', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => rel(file) !== 'src/providers/tokens.ts')
      .flatMap((file) =>
        readFileSync(file, 'utf8')
          .split('\n')
          .map((line, index) => ({ line, at: `${rel(file)}:${String(index + 1)}` }))
          // Code only: a comment may name the forbidden shortcut.
          .filter(({ line }) => !/^\s*(\/\/|\*|\/\*)/.test(line) && /\.length\s*\/\s*4\b/.test(line))
          .map(({ at }) => at),
      );
    expect(offenders).toEqual([]);
  });

  it('the guessed window and the characters-per-token figure are each written once, whatever name they go by (X-24)', () => {
    /** Constants that hold a bare number and whose name says "a window we assume" or "characters per token". */
    const written = (pattern: RegExp): string[] =>
      sourceFiles(SRC).flatMap((file) => [...readFileSync(file, 'utf8').matchAll(pattern)].map((match) => `${match[1] as string} in ${rel(file)}`));
    // The page calls it GUESSED_WINDOW and a budget called it ASSUMED_WINDOW_TOKENS: every one of them is an import now.
    expect(written(/^(?:export )?const ([A-Z0-9_]*(?:UNKNOWN|GUESSED|ASSUMED)_WINDOW[A-Z0-9_]*) = [0-9][0-9_]*;/gm)).toEqual(['UNKNOWN_WINDOW in src/shared/settings.ts']);
    expect(written(/^(?:export )?const ([A-Z0-9_]*CHARS_PER_TOKEN[A-Z0-9_]*) = [0-9][0-9_.]*;/gm)).toEqual(['CHARS_PER_TOKEN in src/providers/tokens.ts']);
    // And no profile writes the figure again as a property.
    expect(written(/(charsPerToken): [0-9]/g)).toEqual([]);
  });

  it('no limit is written down in both the page and the host (X-24: two copies of one number drift apart)', () => {
    /** UPPER_CASE constants holding a number, by name. */
    const numbers = (files: string[]): Map<string, { value: string; file: string }> => {
      const found = new Map<string, { value: string; file: string }>();
      for (const file of files) {
        for (const match of readFileSync(file, 'utf8').matchAll(/^(?:export )?const ([A-Z][A-Z0-9_]{2,}) = ([0-9][0-9_]*(?:\s*\*\s*[0-9][0-9_]*)*);/gm)) {
          found.set(match[1] as string, { value: match[2] as string, file: rel(file) });
        }
      }
      return found;
    };
    const all = sourceFiles(SRC);
    const page = numbers(all.filter((file) => rel(file).startsWith('src/renderer/')));
    const host = numbers(all.filter((file) => /^src\/(agent-host|providers|main)\//.test(rel(file))));
    const twice = [...page.keys()].filter((name) => host.has(name)).map((name) => `${name}: ${page.get(name)?.file} and ${host.get(name)?.file}`);
    expect(twice).toEqual([]);

    // The numbers the loop runs on live in one profile; the page shows what the host reports and holds none of them.
    const profile = readFileSync(join(SRC, 'agent-host/profile.ts'), 'utf8');
    const standard = profile.slice(profile.indexOf('export const STANDARD_PROFILE'));
    // Names long enough to be the profile's own (a short word like "low" is ordinary vocabulary anywhere).
    const named = [...standard.matchAll(/\b([a-z]\w{7,}): (\d[\d_.]*)/g)].map((m) => [m[1] as string, m[2] as string] as const);
    expect(named.length).toBeGreaterThan(15);
    const pageCode = all.filter((file) => rel(file).startsWith('src/renderer/')).map((file) => readFileSync(file, 'utf8')).join('\n');
    const copied = named.filter(([name]) => new RegExp(`\\b${name}\\s*[:=]\\s*\\d`).test(pageCode)).map(([name]) => name);
    expect(copied).toEqual([]);
  });
});

describe('the app and SECURITY.md say the same thing about commands', () => {
  it('the containment sentence shown in Approvals and in Settings is the one written in SECURITY.md, for a PC with and without a container', async () => {
    const { describeContainment } = await import('../../src/renderer/src/features/approvals/describe');
    const base = { available: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' };
    const uncontained = describeContainment({ ...base, kind: 'restricted-process', fsWriteConfined: false, fsReadDenied: false, networkOff: false });
    const contained = describeContainment({ ...base, kind: 'linux-namespaces', fsWriteConfined: true, fsReadDenied: true, networkOff: true });
    expect(uncontained).toContain('commands are not held inside a sandbox');
    expect(uncontained).toContain('every command asks you first');
    const policy = readFileSync(join(ROOT, 'SECURITY.md'), 'utf8');
    expect(policy).toContain(uncontained);
    expect(policy).toContain(contained);
    // Every place takes the sentence from the one function; none has wording of its own. The third is the request
    // for a command shown outside the Approvals page (in the chat, or opened in the bar).
    for (const file of ['renderer/src/features/approvals/ApprovalsView.tsx', 'renderer/src/features/settings/AgentSettings.tsx', 'renderer/src/features/approvals/ApprovalCard.tsx']) {
      expect(readFileSync(join(SRC, file), 'utf8')).toContain('describeContainment(');
    }
    // A Windows PC is told the truth by the runner itself: its container reports that it does not exist.
    const { windowsSandboxRunner } = await import('../../src/agent-host/sandbox/runner');
    const windows = await windowsSandboxRunner(() => undefined).capabilities();
    expect(windows).toMatchObject({ available: false, fsWriteConfined: false, verifiedHere: false });
  });
});
