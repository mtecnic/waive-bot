/**
 * S3: a bot's rules moved onto a review worktree. The main process works
 * out the folder from an id and checks it; the tests then hold the result
 * against the real path resolver the file tools use.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commandGrants } from '../../src/agent-host/sandbox/runner';
import { reviewCopyGrants } from '../../src/agent-host/sandbox/winContainer';
import { createWorkspaceAccess } from '../../src/agent-host/workspace/paths';
import type { PolicyEnv } from '../../src/main/policy/protectedPaths';
import { forWorktree, resolveSandboxPolicy } from '../../src/main/policy/sandboxPolicy';
import { defaultBot } from '../../src/shared/bots';
import { WORKTREE_DIRNAME, WorktreeId } from '../../src/shared/review';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { SandboxPolicy as SandboxPolicySchema } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { NO_SYMLINKS } from '../fixtures/platform';

describe('forWorktree', () => {
  let base: string;
  let env: PolicyEnv;
  let root: string;
  let extra: string;
  let policy: SandboxPolicy;
  const worktree = (id: string): string => join(root, '.git', WORKTREE_DIRNAME, id);

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-worktree-policy-')));
    env = { platform: process.platform, homeDir: join(base, 'home'), documentsDir: join(base, 'home', 'Documents'), userDataDir: join(base, 'home', '.config', 'waivebot'), tempDir: join(base, 'tmp'), env: {} };
    root = join(base, 'projects', 'shop');
    extra = join(base, 'projects', 'shared');
    await mkdir(join(root, '.git', WORKTREE_DIRNAME, 'review-1'), { recursive: true });
    await mkdir(extra, { recursive: true });
    await mkdir(env.userDataDir, { recursive: true });
    await writeFile(join(root, 'README.md'), 'real');
    const settings = Settings.parse({ bots: [{ ...defaultBot(), workspaceRoot: root, extraFolders: [{ path: extra, write: true }], review: 'worktree' }] });
    const resolved = resolveSandboxPolicy(settings, 'assistant', env);
    if (resolved === null) throw new Error('fixture: no policy');
    policy = resolved;
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('moves the workspace to the copy under the folder\'s own .git, and keeps everything else of the rules', () => {
    const moved = forWorktree(policy, 'review-1', env);
    expect(moved).not.toBeNull();
    expect(SandboxPolicySchema.safeParse(moved).success).toBe(true);
    expect(moved?.workspaceRoot).toBe(worktree('review-1'));
    expect(moved).toMatchObject({ botId: 'assistant', deniedPaths: policy.deniedPaths, readOnlyPaths: policy.readOnlyPaths, scratchDir: policy.scratchDir, stateDir: policy.stateDir, network: policy.network, preset: policy.preset });
  });

  it('makes the real folder and every extra writable folder readable only', () => {
    expect(policy.writablePaths).toEqual([extra]);
    const moved = forWorktree(policy, 'review-1', env);
    expect(moved?.writablePaths).toEqual([]);
    expect(moved?.readablePaths).toEqual(expect.arrayContaining([root, extra]));
  });

  // The Windows container's clean-up knows a review copy's container by these folders (`surplusContainers`).
  it('gives a command in the copy the folders that the clean-up of access rights expects', async () => {
    const moved = forWorktree(policy, 'review-1', env);
    const [own, copy] = [await commandGrants(policy), moved === null ? null : await commandGrants(moved)];
    if (copy === null) throw new Error('no folders');
    const expected = reviewCopyGrants(own, worktree('review-1'));
    expect(copy.workspaceRoot).toBe(expected.workspaceRoot);
    expect(copy.writablePaths).toEqual(expected.writablePaths);
    expect(new Set(copy.readablePaths)).toEqual(new Set(expected.readablePaths));
  });

  it('says what commands may use while the bot’s folder is not there yet: its rights in the one before are taken off by this', async () => {
    const later = join(root, 'not', 'made', 'yet');
    expect(await commandGrants({ ...policy, workspaceRoot: later })).toMatchObject({ workspaceRoot: later, writablePaths: [extra] });
  });

  it('as the file tools see it: writes land in the copy, and the real folder can be read but not changed', async () => {
    const moved = forWorktree(policy, 'review-1', env);
    if (moved === null) throw new Error('no policy');
    const access = createWorkspaceAccess(moved);
    // A relative path is inside the copy.
    expect(await access.resolve('src/new.ts', 'write')).toMatchObject({ ok: true, abs: join(worktree('review-1'), 'src', 'new.ts'), insideWorkspace: true });
    // The owner's own file: read, yes; write or delete, no.
    expect(await access.resolve(join(root, 'README.md'), 'read')).toMatchObject({ ok: true });
    expect(await access.resolve(join(root, 'README.md'), 'write')).toMatchObject({ ok: false });
    expect(await access.resolve(join(root, 'README.md'), 'delete')).toMatchObject({ ok: false });
    expect(await access.resolve(join(root, 'brand-new.txt'), 'write')).toMatchObject({ ok: false });
    // What used to be writable beside it.
    expect(await access.resolve(join(extra, 'notes.txt'), 'read')).toMatchObject({ ok: true });
    expect(await access.resolve(join(extra, 'notes.txt'), 'write')).toMatchObject({ ok: false });
    // Climbing out of the copy with `..` ends in the real folder, which is not writable.
    expect(await access.resolve('../../../escape.txt', 'write')).toMatchObject({ ok: false });
    // Another review's copy is not this turn's to write.
    await mkdir(worktree('review-2'), { recursive: true });
    expect(await access.resolve(join(worktree('review-2'), 'x.txt'), 'write')).toMatchObject({ ok: false });
  });

  it('refuses an id that is not one plain segment: dots, slashes, upper case, empty, too long', () => {
    for (const id of ['..', '.', 'a.b', 'review.1', '../review-1', 'review-1/..', 'a/b', 'a\\b', 'Review-1', '', ' review-1', 'review-1 ', 'x'.repeat(49), 'review_1', 'review-1\n']) {
      expect(WorktreeId.safeParse(id).success, JSON.stringify(id)).toBe(false);
      expect(forWorktree(policy, id, env), JSON.stringify(id)).toBeNull();
    }
    expect(WorktreeId.safeParse('review-1').success).toBe(true);
    expect(WorktreeId.safeParse('x'.repeat(48)).success).toBe(true);
  });

  it('refuses a copy that does not exist, and one whose name is a file', async () => {
    expect(forWorktree(policy, 'never-made', env)).toBeNull();
    await writeFile(worktree('a-file'), 'not a folder');
    expect(forWorktree(policy, 'a-file', env)).toBeNull();
  });

  it.skipIf(NO_SYMLINKS)('refuses an id that is a link, wherever it points: outside, at the real folder, or at another copy', async () => {
    const outside = join(base, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await symlink(outside, worktree('linked-out'));
    await symlink(root, worktree('linked-root'));
    await symlink(worktree('review-1'), worktree('linked-sibling'));
    for (const id of ['linked-out', 'linked-root', 'linked-sibling']) expect(forWorktree(policy, id, env), id).toBeNull();
  });

  it.skipIf(NO_SYMLINKS)('refuses when the holding folder itself is a link out of the bot\'s folder', async () => {
    const other = join(base, 'projects', 'other');
    const outside = join(base, 'elsewhere');
    await mkdir(join(other, '.git'), { recursive: true });
    await mkdir(join(outside, 'review-1'), { recursive: true });
    // `.git/waivebot-worktrees` is a link to a folder that does hold a `review-1`.
    await symlink(outside, join(other, '.git', WORKTREE_DIRNAME));
    const settings = Settings.parse({ bots: [{ ...defaultBot(), workspaceRoot: other }] });
    const theirs = resolveSandboxPolicy(settings, 'assistant', env);
    if (theirs === null) throw new Error('fixture: no policy');
    expect(forWorktree(theirs, 'review-1', env)).toBeNull();
  });

  it('refuses a policy of another system: its folders cannot be looked at here', () => {
    const foreign: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32';
    expect(forWorktree(policy, 'review-1', { ...env, platform: foreign })).toBeNull();
  });
});
