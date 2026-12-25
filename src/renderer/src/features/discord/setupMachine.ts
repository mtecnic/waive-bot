import { DISCORD_DEVELOPER_PORTAL_URL } from '../../../../shared/discord';
import type { DiscordStatus, DiscordTokenCheck } from '../../../../shared/discord';
import { copy } from './copy';

// Discord setup as a pure state machine: state + event -> next state and a
// list of effects for the caller to run. No React and no window access, so
// every branch can be tested without a browser. The token itself is never
// stored in the state: it travels in events and effects only, so nothing that
// renders or logs the state can show it.

export type SetupStep = 'loading' | 'create' | 'token' | 'invite' | 'done';

export type TokenPhase =
  | { kind: 'idle' }
  | { kind: 'checking'; requestId: number }
  | { kind: 'found'; botName: string }
  | { kind: 'failed'; error: string }
  | {
      kind: 'connecting';
      requestId: number;
      botName: string;
      /** The newest live status pushed while the connect call was in flight. */
      pushed: DiscordStatus | null;
    };

export interface SetupState {
  step: SetupStep;
  token: TokenPhase;
  /** Latest known status of the bot; null until the first answer. */
  status: DiscordStatus | null;
  /** From the last successful token check; used until the status carries its own link. */
  inviteUrl?: string;
  /** True while the owner is replacing the token of a bot that is already set up. */
  changingToken: boolean;
  /** Set while a disconnect call is in flight. */
  disconnecting: { requestId: number; forget: boolean } | null;
  disconnectError?: string;
  /** Why "Finish" did nothing, shown beside the button. */
  finishHint?: 'offline' | 'no-place';
  /** The token step explains that the bot was switched off rather than never set up. */
  switchedOff: boolean;
  nextRequestId: number;
}

/** Facts the machine cannot see in the status: they live in the vault and in settings. */
export interface SetupContext {
  /** A token is saved on this PC. */
  hasToken: boolean;
  /** Ticked channels plus approved people. */
  places: number;
}

export type SetupEvent =
  /** First answer about the bot after the screen opened. */
  | { type: 'resume'; status: DiscordStatus | null }
  /** A status pushed by the agent host (or re-read on request). */
  | { type: 'status'; status: DiscordStatus }
  | { type: 'open-portal' }
  | { type: 'next' }
  | { type: 'back' }
  | { type: 'submit-token'; token: string }
  | { type: 'token-edited' }
  | { type: 'check-result'; requestId: number; check: DiscordTokenCheck }
  | { type: 'check-failed'; requestId: number }
  | { type: 'connect'; token: string }
  /** Connect with the token that is saved, after the bot was switched off. */
  | { type: 'reconnect' }
  | { type: 'connect-result'; requestId: number; status: DiscordStatus }
  | { type: 'connect-failed'; requestId: number }
  | { type: 'open-invite' }
  | { type: 'refresh' }
  | { type: 'finish' }
  | { type: 'close' }
  | { type: 'edit-places' }
  | { type: 'change-token' }
  | { type: 'disconnect'; forget: boolean }
  | { type: 'disconnect-result'; requestId: number; status: DiscordStatus }
  | { type: 'disconnect-failed'; requestId: number };

export type SetupEffect =
  | { type: 'open-external'; url: string }
  | { type: 'check-token'; token: string; requestId: number }
  | { type: 'connect'; token: string; requestId: number }
  /** The same with the saved token, which the page never has. */
  | { type: 'reconnect'; requestId: number }
  /** Empty the token field: the token has been handed over and must not linger on screen. */
  | { type: 'clear-token' }
  /** Share a status that came back from a call with the rest of the app. */
  | { type: 'publish-status'; status: DiscordStatus }
  | { type: 'refresh-status' }
  | { type: 'disconnect'; forget: boolean; requestId: number }
  /** The owner closed the finished setup. */
  | { type: 'notify-done' };

export interface Transition {
  state: SetupState;
  effects: SetupEffect[];
}

export function initialState(): SetupState {
  return {
    step: 'loading',
    token: { kind: 'idle' },
    status: null,
    changingToken: false,
    disconnecting: null,
    switchedOff: false,
    nextRequestId: 1,
  };
}

