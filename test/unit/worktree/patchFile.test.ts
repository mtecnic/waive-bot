/**
 * The parts of worktree review that need no git.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { confineToFolder, firstReasonLine, isArtefactPath, pieceStats, splitPatch, worktreeIdFor } from '../../../src/agent-host/worktree/patchFile';
import { programConfigKeys } from '../../../src/agent-host/worktree/service';
import { WORKTREE_ID_PATTERN } from '../../../src/shared/review';
import { NO_SYMLINKS } from '../../fixtures/platform';

describe('worktreeIdFor', () => {
  it('keeps a session id that already fits and gives every other a safe name of its own', () => {
    expect(worktreeIdFor('chat-20261205-ab12')).toBe('chat-20261205-ab12');
    const ids = ['Chat_ABC', 'chat_abc', 'chat-abc', 'CHAT-ABC', '_', '---', 'x'.repeat(64), `${'x'.repeat(63)}y`].map(worktreeIdFor);
    for (const id of ids) expect(id).toMatch(WORKTREE_ID_PATTERN);
    expect(new Set(ids).size).toBe(ids.length);
    expect(worktreeIdFor('Chat_ABC')).toBe(worktreeIdFor('Chat_ABC'));
    for (const hostile of ['../../etc', 'a/b', 'a\\b', '.', '..', 'a b', '']) expect(worktreeIdFor(hostile)).toMatch(WORKTREE_ID_PATTERN);
  });
});

describe('splitPatch and pieceStats', () => {
  const one = 'diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+2\n';
  const two = 'diff --git a/b c.txt b/b c.txt\nnew file mode 100644\n--- /dev/null\n+++ b/b c.txt\n@@ -0,0 +1 @@\n+diff --git is only a heading at the start of a line\n';
  const bin = 'diff --git a/x.bin b/x.bin\nnew file mode 100644\nindex 0..1\nGIT binary patch\nliteral 2\nJcmZQzU|;|M00aO5\n\nliteral 0\nHcmV?d00001\n\n';

  it('cuts a patch into one piece per file, byte for byte', () => {
    const patch = Buffer.concat([Buffer.from(one), Buffer.from(two), Buffer.from(bin)]);
    const pieces = splitPatch(patch);
    expect(pieces.map((p) => patch.subarray(p.offset, p.offset + p.length).toString())).toEqual([one, two, bin]);
    expect(pieces.reduce((sum, p) => sum + p.length, 0)).toBe(patch.length);
    expect(splitPatch(Buffer.from(''))).toEqual([]);
    expect(splitPatch(Buffer.from('not a patch\n'))).toEqual([]);
  });

  it('keeps bytes that are not valid text exactly as they are', () => {
    const latin = Buffer.concat([Buffer.from('diff --git a/m.txt b/m.txt\n--- a/m.txt\n+++ b/m.txt\n@@ -1 +1 @@\n-caf'), Buffer.from([0xe9, 0x0a]), Buffer.from('+th'), Buffer.from([0xe9, 0x0a])]);
    const patch = Buffer.concat([latin, Buffer.from(one)]);
    const [first] = splitPatch(patch);
    if (first === undefined) throw new Error('no piece');
    expect(patch.subarray(first.offset, first.offset + first.length).equals(latin)).toBe(true);
  });

  it('a line of a file that starts like a heading (after its + or space) does not start a new piece', () => {
    const tricky = 'diff --git a/t b/t\n--- a/t\n+++ b/t\n@@ -1 +1,2 @@\n ok\n+diff --git a/evil b/../../evil\n';
    expect(splitPatch(Buffer.from(tricky))).toHaveLength(1);
  });

  it('counts added and removed lines, and knows a binary entry', () => {
    expect(pieceStats(one)).toEqual({ binary: false, additions: 1, deletions: 1 });
    expect(pieceStats(two)).toEqual({ binary: false, additions: 1, deletions: 0 });
    expect(pieceStats(bin)).toEqual({ binary: true, additions: 0, deletions: 0 });
    // The +++ and --- of the heading are not lines of the file.
    expect(pieceStats('diff --git a/e b/e\nold mode 100644\nnew mode 100755\n')).toEqual({ binary: false, additions: 0, deletions: 0 });
  });
});

describe('isArtefactPath (P-380: the compiled file that took a good edit down with it)', () => {
  it.each(['__pycache__/app.cpython-312.pyc', 'pkg/mod.pyc', 'pkg/mod.pyo', 'src/__pycache__/x.txt', '.pytest_cache/v/cache/lastfailed', '.mypy_cache/3.12/a.json', '.ruff_cache/x', 'shop.egg-info/PKG-INFO', '.DS_Store', 'img/Thumbs.db', 'node_modules/pkg/index.js', 'web/node_modules/a.js', '.venv/bin/python', 'venv/lib/x.py'])('left out: %s', (path) => {
    expect(isArtefactPath(path)).toBe(true);
  });
  it.each(['app.py', 'dist/site.html', 'build/out.txt', 'docs/pycache.md', 'node_modules', 'venv', 'my.pyc.txt', 'src/venv.py', '.gitignore'])('kept: %s', (path) => {
    expect(isArtefactPath(path)).toBe(false);
  });
});

describe('firstReasonLine', () => {
  it('takes the first line git said, without its lead, and never more than a line', () => {
    expect(firstReasonLine('error: patch failed: a.txt:1\nerror: a.txt: patch does not apply\n')).toBe('patch failed: a.txt:1');
    expect(firstReasonLine('\n\nfatal: something\n')).toBe('something');
    expect(firstReasonLine('')).toBe('did not apply');
    expect(firstReasonLine(`error: ${'x'.repeat(500)}`)).toHaveLength(200);
  });
});

describe('programConfigKeys', () => {
  it('names every setting on the list, whatever its case, and nothing else', () => {
    expect(programConfigKeys(['core.bare', 'user.name', 'remote.origin.url', 'branch.main.merge', 'diff.renames', 'merge.ff', 'core.autocrlf', 'filter', ''])).toEqual([]);
    expect(programConfigKeys(['Filter.LFS.Clean', 'filter.lfs.required', 'diff.pdf.textconv', 'DIFF.x.COMMAND', 'merge.mine.driver', 'core.fsmonitor', 'core.sshCommand', 'core.hooksPath', 'core.editor', 'alias.co'])).toEqual(
      ['alias.co', 'core.editor', 'core.fsmonitor', 'core.hookspath', 'core.sshcommand', 'diff.pdf.textconv', 'diff.x.command', 'filter.lfs.clean', 'filter.lfs.required', 'merge.mine.driver'],
    );
  });
});

describe('confineToFolder (X-39)', () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-confine-')));
    root = join(base, 'shop');
    await mkdir(join(root, 'docs'), { recursive: true });
    await mkdir(join(base, 'outside'));
    await writeFile(join(root, 'docs', 'a.txt'), 'x');
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('accepts a file in the folder, one that exists and one that is new, in folders that are not there yet', async () => {
    expect(await confineToFolder(root, 'docs/a.txt')).toEqual({ ok: true, abs: join(root, 'docs', 'a.txt') });
    expect(await confineToFolder(root, 'new/deep/b.txt')).toEqual({ ok: true, abs: join(root, 'new', 'deep', 'b.txt') });
    expect(await confineToFolder(root, '.gitignore')).toMatchObject({ ok: true });
    expect(await confineToFolder(root, '.github/workflows/ci.yml')).toMatchObject({ ok: true });
  });

  it.each(['../escaped.txt', 'docs/../../escaped.txt', '/etc/passwd', 'C:\\Windows\\x', 'C:x', '\\\\server\\share\\x', 'docs//a.txt', './a.txt', 'docs/.', '', 'a\0b', '..'])('refuses by its spelling: %j', async (rel) => {
    expect(await confineToFolder(root, rel)).toMatchObject({ ok: false });
  });

  it.each(['.git/config', '.git/hooks/pre-commit', '.GIT/config', '.git./config', '.git /config', 'sub/.git/config', 'GIT~1/config'])('refuses git\'s own data: %j', async (rel) => {
    expect(await confineToFolder(root, rel)).toMatchObject({ ok: false, reason: expect.stringContaining('Git') });
  });

  it.skipIf(NO_SYMLINKS)('refuses a path that goes through a link, wherever the link points, and a path that is itself a link', async () => {
    await symlink(join(base, 'outside'), join(root, 'shared'));
    await symlink(join(root, 'docs'), join(root, 'alias'));
    await symlink(join(base, 'outside', 'target.txt'), join(root, 'docs', 'link.txt'));
    expect(await confineToFolder(root, 'shared/x.txt')).toMatchObject({ ok: false, reason: expect.stringContaining('outside the folder') });
    expect(await confineToFolder(root, 'shared/new/deeper/x.txt')).toMatchObject({ ok: false });
    expect(await confineToFolder(root, 'alias/a.txt')).toMatchObject({ ok: false });
    expect(await confineToFolder(root, 'docs/link.txt')).toMatchObject({ ok: false, reason: expect.stringContaining('link') });
  });
});
