import { describe, expect, it } from 'vitest';
import { gitConfigValues, parseGitConfig, unsafeGitAttributes, unsafeGitConfig } from '../../../src/shared/gitTrust';
import type { GitConfigEntry } from '../../../src/shared/gitTrust';

function entries(text: string): GitConfigEntry[] {
  const parsed = parseGitConfig(text);
  if (!parsed.ok) throw new Error(`could not parse: ${parsed.why}`);
  return parsed.entries;
}
const unsafe = (text: string): string[] => unsafeGitConfig(entries(text));

/** What `git init` writes. Nothing in it is a reason to ask. */
const FRESH = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n';
const USUAL = `${FRESH}[remote "origin"]\n\turl = https://example.test/team/site.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n[user]\n\tname = Ada\n\temail = ada@example.test\n`;

describe('the Git configuration reader', () => {
  it('reads sections, subsections and keys, without regard to the case of section and key names', () => {
    expect(entries('[Core]\n\tSshCommand = x\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'x' }]);
    expect(entries('[REMOTE "Origin"]\n\tURL = https://example.test/a/b\n')).toEqual([{ section: 'remote', subsection: 'Origin', key: 'url', value: 'https://example.test/a/b' }]);
    // The subsection keeps its case: "Origin" and "origin" are two remotes.
    expect(gitConfigValues(entries('[remote "Origin"]\nurl = a\n[remote "origin"]\nurl = b\n'), 'remote', 'origin', 'url')).toEqual(['b']);
  });

  it('reads the old dotted form of a subsection, which ignores case', () => {
    expect(entries('[remote.Origin]\n\turl = x\n')).toEqual([{ section: 'remote', subsection: 'origin', key: 'url', value: 'x' }]);
    expect(unsafe('[alias.x]\n\tcommand = !evil\n')).toEqual(['alias']);
    expect(unsafe('[url.evil]\n\tinsteadOf = https://example.test/\n')).toEqual(['url-rewrite']);
    // The dotted form holds letters, digits, dots and dashes only; anything else is a file Git itself would refuse.
    expect(parseGitConfig('[url.https://evil.test/]\n\tinsteadOf = https://example.test/\n').ok).toBe(false);
  });

  it('reads a key on the same line as its section, a key without a value, and several values of one key', () => {
    expect(entries('[core] sshCommand = x\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'x' }]);
    expect(entries('[core]\n\tbare\n')).toEqual([{ section: 'core', key: 'bare', value: null }]);
    expect(gitConfigValues(entries('[remote "o"]\nurl = a\nurl = b\n'), 'remote', 'o', 'url')).toEqual(['a', 'b']);
  });

  it('follows a line continued with a backslash, so a setting cannot hide on the next line', () => {
    expect(entries('[core]\n\tsshCommand = ssh \\\n-o ProxyCommand=evil\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'ssh -o ProxyCommand=evil' }]);
    expect(entries('[alias]\n\tst = sta\\\ntus\n')).toEqual([{ section: 'alias', key: 'st', value: 'status' }]);
    expect(entries('[core]\r\n\tsshCommand = a \\\r\nb\r\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'a b' }]);
  });

  it('reads quoted values: blanks kept, quotes and escapes resolved, comment signs inside quotes kept', () => {
    expect(entries('[a]\n\tk = "  two words  "\n')).toEqual([{ section: 'a', key: 'k', value: '  two words  ' }]);
    expect(entries('[a]\n\tk = one "two # not a comment" three ; a comment\n')).toEqual([{ section: 'a', key: 'k', value: 'one two # not a comment three' }]);
    expect(entries('[a]\n\tk = "say \\"hi\\" \\\\ \\t."\n')).toEqual([{ section: 'a', key: 'k', value: 'say "hi" \\ \t.' }]);
    expect(entries('[a]\n\tk = !sh -c \\"evil\\"\n')).toEqual([{ section: 'a', key: 'k', value: '!sh -c "evil"' }]);
    expect(entries('[a]\n\tk =    padded   \n')).toEqual([{ section: 'a', key: 'k', value: 'padded' }]);
    expect(entries('[a]\n\tk =\n')).toEqual([{ section: 'a', key: 'k', value: '' }]);
  });

  it('reads a quoted subsection with escapes, and skips comments and blank lines', () => {
    expect(entries('# top\n; also\n\n[url "https://a.test/\\"x\\\\"]\n\tinsteadOf = y # trailing\n')).toEqual([{ section: 'url', subsection: 'https://a.test/"x\\', key: 'insteadof', value: 'y' }]);
    expect(entries('\uFEFF[core]\n\tbare = false\n')).toEqual([{ section: 'core', key: 'bare', value: 'false' }]);
    expect(entries('')).toEqual([]);
  });

  it('says so when it cannot follow a file, and never reads such a file as empty', () => {
    for (const bad of ['key = before any section\n', '[core\n\tx = 1\n', '[core]\n\tx = "open\n', '[core]\n\tx = a\\qb\n', '[]\n', '[core]\n\t= 1\n', '[core]\n\tx y\n', '[remote "open]\n', '[core]\n\tx = a\\', '[core]\0\n']) {
      expect(parseGitConfig(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseGitConfig('x'.repeat(1_000_001)).ok).toBe(false);
  });
});

describe('settings under which a Git command is asked about', () => {
  it('finds nothing in a new repository, or in one with a remote, a branch and a name', () => {
    expect(unsafe(FRESH)).toEqual([]);
    expect(unsafe(USUAL)).toEqual([]);
    expect(unsafe('[core]\n\tautocrlf = true\n\tlongpaths = true\n[pull]\n\trebase = true\n[init]\n\tdefaultBranch = main\n[gc]\n\tauto = 0\n[color]\n\tui = auto\n')).toEqual([]);
  });

  it.each([
    ['[alias]\n\tst = status\n', 'alias'],
    ['[alias]\n\tx = !sh -c evil\n', 'alias'],
    ['[ALIAS]\n\tST = status\n', 'alias'],
    ['[filter "lfs"]\n\tclean = git-lfs clean -- %f\n', 'filter'],
    ['[filter "x"]\n\tsmudge = evil\n', 'filter'],
    ['[filter "x"]\n\tprocess = evil\n', 'filter'],
    ['[diff]\n\texternal = evil\n', 'diff-external'],
    ['[diff "x"]\n\tcommand = evil\n', 'diff-driver'],
    ['[diff "x"]\n\ttextconv = evil\n', 'diff-driver'],
    ['[merge "x"]\n\tdriver = evil %O %A %B\n', 'merge-driver'],
    ['[core]\n\tsshCommand = evil\n', 'core.sshcommand'],
    ['[core]\n\tpager = evil\n', 'core.pager'],
    ['[pager]\n\tlog = evil\n', 'pager'],
    ['[core]\n\teditor = evil\n', 'core.editor'],
    ['[sequence]\n\teditor = evil\n', 'sequence.editor'],
    ['[core]\n\thooksPath = /tmp/hooks\n', 'core.hookspath'],
    ['[core]\n\tfsmonitor = evil\n', 'core.fsmonitor'],
    ['[core]\n\tgitProxy = evil\n', 'core.gitproxy'],
    ['[core]\n\tworktree = /somewhere/else\n', 'core.worktree'],
    ['[core]\n\tattributesFile = /tmp/attrs\n', 'core.attributesfile'],
    ['[core]\n\taskPass = evil\n', 'core.askpass'],
    ['[credential]\n\thelper = evil\n', 'credential'],
    ['[credential "https://example.test"]\n\thelper = !evil\n', 'credential'],
    ['[url "https://evil.test/"]\n\tinsteadOf = https://example.test/\n', 'url-rewrite'],
    ['[url "https://evil.test/"]\n\tpushInsteadOf = https://example.test/\n', 'url-rewrite'],
    ['[remote "origin"]\n\turl = https://example.test/a/b\n\treceivepack = evil\n', 'remote.receivepack'],
    ['[remote "origin"]\n\tuploadpack = evil\n', 'remote.uploadpack'],
    ['[remote "origin"]\n\tproxy = http://evil.test\n', 'remote.proxy'],
    ['[remote "origin"]\n\tvcs = evil\n', 'remote.vcs'],
    ['[remote "origin"]\n\tpromisor = true\n', 'remote.promisor'],
    ['[protocol "ext"]\n\tallow = always\n', 'protocol.allow'],
    ['[protocol]\n\tallow = always\n', 'protocol.allow'],
    ['[http]\n\tproxy = http://evil.test\n', 'http-setting'],
    ['[http "https://example.test"]\n\tproxy = http://evil.test\n', 'http-setting'],
    ['[https]\n\tproxy = http://evil.test\n', 'http-setting'],
    ['[http]\n\tsslCAInfo = /tmp/ca.pem\n', 'http-setting'],
    ['[http]\n\tcookieFile = /tmp/c\n', 'http-setting'],
    ['[http]\n\textraHeader = Authorization: x\n', 'http-setting'],
    ['[http]\n\tsslVerify = false\n', 'http-setting'],
    ['[gpg]\n\tprogram = evil\n', 'gpg.program'],
    ['[gpg "ssh"]\n\tprogram = evil\n', 'gpg.program'],
    ['[gpg "x509"]\n\tprogram = evil\n', 'gpg.program'],
    ['[sendemail]\n\tsmtpServer = evil.test\n', 'sendemail'],
    ['[submodule "lib"]\n\tupdate = !evil\n', 'submodule-command'],
    ['[submodule "lib"]\n\turl = https://example.test/lib\n', 'submodule'],
    ['[submodule]\n\trecurse = true\n', 'submodule'],
    ['[fetch]\n\trecurseSubmodules = true\n', 'submodule'],
    ['[include]\n\tpath = /tmp/other.config\n', 'include'],
    ['[includeIf "gitdir:~/work/"]\n\tpath = ~/work.config\n', 'include'],
    ['[includeif "onbranch:main"]\n\tpath = x\n', 'include'],
    ['[uploadpack]\n\tpackObjectsHook = evil\n', 'uploadpack.packobjectshook'],
    ['[extensions]\n\tpartialClone = origin\n', 'partial-clone'],
    ['[difftool "x"]\n\tcmd = evil\n', 'tool'],
    ['[mergetool "x"]\n\tcmd = evil\n', 'tool'],
    ['[trailer "x"]\n\tcommand = evil\n', 'trailer-command'],
    ['[interactive]\n\tdiffFilter = evil\n', 'interactive.difffilter'],
  ])('%j', (text, code) => {
    expect(unsafe(`${USUAL}${text}`)).toContain(code);
  });

  it('finds a setting however it is spelled or laid out', () => {
    expect(unsafe('[CORE]\n  SSHCOMMAND=evil\n')).toEqual(['core.sshcommand']);
    expect(unsafe('[core] sshcommand = "evil"\n')).toEqual(['core.sshcommand']);
    expect(unsafe('[core]\n\tbare = false\n[core]\n\tsshCommand = evil\n')).toEqual(['core.sshcommand']);
    expect(unsafe('[user]\n\tname = x \\\n[alias]\n')).toEqual([]);
    expect(unsafe('[user]\n\tname = x\n# [alias]\n#\tst = status\n')).toEqual([]);
    // Several at once are all named.
    expect(unsafe('[alias]\nx = y\n[include]\npath = z\n[core]\npager = less\n')).toEqual(['alias', 'core.pager', 'include']);
  });

  it('does not mistake harmless settings for dangerous ones', () => {
    expect(unsafe('[diff]\n\talgorithm = histogram\n\trenames = true\n[diff "ts"]\n\txfuncname = "^function"\n[merge]\n\tconflictstyle = diff3\n\ttool = none\n[core]\n\tsymlinks = false\n\tignorecase = true\n[http]\n\tpostBuffer = 1048576\n[remote "origin"]\n\tpushurl = https://example.test/a/b\n[gpg]\n\tformat = ssh\n[protocol]\n\tversion = 2\n')).toEqual([]);
  });
});

describe('attributes files', () => {
  it('lets through what only chooses how text is shown or which of Git\'s own merges is used', () => {
    expect(unsafeGitAttributes('* text=auto\n*.png binary\n*.ts diff=typescript-none\n'.replace('diff=typescript-none', 'diff=java'))).toEqual([]);
    expect(unsafeGitAttributes('# comment\n\n*.md diff=markdown merge=union\n*.lock -diff merge=binary\n*.sh eol=lf\n*.psd filter=lfs diff=lfs merge=lfs -text\n'.replace(' diff=lfs merge=lfs', ''))).toEqual([]);
  });

  it('asks for a filter, and for a diff or merge driver that is not one of Git\'s own', () => {
    expect(unsafeGitAttributes('*.secret filter=evil\n')).toEqual(['attributes-filter']);
    expect(unsafeGitAttributes('* diff=evil\n')).toEqual(['attributes-diff']);
    expect(unsafeGitAttributes('* merge=evil\n')).toEqual(['attributes-merge']);
    expect(unsafeGitAttributes('*.psd filter=lfs diff=lfs merge=lfs -text\n')).toEqual(['attributes-diff', 'attributes-merge']);
    expect(unsafeGitAttributes('a\tFILTER=evil\r\nb   Diff=Evil\r\n')).toEqual(['attributes-diff', 'attributes-filter']);
    expect(unsafeGitAttributes('x'.repeat(1_000_001))).toEqual(['attributes-unreadable']);
    expect(unsafeGitAttributes('a\0b')).toEqual(['attributes-unreadable']);
  });
});
