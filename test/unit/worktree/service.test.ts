/**
 * Worktree review (requirement S3, ledger row P-380) against the real git
 * of this machine, in repositories made for each test.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitRunner } from '../../../src/agent-host/sandbox/hostProgram';
import { changedSinceShown, groupPieces, lineEndingFreeSha, REVIEW_FOLDER_REASONS, REVIEW_TEXTS } from '../../../src/agent-host/worktree/service';
import type { ReviewDetail } from '../../../src/shared/review';
import { WorktreeId } from '../../../src/shared/review';
import { createReviewRig, git, gitPath, write } from '../../fixtures/gitRepos';
import type { ReviewRig, RigOptions } from '../../fixtures/gitRepos';
import { NO_SYMLINKS } from '../../fixtures/platform';

const hasGit = (await gitPath()) !== null && process.platform !== 'win32';

let rigs: ReviewRig[] = [];
async function rig(options?: RigOptions): Promise<ReviewRig> {
  const made = await createReviewRig(options);
  rigs.push(made);
  return made;
}
afterEach(async () => {
  for (const made of rigs) await made.dispose();
  rigs = [];
});

/** Starts a reviewed turn and answers with the folder the bot would write in. */
async function begin(r: ReviewRig, sessionId: string, service = r.service): Promise<string> {
  const mode = await service.modeFor(r.turn(sessionId));
  if (mode.mode !== 'worktree') throw new Error(`no copy: ${JSON.stringify(mode)}`);
  return r.copy(mode.worktreeId);
}
const end = (r: ReviewRig, sessionId: string, service = r.service): Promise<void> => service.turnEnded({ sessionId, botId: r.bot.id, taskId: `task-${sessionId}` });
async function detail(r: ReviewRig, id: string, service = r.service): Promise<ReviewDetail> {
  const found = await service.read(id);
  if (found === null) throw new Error(`no review ${id}`);
  return found;
}
const text = (root: string, rel: string): string => readFileSync(join(root, rel), 'utf8');
/** A git whose reading of what changed fails, so a review cannot be brought up to date from its copy. */
const failingDiff = (inner: GitRunner): GitRunner => ({
  ...inner,
  run: async (args, options) => (args[0] === 'diff-tree' ? { ...(await inner.run(['--version'], options)), exitCode: 1, stdout: '' } : inner.run(args, options)),
});
const paths = (d: ReviewDetail): string[] => d.fileList.map((f) => f.path);