// The bridge accepts exactly this shape; anything else is refused there with
// the same advice, so answering here saves a round trip and a spinner.
const TOKEN_SHAPE = /^[A-Za-z0-9._-]{20,256}$/;

/** Removes what a copy and paste tends to add around a token. */
export function cleanToken(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '').replace(/^Bot\s+/i, '').trim();
}

/** A plain reason why `token` cannot be a bot token, or null when it is worth asking Discord. */
export function tokenProblem(token: string): string | null {
  if (token === '') return copy.tokenEmpty;
  return TOKEN_SHAPE.test(token) ? null : copy.tokenMalformed;
}

function isLive(status: DiscordStatus | null): boolean {
  return status !== null && (status.state === 'online' || status.state === 'connecting');
}

/** Where a bot that already has a token belongs: finished once it is online with somewhere to answer. */
function placeStep(status: DiscordStatus | null, ctx: SetupContext): 'invite' | 'done' {
  return status !== null && status.state === 'online' && ctx.places > 0 ? 'done' : 'invite';
}

/** The step to show for the bot as it is right now, ignoring anything the owner was in the middle of. */
export function resumeStep(status: DiscordStatus | null, ctx: SetupContext): Exclude<SetupStep, 'loading'> {
  if (isLive(status)) return placeStep(status, ctx);
  // An error with a saved token is a bot that is set up but cannot connect
  // right now; sending the owner back to step 1 would look like lost work.
  if (status !== null && status.state === 'error' && ctx.hasToken) return placeStep(status, ctx);
  return ctx.hasToken ? 'token' : 'create';
}

export function resume(status: DiscordStatus | null, ctx: SetupContext): SetupState {
  const step = resumeStep(status, ctx);
  return { ...initialState(), step, status, switchedOff: step === 'token' };
}

/** The link that adds the bot to a server, from the live status when it has one. */
export function inviteUrlOf(state: SetupState): string | undefined {
  return state.status?.inviteUrl ?? state.inviteUrl;
}

export function botNameOf(state: SetupState, saved?: string): string {
  const phase = state.token;
  if (phase.kind === 'found' || phase.kind === 'connecting') return phase.botName;
  return state.status?.botName ?? saved ?? copy.fallbackBotName;
}

/**
 * The "Finish did nothing" note as it should read right now. The note is set
 * when Finish is pressed, but what it complains about can be put right
 * without pressing anything (a channel ticked, a person approved, the bot
 * coming online), and a note that outlives its cause reads as a new refusal.
 */
export function visibleFinishHint(state: SetupState, ctx: SetupContext): SetupState['finishHint'] {
  if (state.finishHint === 'no-place' && ctx.places > 0) return undefined;
  if (state.finishHint === 'offline' && state.status?.state === 'online') return undefined;
  return state.finishHint;
}

/** 1, 2 or 3 for the header; the finished screen has no number. */
export function stepNumber(step: SetupStep): 1 | 2 | 3 | null {
  if (step === 'create') return 1;
  if (step === 'token') return 2;
  if (step === 'invite') return 3;
  return null;
}

function stay(state: SetupState, effects: SetupEffect[] = []): Transition {
  return { state, effects };
}

function onStatus(state: SetupState, status: DiscordStatus, ctx: SetupContext): Transition {
  // The same object again (our own publish coming back, or a re-render) carries no news.
  if (status === state.status) return stay(state);
  const next: SetupState = { ...state, status };
  if (state.step === 'loading') return stay(next);

  // While a call is in flight its result decides where to go. A status that
  // arrives meanwhile may still describe the bot as it was before the call,
  // so it is recorded but never acted on.
  if (state.token.kind === 'connecting') {
    // "Off" during a connect can only be the old state; a live one is newer than the call's own answer.
    const pushed = status.state === 'off' ? state.token.pushed : status;
    return stay({ ...next, token: { ...state.token, pushed } });
  }
  if (state.disconnecting !== null) return stay(next);

  if (state.step === 'create' || state.step === 'token') {
    // The bot came up on its own (started with the app, or connected from
    // another screen). Not while the owner is deliberately replacing a token.
    if (isLive(status) && !state.changingToken) {
      return stay(
        { ...next, step: placeStep(status, ctx), token: { kind: 'idle' }, switchedOff: false },
        [{ type: 'clear-token' }],
      );
    }
    return stay(next);
  }

  // invite or done
  if (status.state === 'off') {
    // Disconnected from somewhere else.
    const step = ctx.hasToken ? 'token' : 'create';
    const { finishHint: _hint, ...rest } = next;
    return stay({ ...rest, step, token: { kind: 'idle' }, switchedOff: step === 'token' });
  }
  if (state.finishHint === 'offline' && status.state === 'online') {
    const { finishHint: _hint, ...rest } = next;
    return stay(rest);
  }
  return stay(next);
}

