/**
 * What a Git command line is, for learned trust (shared/learnedTrust.ts), and whether the state of a repository
 * is one a Git command may run in without the owner being asked.
 *
 * Everything here is a pure function of its arguments: words that were already read by the command classifier,
 * and the content of files that somebody else opened. Nothing here starts Git, reads a file or decides anything
 * by itself. The main process uses it, at the moment it decides (main/approvals/gitCheck.ts).
 *
 * The rule throughout is an allowlist: only what is known to be harmless passes. A subcommand, an option, a
 * setting or an attribute this file does not list is a reason to ask the owner, and so is anything it cannot
 * read with certainty. (The first version listed what was dangerous instead, and Git has more ways to start a
 * program, to read another folder and to talk to another address than any such list held: an option shortened
 * to a prefix, a setting nobody had thought of.)
 */

/**
 * The kinds of Git command a rule can be learned for. Each is learned by itself: looking is not changing, and
 * neither is fetching.
 *
 * - `read`: only looks.
 * - `local`: changes the repository on this computer in ways that throw nothing away.
 * - `fetch`: brings something from one address (fetch, pull, ls-remote).
 * - `push`: sends one named branch to the branch of the same name at one address, without asking Git to
 *   overwrite what is there. Whether it only adds is worked out by Git from the repository's own files, which
 *   the bot can write: a tampered repository can make a plain push overwrite or delete that branch unless the server
 *   protects it. A kind only where the owner switched it on in Settings (`learning.gitPush`, off unless they do): a push sends
 *   what is in the repository off this computer under the owner's stored sign-in, and nothing here can say what
 *   it carries. Switched off, a push is asked about every time.
 *
 * Never one of these, and so asked about every time: a command that discards work (reset, clean, checkout,
 * restore, rebase, rm, deleting a branch or a stash), and a push that forces, deletes, sends tags or more than
 * one branch, or does not say in so many words which branch goes where.
 */
export type GitKind = 'read' | 'local' | 'fetch' | 'push';

/** The kinds learned unless the owner switched learning off altogether; `push` needs a switch of its own. */
export const GIT_KINDS: readonly GitKind[] = ['read', 'local', 'fetch'];

export type GitVerdict =
  | {
      learnable: true;
      kind: GitKind;
      /** The subcommand, lower case: "status", "stash list", "fetch". */
      sub: string;
      /** Folders given with `-C`, in order, exactly as written. Whoever asks resolves them and checks where they lead. */
      dirs: string[];
      /** For `fetch` and `push`: the remote as the command names it (a name or an address), or null for "the default one". A push always names it. */
      remote?: string | null;
      /** For `push`: the branch as the command names it. */
      branch?: string;
      /** What the command prints is Git's own words and what lies in the folder; see `printsOwnWords`. Left out: not known to be. */
      ownWords?: true;
    }
  /** `push`: where a push can be learned, it is one all the same, only not one a rule could answer. A no to it is a no to sending. */
  | { learnable: false; why: string; push?: true };

const no = (why: string): GitVerdict => ({ learnable: false, why });

/**
 * The options of one subcommand that are known to be harmless: they choose what is shown or which of Git's own
 * steps is taken, and none of them names a program, a file outside the index, another repository or another
 * address. Every name is matched whole. Git itself accepts a long option cut short to any prefix nobody else
 * shares; here a shortened option is simply one that is not on the list.
 */
export interface OptionSpec {
  /** Long options that take no value. */
  flags?: readonly string[];
  /** Long options whose value is optional and only ever glued on with `=` (`--color`, `--color=always`). */
  optional?: readonly string[];
  /**
   * Long options that take a value. Accepted only with the value glued on (`--max-count=5`), never as two words
   * (`--max-count 5`). Whether Git takes the next word as an option's value differs from option to option
   * (`--unified` does not, `--diff-filter` does), and a reader that takes a word Git leaves alone has waved an
   * unchecked word through. With `=` there is nothing to get wrong: the value is in the same word.
   */
  values?: readonly string[];
  /** Short options without a value; several may share one word (`-am`). */
  short?: string;
  /**
   * Short options that take a value: the rest of their word, or the next word. These are the only options
   * here after which a word is taken unread, so each is tried against the real Git (learnedTrust/gitReal.test.ts
   * runs every one followed by a harmless flag and checks that Git took the flag for the value).
   */
  shortValues?: string;
  /** Short options whose value is optional and glued on, with the shape that value must have (`-U3`, `-M50%`, `-uno`). */
  shortGlued?: Readonly<Record<string, RegExp>>;
  /** `-<number>` is accepted (`log -5`). */
  count?: boolean;
}

type Read = { ok: true; words: string[] } | { ok: false; why: string };

/** The plain words of a subcommand, after every option was found on its list. One option that is not: no. */
function readOptions(spec: OptionSpec, args: readonly string[]): Read {
  const words: string[] = [];
  const bad = (why: string): Read => ({ ok: false, why });
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--') {
      words.push(...args.slice(i + 1));
      break;
    }
    // A lone dash means "standard input", which nothing here has seen.
    if (arg === '-') return bad('reads-standard-input');
    if (!arg.startsWith('-')) {
      words.push(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      if (eq > 0) {
        if (spec.values?.includes(name) === true || spec.optional?.includes(name) === true) continue;
        return bad('unknown-option');
      }
      if (spec.flags?.includes(name) === true || spec.optional?.includes(name) === true) continue;
      // An option that takes a value, written without `=`: the next word may or may not be its value.
      return bad(spec.values?.includes(name) === true ? 'option-value-not-glued' : 'unknown-option');
    }
    if (spec.count === true && /^-\d{1,9}$/.test(arg)) continue;
    for (let at = 1; at < arg.length; at += 1) {
      const letter = arg[at] as string;
      const rest = arg.slice(at + 1);
      const glued = spec.shortGlued?.[letter];
      if (glued !== undefined && glued.test(rest)) break;
      if (spec.short?.includes(letter) === true) continue;
      if (spec.shortValues?.includes(letter) === true) {
        if (rest === '') {
          if (i + 1 >= args.length) return bad('option-without-value');
          i += 1;
        }
        break;
      }
      return bad('unknown-option');
    }
  }
  return { ok: true, words };
}

const join = (...specs: OptionSpec[]): OptionSpec => ({
  flags: specs.flatMap((spec) => spec.flags ?? []),
  optional: specs.flatMap((spec) => spec.optional ?? []),
  values: specs.flatMap((spec) => spec.values ?? []),
  short: specs.map((spec) => spec.short ?? '').join(''),
  shortValues: specs.map((spec) => spec.shortValues ?? '').join(''),
  shortGlued: Object.assign({}, ...specs.map((spec) => spec.shortGlued ?? {})) as Record<string, RegExp>,
  count: specs.some((spec) => spec.count === true),
});

