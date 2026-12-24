import { describe, expect, it } from 'vitest';
import { effectivePolicy } from '../../../src/agent-host/gateway/policy';
import { ALL_MESSAGES_STEPS, APPROVALS_IN_DM_COPY, APPROVALS_ON_TELEGRAM_COPY, BEHAVIOUR_COPY, PLATFORM_COPY, gatewayCopy } from '../../../src/renderer/src/features/gateway/gatewayCopy';
import {
  allowToolsOf,
  approvalsInDmOf,
  behaviourOf,
  discordWithoutPerson,
  grantableTools,
  ownerOf,
  peopleOf,
  placesOf,
  platformBot,
  PLATFORMS,
  PRESETS,
  recapNeedsOwner,
  cardFacts,
  summaryLine,
  withAllowTools,
  withApprovalsInDm,
  withBehaviourEdit,
  withOwner,
  withoutPerson,
  withPreset,
  withPersonTier,
  withPersonTool,
  withPlaceAllowed,
  withPlatformBot,
  withPlaceTier,
} from '../../../src/renderer/src/features/gateway/model';
import type { GatewayPlatform } from '../../../src/shared/gateway';
import { isAllowedExternalUrl } from '../../../src/shared/externalLinks';
import { Settings } from '../../../src/shared/settings';

/** What the Messaging page shows and writes, checked against what the host then decides. */

const PERSON = '600000000000000001';
const PLACE = '200000000000000001';

function start(platform: GatewayPlatform): Settings {
  const section =
    platform === 'discord'
      ? { enabled: true, allowedUserIds: [PERSON], allowedUserNames: { [PERSON]: 'Olivia' } }
      : { enabled: true, senders: [{ userId: PERSON, name: 'Olivia', approvedAt: '2026-01-01T00:00:00.000Z' }] };
  return Settings.parse({ integrations: { [platform]: section } });
}

function decide(settings: Settings, platform: GatewayPlatform, where: 'dm' | 'place') {
  const sender = { id: PERSON, name: 'x', isBot: false };
  return effectivePolicy({
    settings,
    platform,
    inbound: where === 'dm' ? { kind: 'dm', sender, conversationId: 'D1', target: { channelId: 'D1' } } : { kind: 'mention', sender, conversationId: PLACE, target: { channelId: PLACE } },
    defaultBotId: 'assistant',
    botTools: () => settings.bots[0]?.tools ?? [],
    toolEffect: (name) => (name === 'read_file' ? 'read' : name === 'write_file' ? 'write' : undefined),
  });
}

