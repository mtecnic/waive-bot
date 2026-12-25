import { describe, expect, it } from 'vitest';
import {
  atomAuditKey,
  atomCovers,
  atomKey,
  describeAtoms,
  describeHow,
  describeProgress,
  domainAtom,
  isPublicMailDomain,
  LEARN_DEFAULT_COUNT,
  LEARN_HELD_WORDS,
  LEARN_MIN_COUNT,
  LearnedAtom,
  LearningSettings,
  learnWarning,
  mailAtoms,
  mailDomainOf,
  messageAtom,
  normaliseAddress,
  PUBLIC_MAIL_DOMAINS,
} from '../../../src/shared/learnedTrust';
import { Settings } from '../../../src/shared/settings';

type MailAtom = Extract<LearnedAtom, { type: 'mail' }>;
const mail = (to: string, over: Partial<MailAtom> = {}): MailAtom => ({ type: 'mail', mailboxId: 'shop', to, reply: true, attachments: false, ...over });

describe('learned trust: what a mail pattern is', () => {
  it('one atom per recipient, each an exact lower-case address, whatever field it stood in and in whatever order', () => {
    const atoms = mailAtoms({ mailboxId: 'shop', recipients: ['Zed@X.test', 'amy@x.test', 'zed@x.test '], replyInThread: true, attachmentCount: 0 });
    expect(atoms).toEqual([mail('amy@x.test'), mail('zed@x.test')]);
  });

  it('the kind (a reply in a thread, or a new message) and whether files go along are part of the pattern', () => {
    const reply = mailAtoms({ mailboxId: 'shop', recipients: ['a@x.test'], replyInThread: true, attachmentCount: 0 });
    const fresh = mailAtoms({ mailboxId: 'shop', recipients: ['a@x.test'], replyInThread: false, attachmentCount: 0 });
    const files = mailAtoms({ mailboxId: 'shop', recipients: ['a@x.test'], replyInThread: true, attachmentCount: 2 });
    const other = mailAtoms({ mailboxId: 'office', recipients: ['a@x.test'], replyInThread: true, attachmentCount: 0 });
    const keys = [reply, fresh, files, other].map((atoms) => atomKey((atoms as LearnedAtom[])[0] as LearnedAtom));
    expect(new Set(keys).size).toBe(4);
  });

  it('a message with no recipient, or with one that is not a single address, belongs to no pattern', () => {
    expect(mailAtoms({ mailboxId: 'shop', recipients: [], replyInThread: true, attachmentCount: 0 })).toBeNull();
    for (const bad of ['', 'nobody', 'a@', '@x.test', 'a@b@c.test', 'a@x.test, b@x.test', 'a @x.test', '<a@x.test>', 'a@x.test;b@y.test']) {
      expect(mailAtoms({ mailboxId: 'shop', recipients: ['ok@x.test', bad], replyInThread: true, attachmentCount: 0 }), bad).toBeNull();
      expect(normaliseAddress(bad), bad).toBeNull();
    }
    expect(mailAtoms({ mailboxId: 'shop', recipients: Array.from({ length: 101 }, (_, i) => `p${i}@x.test`), replyInThread: true, attachmentCount: 0 })).toBeNull();
  });

  it('a rule covers exactly its recipient: not a look-alike, not another mailbox, not a longer address that ends the same', () => {
    const rule = mail('dana@supplier.test');
    expect(atomCovers(rule, mail('dana@supplier.test'))).toBe(true);
    for (const other of ['dana@supplier.test.evil.test', 'xdana@supplier.test', 'dana@supplier.tes', 'dana+x@supplier.test', 'bo@supplier.test']) expect(atomCovers(rule, mail(other)), other).toBe(false);
    expect(atomCovers(rule, mail('dana@supplier.test', { mailboxId: 'office' }))).toBe(false);
  });

  it('a rule for replies does not cover a new message; a rule for new messages covers a reply as well', () => {
    expect(atomCovers(mail('a@x.test', { reply: true }), mail('a@x.test', { reply: false }))).toBe(false);
    expect(atomCovers(mail('a@x.test', { reply: false }), mail('a@x.test', { reply: true }))).toBe(true);
    expect(atomCovers(mail('a@x.test', { reply: false }), mail('a@x.test', { reply: false }))).toBe(true);
  });

  it('a rule learned without attachments never covers a message with one; one learned with them covers both', () => {
    expect(atomCovers(mail('a@x.test'), mail('a@x.test', { attachments: true }))).toBe(false);
    expect(atomCovers(mail('a@x.test', { attachments: true }), mail('a@x.test', { attachments: true }))).toBe(true);
    expect(atomCovers(mail('a@x.test', { attachments: true }), mail('a@x.test'))).toBe(true);
  });

  it('"anyone at a domain" covers every address at exactly that domain, and no subdomain, parent or look-alike', () => {
    const rule = mail('@supplier.test');
    for (const yes of ['dana@supplier.test', 'bo@supplier.test']) expect(atomCovers(rule, mail(yes)), yes).toBe(true);
    for (const not of ['dana@mail.supplier.test', 'dana@supplier.test.evil.test', 'dana@xsupplier.test', 'dana@test', 'supplier.test@elsewhere.test']) expect(atomCovers(rule, mail(not)), not).toBe(false);
    // What is asked for is always an address; a domain is never "covered" as such.
    expect(atomCovers(rule, mail('@supplier.test'))).toBe(false);
    expect(atomCovers(mail('dana@supplier.test'), mail('@supplier.test'))).toBe(false);
  });

  it('the domain choice exists only for domains that are not public mail providers, and never for something that is no domain', () => {
    expect(domainAtom(mail('dana@supplier.test'))).toEqual(mail('@supplier.test'));
    expect(domainAtom(mail('Dana@Supplier.Test'.toLowerCase(), { reply: false, attachments: true }))).toEqual(mail('@supplier.test', { reply: false, attachments: true }));
    for (const provider of ['gmail.com', 'outlook.com', 'yahoo.com', 'icloud.com', 'gmx.de', 'web.de', 'proton.me', 'hotmail.com', 'aol.com']) {
      expect(isPublicMailDomain(provider), provider).toBe(true);
      expect(isPublicMailDomain(provider.toUpperCase()), provider).toBe(true);
      expect(domainAtom(mail(`someone@${provider}`)), provider).toBeNull();
    }
    expect(PUBLIC_MAIL_DOMAINS.size).toBeGreaterThan(40);
    expect(domainAtom(mail('@supplier.test'))).toBeNull();
    expect(domainAtom(mail('a@localhost'))).toBeNull();
    expect(domainAtom({ type: 'git', repo: '/w', kind: 'read' })).toBeNull();
    expect(mailDomainOf('A@B.Test')).toBe('b.test');
    expect(mailDomainOf('nobody')).toBe('');
  });
});