/** How a difference is shown. Never `--ext-diff`, `--textconv`, `--output`, `--no-index`, or anything about submodules. */
const DIFF_FORMAT: OptionSpec = {
  flags: [
    '--patch', '--no-patch', '--shortstat', '--numstat', '--name-only', '--name-status', '--raw', '--summary', '--compact-summary', '--no-color', '--ignore-all-space', '--ignore-space-change',
    '--ignore-blank-lines', '--ignore-space-at-eol', '--ignore-cr-at-eol', '--minimal', '--patience', '--histogram', '--full-index', '--binary', '--text', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--check', '--cumulative', '--no-prefix', '--function-context',
  ],
  optional: ['--stat', '--color', '--word-diff', '--color-words', '--abbrev', '--find-renames', '--dirstat', '--color-moved'],
  values: ['--unified', '--diff-filter', '--diff-algorithm', '--inter-hunk-context', '--stat-width', '--stat-count', '--word-diff-regex'],
  short: 'pusRwbazW',
  shortValues: 'SG',
  shortGlued: { U: /^\d{1,6}$/, M: /^\d{0,3}%?$/ },
};

/** Which commits are walked and how each is shown. Never `--show-signature` (a signature is checked by another program). */
const LOG_WALK: OptionSpec = {
  flags: [
    '--oneline', '--graph', '--all', '--no-decorate', '--merges', '--no-merges', '--first-parent', '--reverse', '--abbrev-commit', '--no-abbrev-commit', '--follow', '--date-order', '--topo-order',
    '--author-date-order', '--full-history', '--source', '--left-right', '--cherry-pick', '--cherry-mark', '--regexp-ignore-case', '--extended-regexp', '--fixed-strings', '--invert-grep', '--all-match',
    '--no-notes', '--no-walk', '--boundary', '--simplify-by-decoration', '--relative-date', '--parents', '--children', '--no-expand-tabs', '--ancestry-path', '--no-mailmap',
  ],
  optional: ['--decorate', '--pretty', '--format', '--branches', '--tags', '--remotes'],
  values: ['--max-count', '--skip', '--since', '--after', '--until', '--before', '--author', '--committer', '--grep', '--date', '--decorate-refs', '--min-parents', '--max-parents'],
  short: 'iEF',
  shortValues: 'n',
  count: true,
};

/** Subcommands that only look, each with its own list. `branch`, `tag`, `remote` and `stash` are looked at separately. */
const READ_SPECS: Readonly<Record<string, OptionSpec>> = {
  status: {
    flags: ['--short', '--branch', '--long', '--verbose', '--show-stash', '--ahead-behind', '--no-ahead-behind', '--renames', '--no-renames', '--no-column', '--null'],
    optional: ['--porcelain', '--untracked-files', '--ignored', '--column'],
    short: 'sbvz',
    shortGlued: { u: /^(no|normal|all)?$/ },
  },
  log: join(LOG_WALK, DIFF_FORMAT),
  show: join(LOG_WALK, DIFF_FORMAT),
  diff: join(DIFF_FORMAT, { flags: ['--cached', '--staged', '--merge-base', '--exit-code', '--quiet'], optional: ['--relative'] }),
  'rev-parse': {
    flags: [
      '--verify', '--quiet', '--show-toplevel', '--show-prefix', '--show-cdup', '--git-dir', '--absolute-git-dir', '--git-common-dir', '--is-inside-work-tree', '--is-inside-git-dir', '--is-bare-repository',
      '--is-shallow-repository', '--symbolic', '--symbolic-full-name', '--all', '--show-superproject-working-tree',
    ],
    optional: ['--abbrev-ref', '--short', '--branches', '--tags', '--remotes'],
    short: 'q',
  },
  'ls-files': {
    flags: [
      '--cached', '--deleted', '--modified', '--others', '--ignored', '--stage', '--unmerged', '--killed', '--full-name', '--exclude-standard', '--error-unmatch', '--directory', '--no-empty-directory',
      '--deduplicate', '--eol',
    ],
    optional: ['--abbrev'],
    values: ['--exclude'],
    short: 'cdmoisukztv',
    shortValues: 'x',
  },
  blame: {
    flags: ['--show-email', '--show-name', '--show-number', '--porcelain', '--line-porcelain', '--incremental', '--root', '--first-parent', '--color-lines', '--color-by-age'],
    optional: ['--abbrev'],
    values: ['--date'],
    short: 'wsltcefnpb',
    shortValues: 'L',
  },
  describe: {
    flags: ['--tags', '--all', '--always', '--long', '--exact-match', '--first-parent'],
    optional: ['--abbrev'],
    values: ['--match', '--exclude', '--candidates'],
  },
};

/**
 * Subcommands that change the repository on this computer and discard nothing. Not here, and so asked about
 * every time: `checkout`, `reset`, `restore`, `rebase`, `rm`, `clean` (each can throw work away), and every
 * option that forces, deletes, signs, edits, continues or abandons something.
 */
const LOCAL_SPECS: Readonly<Record<string, OptionSpec>> = {
  add: {
    flags: ['--all', '--update', '--intent-to-add', '--force', '--verbose', '--dry-run', '--ignore-errors', '--ignore-missing', '--refresh', '--no-all', '--ignore-removal', '--no-ignore-removal', '--renormalize'],
    values: ['--chmod'],
    short: 'AuNfvn',
  },
  commit: {
    // Not `--amend`: it puts another commit in the place of the last one, which is then on no branch.
    flags: ['--all', '--no-edit', '--allow-empty', '--allow-empty-message', '--signoff', '--no-signoff', '--no-verify', '--quiet', '--verbose', '--only', '--include', '--no-gpg-sign', '--dry-run', '--no-status'],
    values: ['--message', '--author', '--date', '--reuse-message'],
    short: 'asnqvoi',
    shortValues: 'mC',
  },
  switch: {
    flags: ['--quiet', '--progress', '--no-progress', '--guess', '--no-guess', '--detach', '--no-track'],
    optional: ['--track'],
    values: ['--create'],
    short: 'qdt',
    shortValues: 'c',
  },
  merge: {
    flags: [
      '--ff', '--no-ff', '--ff-only', '--commit', '--no-commit', '--no-edit', '--squash', '--no-squash', '--stat', '--no-stat', '--no-log', '--no-verify', '--quiet', '--verbose', '--progress', '--no-progress',
      '--signoff', '--no-signoff', '--allow-unrelated-histories', '--no-verify-signatures', '--no-gpg-sign',
    ],
    values: [],
    short: 'nqv',
    shortValues: 'm',
  },
  mv: { flags: ['--dry-run', '--verbose'], short: 'nvk' },
  'cherry-pick': { flags: ['--no-commit', '--signoff', '--ff', '--allow-empty', '--allow-empty-message', '--keep-redundant-commits', '--no-gpg-sign'], values: ['--mainline'], short: 'xns', shortValues: 'm' },
  revert: { flags: ['--no-edit', '--no-commit', '--signoff', '--no-gpg-sign'], values: ['--mainline'], short: 'ns', shortValues: 'm' },
};

const BRANCH_CREATE: OptionSpec = { flags: ['--no-track', '--quiet', '--create-reflog', '--unset-upstream'], optional: ['--track'], values: ['--set-upstream-to'], short: 'qt', shortValues: 'u' };
const TAG_CREATE: OptionSpec = { flags: ['--annotate', '--no-sign'], values: ['--message'], short: 'a', shortValues: 'm' };
const STASH_PUSH: OptionSpec = { flags: ['--include-untracked', '--all', '--keep-index', '--no-keep-index', '--quiet', '--staged'], values: ['--message'], short: 'uakqS', shortValues: 'm' };
const STASH_TAKE: OptionSpec = { flags: ['--index', '--quiet'], short: 'q' };
const STASH_SHOW: OptionSpec = { flags: ['--patch', '--name-only', '--name-status', '--numstat', '--shortstat', '--no-color'], optional: ['--stat', '--color'], short: 'p' };

