import { describe, expect, it } from 'vitest';
import { copy, NO_SWITCHES_NOTE } from '../../src/renderer/src/features/discord/copy';
import {
  botNameOf,
  cleanToken,
  initialState,
  inviteUrlOf,
  resume,
  resumeStep,
  stepNumber,
  tokenProblem,
  transition,
  visibleFinishHint,
} from '../../src/renderer/src/features/discord/setupMachine';
import type {
  SetupContext,
  SetupEffect,
  SetupEvent,
  SetupState,
} from '../../src/renderer/src/features/discord/setupMachine';
import { DISCORD_DEVELOPER_PORTAL_URL, discordOff } from '../../src/shared/discord';
import type { DiscordStatus } from '../../src/shared/discord';

const TOKEN = 'abcdefghijklmnopqrstuvwx.abcdef.abcdefghijklmnopqrstuvwxyz0';
const INVITE = 'https://discord.com/oauth2/authorize?client_id=123456789012345678';
const FRESH: SetupContext = { hasToken: false, places: 0 };
const SAVED: SetupContext = { hasToken: true, places: 0 };
const PLACED: SetupContext = { hasToken: true, places: 2 };

function status(state: DiscordStatus['state'], extra: Partial<DiscordStatus> = {}): DiscordStatus {
  return { ...discordOff(), state, ...extra };
}