describe('learned trust: messages and Git patterns', () => {
  it('a message pattern is one platform and one place on it, never the platform as a whole', () => {
    expect(messageAtom('Slack', 'C0123')).toEqual({ type: 'message', platform: 'slack', destination: 'C0123' });
    expect(atomCovers({ type: 'message', platform: 'slack', destination: 'C0123' }, { type: 'message', platform: 'slack', destination: 'C0123' })).toBe(true);
    expect(atomCovers({ type: 'message', platform: 'slack', destination: 'C0123' }, { type: 'message', platform: 'slack', destination: 'C0124' })).toBe(false);
    expect(atomCovers({ type: 'message', platform: 'slack', destination: 'C0123' }, { type: 'message', platform: 'discord', destination: 'C0123' })).toBe(false);
    for (const [platform, destination] of [['', 'x'], ['slack', ''], ['slack', 'a b'], ['sl ack', 'x'], ['slack', 'x'.repeat(201)]] as const) expect(messageAtom(platform, destination)).toBeNull();
  });

  it('a Git rule covers the same folder, the same kind and the same address, and nothing else', () => {
    const read: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'read' };
    expect(atomCovers(read, { type: 'git', repo: '/work/site', kind: 'read' })).toBe(true);
    expect(atomCovers(read, { type: 'git', repo: '/work/site', kind: 'local' })).toBe(false);
    expect(atomCovers(read, { type: 'git', repo: '/work/site2', kind: 'read' })).toBe(false);
    expect(atomCovers({ type: 'git', repo: '/work/site', kind: 'local' }, read)).toBe(false);
    const net: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'https://example.test/team/site' };
    expect(atomCovers(net, { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'https://example.test/team/site' })).toBe(true);
    expect(atomCovers(net, { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'https://example.test/other/site' })).toBe(false);
    expect(atomCovers(net, read)).toBe(false);
    // Never across kinds of thing.
    expect(atomCovers(read, mail('a@x.test'))).toBe(false);
  });

  it('no Git kind covers another; sending is a pattern of one address and one branch', () => {
    const read: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'read' };
    const local: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'local' };
    const fetch: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'https://example.test/team/site' };
    const push: LearnedAtom = { ...fetch, kind: 'push', branch: 'main' };
    const elsewhere: LearnedAtom = { ...push, branch: 'release' };
    const away: LearnedAtom = { ...push, remote: 'https://example.test/other/site' };
    const there: LearnedAtom = { ...push, repo: '/work/other' };
    const all = [read, local, fetch, push, elsewhere, away, there];
    for (const one of all) for (const other of all) expect(atomCovers(one, other), `${atomKey(one)} / ${atomKey(other)}`).toBe(one === other);
    expect(new Set(all.map(atomKey)).size).toBe(all.length);
    // What the owner reads before they choose it names every part of it.
    expect(describeAtoms([push], { botName: 'Ada' })).toBe('sending with Git (push), by Ada, of the branch “main” in the folder “site”, to https://example.test/team/site only');
    // And beside it, what the list of parts cannot say. Only a push has such a thing.
    expect(learnWarning([push])).toMatch(/a bot that was tricked could overwrite or delete that branch there, not only add to it, unless the server protects the branch/);
    expect(learnWarning([read, local, fetch])).toBeNull();
    // The kind "network" an earlier build had is not a pattern.
    expect(LearnedAtom.safeParse({ type: 'git', repo: '/w', kind: 'network', remote: 'https://h/p' }).success).toBe(false);
    for (const kind of ['read', 'local', 'fetch']) expect(LearnedAtom.safeParse({ type: 'git', repo: '/w', kind }).success, kind).toBe(true);
  });

  it('M6: how the other computer is reached is part of the address, so a rule learned over https does not cover ssh', () => {
    const https: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'https://example.test/team/site' };
    const ssh: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'ssh://git@example.test/team/site' };
    expect(atomCovers(https, ssh)).toBe(false);
    expect(atomCovers(ssh, https)).toBe(false);
    expect(atomKey(https)).not.toBe(atomKey(ssh));
  });

  it('L5: an address that is not plain printable ASCII belongs to no pattern, so nothing that only looks like another address can be learned', () => {
    // A Cyrillic "а" in the name, the same in the domain, a full-width "@", an invisible mark, a line break inside.
    for (const odd of ['d\u0430na@supplier.test', 'dana@suppli\u0435r.test', 'dana\uff20supplier.test', 'dana\u200b@supplier.test', 'dana@supplier.test\u202e', 'da\nna@supplier.test', 'dana@m\u00fcller.test']) {
      expect(normaliseAddress(odd), JSON.stringify(odd)).toBeNull();
      expect(mailAtoms({ mailboxId: 'shop', recipients: ['ok@x.test', odd], replyInThread: true, attachmentCount: 0 }), JSON.stringify(odd)).toBeNull();
    }
    expect(normaliseAddress('Dana.O+tag@Supplier.Test')).toBe('dana.o+tag@supplier.test');
  });

  it('the name in the activity log says the kind and never who a mail rule is for', () => {
    expect(atomAuditKey(mail('dana@supplier.test'))).toBe('learned:mail:reply:plain:address:shop');
    expect(atomAuditKey(mail('@supplier.test', { reply: false, attachments: true }))).toBe('learned:mail:new:files:domain:shop');
    expect(atomAuditKey(mail('dana@supplier.test'))).not.toContain('dana');
    expect(atomAuditKey({ type: 'git', repo: '/work/site', kind: 'fetch', remote: 'https://example.test/a/b' })).toBe('learned:git:fetch');
  });
});