/**
 * Subcommands that fetch from one other computer. Not here: every option that names a program on either side,
 * more than one remote (`--all`, `--multiple`), a rebase after a pull, anything about submodules, `clone` (it
 * makes a repository nothing here could look at first), and `push`, which is read by itself (PUSH_SPEC).
 */
const NETWORK_SPECS: Readonly<Record<string, { kind: 'fetch'; spec: OptionSpec }>> = {
  fetch: {
    kind: 'fetch',
    spec: {
      flags: [
        '--quiet', '--verbose', '--progress', '--no-progress', '--prune', '--tags', '--no-tags', '--unshallow', '--update-shallow', '--keep', '--dry-run', '--ipv4', '--ipv6', '--atomic', '--no-auto-gc',
        '--no-auto-maintenance', '--no-write-fetch-head', '--write-fetch-head', '--no-recurse-submodules', '--show-forced-updates', '--no-show-forced-updates', '--append',
      ],
      values: ['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--jobs'],
      short: 'qvptnka46',
      shortValues: 'j',
    },
  },
  pull: {
    kind: 'fetch',
    spec: {
      flags: [
        '--quiet', '--verbose', '--progress', '--no-progress', '--prune', '--tags', '--no-tags', '--unshallow', '--update-shallow', '--keep', '--ipv4', '--ipv6', '--no-recurse-submodules', '--ff', '--no-ff',
        '--ff-only', '--commit', '--no-commit', '--no-edit', '--squash', '--no-squash', '--stat', '--no-stat', '--no-verify', '--no-rebase', '--signoff', '--no-signoff', '--no-verify-signatures',
        '--allow-unrelated-histories', '--no-log', '--no-autostash',
      ],
      values: ['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--jobs'],
      short: 'qvptkn46',
      shortValues: 'j',
    },
  },
  'ls-remote': { kind: 'fetch', spec: { flags: ['--quiet', '--heads', '--branches', '--tags', '--refs', '--get-url', '--symref', '--exit-code'], values: ['--sort'], short: 'qht' } },
};

/**
 * A push of one branch that asks for nothing to be overwritten. Not here: everything that forces (`--force`, `--force-with-lease`), deletes
 * (`--delete`, `--prune`), sends more than the one branch (`--all`, `--branches`, `--mirror`, `--tags`,
 * `--follow-tags`), goes elsewhere (`--repo`), names a program on the other side (`--receive-pack`, `--exec`) or
 * hands words to it (`--push-option`), signs, or reaches into submodules. Nor a trial run (`--dry-run`, `-n`): the yes to one is no yes
 * to sending, and three of them would earn the offer to stop asking about the real thing.
 */
const PUSH_SPEC: OptionSpec = {
  flags: [
    '--quiet', '--verbose', '--progress', '--no-progress', '--porcelain', '--set-upstream', '--atomic', '--no-atomic', '--ipv4', '--ipv6', '--no-verify', '--no-follow-tags', '--no-signed', '--thin',
    '--no-thin',
  ],
  short: 'quv46',
};

/** A plain name of a branch or tag, as a word on the command line: nothing that forces, deletes, maps or matches. */
const PLAIN_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * A branch name a push rule can be for: a plain name in which no part is empty, starts with a dot, ends with a
 * dot or with ".lock". Git allows no such branch, and as a path under `.git/refs/heads` it could lead elsewhere.
 * Nor a name Git reads in another way first: one that starts with "refs/" (a full name), and "HEAD" and its like.
 */
export function isPlainBranchName(name: string): boolean {
  if (/^refs(\/|$)/i.test(name) || /^([a-z_]*_)?head$/i.test(name)) return false;
  return PLAIN_REF.test(name) && name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.') && !part.includes('..') && !part.toLowerCase().endsWith('.lock'));
}

/** A remote written on the command line: a plain name (looked up in the configuration) or an address. */
function isRemoteName(word: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(word);
}

const BRANCH_LIST_FLAGS: ReadonlySet<string> = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '-l', '--show-current', '--no-color', '--color', '--no-column', '--column', '--merged', '--no-merged', '--no-abbrev', '-i', '--ignore-case']);
const BRANCH_LIST_VALUE_FLAGS: ReadonlySet<string> = new Set(['--contains', '--no-contains', '--sort', '--format', '--points-at', '--abbrev', '--merged', '--no-merged', '--color', '--column']);
const TAG_LIST_FLAGS: ReadonlySet<string> = new Set(['-l', '--list', '--no-color', '--color', '--no-column', '--column', '--merged', '--no-merged', '-i', '--ignore-case']);
const TAG_LIST_VALUE_FLAGS: ReadonlySet<string> = new Set(['--contains', '--no-contains', '--sort', '--format', '--points-at', '--merged', '--no-merged', '--color', '--column']);

/**
 * Whether every argument is one of a closed set of listing options. Patterns (plain words) count only after
 * `--list`. An option with a value counts only with the value glued on (`--sort=name`): written as two words,
 * the second is a plain word, and a plain word without `--list` is the name of something to make.
 */
function onlyListing(args: readonly string[], flags: ReadonlySet<string>, valueFlags: ReadonlySet<string>, allowBareValueCount: boolean): boolean {
  let listing = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    const name = arg.split('=', 1)[0] as string;
    if (flags.has(arg)) {
      if (arg === '-l' || arg === '--list') listing = true;
      continue;
    }
    if (valueFlags.has(name) && arg.includes('=')) continue;
    if (allowBareValueCount && /^-n\d*$/.test(arg)) continue;
    if (arg.startsWith('-')) return false;
    // A plain word is a pattern when listing was asked for, and the name of something to create when it was not.
    if (!listing) return false;
  }
  return true;
}

/**
 * The commands whose output is nothing but Git's own words, the names of files and branches, and lines of files as
 * they lie in the folder, which a bot reads with its file tools without that counting as other people's words.
 * Four commands, each with the options that keep it so; any other option, and the output counts. A log, a commit
 * shown, a merge, a tag or a branch listing prints what people wrote into the history. So does a comparison with a
 * commit: named (`diff main`), or the one checked out (`diff --cached`, and what `-v` adds to `status` and
 * `commit`), because a bot can write which one that is. `commit --author=<words>` prints a name from the history,
 * and `commit -C` or a commit without a message of its own (`.git/SQUASH_MSG`) a message.
 */
const OWN_WORDS: Readonly<Record<string, OptionSpec>> = {
  status: {
    flags: ['--short', '--branch', '--long', '--show-stash', '--ahead-behind', '--no-ahead-behind', '--renames', '--no-renames', '--no-column', '--null'],
    optional: ['--porcelain', '--untracked-files', '--ignored', '--column'],
    short: 'sbz',
    shortGlued: { u: /^(no|normal|all)?$/ },
  },
  add: LOCAL_SPECS['add'] as OptionSpec,
  commit: {
    flags: ['--all', '--allow-empty', '--signoff', '--no-signoff', '--no-verify', '--quiet', '--only', '--include', '--no-gpg-sign', '--no-status'],
    values: ['--message', '--date'],
    short: 'asnqoi',
    shortValues: 'm',
  },
  diff: { ...DIFF_FORMAT, optional: [...(DIFF_FORMAT.optional ?? []), '--relative'], flags: [...(DIFF_FORMAT.flags ?? []), '--exit-code', '--quiet'], shortValues: '' },
};

