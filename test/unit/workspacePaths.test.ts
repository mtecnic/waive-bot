import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { REFUSALS, refusalText } from '../../src/agent-host/tools/refusals';
import { createWorkspaceAccess, hasWindowsDeviceName, isInsidePath, isWindowsDeviceName, READ_ONLY_REFUSAL, RESERVED_NAME_REFUSAL, UNUSABLE_PATH_REFUSAL } from '../../src/agent-host/workspace/paths';
import { NO_SYMLINKS, WINDOWS } from '../fixtures/platform';

let base: string;
let root: string;
let outside: string;
let policy: SandboxPolicy;

function policyOf(over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return {
    botId: 'assistant',
    workspaceRoot: root,
    readablePaths: [join(base, 'readable')],
    writablePaths: [join(base, 'extra')],
    deniedPaths: [join(base, 'appdata'), join(root, 'secrets')],
    readOnlyPaths: [join(root, 'vendor')],
    scratchDir: join(base, 'appdata', 'scratch', 's1'),
    stateDir: join(base, 'appdata', 'workspaces', 'w1'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
    preset: 'ask',
    ...over,
  };
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-paths-')));
  root = join(base, 'ws');
  outside = join(base, 'outside');
  for (const dir of [root, outside, join(base, 'readable'), join(base, 'extra'), join(base, 'appdata', 'scratch', 's1'), join(base, 'appdata', 'workspaces', 'w1'), join(root, 'secrets'), join(root, 'vendor'), join(root, 'notes')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(outside, 'private.txt'), 'private');
  await writeFile(join(root, 'notes', 'a.md'), 'a');
  await writeFile(join(base, 'appdata', 'scratch', 's1', 'spill.txt'), 'spilled');
  // Where links cannot be made (Windows without the right to), the two tests about them are skipped by name.
  if (!NO_SYMLINKS) {
    await symlink(outside, join(root, 'way-out'), 'dir');
    await symlink(join(outside, 'private.txt'), join(root, 'notes', 'link.txt'));
  }
  policy = policyOf();
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('workspace paths: containment by resolution (P-175, X-46)', () => {
  it('resolves relative and absolute paths inside the workspace', async () => {
    const ws = createWorkspaceAccess(policy);
    expect(await ws.resolve('notes/a.md', 'read')).toEqual({ ok: true, abs: join(root, 'notes', 'a.md'), rel: 'notes/a.md', insideWorkspace: true });
    expect(await ws.resolve(join(root, 'notes', 'a.md'), 'write')).toMatchObject({ ok: true, rel: 'notes/a.md' });
    expect(await ws.resolve('', 'list')).toMatchObject({ ok: true, abs: root, rel: '' });
    expect(await ws.resolve('new/deep/file.txt', 'write')).toMatchObject({ ok: true, abs: join(root, 'new', 'deep', 'file.txt'), rel: 'new/deep/file.txt' });
    expect(ws.relative(join(root, 'notes', 'a.md'))).toBe('notes/a.md');
  });

  it('applies no pattern filter to names: draft..md, Q;A.md and odd prose-like names are ordinary files', async () => {
    const ws = createWorkspaceAccess(policy);
    for (const name of ['draft..md', 'Q;A.md', 'onset=1 notes.txt', 'a..b/c..d.txt', '$(echo).txt', 'what | why.md']) {
      const resolved = await ws.resolve(name, 'write');
      expect(resolved, name).toMatchObject({ ok: true, insideWorkspace: true });
    }
    // A name of nothing but dots is a file like any other, except on Windows, which drops trailing dots when it
    // opens a name: there "..." is the folder itself under another spelling, and such names are refused outright.
    expect(await ws.resolve('...', 'write')).toMatchObject(WINDOWS ? { ok: false } : { ok: true, insideWorkspace: true });
  });

  it('folds .. before the check: a path that leaves is refused, one that comes back is fine', async () => {
    const ws = createWorkspaceAccess(policy);
    expect(await ws.resolve('../outside/private.txt', 'read')).toEqual({ ok: false, refusal: refusalText('outsideWorkspace') });
    expect(await ws.resolve('notes/../../outside/private.txt', 'read')).toMatchObject({ ok: false });
    expect(await ws.resolve('/etc/passwd', 'read')).toEqual({ ok: false, refusal: refusalText('outsideWorkspace') });
    expect(await ws.resolve('notes/../notes/a.md', 'read')).toMatchObject({ ok: true, rel: 'notes/a.md' });
  });

  it.skipIf(NO_SYMLINKS)('resolves symlinks before the check: a link that points outside does not carry a path outside', async () => {
    const ws = createWorkspaceAccess(policy);
    expect(await ws.resolve('way-out/private.txt', 'read')).toEqual({ ok: false, refusal: refusalText('outsideWorkspace') });
    expect(await ws.resolve('notes/link.txt', 'read')).toMatchObject({ ok: false });
    // A file that does not exist yet, under a linked folder: the existing part is resolved, the rest appended.
    expect(await ws.resolve('way-out/new/file.txt', 'write')).toEqual({ ok: false, refusal: refusalText('outsideWorkspace') });
  });

  it.skipIf(NO_SYMLINKS)('a delete acts on the link itself, not on what it points to', async () => {
    const ws = createWorkspaceAccess(policy);
    expect(await ws.resolve('way-out', 'delete')).toEqual({ ok: true, abs: join(root, 'way-out'), rel: 'way-out', insideWorkspace: true });
    // Through the link is still outside.
    expect(await ws.resolve('way-out/private.txt', 'delete')).toMatchObject({ ok: false });
  });

  it('denied folders win for read and write, also inside the workspace and under a readable folder (P-225 consumer)', async () => {
    const ws = createWorkspaceAccess(policyOf({ readablePaths: [base] }));
    for (const intent of ['read', 'write', 'list', 'delete'] as const) {
      expect(await ws.resolve('secrets/key.pem', intent), intent).toEqual({ ok: false, refusal: refusalText('protectedPath') });
      expect(await ws.resolve(join(base, 'appdata', 'vault.json'), intent), intent).toEqual({ ok: false, refusal: refusalText('protectedPath') });
    }
    // The readable grant still works next to them.
    expect(await ws.resolve(join(outside, 'private.txt'), 'read')).toMatchObject({ ok: true, insideWorkspace: false });
    // Deleting a folder that holds a protected one would take the protected one with it.
    expect(await ws.resolve('', 'delete')).toEqual({ ok: false, refusal: refusalText('protectedPath') });
  });

  it('read-only folders and extra folders without write refuse writes and allow reads', async () => {
    const ws = createWorkspaceAccess(policy);
    expect(await ws.resolve('vendor/lib.js', 'read')).toMatchObject({ ok: true });
    expect(await ws.resolve('vendor/lib.js', 'write')).toEqual({ ok: false, refusal: READ_ONLY_REFUSAL });
    expect(await ws.resolve('vendor/lib.js', 'delete')).toEqual({ ok: false, refusal: READ_ONLY_REFUSAL });
    expect(await ws.resolve(join(base, 'readable', 'x.txt'), 'read')).toMatchObject({ ok: true, insideWorkspace: false });
    expect(await ws.resolve(join(base, 'readable', 'x.txt'), 'write')).toEqual({ ok: false, refusal: READ_ONLY_REFUSAL });
    expect(await ws.resolve(join(base, 'extra', 'x.txt'), 'write')).toMatchObject({ ok: true, insideWorkspace: false, rel: join(base, 'extra', 'x.txt') });
  });

  it('spill files in scratch can be read and never written; the undo history cannot be touched at all', async () => {
    const ws = createWorkspaceAccess(policy);
    expect(await ws.resolve(join(policy.scratchDir, 'spill.txt'), 'read')).toMatchObject({ ok: true, insideWorkspace: false });
    expect(await ws.resolve(join(policy.scratchDir, 'spill.txt'), 'write')).toEqual({ ok: false, refusal: READ_ONLY_REFUSAL });
    expect(await ws.resolve(join(policy.stateDir, 'trash'), 'list')).toEqual({ ok: false, refusal: refusalText('protectedPath') });
    expect(await ws.resolve(join(policy.stateDir, 'revisions', 'index.jsonl'), 'write')).toMatchObject({ ok: false });
    // Another session's scratch is app data like the rest.
    expect(await ws.resolve(join(base, 'appdata', 'scratch', 's2', 'x'), 'read')).toEqual({ ok: false, refusal: refusalText('protectedPath') });
  });

  it('refusals are fixed texts that say whether trying again helps and what to do instead', async () => {
    const ws = createWorkspaceAccess(policy);
    const asked = '../outside/private.txt';
    const out = await ws.resolve(asked, 'read');
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusal.startsWith('NOT DONE: ')).toBe(true);
    expect(out.refusal).toContain('This will not change if you try again.');
    expect(out.refusal).toContain(REFUSALS.outsideWorkspace.alternative);
    // Nothing from the request is echoed into it.
    expect(out.refusal).not.toContain('private.txt');
    for (const text of [READ_ONLY_REFUSAL, UNUSABLE_PATH_REFUSAL]) {
      expect(text.startsWith('NOT DONE: ')).toBe(true);
      expect(text).toContain('This will not change if you try again.');
      expect(text).toMatch(/instead/);
    }
    expect(await ws.resolve('a\0b', 'read')).toEqual({ ok: false, refusal: UNUSABLE_PATH_REFUSAL });
  });
});

describe('workspace paths: cost (P-176)', () => {
  it('a 5,000-component path resolves within a time bound', async () => {
    const ws = createWorkspaceAccess(policy);
    const deep = Array.from({ length: 5000 }, (_, i) => `d${i}`).join('/');
    const zigzag = Array.from({ length: 5000 }, () => 'notes/..').join('/') + '/notes/a.md';
    // Warm the policy's own folders, so the measurement is of the request.
    await ws.resolve('.', 'list');
    const started = performance.now();
    const down = await ws.resolve(deep, 'write');
    const back = await ws.resolve(zigzag, 'read');
    const outsideDeep = await ws.resolve(`../${deep}`, 'read');
    const took = performance.now() - started;
    expect(down).toMatchObject({ ok: true, insideWorkspace: true });
    expect(back).toMatchObject({ ok: true, rel: 'notes/a.md' });
    expect(outsideDeep.ok).toBe(false);
    // The earlier project took 82 seconds on a path like this. Linear work is a few milliseconds; the bound is loose
    // so a busy machine does not fail it.
    expect(took).toBeLessThan(1500);
  });
});

describe('isInsidePath', () => {
  it('compares whole components', () => {
    expect(isInsidePath('/a/b', '/a/b', 'linux')).toBe(true);
    expect(isInsidePath('/a/b/c', '/a/b', 'linux')).toBe(true);
    expect(isInsidePath('/a/bc', '/a/b', 'linux')).toBe(false);
    expect(isInsidePath('/a', '/a/b', 'linux')).toBe(false);
    expect(isInsidePath('/anything', '/', 'linux')).toBe(true);
    expect(isInsidePath('/a/B', '/a/b', 'linux')).toBe(false);
  });

  it('ignores case with the Windows rules (not run on Windows here)', () => {
    expect(isInsidePath('C:\\Users\\Sam\\Docs\\a.txt', 'c:\\users\\sam\\docs', 'win32')).toBe(true);
    expect(isInsidePath('C:\\Users\\Sam\\Docs2\\a.txt', 'c:\\users\\sam\\docs', 'win32')).toBe(false);
    expect(isInsidePath('D:\\x', 'C:\\', 'win32')).toBe(false);
    expect(isInsidePath('C:\\x', 'C:\\', 'win32')).toBe(true);
  });
});

describe('names Windows keeps for devices', () => {
  it('knows every device name, in any case, with or without an ending', () => {
    const devices = ['CON', 'PRN', 'AUX', 'NUL', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`COM${n}`, `LPT${n}`]), 'COM\u00b9', 'LPT\u00b3', 'CONIN$', 'CONOUT$'];
    for (const name of devices) {
      for (const form of [name, name.toLowerCase(), `${name[0]}${name.slice(1).toLowerCase()}`, `${name}.txt`, `${name.toLowerCase()}.tar.gz`, `${name} .txt`, `${name}.`, `${name}  `]) {
        expect(isWindowsDeviceName(form), form).toBe(true);
      }
    }
  });

  it('leaves ordinary names alone, also ones that only look alike', () => {
    for (const name of ['console', 'con1', 'cons.txt', 'nul1', 'null', 'aux2', 'COM0', 'COM10', 'LPT0', 'LPT12', 'com', 'lpt', 'my.con', 'report.nul', 'x.aux.txt', 'icon', 'prn_old', 'a con', '.con', 'CONIN', '', 'notes.txt']) {
      expect(isWindowsDeviceName(name), name).toBe(false);
    }
  });

  it('finds one anywhere in a path, and not in the drive or the share', () => {
    expect(hasWindowsDeviceName('notes\\nul')).toBe(true);
    expect(hasWindowsDeviceName('notes\\AUX.txt\\inside.md')).toBe(true);
    expect(hasWindowsDeviceName('C:\\Users\\Sam\\bot\\Com3.log')).toBe(true);
    expect(hasWindowsDeviceName('a/b/lpt1')).toBe(true);
    expect(hasWindowsDeviceName('\\\\?\\C:\\x\\prn')).toBe(true);
    expect(hasWindowsDeviceName('C:\\Users\\Sam\\bot\\notes.txt')).toBe(false);
    expect(hasWindowsDeviceName('')).toBe(false);
    expect(hasWindowsDeviceName('..\\outside')).toBe(false);
  });

  it('the file tools refuse such a name on Windows with a reason in plain words, for every kind of access', async () => {
    const access = createWorkspaceAccess(policyOf({ workspaceRoot: 'C:\\Users\\Sam\\bot', readablePaths: [], writablePaths: [], deniedPaths: [], readOnlyPaths: [], scratchDir: 'C:\\app\\scratch', stateDir: 'C:\\app\\state' }), { platform: 'win32' });
    for (const input of ['NUL', 'nul', 'con.txt', 'notes\\Aux', 'notes/aux.md', 'a\\COM1\\b.txt', 'LPT9.log', '.\\prn', 'C:\\Users\\Sam\\bot\\sub\\nul.txt']) {
      for (const intent of ['read', 'write', 'delete'] as const) {
        expect(await access.resolve(input, intent), `${intent} ${input}`).toEqual({ ok: false, refusal: RESERVED_NAME_REFUSAL });
      }
    }
    expect(RESERVED_NAME_REFUSAL).toContain('names of devices');
    expect(RESERVED_NAME_REFUSAL).toContain('Choose another name');
  });

  it.skipIf(!WINDOWS)('on Windows itself: the real folder of this test refuses them, and takes the names beside them', async () => {
    const access = createWorkspaceAccess(policy);
    for (const input of ['NUL', 'nul.txt', 'notes\\CON', 'notes/aux.md', 'Com1.log']) {
      for (const intent of ['read', 'write', 'delete'] as const) expect(await access.resolve(input, intent), `${intent} ${input}`).toEqual({ ok: false, refusal: RESERVED_NAME_REFUSAL });
    }
    for (const input of ['null.txt', 'notes\\console.md', 'com10.log']) expect(await access.resolve(input, 'write'), input).toMatchObject({ ok: true });
  });

  it('is a Windows rule only: the same names are ordinary files elsewhere', async () => {
    if (WINDOWS) return;
    const access = createWorkspaceAccess(policy);
    for (const input of ['nul', 'con.txt', 'notes/aux.md']) expect(await access.resolve(input, 'write'), input).toMatchObject({ ok: true });
  });
});