describe('learned trust: the words on the card', () => {
  const names = { botName: 'Ada', mailboxAddress: (id: string) => (id === 'shop' ? 'owner@shop.test' : undefined) };

  it('says exactly what stops asking, in one phrase', () => {
    expect(describeAtoms([mail('dana@supplier.test')], names)).toBe('replies from Ada (sent from owner@shop.test) to dana@supplier.test in existing threads, without attachments');
    // L6: several recipients are several rules, and the words say so.
    expect(describeAtoms([mail('a@x.test', { reply: false }), mail('b@y.test', { reply: false })], names)).toBe('messages from Ada (sent from owner@shop.test) to a@x.test and b@y.test, new ones and replies (each of these addresses by itself as well), without attachments');
    expect(describeAtoms([mail('a@x.test')], names)).not.toContain('by itself');
    expect(describeAtoms([mail('@supplier.test', { attachments: true })], { botName: 'Ada' })).toBe('replies from Ada to anyone at supplier.test in existing threads, with or without attachments from the bot’s own folder');
    expect(describeAtoms([{ type: 'git', repo: '/home/me/work/site', kind: 'read' }], names)).toBe('Git commands that only look (status, log, diff and the like) from Ada in the folder “site”');
    expect(describeAtoms([{ type: 'git', repo: 'C:\\work\\site', kind: 'fetch', remote: 'https://example.test/team/site' }], names)).toBe('Git commands that fetch from another computer (fetch, pull) from Ada in the folder “site”, from https://example.test/team/site only');
    expect(describeAtoms([{ type: 'git', repo: '/work/site', kind: 'fetch', remote: 'ssh://git@example.test/team/site' }], names)).toContain('in the folder “site”, from ssh://git@example.test/team/site only');
    expect(describeAtoms([{ type: 'git', repo: '/work/site', kind: 'local' }], names)).toContain('without throwing anything away');
    expect(describeAtoms([], names)).toBe('');
  });

  it('says how far along the count is, and what happens at the end', () => {
    expect(describeProgress({ count: 2, needed: 3, offered: false })).toBe('Allowed twice in a row; after one more you can stop being asked.');
    expect(describeProgress({ count: 1, needed: 3, offered: false })).toBe('Allowed once in a row; after 2 more you can stop being asked.');
    expect(describeProgress({ count: 3, needed: 3, offered: true })).toBe('You have allowed this 3 times in a row.');
    expect(describeProgress({ count: 2, needed: 3, offered: false, automatic: true })).toBe('Allowed twice in a row; after one more the app stops asking for this by itself and tells you.');
    expect(describeProgress({ count: 0, needed: 2, offered: false })).toBe('If you allow this twice in a row, you can stop being asked.');
  });

  it('has fixed words for every reason a covered request still asks, and for how a rule came about', () => {
    expect(Object.keys(LEARN_HELD_WORDS).sort()).toEqual(['counts-unreadable', 'daily-cap', 'folder-in-use', 'risky-combination', 'untrusted-content', 'window-away']);
    for (const words of Object.values(LEARN_HELD_WORDS)) expect(words).toMatch(/^You stopped being asked for this, but /);
    expect(describeHow({ how: 'offered' })).toContain('Allow and stop asking for this');
    expect(describeHow({ how: 'full-auto' })).toContain('Full auto');
  });
});

