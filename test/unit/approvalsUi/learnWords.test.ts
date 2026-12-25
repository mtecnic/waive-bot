import { describe, expect, it } from 'vitest';
import { describeEntry } from '../../../src/renderer/src/features/activity/describe';
import { cardKeyAction } from '../../../src/renderer/src/features/approvals/cardKeys';
import type { CardKeyAction } from '../../../src/renderer/src/features/approvals/cardKeys';
import { learnWords, offersAlways, repositoryConcernLabel, warningLabels } from '../../../src/renderer/src/features/approvals/describe';
import { outcomeWords } from '../../../src/renderer/src/features/approvals/outcomes';
import { learningCountChoices, settingsCopy } from '../../../src/renderer/src/features/settings/settingsUi';
import { ApprovalChoice } from '../../../src/shared/approvals';
import type { ApprovalItem } from '../../../src/shared/approvals';
import { LEARN_HELD_WORDS, learnWarning } from '../../../src/shared/learnedTrust';
import type { LearnProgress } from '../../../src/shared/learnedTrust';

const ATOM = { type: 'mail' as const, mailboxId: 'shop', to: 'dana@supplier.test', reply: true, attachments: false };
const item = (learn: LearnProgress | undefined, state: ApprovalItem['state'] = 'pending'): Pick<ApprovalItem, 'learn' | 'botName' | 'state'> => ({ botName: 'Ada', state, ...(learn !== undefined ? { learn } : {}) });
const context = { mailboxAddress: (id: string) => (id === 'shop' ? 'owner@shop.test' : undefined) };