describe.each(PLATFORMS)('the Messaging page on %s', (platform) => {
  it('starts with tools off and everyone chat-only', () => {
    const settings = start(platform);
    expect(allowToolsOf(settings, platform)).toBe(false);
    expect(peopleOf(settings, platform)).toMatchObject([{ userId: PERSON, name: 'Olivia', policy: { tier: 'chat', tools: [] }, effective: { tier: 'chat' } }]);
    expect(summaryLine(settings, platform, 'X')).toBe(`X: on, answered by ${settings.bots[0]?.name ?? ''}; 1 person allowed; tools for people there off`);
    // The platform's own card says the same without its name and the on or off, which the card shows beside it.
    expect(cardFacts(settings, platform)).toBe(`Answered by ${settings.bots[0]?.name ?? ''}; 1 person allowed; tools for people there off`);
  });

  it('the owner chooses which bot answers there, and the host answers with that bot and offers only its tools', () => {
    const base = start(platform);
    let settings = Settings.parse({
      ...base,
      bots: [
        { id: 'assistant', name: 'Assistant', tools: ['read_file', 'write_file'] },
        { id: 'front-desk', name: 'Front desk', tools: ['read_file'] },
      ],
    });
    // Nothing chosen: the default bot.
    expect(platformBot(settings, platform)?.id).toBe('assistant');
    const host = (current: Settings) =>
      effectivePolicy({
        settings: current,
        platform,
        inbound: { kind: 'dm', sender: { id: PERSON, name: 'x', isBot: false }, conversationId: 'D1', target: { channelId: 'D1' } },
        defaultBotId: 'assistant',
        botTools: (botId) => current.bots.find((bot) => bot.id === botId)?.tools ?? [],
        botExists: (botId) => current.bots.some((bot) => bot.id === botId),
        toolEffect: (name) => (name === 'read_file' ? 'read' : 'write'),
      });
    expect(host(settings).botId).toBe('assistant');

    settings = Settings.parse(withPlatformBot(settings, platform, 'front-desk'));
    expect(settings.integrations[platform].botId).toBe('front-desk');
    expect(platformBot(settings, platform)?.name).toBe('Front desk');
    expect(summaryLine(settings, platform, 'X')).toContain('answered by Front desk');
    expect(host(settings).botId).toBe('front-desk');
    // What can be ticked for a person is the answering bot's own list, and the host never offers more than that.
    expect(grantableTools(settings, platform, { tier: 'act', tools: [] })).toEqual(['read_file']);
    settings = Settings.parse(withAllowTools(withPersonTool(withPersonTier(settings, platform, PERSON, 'act'), platform, PERSON, 'write_file', true), platform, true));
    expect(host(settings)).toMatchObject({ botId: 'front-desk' });
    expect(host(settings).toolNames).not.toContain('write_file');

    // Back to the default bot is stored as "no choice"; a bot that does not exist is not stored at all.
    settings = Settings.parse(withPlatformBot(settings, platform, 'assistant'));
    expect(settings.integrations[platform].botId).toBeUndefined();
    expect(Settings.parse(withPlatformBot(settings, platform, 'nobody')).integrations[platform].botId).toBeUndefined();
    // Other platforms are untouched.
    for (const other of PLATFORMS.filter((p) => p !== platform)) expect(Settings.parse(withPlatformBot(settings, platform, 'front-desk')).integrations[other].botId).toBeUndefined();
  });

  it('a tier and ticked tools do nothing until the switch is on, and then exactly what was ticked is offered', () => {
    let settings = withPersonTool(withPersonTier(start(platform), platform, PERSON, 'act'), platform, PERSON, 'write_file', true);
    settings = Settings.parse(settings);
    expect(peopleOf(settings, platform)[0]).toMatchObject({ policy: { tier: 'act', tools: ['write_file'] }, effective: { tier: 'chat', tools: [] } });
    expect(decide(settings, platform, 'dm')).toMatchObject({ tier: 'chat', toolNames: [] });

    settings = Settings.parse(withAllowTools(settings, platform, true));
    expect(decide(settings, platform, 'dm')).toMatchObject({ tier: 'act', toolNames: ['write_file'] });
    expect(summaryLine(settings, platform, 'X')).toContain('(some may do more than chat)');

    // Unticking is unticking; ticking twice is not twice.
    settings = withPersonTool(withPersonTool(settings, platform, PERSON, 'read_file', true), platform, PERSON, 'read_file', true);
    expect(peopleOf(settings, platform)[0]?.policy.tools).toEqual(['write_file', 'read_file']);
    settings = Settings.parse(withPersonTool(settings, platform, PERSON, 'write_file', false));
    expect(decide(settings, platform, 'dm')).toMatchObject({ tier: 'act', toolNames: ['read_file'] });
    expect(Settings.parse(withAllowTools(settings, platform, false)).integrations[platform].allowTools).toBe(false);
  });

  it('only offers the answering bot own tools for ticking', () => {
    const settings = start(platform);
    expect(grantableTools(settings, platform, { tier: 'act', tools: [] })).toEqual(settings.bots[0]?.tools);
    const talker = Settings.parse({ ...settings, bots: [{ ...settings.bots[0], chatOnly: true }] });
    expect(grantableTools(talker, platform, { tier: 'act', tools: [] })).toEqual([]);
  });

  it('changing what a person may do never approves anyone', () => {
    const settings = withPersonTool(withPersonTier(start(platform), platform, '600000000000000009', 'act'), platform, '600000000000000009', 'write_file', true);
    expect(peopleOf(Settings.parse(settings), platform).map((p) => p.userId)).toEqual([PERSON]);
    expect(JSON.stringify(Settings.parse(settings).integrations[platform])).not.toContain('600000000000000009');
  });

  it('removing a person takes their permissions with them', () => {
    let settings = withAllowTools(withPersonTool(withPersonTier(start(platform), platform, PERSON, 'act'), platform, PERSON, 'write_file', true), platform, true);
    settings = Settings.parse(withoutPerson(settings, platform, PERSON));
    expect(peopleOf(settings, platform)).toEqual([]);
    expect(JSON.stringify(settings.integrations[platform])).not.toContain(PERSON);
    expect(decide(settings, platform, 'dm')).toMatchObject({ allowed: false, reason: 'not-paired' });
  });

  it('lists places the bot has seen, allows one only when ticked, and a place tier caps the person', () => {
    const seen = [{ id: PLACE, name: 'general', group: 'Corner Shop' }];
    let settings = withAllowTools(withPersonTool(withPersonTier(start(platform), platform, PERSON, 'act'), platform, PERSON, 'write_file', true), platform, true);
    if (platform === 'telegram') settings = { ...settings, integrations: { ...settings.integrations, telegram: { ...settings.integrations.telegram, respondInGroups: true } } };
    expect(placesOf(settings, platform, seen)).toMatchObject([{ id: PLACE, allowed: false, policy: { tier: 'chat' } }]);
    expect(decide(Settings.parse(settings), platform, 'place')).toMatchObject({ allowed: false, reason: 'channel-not-allowed' });
    // A tier on a place that is not allowed is not stored.
    expect(placesOf(withPlaceTier(settings, platform, PLACE, 'act'), platform, seen)[0]).toMatchObject({ allowed: false });

    settings = Settings.parse(withPlaceAllowed(settings, platform, { id: PLACE, label: 'general' }, true));
    expect(placesOf(settings, platform, seen)).toMatchObject([{ id: PLACE, allowed: true }]);
    expect(decide(settings, platform, 'place')).toMatchObject({ allowed: true, tier: 'chat' });
    settings = Settings.parse(withPlaceTier(settings, platform, PLACE, 'act'));
    expect(decide(settings, platform, 'place')).toMatchObject({ tier: 'act', toolNames: ['write_file'] });
    settings = Settings.parse(withPlaceTier(settings, platform, PLACE, 'read'));
    expect(decide(settings, platform, 'place')).toMatchObject({ tier: 'chat', toolNames: [] });

    // Still listed when the bot is off and reports nothing.
    expect(placesOf(settings, platform, [])).toMatchObject([{ id: PLACE, allowed: true }]);
    settings = Settings.parse(withPlaceAllowed(settings, platform, { id: PLACE, label: 'general' }, false));
    expect(placesOf(settings, platform, [])).toEqual([]);
    expect(JSON.stringify(settings.integrations[platform])).not.toContain(PLACE);
  });
});

