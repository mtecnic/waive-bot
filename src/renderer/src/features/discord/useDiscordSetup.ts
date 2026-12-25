import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useAppStore } from '../../state/appStore';
import { placesOf } from './settingsActions';
import { initialState, transition } from './setupMachine';
import type { SetupContext, SetupEffect, SetupEvent, SetupState } from './setupMachine';

export interface DiscordSetupDriver {
  state: SetupState;
  dispatch: (event: SetupEvent) => void;
  /** The token field. Its text lives only in the DOM, never in React state. */
  tokenInput: RefObject<HTMLInputElement | null>;
}

/** Runs the setup machine against the real bridge: feeds it statuses and carries out its effects. */
export function useDiscordSetup(onDone?: () => void): DiscordSetupDriver {
  const status = useAppStore((s) => s.discord);
  const discord = useAppStore((s) => s.settings?.integrations.discord);
  const [state, setState] = useState<SetupState>(initialState);
  const stateRef = useRef(state);
  const tokenInput = useRef<HTMLInputElement | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const [hasToken, setHasToken] = useState<boolean | null>(null);
  const ctxRef = useRef<SetupContext>({ hasToken: false, places: 0 });
  ctxRef.current = { hasToken: hasToken === true, places: discord === undefined ? 0 : placesOf(discord) };
  const dispatchRef = useRef<(event: SetupEvent) => void>(() => undefined);
  const alive = useRef(true);

  const runEffect = useCallback((effect: SetupEffect): void => {
    const send = (event: SetupEvent): void => {
      // Answers that arrive after the screen closed have nowhere to go.
      if (alive.current) dispatchRef.current(event);
    };
    const api = window.waivebot;
    switch (effect.type) {
      case 'open-external':
        void api.app.openExternal(effect.url).catch(() => undefined);
        return;
      case 'check-token':
        api.discord.checkToken(effect.token).then(
          (check) => {
            send({ type: 'check-result', requestId: effect.requestId, check });
          },
          () => {
            send({ type: 'check-failed', requestId: effect.requestId });
          },
        );
        return;
      case 'connect':
        api.discord.connect(effect.token).then(
          (result) => {
            send({ type: 'connect-result', requestId: effect.requestId, status: result });
          },
          () => {
            send({ type: 'connect-failed', requestId: effect.requestId });
          },
        );
        return;
      case 'reconnect':
        // The answer in this screen's own form is asked for once the bot is started; a refusal has its reason with it.
        api.gateway
          .reconnect('discord')
          .then(async (next) => {
            const now = await api.discord.status();
            return next.error !== undefined ? { ...now, error: next.error } : now;
          })
          .then(
            (result) => {
              send({ type: 'connect-result', requestId: effect.requestId, status: result });
            },
            () => {
              send({ type: 'connect-failed', requestId: effect.requestId });
            },
          );
        return;
      case 'clear-token':
        if (tokenInput.current !== null) tokenInput.current.value = '';
        return;
      case 'publish-status':
        useAppStore.getState().acceptDiscordStatus(effect.status);
        return;
      case 'refresh-status':
        void useAppStore.getState().refreshDiscord();
        return;
      case 'disconnect':
        api.discord.disconnect(effect.forget).then(
          (result) => {
            send({ type: 'disconnect-result', requestId: effect.requestId, status: result });
          },
          () => {
            send({ type: 'disconnect-failed', requestId: effect.requestId });
          },
        );
        return;
      case 'notify-done':
        onDoneRef.current?.();
        return;
    }
  }, []);

  const dispatch = useCallback(
    (event: SetupEvent): void => {
      const result = transition(stateRef.current, event, ctxRef.current);
      stateRef.current = result.state;
      setState(result.state);
      for (const effect of result.effects) runEffect(effect);
    },
    [runEffect],
  );
  dispatchRef.current = dispatch;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Whether a token is saved can change whenever the bot is connected or
  // disconnected, here or from another screen, so it is asked again each time
  // the bot changes state.
  const botState = status?.state;
  useEffect(() => {
    let current = true;
    window.waivebot.discord.hasToken().then(
      (has) => {
        if (current) setHasToken(has);
      },
      () => {
        if (current) setHasToken(false);
      },
    );
    return () => {
      current = false;
    };
  }, [botState]);

  useEffect(() => {
    if (hasToken === null) return;
    ctxRef.current = { ...ctxRef.current, hasToken };
    if (stateRef.current.step === 'loading') dispatch({ type: 'resume', status });
    else if (status !== null) dispatch({ type: 'status', status });
  }, [status, hasToken, dispatch]);

  return { state, dispatch, tokenInput };
}