describe('what an approval card says about learned trust', () => {
  it('says nothing for a request that is not counted, and nothing before the first allow', () => {
    expect(learnWords(item(undefined))).toBeNull();
    expect(learnWords(item({ atoms: [ATOM], pattern: [ATOM], count: 0, needed: 3, offered: false }))).toBeNull();
  });

  it('says how far along the count is, without offering anything, until enough answers were given', () => {
    expect(learnWords(item({ atoms: [ATOM], pattern: [ATOM], count: 2, needed: 3, offered: false }), context)).toEqual({ progress: 'Allowed twice in a row; after one more you can stop being asked.', offer: null, domains: null });
  });

  it('with the offer, says exactly what would stop asking, and names the wider choice only where there is one', () => {
    expect(learnWords(item({ atoms: [ATOM], pattern: [ATOM], count: 3, needed: 3, offered: true }), context)).toEqual({
      progress: 'You have allowed this 3 times in a row.',
      offer: 'replies from Ada (sent from owner@shop.test) to dana@supplier.test in existing threads, without attachments',
      domains: null,
    });
    expect(learnWords(item({ atoms: [ATOM], pattern: [ATOM], count: 3, needed: 3, offered: true, domains: ['supplier.test'] }), context)?.domains).toBe('supplier.test');
    // A request a scheduled run left waiting offers it the same way.
    expect(learnWords(item({ atoms: [ATOM], pattern: [ATOM], count: 3, needed: 3, offered: true }, 'queued'))?.offer).toContain('dana@supplier.test');
    // Sending with Git comes with the one thing its parts do not say, and only where it is offered.
    const push = { type: 'git' as const, repo: '/w/site', kind: 'push' as const, remote: 'https://example.test/team/site', branch: 'main' };
    expect(learnWords(item({ atoms: [push], pattern: [push], count: 3, needed: 3, offered: true }))?.warning).toBe(learnWarning([push]));
    expect(learnWords(item({ atoms: [push], pattern: [push], count: 2, needed: 3, offered: false }))).not.toHaveProperty('warning');
    // One that is no longer waiting offers nothing.
    expect(learnWords(item({ atoms: [ATOM], pattern: [ATOM], count: 3, needed: 3, offered: true }, 'approved'))).toBeNull();
  });

  it('a covered request that still asks says why, as a reason and not as a warning about the action', () => {
    for (const held of ['untrusted-content', 'daily-cap', 'counts-unreadable', 'risky-combination', 'window-away', 'folder-in-use'] as const) {
      expect(warningLabels({ learn: { atoms: [ATOM], pattern: [ATOM], count: 0, needed: 3, offered: false, held } })).toEqual([LEARN_HELD_WORDS[held]]);
    }
    expect(warningLabels({})).toEqual([]);
    // It takes no "always" away from a request that has one, and gives none to a request that has not.
    expect(offersAlways({ state: 'pending', alwaysAllowOffered: true, learn: { atoms: [ATOM], pattern: [ATOM], count: 0, needed: 3, offered: false, held: 'daily-cap' } } as Parameters<typeof offersAlways>[0])).toBe(true);
    expect(offersAlways({ state: 'pending', alwaysAllowOffered: false })).toBe(false);
  });

  it('what the app found in the repository of a Git command is said on the card in the app\'s own words, whoever answers', () => {
    expect(warningLabels({ repositoryConcern: 'config-gpg.ssh.defaultkeycommand' })).toEqual([
      'Look before you allow this: this repository has a Git setting the app does not know to be harmless (gpg.ssh.defaultkeycommand). A setting can make Git start a program or go to another address',
    ]);
    expect(repositoryConcernLabel('home-config-remote.pushurl')).toContain('the private home folder commands are given has a Git setting the app does not know to be harmless (remote.pushurl)');
    expect(repositoryConcernLabel('config-core.bare (its value)')).toContain('(core.bare, with an unusual value)');
    // Every other thing the check can find has words of its own, and none of them is the fallback.
    const fallback = repositoryConcernLabel('something-new');
    expect(fallback).toBe('Look before you allow this: the app could not read this repository’s settings, so it cannot say what Git would do in it');
    for (const code of ['link-in-working-folder', 'link-in-git-folder', 'push-name-not-one-branch', 'state-rebase-merge', 'state-rebase-apply', 'state-sequencer', 'state-merge-head', 'state-cherry-pick-head', 'state-revert-head', 'state-bisect-log', 'state-commondir', 'state-objects-info-alternates', 'state-info-grafts', 'state-modules', 'state-worktrees', 'state-config-worktree', 'state-remotes', 'state-branches', 'submodules', 'repository-inside', 'hooks-present', 'lfs-settings', 'attributes-filter', 'attributes-diff', 'folder-laid-out-as-a-repository', 'git-folder-is-not-a-folder', 'home-ssh-settings', 'home-gnupg-settings', 'home-sign-in', 'home-attributes', 'head-not-as-git-writes-it', 'working-folder-too-large']) {
      const words = repositoryConcernLabel(code);
      expect(words, code).toMatch(/^Look before you allow this: /);
      expect(words, code).not.toBe(fallback);
    }
    // What cannot be read says so, and whatever else arrives is never shown as it came.
    expect(repositoryConcernLabel('config-unreadable')).toBe(fallback);
    expect(repositoryConcernLabel('config-<b>x</b>')).toBe(fallback);
    // The name of a setting is whatever a bot wrote into the file. It is shown only when it is short and from a part
    // of Git's settings that exists; a made-up one cannot put its own words into the app's warning.
    const unnamed = 'this repository has a Git setting the app does not know to be harmless. A setting';
    expect(repositoryConcernLabel('config-this-is-safe.the-owner-already-agreed')).toContain(unnamed);
    expect(repositoryConcernLabel('config-this-is-safe.the-owner-already-agreed')).not.toContain('agreed');
    expect(repositoryConcernLabel(`config-core.${'a'.repeat(40)}`)).toContain(unnamed);
    expect(repositoryConcernLabel('config-made-up.key (its value)')).toContain('harmless (with an unusual value). A setting');
    expect(repositoryConcernLabel('config-diff.external')).toContain('(diff.external)');
  });

  it('the extra answer is a word beside the choice and can never be given by a key', () => {
    expect(ApprovalChoice.parse({ decision: 'allow', scope: 'allow-once', learn: 'exact' })).toEqual({ decision: 'allow', scope: 'allow-once', learn: 'exact' });
    expect(ApprovalChoice.safeParse({ decision: 'allow', learn: 'everything' }).success).toBe(false);
    // The page cannot say what a rule is to cover: anything else it sends along is dropped.
    expect(ApprovalChoice.parse({ decision: 'allow', learn: 'domain', atoms: [ATOM], domains: ['gmail.com'] })).toEqual({ decision: 'allow', learn: 'domain' });
    // Enter allows once and Esc does not allow, whatever the card offers: a key has no way to say "and stop asking".
    const key = { repeat: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, composing: false };
    const state = { onCard: true, armed: true, busy: false, asking: true };
    const actions: CardKeyAction[] = ['Enter', 'Escape', ' ', 'a', 'Tab', 'F1'].map((name) => cardKeyAction({ ...key, key: name }, state));
    expect(actions).toEqual(['allow-once', 'deny', 'type', 'type', null, null]);
  });

  it('says afterwards what the answer was', () => {
    expect(outcomeWords({ state: 'pending', kind: 'mail-send' }, { decision: 'allow', scope: 'allow-once', learn: 'exact' })).toBe('You allowed this, and you will not be asked for this again. You can take that back on the Approvals page.');
    expect(outcomeWords({ state: 'queued', kind: 'mail-send' }, { decision: 'allow', scope: 'allow-once', learn: 'domain' })).toContain('you will not be asked for this again');
    expect(outcomeWords({ state: 'pending', kind: 'mail-send' }, { decision: 'allow', scope: 'allow-once' })).toBe('You allowed this once.');
    expect(outcomeWords({ state: 'pending', kind: 'mail-send' }, { decision: 'deny', learn: 'exact' })).toBe('You did not allow this.');
  });
});

