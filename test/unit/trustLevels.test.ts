/**
 * The five levels as the owner meets them: the words on the Bots page and in the chat's "Asking" picker, the
 * question put before the two loosest, what the picker shows for a conversation, the line a bot is told at
 * those levels, and the activity-log lines for a change. What each level lets through is tested with the
 * rule table (approvalRules.test.ts) and the inbox (approvalInbox.test.ts, trifectaGates.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { sessionStateBlock } from '../../src/agent-host/roster/roster';
import { sessionKindOf } from '../../src/agent-host/transcriptStore';
import { PRESET_RULES } from '../../src/main/approvals/rules';
import { trustChanges } from '../../src/main/audit/trustChanges';
import { chatLevelNote, GATE_RISK_COPY, needsTrustConfirmation, PRESET_COPY, PRESET_ORDER, readOnlyBotNote, TRUST_CONFIRM_COPY, withTrustConfirmed } from '../../src/renderer/src/features/bots/botCopy';
import { chatLevel } from '../../src/renderer/src/features/chat/levelModel';
import { AuditInput } from '../../src/shared/audit';
import { BotDefinition, defaultBot } from '../../src/shared/bots';
import { BotTrustLevel, commandsAreContained, commandsFullyContained, levelAtLeast, levelInForce, PermissionPreset, stricterLevel, TRUST_ORDER } from '../../src/shared/sandbox';
import type { RunnerCapabilities } from '../../src/shared/sandbox';
import { isMessagingSession } from '../../src/shared/sessions';

describe('the five levels: order', () => {
  it('lists them from the most careful to the least, everywhere', () => {
    expect(TRUST_ORDER).toEqual(['locked', 'ask', 'auto', 'trusted', 'full']);
    expect(PRESET_ORDER).toEqual(TRUST_ORDER);
    expect([...PermissionPreset.options].sort()).toEqual([...TRUST_ORDER].sort());
  });

  it('knows which of two is stricter, and what a level lets through at least', () => {
    expect(stricterLevel('full', 'trusted')).toBe('trusted');
    expect(stricterLevel('trusted', 'auto')).toBe('auto');
    expect(stricterLevel('locked', 'full')).toBe('locked');
    expect(levelAtLeast('full', 'trusted')).toBe(true);
    expect(levelAtLeast('trusted', 'trusted')).toBe(true);
    expect(levelAtLeast('auto', 'trusted')).toBe(false);
    expect(levelAtLeast('locked', 'ask')).toBe(false);
  });

  it('the level in force: the one chosen for the conversation while the owner is there, the stricter of the two when nobody is', () => {
    for (const bot of TRUST_ORDER) {
      expect(levelInForce(bot, undefined, false)).toBe(bot);
      expect(levelInForce(bot, undefined, true)).toBe(bot);
      for (const chosen of TRUST_ORDER) {
        expect(levelInForce(bot, chosen, false), `${bot}, ${chosen}`).toBe(bot === 'locked' ? 'locked' : chosen);
        expect(levelInForce(bot, chosen, true), `${bot}, ${chosen}, nobody there`).toBe(stricterLevel(bot, chosen));
      }
    }
  });

  it('reads a bot\'s level as "ask" when it is missing or unknown, and never fails on it', () => {
    expect(BotTrustLevel.parse(undefined)).toBe('ask');
    expect(BotTrustLevel.parse('nonsense')).toBe('ask');
    expect(BotTrustLevel.parse('full')).toBe('full');
    expect(BotDefinition.parse({ id: 'b', name: 'B', preset: 'TRUSTED' }).preset).toBe('ask');
  });
});

describe('the container a level relies on', () => {
  const caps = (over: Partial<RunnerCapabilities>): RunnerCapabilities => ({ kind: 'linux-namespaces', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '', ...over });

  it('counts only one that was measured here and holds what a command can read as well as what it can change', () => {
    expect(commandsFullyContained(caps({}))).toBe(true);
    // Writes confined, reads not: enough for a standing yes to count, not enough for a level to let a command run.
    expect(commandsAreContained(caps({ fsReadDenied: false }))).toBe(true);
    expect(commandsFullyContained(caps({ fsReadDenied: false }))).toBe(false);
    for (const over of [{ available: false }, { fsWriteConfined: false }, { verifiedHere: false }]) expect(commandsFullyContained(caps(over)), JSON.stringify(over)).toBe(false);
    expect(commandsFullyContained(null)).toBe(false);
    expect(commandsFullyContained(undefined)).toBe(false);
  });
});

describe('the five levels: the words', () => {
  it('names each level and says in one sentence what runs without asking and what still asks', () => {
    expect(PRESET_ORDER.map((level) => PRESET_COPY[level].label)).toEqual(['Read only', 'Ask for everything', 'Auto inside its folder', 'Trusted', 'Full auto']);
    for (const level of PRESET_ORDER) {
      const { hint } = PRESET_COPY[level];
      // One sentence: a single full stop, at the end.
      expect(hint.endsWith('.'), level).toBe(true);
      expect(hint.slice(0, -1), level).not.toMatch(/[.!?]\s/);
      // In the owner's words, never the program's.
      expect(hint, level).not.toMatch(/\bMCP\b|\bSEC\d|preset|mustAlwaysAsk|classifier|sandbox|trifecta/i);
    }
    for (const level of ['auto', 'trusted', 'full'] as const) {
      expect(PRESET_COPY[level].hint, level).toMatch(/^Without asking, /);
      expect(PRESET_COPY[level].hint, level).toMatch(/; it still asks before /);
    }
    expect(PRESET_COPY.ask.hint).toMatch(/asks you before/);
    expect(PRESET_COPY.locked.hint).toMatch(/nothing else/);
  });

  // The sentences are the table's, said once: a class named in a sentence as running is one the table allows.
  it('keeps the sentences to what the rule table says', () => {
    const says = (level: 'auto' | 'trusted' | 'full', words: RegExp): { runs: boolean; asks: boolean } => {
      const [runs = '', asks = ''] = PRESET_COPY[level].hint.split('; it still asks before ');
      return { runs: words.test(runs), asks: words.test(asks) };
    };
    // "Auto inside its folder": files, the trash and contained commands run; the web and add-ons ask.
    expect(PRESET_RULES.auto).toMatchObject({ write: 'allow', edit: 'allow', delete: 'allow', shell: 'allow', network: 'ask', 'mcp-call': 'ask', 'browser-navigate': 'ask', 'db-write': 'ask', send: 'ask' });
    expect(says('auto', /creates and changes files/)).toEqual({ runs: true, asks: false });
    expect(says('auto', /Recently deleted/)).toEqual({ runs: true, asks: false });
    expect(says('auto', /protective container and show no warning sign/)).toEqual({ runs: true, asks: false });
    for (const words of [/goes online/, /add-on/, /browser/, /database/, /sends anything/, /outside its folder/]) expect(says('auto', words), String(words)).toEqual({ runs: false, asks: true });
    // "Trusted": the web, add-ons, hand-overs, scheduled tasks and plans run; changes outside ask.
    expect(PRESET_RULES.trusted).toMatchObject({ network: 'allow', 'browser-navigate': 'allow', 'mcp-call': 'allow', 'mcp-read': 'allow', delegate: 'allow', handoff: 'allow', schedule: 'allow', plan: 'allow', send: 'ask', 'connector-write': 'ask', 'db-write': 'ask', 'browser-act': 'ask', 'desktop-act': 'ask', 'engine-run': 'ask' });
    for (const words of [/reads and searches the web/, /opens pages in its browser/, /add-on tools/, /hands work to the bots you ticked/, /scheduled tasks/, /plans/]) expect(says('trusted', words), String(words)).toEqual({ runs: true, asks: false });
    for (const words of [/sends a message/, /connection or a database/, /types into a web page/, /controls another app/, /coding program/, /invites people/]) expect(says('trusted', words), String(words)).toEqual({ runs: false, asks: true });
    // "Full auto": those changes run; a message and Git outside the container ask.
    expect(PRESET_RULES.full).toMatchObject({ 'connector-write': 'allow', 'db-write': 'allow', 'browser-act': 'allow', 'engine-run': 'allow', 'desktop-act': 'allow', 'calendar-write': 'allow', send: 'ask' });
    for (const words of [/connections and databases you gave it write access to/, /fills in web pages/, /coding programs/, /your other apps/, /invites people/, /runs Python and Node scripts/, /deletes files by command/, /inside the protective container and while its commands have no internet/]) expect(says('full', words), String(words)).toEqual({ runs: true, asks: false });
    for (const words of [/sends a mail or a message/, /Git outside the protective container/, /deleting its whole folder/, /another warning sign/, /downloads, installs or sends/]) expect(says('full', words), String(words)).toEqual({ runs: false, asks: true });
  });

  it('asks once per bot before "Trusted" and before "Full auto", and for no other level', () => {
    const fresh = defaultBot();
    for (const level of ['locked', 'ask', 'auto'] as const) expect(needsTrustConfirmation(level, fresh), level).toBe(false);
    expect(needsTrustConfirmation('trusted', fresh)).toBe(true);
    expect(needsTrustConfirmation('full', fresh)).toBe(true);
    // A yes to one is not a yes to the other.
    const once = { ...fresh, trustConfirmed: withTrustConfirmed(fresh.trustConfirmed, 'trusted') };
    expect(once.trustConfirmed).toEqual(['trusted']);
    expect(needsTrustConfirmation('trusted', once)).toBe(false);
    expect(needsTrustConfirmation('full', once)).toBe(true);
    const twice = { ...once, trustConfirmed: withTrustConfirmed(withTrustConfirmed(once.trustConfirmed, 'full'), 'full') };
    expect(twice.trustConfirmed).toEqual(['trusted', 'full']);
    expect(needsTrustConfirmation('full', twice)).toBe(false);
    expect(BotDefinition.safeParse(twice).success).toBe(true);
    // No bot to remember it with (a group): asked every time.
    expect(needsTrustConfirmation('trusted', undefined)).toBe(true);
  });

  it('the question names the bot, says what will run unasked and what still asks', () => {
    const trusted = TRUST_CONFIRM_COPY.trusted.question('Bookkeeper');
    expect(trusted).toMatch(/^Set Bookkeeper to Trusted\?/);
    expect(trusted).toMatch(/without asking you first/);
    expect(trusted).toMatch(/still asks before it sends anything/);
    const full = TRUST_CONFIRM_COPY.full.question('Bookkeeper');
    expect(full).toMatch(/^Set Bookkeeper to Full auto\?/);
    expect(full).toMatch(/sending mail or messages/);
    expect([TRUST_CONFIRM_COPY.trusted.yes, TRUST_CONFIRM_COPY.full.yes]).toEqual(['Yes, use Trusted', 'Yes, use Full auto']);
  });

  it('the risk box says what it does, for whom, and what it does not change', () => {
    expect(GATE_RISK_COPY.label).toBe('I accept this risk for this bot');
    expect(GATE_RISK_COPY.warning).toMatch(/for this bot only and only while it is set to Full auto/);
    expect(GATE_RISK_COPY.warning).toMatch(/written by a stranger/);
    expect(GATE_RISK_COPY.warning).toMatch(/Sending mail or messages .* still ask/);
    expect(GATE_RISK_COPY.warning).toMatch(/activity log/);
  });
});

describe('the chat\'s "Asking" picker', () => {
  const bot = (preset: PermissionPreset): { name: string; preset: PermissionPreset } => ({ name: 'Bookkeeper', preset });

  it('shows the bot\'s level until one is chosen for the chat, so the bot\'s level is always on the page', () => {
    for (const preset of ['ask', 'auto', 'trusted', 'full'] as const) {
      expect(chatLevel({ modeChosen: false, mode: 'ask', bot: bot(preset), group: false }), preset).toEqual({ shown: preset, botLevel: preset, fixed: false, note: null });
    }
  });

  it('shows the chat\'s own level once one was chosen, and names the bot\'s beside it when they differ', () => {
    expect(chatLevel({ modeChosen: true, mode: 'ask', bot: bot('full'), group: false })).toEqual({ shown: 'ask', botLevel: 'full', fixed: false, note: chatLevelNote('Bookkeeper', 'full') });
    expect(chatLevelNote('Bookkeeper', 'full')).toBe('For this chat only. Bookkeeper itself is set to "Full auto".');
    expect(chatLevel({ modeChosen: true, mode: 'trusted', bot: bot('trusted'), group: false }).note).toBeNull();
  });

  it('a read-only bot stays read only whatever a chat chose, and the picker offers nothing', () => {
    expect(chatLevel({ modeChosen: true, mode: 'full', bot: bot('locked'), group: false })).toEqual({ shown: 'locked', botLevel: 'locked', fixed: true, note: readOnlyBotNote('Bookkeeper') });
  });

  it('names no level for a group nobody chose one for, or for a bot that is gone', () => {
    expect(chatLevel({ modeChosen: false, mode: 'ask', bot: bot('full'), group: true })).toEqual({ shown: null, botLevel: null, fixed: false, note: null });
    expect(chatLevel({ modeChosen: true, mode: 'trusted', bot: bot('locked'), group: true })).toEqual({ shown: 'trusted', botLevel: null, fixed: false, note: null });
    expect(chatLevel({ modeChosen: false, mode: 'ask', bot: undefined, group: false }).shown).toBeNull();
  });
});

describe('what a bot is told about its level', () => {
  const ctx = { runKind: 'chat' as const, depth: 0, delegates: [] };
  const helper = { ...defaultBot(), name: 'Helper' };

  it('says nothing at the three levels where the tools\' own words already hold', () => {
    expect(sessionStateBlock(helper, ctx)).not.toContain('- Asking:');
  });

  it('at "Trusted" and "Full auto" says that nobody is asked first, and what still waits for the owner', () => {
    const trusted = sessionStateBlock(helper, { ...ctx, level: 'trusted' });
    expect(trusted).toContain('- Asking: the owner set you to "Trusted".');
    expect(trusted).toMatch(/run without the owner being asked first/);
    // The one exception is named, so a bot does not take "the owner will see it first" for granted (learned trust).
    expect(trusted).toMatch(/Sending anything, and changing anything outside your own folder, still waits for the owner, except a message to a recipient the owner chose to stop being asked about\./);
    const full = sessionStateBlock(helper, { ...ctx, level: 'full' });
    expect(full).toContain('- Asking: the owner set you to "Full auto".');
    expect(full).toMatch(/Be sure of every step that cannot be taken back\./);
    expect(full).toMatch(/Sending mail or a message still waits for the owner, except to a recipient the owner chose to stop being asked about: write every message as if nobody reads it before it goes\./);
  });

  it('never says it to a turn on a messaging platform, or to a bot that only talks', () => {
    expect(sessionStateBlock(helper, { ...ctx, runKind: 'gateway', level: 'full' })).not.toContain('- Asking:');
    expect(sessionStateBlock({ ...helper, chatOnly: true }, { ...ctx, level: 'full' })).not.toContain('- Asking:');
  });
});

describe('conversations with people on a messaging platform', () => {
  it('are told apart by the same names the agent host gives them', () => {
    for (const id of ['discord-1', 'telegram-abc', 'slack-C01']) {
      expect(isMessagingSession(id), id).toBe(true);
      expect(sessionKindOf(id), id).toBe('gateway');
    }
    for (const id of ['chat-1', 'routine-x', 'sub-1', 'task-1', 'group-1', 'flow-1', 'Discord-1', 'my-discord-1', '']) {
      expect(isMessagingSession(id), id).toBe(false);
      expect(sessionKindOf(id), id).not.toBe('gateway');
    }
    expect(isMessagingSession(undefined)).toBe(false);
  });
});

describe('every change of a bot\'s level, and of the risk box, is an activity-log line', () => {
  const bot = (id: string, preset: PermissionPreset, acceptsGateRisk?: boolean): { id: string; preset: PermissionPreset; acceptsGateRisk?: boolean } => ({ id, preset, ...(acceptsGateRisk !== undefined ? { acceptsGateRisk } : {}) });

  it('writes one line when a level changes, in either direction, and none when nothing did', () => {
    const before = [bot('assistant', 'ask'), bot('clerk', 'full')];
    expect(trustChanges(before, before)).toEqual([]);
    const lines = trustChanges(before, [bot('assistant', 'trusted'), bot('clerk', 'auto')]);
    expect(lines).toEqual([
      { kind: 'grant', botId: 'assistant', action: 'trust-level', status: 'changed', resource: 'bot assistant', detail: 'ask -> trusted' },
      { kind: 'grant', botId: 'clerk', action: 'trust-level', status: 'changed', resource: 'bot clerk', detail: 'full -> auto' },
    ]);
    for (const line of lines) expect(AuditInput.safeParse(line).success).toBe(true);
  });

  it('writes a line when the risk is accepted and when that is taken back', () => {
    const on = trustChanges([bot('clerk', 'full')], [bot('clerk', 'full', true)]);
    expect(on).toMatchObject([{ kind: 'grant', botId: 'clerk', action: 'gate-risk', status: 'accepted', resource: 'bot clerk' }]);
    const off = trustChanges([bot('clerk', 'full', true)], [bot('clerk', 'full')]);
    expect(off).toMatchObject([{ kind: 'grant', botId: 'clerk', action: 'gate-risk', status: 'withdrawn' }]);
    // Leaving "Full auto" takes the box with it: both are written.
    expect(trustChanges([bot('clerk', 'full', true)], [bot('clerk', 'trusted')]).map((line) => [line.action, line.status])).toEqual([
      ['trust-level', 'changed'],
      ['gate-risk', 'withdrawn'],
    ]);
    for (const line of [...on, ...off]) expect(AuditInput.safeParse(line).success).toBe(true);
    expect(trustChanges([bot('clerk', 'full', false)], [bot('clerk', 'full')])).toEqual([]);
  });

  it('a new bot is logged only when it starts above "ask for everything", and a removed one not at all', () => {
    expect(trustChanges([], [bot('helper', 'ask')])).toEqual([]);
    expect(trustChanges([], [bot('helper', 'full', true)]).map((line) => [line.action, line.detail])).toEqual([
      ['trust-level', 'ask -> full (new bot)'],
      ['gate-risk', 'the owner accepted the risky combination for this bot; counts at level full (now full)'],
    ]);
    expect(trustChanges([bot('helper', 'full', true)], [])).toEqual([]);
  });
});