describe('what the page says', () => {
  it('tells the owner on every platform that it was not tested against the real service', () => {
    for (const platform of PLATFORMS) expect(PLATFORM_COPY[platform].untested).toMatch(new RegExp(`Not yet tested against the real ${PLATFORM_COPY[platform].name}`));
  });

  it('says the bot is online only while the app is open, and what the tools switch means, in one sentence each way', () => {
    expect(gatewayCopy.onlyWhileOpen).toMatch(/only while waivebot is open/);
    expect(gatewayCopy.allowTools).toBe('People may ask this bot to use tools');
    expect(gatewayCopy.allowToolsHint).toMatch(/^Off: everyone there can only chat/);
  });

  it('opens only a page the app is allowed to open, and describes the others in words', () => {
    for (const platform of PLATFORMS) {
      const url = PLATFORM_COPY[platform].pageUrl;
      if (url !== undefined) expect(isAllowedExternalUrl(url), platform).toBe(true);
      expect(PLATFORM_COPY[platform].guide.length).toBeGreaterThan(2);
    }
  });

});

describe.each(PLATFORMS)('how the bot behaves on %s, as the page writes it', (platform) => {
  const OTHER = '600000000000000002';

  it('marks one approved person as the owner, and nobody who is not approved', () => {
    const marked = withOwner(start(platform), platform, PERSON);
    expect(marked.integrations[platform].ownerUserId).toBe(PERSON);
    expect(ownerOf(marked, platform)?.name).toBe('Olivia');
    expect(peopleOf(marked, platform).map((p) => p.isOwner)).toEqual([true]);
    // Somebody the owner never approved cannot be marked, and the mark that was there stays.
    expect(withOwner(marked, platform, OTHER)).toBe(marked);
    expect(withOwner(start(platform), platform, OTHER).integrations[platform].ownerUserId).toBeUndefined();
    const unmarked = withOwner(marked, platform, undefined);
    expect(unmarked.integrations[platform]).not.toHaveProperty('ownerUserId');
    expect(Settings.parse(JSON.parse(JSON.stringify(marked)))).toEqual(marked);
  });

  it('forgets the mark when that person is removed', () => {
    const marked = withOwner(start(platform), platform, PERSON);
    const removed = withoutPerson(marked, platform, PERSON);
    expect(removed.integrations[platform]).not.toHaveProperty('ownerUserId');
    expect(peopleOf(removed, platform)).toEqual([]);
    expect(ownerOf(removed, platform)).toBeUndefined();
  });

  it('says so while the recap has nobody to go to', () => {
    const chosen = withPreset(start(platform), platform, 'just-me');
    expect(behaviourOf(chosen, platform).knows).toBe('memory-and-latest-chat');
    expect(recapNeedsOwner(chosen, platform)).toBe(true);
    expect(recapNeedsOwner(withOwner(chosen, platform, PERSON), platform)).toBe(false);
    expect(recapNeedsOwner(start(platform), platform)).toBe(false);
    expect(BEHAVIOUR_COPY.knows.needsOwner).toContain('This is me');
  });

  it('a preset fills in the behaviour and leaves the tools switch and every permission alone', () => {
    const before = withPersonTool(withPersonTier(withAllowTools(start(platform), platform, true), platform, PERSON, 'act'), platform, PERSON, 'read_file', true);
    for (const preset of PRESETS) {
      const after = withPreset(before, platform, preset);
      expect(behaviourOf(after, platform).preset).toBe(preset);
      expect(allowToolsOf(after, platform)).toBe(true);
      expect(peopleOf(after, platform)).toEqual(peopleOf(before, platform));
      expect(decide(after, platform, 'dm')).toEqual(decide(before, platform, 'dm'));
      expect(Settings.parse(JSON.parse(JSON.stringify(after)))).toEqual(after);
    }
    // "Anyone" only suggests leaving tools off; the page shows that sentence and changes nothing.
    expect(BEHAVIOUR_COPY.publicTools(true)).toMatch(/safest to leave tools off.*It is on now; this button did not change it/);
    expect(BEHAVIOUR_COPY.publicTools(false)).toMatch(/safest to leave tools off.*They are off now/);
  });

  it('a change by hand makes it the owner\'s own mix', () => {
    const picked = withPreset(start(platform), platform, 'public');
    const edited = withBehaviourEdit(picked, platform, { conversations: { keepMessages: 6 } });
    expect(behaviourOf(edited, platform)).toMatchObject({ preset: 'custom', replyLength: 'short', conversations: { scope: 'person', keepMessages: 6, remember: false } });
    const instructed = withBehaviourEdit(edited, platform, { instruction: 'Answer in Dutch.' });
    expect(behaviourOf(instructed, platform).instruction).toBe('Answer in Dutch.');
    expect(behaviourOf(withBehaviourEdit(instructed, platform, { instruction: '' }), platform)).not.toHaveProperty('instruction');
  });

  it('explains in steps what the platform itself needs before every message can be answered', () => {
    expect(ALL_MESSAGES_STEPS[platform].length).toBeGreaterThanOrEqual(2);
    for (const line of ALL_MESSAGES_STEPS[platform]) expect(line).toMatch(/\.$/);
  });
});

