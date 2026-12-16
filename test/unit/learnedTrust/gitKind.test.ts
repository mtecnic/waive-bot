import { describe, expect, it } from 'vitest';
import { branchOfHead, classifyGitArgs, defaultRemoteName, GIT_KIND_FINDINGS, looksLikeRemoteName, normaliseRemoteUrl, parseGitConfig, remoteAddress } from '../../../src/shared/gitTrust';
import type { GitConfigEntry, GitVerdict } from '../../../src/shared/gitTrust';

const words = (line: string): string[] => line.split(' ').filter((word) => word !== '');
const judge = (line: string): GitVerdict => classifyGitArgs(words(line));
const kind = (line: string): string => {
  const verdict = judge(line);
  return verdict.learnable ? `${verdict.kind}:${verdict.sub}` : `never:${verdict.why}`;
};

describe('Git command kinds: what only looks', () => {
  it.each([
    ['status', 'read:status'],
    ['status --short --branch', 'read:status'],
    ['log --oneline -n 20', 'read:log'],
    ['log --format=%H main..HEAD -- src', 'read:log'],
    ['diff', 'read:diff'],
    ['diff --stat HEAD~1 HEAD', 'read:diff'],
    ['show HEAD:README.md', 'read:show'],
    ['rev-parse --abbrev-ref HEAD', 'read:rev-parse'],
    ['ls-files --others --exclude-standard', 'read:ls-files'],
    ['blame -L 1,20 src/a.ts', 'read:blame'],
    ['describe --tags --always', 'read:describe'],
    ['branch', 'read:branch --list'],
    ['branch --list', 'read:branch --list'],
    ['branch -a -vv', 'read:branch --list'],
    ['branch --list feature/*', 'read:branch --list'],
    ['branch --show-current', 'read:branch --list'],
    ['branch --contains HEAD', 'read:branch --list'],
    ['branch --sort=-committerdate', 'read:branch --list'],
    ['tag', 'read:tag --list'],
    ['tag --list', 'read:tag --list'],
    ['tag -l v1.*', 'read:tag --list'],
    ['tag -n5 -l', 'read:tag --list'],
    ['remote', 'read:remote -v'],
    ['remote -v', 'read:remote -v'],
    ['stash list', 'read:stash list'],
    ['--no-pager log -3', 'read:log'],
  ])('git %s', (line, expected) => {
    expect(kind(line)).toBe(expected);
  });
});

describe('Git command kinds: what changes the repository on this computer', () => {
  it.each([
    ['add .', 'local:add'],
    ['add -A', 'local:add'],
    ['commit -m message', 'local:commit'],
    ['commit --amend --no-edit', 'local:commit'],
    ['branch feature', 'local:branch'],
    ['branch -d feature', 'local:branch'],
    ['branch -m old new', 'local:branch'],
    ['branch feature/*', 'local:branch'],
    ['checkout main', 'local:checkout'],
    ['checkout -b feature', 'local:checkout'],
    ['switch -c feature', 'local:switch'],
    ['merge --no-ff feature', 'local:merge'],
    ['rebase main', 'local:rebase'],
    ['rebase --continue', 'local:rebase'],
    ['reset --hard HEAD~1', 'local:reset'],
    ['restore --staged a.txt', 'local:restore'],
    ['stash', 'local:stash'],
    ['stash push -m wip', 'local:stash'],
    ['stash pop', 'local:stash'],
    ['stash drop', 'local:stash'],
    ['stash -u', 'local:stash'],
    ['tag v1.0', 'local:tag'],
    ['tag -a v1.0 -m release', 'local:tag'],
    ['tag -d v1.0', 'local:tag'],
    ['mv a.txt b.txt', 'local:mv'],
    ['rm --cached a.txt', 'local:rm'],
    ['clean -fd', 'local:clean'],
    ['cherry-pick abc123', 'local:cherry-pick'],
    ['revert HEAD', 'local:revert'],
  ])('git %s', (line, expected) => {
    expect(kind(line)).toBe(expected);
  });
});