/**
 * Whether a command is one of those. It holds only where nothing the repository names can run and print as well,
 * so it is worth something only together with the look at the repository (main/approvals/gitCheck.ts).
 */
function printsOwnWords(sub: string, rest: readonly string[]): boolean {
  if (!Object.hasOwn(OWN_WORDS, sub)) return false;
  const read = readOptions(OWN_WORDS[sub] as OptionSpec, rest);
  if (!read.ok) return false;
  if (sub === 'diff') return read.words.length === 0 && !rest.includes('--');
  if (sub === 'commit') {
    const end = rest.indexOf('--');
    return (end < 0 ? rest : rest.slice(0, end)).some((arg) => arg.startsWith('--message=') || /^-[asnqoi]*m/.test(arg));
  }
  return true;
}

/**
 * What kind of Git command these words are. `args` are the words after `git`, exactly as the shell will hand
 * them over: the caller passes them only when every one of them is known as written (no variable, no nested
 * command, no pattern the shell expands). `push`: whether the owner switched on that a push can be learned; left
 * out, a push is none of the kinds.
 */
export function classifyGitArgs(args: readonly string[], options: { push?: boolean } = {}): GitVerdict {
  if (args.length > 200 || args.some((arg) => arg.length > 4096 || arg.includes('\0') || arg.includes('\n'))) return no('unreadable');
  // What comes before the subcommand. `-C` is carried along for the caller to check; `--no-pager` changes nothing
  // here (no pager is ever started). Every other option in this place steers Git itself and is refused.
  const dirs: string[] = [];
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '-C') {
      const dir = args[i + 1];
      if (dir === undefined || dir === '') return no('option-without-value');
      dirs.push(dir);
      i += 1;
      continue;
    }
    if (arg === '--no-pager') continue;
    if (arg === '-c' || arg.startsWith('--config-env')) return no('sets-configuration');
    if (arg.startsWith('-')) return no('option-before-the-subcommand');
    break;
  }
  const first = args[i];
  if (first === undefined) return no('no-subcommand');
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(first)) return no('unreadable-subcommand');
  const rest = args.slice(i + 1);

  const done = (kind: GitKind, sub: string, read: Read): GitVerdict =>
    read.ok ? { learnable: true, kind, sub, dirs, ...(printsOwnWords(sub, rest) ? { ownWords: true as const } : {}) } : no(read.why);

  const reading = READ_SPECS[first];
  if (reading !== undefined && Object.hasOwn(READ_SPECS, first)) return done('read', first, readOptions(reading, rest));

  if (first === 'branch') {
    if (onlyListing(rest, BRANCH_LIST_FLAGS, BRANCH_LIST_VALUE_FLAGS, false)) return { learnable: true, kind: 'read', sub: 'branch --list', dirs };
    // Making a branch, or saying which branch it follows. Deleting, renaming, copying and forcing are not on the list.
    const made = readOptions(BRANCH_CREATE, rest);
    if (made.ok && !made.words.every((word) => PLAIN_REF.test(word))) return no('unreadable-name');
    return done('local', 'branch', made);
  }
  if (first === 'tag') {
    if (onlyListing(rest, TAG_LIST_FLAGS, TAG_LIST_VALUE_FLAGS, true)) return { learnable: true, kind: 'read', sub: 'tag --list', dirs };
    return done('local', 'tag', readOptions(TAG_CREATE, rest));
  }
  if (first === 'remote') {
    // Only the listing. Adding, renaming or re-pointing a remote changes where a command goes.
    return rest.every((arg) => arg === '-v' || arg === '--verbose') ? { learnable: true, kind: 'read', sub: 'remote -v', dirs } : no('changes-configuration');
  }
  if (first === 'stash') {
    const second = rest[0];
    if (second === undefined || second.startsWith('-')) return done('local', 'stash', readOptions(STASH_PUSH, rest));
    if (second === 'push' || second === 'save') return done('local', 'stash', readOptions(STASH_PUSH, rest.slice(1)));
    if (second === 'pop' || second === 'apply') return done('local', 'stash', readOptions(STASH_TAKE, rest.slice(1)));
    if (second === 'list') return done('read', 'stash list', readOptions(join(LOG_WALK, DIFF_FORMAT), rest.slice(1)));
    if (second === 'show') return done('read', 'stash show', readOptions(STASH_SHOW, rest.slice(1)));
    // `drop` and `clear` throw a stash away; the others are not known here.
    return no(second === 'drop' || second === 'clear' ? 'discards-work' : 'unknown-subcommand');
  }

  const changing = LOCAL_SPECS[first];
  if (changing !== undefined && Object.hasOwn(LOCAL_SPECS, first)) return done('local', first, readOptions(changing, rest));

  const network = NETWORK_SPECS[first];
  if (network !== undefined && Object.hasOwn(NETWORK_SPECS, first)) {
    const parsed = readOptions(network.spec, rest);
    if (!parsed.ok) return no(parsed.why);
    const [remote, ...refs] = parsed.words;
    if (remote !== undefined && remote === '') return no('unreadable-remote');
    // What is fetched lands under the remote's own names. A mapping written here could overwrite a branch.
    if (!refs.every((ref) => PLAIN_REF.test(ref))) return no('fetch-maps-refs');
    return { learnable: true, kind: network.kind, sub: first, dirs, remote: remote ?? null };
  }
  if (first === 'push') {
    if (options.push !== true) return no('sends');
    const asks = (why: string): GitVerdict => ({ learnable: false, why, push: true });
    const parsed = readOptions(PUSH_SPEC, rest);
    if (!parsed.ok) return asks(parsed.why);
    const [remote, branch, ...more] = parsed.words;
    // Both have to be written out. Without them Git works out where a push goes and what it carries from the
    // repository's settings and from the computer's, which nothing here reads; and "HEAD" is whatever is checked
    // out by the time the command runs.
    if (remote === undefined || remote === '' || branch === undefined) return asks('push-names-no-branch');
    if (more.length > 0) return asks('push-sends-more-than-one');
    if (!isPlainBranchName(branch)) return asks('push-not-one-plain-branch');
    return { learnable: true, kind: 'push', sub: 'push', dirs, remote, branch };
  }
  return no(DISCARDING.has(first) ? 'discards-work' : first === 'clone' ? 'makes-a-repository' : first === 'config' ? 'changes-configuration' : 'unknown-subcommand');
}

/** Subcommands that can throw work away, named so the record says why they were not learned. */
const DISCARDING: ReadonlySet<string> = new Set(['checkout', 'reset', 'restore', 'rebase', 'rm', 'clean', 'gc', 'prune', 'reflog', 'filter-branch', 'filter-repo', 'update-ref']);

/**
 * The labels of the command classifier a learned rule of each kind may live with. Any other label asks: a
 * path outside the bot's folders, a setting changed for the run, and `destructive`, which no kind carries.
 */
export const GIT_KIND_FINDINGS: Readonly<Record<GitKind, readonly string[]>> = {
  read: [],
  local: [],
  fetch: ['network'],
  push: ['publishes', 'network'],
};

/**
 * Every option table, by the words that choose it. For the tests that go through all of them (that a long
 * option never takes the next word, and that Git takes the next word for every short option listed as
 * taking one).
 */