describe('"Send approval requests from all my bots to my Discord DMs" on Discord, as the page writes it', () => {
  const OTHER = '600000000000000002';
  const two = (): Settings => Settings.parse({ integrations: { discord: { enabled: true, allowedUserIds: [PERSON, OTHER], allowedUserNames: { [PERSON]: 'Olivia', [OTHER]: 'Sam' } } } });

  it('is off to begin with and cannot be switched on while nobody is marked as the owner', () => {
    expect(approvalsInDmOf(two())).toBe(false);
    expect(withApprovalsInDm(two(), true)).toEqual(two());
    expect(APPROVALS_IN_DM_COPY.needsOwner).toContain('This is me');
    const on = withApprovalsInDm(withOwner(two(), 'discord', PERSON), true);
    expect(approvalsInDmOf(on)).toBe(true);
    expect(Settings.parse(JSON.parse(JSON.stringify(on)))).toEqual(on);
    expect(approvalsInDmOf(withApprovalsInDm(on, false))).toBe(false);
  });

  it('is switched off again when the mark moves to somebody else, is taken away, or its person is removed', () => {
    const on = withApprovalsInDm(withOwner(two(), 'discord', PERSON), true);
    // Marking the same person again changes nothing.
    expect(approvalsInDmOf(withOwner(on, 'discord', PERSON))).toBe(true);
    const moved = withOwner(on, 'discord', OTHER);
    expect(moved.integrations.discord.ownerUserId).toBe(OTHER);
    expect(approvalsInDmOf(moved)).toBe(false);
    expect(approvalsInDmOf(withOwner(on, 'discord', undefined))).toBe(false);
    expect(approvalsInDmOf(withoutPerson(on, 'discord', PERSON))).toBe(false);
    expect(discordWithoutPerson(on.integrations.discord, PERSON).approvalsInDm).toBe(false);
    // Removing somebody else leaves it on.
    expect(discordWithoutPerson(on.integrations.discord, OTHER).approvalsInDm).toBe(true);
  });

  it('says what is and is not shown, and that typed words answer nothing', () => {
    expect(APPROVALS_IN_DM_COPY.label).toBe('Send approval requests from all my bots to my Discord DMs');
    expect(APPROVALS_IN_DM_COPY.limits).toContain('never shows the text of a mail or of a file');
    expect(APPROVALS_IN_DM_COPY.limits).toContain('only the buttons do');
    expect(APPROVALS_IN_DM_COPY.onFor('Olivia')).toContain('only that account');
  });

  it('is a switch of its own on Telegram, by the same rules', () => {
    const approved = (userId: string, name: string): Record<string, unknown> => ({ userId, name, approvedAt: '2026-01-01T00:00:00.000Z' });
    const both = Settings.parse({ integrations: { ...two().integrations, telegram: { enabled: true, senders: [approved('1001', 'Olivia'), approved('2002', 'Sam')] } } });
    expect(approvalsInDmOf(both, 'telegram')).toBe(false);
    expect(withApprovalsInDm(both, true, 'telegram')).toEqual(both);
    const marked = withOwner(withOwner(both, 'telegram', '1001'), 'discord', PERSON);
    const on = withApprovalsInDm(marked, true, 'telegram');
    expect([approvalsInDmOf(on, 'telegram'), approvalsInDmOf(on)]).toEqual([true, false]);
    expect(Settings.parse(JSON.parse(JSON.stringify(on)))).toEqual(on);
    expect(approvalsInDmOf(withOwner(on, 'telegram', '1001'), 'telegram')).toBe(true);
    for (const ended of [withOwner(on, 'telegram', '2002'), withOwner(on, 'telegram', undefined), withoutPerson(on, 'telegram', '1001'), withApprovalsInDm(on, false, 'telegram')]) expect(approvalsInDmOf(ended, 'telegram')).toBe(false);
    // What happens to the mark on one of them does not touch the other.
    const twice = withApprovalsInDm(on, true);
    expect(approvalsInDmOf(withOwner(twice, 'discord', undefined), 'telegram')).toBe(true);
    expect(approvalsInDmOf(withOwner(twice, 'telegram', undefined))).toBe(true);
  });

  it('says for Telegram what it says for Discord', () => {
    expect(APPROVALS_ON_TELEGRAM_COPY.label).toBe('Send approval requests from all my bots to my Telegram');
    expect(APPROVALS_ON_TELEGRAM_COPY.needsOwner).toContain('This is me');
    expect(APPROVALS_ON_TELEGRAM_COPY.limits).toContain('never shows the text of a mail or of a file');
    expect(APPROVALS_ON_TELEGRAM_COPY.limits).toContain('Telegram keeps the messages of this chat');
    expect(APPROVALS_ON_TELEGRAM_COPY.limits).toContain('only the buttons do');
    expect(APPROVALS_ON_TELEGRAM_COPY.onFor('Olivia')).toContain('only that account');
  });
});

describe('removing somebody on Discord, from either screen', () => {
  it('forgets their name, their permissions and the "this is me" mark when it was theirs', () => {
    const OTHER = '600000000000000002';
    const two = Settings.parse({ integrations: { discord: { enabled: true, allowedUserIds: [PERSON, OTHER], allowedUserNames: { [PERSON]: 'Olivia', [OTHER]: 'Sam' }, userPolicies: { [PERSON]: { tier: 'act', tools: ['read_file'] } }, ownerUserId: PERSON } } }).integrations.discord;
    const gone = discordWithoutPerson(two, PERSON);
    expect(gone).toMatchObject({ allowedUserIds: [OTHER], allowedUserNames: { [OTHER]: 'Sam' }, userPolicies: {} });
    expect(gone).not.toHaveProperty('ownerUserId');
    // Removing somebody else leaves the mark where it was; removing nobody changes nothing.
    expect(discordWithoutPerson(two, OTHER).ownerUserId).toBe(PERSON);
    expect(discordWithoutPerson(two, '600000000000000009')).toBe(two);
  });
});
