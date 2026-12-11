/**
 * Real git repositories in temporary folders, and a review service wired to
 * them the way the host wires it: the real git runner with its hardening,
 * the main process's own `forWorktree` for the rules, and the real undo
 * store. Nothing here is a stand-in for git.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGitRunner, findProgram } from '../../src/agent-host/sandbox/hostProgram';
import type { GitRunner } from '../../src/agent-host/sandbox/hostProgram';
import { createRevisionStore } from '../../src/agent-host/workspace/revisions';
import type { RevisionStore } from '../../src/agent-host/workspace/revisions';
import { createWorktreeService } from '../../src/agent-host/worktree/service';
import type { WorktreeService, WorktreeTurn } from '../../src/agent-host/worktree/service';
import type { PolicyEnv } from '../../src/main/policy/protectedPaths';
import { forWorktree, resolveSandboxPolicy } from '../../src/main/policy/sandboxPolicy';
import { defaultBot } from '../../src/shared/bots';
import type { BotDefinition } from '../../src/shared/bots';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';

/** The git of this machine, or null. Looked up once. */
let found: Promise<string | null> | undefined;
export const gitPath = (): Promise<string | null> => (found ??= findProgram('git'));

/** Runs the real git for a test's own set-up, with no configuration of the machine's and a fixed identity. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
}

export async function write(root: string, rel: string, content: string | Uint8Array): Promise<void> {
  const file = join(root, rel);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

/** A repository with one commit holding `files`. */
export async function makeRepo(root: string, files: Record<string, string | Uint8Array>): Promise<void> {
  await mkdir(root, { recursive: true });
  git(root, 'init', '-q', '.');
  for (const [rel, content] of Object.entries(files)) await write(root, rel, content);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'first');
}

export interface ReviewRig {
  /** Everything of this rig lives under here; removed by `dispose`. */
  base: string;
  /** The owner's folder (a path with every link followed). */
  root: string;
  /** The service's own data folder. */
  dir: string;
  stateDir: string;
  bot: BotDefinition;
  runner: GitRunner;
  service: WorktreeService;
  revisions: RevisionStore;
  audits: { botId?: string; action: string; status: string; resource?: string; detail?: string }[];
  changes: { count: number };
  logs: string[];
  clock: { now: Date };
  /** Where the copy of a conversation lies. */
  copy(id: string): string;
  turn(sessionId: string, over?: Partial<WorktreeTurn>): WorktreeTurn;
  /** A second service over the same folders, as after a restart of the app. */
  restart(options?: { staleMs?: number; wrap?(runner: GitRunner): GitRunner }): WorktreeService;
  dispose(): Promise<void>;
}

export interface RigOptions {
  files?: Record<string, string | Uint8Array>;
  /** Skip `git init`: the folder is just a folder. */
  noRepo?: boolean;
  staleMs?: number;
  /** Wraps the runner the service is given (to watch or to break calls). */
  wrap?(runner: GitRunner): GitRunner;
  /** The service is told git was not found. */
  noGit?: boolean;
}

export async function createReviewRig(options: RigOptions = {}): Promise<ReviewRig> {
  const path = await gitPath();
  if (path === null) throw new Error('these tests need git on the machine');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-review-')));
  const root = join(base, 'shop');
  const dir = join(base, 'userData', 'reviews');
  const env: PolicyEnv = { platform: process.platform, homeDir: join(base, 'home'), documentsDir: join(base, 'home', 'Documents'), userDataDir: join(base, 'userData'), tempDir: join(base, 'tmp'), env: {} };
  await mkdir(env.userDataDir, { recursive: true });
  if (options.noRepo === true) {
    await mkdir(root, { recursive: true });
    for (const [rel, content] of Object.entries(options.files ?? {})) await write(root, rel, content);
  } else await makeRepo(root, options.files ?? { 'a.txt': 'one\ntwo\nthree\n' });

  const bot: BotDefinition = { ...defaultBot(), workspaceRoot: root, review: 'worktree' };
  const settings = Settings.parse({ bots: [bot] });
  const direct = resolveSandboxPolicy(settings, bot.id, env);
  if (direct === null) throw new Error('fixture: no policy');
  const runner = createGitRunner({ gitPath: path, baseEnv: { PATH: process.env.PATH }, emptyDir: join(base, 'userData', 'git-no-hooks') });
  const audits: ReviewRig['audits'] = [];
  const changes = { count: 0 };
  const logs: string[] = [];
  const clock = { now: new Date('2026-12-05T10:00:00.000Z') };

  const make = (over: { staleMs?: number; wrap?(runner: GitRunner): GitRunner } = {}): WorktreeService =>
    createWorktreeService({
      dir,
      git: () => Promise.resolve(options.noGit === true ? null : (over.wrap ?? options.wrap)?.(runner) ?? runner),
      settings: () => settings,
      policy: (botId, opts): Promise<SandboxPolicy | null> => Promise.resolve(botId !== bot.id ? null : opts?.worktreeId === undefined ? direct : forWorktree(direct, opts.worktreeId, env)),
      revisions: (stateDir, workspaceRoot) => createRevisionStore(stateDir, { workspaceRoot }),
      audit: (entry) => audits.push(entry),
      onChanged: () => {
        changes.count++;
      },
      ...((over.staleMs ?? options.staleMs) !== undefined ? { staleMs: over.staleMs ?? options.staleMs } : {}),
      now: () => clock.now,
      log: (message, err) => logs.push(err === undefined ? message : `${message}: ${String(err)}`),
    });

  return {
    base,
    root,
    dir,
    stateDir: direct.stateDir,
    bot,
    runner,
    service: make(),
    revisions: createRevisionStore(direct.stateDir, { workspaceRoot: root }),
    audits,
    changes,
    logs,
    clock,
    copy: (id) => join(root, '.git', 'waivebot-worktrees', id),
    turn: (sessionId, over = {}) => ({ bot, sessionId, taskId: `task-${sessionId}`, runKind: 'chat', workspaceRoot: root, title: 'Tidy the price list', ...over }),
    restart: (over) => make(over),
    dispose: () => rm(base, { recursive: true, force: true }),
  };
}