export const GIT_OPTION_TABLES: Readonly<Record<string, OptionSpec>> = {
  ...READ_SPECS,
  ...LOCAL_SPECS,
  branch: BRANCH_CREATE,
  tag: TAG_CREATE,
  stash: STASH_PUSH,
  'stash push': STASH_PUSH,
  'stash pop': STASH_TAKE,
  'stash apply': STASH_TAKE,
  'stash list': join(LOG_WALK, DIFF_FORMAT),
  'stash show': STASH_SHOW,
  ...Object.fromEntries(Object.entries(NETWORK_SPECS).map(([name, entry]) => [name, entry.spec])),
  push: PUSH_SPEC,
};

// ---------------------------------------------------------------------------
// Remote addresses
// ---------------------------------------------------------------------------

/** Whether a word on the command line is a plain remote name, to be looked up, and not an address. */
export function looksLikeRemoteName(word: string): boolean {
  return isRemoteName(word) && !word.includes(':') && !word.includes('/');
}

/**
 * A remote address reduced to "https://host/path" or "ssh://user@host/path", or null when it is not one a
 * learned rule may go to. Only https and ssh are taken: no plain http, no git://, no folder or file on this
 * computer, no bundle, and no address that names a helper program (`ext::…`, `anything::…`). The scheme is part
 * of the result: a rule learned over https is not a rule for ssh, which signs in with other keys and reads
 * other settings.
 *
 * Over ssh the user is part of the place, not only of the sign-in: a path without a leading slash
 * (`user@host:shop`) lies in that user's home folder on the other computer, and two users have two. So the user
 * is kept as written, an address that leaves them out is not taken (who it is would then be decided by settings
 * nothing here has read), and a path from the home folder ("ssh://user@host/~/shop", which is how Git writes the
 * short form out) is another place than the same path from the top of the disk.
 *
 * An address is refused before it is taken apart if it holds anything two programs could read differently: a
 * question mark, a hash sign, a backslash, a blank, a control character, or a percent sign. (Git and the
 * library it fetches with end the host at `?` and `#`; a reader that looks for the last `@` does not, so an
 * address written as "other host, question mark, at sign, known host" would be read here as the known host
 * and fetched from the other.)
 */
