import { describe, expect, it } from 'vitest';
import { connectedDiscord, connectedSlack, connectedTelegram } from '../../../src/main/gatewayBot';
import { Settings } from '../../../src/shared/settings';

// Who may write to a bot, where it answers and who its owner is were allowed for one bot. They stay only when the bot
// that connects is known to be that one: a file made by hand can name anybody as the owner, and leave out whose bot it was.

const { integrations } = Settings.parse({
  integrations: {
    discord: {
      allowedUserIds: ['100000000000000001'],
      allowedUserNames: { '100000000000000001': 'Sam' },
      allowedChannelIds: ['200000000000000001'],
      userPolicies: { '100000000000000001': { tier: 'act', tools: ['write_file'] } },
      channelPolicies: { '200000000000000001': { tier: 'read' } },
      allowTools: true,
      ownerUserId: '100000000000000001',
      approvalsInDm: true,
      botName: 'Old',
    },
    telegram: { senders: [{ userId: '7', name: 'Sam', approvedAt: '' }], chats: [{ channelId: '-5' }], allowTools: true, ownerUserId: '7', approvalsInDm: true, botName: 'Old', respondToDms: false },
    slack: { senders: [{ userId: 'U7', name: 'Sam', approvedAt: '' }], channels: [{ channelId: 'C5' }], allowTools: true, ownerUserId: 'U7', botName: 'Old', teamName: 'Old team', respondToDms: false },
  },
});
const { discord, telegram, slack } = integrations;

const NOBODY_ON_DISCORD = { allowedUserIds: [], allowedUserNames: {}, allowedChannelIds: [], userPolicies: {}, channelPolicies: {}, allowTools: false, ownerUserId: undefined, approvalsInDm: false };
const ID = '300000000000000001';

type Case = [string, { saved: string | null; now: string }, string | undefined, string | undefined, boolean];
const CASES: Case[] = [
  ['the saved token, from settings without an id', { saved: 'one', now: 'one' }, undefined, ID, true],
  ['the saved token, when the service does not say who it is', { saved: 'one', now: 'one' }, undefined, undefined, true],
  ['another token of the same bot', { saved: 'one', now: 'two' }, ID, ID, true],
  ['another token, and no saved id', { saved: 'one', now: 'two' }, undefined, ID, false],
  ['no saved token and no saved id', { saved: null, now: 'two' }, undefined, ID, false],
  ['another token, and the service does not say who it is', { saved: 'one', now: 'two' }, ID, undefined, false],
  ['another token, and neither is known', { saved: 'one', now: 'two' }, undefined, undefined, false],
  ['another bot', { saved: 'one', now: 'two' }, '300000000000000002', ID, false],
];

describe('the bot that connects', () => {
  it.each(CASES)('%s', (_what, token, saved, now, kept) => {
    const onDiscord = connectedDiscord({ ...discord, applicationId: saved }, token, { ok: true, applicationId: now });
    expect(onDiscord).toEqual({ ...discord, ...(kept ? {} : { ...NOBODY_ON_DISCORD, botName: undefined }), enabled: true, applicationId: now ?? (kept ? saved : undefined), botUserId: undefined });

    const onTelegram = connectedTelegram({ ...telegram, botUserId: saved }, token, { ok: true, botUserId: now });
    expect(onTelegram).toEqual({ ...telegram, ...(kept ? {} : { senders: [], chats: [], allowTools: false, ownerUserId: undefined, approvalsInDm: false, botName: undefined }), enabled: true, botUserId: now ?? (kept ? saved : undefined) });

    const onSlack = connectedSlack({ ...slack, botUserId: saved }, token, { ok: true, botUserId: now });
    expect(onSlack).toEqual({ ...slack, ...(kept ? {} : { senders: [], channels: [], allowTools: false, ownerUserId: undefined, botName: undefined, teamName: undefined }), enabled: true, botUserId: now ?? (kept ? saved : undefined) });
  });

  it('is written down with what the service calls it, and stays settings', () => {
    const token = { saved: null, now: 'x' };
    const next = {
      ...integrations,
      discord: connectedDiscord(discord, token, { ok: true, applicationId: ID, botUserId: ID, botName: 'New' }),
      telegram: connectedTelegram(telegram, token, { ok: true, botUserId: '9', botName: 'N'.repeat(300) }),
      slack: connectedSlack(slack, token, { ok: true, botUserId: 'U9', botName: 'New', teamId: 'T1', teamName: 'New team' }),
    };
    expect(Settings.parse({ integrations: next }).integrations).toMatchObject({ discord: { applicationId: ID, botUserId: ID, botName: 'New' }, telegram: { botUserId: '9', botName: 'N'.repeat(100) }, slack: { teamId: 'T1', teamName: 'New team' } });
  });
});