describe('learned trust: the settings', () => {
  it('is on by default, takes three answers, and never fewer than two', () => {
    expect(LEARN_DEFAULT_COUNT).toBe(3);
    expect(LEARN_MIN_COUNT).toBe(2);
    expect(Settings.parse({}).approvals.learning).toEqual({ enabled: true, count: 3, gitPush: false, gitAlone: false });
    expect(LearningSettings.safeParse({ count: 1 }).success).toBe(false);
    expect(LearningSettings.safeParse({ count: 2 }).success).toBe(true);
    expect(LearningSettings.safeParse({ count: 21 }).success).toBe(false);
    expect(LearningSettings.parse({ enabled: false })).toEqual({ enabled: false, count: 3, gitPush: false, gitAlone: false });
  });

  it('a settings file from before learned trust reads unchanged, and a bot learns unless it was switched off for it', () => {
    const old = Settings.parse({ approvals: { expiryMinutes: 60 } });
    expect(old.approvals).toEqual({ expiryMinutes: 60, learning: { enabled: true, count: 3, gitPush: false, gitAlone: false } });
    expect(old.bots[0]?.learnsTrust).toBeUndefined();
    const off = Settings.parse({ bots: [{ ...old.bots[0], learnsTrust: false }] });
    expect(off.bots[0]?.learnsTrust).toBe(false);
  });

  it('every atom has a shape the store accepts back, and nothing else has', () => {
    expect(LearnedAtom.safeParse(mail('a@x.test')).success).toBe(true);
    expect(LearnedAtom.safeParse({ type: 'git', repo: '/w', kind: 'fetch', remote: 'https://h/p' }).success).toBe(true);
    expect(LearnedAtom.safeParse({ type: 'git', repo: '/w', kind: 'anything' }).success).toBe(false);
    expect(LearnedAtom.safeParse({ type: 'mail', mailboxId: 'shop', to: 'a@x.test' }).success).toBe(false);
    expect(LearnedAtom.safeParse({ type: 'everything' }).success).toBe(false);
  });
});