describe.runIf(hasGit)('review worktrees: whether one can be had', () => {
  it('says git and its version when git is there, and that reviews are not available when it is not', async () => {
    const r = await rig();
    expect(await r.service.available()).toMatchObject({ git: true, version: expect.stringMatching(/^\d+\.\d+/) });
    const none = await rig({ noGit: true });
    expect(await none.service.available()).toEqual({ git: false, reason: REVIEW_TEXTS.noGit });
  });

  it('a bot that is not reviewed writes directly; a reviewed one without git only reads', async () => {
    const r = await rig({ noGit: true });
    expect(await r.service.modeFor(r.turn('s1', { bot: { ...r.bot, review: 'off' } }))).toEqual({ mode: 'direct' });
    const mode = await r.service.modeFor(r.turn('s1'));
    expect(mode).toEqual({ mode: 'refused', message: REVIEW_TEXTS.refusedNoGit });
    expect(existsSync(r.copy('s1'))).toBe(false);
  });

  it('refuses a folder that is not a Git project, and one with no commit yet', async () => {
    const plain = await rig({ noRepo: true, files: { 'a.txt': 'x' } });
    expect(await plain.service.modeFor(plain.turn('s1'))).toEqual({ mode: 'refused', message: REVIEW_TEXTS.notARepo });
    const empty = await rig({ noRepo: true });
    git(empty.root, 'init', '-q', '.');
    await write(empty.root, 'a.txt', 'not committed');
    expect(await empty.service.modeFor(empty.turn('s1'))).toEqual({ mode: 'refused', message: REVIEW_TEXTS.noCommit });
    expect(existsSync(join(empty.root, '.git', 'waivebot-worktrees'))).toBe(false);
  });

  it('refuses a folder inside a project that is not its top, and one whose .git is a file', async () => {
    const r = await rig({ files: { 'sub/a.txt': 'x\n' } });
    expect(await r.service.modeFor(r.turn('s1', { workspaceRoot: join(r.root, 'sub') }))).toEqual({ mode: 'refused', message: REVIEW_TEXTS.notTheTop });
    // A linked copy made by the owner: its `.git` is a file that points elsewhere.
    const linked = join(r.base, 'linked');
    git(r.root, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
    expect(lstatSync(join(linked, '.git')).isFile()).toBe(true);
    expect(await r.service.modeFor(r.turn('s2', { workspaceRoot: linked }))).toEqual({ mode: 'refused', message: REVIEW_TEXTS.linkedCopy });
  });

  it.each([
    ['filter.evil.clean', 'touch pwned; cat'],
    ['filter.evil.smudge', 'cat'],
    ['diff.pdf.textconv', 'touch pwned'],
    ['diff.x.command', 'touch pwned'],
    ['merge.ours.driver', 'touch pwned'],
    ['core.fsmonitor', 'touch pwned'],
    ['core.sshCommand', 'touch pwned'],
    ['core.hooksPath', '/tmp/hooks'],
    ['core.editor', 'touch pwned'],
    ['alias.add', '!touch pwned'],
  ])('refuses a project whose own settings would start a program: %s', async (key, value) => {
    const r = await rig();
    await write(r.root, '.gitattributes', '* filter=evil\n');
    git(r.root, 'config', '--local', key, value);
    const mode = await r.service.modeFor(r.turn('s1'));
    expect(mode.mode).toBe('refused');
    expect(mode).toMatchObject({ message: expect.stringContaining(key.toLowerCase().split('.')[0] ?? '') });
    expect((mode as { message: string }).message).toContain('only read');
    // Nothing was made and nothing was run.
    expect(existsSync(join(r.root, '.git', 'waivebot-worktrees'))).toBe(false);
    expect(existsSync(join(r.root, 'pwned'))).toBe(false);
    expect(r.audits.some((a) => a.status === 'refused')).toBe(true);
  });

  it('says for one folder whether it can be reviewed, in words for the switch on a bot\'s page', async () => {
    const r = await rig();
    expect(await r.service.folderStatus(r.root)).toEqual({ ok: true });
    const plain = join(r.base, 'documents');
    await mkdir(plain);
    expect(await r.service.folderStatus(plain)).toEqual({ ok: false, reason: REVIEW_FOLDER_REASONS.notARepo });
    await mkdir(join(r.root, 'sub'));
    expect(await r.service.folderStatus(join(r.root, 'sub'))).toEqual({ ok: false, reason: REVIEW_FOLDER_REASONS.notTheTop });
    expect(await r.service.folderStatus(join(r.base, 'not-there'))).toEqual({ ok: false, reason: REVIEW_FOLDER_REASONS.notARepo });
    const none = await rig({ noGit: true });
    expect(await none.service.folderStatus(none.root)).toEqual({ ok: false, reason: REVIEW_FOLDER_REASONS.noGit });
    // What is said in a conversation when it is on all the same ends with what to do about it.
    expect(REVIEW_TEXTS.notARepo).toContain('switch off "Review its changes first" for this bot on the Bots page');
  });

  it('a failure while making the copy is a refusal, never the real folder (P-380)', async () => {
    // git breaks at the moment the copy is added.
    const wrap = (runner: GitRunner): GitRunner => ({ ...runner, version: () => runner.version(), unsafeConfig: (cwd) => runner.unsafeConfig(cwd), run: (args, o) => (args[0] === 'worktree' && args[1] === 'add' ? Promise.resolve({ exitCode: 128, stdout: '', stderr: 'fatal: no', truncated: false, timedOut: false, cancelled: false, durationMs: 1 }) : runner.run(args, o)) });
    const r = await rig({ wrap });
    expect(await r.service.modeFor(r.turn('s1'))).toEqual({ mode: 'refused', message: REVIEW_TEXTS.failed });
    expect(existsSync(r.copy('s1'))).toBe(false);
    // And one that throws outright.
    const thrower = await rig({ wrap: (runner) => ({ ...runner, version: () => runner.version(), unsafeConfig: () => Promise.reject(new Error('boom')), run: (args, o) => runner.run(args, o) }) });
    expect(await thrower.service.modeFor(thrower.turn('s1'))).toEqual({ mode: 'refused', message: REVIEW_TEXTS.failed });
  });

  it('names the copy after the conversation, in a form that is always one safe folder name', async () => {
    const r = await rig();
    const plain = await r.service.modeFor(r.turn('chat-20261205-ab12'));
    expect(plain).toEqual({ mode: 'worktree', worktreeId: 'chat-20261205-ab12' });
    const odd = await r.service.modeFor(r.turn('Chat_ABC'));
    const other = await r.service.modeFor(r.turn('chat_abc'));
    if (odd.mode !== 'worktree' || other.mode !== 'worktree') throw new Error('no copy');
    expect(WorktreeId.safeParse(odd.worktreeId).success).toBe(true);
    expect(odd.worktreeId).not.toBe(other.worktreeId);
    // Asked again in the same conversation: the same copy.
    expect(await r.service.modeFor(r.turn('chat-20261205-ab12'))).toEqual(plain);
    expect(readdirSync(join(r.root, '.git', 'waivebot-worktrees'))).toHaveLength(3);
  });
});

describe.runIf(hasGit)('review worktrees: the copy', () => {
  it('is seeded from the folder as it stands: changed, new and deleted files, with the owner\'s staged changes left alone (P-380)', async () => {
    const r = await rig({ files: { 'a.txt': 'one\n', 'gone.txt': 'bye\n', 'staged.txt': 'old\n', '.gitignore': 'secret.env\n' } });
    await write(r.root, 'a.txt', 'one\nchanged by the owner\n');
    await write(r.root, 'notes/new.txt', 'never committed\n');
    await unlink(join(r.root, 'gone.txt'));
    await write(r.root, 'staged.txt', 'staged\n');
    git(r.root, 'add', 'staged.txt');
    await write(r.root, 'staged.txt', 'staged, then changed again\n');
    await write(r.root, 'secret.env', 'ignored\n');
    const cachedBefore = git(r.root, 'diff', '--cached');
    const statusBefore = git(r.root, 'status', '--porcelain');

    const copy = await begin(r, 's1');
    expect(text(copy, 'a.txt')).toBe('one\nchanged by the owner\n');
    expect(text(copy, 'notes/new.txt')).toBe('never committed\n');
    expect(existsSync(join(copy, 'gone.txt'))).toBe(false);
    expect(text(copy, 'staged.txt')).toBe('staged, then changed again\n');
    // Ignored files are not carried over.
    expect(existsSync(join(copy, 'secret.env'))).toBe(false);
    // The owner's index and folder are exactly as they were.
    expect(git(r.root, 'diff', '--cached')).toBe(cachedBefore);
    expect(git(r.root, 'status', '--porcelain')).toBe(statusBefore);
    // No index of ours is left in the project or in the app's folder.
    expect(readdirSync(join(r.root, '.git')).filter((n) => /index/.test(n) && n !== 'index')).toEqual([]);
    expect(readdirSync(r.dir).filter((n) => n.endsWith('.index'))).toEqual([]);
  });

  it('a turn that changed nothing leaves no review and no copy; what the owner had changed is never called the bot\'s', async () => {
    const r = await rig();
    await write(r.root, 'a.txt', 'dirty before the bot\n');
    const copy = await begin(r, 's1');
    expect(existsSync(copy)).toBe(true);
    await end(r, 's1');
    expect(await r.service.list()).toEqual([]);
    expect(existsSync(copy)).toBe(false);
    expect(git(r.root, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    expect(git(r.root, 'for-each-ref', 'refs/waivebot')).toBe('');
    expect(r.changes.count).toBe(0);
  });

  it('links installed packages from the real folder only when git ignores them, and never lists them', async () => {
    const r = await rig({ files: { 'a.txt': 'x\n', '.gitignore': 'node_modules/\n', 'venv/tracked.txt': 'part of the project\n' } });
    await write(r.root, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    await write(r.root, '.venv/bin/python', 'not ignored, not tracked\n');
    const copy = await begin(r, 's1');
    expect(lstatSync(join(copy, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(text(copy, 'node_modules/pkg/index.js')).toBe('module.exports = 1;\n');
    // Tracked: it came with the seed as ordinary files. Not ignored: it came with the seed too.
    expect(lstatSync(join(copy, 'venv')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(copy, '.venv')).isSymbolicLink()).toBe(false);
    await write(copy, 'a.txt', 'y\n');
    await end(r, 's1');
    expect(paths(await detail(r, 's1'))).toEqual(['a.txt']);
    // Removing the copy removes the link, not what it points at.
    await r.service.discard('s1');
    expect(existsSync(copy)).toBe(false);
    expect(text(r.root, 'node_modules/pkg/index.js')).toBe('module.exports = 1;\n');
  });

  it('clears away copies a stopped app left behind, once per folder, and never a review that waits', async () => {
    const r = await rig({ staleMs: 60_000 });
    // A review that waits, however old.
    const waiting = await begin(r, 'waiting');
    await write(waiting, 'a.txt', 'bot\n');
    await end(r, 'waiting');
    // A leftover with no record at all, and one that is still young.
    const base = join(r.root, '.git', 'waivebot-worktrees');
    git(r.root, 'worktree', 'add', '-q', '--detach', join(base, 'leftover'), 'HEAD');
    git(r.root, 'worktree', 'add', '-q', '--detach', join(base, 'young'), 'HEAD');
    const old = new Date(r.clock.now.getTime() - 3_600_000);
    await utimes(join(base, 'leftover'), old, old);
    await utimes(join(base, 'young'), r.clock.now, r.clock.now);
    r.clock.now = new Date(r.clock.now.getTime() + 30_000);

    // A new run of the app: the first copy it makes in this folder sweeps.
    const service = r.restart({ staleMs: 60_000 });
    await begin(r, 'fresh', service);
    expect(existsSync(join(base, 'leftover'))).toBe(false);
    expect(existsSync(join(base, 'young'))).toBe(true);
    expect(existsSync(waiting)).toBe(true);
    expect(git(r.root, 'worktree', 'list')).not.toContain('leftover');
    // Once per folder: a leftover that turns up later is not looked for again by this run.
    git(r.root, 'worktree', 'add', '-q', '--detach', join(base, 'later'), 'HEAD');
    await utimes(join(base, 'later'), old, old);
    await begin(r, 'another', service);
    expect(existsSync(join(base, 'later'))).toBe(true);
  });

  it('does not consult the copy\'s own .git file, which the bot can rewrite', async () => {
    const r = await rig();
    const copy = await begin(r, 's1');
    // The bot points the copy at git data of its own, with a filter that runs a program.
    const hostile = join(r.base, 'hostile.git');
    git(r.base, 'init', '-q', '--bare', hostile);
    const marker = join(r.base, 'pwned');
    git(hostile, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    await writeFile(join(copy, '.git'), `gitdir: ${hostile}\n`);
    await write(copy, '.gitattributes', '* filter=evil\n');
    await write(copy, 'a.txt', 'changed\n');
    await end(r, 's1');
    expect(existsSync(marker)).toBe(false);
    expect(paths(await detail(r, 's1'))).toEqual(['.gitattributes', 'a.txt']);
  });
});

describe.runIf(hasGit)('review worktrees: what a turn changed', () => {
  it('lists added, changed and deleted files against what the bot was handed, with a diff for each', async () => {
    const r = await rig({ files: { 'a.txt': 'one\ntwo\nthree\n', 'old.txt': 'remove me\n', 'keep.txt': 'same\n' } });
    await write(r.root, 'keep.txt', 'the owner changed this before the bot started\n');
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'one\n2\nthree\nfour\n');
    await write(copy, 'docs/new file.md', '# New\n');
    await unlink(join(copy, 'old.txt'));
    await end(r, 's1');

    const list = await r.service.list();
    expect(list).toEqual([expect.objectContaining({ id: 's1', botId: r.bot.id, botName: r.bot.name, sessionId: 's1', title: 'Tidy the price list', files: 3, pending: 3 })]);
    const d = await detail(r, 's1');
    expect(d.folder).toBe(r.root);
    expect(d.fileList.map((f) => [f.path, f.change, f.additions, f.deletions, f.state, f.binary])).toEqual([
      ['a.txt', 'modified', 2, 1, 'pending', false],
      ['docs/new file.md', 'added', 1, 0, 'pending', false],
      ['old.txt', 'deleted', 0, 1, 'pending', false],
    ]);
    expect(d.fileList[0]?.diff).toContain('-two\n+2\n');
    // keep.txt differs from the last commit, but not from what the bot was given.
    expect(paths(d)).not.toContain('keep.txt');
    // Nothing has touched the folder.
    expect(text(r.root, 'a.txt')).toBe('one\ntwo\nthree\n');
    expect(existsSync(join(r.root, 'docs'))).toBe(false);
    expect(r.changes.count).toBe(1);
    expect(r.audits.some((a) => a.action === 'review.waiting' && a.resource === 's1')).toBe(true);
    // Internal bookkeeping stays inside.
    expect(Object.keys(d.fileList[0] ?? {}).sort()).toEqual(['additions', 'binary', 'change', 'deletions', 'diff', 'diffTruncated', 'path', 'state']);
  });

  it('leaves out what a program generated: ignored files, and compiled files even where nothing ignores them', async () => {
    const r = await rig({ files: { 'app.py': 'print(1)\n', '.gitignore': '*.log\n' } });
    const copy = await begin(r, 's1');
    await write(copy, '__pycache__/app.cpython-312.pyc', new Uint8Array([0, 1, 2, 3]));
    await write(copy, 'pkg/mod.pyc', new Uint8Array([9, 9]));
    await write(copy, 'run.log', 'ignored by the project\n');
    await write(copy, '.DS_Store', 'x');
    await write(copy, 'app.py', 'print(2)\n');
    await end(r, 's1');
    expect(paths(await detail(r, 's1'))).toEqual(['app.py']);

    // Only artefacts: there is nothing to review at all.
    const copy2 = await begin(r, 's2');
    await write(copy2, '__pycache__/app.cpython-312.pyc', new Uint8Array([0, 1]));
    await end(r, 's2');
    expect(await r.service.read('s2')).toBeNull();
    expect(existsSync(copy2)).toBe(false);
  });

  it('marks a binary file and an oversized diff; both can still be accepted whole, byte for byte', async () => {
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const r = await rig({ files: { 'a.txt': 'x\n', 'menu.txt': latin } });
    const copy = await begin(r, 's1');
    const binary = Buffer.from([0, 1, 2, 255, 254, 0, 7]);
    await write(copy, 'logo.bin', binary);
    const big = `${'a line of a long file\n'.repeat(12_000)}`;
    await write(copy, 'big.txt', big);
    // A file in an old code page: not valid UTF-8, so it must never pass through text.
    const latin2 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x74, 0x68, 0xe9, 0x0a]);
    await write(copy, 'menu.txt', latin2);
    await end(r, 's1');
    const d = await detail(r, 's1');
    const file = (p: string) => d.fileList.find((f) => f.path === p);
    expect(file('logo.bin')).toMatchObject({ binary: true, diff: '', diffTruncated: false, additions: 0 });
    expect(file('big.txt')).toMatchObject({ binary: false, diffTruncated: true, additions: 12_000 });
    expect(file('big.txt')?.diff.length).toBeLessThanOrEqual(200_000);

    const report = await r.service.decide('s1', d.fileList.map((f) => ({ path: f.path, accept: true })));
    expect(report.applied.sort()).toEqual(['big.txt', 'logo.bin', 'menu.txt']);
    expect(readFileSync(join(r.root, 'logo.bin')).equals(binary)).toBe(true);
    expect(text(r.root, 'big.txt')).toBe(big);
    expect(readFileSync(join(r.root, 'menu.txt')).equals(latin2)).toBe(true);
  });

  it.skipIf(NO_SYMLINKS)('lists a link the bot made, and never brings it over', async () => {
    const r = await rig();
    const copy = await begin(r, 's1');
    await symlink('/etc', join(copy, 'shortcut'));
    await write(copy, 'a.txt', 'changed\n');
    await end(r, 's1');
    const d = await detail(r, 's1');
    expect(d.fileList.find((f) => f.path === 'shortcut')).toMatchObject({ state: 'skipped', skipReason: REVIEW_TEXTS.link, diff: '' });
    const report = await r.service.decide('s1', d.fileList.map((f) => ({ path: f.path, accept: true })));
    expect(report.applied).toEqual(['a.txt']);
    expect(report.skipped).toEqual([{ path: 'shortcut', reason: REVIEW_TEXTS.link }]);
    expect(existsSync(join(r.root, 'shortcut'))).toBe(false);
    // The review stays until the owner says no to it.
    expect((await detail(r, 's1')).pending).toBe(1);
    await r.service.decide('s1', [{ path: 'shortcut', accept: false }]);
    expect(await r.service.read('s1')).toBeNull();
  });

  it.skipIf(NO_SYMLINKS)('a file replaced by a link, or a link by a file, is listed as something a review cannot bring over, and the rest of the review stays readable (P-380)', async () => {
    const r = await rig({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
    await symlink('b.txt', join(r.root, 'pointer'));
    git(r.root, 'add', '-A');
    git(r.root, 'commit', '-q', '-m', 'with a link');
    const copy = await begin(r, 's1');
    await write(copy, 'b.txt', 'b, improved\n');
    // A tracked file becomes a link, and a tracked link becomes a file: one line each in git's list, two pieces each in its patch.
    await unlink(join(copy, 'a.txt'));
    await symlink('/etc/hostname', join(copy, 'a.txt'));
    await unlink(join(copy, 'pointer'));
    await write(copy, 'pointer', 'now a file\n');
    await end(r, 's1');
    const d = await detail(r, 's1');
    expect(d.fileList.map((f) => [f.path, f.state, f.change])).toEqual([['a.txt', 'skipped', 'modified'], ['b.txt', 'pending', 'modified'], ['pointer', 'skipped', 'modified']]);
    expect(d.fileList[0]).toMatchObject({ skipReason: REVIEW_TEXTS.link, diff: '' });
    expect(d.fileList[2]).toMatchObject({ skipReason: REVIEW_TEXTS.link, diff: '' });
    expect(d.fileList[1]?.diff).toContain('+b, improved');
    const report = await r.service.decide('s1', d.fileList.map((f) => ({ path: f.path, accept: true })));
    expect(report.applied).toEqual(['b.txt']);
    expect(report.skipped).toEqual([{ path: 'a.txt', reason: REVIEW_TEXTS.link }, { path: 'pointer', reason: REVIEW_TEXTS.link }]);
    expect(text(r.root, 'b.txt')).toBe('b, improved\n');
    // The owner's own file and link are as they were.
    expect(lstatSync(join(r.root, 'a.txt')).isFile()).toBe(true);
    expect(lstatSync(join(r.root, 'pointer')).isSymbolicLink()).toBe(true);
    await r.service.decide('s1', [{ path: 'a.txt', accept: false }, { path: 'pointer', accept: false }]);
    expect(await r.service.read('s1')).toBeNull();
  });

  it('matches the list to the patch: one piece per file, two for a change of kind, and no match when the counts cannot agree', () => {
    const pieces = [{ offset: 0, length: 10 }, { offset: 10, length: 5 }, { offset: 15, length: 7 }, { offset: 22, length: 3 }];
    expect(groupPieces([{ status: 'M' }, { status: 'T' }, { status: 'A' }], pieces)).toEqual([{ offset: 0, length: 10 }, { offset: 10, length: 12 }, { offset: 22, length: 3 }]);
    expect(groupPieces([{ status: 'M' }, { status: 'A' }, { status: 'D' }, { status: 'M' }], pieces)).toEqual(pieces);
    // A change of kind that came as one piece is taken as it is.
    expect(groupPieces([{ status: 'T' }, { status: 'M' }], pieces.slice(0, 2))).toEqual(pieces.slice(0, 2));
    expect(groupPieces([{ status: 'M' }, { status: 'M' }], pieces)).toBeNull();
    expect(groupPieces([{ status: 'M' }, { status: 'M' }, { status: 'M' }, { status: 'M' }, { status: 'M' }], pieces)).toBeNull();
    expect(groupPieces([], [])).toEqual([]);
  });

  it('a list and a patch that do not match still give a review: every file is named as unreadable and can only be rejected', async () => {
    // A git that leaves a piece out of the patch it writes.
    const wrap = (inner: GitRunner): GitRunner => ({
      ...inner,
      run: async (args, options) => {
        const result = await inner.run(args, options);
        const out = args.find((arg) => arg.startsWith('--output='));
        if (args[0] === 'diff-tree' && out !== undefined && result.exitCode === 0) {
          const whole = await readFile(out.slice('--output='.length), 'utf8');
          const second = whole.indexOf('\ndiff --git ', 1);
          if (second > 0) await writeFile(out.slice('--output='.length), whole.slice(0, second + 1));
        }
        return result;
      },
    });
    const r = await rig({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' }, wrap });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'a2\n');
    await write(copy, 'b.txt', 'b2\n');
    await end(r, 's1');
    const d = await detail(r, 's1');
    expect(d.fileList.map((f) => [f.path, f.state, f.skipReason])).toEqual([['a.txt', 'skipped', REVIEW_TEXTS.unreadable], ['b.txt', 'skipped', REVIEW_TEXTS.unreadable]]);
    expect((await r.service.list()).map((s) => s.id)).toEqual(['s1']);
    const report = await r.service.decide('s1', [{ path: 'a.txt', accept: true }, { path: 'b.txt', accept: true }]);
    expect(report.applied).toEqual([]);
    expect(report.skipped.map((s) => s.reason)).toEqual([REVIEW_TEXTS.unreadable, REVIEW_TEXTS.unreadable]);
    expect(text(r.root, 'a.txt')).toBe('a\n');
    // The copy is not a leftover while its review waits.
    expect(existsSync(copy)).toBe(true);
  });

  it('a file that has landed can be changed and landed again while the review is still open (P-380)', async () => {
    const r = await rig({ files: { 'a.txt': 'a1\n', 'b.txt': 'b1\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'a2\n');
    await write(copy, 'b.txt', 'b2\n');
    await end(r, 's1');
    expect((await r.service.decide('s1', [{ path: 'a.txt', accept: true }])).applied).toEqual(['a.txt']);
    expect((await detail(r, 's1')).fileList.map((f) => [f.path, f.state])).toEqual([['a.txt', 'applied'], ['b.txt', 'pending']]);
    // The owner goes on working in the file that landed.
    await write(r.root, 'a.txt', 'a2\nand a line of the owner\'s\n');
    // The same conversation, the same copy: the bot changes the file again.
    expect(await begin(r, 's1')).toBe(copy);
    // It starts from what is in the folder now, not from what it was first handed.
    expect(text(copy, 'a.txt')).toBe('a2\nand a line of the owner\'s\n');
    expect(text(copy, 'b.txt')).toBe('b2\n');
    await write(copy, 'a.txt', 'a3\nand a line of the owner\'s\n');
    await end(r, 's1');
    const d = await detail(r, 's1');
    expect(d.fileList.map((f) => [f.path, f.state])).toEqual([['a.txt', 'pending'], ['b.txt', 'pending']]);
    // Measured from the folder: one line changed, the owner's line untouched.
    expect(d.fileList[0]).toMatchObject({ additions: 1, deletions: 1 });
    const report = await r.service.decide('s1', [{ path: 'a.txt', accept: true }, { path: 'b.txt', accept: true }]);
    expect(report).toMatchObject({ applied: ['a.txt', 'b.txt'], skipped: [] });
    expect(text(r.root, 'a.txt')).toBe('a3\nand a line of the owner\'s\n');
    expect(text(r.root, 'b.txt')).toBe('b2\n');
    expect(await r.service.read('s1')).toBeNull();
  });

  it('a landed file the bot does not touch again leaves the review at the next turn; a landed new file and a landed deletion are followed too', async () => {
    const r = await rig({ files: { 'a.txt': 'a1\n', 'gone.txt': 'x\n', 'keep.txt': 'k\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'a2\n');
    await write(copy, 'new/made.txt', 'made\n');
    await unlink(join(copy, 'gone.txt'));
    await write(copy, 'keep.txt', 'k2\n');
    await end(r, 's1');
    expect((await r.service.decide('s1', [{ path: 'a.txt', accept: true }, { path: 'new/made.txt', accept: true }, { path: 'gone.txt', accept: true }])).applied).toEqual(['a.txt', 'new/made.txt', 'gone.txt']);
    // Afterwards the owner removes the new file again and brings the deleted one back.
    await rm(join(r.root, 'new'), { recursive: true });
    await write(r.root, 'gone.txt', 'back\n');
    await begin(r, 's1');
    expect(existsSync(join(copy, 'new/made.txt'))).toBe(false);
    expect(text(copy, 'gone.txt')).toBe('back\n');
    await end(r, 's1');
    expect((await detail(r, 's1')).fileList.map((f) => [f.path, f.state])).toEqual([['keep.txt', 'pending']]);
    expect(r.audits.some((entry) => entry.action === 'review.copy-updated')).toBe(true);
  });

  it('after a change no longer fitted, the bot starts from the owner\'s version of that file and its next change lands (P-380)', async () => {
    const r = await rig({ files: { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'b\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'one\nTWO\nthree\n');
    await write(copy, 'b.txt', 'b2\n');
    await end(r, 's1');
    await write(r.root, 'a.txt', 'rewritten by the owner\n');
    const first = await r.service.decide('s1', [{ path: 'a.txt', accept: true }]);
    expect(first.applied).toEqual([]);
    expect(first.skipped[0]?.reason).toMatch(/patch failed|does not apply/);
    // The bot's version stays readable in the review until it works again.
    expect((await detail(r, 's1')).fileList[0]).toMatchObject({ path: 'a.txt', state: 'skipped' });
    expect(text(copy, 'a.txt')).toBe('one\nTWO\nthree\n');
    // "Please make that change again."
    await begin(r, 's1');
    expect(text(copy, 'a.txt')).toBe('rewritten by the owner\n');
    await write(copy, 'a.txt', 'rewritten by the owner\nand TWO\n');
    await end(r, 's1');
    const second = await r.service.decide('s1', [{ path: 'a.txt', accept: true }, { path: 'b.txt', accept: false }]);
    expect(second).toMatchObject({ applied: ['a.txt'], skipped: [], rejected: ['b.txt'] });
    expect(text(r.root, 'a.txt')).toBe('rewritten by the owner\nand TWO\n');
  });

  it('a new file that was only in the way of the owner\'s own is not reset: once theirs is moved, the same change fits', async () => {
    const r = await rig({ files: { 'a.txt': 'a\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'report.txt', 'from the bot\n');
    await write(copy, 'a.txt', 'a2\n');
    await end(r, 's1');
    await write(r.root, 'report.txt', 'the owner\'s own\n');
    expect((await r.service.decide('s1', [{ path: 'report.txt', accept: true }])).skipped[0]?.reason).toMatch(/already exists/);
    await begin(r, 's1');
    expect(text(copy, 'report.txt')).toBe('from the bot\n');
    await end(r, 's1');
    await unlink(join(r.root, 'report.txt'));
    expect((await r.service.decide('s1', [{ path: 'report.txt', accept: true }])).applied).toEqual(['report.txt']);
  });

  it('changes undone in the copy outside a turn are no longer offered, and are never written (the chat\'s Undo)', async () => {
    const r = await rig({ files: { 'prices.txt': 'Lamp: 48.00\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'prices.txt', 'Lamp: 44.50\n');
    await write(copy, 'summary.md', 'made by the bot\n');
    await end(r, 's1');
    const shown = await detail(r, 's1');
    expect(paths(shown)).toEqual(['prices.txt', 'summary.md']);
    // The owner presses Undo in the chat: the copy is put back, with no turn running.
    await write(copy, 'prices.txt', 'Lamp: 48.00\n');
    await unlink(join(copy, 'summary.md'));
    // Even if nothing told the service: applying reads the copy again and writes nothing that is not there.
    const report = await r.service.decide('s1', shown.fileList.map((f) => ({ path: f.path, accept: true })));
    expect(report.applied).toEqual([]);
    expect(report.skipped).toEqual([{ path: 'prices.txt', reason: REVIEW_TEXTS.noLongerThere }, { path: 'summary.md', reason: REVIEW_TEXTS.noLongerThere }]);
    expect(text(r.root, 'prices.txt')).toBe('Lamp: 48.00\n');
    expect(existsSync(join(r.root, 'summary.md'))).toBe(false);
    expect(await r.service.list()).toEqual([]);

    // And when the service is told (what the Undo button does), the list is right at once.
    const again = await begin(r, 's2');
    await write(again, 'prices.txt', 'Lamp: 44.50\n');
    await write(again, 'summary.md', 'made by the bot\n');
    await end(r, 's2');
    await unlink(join(again, 'summary.md'));
    const before = r.changes.count;
    await r.service.recheck();
    expect(paths(await detail(r, 's2'))).toEqual(['prices.txt']);
    expect(r.changes.count).toBeGreaterThan(before);
    await write(again, 'prices.txt', 'Lamp: 48.00\n');
    await r.service.recheck();
    expect(await r.service.read('s2')).toBeNull();
    expect(existsSync(again)).toBe(false);
  });

  it('a file whose line endings alone changed after the review was shown is still the file the owner looked at', async () => {
    const r = await rig({ files: { 'a.txt': 'one\ntwo\n', 'b.txt': 'b\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'one\nTWO\nthree\n');
    await write(copy, 'b.txt', 'b2\n');
    await end(r, 's1');
    const shown = await detail(r, 's1');
    // An editor on Windows, or a sync client, saves the bot's version again with Windows line endings: not a word differs.
    await write(copy, 'a.txt', 'one\r\nTWO\r\nthree\r\n');
    const report = await r.service.decide('s1', shown.fileList.map((f) => ({ path: f.path, accept: true })));
    expect(report.skipped).toEqual([]);
    expect(report.applied.sort()).toEqual(['a.txt', 'b.txt']);
    expect(text(r.root, 'a.txt').replace(/\r\n/g, '\n')).toBe('one\nTWO\nthree\n');
  });

  it('a file that changed in the copy after the review was shown is not written until the owner has looked again', async () => {
    const r = await rig({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'a2\n');
    await write(copy, 'b.txt', 'b2\n');
    await end(r, 's1');
    const shown = await detail(r, 's1');
    // Something the bot left running writes once more.
    await write(copy, 'a.txt', 'not what the owner saw\n');
    const report = await r.service.decide('s1', shown.fileList.map((f) => ({ path: f.path, accept: true })));
    expect(report.applied).toEqual(['b.txt']);
    expect(report.skipped).toEqual([{ path: 'a.txt', reason: REVIEW_TEXTS.changedSince }]);
    expect(text(r.root, 'a.txt')).toBe('a\n');
    const d = await detail(r, 's1');
    expect(d.fileList.find((f) => f.path === 'a.txt')).toMatchObject({ state: 'pending' });
    expect(d.fileList.find((f) => f.path === 'a.txt')?.diff).toContain('+not what the owner saw');
    expect((await r.service.decide('s1', [{ path: 'a.txt', accept: true }])).applied).toEqual(['a.txt']);
  });

  it('says where a conversation\'s copy is while it has one, and nothing for any other conversation', async () => {
    const r = await rig();
    expect(await r.service.copyFor('s1')).toBeNull();
    const copy = await begin(r, 's1');
    expect(await r.service.copyFor('s1')).toEqual({ botId: r.bot.id, path: copy });
    expect(await r.service.copyFor('s2')).toBeNull();
    await end(r, 's1');
    // Nothing was changed, so the copy went with the turn.
    expect(await r.service.copyFor('s1')).toBeNull();
  });

  it('a later turn keeps the owner\'s answer for a file the bot did not touch again, and asks again for one it did', async () => {
    const r = await rig({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'a2\n');
    await write(copy, 'b.txt', 'b2\n');
    await end(r, 's1');
    await r.service.decide('s1', [{ path: 'a.txt', accept: false }, { path: 'b.txt', accept: false }]);
    // Both answered, so the review closed; start over to have one that stays open.
    const again = await begin(r, 's1');
    await write(again, 'a.txt', 'a3\n');
    await write(again, 'b.txt', 'b3\n');
    await end(r, 's1');
    await r.service.decide('s1', [{ path: 'a.txt', accept: false }]);
    expect((await detail(r, 's1')).fileList.map((f) => f.state)).toEqual(['rejected', 'pending']);
    expect(await begin(r, 's1')).toBe(again);
    await write(again, 'b.txt', 'b4\n');
    await end(r, 's1');
    expect((await detail(r, 's1')).fileList.map((f) => [f.path, f.state])).toEqual([['a.txt', 'rejected'], ['b.txt', 'pending']]);
    await begin(r, 's1');
    await write(again, 'a.txt', 'a5\n');
    await end(r, 's1');
    expect((await detail(r, 's1')).fileList.map((f) => [f.path, f.state])).toEqual([['a.txt', 'pending'], ['b.txt', 'pending']]);
  });

  it('a project whose settings turn hostile after the copy was made is not read and not applied', async () => {
    const r = await rig();
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'first\n');
    await end(r, 's1');
    const marker = join(r.base, 'pwned');
    git(r.root, 'config', '--local', 'filter.evil.clean', `touch ${marker}; cat`);
    await write(copy, '.gitattributes', '* filter=evil\n');
    await begin(r, 's1').catch(() => undefined);
    await end(r, 's1');
    // The review still shows what it showed; the new change was not read.
    expect(paths(await detail(r, 's1'))).toEqual(['a.txt']);
    const report = await r.service.decide('s1', [{ path: 'a.txt', accept: true }]);
    expect(report.applied).toEqual([]);
    expect(report.skipped[0]?.reason).toContain('filter.evil.clean');
    expect(text(r.root, 'a.txt')).toBe('one\ntwo\nthree\n');
    expect(existsSync(marker)).toBe(false);
  });
});

describe.runIf(hasGit)('review worktrees: landing', () => {
  it('applies accepted files to the folder, leaves rejected ones, keeps the staged index, and can be undone', async () => {
    const r = await rig({ files: { 'a.txt': 'one\ntwo\n', 'b.txt': 'b\n', 'old.txt': 'x\n', 'staged.txt': 's\n' } });
    await write(r.root, 'staged.txt', 'staged by the owner\n');
    git(r.root, 'add', 'staged.txt');
    const cached = git(r.root, 'diff', '--cached');
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'one\n2\n');
    await write(copy, 'b.txt', 'bot wants this\n');
    await write(copy, 'new/deep/c.txt', 'created\n');
    await unlink(join(copy, 'old.txt'));
    await end(r, 's1');

    const report = await r.service.decide('s1', [
      { path: 'a.txt', accept: true },
      { path: 'b.txt', accept: false },
      { path: 'new/deep/c.txt', accept: true },
      { path: 'old.txt', accept: true },
    ]);
    expect(report).toEqual({ applied: ['a.txt', 'new/deep/c.txt', 'old.txt'], skipped: [], rejected: ['b.txt'], undoTaskId: 'review:s1' });
    expect(text(r.root, 'a.txt')).toBe('one\n2\n');
    expect(text(r.root, 'b.txt')).toBe('b\n');
    expect(text(r.root, 'new/deep/c.txt')).toBe('created\n');
    expect(existsSync(join(r.root, 'old.txt'))).toBe(false);
    // Not --index: what the owner staged is exactly what is still staged.
    expect(git(r.root, 'diff', '--cached')).toBe(cached);
    // Every file has its answer: copy, record, patch and the kept seed are gone.
    expect(existsSync(copy)).toBe(false);
    expect(await r.service.list()).toEqual([]);
    expect(readdirSync(r.dir).filter((n) => n !== 'index.json')).toEqual([]);
    expect(git(r.root, 'for-each-ref', 'refs/waivebot')).toBe('');
    expect(git(r.root, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    expect(r.audits.at(-1)).toMatchObject({ action: 'review.decided', status: 'ok', resource: 's1' });

    // Undo, through the ordinary undo store.
    const undone = await r.revisions.undoTask('review:s1');
    expect(undone.failed).toEqual([]);
    expect(text(r.root, 'a.txt')).toBe('one\ntwo\n');
    expect(text(r.root, 'old.txt')).toBe('x\n');
    expect(existsSync(join(r.root, 'new/deep/c.txt'))).toBe(false);
  });

  it('when one file collides, the others land and the one that did not is named with git\'s reason (P-380)', async () => {
    const r = await rig({ files: { 'a.txt': 'one\n', 'b.txt': 'b1\nb2\nb3\n' } });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'one, improved\n');
    await write(copy, 'b.txt', 'b1\nB2\nb3\n');
    await write(copy, 'report.txt', 'from the bot\n');
    await end(r, 's1');
    // Meanwhile the owner made a file of the same name, and rewrote b.txt.
    await write(r.root, 'report.txt', 'the owner\'s own\n');
    await write(r.root, 'b.txt', 'completely different now\n');

    const report = await r.service.decide('s1', [{ path: 'a.txt', accept: true }, { path: 'b.txt', accept: true }, { path: 'report.txt', accept: true }]);
    expect(report.applied).toEqual(['a.txt']);
    expect(report.skipped.map((s) => s.path)).toEqual(['b.txt', 'report.txt']);
    expect(report.skipped[0]?.reason).toMatch(/patch failed|does not apply/);
    expect(report.skipped[1]?.reason).toMatch(/already exists/);
    for (const s of report.skipped) expect(s.reason).not.toContain('\n');
    expect(report.undoTaskId).toBe('review:s1');
    expect(text(r.root, 'a.txt')).toBe('one, improved\n');
    // Not --3way: the files that did not fit are byte for byte the owner's, with no conflict markers.
    expect(text(r.root, 'report.txt')).toBe('the owner\'s own\n');
    expect(text(r.root, 'b.txt')).toBe('completely different now\n');
    // The review stays open with the reason on each file, and the copy stays.
    const d = await detail(r, 's1');
    expect(d.fileList.map((f) => [f.path, f.state])).toEqual([['a.txt', 'applied'], ['b.txt', 'skipped'], ['report.txt', 'skipped']]);
    expect(d.fileList[2]?.skipReason).toMatch(/already exists/);
    expect(d.pending).toBe(2);
    expect(existsSync(copy)).toBe(true);
    expect(r.audits.at(-1)).toMatchObject({ action: 'review.decided', status: 'partial' });
    // The owner moves their file away and tries that one again.
    await unlink(join(r.root, 'report.txt'));
    const second = await r.service.decide('s1', [{ path: 'report.txt', accept: true }, { path: 'b.txt', accept: false }]);
    expect(second).toMatchObject({ applied: ['report.txt'], rejected: ['b.txt'], undoTaskId: 'review:s1' });
    expect(await r.service.read('s1')).toBeNull();
    expect(existsSync(copy)).toBe(false);
  });

  it('after a review is finished, a later turn gets a fresh copy of the folder as it is then, with its own undo', async () => {
    const r = await rig();
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'first round\n');
    await end(r, 's1');
    await r.service.decide('s1', [{ path: 'a.txt', accept: true }]);
    await write(r.root, 'owner.txt', 'added in between\n');

    const fresh = await begin(r, 's1');
    expect(text(fresh, 'a.txt')).toBe('first round\n');
    expect(text(fresh, 'owner.txt')).toBe('added in between\n');
    await write(fresh, 'a.txt', 'second round\n');
    await end(r, 's1');
    const report = await r.service.decide('s1', [{ path: 'a.txt', accept: true }]);
    expect(report.undoTaskId).toBe('review:s1.2');
    // Undoing the second landing takes back the second landing only.
    await r.revisions.undoTask('review:s1.2');
    expect(text(r.root, 'a.txt')).toBe('first round\n');
  });

  it.skipIf(NO_SYMLINKS)('refuses a path that leads out of the folder, by its spelling or through a link (X-39)', async () => {
    const r = await rig({ files: { 'a.txt': 'x\n' } });
    const outside = join(r.base, 'outside');
    await mkdir(outside);
    const copy = await begin(r, 's1');
    await write(copy, 'shared/x.txt', 'from the bot\n');
    await write(copy, 'a.txt', 'y\n');
    await end(r, 's1');
    // In the real folder, `shared` is a link to somewhere else.
    await symlink(outside, join(r.root, 'shared'));
    const report = await r.service.decide('s1', [{ path: 'shared/x.txt', accept: true }]);
    expect(report.applied).toEqual([]);
    expect(report.skipped).toEqual([{ path: 'shared/x.txt', reason: expect.stringContaining('outside the folder') }]);
    expect(readdirSync(outside)).toEqual([]);

    // A saved review that was tampered with to name a path above the folder.
    const file = join(r.dir, 's1.json');
    const saved = JSON.parse(await readFile(file, 'utf8')) as { files: { path: string }[] };
    const victim = saved.files.find((f) => f.path === 'a.txt');
    if (victim === undefined) throw new Error('fixture');
    victim.path = '../escaped.txt';
    await writeFile(file, JSON.stringify(saved));
    // Applying reads the copy again first; with a git that cannot (so the saved list is all there is), the path is still refused.
    const service = r.restart({ wrap: failingDiff });
    const second = await service.decide('s1', [{ path: '../escaped.txt', accept: true }]);
    expect(second.applied).toEqual([]);
    expect(second.skipped[0]?.reason).toContain('outside the folder');
    // And when the copy can be read again, the name that is not in it is simply not there.
    await writeFile(file, JSON.stringify(saved));
    const third = await r.restart().decide('s1', [{ path: '../escaped.txt', accept: true }]);
    expect(third).toMatchObject({ applied: [], skipped: [{ path: '../escaped.txt', reason: REVIEW_TEXTS.noLongerThere }] });
    expect(existsSync(join(r.base, 'escaped.txt'))).toBe(false);
    expect(text(r.root, 'a.txt')).toBe('x\n');
  });

  it('a patch that is no longer the one that was shown is not applied', async () => {
    const r = await rig();
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'shown to the owner\n');
    await end(r, 's1');
    const patch = join(r.dir, 's1.patch');
    await writeFile(patch, (await readFile(patch, 'utf8')).replace('shown to the owner', 'swapped afterwards!'));
    // With a git that cannot read the copy again, the saved patch is all there is, and it is not the one that was shown.
    const report = await r.restart({ wrap: failingDiff }).decide('s1', [{ path: 'a.txt', accept: true }]);
    expect(report).toMatchObject({ applied: [], skipped: [{ path: 'a.txt', reason: REVIEW_TEXTS.patchMismatch }] });
    expect(text(r.root, 'a.txt')).toBe('one\ntwo\nthree\n');
    // Ordinarily the copy is read again before anything lands, so what is written is what the copy holds.
    await writeFile(patch, (await readFile(patch, 'utf8')).replace('shown to the owner', 'swapped afterwards!'));
    expect((await r.restart().decide('s1', [{ path: 'a.txt', accept: true }])).applied).toEqual(['a.txt']);
    expect(text(r.root, 'a.txt')).toBe('shown to the owner\n');
  });

  it('two reviews landing in one folder go one after the other', async () => {
    let running = 0;
    let most = 0;
    const order: string[] = [];
    const wrap = (runner: GitRunner): GitRunner => ({
      gitPath: runner.gitPath,
      version: () => runner.version(),
      unsafeConfig: (cwd) => runner.unsafeConfig(cwd),
      run: async (args, o) => {
        if (args[0] !== 'apply') return runner.run(args, o);
        running++;
        most = Math.max(most, running);
        order.push('start');
        // Long enough that a second landing would overlap if nothing held it back.
        await new Promise((resolve) => setTimeout(resolve, 40));
        try {
          return await runner.run(args, o);
        } finally {
          order.push('end');
          running--;
        }
      },
    });
    const r = await rig({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' }, wrap });
    const one = await begin(r, 's1');
    await write(one, 'a.txt', 'from the first\n');
    await end(r, 's1');
    const two = await begin(r, 's2');
    await write(two, 'b.txt', 'from the second\n');
    await write(two, 'a.txt', 'the second also wants a.txt\n');
    await end(r, 's2');

    const [first, second] = await Promise.all([
      r.service.decide('s1', [{ path: 'a.txt', accept: true }]),
      r.service.decide('s2', [{ path: 'a.txt', accept: true }, { path: 'b.txt', accept: true }]),
    ]);
    expect(most).toBe(1);
    // The first landed whole; the second met the first's a.txt, landed its b.txt and named a.txt.
    expect(first.applied).toEqual(['a.txt']);
    expect(second.applied).toEqual(['b.txt']);
    expect(second.skipped.map((s) => s.path)).toEqual(['a.txt']);
    expect(text(r.root, 'a.txt')).toBe('from the first\n');
    // All of the first landing's git calls came before any of the second's.
    expect(order.slice(0, 4)).toEqual(['start', 'end', 'start', 'end']);
  });

  it('does not land while the bot is still working in that conversation, or for a folder that is no longer the bot\'s', async () => {
    const r = await rig();
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'v1\n');
    await end(r, 's1');
    await begin(r, 's1');
    expect(await r.service.decide('s1', [{ path: 'a.txt', accept: true }])).toEqual({ applied: [], skipped: [{ path: 'a.txt', reason: REVIEW_TEXTS.busy }], rejected: [] });
    await end(r, 's1');
    // The main process no longer knows the bot this review was made for.
    const saved = join(r.dir, 's1.json');
    await writeFile(saved, (await readFile(saved, 'utf8')).replace('"botId":"assistant"', '"botId":"removed-bot"'));
    const report = await r.restart().decide('s1', [{ path: 'a.txt', accept: true }]);
    expect(report.skipped).toEqual([{ path: 'a.txt', reason: REVIEW_TEXTS.folderChanged }]);
    expect(text(r.root, 'a.txt')).toBe('one\ntwo\nthree\n');
  });

  it('answers for a review that is gone or a file that is not in it without touching anything', async () => {
    const r = await rig();
    expect(await r.service.decide('nope', [{ path: 'a.txt', accept: true }, { path: 'b.txt', accept: false }])).toEqual({ applied: [], skipped: [{ path: 'a.txt', reason: REVIEW_TEXTS.gone }], rejected: [] });
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'v1\n');
    await end(r, 's1');
    const report = await r.service.decide('s1', [{ path: 'other.txt', accept: true }]);
    expect(report).toEqual({ applied: [], skipped: [{ path: 'other.txt', reason: REVIEW_TEXTS.notInReview }], rejected: [] });
    expect(existsSync(join(r.root, 'other.txt'))).toBe(false);
  });

  it('survives a restart of the app, and discard removes the copy and the record without touching the folder', async () => {
    const r = await rig();
    const copy = await begin(r, 's1');
    await write(copy, 'a.txt', 'kept across a restart\n');
    await end(r, 's1');
    const service = r.restart();
    expect((await service.list()).map((s) => s.id)).toEqual(['s1']);
    expect((await detail(r, 's1', service)).fileList[0]?.diff).toContain('+kept across a restart');
    const before = r.changes.count;
    await service.discard('s1');
    expect(await service.list()).toEqual([]);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(r.dir, 's1.json'))).toBe(false);
    expect(text(r.root, 'a.txt')).toBe('one\ntwo\nthree\n');
    expect(r.changes.count).toBe(before + 1);
    // Removing never throws, even when the copy is already gone or git's own record of it is.
    await service.discard('s1');
    const again = await begin(r, 's2', service);
    await rm(again, { recursive: true, force: true });
    await service.discard('s2');
    await expect(service.shutdown()).resolves.toBeUndefined();
    // The name can be used again afterwards: the stale entry was pruned.
    await begin(r, 's2', service);
    expect(existsSync(again)).toBe(true);
  });
});

describe('"changed after the review was shown", line endings aside', () => {
  const sha = (text: string): string => lineEndingFreeSha(Buffer.from(text));

  it('gives the same fingerprint for Windows and Unix line endings, and another for any other difference', () => {
    expect(sha('one\r\ntwo\r\n')).toBe(sha('one\ntwo\n'));
    expect(sha('one\r\ntwo\n')).toBe(sha('one\ntwo\n'));
    expect(sha('')).toBe(sha(''));
    expect(sha('one\ntwo\n')).toMatch(/^[0-9a-f]{64}$/);
    for (const other of ['one\ntwo', 'one\nTwo\n', 'one\n\ntwo\n', 'one\rtwo\n', 'one\n\rtwo\n', ' one\ntwo\n', 'one\ntwo\n\r']) {
      expect(sha(other), JSON.stringify(other)).not.toBe(sha('one\ntwo\n'));
    }
  });

  it('a file counts as changed unless its saved change is the same, or its words are known for both and equal', () => {
    expect(changedSinceShown({ sha: 'p1', textSha: 't1' }, { sha: 'p1', textSha: 't1' })).toBe(false);
    expect(changedSinceShown({ sha: 'p1' }, { sha: 'p1' })).toBe(false);
    // Another saved change, the same words: only the line endings moved.
    expect(changedSinceShown({ sha: 'p1', textSha: 't1' }, { sha: 'p2', textSha: 't1' })).toBe(false);
    expect(changedSinceShown({ sha: 'p1', textSha: 't1' }, { sha: 'p2', textSha: 't2' })).toBe(true);
    // Not known for one of them (a binary file, a deleted one, a record from an earlier version): any difference counts.
    expect(changedSinceShown({ sha: 'p1' }, { sha: 'p2', textSha: 't1' })).toBe(true);
    expect(changedSinceShown({ sha: 'p1', textSha: 't1' }, { sha: 'p2' })).toBe(true);
    expect(changedSinceShown({ sha: 'p1' }, { sha: 'p2' })).toBe(true);
    expect(changedSinceShown({ sha: 'p1', textSha: 't1' }, undefined)).toBe(true);
  });
});