describe('Git command kinds: what talks to another computer', () => {
  it('names the remote the command goes to, or says it is the default one', () => {
    expect(judge('fetch')).toMatchObject({ learnable: true, kind: 'network', sub: 'fetch', remote: null, pushes: false });
    expect(judge('fetch origin')).toMatchObject({ kind: 'network', remote: 'origin', pushes: false });
    expect(judge('fetch --prune --tags origin main')).toMatchObject({ kind: 'network', remote: 'origin' });
    expect(judge('fetch --depth 1 origin')).toMatchObject({ kind: 'network', remote: 'origin' });
    expect(judge('fetch --depth=1 upstream')).toMatchObject({ kind: 'network', remote: 'upstream' });
    expect(judge('pull')).toMatchObject({ kind: 'network', sub: 'pull', remote: null, pushes: false });
    expect(judge('pull --rebase origin main')).toMatchObject({ kind: 'network', remote: 'origin' });
    expect(judge('pull --ff-only')).toMatchObject({ kind: 'network', remote: null });
    expect(judge('push')).toMatchObject({ kind: 'network', sub: 'push', remote: null, pushes: true });
    expect(judge('push -u origin feature')).toMatchObject({ kind: 'network', remote: 'origin', pushes: true });
    expect(judge('push origin main:main')).toMatchObject({ kind: 'network', remote: 'origin', pushes: true });
    expect(judge('push --tags origin')).toMatchObject({ kind: 'network', remote: 'origin' });
    expect(judge('ls-remote --heads origin')).toMatchObject({ kind: 'network', sub: 'ls-remote', remote: 'origin' });
    expect(judge('fetch https://example.test/team/site.git main')).toMatchObject({ kind: 'network', remote: 'https://example.test/team/site.git' });
  });

  it('a clone names its address and the folder it goes into', () => {
    expect(judge('clone https://example.test/team/site.git')).toMatchObject({ learnable: true, kind: 'network', sub: 'clone', remote: 'https://example.test/team/site.git', cloneInto: null });
    expect(judge('clone --depth 1 -b main https://example.test/team/site.git copy')).toMatchObject({ kind: 'network', sub: 'clone', remote: 'https://example.test/team/site.git', cloneInto: 'copy' });
    expect(kind('clone')).toBe('never:unreadable-clone');
    expect(kind('clone a b c')).toBe('never:unreadable-clone');
  });

  it('a push that deletes or overwrites on the other side is never learned', () => {
    for (const line of ['push --force', 'push -f origin main', 'push --force-with-lease', 'push --mirror', 'push --delete origin old', 'push -d origin old', 'push --prune origin', 'push --all origin']) expect(kind(line), line).toBe('never:unknown-option');
    for (const line of ['push origin +main', 'push origin :old', 'push origin main +other']) expect(kind(line), line).toBe('never:push-deletes-or-forces');
  });

  it('an option of a network command that this build does not know stops the learning: nothing is guessed', () => {
    for (const line of ['fetch --all', 'fetch --multiple a b', 'fetch --some-new-option origin', 'pull --strategy=ours', 'pull -s ours', 'pull -X theirs', 'push --signed', 'push -o ci.skip', 'ls-remote --server-option=x origin', 'clone --origin', 'fetch --depth']) {
      expect(judge(line).learnable, line).toBe(false);
    }
  });
});