export function normaliseRemoteUrl(raw: string): string | null {
  const url = raw;
  // eslint-disable-next-line no-control-regex
  if (url === '' || url.length > 2048 || /[\s\u0000-\u001f\u007f-\u009f?#\\%]/.test(url) || url.includes('::')) return null;
  const clean = (scheme: 'https' | 'ssh', authority: string, path: string): string | null => {
    // At most one "user@", and nothing else odd. Over https a password may stand there; ssh has no such thing.
    const at = authority.lastIndexOf('@');
    const user = at < 0 ? '' : authority.slice(0, at);
    const host = authority.slice(at + 1).toLowerCase();
    if (scheme === 'https' && user !== '' && !/^[A-Za-z0-9._~+-]{1,64}(:[A-Za-z0-9._~+-]{0,256})?$/.test(user)) return null;
    if (scheme === 'ssh' && !/^[A-Za-z0-9._~+][A-Za-z0-9._~+-]{0,63}$/.test(user)) return null;
    if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/.test(host)) return null;
    // Two slashes in front are a path of their own ("//~/shop" is not "~/shop").
    if (path.startsWith('//')) return null;
    let rest = path.replace(/^\//, '').replace(/\/+$/, '');
    // Over https the services take "shop" and "shop.git" as one place. Over ssh the path is one on a disk, where
    // the two can be two repositories, so it stays as written.
    if (scheme === 'https') rest = rest.replace(/([^/])\.git$/, '$1');
    if (rest === '' || rest.split('/').some((piece) => piece === '' || piece === '.' || piece === '..')) return null;
    if (!/^[A-Za-z0-9._~/+@-]+$/.test(rest)) return null;
    return scheme === 'ssh' ? `ssh://${user}@${host}/${rest}` : `https://${host}/${rest}`;
  };
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(url);
  if (scheme !== null) {
    const name = (scheme[1] as string).toLowerCase();
    if (name !== 'https' && name !== 'ssh') return null;
    const after = scheme[2] as string;
    const slash = after.indexOf('/');
    if (slash <= 0) return null;
    return clean(name, after.slice(0, slash), after.slice(slash));
  }
  // The short form of ssh: [user@]host:path. A single letter before the colon is a Windows drive, not a host.
  const short = /^((?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(url);
  if (short !== null && !url.startsWith('/') && !url.startsWith('.') && !/^[A-Za-z]:[\\/]/.test(url)) {
    // Without a slash or a `~` in front, the path starts in the home folder of the user on the other computer.
    const path = short[2] as string;
    // Git drops the first letter of a path whose second is a `~`, whatever the first one is ("x~ada/shop" goes to "~ada/shop").
    if (/^[^/]~/.test(path)) return null;
    return clean('ssh', short[1] as string, /^[/~]/.test(path) ? path : `~/${path}`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Paths on the command line
// ---------------------------------------------------------------------------

/**
 * Whether a word of a Git command line, read as a path, could name a place other than one below the folder
 * the command starts in: rooted (`/x`, `\x`), on a drive (`C:x`), on another computer or a device (`//host`,
 * `\\.\`), in a home folder (`~`), or climbing with `..`. Looked at as text only: nothing is opened. The
 * caller decides what to do with a word that climbs (it may still end inside the bot's folder); the other
 * forms are never inside it by reading alone.
 *
 * Every word is looked at whole, after an `=`, and after the two characters of a short option, because Git
 * takes a path in each of those places (`--file=C:\x`, `-FC:\x`).
 */
export function pathForms(word: string): { rooted: boolean; climbs: string[] } {
  const pieces = new Set<string>([word]);
  const eq = word.indexOf('=');
  if (eq >= 0) pieces.add(word.slice(eq + 1));
  if (/^-[A-Za-z]./.test(word)) pieces.add(word.slice(2));
  // `rev:path` and `rev:./path`: the part after the colon is a path inside the commit, read by Git from its own store.
  let rooted = false;
  const climbs: string[] = [];
  for (const piece of pieces) {
    if (piece === '') continue;
    if (/^[\\/]/.test(piece) || /^[A-Za-z]:/.test(piece) || piece.startsWith('~')) rooted = true;
    if (piece.split(/[\\/]/).includes('..')) climbs.push(piece);
  }
  return { rooted, climbs };
}

// ---------------------------------------------------------------------------
// Configuration files
// ---------------------------------------------------------------------------

export interface GitConfigEntry {
  /** Lower case. */
  section: string;
  /** As written (case matters), or undefined. */
  subsection?: string;
  /** Lower case. */
  key: string;
  /** The value after quotes and escapes; null for a key written without `=` (a boolean "true"). */
  value: string | null;
}

export type GitConfigParse = { ok: true; entries: GitConfigEntry[] } | { ok: false; why: string };

const MAX_CONFIG_CHARS = 1_000_000;

/**
 * Reads a Git configuration file the way Git does, as far as a check needs: sections and subsections, keys
 * without regard to case, quoted values, escapes, comments, and lines continued with a backslash. A file this
 * cannot follow is reported as unreadable; it is never read as "nothing in it".
 */
export function parseGitConfig(text: string): GitConfigParse {
  if (text.length > MAX_CONFIG_CHARS) return { ok: false, why: 'too-long' };
  if (text.includes('\0')) return { ok: false, why: 'not-text' };
  const entries: GitConfigEntry[] = [];
  const src = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, '\n');
  let at = 0;
  let section: string | null = null;
  let subsection: string | undefined;
  const bad = (why: string): GitConfigParse => ({ ok: false, why });

  const skipSpace = (): void => {
    while (at < src.length && (src[at] === ' ' || src[at] === '\t')) at += 1;
  };
  const skipToLineEnd = (): void => {
    while (at < src.length && src[at] !== '\n') at += 1;
  };

  while (at < src.length) {
    const ch = src[at] as string;
    if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r') {
      at += 1;
      continue;
    }
    if (ch === '#' || ch === ';') {
      skipToLineEnd();
      continue;
    }
    if (ch === '[') {
      at += 1;
      let name = '';
      while (at < src.length && /[A-Za-z0-9.-]/.test(src[at] as string)) {
        name += src[at];
        at += 1;
      }
      if (name === '') return bad('section-name');
      let sub: string | undefined;
      skipSpace();
      if (src[at] === '"') {
        at += 1;
        sub = '';
        for (;;) {
          if (at >= src.length || src[at] === '\n') return bad('subsection');
          const c = src[at] as string;
          if (c === '\\') {
            const next = src[at + 1];
            if (next === undefined || next === '\n') return bad('subsection');
            sub += next;
            at += 2;
            continue;
          }
          if (c === '"') {
            at += 1;
            break;
          }
          sub += c;
          at += 1;
        }
        skipSpace();
      }
      if (src[at] !== ']') return bad('section-end');
      at += 1;
      // The old form `[section.subsection]`: the part after the first dot is a subsection, without regard to case.
      const dot = name.indexOf('.');
      if (sub === undefined && dot > 0) {
        section = name.slice(0, dot).toLowerCase();
        subsection = name.slice(dot + 1).toLowerCase();
      } else {
        section = name.toLowerCase();
        subsection = sub;
      }
      continue;
    }
    // A key.
    if (section === null) return bad('key-before-section');
    if (!/[A-Za-z]/.test(ch)) return bad('key-name');
    let key = '';
    while (at < src.length && /[A-Za-z0-9-]/.test(src[at] as string)) {
      key += src[at];
      at += 1;
    }
    skipSpace();
    const entry = (value: string | null): void => {
      entries.push({ section: section as string, ...(subsection !== undefined ? { subsection } : {}), key: key.toLowerCase(), value });
    };
    if (at >= src.length || src[at] === '\n' || src[at] === '#' || src[at] === ';') {
      entry(null);
      skipToLineEnd();
      continue;
    }
    if (src[at] !== '=') return bad('key-without-equals');
    at += 1;
    skipSpace();
    let value = '';
    let quoted = false;
    /** How much of `value` must be kept when trailing blanks are cut: everything that was inside quotes. */
    let keep = 0;
    for (;;) {
      if (at >= src.length) {
        if (quoted) return bad('open-quote');
        break;
      }
      const c = src[at] as string;
      if (c === '\n') {
        if (quoted) return bad('open-quote');
        break;
      }
      if (c === '\\') {
        const next = src[at + 1];
        if (next === undefined) return bad('dangling-backslash');
        if (next === '\n') {
          at += 2;
          continue;
        }
        const mapped = next === 'n' ? '\n' : next === 't' ? '\t' : next === 'b' ? '\b' : next === '"' || next === '\\' ? next : null;
        if (mapped === null) return bad('escape');
        value += mapped;
        keep = value.length;
        at += 2;
        continue;
      }
      if (c === '"') {
        quoted = !quoted;
        keep = value.length;
        at += 1;
        continue;
      }
      if (!quoted && (c === '#' || c === ';')) {
        skipToLineEnd();
        break;
      }
      value += c;
      if (quoted) keep = value.length;
      at += 1;
    }
    entry(value.slice(0, keep) + value.slice(keep).replace(/[ \t\r]+$/, ''));
  }
  return { ok: true, entries };
}

/** A boolean as Git writes one. */
const BOOL = /^(true|false|yes|no|on|off|0|1)?$/i;
const FALSE = /^(false|no|off|0)$/i;

/**
 * The settings a repository may hold and still have a Git command run in it unasked. A setting is here when
 * it is known what it does and that it starts no program, reads no other file, and changes neither where a
 * command goes nor what is thrown away. `check` narrows the values that are harmless; without one any value is.
 *
 * Keyed "section.key", lower case; a section that takes a name (`remote "origin"`) is keyed without it, and
 * `named` says whether a name is required, forbidden or free.
 */
const REPOSITORY_SETTINGS: Readonly<Record<string, { named: boolean; check?: (value: string, name: string) => boolean }>> = {
  'core.repositoryformatversion': { named: false, check: (value) => value === '0' },
  'core.filemode': { named: false, check: (value) => BOOL.test(value) },
  // A repository said to have no working folder is another thing than the one that was looked at.
  'core.bare': { named: false, check: (value) => FALSE.test(value) },
  'core.logallrefupdates': { named: false },
  'core.ignorecase': { named: false, check: (value) => BOOL.test(value) },
  'core.precomposeunicode': { named: false, check: (value) => BOOL.test(value) },
  // Only "false": a link in the working folder is a reason to ask (gitCheck.ts), so a repository that says it
  // wants links made is one in which the next fetch could bring some in.
  'core.symlinks': { named: false, check: (value) => FALSE.test(value) },
  'core.autocrlf': { named: false, check: (value) => /^(true|false|input)$/i.test(value) },
  'core.eol': { named: false, check: (value) => /^(lf|crlf|native)$/i.test(value) },
  'core.safecrlf': { named: false, check: (value) => /^(true|false|warn)$/i.test(value) },
  'core.longpaths': { named: false, check: (value) => BOOL.test(value) },
  'core.quotepath': { named: false, check: (value) => BOOL.test(value) },
  'core.preloadindex': { named: false, check: (value) => BOOL.test(value) },
  'core.untrackedcache': { named: false, check: (value) => /^(true|false|keep)$/i.test(value) },
  'core.fscache': { named: false, check: (value) => BOOL.test(value) },
  'user.name': { named: false },
  'user.email': { named: false },
  'init.defaultbranch': { named: false },
  // The name of the remote counts as much as its address. Git looks an address on the command line up among the
  // names first: with a remote whose name is that very address, the command goes to whatever address the remote
  // itself has. So only a plain name passes, one no address can be mistaken for.
  'remote.url': { named: true, check: (_value, name) => looksLikeRemoteName(name) },
  'remote.pushurl': { named: true, check: (_value, name) => looksLikeRemoteName(name) },
  // Only the mapping `git clone` and `git remote add` write: what is fetched lands under the remote's own name.
  'remote.fetch': { named: true, check: (value, name) => looksLikeRemoteName(name) && value === `+refs/heads/*:refs/remotes/${name}/*` },
  'remote.pushdefault': { named: false, check: (value) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) },
  'branch.remote': { named: true, check: (value) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) },
  'branch.pushremote': { named: true, check: (value) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) },
  'branch.merge': { named: true, check: (value) => /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value) },
  'push.default': { named: false, check: (value) => /^(simple|current|upstream|nothing)$/i.test(value) },
  'push.autosetupremote': { named: false, check: (value) => BOOL.test(value) },
  'push.followtags': { named: false, check: (value) => BOOL.test(value) },
  'pull.ff': { named: false, check: (value) => /^(true|false|only)$/i.test(value) },
  'merge.ff': { named: false, check: (value) => /^(true|false|only)$/i.test(value) },
  'merge.conflictstyle': { named: false, check: (value) => /^(merge|diff3|zdiff3)$/i.test(value) },
  'diff.renames': { named: false, check: (value) => /^(true|false|copies|copy)$/i.test(value) },
  'diff.algorithm': { named: false, check: (value) => /^(myers|minimal|patience|histogram|default)$/i.test(value) },
  'color.ui': { named: false, check: (value) => /^(true|false|auto|always|never)$/i.test(value) },
};

/** The two settings the private home folder may hold: who the commits are by. Anything else there is the bot's writing. */
const HOME_SETTINGS: ReadonlySet<string> = new Set(['user.name', 'user.email']);

/**
 * What stands in the way in a configuration file: one short name per setting that is not on the list for its
 * place, or whose value is not one known to be harmless. An empty list means every setting in it is on the
 * list. `place`: the repository's own `config`, or the files Git reads in the private home folder commands are
 * given, which may say who a commit is by and nothing else.
 */
export function gitConfigProblems(entries: readonly GitConfigEntry[], place: 'repository' | 'home'): string[] {
  const found = new Set<string>();
  for (const { section, subsection, key, value } of entries) {
    const name = `${section}.${key}`;
    if (place === 'home') {
      if (subsection !== undefined || !HOME_SETTINGS.has(name)) found.add(name);
      continue;
    }
    const known = Object.hasOwn(REPOSITORY_SETTINGS, name) ? REPOSITORY_SETTINGS[name] : undefined;
    if (known === undefined || known.named !== (subsection !== undefined)) {
      found.add(name);
      continue;
    }
    // A key without a value is "true". A value with a line end or a control character in it is not a value to judge.
    const text = value ?? 'true';
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(text) || (known.check !== undefined && !known.check(text, subsection ?? ''))) found.add(`${name} (its value)`);
  }
  return [...found].sort();
}

