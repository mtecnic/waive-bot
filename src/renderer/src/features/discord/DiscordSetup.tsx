import { useEffect, useRef } from 'react';
import type { ClipboardEvent, KeyboardEvent, ReactNode, RefObject } from 'react';
import { useAppStore } from '../../state/appStore';
import { copy } from './copy';
import { ChannelPicker, PairingList, Spinner, StatusLine } from './parts';
import { placesOf } from './settingsActions';
import { botNameOf, cleanToken, inviteUrlOf, stepNumber, tokenProblem, visibleFinishHint } from './setupMachine';
import type { SetupEvent, SetupState } from './setupMachine';
import { useDiscordSetup } from './useDiscordSetup';
import './discord.css';

export interface DiscordSetupProps {
  /** True inside the first-run guide: fewer words, no section chrome. */
  compact?: boolean;
  /**
   * Called when the owner closes the finished setup: the bot is online and at
   * least one place to answer has been chosen. Without it the finished screen
   * has no closing button.
   */
  onDone?: () => void;
  /** Told which step is on screen, so a host can offer its own way out only where that makes sense. */
  onStep?: (step: SetupState['step']) => void;
}

type Dispatch = (event: SetupEvent) => void;

function StepFrame(props: { step: SetupState['step']; title: string; children: ReactNode }) {
  const n = stepNumber(props.step);
  return (
    <div className="dc-step" data-testid={`discord-step-${props.step}`}>
      {n !== null && <div className="dc-step-count">{copy.stepOf(n)}</div>}
      <h4 className="dc-title">{props.title}</h4>
      {props.children}
    </div>
  );
}