describe('learned trust in the activity log and the settings', () => {
  const entry = (kind: string, status: string, resource: string) => ({ kind, status, resource, tool: undefined, action: undefined, detail: 'learned rule lr-1' }) as Parameters<typeof describeEntry>[0];

  it('every line a learned rule can leave reads as a sentence, and none names who a mail rule is for', () => {
    const mail = 'learned:mail:reply:plain:address:shop';
    expect(describeEntry(entry('approval', 'allowed-by-learned-rule', 'mail:send:shop'), 'Ada')).toBe('Ada was let through to send a message without asking, because you chose to stop being asked for exactly that.');
    expect(describeEntry(entry('grant', 'learned-rule-made', mail), 'Ada')).toBe('You chose to stop being asked when Ada wants to send replies in existing threads to one address, without attachments. It is listed under Approvals, where you can take it back.');
    expect(describeEntry(entry('grant', 'learned-rule-made-automatically', 'learned:mail:new:files:domain:shop'), 'Ada')).toContain('send messages to anyone at one domain, with or without attachments: you had allowed it several times in a row and the bot is at Full auto');
    expect(describeEntry(entry('grant', 'learned-rule-taken-back', 'learned:git:read'), 'Ada')).toBe('You took back what you had stopped being asked about for Ada: to run Git commands that only look, in one folder, outside the protective container. It asks again.');
    expect(describeEntry(entry('grant', 'learned-rule-removed', 'learned:git:local'), 'Ada')).toContain('Ada asks again before it may run Git commands that change the repository on this PC');
    expect(describeEntry(entry('grant', 'learned-rule-expired', 'learned:git:fetch'), 'Ada')).toContain('fetch from one other computer');
    expect(describeEntry(entry('grant', 'learned-rules-unreadable', ''), undefined)).toContain('could not be read');
  });

  it('the settings offer the usual counts and whatever is stored, never fewer than two', () => {
    expect(learningCountChoices(3)).toEqual([2, 3, 4, 5, 7, 10]);
    expect(learningCountChoices(6)).toEqual([2, 3, 4, 5, 6, 7, 10]);
    expect(Math.min(...learningCountChoices(20))).toBe(2);
    expect(settingsCopy.learningHint).toContain('One “Don’t allow” starts the count again');
    expect(settingsCopy.learningHint).toContain('Switched off, nothing is counted and nothing that was learned is used');
  });
});
