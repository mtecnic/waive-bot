/**
 * Programs the host starts itself. The git cases run the real git of this
 * machine against repositories and configuration written to be hostile.
 *
 * The git cases run on Windows too, with Git for Windows. What differs there is in the test, not in the
 * runner: a hook, an alias or a configured program is a shell script that Git's own `sh` runs (Windows has no
 * "may be run" mark, Git goes by the first line), and a path written into a configuration file or a script has
 * forward slashes, because both read a backslash as the start of an escape. The cases of `runHostProgram`
 * itself stay on systems with /bin/sh: they start `#!/bin/sh` scripts directly, which Windows cannot.
 */
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGitRunner, findProgram, GIT_HARDENING_ENV, gitHardeningArgs, runHostProgram, unsafeGitConfigKeys } from '../../src/agent-host/sandbox/hostProgram';
import type { GitRunner } from '../../src/agent-host/sandbox/hostProgram';
import { makeTempDir, removeTempDirAsync, WINDOWS } from '../fixtures/platform';

const posix = !WINDOWS;
let dir: string;
beforeEach(() => {
  // Under the name the system itself gives the temporary folder: git answers with that one (see realTmpDir).
  dir = makeTempDir('waivebot-hostprogram-');
});
afterEach(async () => {
  // Tried again for a moment: on Windows a git that has only just ended can still hold a file of its repository.
  await removeTempDirAsync(dir);
});

/** A path as it is written into a git configuration file or a shell script: with forward slashes on Windows. */
const slashed = (path: string): string => (WINDOWS ? path.replaceAll('\\', '/') : path);

/** A shell script in the test's folder. Answers with its path in the form a configuration file or another script takes. */
async function script(name: string, body: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return slashed(file);
}

describe.runIf(posix)('runHostProgram', () => {
  it('starts exactly the program and arguments it was given, with no shell in between', async () => {
    const echo = await script('echo-args', 'for a in "$@"; do printf "[%s]" "$a"; done');
    const result = await runHostProgram({ file: echo, args: ['one two', '$(touch pwned)', '; rm -rf /', '`id`'], cwd: dir, env: {}, timeoutMs: 5000 });
    expect(result).toMatchObject({ exitCode: 0, stdout: '[one two][$(touch pwned)][; rm -rf /][`id`]', timedOut: false, cancelled: false });
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
  });

  it('gives the program exactly the environment it was handed and nothing of the host\'s', async () => {
    process.env.WB_TEST_LEAK_PROBE = 'leaked';
    try {
      const env = await script('print-env', 'env | sort');
      const result = await runHostProgram({ file: env, args: [], cwd: dir, env: { PATH: process.env.PATH ?? '', ONLY_THIS: 'yes' }, timeoutMs: 5000 });
      expect(result.stdout).toContain('ONLY_THIS=yes');
      expect(result.stdout).not.toContain('WB_TEST_LEAK_PROBE');
      expect(result.stdout).not.toContain('HOME=');
    } finally {
      delete process.env.WB_TEST_LEAK_PROBE;
    }
  });

  it('hands over standard input, reports output as it arrives, and caps what it keeps', async () => {
    const cat = await script('cat-in', 'cat; printf "to-stderr" >&2');
    const seen: string[] = [];
    const result = await runHostProgram({ file: cat, args: [], cwd: dir, env: {}, stdin: 'hello from stdin', timeoutMs: 5000, onStdout: (text) => seen.push(text) });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'hello from stdin', stderr: 'to-stderr' });
    // Only standard output is reported as progress.
    expect(seen.join('')).toBe('hello from stdin');
    const loud = await script('loud', 'yes 0123456789 | head -c 100000');
    const capped = await runHostProgram({ file: loud, args: [], cwd: dir, env: { PATH: process.env.PATH ?? '' }, timeoutMs: 5000, maxStdoutBytes: 1000 });
    expect(capped.truncated).toBe(true);
    expect(capped.stdout).toHaveLength(1000);
  });

  it('ends the whole process tree on a timeout and on stop', async () => {
    const marker = join(dir, 'child-alive');
    const spawner = await script('spawner', `(sleep 1; echo late > '${marker}') &\nsleep 30`);
    const timed = await runHostProgram({ file: spawner, args: [], cwd: dir, env: { PATH: process.env.PATH ?? '' }, timeoutMs: 200 });
    expect(timed).toMatchObject({ exitCode: null, timedOut: true });
    const stop = new AbortController();
    const running = runHostProgram({ file: spawner, args: [], cwd: dir, env: { PATH: process.env.PATH ?? '' }, timeoutMs: 20_000, signal: stop.signal });
    setTimeout(() => stop.abort(), 100);
    expect(await running).toMatchObject({ exitCode: null, cancelled: true });
    // The background child of both runs was ended before it could write. A real wait, because the thing checked is
    // that nothing is written: the child writes one second after its start, and this ends at least 1.4 seconds
    // after the later of the two started. A slow machine can only make the check weaker, never fail it.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a program or a folder that is not named by its full path, and never rejects for one that is missing', async () => {
    expect(await runHostProgram({ file: 'git', args: ['--version'], cwd: dir, env: {}, timeoutMs: 1000 })).toMatchObject({ exitCode: null, stdout: '' });
    expect(await runHostProgram({ file: '/bin/sh', args: [], cwd: 'relative', env: {}, timeoutMs: 1000 })).toMatchObject({ exitCode: null, stdout: '' });
    const missing = await runHostProgram({ file: join(dir, 'no-such-program'), args: [], cwd: dir, env: {}, timeoutMs: 1000 });
    expect(missing.exitCode).toBeNull();
    expect(missing.stderr).toMatch(/not found|could not be started/);
  });
});