describe('Git commands that are never learned', () => {
  it.each([
    ['config user.name x', 'changes-configuration'],
    ['config --get remote.origin.url', 'changes-configuration'],
    ['submodule update --init', 'submodule'],
    ['filter-branch --tree-filter x HEAD', 'rewrites-history-with-a-program'],
    ['gc', 'maintenance'],
    ['maintenance run', 'maintenance'],
    ['daemon', 'daemon'],
    ['credential fill', 'credential'],
    ['bisect run make test', 'bisect'],
    ['bisect start', 'bisect'],
    ['difftool', 'starts-a-program'],
    ['mergetool', 'starts-a-program'],
    ['archive HEAD', 'archive'],
    ['bundle create x.bundle HEAD', 'bundle'],
    ['worktree add ../elsewhere', 'worktree'],
    ['worktree list', 'worktree'],
    ['send-email x.patch', 'sends-mail'],
    ['remote add evil https://evil.test/x.git', 'changes-configuration'],
    ['remote set-url origin https://evil.test/x.git', 'changes-configuration'],
    ['remote remove origin', 'changes-configuration'],
    ['remote show origin', 'changes-configuration'],
    ['init', 'creates-a-repository'],
    ['am x.patch', 'applies-mail'],
    ['apply x.patch', 'applies-a-patch'],
    ['update-ref refs/heads/main abc', 'plumbing'],
    ['grep -O less x', 'may-start-a-pager'],
    ['lfs pull', 'another-program'],
    ['for-each-repo --config=x status', 'option-never-allowed'],
    ['st', 'unknown-subcommand'],
    ['co main', 'unknown-subcommand'],
    ['lg', 'unknown-subcommand'],
    ['unknowncommand', 'unknown-subcommand'],
    ['stash weird', 'unknown-subcommand'],
  ])('git %s', (line, why) => {
    expect(kind(line)).toBe(`never:${why}`);
  });

  it('anything before the subcommand that steers Git itself: configuration for one run, another program folder, another repository', () => {
    expect(kind('-c core.sshCommand=evil status')).toBe('never:sets-configuration');
    expect(kind('-c alias.st=!evil st')).toBe('never:sets-configuration');
    expect(kind('--config-env=core.editor=EVIL status')).toBe('never:sets-configuration');
    expect(kind('--config-env core.editor=EVIL status')).toBe('never:sets-configuration');
    for (const line of ['--exec-path=/tmp/x status', '--exec-path /tmp/x status', '--git-dir=/elsewhere/.git status', '--work-tree=/elsewhere status', '--namespace=x status', '--bare status', '-p log', '--paginate log', '--literal-pathspecs status', '--html-path', '--version']) {
      expect(kind(line), line).toBe('never:option-before-the-subcommand');
    }
    expect(kind('')).toBe('never:no-subcommand');
    expect(kind('-C')).toBe('never:option-without-value');
  });

  it('`-C` is carried along for whoever asks to check where it leads', () => {
    expect(judge('-C sub status')).toMatchObject({ learnable: true, kind: 'read', dirs: ['sub'] });
    expect(judge('-C a -C ../b --no-pager log')).toMatchObject({ learnable: true, kind: 'read', dirs: ['a', '../b'] });
    expect(judge('-C /somewhere/else status')).toMatchObject({ learnable: true, dirs: ['/somewhere/else'] });
  });

  it('options that name a program, take configuration, or read and write files anywhere, on any subcommand', () => {
    for (const line of [
      'fetch --upload-pack=evil origin',
      'fetch --upload-pack evil origin',
      'push --receive-pack=evil origin',
      'push --exec=evil origin',
      'ls-remote --upload-pack=evil origin',
      'clone --config core.sshCommand=evil https://example.test/a/b',
      'clone --template=/tmp/t https://example.test/a/b',
      'clone --separate-git-dir=/tmp/g https://example.test/a/b',
      'clone --recurse-submodules https://example.test/a/b',
      'clone --recursive https://example.test/a/b',
      'clone --reference /other/repo https://example.test/a/b',
      'clone --bundle-uri=https://evil.test/x https://example.test/a/b',
      'push --repo=https://evil.test/x',
      'diff --no-index /etc/passwd /dev/null',
      'diff --ext-diff',
      'diff --output=/tmp/x',
      'log --output=/tmp/x',
      'show --textconv HEAD:x',
      'blame --contents /etc/passwd a.txt',
      'checkout --recurse-submodules main',
      'rebase --exec make',
      'status --git-dir=/x',
      'log --work-tree=/x',
      'commit --template=/etc/passwd',
      'fetch --recurse-submodules origin',
      'log --EXEC=x',
    ]) {
      expect(kind(line), line).toBe('never:option-never-allowed');
    }
  });

  it('a rebase that can run commands, and a merge with a strategy named on the command line', () => {
    for (const line of ['rebase -i main', 'rebase --interactive main', 'rebase -x make main', 'rebase -ix make', 'rebase --edit-todo', 'rebase -s ours main', 'rebase --strategy=ours main']) expect(kind(line), line).toBe('never:rebase-runs-commands');
    for (const line of ['merge -s ours feature', 'merge --strategy=ours feature', 'merge --strategy ours feature', 'cherry-pick --strategy=ours abc', 'revert --strategy=ours abc', 'merge -Xs feature']) expect(kind(line), line).toBe('never:names-a-strategy');
  });

  it('words that cannot be read are never a pattern', () => {
    expect(classifyGitArgs(['Status']).learnable).toBe(false);
    expect(classifyGitArgs(['status\n--exec']).learnable).toBe(false);
    expect(classifyGitArgs(['log', 'a\0b']).learnable).toBe(false);
    expect(classifyGitArgs(['log', 'x'.repeat(5000)]).learnable).toBe(false);
    expect(classifyGitArgs(Array.from({ length: 201 }, () => 'status')).learnable).toBe(false);
    expect(classifyGitArgs(['!sh']).learnable).toBe(false);
    expect(classifyGitArgs(['--']).learnable).toBe(false);
  });

  it('the labels a kind always carries, and none beyond', () => {
    expect(GIT_KIND_FINDINGS.read).toEqual([]);
    expect(GIT_KIND_FINDINGS.local).toEqual(['destructive']);
    expect(GIT_KIND_FINDINGS.network).toEqual(['network', 'publishes']);
  });
});