function CreateStep({ dispatch }: { dispatch: Dispatch }) {
  return (
    <StepFrame step="create" title={copy.createTitle}>
      <p>{copy.createIntro}</p>
      <div className="row">
        <button
          type="button"
          className="primary"
          data-testid="discord-open-portal"
          onClick={() => {
            dispatch({ type: 'open-portal' });
          }}
        >
          {copy.openPortal}
        </button>
      </div>
      <ol className="dc-guide">
        {copy.createGuide.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ol>
      <p className="dc-note" data-testid="discord-no-switches">
        {copy.noSwitches}
      </p>
      <p className="dc-note" data-testid="discord-untested-setup">
        {copy.untested}
      </p>
      <div className="row">
        <button
          type="button"
          data-testid="discord-next"
          onClick={() => {
            dispatch({ type: 'next' });
          }}
        >
          {copy.haveToken}
        </button>
      </div>
    </StepFrame>
  );
}

function TokenStep(props: {
  state: SetupState;
  dispatch: Dispatch;
  tokenInput: RefObject<HTMLInputElement | null>;
}) {
  const { state, dispatch, tokenInput } = props;
  const phase = state.token;
  const connecting = phase.kind === 'connecting';
  // Length of the field before the latest change, to tell typing from text dropped in all at once.
  const lastLength = useRef(0);

  const submit = (raw: string): void => {
    dispatch({ type: 'submit-token', token: raw });
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = cleanToken(e.clipboardData.getData('text'));
    if (pasted === '') return;
    // The paste replaces whatever was there: a token is never edited in the middle.
    e.preventDefault();
    e.currentTarget.value = pasted;
    lastLength.current = pasted.length;
    submit(pasted);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    submit(e.currentTarget.value);
  };
  const onChange = (value: string): void => {
    // Typing and Backspace change the length by exactly one; anything else replaced the text wholesale.
    const jumped = Math.abs(value.length - lastLength.current) !== 1;
    lastLength.current = value.length;
    // Text that arrives all at once (drag and drop, a password manager) is
    // checked like a paste when it has the shape of a token.
    if (jumped && tokenProblem(cleanToken(value)) === null) submit(value);
    else dispatch({ type: 'token-edited' });
  };

  return (
    <StepFrame step="token" title={copy.tokenTitle}>
      <p>{state.switchedOff ? copy.tokenSwitchedOff : copy.tokenIntro}</p>
      {state.switchedOff && (
        <div className="row">
          <button
            type="button"
            className="primary"
            data-testid="discord-reconnect"
            disabled={connecting || state.disconnecting !== null}
            onClick={() => {
              dispatch({ type: 'reconnect' });
            }}
          >
            {copy.reconnect}
          </button>
        </div>
      )}
      <div className="row dc-token-row">
        <input
          ref={tokenInput}
          type="password"
          data-testid="discord-token"
          aria-label={copy.tokenLabel}
          placeholder={copy.tokenPlaceholder}
          autoComplete="off"
          spellCheck={false}
          disabled={connecting}
          onPaste={onPaste}
          onKeyDown={onKeyDown}
          onChange={(e) => {
            onChange(e.target.value);
          }}
        />
        {(phase.kind === 'idle' || phase.kind === 'failed') && (
          <button
            type="button"
            data-testid="discord-check"
            onClick={() => {
              submit(tokenInput.current?.value ?? '');
            }}
          >
            {copy.tokenCheck}
          </button>
        )}
      </div>
      <div className="dc-result" data-testid="discord-check-result" data-phase={phase.kind} role="status" aria-live="polite">
        {phase.kind === 'checking' && (
          <>
            <Spinner /> <span>{copy.tokenChecking}</span>
          </>
        )}
        {(phase.kind === 'found' || connecting) && <span className="dc-found">{copy.tokenFound(phase.botName)}</span>}
        {phase.kind === 'found' && (
          <button
            type="button"
            className="primary"
            data-testid="discord-connect"
            onClick={() => {
              dispatch({ type: 'connect', token: tokenInput.current?.value ?? '' });
            }}
          >
            {copy.connect}
          </button>
        )}
        {connecting && (
          <>
            <Spinner /> <span>{copy.connecting}</span>
          </>
        )}
        {phase.kind === 'failed' && <span className="inline-error">{phase.error}</span>}
      </div>
      <div className="row dc-links">
        <button
          type="button"
          className="ghost"
          data-testid="discord-back"
          disabled={connecting}
          onClick={() => {
            dispatch({ type: 'back' });
          }}
        >
          {state.changingToken ? copy.keepCurrentBot : copy.back}
        </button>
        {state.switchedOff && (
          <button
            type="button"
            className="ghost"
            data-testid="discord-forget"
            disabled={connecting || state.disconnecting !== null}
            onClick={() => {
              dispatch({ type: 'disconnect', forget: true });
            }}
          >
            {copy.forgetBot}
          </button>
        )}
      </div>
      {state.disconnectError !== undefined && <p className="inline-error">{state.disconnectError}</p>}
    </StepFrame>
  );
}

function InviteStep({ state, dispatch, compact }: { state: SetupState; dispatch: Dispatch; compact: boolean }) {
  const discord = useAppStore((s) => s.settings?.integrations.discord);
  const inviteUrl = inviteUrlOf(state);
  if (discord === undefined) return null;
  const finishHint = visibleFinishHint(state, { hasToken: true, places: placesOf(discord) });
  return (
    <StepFrame step="invite" title={copy.inviteTitle}>
      {!compact && <p>{copy.inviteIntro}</p>}
      <div className="row">
        <button
          type="button"
          className="primary"
          data-testid="discord-invite"
          disabled={inviteUrl === undefined}
          onClick={() => {
            dispatch({ type: 'open-invite' });
          }}
        >
          {copy.invite}
        </button>
        <StatusLine status={state.status} botName={botNameOf(state, discord.botName)} />
      </div>
      {inviteUrl === undefined && <p className="muted">{copy.inviteMissing}</p>}
      <ChannelPicker status={state.status} discord={discord} />
      <PairingList status={state.status} discord={discord} />
      <div className="row">
        <button
          type="button"
          className="primary"
          data-testid="discord-finish"
          onClick={() => {
            dispatch({ type: 'finish' });
          }}
        >
          {copy.finish}
        </button>
        <span className="dc-links">
          <button
            type="button"
            className="ghost"
            data-testid="discord-change-token"
            onClick={() => {
              dispatch({ type: 'change-token' });
            }}
          >
            {copy.changeToken}
          </button>
        </span>
      </div>
      {finishHint !== undefined && (
        <p className="banner banner-warn" data-testid="discord-finish-hint">
          {finishHint === 'offline' ? copy.finishNeedsOnline : copy.finishNeedsPlace}
        </p>
      )}
    </StepFrame>
  );
}

function DoneStep(props: { state: SetupState; dispatch: Dispatch; canClose: boolean }) {
  const { state, dispatch } = props;
  const savedName = useAppStore((s) => s.settings?.integrations.discord.botName);
  const name = botNameOf(state, savedName);
  const botState = state.status?.state ?? 'off';
  const heading =
    botState === 'online'
      ? copy.doneOnline
      : botState === 'connecting'
        ? copy.doneConnecting
        : botState === 'error'
          ? copy.doneError
          : copy.doneOff;
  const busy = state.disconnecting !== null;
  return (
    <div className="dc-step" data-testid="discord-done">
      <h4 className="dc-title">{heading}</h4>
      <StatusLine status={state.status} botName={name} />
      <p>{copy.tryIt(name)}</p>
      <p className="dc-note">{copy.onlyWhileOpen}</p>
      <div className="row">
        {props.canClose && (
          <button
            type="button"
            className="primary"
            data-testid="discord-close"
            onClick={() => {
              dispatch({ type: 'close' });
            }}
          >
            {copy.close}
          </button>
        )}
        <span className="dc-links row">
          <button
            type="button"
            className="ghost"
            data-testid="discord-edit-places"
            onClick={() => {
              dispatch({ type: 'edit-places' });
            }}
          >
            {copy.editPlaces}
          </button>
          <button
            type="button"
            className="ghost"
            data-testid="discord-disconnect"
            disabled={busy}
            onClick={() => {
              dispatch({ type: 'disconnect', forget: false });
            }}
          >
            {copy.disconnect}
          </button>
        </span>
      </div>
      {state.disconnectError !== undefined && <p className="inline-error">{state.disconnectError}</p>}
    </div>
  );
}

/**
 * Connects a Discord bot in three steps (create it, paste its token, invite
 * it), then picks where it may answer and approves people who message it.
 * Where the owner is in those steps is decided by setupMachine; this file only
 * draws the current step.
 */
export function DiscordSetup({ compact = false, onDone, onStep }: DiscordSetupProps) {
  const { state, dispatch, tokenInput } = useDiscordSetup(onDone);
  const onStepRef = useRef(onStep);
  onStepRef.current = onStep;
  const step = state.step;
  useEffect(() => {
    onStepRef.current?.(step);
  }, [step]);

  let body: ReactNode;
  switch (state.step) {
    case 'loading':
      body = <p className="muted">{copy.loading}</p>;
      break;
    case 'create':
      body = <CreateStep dispatch={dispatch} />;
      break;
    case 'token':
      body = <TokenStep state={state} dispatch={dispatch} tokenInput={tokenInput} />;
      break;
    case 'invite':
      body = <InviteStep state={state} dispatch={dispatch} compact={compact} />;
      break;
    case 'done':
      body = <DoneStep state={state} dispatch={dispatch} canClose={onDone !== undefined} />;
      break;
  }

  return (
    <div className={compact ? 'dc-setup dc-compact' : 'dc-setup'} data-testid="discord-setup" data-step={state.step}>
      {body}
    </div>
  );
}