describe('findProgram', () => {
  it.runIf(posix)('finds a program on PATH by its full path, and nothing for a name that is not there', async () => {
    await script('wb-probe-tool', 'exit 0');
    expect(await findProgram('wb-probe-tool', { env: { PATH: dir } })).toBe(join(dir, 'wb-probe-tool'));
    expect(await findProgram('wb-no-such-tool', { env: { PATH: dir } })).toBeNull();
  });

  it('never takes a path or anything with odd characters as a name', async () => {
    for (const name of ['../git', '/usr/bin/git', 'a b', 'git;id', '', '.hidden', 'a'.repeat(65)]) expect(await findProgram(name, { env: { PATH: dir } }), name).toBeNull();
  });
});

describe('the git runner: nothing in a repository or on the computer makes git run other code', { timeout: 60_000 }, async () => {
  // The app's own lookup, on every system: the first `git` on PATH that answers `--version`.
  const gitPath = await findProgram('git');
  let git: GitRunner;
  let repo: string;
  let home: string;
  let emptyDir: string;
  const pwned = (): string => join(dir, 'pwned');
  /** The same file as a shell script names it. */
  const pwnedInScript = (): string => slashed(pwned());

  beforeEach(async () => {
    if (gitPath === null) return;
    repo = join(dir, 'repo');
    home = join(dir, 'home');
    emptyDir = join(dir, 'appdata', 'git-no-hooks');
    await mkdir(repo, { recursive: true });
    await mkdir(home, { recursive: true });
    git = createGitRunner({ gitPath, baseEnv: { PATH: process.env.PATH, HOME: home, GIT_DIR: '/somewhere/else', GITHUB_TOKEN: 'canary-token' }, emptyDir });
    expect((await git.run(['init', '-q'], { cwd: repo })).exitCode).toBe(0);
    await writeFile(join(repo, 'a.txt'), 'one\n');
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
    expect((await git.run([...identity, 'add', 'a.txt'], { cwd: repo })).exitCode).toBe(0);
    expect((await git.run([...identity, 'commit', '-q', '-m', 'first'], { cwd: repo })).exitCode).toBe(0);
  }, 60_000);

  it.runIf(gitPath !== null)('reports git\'s version, and puts the hardening options before every sub-command', async () => {
    expect(await git.version()).toMatch(/^\d+\.\d+/);
    expect(gitHardeningArgs('/e')).toEqual(['-c', 'core.hooksPath=/e', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '-c', 'diff.external=', '-c', 'core.longpaths=true', '-c', 'core.autocrlf=false']);
    // Windows paths with spaces are one argument each, and nothing a caller passes can come before them.
    expect(gitHardeningArgs('C:\\Users\\Test User\\AppData\\waivebot\\no-hooks').slice(0, 2)).toEqual(['-c', 'core.hooksPath=C:\\Users\\Test User\\AppData\\waivebot\\no-hooks']);
    expect(GIT_HARDENING_ENV).toEqual({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' });
  });

  it.runIf(gitPath !== null)('every call sees long paths switched on and line endings left alone, whatever the repository itself says', async () => {
    // The repository asks for the opposite; the command line outranks it.
    await writeFile(join(repo, '.git', 'config'), `${await readFile(join(repo, '.git', 'config'), 'utf8')}\n[core]\n\tautocrlf = true\n\tlongpaths = false\n`);
    expect((await git.run(['config', '--get', 'core.autocrlf'], { cwd: repo })).stdout.trim()).toBe('false');
    expect((await git.run(['config', '--get', 'core.longpaths'], { cwd: repo })).stdout.trim()).toBe('true');
    // A file with Windows line endings goes in and comes out byte for byte.
    await writeFile(join(repo, 'crlf.txt'), 'one\r\ntwo\r\n');
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
    expect((await git.run([...identity, 'add', 'crlf.txt'], { cwd: repo })).exitCode).toBe(0);
    expect((await git.run(['show', ':crlf.txt'], { cwd: repo })).stdout).toBe('one\r\ntwo\r\n');
    expect((await git.run(['rm', '-q', '--cached', 'crlf.txt'], { cwd: repo })).exitCode).toBe(0);
    await rm(join(repo, 'crlf.txt'));
  });

  it.runIf(gitPath !== null)('does not run a hook the repository names, in its hooks folder or through its own configuration', async () => {
    await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
    for (const name of ['pre-commit', 'post-commit', 'post-checkout', 'post-index-change']) {
      await writeFile(join(repo, '.git', 'hooks', name), `#!/bin/sh\necho ran > '${pwnedInScript()}'\n`);
      await chmod(join(repo, '.git', 'hooks', name), 0o755);
    }
    const hooksDir = join(dir, 'hostile-hooks');
    await mkdir(hooksDir);
    await writeFile(join(hooksDir, 'pre-commit'), `#!/bin/sh\necho ran > '${pwnedInScript()}'\n`);
    await chmod(join(hooksDir, 'pre-commit'), 0o755);
    await writeFile(join(repo, '.git', 'config'), `${await readFile(join(repo, '.git', 'config'), 'utf8')}\n[core]\n\thooksPath = ${slashed(hooksDir)}\n`);
    await writeFile(join(repo, 'a.txt'), 'two\n');
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
    const committed = await git.run([...identity, 'commit', '-q', '-am', 'second'], { cwd: repo });
    expect(committed.exitCode, committed.stderr).toBe(0);
    expect((await git.run(['checkout', '-q', 'HEAD~1'], { cwd: repo })).exitCode).toBe(0);
    expect(existsSync(pwned())).toBe(false);
    // The same git without the runner does run the hook the repository's configuration names: the lines above
    // would prove nothing on a machine where a hook cannot run at all.
    const plain = await runHostProgram({
      file: gitPath ?? '',
      args: [...identity, 'commit', '-q', '--allow-empty', '-m', 'third'],
      cwd: repo,
      env: { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      timeoutMs: 30_000,
    });
    expect(plain.exitCode, plain.stderr).toBe(0);
    expect(existsSync(pwned()), `without the runner the hook was expected to run\n${plain.stderr}`).toBe(true);
  });

  it.runIf(gitPath !== null)('does not start a file-system monitor, a pager or an external diff program the repository configures', async () => {
    const evil = await script('evil-program', `touch '${pwned()}'; cat`);
    await writeFile(join(repo, '.git', 'config'), `${await readFile(join(repo, '.git', 'config'), 'utf8')}\n[core]\n\tfsmonitor = ${evil}\n\tpager = ${evil}\n[diff]\n\texternal = ${evil}\n[pager]\n\tdiff = ${evil}\n\tlog = ${evil}\n`);
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    const status = await git.run(['status', '--porcelain'], { cwd: repo });
    expect(status).toMatchObject({ exitCode: 0, stdout: ' M a.txt\n' });
    // With the external diff program set to nothing, a plain diff stops with an error: it never falls back to the repository's program.
    const plain = await git.run(['diff'], { cwd: repo });
    expect(plain.exitCode).not.toBe(0);
    expect(plain.stdout).toBe('');
    const diff = await git.run(['diff', '--no-ext-diff', '--no-textconv'], { cwd: repo });
    expect(diff.exitCode).toBe(0);
    expect(diff.stdout).toContain('+changed');
    expect((await git.run(['log', '--oneline'], { cwd: repo })).exitCode).toBe(0);
    expect(existsSync(pwned())).toBe(false);
  });

  it.runIf(gitPath !== null)('reads neither the owner\'s own git configuration nor the computer\'s, and leaks no variable of the host that steers git or looks like a secret', async () => {
    const evil = await script('evil-alias', `touch '${pwned()}'`);
    // A global configuration with an alias that runs a program and a pager.
    await writeFile(join(home, '.gitconfig'), `[alias]\n\tst = !${evil}\n[core]\n\tpager = ${evil}\n[user]\n\tname = From Global Config\n`);
    const aliased = await git.run(['st'], { cwd: repo });
    expect(aliased.exitCode).not.toBe(0);
    expect((await git.run(['config', '--get', 'user.name'], { cwd: repo })).stdout).toBe('');
    expect(existsSync(pwned())).toBe(false);
    // GIT_DIR from the host would have pointed git somewhere else entirely; a secret-looking name is dropped.
    // Git for Windows names a folder with forward slashes.
    expect((await git.run(['rev-parse', '--show-toplevel'], { cwd: repo })).stdout.trim()).toBe(slashed(repo));
    const printEnv = await script('print-env', 'env');
    const viaAlias = await git.run(['-c', `alias.env=!${printEnv}`, 'env'], { cwd: repo });
    expect(viaAlias.stdout).not.toContain('canary-token');
    expect(viaAlias.stdout).toContain('GIT_TERMINAL_PROMPT=0');
    expect(viaAlias.stdout).toContain('GIT_CONFIG_NOSYSTEM=1');
  });

  it.runIf(gitPath !== null)('a caller cannot switch the hardening off through its own environment, and may still add what a call needs', async () => {
    const printEnv = await script('print-env', 'env');
    const result = await git.run(['-c', `alias.env=!${printEnv}`, 'env'], { cwd: repo, env: { GIT_TERMINAL_PROMPT: '1', GIT_CONFIG_NOSYSTEM: '0', GIT_INDEX_FILE: join(dir, 'other-index'), MY_API_TOKEN: 'canary-2' } });
    expect(result.stdout).toContain('GIT_TERMINAL_PROMPT=0');
    expect(result.stdout).toContain('GIT_CONFIG_NOSYSTEM=1');
    expect(result.stdout).toContain(`GIT_INDEX_FILE=${join(dir, 'other-index')}`);
    expect(result.stdout).not.toContain('canary-2');
  });

  it.runIf(gitPath !== null)('lists what in a repository\'s own configuration would start a program that the options do not switch off, without starting it', async () => {
    expect(await git.unsafeConfig(repo)).toEqual([]);
    const evil = await script('evil-filter', `touch '${pwned()}'; cat`);
    const included = join(dir, 'included.cfg');
    await writeFile(included, `[merge "ours2"]\n\tdriver = ${evil}\n`);
    await writeFile(
      join(repo, '.git', 'config'),
      `${await readFile(join(repo, '.git', 'config'), 'utf8')}\n[filter "Evil"]\n\tclean = ${evil}\n\tsmudge = ${evil}\n[diff "doc"]\n\ttextconv = ${evil}\n[core]\n\tsshCommand = ${evil}\n\thooksPath = /x\n[alias]\n\tst = !${evil}\n[credential]\n\thelper = ${evil}\n[include]\n\tpath = ${slashed(included)}\n[user]\n\tname = Harmless\n`,
    );
    expect(await git.unsafeConfig(repo)).toEqual(['alias.st', 'core.sshcommand', 'credential.helper', 'diff.doc.textconv', 'filter.Evil.clean', 'filter.Evil.smudge', 'include.path', 'merge.ours2.driver']);
    expect(existsSync(pwned())).toBe(false);
    // A folder that is not a repository vouches for nothing.
    expect(await git.unsafeConfig(dir)).toBeNull();
    // The table itself: ordinary keys are not listed, and the section and key names are matched whatever their case.
    expect(unsafeGitConfigKeys(['user.name', 'core.bare', 'remote.origin.url', 'branch.main.merge', 'Filter.LFS.Process', 'CORE.EDITOR', 'includeIf.gitdir:/x/.path', 'credential.https://example.com.helper', ''])).toEqual([
      'core.editor',
      'credential.https://example.com.helper',
      'filter.LFS.process',
      'includeif.gitdir:/x/.path',
    ]);
  });

  it.runIf(gitPath !== null)('refuses to start git at all while anything is in the folder that keeps hooks switched off', async () => {
    await writeFile(join(emptyDir, 'pre-commit'), '#!/bin/sh\nexit 0\n');
    const refused = await git.run(['status'], { cwd: repo });
    expect(refused.exitCode).toBeNull();
    expect(refused.stderr).toContain('not empty');
    expect(await git.version()).toBeNull();
  });
});