/** Built-in names a `.gitattributes` line may give to `diff=`: they only choose how a hunk header is found. */
const BUILTIN_DIFF_DRIVERS: ReadonlySet<string> = new Set([
  'ada', 'bash', 'bibtex', 'cpp', 'csharp', 'css', 'dts', 'elixir', 'fortran', 'fountain', 'golang', 'html', 'java', 'kotlin', 'markdown', 'matlab', 'objc', 'pascal', 'perl', 'php', 'python', 'ruby', 'rust', 'scheme', 'tex',
]);
const BUILTIN_MERGE_DRIVERS: ReadonlySet<string> = new Set(['text', 'binary', 'union']);

/** Attributes that only say how Git itself treats a file, each with the values that are harmless. Null: no value (set or unset only). */
const HARMLESS_ATTRIBUTES: Readonly<Record<string, ((value: string) => boolean) | null>> = {
  text: (value) => value === 'auto',
  eol: (value) => value === 'lf' || value === 'crlf',
  binary: null,
  diff: (value) => BUILTIN_DIFF_DRIVERS.has(value),
  merge: (value) => BUILTIN_MERGE_DRIVERS.has(value),
  whitespace: (value) => /^[a-z0-9,=-]{1,200}$/.test(value),
  delta: null,
  'export-ignore': null,
  'export-subst': null,
  'conflict-marker-size': (value) => /^\d{1,3}$/.test(value),
  'linguist-generated': (value) => /^(true|false)$/.test(value),
  'linguist-vendored': (value) => /^(true|false)$/.test(value),
  'linguist-documentation': (value) => /^(true|false)$/.test(value),
  'linguist-language': (value) => /^[A-Za-z0-9+#.-]{1,60}$/.test(value),
};

/**
 * What stands in the way in an attributes file (`.gitattributes` anywhere in the working folder,
 * `.git/info/attributes`): any attribute that is not on the short list of ones that only say how Git itself
 * treats a file. A filter is never on it, whatever it is called (`lfs` included: it starts a program that
 * talks to an address of its own), and neither is a diff or merge driver that is not one of Git's own, a
 * macro, or a line this cannot read.
 */
export function gitAttributesProblems(text: string): string[] {
  const found = new Set<string>();
  if (text.length > MAX_CONFIG_CHARS || text.includes('\0')) return ['attributes-unreadable'];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    // A quoted pattern and a macro are forms this does not follow.
    if (line.startsWith('"') || line.startsWith('[')) {
      found.add('attributes-unreadable');
      continue;
    }
    for (const word of line.split(/\s+/).slice(1)) {
      const bare = word.replace(/^[-!]/, '');
      const eq = bare.indexOf('=');
      const name = (eq < 0 ? bare : bare.slice(0, eq)).toLowerCase();
      const value = eq < 0 ? null : bare.slice(eq + 1).toLowerCase();
      const allowed = Object.hasOwn(HARMLESS_ATTRIBUTES, name) ? HARMLESS_ATTRIBUTES[name] : undefined;
      if (allowed === undefined) found.add(name === 'filter' ? 'attributes-filter' : `attributes-${/^[a-z0-9-]{1,40}$/.test(name) ? name : 'unreadable'}`);
      else if (value !== null && (allowed === null || !allowed(value))) found.add(`attributes-${name}`);
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

/** Extensions of the index that say nothing about which entries there are (cache tree, resolve-undo, untracked cache, file monitor). */
const INDEX_EXTENSIONS_WITHOUT_ENTRIES: ReadonlySet<string> = new Set(['TREE', 'REUC', 'UNTR', 'FSMN']);

/**
 * Whether the index of a repository (`.git/index`) records another repository inside this one (a "gitlink",
 * what a submodule is, with or without a `.gitmodules` file). Git starts itself inside such a folder, under
 * that folder's own settings, for commands as plain as `status`. 'unreadable' for an index this cannot follow
 * exactly as Git does: not known is not "none".
 *
 * The entries are stepped through the way Git steps through them (read-cache.c): the length of a name is the
 * number in the entry's flags, and only when that number is at its largest (0xFFF) is the name read up to its
 * NUL. A reader that always looks for the NUL would disagree with Git about where the next entry starts in a
 * file written to make it disagree. Unreadable, among others: another version; a name that does not end where
 * its length says; an extension that holds entries elsewhere (`link`, `sdir`), one that tells Git where to
 * start reading entries (`EOIE`, `IEOT`: Git writes them only where `index.threads` was set by hand), and any
 * extension this does not know; anything left over before the closing checksum.
 */
export function gitIndexGitlinks(bytes: Uint8Array): 'none' | 'some' | 'unreadable' {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = bytes.byteLength;
  // The header, and at the end the checksum of an index with SHA-1 names (another kind of repository is not judged).
  if (size < 12 + 20 || view.getUint32(0) !== 0x44495243) return 'unreadable';
  const version = view.getUint32(4);
  const count = view.getUint32(8);
  if (version < 2 || version > 4 || count > 5_000_000) return 'unreadable';
  const end = size - 20;
  let at = 12;
  let some = false;
  /** Version 4 only: how long the name of the entry before was, of which each entry keeps a part. */
  let previous = 0;
  for (let n = 0; n < count; n += 1) {
    if (at + 62 > end) return 'unreadable';
    const mode = view.getUint32(at + 24);
    const flags = view.getUint16(at + 60);
    // 0160000: a commit of another repository.
    if ((mode & 0o170000) === 0o160000) some = true;
    let name = at + 62;
    if ((flags & 0x4000) !== 0) {
      if (version < 3 || name + 2 > end) return 'unreadable';
      // Git stops at a bit it does not know (only "intent to add" and "skip the working folder" exist).
      if ((view.getUint16(name) & ~0x6000) !== 0) return 'unreadable';
      name += 2;
    }
    const length = flags & 0xfff;
    if (version === 4) {
      // How much of the name before is dropped from its end, in Git's variable-length form; then the rest of the name.
      let strip = 0;
      for (let i = 0; ; i += 1) {
        if (name >= end || i > 4) return 'unreadable';
        const byte = bytes[name] as number;
        name += 1;
        strip = i === 0 ? byte & 0x7f : (strip + 1) * 128 + (byte & 0x7f);
        if ((byte & 0x80) === 0) break;
      }
      const kept = n === 0 ? 0 : previous - strip;
      if (kept < 0) return 'unreadable';
      let rest: number;
      if (length === 0xfff) {
        rest = 0;
        while (name + rest < end && bytes[name + rest] !== 0) rest += 1;
      } else {
        rest = length - kept;
      }
      if (rest < 0 || name + rest >= end || bytes[name + rest] !== 0) return 'unreadable';
      previous = kept + rest;
      at = name + rest + 1;
    } else {
      let len = length;
      if (length === 0xfff) {
        len = 0;
        while (name + len < end && bytes[name + len] !== 0) len += 1;
      }
      if (name + len >= end || bytes[name + len] !== 0) return 'unreadable';
      // The entry is padded with NULs to a multiple of eight bytes, with at least one.
      at += (name - at + len + 8) & ~7;
    }
  }
  if (at > end) return 'unreadable';
  // What follows the entries are extensions, each a four-letter name, a length and that many bytes.
  while (at < end) {
    if (at + 8 > end) return 'unreadable';
    const name = String.fromCharCode(bytes[at] as number, bytes[at + 1] as number, bytes[at + 2] as number, bytes[at + 3] as number);
    if (!INDEX_EXTENSIONS_WITHOUT_ENTRIES.has(name)) return 'unreadable';
    at += 8 + view.getUint32(at + 4);
  }
  if (at !== end) return 'unreadable';
  return some ? 'some' : 'none';
}

/** Every value of one key, in file order. `subsection` undefined means "the key directly under the section". */
export function gitConfigValues(entries: readonly GitConfigEntry[], section: string, subsection: string | undefined, key: string): string[] {
  return entries.filter((entry) => entry.section === section && entry.subsection === subsection && entry.key === key).map((entry) => entry.value ?? '');
}

/**
 * The one address a named remote is fetched from, or null when there is none or more than one (a rule is for
 * one address).
 */
export function remoteAddress(entries: readonly GitConfigEntry[], name: string): string | null {
  const urls = gitConfigValues(entries, 'remote', name, 'url');
  return urls.length === 1 ? (urls[0] as string) : null;
}

/**
 * The one address a named remote is sent to: its address for sending where it has one, else its address. Null
 * where that is not exactly one. An address for sending alone does not make a remote: without a `url` Git would
 * look for older files that describe the remote, and take what to send from them as well.
 */
export function pushAddress(entries: readonly GitConfigEntry[], name: string): string | null {
  const fetched = remoteAddress(entries, name);
  if (fetched === null) return null;
  const own = gitConfigValues(entries, 'remote', name, 'pushurl');
  return own.length === 0 ? fetched : own.length === 1 ? (own[0] as string) : null;
}

/**
 * What in a repository's settings makes a push of one named branch carry something else, or land on another
 * branch, than the command says; null when nothing does.
 */
export function pushConfigProblem(entries: readonly GitConfigEntry[], branch: string): string | null {
  // Tags go along with the branch.
  if (entries.some((entry) => entry.section === 'push' && entry.subsection === undefined && entry.key === 'followtags' && !FALSE.test(entry.value ?? 'true'))) return 'push-sends-tags';
  // With `push.default=upstream` (here, or in the settings of this computer, which are not read) Git sends a
  // branch named on the command line to the branch it follows, whatever that one is called.
  if (gitConfigValues(entries, 'branch', branch, 'merge').some((value) => value !== `refs/heads/${branch}`)) return 'push-lands-on-another-branch';
  return null;
}

/**
 * Whether the file of a branch (`refs/heads/<name>`) holds the name of a commit, and nothing beside it. It may
 * instead say "ref: refs/heads/other": Git then sends to "other", whatever name the command gave. And it may hold
 * nothing but zeros, which to Git means "no commit": a push of that branch then deletes the one on the server.
 */
export function branchFileIsCommit(text: string): boolean {
  return /^[0-9a-f]{40}(?:\r?\n)?$/.test(text) && !/^0+\s*$/.test(text);
}

/** Whether a `packed-refs` file lists this branch, once, with a commit. Listed twice, Git and this reader could take different lines. */
export function packedRefsHave(text: string, branch: string): boolean {
  const wanted = ` refs/heads/${branch}`;
  const listed = text.split('\n').filter((line) => line.trimEnd().endsWith(wanted));
  const only = listed.length === 1 ? (listed[0] as string) : '';
  return only.endsWith(wanted) && branchFileIsCommit(only.slice(0, -wanted.length));
}

/** Whether a `packed-refs` file lists this name at all, upper and lower case not told apart. `name` is what follows "refs/". */
export function packedRefsName(text: string, name: string): boolean {
  const wanted = ` refs/${name}`.toLowerCase();
  return text.toLowerCase().split('\n').some((line) => line.trimEnd().endsWith(wanted));
}

/**
 * The one address a fetch that names no remote can go to; null when there could be more than one, or none. Git
 * takes the remote of the branch that is checked out, else `origin`. Which branch that is stands in `.git/HEAD`
 * and in the file that names, and Git reads both more freely than any second reader would (a blank more or less,
 * one name that points at another, letters that are not text): where the two read them differently, the address
 * looked at is not the one used. So neither file is read here. `origin` and every remote any branch follows must
 * be the same address; then it does not matter which one Git takes. A project with two of them asks unless the
 * command names one ("git fetch origin").
 */
export function unnamedRemoteAddress(entries: readonly GitConfigEntry[]): string | null {
  const followed = entries.filter((entry) => entry.section === 'branch' && entry.subsection !== undefined && entry.key === 'remote').map((entry) => entry.value ?? '');
  const addresses: string[] = [];
  for (const name of new Set(['origin', ...followed])) {
    // A branch may also follow an address written out. The name of a remote is held to the same letters as on the command line.
    const address = isRemoteName(name) ? remoteAddress(entries, name) : name;
    if (address === null) return null;
    addresses.push(address);
  }
  const first = addresses[0] as string;
  if (addresses.every((address) => address === first)) return first;
  const known = normaliseRemoteUrl(first);
  return known !== null && addresses.every((address) => normaliseRemoteUrl(address) === known) ? first : null;
}