/** Feeds events one after another and collects every effect. */
function run(
  start: SetupState,
  events: SetupEvent[],
  ctx: SetupContext = FRESH,
): { state: SetupState; effects: SetupEffect[] } {
  let state = start;
  const effects: SetupEffect[] = [];
  for (const event of events) {
    const result = transition(state, event, ctx);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

function requestIdOf(effects: SetupEffect[], type: 'check-token' | 'connect' | 'reconnect' | 'disconnect'): number {
  const found = [...effects].reverse().find((e) => e.type === type);
  if (found === undefined || !('requestId' in found)) throw new Error(`no ${type} effect`);
  return found.requestId;
}

/** A machine sitting on step 2 with a checked token, ready to connect. */
function foundToken(ctx: SetupContext = FRESH): SetupState {
  const submitted = run(resume(discordOff(), FRESH), [{ type: 'next' }, { type: 'submit-token', token: TOKEN }], ctx);
  const id = requestIdOf(submitted.effects, 'check-token');
  return run(
    submitted.state,
    [{ type: 'check-result', requestId: id, check: { ok: true, botName: 'Shopkeeper', inviteUrl: INVITE } }],
    ctx,
  ).state;
}

/** A machine whose connect call is in flight. */
function connecting(): { state: SetupState; requestId: number } {
  const result = run(foundToken(), [{ type: 'connect', token: TOKEN }]);
  return { state: result.state, requestId: requestIdOf(result.effects, 'connect') };
}

describe('discord setup: where it starts', () => {
  it('waits for the first answer before showing a step', () => {
    const state = initialState();
    expect(state.step).toBe('loading');
    // Nothing the owner could press does anything yet.
    expect(run(state, [{ type: 'next' }, { type: 'finish' }, { type: 'disconnect', forget: true }])).toEqual({
      state,
      effects: [],
    });
  });

  it('starts at step 1 for someone with no bot', () => {
    expect(run(initialState(), [{ type: 'resume', status: discordOff() }]).state.step).toBe('create');
    expect(run(initialState(), [{ type: 'resume', status: null }]).state.step).toBe('create');
  });

  it('resumes at step 3 when the bot is connected but answers nowhere yet', () => {
    expect(resumeStep(status('online'), SAVED)).toBe('invite');
    expect(resumeStep(status('connecting'), SAVED)).toBe('invite');
    // Still connecting: not yet "online", even with places chosen.
    expect(resumeStep(status('connecting'), PLACED)).toBe('invite');
  });

  it('resumes on the finished screen when the bot is online with somewhere to answer', () => {
    const { state } = run(initialState(), [{ type: 'resume', status: status('online', { botName: 'Shopkeeper' }) }], PLACED);
    expect(state.step).toBe('done');
    expect(botNameOf(state)).toBe('Shopkeeper');
  });

  it('keeps a set-up bot that cannot connect right now out of step 1', () => {
    expect(resumeStep(status('error', { error: 'no internet' }), SAVED)).toBe('invite');
    expect(resumeStep(status('error', { error: 'no internet' }), PLACED)).toBe('invite');
    // Without a saved token an error is just a failed attempt.
    expect(resumeStep(status('error'), FRESH)).toBe('create');
  });

  it('asks only for the token again when the bot was switched off', () => {
    const state = resume(discordOff(), SAVED);
    expect(state.step).toBe('token');
    expect(state.switchedOff).toBe(true);
  });

  it('uses a status that was pushed while loading when the first read came back empty', () => {
    const { state } = run(
      initialState(),
      [
        { type: 'status', status: status('online') },
        { type: 'resume', status: null },
      ],
      PLACED,
    );
    expect(state.step).toBe('done');
  });

  it('resumes only once', () => {
    const first = run(initialState(), [{ type: 'resume', status: discordOff() }, { type: 'next' }]).state;
    expect(run(first, [{ type: 'resume', status: status('online') }], PLACED).state).toBe(first);
  });

  it('numbers the three steps and nothing else', () => {
    expect([stepNumber('create'), stepNumber('token'), stepNumber('invite')]).toEqual([1, 2, 3]);
    expect(stepNumber('done')).toBeNull();
    expect(stepNumber('loading')).toBeNull();
  });
});

describe('discord setup: step 1, create the bot', () => {
  const start = resume(discordOff(), FRESH);

  it('opens the developer portal and stays put', () => {
    const { state, effects } = run(start, [{ type: 'open-portal' }]);
    expect(state.step).toBe('create');
    expect(effects).toEqual([{ type: 'open-external', url: DISCORD_DEVELOPER_PORTAL_URL }]);
    expect(DISCORD_DEVELOPER_PORTAL_URL).toBe('https://discord.com/developers/applications');
  });

  it('moves on to the token and back again', () => {
    const forward = run(start, [{ type: 'next' }]).state;
    expect(forward.step).toBe('token');
    const back = run(forward, [{ type: 'back' }]);
    expect(back.state.step).toBe('create');
    expect(back.effects).toEqual([{ type: 'clear-token' }]);
  });

  it('keeps the promise about switches in one sentence', () => {
    expect(copy.noSwitches).toBe(NO_SWITCHES_NOTE);
    expect(copy.createGuide).toHaveLength(4);
  });
});

describe('discord setup: step 2, paste the token', () => {
  const tokenStep = run(resume(discordOff(), FRESH), [{ type: 'next' }]).state;

  it('checks a pasted token and shows the bot it belongs to', () => {
    const submitted = run(tokenStep, [{ type: 'submit-token', token: `  ${TOKEN}\n` }]);
    expect(submitted.state.token.kind).toBe('checking');
    // Trimmed before it is sent.
    expect(submitted.effects).toEqual([{ type: 'check-token', token: TOKEN, requestId: 1 }]);

    const found = run(submitted.state, [
      { type: 'check-result', requestId: 1, check: { ok: true, botName: 'Shopkeeper', inviteUrl: INVITE } },
    ]);
    expect(found.state.token).toEqual({ kind: 'found', botName: 'Shopkeeper' });
    expect(found.effects).toEqual([]);
    expect(inviteUrlOf(found.state)).toBe(INVITE);
    expect(botNameOf(found.state)).toBe('Shopkeeper');
  });

  it('never keeps the token in the state', () => {
    const states = [
      run(tokenStep, [{ type: 'submit-token', token: TOKEN }]).state,
      foundToken(),
      connecting().state,
    ];
    for (const state of states) expect(JSON.stringify(state)).not.toContain(TOKEN);
  });

  it('refuses text that cannot be a token without asking Discord', () => {
    const empty = run(tokenStep, [{ type: 'submit-token', token: '   ' }]);
    expect(empty.effects).toEqual([]);
    expect(empty.state.token).toEqual({ kind: 'failed', error: copy.tokenEmpty });

    const junk = run(tokenStep, [{ type: 'submit-token', token: 'my bot password!' }]);
    expect(junk.effects).toEqual([]);
    expect(junk.state.token).toEqual({ kind: 'failed', error: copy.tokenMalformed });
  });

  it('shows why Discord refused a token, with what to do next', () => {
    const submitted = run(tokenStep, [{ type: 'submit-token', token: TOKEN }]);
    const refused = run(submitted.state, [
      { type: 'check-result', requestId: 1, check: { ok: false, error: 'Discord says this token is wrong. Reset it and paste the new one.' } },
    ]);
    expect(refused.state.step).toBe('token');
    expect(refused.state.token).toEqual({
      kind: 'failed',
      error: 'Discord says this token is wrong. Reset it and paste the new one.',
    });

    const silent = run(submitted.state, [{ type: 'check-result', requestId: 1, check: { ok: false } }]);
    expect(silent.state.token).toEqual({ kind: 'failed', error: copy.tokenRejected });
  });

  it('says the connection failed when the check itself could not run', () => {
    const submitted = run(tokenStep, [{ type: 'submit-token', token: TOKEN }]);
    const failed = run(submitted.state, [{ type: 'check-failed', requestId: 1 }]);
    expect(failed.state.token).toEqual({ kind: 'failed', error: copy.cannotReach });
  });

  it('lets a bad token be replaced by a good one', () => {
    const bad = run(tokenStep, [
      { type: 'submit-token', token: TOKEN },
      { type: 'check-result', requestId: 1, check: { ok: false, error: 'wrong' } },
      { type: 'token-edited' },
    ]);
    expect(bad.state.token).toEqual({ kind: 'idle' });
    const good = run(bad.state, [
      { type: 'submit-token', token: TOKEN },
      { type: 'check-result', requestId: 2, check: { ok: true, botName: 'Shopkeeper' } },
    ]);
    expect(good.state.token).toEqual({ kind: 'found', botName: 'Shopkeeper' });
  });

  it('drops the answer to a check that was overtaken by a newer paste', () => {
    const twice = run(tokenStep, [
      { type: 'submit-token', token: TOKEN },
      { type: 'submit-token', token: `${TOKEN}x` },
    ]);
    expect(twice.effects.map((e) => (e.type === 'check-token' ? e.requestId : null))).toEqual([1, 2]);
    const late = run(twice.state, [{ type: 'check-result', requestId: 1, check: { ok: true, botName: 'Old' } }]);
    expect(late.state.token).toEqual({ kind: 'checking', requestId: 2 });
    const current = run(late.state, [{ type: 'check-result', requestId: 2, check: { ok: false, error: 'wrong' } }]);
    expect(current.state.token).toEqual({ kind: 'failed', error: 'wrong' });
  });

  it('drops a check answer that arrives after the field was edited', () => {
    const edited = run(tokenStep, [{ type: 'submit-token', token: TOKEN }, { type: 'token-edited' }]);
    expect(edited.state.token).toEqual({ kind: 'idle' });
    const late = run(edited.state, [
      { type: 'check-result', requestId: 1, check: { ok: true, botName: 'Shopkeeper' } },
      { type: 'check-failed', requestId: 1 },
    ]);
    expect(late.state.token).toEqual({ kind: 'idle' });
  });

  it('forgets a found bot when the field is edited, so Connect cannot send different text', () => {
    const edited = run(foundToken(), [{ type: 'token-edited' }]);
    expect(edited.state.token).toEqual({ kind: 'idle' });
    expect(run(edited.state, [{ type: 'connect', token: TOKEN }]).effects).toEqual([]);
  });

  it('connects only after a token was found', () => {
    expect(run(tokenStep, [{ type: 'connect', token: TOKEN }])).toEqual({ state: tokenStep, effects: [] });
    const result = run(foundToken(), [{ type: 'connect', token: TOKEN }]);
    expect(result.state.token).toMatchObject({ kind: 'connecting', botName: 'Shopkeeper' });
    expect(result.effects).toEqual([{ type: 'connect', token: TOKEN, requestId: 2 }]);
  });

  it('goes to step 3 once connected, clears the field and shares the status', () => {
    const { state, requestId } = connecting();
    const answer = status('connecting', { botName: 'Shopkeeper', inviteUrl: INVITE });
    const result = run(state, [{ type: 'connect-result', requestId, status: answer }]);
    expect(result.state.step).toBe('invite');
    expect(result.state.token).toEqual({ kind: 'idle' });
    expect(result.state.status).toBe(answer);
    expect(result.effects).toEqual([{ type: 'clear-token' }, { type: 'publish-status', status: answer }]);
  });

  it('stays on step 2 with the reason when the token is refused at connect', () => {
    const { state, requestId } = connecting();
    const refused = run(state, [
      { type: 'connect-result', requestId, status: status('error', { error: 'Copy the token again and try once more.' }) },
    ]);
    expect(refused.state.step).toBe('token');
    expect(refused.state.token).toEqual({ kind: 'failed', error: 'Copy the token again and try once more.' });
    // Nothing was saved, so nothing is shared and the field is left for another try.
    expect(refused.effects).toEqual([]);
    expect(refused.state.status?.state).toBe('off');
  });

  it('treats a bot that is still off after connecting as a failure', () => {
    const { state, requestId } = connecting();
    const result = run(state, [{ type: 'connect-result', requestId, status: discordOff() }]);
    expect(result.state.step).toBe('token');
    expect(result.state.token).toEqual({ kind: 'failed', error: copy.connectFailed });
  });

  it('keeps the token in the field when the connect call itself fails', () => {
    const { state, requestId } = connecting();
    const failed = run(state, [{ type: 'connect-failed', requestId }]);
    expect(failed.state.token).toEqual({ kind: 'failed', error: copy.cannotReach });
    expect(failed.effects).toEqual([]);
  });

  it('ignores everything but the answer while connecting', () => {
    const { state } = connecting();
    const poked = run(state, [
      { type: 'submit-token', token: TOKEN },
      { type: 'token-edited' },
      { type: 'back' },
      { type: 'connect', token: TOKEN },
      { type: 'disconnect', forget: true },
      { type: 'connect-result', requestId: 999, status: status('online') },
      { type: 'connect-failed', requestId: 999 },
    ]);
    expect(poked).toEqual({ state, effects: [] });
  });
});

describe('discord setup: statuses arriving out of order', () => {
  it('keeps a newer pushed status over the older answer of the connect call', () => {
    const { state, requestId } = connecting();
    const online = status('online', { botName: 'Shopkeeper', inviteUrl: INVITE });
    const result = run(state, [
      { type: 'status', status: status('connecting') },
      { type: 'status', status: online },
      // Computed before the bot came online, delivered after.
      { type: 'connect-result', requestId, status: status('connecting') },
    ]);
    expect(result.state.step).toBe('invite');
    expect(result.state.status).toBe(online);
    // The app already has the newer status; the older one must not replace it.
    expect(result.effects).toEqual([{ type: 'clear-token' }]);
  });

  it('does not let a stale "off" undo a connect that is in flight', () => {
    const { state, requestId } = connecting();
    const stale = run(state, [{ type: 'status', status: discordOff() }]);
    expect(stale.state.step).toBe('token');
    expect(stale.state.token.kind).toBe('connecting');

    const answer = status('connecting');
    const result = run(stale.state, [{ type: 'connect-result', requestId, status: answer }]);
    expect(result.state.step).toBe('invite');
    expect(result.state.status).toBe(answer);
    expect(result.effects).toContainEqual({ type: 'publish-status', status: answer });
  });

  it('does not jump ahead on a pushed status while the connect call is still open', () => {
    const { state } = connecting();
    const pushed = run(state, [{ type: 'status', status: status('online') }], PLACED);
    expect(pushed.state.step).toBe('token');
    expect(pushed.effects).toEqual([]);
  });

  it('a refused token wins over statuses of the bot that was already running', () => {
    const { state, requestId } = connecting();
    const result = run(state, [
      { type: 'status', status: status('online') },
      { type: 'connect-result', requestId, status: status('online', { error: 'Discord did not accept this token.' }) },
    ]);
    expect(result.state.step).toBe('token');
    expect(result.state.token).toEqual({ kind: 'failed', error: 'Discord did not accept this token.' });
  });

  it('ignores the same status delivered twice', () => {
    const online = status('online');
    const once = run(resume(status('connecting'), SAVED), [{ type: 'status', status: online }], SAVED).state;
    expect(run(once, [{ type: 'status', status: online }], SAVED).state).toBe(once);
  });

  it('follows the bot through a reconnect on step 3 without leaving it', () => {
    const start = resume(status('online'), SAVED);
    const result = run(
      start,
      [
        { type: 'status', status: status('connecting') },
        { type: 'status', status: status('error', { error: 'no internet' }) },
        { type: 'status', status: status('connecting') },
        { type: 'status', status: status('online') },
      ],
      SAVED,
    );
    expect(result.state.step).toBe('invite');
    expect(result.state.status?.state).toBe('online');
    expect(result.effects).toEqual([]);
  });

  it('stays on the finished screen while the bot drops and comes back', () => {
    const start = resume(status('online'), PLACED);
    const dropped = run(start, [{ type: 'status', status: status('error', { error: 'no internet' }) }], PLACED);
    expect(dropped.state.step).toBe('done');
    expect(dropped.state.status?.error).toBe('no internet');
  });

  it('catches up when the bot comes online by itself during steps 1 and 2', () => {
    const atCreate = run(resume(discordOff(), FRESH), [{ type: 'status', status: status('connecting') }], SAVED);
    expect(atCreate.state.step).toBe('invite');
    expect(atCreate.effects).toEqual([{ type: 'clear-token' }]);

    const atToken = run(resume(discordOff(), SAVED), [{ type: 'status', status: status('online') }], PLACED);
    expect(atToken.state.step).toBe('done');
    expect(atToken.state.switchedOff).toBe(false);
  });

  it('does not leave steps 1 and 2 for an "off" or an error', () => {
    const start = run(resume(discordOff(), FRESH), [{ type: 'next' }]).state;
    const result = run(start, [
      { type: 'status', status: status('error', { error: 'x' }) },
      { type: 'status', status: discordOff() },
    ]);
    expect(result.state.step).toBe('token');
  });

  it('goes back to the start when the bot is switched off from another screen', () => {
    const forgotten = run(resume(status('online'), PLACED), [{ type: 'status', status: discordOff() }], FRESH);
    expect(forgotten.state.step).toBe('create');
    const kept = run(resume(status('online'), PLACED), [{ type: 'status', status: discordOff() }], PLACED);
    expect(kept.state.step).toBe('token');
    expect(kept.state.switchedOff).toBe(true);
  });

  it('only records statuses while still loading', () => {
    const online = status('online');
    const result = run(initialState(), [{ type: 'status', status: online }], PLACED);
    expect(result.state.step).toBe('loading');
    expect(result.state.status).toBe(online);
  });
});

describe('discord setup: step 3, invite and choose', () => {
  const online = status('online', { botName: 'Shopkeeper', inviteUrl: INVITE });
  const invite = resume(online, SAVED);

  it('opens the invite link from the status', () => {
    expect(run(invite, [{ type: 'open-invite' }], SAVED).effects).toEqual([{ type: 'open-external', url: INVITE }]);
  });

  it('falls back to the link from the token check until the status has one', () => {
    const { requestId, state } = connecting();
    const connected = run(state, [{ type: 'connect-result', requestId, status: status('connecting') }]).state;
    expect(inviteUrlOf(connected)).toBe(INVITE);
    expect(run(connected, [{ type: 'open-invite' }]).effects).toEqual([{ type: 'open-external', url: INVITE }]);
  });

  it('opens nothing when there is no invite link, or on another step', () => {
    expect(run(resume(status('connecting'), SAVED), [{ type: 'open-invite' }], SAVED).effects).toEqual([]);
    expect(run(resume(online, PLACED), [{ type: 'open-invite' }], PLACED).effects).toEqual([]);
  });

  it('re-reads the status on Refresh', () => {
    expect(run(invite, [{ type: 'refresh' }], SAVED).effects).toEqual([{ type: 'refresh-status' }]);
    expect(run(resume(discordOff(), FRESH), [{ type: 'refresh' }]).effects).toEqual([]);
  });

  it('does not finish before a place to answer is chosen', () => {
    const result = run(invite, [{ type: 'finish' }], SAVED);
    expect(result.state.step).toBe('invite');
    expect(result.state.finishHint).toBe('no-place');
  });

  it('stops showing a "Finish did nothing" note as soon as its cause is gone', () => {
    const refused = run(invite, [{ type: 'finish' }], SAVED).state;
    expect(visibleFinishHint(refused, SAVED)).toBe('no-place');
    // A channel was ticked or a person approved: no event reaches the machine, but the note no longer applies.
    expect(visibleFinishHint(refused, PLACED)).toBeUndefined();
    const offline: SetupState = { ...refused, finishHint: 'offline', status: status('connecting') };
    expect(visibleFinishHint(offline, PLACED)).toBe('offline');
    expect(visibleFinishHint({ ...offline, status: status('online') }, PLACED)).toBeUndefined();
    expect(visibleFinishHint(invite, SAVED)).toBeUndefined();
  });

  it('does not finish while the bot is not online, and drops the hint once it is', () => {
    const waiting = run(resume(status('connecting'), PLACED), [{ type: 'finish' }], PLACED);
    expect(waiting.state.step).toBe('invite');
    expect(waiting.state.finishHint).toBe('offline');
    const arrived = run(waiting.state, [{ type: 'status', status: status('online') }], PLACED);
    expect(arrived.state.finishHint).toBeUndefined();
    expect(arrived.state.step).toBe('invite');
  });

  it('finishes once the bot is online and a place is chosen, and tells the host only on close', () => {
    const hinted = run(invite, [{ type: 'finish' }], SAVED).state;
    const finished = run(hinted, [{ type: 'finish' }], PLACED);
    expect(finished.state.step).toBe('done');
    expect(finished.state.finishHint).toBeUndefined();
    expect(finished.effects).toEqual([]);

    expect(run(finished.state, [{ type: 'close' }], PLACED).effects).toEqual([{ type: 'notify-done' }]);
    expect(run(invite, [{ type: 'close' }], PLACED).effects).toEqual([]);
  });

  it('goes back from the finished screen to change where the bot answers', () => {
    const done = resume(online, PLACED);
    expect(run(done, [{ type: 'edit-places' }], PLACED).state.step).toBe('invite');
    expect(run(invite, [{ type: 'edit-places' }], SAVED).state).toBe(invite);
  });
});

describe('discord setup: replacing the token', () => {
  const online = status('online', { botName: 'Shopkeeper' });

  it('opens step 2 and stays there although the old bot is still online', () => {
    const changing = run(resume(online, PLACED), [{ type: 'change-token' }], PLACED).state;
    expect(changing.step).toBe('token');
    expect(changing.changingToken).toBe(true);
    const pushed = run(changing, [{ type: 'status', status: status('online') }], PLACED);
    expect(pushed.state.step).toBe('token');
  });

  it('returns to where the bot was when the owner backs out', () => {
    const changing = run(resume(online, PLACED), [{ type: 'change-token' }], PLACED).state;
    const back = run(changing, [{ type: 'back' }], PLACED);
    expect(back.state.step).toBe('done');
    expect(back.state.changingToken).toBe(false);
    expect(back.effects).toEqual([{ type: 'clear-token' }]);
  });

  it('lands on step 3 after connecting the new token', () => {
    const result = run(
      resume(online, PLACED),
      [
        { type: 'change-token' },
        { type: 'submit-token', token: TOKEN },
        { type: 'check-result', requestId: 1, check: { ok: true, botName: 'Second bot' } },
        { type: 'connect', token: TOKEN },
        { type: 'connect-result', requestId: 2, status: status('connecting', { botName: 'Second bot' }) },
      ],
      PLACED,
    );
    expect(result.state.step).toBe('invite');
    expect(result.state.changingToken).toBe(false);
    expect(botNameOf(result.state)).toBe('Second bot');
  });
});

describe('discord setup: connecting again with the saved token', () => {
  const off = resume(discordOff(), PLACED);

  it('is one click on a bot that was switched off, and shows no token', () => {
    expect([off.step, off.switchedOff]).toEqual(['token', true]);
    const asked = run(off, [{ type: 'reconnect' }], PLACED);
    expect(asked.effects).toEqual([{ type: 'reconnect', requestId: requestIdOf(asked.effects, 'reconnect') }]);
    expect(asked.state.token.kind).toBe('connecting');
    const online = status('online', { botName: 'Shopkeeper' });
    const result = run(asked.state, [{ type: 'connect-result', requestId: requestIdOf(asked.effects, 'reconnect'), status: online }], PLACED);
    expect([result.state.step, result.state.switchedOff]).toEqual(['invite', false]);
    expect(result.effects).toContainEqual({ type: 'publish-status', status: online });
  });

  it('says why when the saved token does not work any more, and can be tried again', () => {
    const asked = run(off, [{ type: 'reconnect' }], PLACED);
    const refused = run(asked.state, [{ type: 'connect-result', requestId: requestIdOf(asked.effects, 'reconnect'), status: status('off', { error: 'no such token' }) }], PLACED);
    expect(refused.state).toMatchObject({ step: 'token', switchedOff: true, token: { kind: 'failed', error: 'no such token' } });
    expect(run(refused.state, [{ type: 'reconnect' }], PLACED).effects).toHaveLength(1);
  });

  it('is not there for a bot that was never set up, nor while a call is under way', () => {
    expect(run(run(resume(discordOff(), FRESH), [{ type: 'next' }]).state, [{ type: 'reconnect' }]).effects).toEqual([]);
    expect(run(off, [{ type: 'reconnect' }, { type: 'reconnect' }], PLACED).effects).toHaveLength(1);
    expect(run(off, [{ type: 'disconnect', forget: true }, { type: 'reconnect' }], PLACED).effects).toHaveLength(1);
  });
});

describe('discord setup: disconnect', () => {
  const done = resume(status('online', { botName: 'Shopkeeper', inviteUrl: INVITE }), PLACED);

  it('forgets the token and returns to step 1', () => {
    const asked = run(done, [{ type: 'disconnect', forget: true }], PLACED);
    expect(asked.state.disconnecting).toEqual({ requestId: 1, forget: true });
    expect(asked.effects).toEqual([{ type: 'disconnect', forget: true, requestId: 1 }]);

    const off = discordOff();
    const result = run(asked.state, [{ type: 'disconnect-result', requestId: 1, status: off }], FRESH);
    expect(result.state.step).toBe('create');
    expect(result.state.disconnecting).toBeNull();
    expect(result.state.switchedOff).toBe(false);
    expect(inviteUrlOf(result.state)).toBeUndefined();
    expect(result.effects).toEqual([{ type: 'clear-token' }, { type: 'publish-status', status: off }]);
  });

  it('keeps the token and returns to step 2 with a note that the bot is off', () => {
    const result = run(
      done,
      [
        { type: 'disconnect', forget: false },
        { type: 'disconnect-result', requestId: 1, status: discordOff() },
      ],
      PLACED,
    );
    expect(result.state.step).toBe('token');
    expect(result.state.switchedOff).toBe(true);
    expect(result.state.token).toEqual({ kind: 'idle' });
  });

  it('is not moved by statuses that arrive while disconnecting', () => {
    const asked = run(done, [{ type: 'disconnect', forget: true }], PLACED).state;
    const pushed = run(asked, [{ type: 'status', status: discordOff() }], FRESH);
    expect(pushed.state.step).toBe('done');
    // The published result is the object the store hands back; it changes nothing.
    const off = discordOff();
    const finished = run(pushed.state, [{ type: 'disconnect-result', requestId: 1, status: off }], FRESH).state;
    expect(run(finished, [{ type: 'status', status: off }], FRESH).state).toBe(finished);
  });

  it('asks only once, and ignores answers that are not its own', () => {
    const asked = run(done, [{ type: 'disconnect', forget: false }], PLACED).state;
    const again = run(
      asked,
      [
        { type: 'disconnect', forget: true },
        { type: 'change-token' },
        { type: 'disconnect-result', requestId: 7, status: discordOff() },
        { type: 'disconnect-failed', requestId: 7 },
      ],
      PLACED,
    );
    expect(again).toEqual({ state: asked, effects: [] });
  });

  it('says so when the disconnect fails, and can be tried again', () => {
    const failed = run(done, [{ type: 'disconnect', forget: false }, { type: 'disconnect-failed', requestId: 1 }], PLACED);
    expect(failed.state.step).toBe('done');
    expect(failed.state.disconnecting).toBeNull();
    expect(failed.state.disconnectError).toBe(copy.disconnectFailed);

    const retry = run(failed.state, [{ type: 'disconnect', forget: false }], PLACED);
    expect(retry.state.disconnectError).toBeUndefined();
    expect(retry.effects).toEqual([{ type: 'disconnect', forget: false, requestId: 2 }]);
  });

  it('can be set up again from scratch after forgetting', () => {
    const forgotten = run(
      done,
      [
        { type: 'disconnect', forget: true },
        { type: 'disconnect-result', requestId: 1, status: discordOff() },
      ],
      FRESH,
    ).state;
    const again = run(forgotten, [{ type: 'next' }, { type: 'submit-token', token: TOKEN }]);
    expect(again.state.token.kind).toBe('checking');
    expect(requestIdOf(again.effects, 'check-token')).toBe(2);
  });
});

describe('discord token helpers', () => {
  it('strips what copying tends to add', () => {
    expect(cleanToken(`  "${TOKEN}"  `)).toBe(TOKEN);
    expect(cleanToken(`Bot ${TOKEN}`)).toBe(TOKEN);
    expect(cleanToken('\n')).toBe('');
  });

  it('accepts only what the bridge accepts', () => {
    expect(tokenProblem(TOKEN)).toBeNull();
    expect(tokenProblem('')).toBe(copy.tokenEmpty);
    expect(tokenProblem('short')).toBe(copy.tokenMalformed);
    expect(tokenProblem(`${TOKEN} extra`)).toBe(copy.tokenMalformed);
    expect(tokenProblem('a'.repeat(257))).toBe(copy.tokenMalformed);
  });

  it('names the bot from the saved settings when the status has no name yet', () => {
    const state = resume(status('connecting'), SAVED);
    expect(botNameOf(state, 'Saved name')).toBe('Saved name');
    expect(botNameOf(state)).toBe(copy.fallbackBotName);
  });
});
