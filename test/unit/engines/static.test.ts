import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FORBIDDEN_ENGINE_FLAGS, isForbiddenEngineFlag } from '../../../src/shared/engines';

/**
 * Review checks that hold for the source itself (do-not-copy entry X-37,
 * engine half): the app starts the owner's own program and has nothing of
 * another product's sign-in in it.
 */
const ROOT = resolve(__dirname, '../../..');
const SOURCES = ['src/agent-host/engines', 'src/agent-host/tools/builtin/runEngine.ts', 'src/renderer/src/features/engines', 'src/shared/engines.ts'];

function files(path: string): string[] {
  const abs = join(ROOT, path);
  if (statSync(abs).isFile()) return [abs];
  return readdirSync(abs).flatMap((name) => files(join(path, name)));
}
const all = SOURCES.flatMap(files).filter((file) => /\.(ts|tsx)$/.test(file));
const read = (file: string): string => readFileSync(file, 'utf8');
const code = (file: string): string =>
  read(file)
    // Comments may explain; only what is compiled is checked for the stricter rules.
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

describe('external engines: nothing of another product\'s sign-in is in the source (X-37)', () => {
  it('covers the files it means to', () => {
    // Named with forward slashes on every system, so the list below reads the same everywhere.
    expect(all.map((file) => relative(ROOT, file).split(sep).join('/')).sort()).toEqual(
      expect.arrayContaining([
        'src/agent-host/engines/acpClient.ts',
        'src/agent-host/engines/adapters.ts',
        'src/agent-host/engines/service.ts',
        'src/agent-host/tools/builtin/runEngine.ts',
        'src/renderer/src/features/engines/EnginesView.tsx',
      ]),
    );
  });

  it('names no address at all: no endpoint, no host, no URL scheme', () => {
    for (const file of all) {
      const text = read(file);
      expect(text, file).not.toMatch(/https?:\/\//i);
      expect(text, file).not.toMatch(/wss?:\/\//i);
      expect(text, file).not.toMatch(/\b[a-z0-9-]+\.(com|ai|dev|io|net|org)\b/i);
    }
  });

  it('carries no client id, no token and nothing that reads like an OAuth flow', () => {
    for (const file of all) {
      const text = code(file);
      expect(text, file).not.toMatch(/client[_-]?id/i);
      expect(text, file).not.toMatch(/client[_-]?secret/i);
      expect(text, file).not.toMatch(/oauth|authorize|refresh[_-]?token|access[_-]?token|id[_-]?token|bearer|code[_-]?verifier|pkce/i);
      expect(text, file).not.toMatch(/authenticate/i);
      // Shapes of well-known credentials and app ids: long hex or base64 runs, UUIDs, vendor key prefixes.
      expect(text, file).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
      // (Hyphens left out: the refused option names in the shared list are long words joined by them.)
      expect(text, file).not.toMatch(/\b[A-Za-z0-9_]{32,}\b/);
      expect(text, file).not.toMatch(/\b(sk-|ghp_|gho_|ghu_|Iv1\.|app_)[A-Za-z0-9]/);
    }
  });

  it('never opens the places where such a program keeps its sign-in', () => {
    for (const file of all) {
      const text = code(file);
      expect(text, file).not.toMatch(/\.claude|\.codex|\.copilot|\.config\b|credentials|auth\.json|keychain|keyring|hosts\.(json|yml)/i);
      // The host side reads no file at all: the only file-system call is the check that the run's folder exists.
      expect(text, file).not.toMatch(/\b(readFile|readFileSync|readdir|copyFile|createReadStream|open)\s*\(/);
      expect(text, file).not.toMatch(/process\.env/);
    }
  });

  it('holds no forbidden option anywhere but the shared list that refuses them', () => {
    for (const file of all.filter((f) => !f.endsWith(join('src', 'shared', 'engines.ts')))) {
      const text = code(file);
      for (const flag of FORBIDDEN_ENGINE_FLAGS.filter((f) => f.startsWith('--'))) expect(text, `${file}: ${flag}`).not.toContain(flag);
      // Every option-like string literal in the compiled code is one the refusal rule lets through.
      for (const match of text.matchAll(/'(--?[A-Za-z][A-Za-z0-9-]*)'/g)) expect(isForbiddenEngineFlag(match[1] ?? ''), `${file}: ${match[1] ?? ''}`).toBe(false);
    }
  });

  it('knows exactly three programs by name', () => {
    const adapters = code(join(ROOT, 'src/agent-host/engines/adapters.ts'));
    const names = [...adapters.matchAll(/programNames: \[([^\]]*)\]/g)].map((m) => m[1]);
    expect(names).toEqual(["'claude'", "'codex'", "'copilot'"]);
    for (const other of ['gemini', 'grok', 'cursor', 'aider', 'opencode']) expect(adapters.toLowerCase(), other).not.toContain(other);
  });
});