export function transition(state: SetupState, event: SetupEvent, ctx: SetupContext): Transition {
  switch (event.type) {
    case 'resume': {
      if (state.step !== 'loading') return stay(state);
      // A status that was pushed while loading is newer than a missing one.
      return stay(resume(event.status ?? state.status, ctx));
    }

    case 'status':
      return onStatus(state, event.status, ctx);

    case 'open-portal':
      return stay(state, [{ type: 'open-external', url: DISCORD_DEVELOPER_PORTAL_URL }]);

    case 'next':
      return state.step === 'create' ? stay({ ...state, step: 'token', token: { kind: 'idle' } }) : stay(state);

    case 'back': {
      if (state.step !== 'token' || state.token.kind === 'connecting') return stay(state);
      if (state.changingToken) {
        // Leaving the token step without connecting keeps the bot that is already set up.
        return stay(
          { ...state, step: placeStep(state.status, ctx), token: { kind: 'idle' }, changingToken: false },
          [{ type: 'clear-token' }],
        );
      }
      return stay({ ...state, step: 'create', token: { kind: 'idle' }, switchedOff: false }, [{ type: 'clear-token' }]);
    }

    case 'submit-token': {
      if (state.step !== 'token' || state.token.kind === 'connecting') return stay(state);
      const token = cleanToken(event.token);
      const problem = tokenProblem(token);
      if (problem !== null) return stay({ ...state, token: { kind: 'failed', error: problem } });
      const requestId = state.nextRequestId;
      // A check already in flight is superseded: its answer will carry an old id and be dropped.
      return stay({ ...state, token: { kind: 'checking', requestId }, nextRequestId: requestId + 1 }, [
        { type: 'check-token', token, requestId },
      ]);
    }

    case 'token-edited':
      // A result on screen describes the text that was checked, not what is in the field now.
      if (state.step !== 'token' || state.token.kind === 'connecting' || state.token.kind === 'idle') return stay(state);
      return stay({ ...state, token: { kind: 'idle' } });

    case 'check-result': {
      if (state.token.kind !== 'checking' || state.token.requestId !== event.requestId) return stay(state);
      const { check } = event;
      if (!check.ok) return stay({ ...state, token: { kind: 'failed', error: check.error ?? copy.tokenRejected } });
      const next: SetupState = { ...state, token: { kind: 'found', botName: check.botName ?? copy.fallbackBotName } };
      if (check.inviteUrl !== undefined) next.inviteUrl = check.inviteUrl;
      return stay(next);
    }

    case 'check-failed':
      if (state.token.kind !== 'checking' || state.token.requestId !== event.requestId) return stay(state);
      return stay({ ...state, token: { kind: 'failed', error: copy.cannotReach } });

    case 'connect': {
      if (state.step !== 'token' || state.token.kind !== 'found') return stay(state);
      const token = cleanToken(event.token);
      const problem = tokenProblem(token);
      if (problem !== null) return stay({ ...state, token: { kind: 'failed', error: problem } });
      const requestId = state.nextRequestId;
      return stay(
        {
          ...state,
          token: { kind: 'connecting', requestId, botName: state.token.botName, pushed: null },
          nextRequestId: requestId + 1,
        },
        [{ type: 'connect', token, requestId }],
      );
    }

    case 'reconnect': {
      if (state.step !== 'token' || !state.switchedOff || state.token.kind === 'connecting' || state.disconnecting !== null) return stay(state);
      const requestId = state.nextRequestId;
      // A check of a pasted token that is still under way is superseded, as by another paste.
      return stay({ ...state, token: { kind: 'connecting', requestId, botName: botNameOf(state), pushed: null }, nextRequestId: requestId + 1 }, [{ type: 'reconnect', requestId }]);
    }

    case 'connect-result': {
      if (state.token.kind !== 'connecting' || state.token.requestId !== event.requestId) return stay(state);
      const result = event.status;
      // A refused token comes back as a status carrying the reason; nothing was saved.
      if (result.error !== undefined) return stay({ ...state, token: { kind: 'failed', error: result.error } });
      const adopted = state.token.pushed ?? result;
      if (adopted.state === 'off') return stay({ ...state, token: { kind: 'failed', error: copy.connectFailed } });
      const effects: SetupEffect[] = [{ type: 'clear-token' }];
      if (adopted === result) effects.push({ type: 'publish-status', status: result });
      return stay(
        {
          ...state,
          // Always the invite step, even when the bot is online at once: a new
          // token may be a different bot that is in no server yet.
          step: 'invite',
          token: { kind: 'idle' },
          status: adopted,
          changingToken: false,
          switchedOff: false,
        },
        effects,
      );
    }

    case 'connect-failed':
      if (state.token.kind !== 'connecting' || state.token.requestId !== event.requestId) return stay(state);
      // The token stays in the field: this was the connection, not the token.
      return stay({ ...state, token: { kind: 'failed', error: copy.cannotReach } });

    case 'open-invite': {
      const url = inviteUrlOf(state);
      if (state.step !== 'invite' || url === undefined) return stay(state);
      return stay(state, [{ type: 'open-external', url }]);
    }

    case 'refresh':
      return state.step === 'invite' || state.step === 'done' ? stay(state, [{ type: 'refresh-status' }]) : stay(state);

    case 'finish': {
      if (state.step !== 'invite') return stay(state);
      if (state.status?.state !== 'online') return stay({ ...state, finishHint: 'offline' });
      if (ctx.places === 0) return stay({ ...state, finishHint: 'no-place' });
      const { finishHint: _hint, ...rest } = state;
      return stay({ ...rest, step: 'done' });
    }

    case 'close':
      return state.step === 'done' ? stay(state, [{ type: 'notify-done' }]) : stay(state);

    case 'edit-places':
      return state.step === 'done' ? stay({ ...state, step: 'invite' }) : stay(state);

    case 'change-token': {
      if ((state.step !== 'invite' && state.step !== 'done') || state.disconnecting !== null) return stay(state);
      const { finishHint: _hint, ...rest } = state;
      return stay({ ...rest, step: 'token', token: { kind: 'idle' }, changingToken: true, switchedOff: false });
    }

    case 'disconnect': {
      if (state.step === 'loading' || state.disconnecting !== null || state.token.kind === 'connecting') return stay(state);
      const requestId = state.nextRequestId;
      const { disconnectError: _error, ...rest } = state;
      return stay(
        { ...rest, disconnecting: { requestId, forget: event.forget }, nextRequestId: requestId + 1 },
        [{ type: 'disconnect', forget: event.forget, requestId }],
      );
    }

    case 'disconnect-result': {
      if (state.disconnecting === null || state.disconnecting.requestId !== event.requestId) return stay(state);
      const { forget } = state.disconnecting;
      const { finishHint: _hint, inviteUrl: _invite, ...rest } = state;
      const next: SetupState = {
        ...rest,
        // Forgetting the token leaves nothing to resume from; keeping it means one paste brings the bot back.
        step: forget ? 'create' : 'token',
        token: { kind: 'idle' },
        status: event.status,
        changingToken: false,
        disconnecting: null,
        switchedOff: !forget,
      };
      return stay(next, [{ type: 'clear-token' }, { type: 'publish-status', status: event.status }]);
    }

    case 'disconnect-failed':
      if (state.disconnecting === null || state.disconnecting.requestId !== event.requestId) return stay(state);
      return stay({ ...state, disconnecting: null, disconnectError: copy.disconnectFailed });
  }
}