describe('remote addresses', () => {
  it('https and ssh are reduced to host and path; the same repository is the same pattern however it is written', () => {
    const same = ['https://example.test/team/site.git', 'https://example.test/team/site', 'https://EXAMPLE.test/team/site/', 'https://user@example.test/team/site.git', 'https://user:secret@example.test/team/site.git', 'ssh://git@example.test/team/site.git', 'git@example.test:team/site.git', 'example.test:team/site'];
    for (const url of same) expect(normaliseRemoteUrl(url), url).toBe('example.test/team/site');
    expect(normaliseRemoteUrl('ssh://git@example.test:2222/team/site.git')).toBe('example.test:2222/team/site');
    expect(normaliseRemoteUrl('https://example.test/team/other')).not.toBe('example.test/team/site');
    expect(normaliseRemoteUrl('https://example.test/Team/site')).toBe('example.test/Team/site');
  });

  it('everything else is not an address a rule may go to', () => {
    for (const url of [
      '',
      'http://example.test/team/site.git',
      'git://example.test/team/site.git',
      'ftp://example.test/x',
      'file:///home/me/repo',
      'file://C:/repo',
      '/home/me/repo',
      './repo',
      '../repo',
      'C:\\repo',
      'C:/repo',
      'repo.bundle',
      'ext::sh -c evil',
      'ext::ssh example.test %S repo',
      'fd::3',
      'transport::https://example.test/x',
      'https://example.test',
      'https://example.test/',
      'https:///team/site',
      'https://example.test/../site',
      'https://example.test/team/site?x=1',
      'https://exa mple.test/team/site',
      'https://-oProxyCommand=evil/x',
      'ssh://-oProxyCommand=evil/x',
      '-oProxyCommand=evil:x',
      'origin',
      'https://example.test/team/site\n',
    ]) {
      expect(normaliseRemoteUrl(url), JSON.stringify(url)).toBeNull();
    }
  });

  it('tells a remote name from an address', () => {
    for (const name of ['origin', 'upstream', 'my-fork_2', 'a.b']) expect(looksLikeRemoteName(name), name).toBe(true);
    for (const not of ['https://example.test/a/b', 'git@example.test:a/b', './repo', '../repo', '/abs', 'a/b', 'C:\\x', '', '-x', 'ext::sh']) expect(looksLikeRemoteName(not), not).toBe(false);
  });

  const config = (text: string): GitConfigEntry[] => {
    const parsed = parseGitConfig(text);
    if (!parsed.ok) throw new Error(parsed.why);
    return parsed.entries;
  };

  it('finds the remote a command goes to when it names none', () => {
    const entries = config('[remote "origin"]\n\turl = https://example.test/a/b.git\n[remote "fork"]\n\turl = https://example.test/me/b.git\n[branch "main"]\n\tremote = origin\n\tpushRemote = fork\n[branch "side"]\n\tremote = fork\n');
    expect(defaultRemoteName(entries, 'main', false)).toBe('origin');
    expect(defaultRemoteName(entries, 'main', true)).toBe('fork');
    expect(defaultRemoteName(entries, 'side', false)).toBe('fork');
    expect(defaultRemoteName(entries, 'side', true)).toBe('fork');
    expect(defaultRemoteName(entries, 'unknown', false)).toBe('origin');
    expect(defaultRemoteName(entries, null, true)).toBe('origin');
    expect(defaultRemoteName(config('[remote]\n\tpushDefault = fork\n[branch "main"]\n\tremote = origin\n'), 'main', true)).toBe('fork');
    expect(defaultRemoteName(config('[remote]\n\tpushDefault = fork\n[branch "main"]\n\tremote = origin\n'), 'main', false)).toBe('origin');
  });

  it('a remote stands for one address: a push address where one is set, and never several', () => {
    const entries = config('[remote "origin"]\n\turl = https://example.test/a/b.git\n\tpushurl = git@example.test:a/b.git\n[remote "two"]\n\turl = https://a.test/x/y\n\turl = https://b.test/x/y\n[remote "pushes"]\n\turl = https://a.test/x/y\n\tpushurl = https://a.test/x/y\n\tpushurl = https://c.test/x/y\n');
    expect(remoteAddress(entries, 'origin', false)).toBe('https://example.test/a/b.git');
    expect(remoteAddress(entries, 'origin', true)).toBe('git@example.test:a/b.git');
    expect(remoteAddress(entries, 'two', false)).toBeNull();
    expect(remoteAddress(entries, 'pushes', false)).toBe('https://a.test/x/y');
    expect(remoteAddress(entries, 'pushes', true)).toBeNull();
    expect(remoteAddress(entries, 'missing', false)).toBeNull();
    // Remote names are compared as written: "Origin" is another remote.
    expect(remoteAddress(entries, 'Origin', false)).toBeNull();
  });

  it('reads the checked-out branch from HEAD', () => {
    expect(branchOfHead('ref: refs/heads/main\n')).toBe('main');
    expect(branchOfHead('ref: refs/heads/feature/x\n')).toBe('feature/x');
    expect(branchOfHead('3f244dd0a1b2c3d4e5f60718293a4b5c6d7e8f90\n')).toBeNull();
    expect(branchOfHead('ref: refs/tags/v1\n')).toBeNull();
    expect(branchOfHead('')).toBeNull();
  });
});
