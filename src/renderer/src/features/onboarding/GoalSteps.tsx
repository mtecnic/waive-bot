import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { ConnectorsView } from '../connectors/ConnectorsView';
import { featureChange } from '../mailboxes/mailboxCopy';
import { MailboxesPanel } from '../mailboxes/MailboxesPanel';
import { updateMailbox } from '../mailboxes/settingsActions';
import { copy } from './copy';
import { workflowGaps } from '../../../../shared/workflows';
import { GOAL_STEPS, GOAL_WORKFLOW, missingForHelper, normaliseAddress } from './guideMachine';
import type { GoalData, GoalStepName, GuideEvent, GuideState, HelperGoal } from './guideMachine';

type GoalState = Extract<GuideState, { step: 'goal' }>;

export interface GoalStepsProps {
  state: GoalState;
  settings: Settings;
  dispatch: (event: GuideEvent) => void;
  /** The model check found that the chosen model cannot use tools. */
  cannotUseTools?: boolean;
}

const HELPER_INTRO: Record<HelperGoal, string> = {
  inbox: copy.inboxHelper,
  documents: copy.documentsHelper,
  monitor: copy.monitorHelper,
  data: copy.dataHelper,
};

/** The computer's own time zone, for the helper's schedule. */
function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** "Skip this step" and "Back", under every step. Nothing in a goal is required. */
function StepLinks({ dispatch, busy }: { dispatch: (event: GuideEvent) => void; busy: boolean }) {
  return (
    <div className="row ob-links">
      <button type="button" className="ob-link" data-testid="goal-back" disabled={busy} onClick={() => dispatch({ type: 'goal-back' })}>
        {copy.goalBack}
      </button>
      <button type="button" className="ob-link" data-testid="goal-skip-step" disabled={busy} onClick={() => dispatch({ type: 'goal-skip-step' })}>
        {copy.goalSkipStep}
      </button>
    </div>
  );
}

function Step({ name, state, children }: { name: GoalStepName | 'finish'; state: GoalState; children: ReactNode }) {
  const steps = GOAL_STEPS[state.goal];
  const index = name === 'finish' ? -1 : steps.indexOf(name);
  return (
    <div className="ob-goal-step" data-testid={`goal-step-${name}`} data-goal={state.goal}>
      {index >= 0 && <div className="muted">{copy.goalStepOf(index + 1, steps.length)}</div>}
      {children}
    </div>
  );
}

function MailboxStep({ state, settings, dispatch }: GoalStepsProps) {
  const answer = (mailboxId: string): void => dispatch({ type: 'goal-answer', data: { mailboxId } });
  return (
    <Step name="mailbox" state={state}>
      <p>{copy.inboxMailbox}</p>
      {/* A mailbox connected earlier can be used as it is: connecting it twice would be a second sign-in for nothing. */}
      {settings.mail.mailboxes.length > 0 && (
        <div className="ob-choices">
          {settings.mail.mailboxes.map((mailbox) => (
            <button key={mailbox.id} type="button" className="ob-choice" data-testid={`goal-use-mailbox-${mailbox.id}`} onClick={() => answer(mailbox.id)}>
              <span className="ob-choice-label">{copy.inboxUseMailbox(mailbox.label)}</span>
              <span className="ob-choice-hint">{mailbox.address}</span>
            </button>
          ))}
        </div>
      )}
      <MailboxesPanel onConnected={answer} />
      <StepLinks dispatch={dispatch} busy={false} />
    </Step>
  );
}

function FolderStep({ state, dispatch }: GoalStepsProps) {
  const [busy, setBusy] = useState(false);
  const pick = async (): Promise<void> => {
    setBusy(true);
    try {
      // The folder comes from the system's own picker, so the page never names a path.
      const folder = await window.waivebot.app.pickFolder('workspace');
      // Closing the picker is not an answer; the step stays.
      if (folder !== null) dispatch({ type: 'goal-answer', data: { folder } });
    } catch {
      // Nothing was chosen; the button is there to try again.
    } finally {
      setBusy(false);
    }
  };
  return (
    <Step name="folder" state={state}>
      <p>{copy.documentsFolder}</p>
      <button type="button" data-testid="goal-pick-folder" disabled={busy} onClick={() => void pick()}>
        {copy.documentsPick}
      </button>
      <StepLinks dispatch={dispatch} busy={busy} />
    </Step>
  );
}

function AddressStep({ state, dispatch }: GoalStepsProps) {
  const [text, setText] = useState(state.data.url ?? '');
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const url = normaliseAddress(text);
    if (url === null) {
      setInvalid(true);
      return;
    }
    dispatch({ type: 'goal-answer', data: { url } });
  };
  return (
    <Step name="address" state={state}>
      <p>{copy.monitorAddress}</p>
      <form className="row" onSubmit={submit}>
        <input
          type="text"
          data-testid="goal-address"
          aria-label={copy.monitorAddressLabel}
          placeholder={copy.monitorAddressPlaceholder}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setInvalid(false);
          }}
        />
        <button type="submit" data-testid="goal-next">
          {copy.goalNext}
        </button>
      </form>
      {invalid && (
        <p className="banner banner-warn" role="alert" data-testid="goal-address-invalid">
          {copy.monitorAddressInvalid}
        </p>
      )}
      <StepLinks dispatch={dispatch} busy={false} />
    </Step>
  );
}

function LookForStep({ state, dispatch }: GoalStepsProps) {
  const [text, setText] = useState(state.data.lookFor ?? '');
  return (
    <Step name="look-for" state={state}>
      <p>{copy.monitorLookFor}</p>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          dispatch({ type: 'goal-answer', data: { lookFor: text.trim() } });
        }}
      >
        <input type="text" data-testid="goal-look-for" aria-label={copy.monitorLookForLabel} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" data-testid="goal-next">
          {copy.goalNext}
        </button>
      </form>
      <StepLinks dispatch={dispatch} busy={false} />
    </Step>
  );
}

const RHYTHMS: readonly NonNullable<GoalData['every']>[] = ['hour', 'six-hours', 'day'];

function OftenStep({ state, dispatch }: GoalStepsProps) {
  return (
    <Step name="often" state={state}>
      <p data-testid="goal-only-while-open">{copy.monitorOften}</p>
      <div className="ob-choices ob-choices-row">
        {RHYTHMS.map((every) => (
          <button key={every} type="button" className="ob-choice" data-testid={`goal-every-${every}`} onClick={() => dispatch({ type: 'goal-answer', data: { every } })}>
            <span className="ob-choice-label">{copy.monitorEvery[every]}</span>
          </button>
        ))}
      </div>
      <StepLinks dispatch={dispatch} busy={false} />
    </Step>
  );
}

function ConnectStep({ state, settings, dispatch }: GoalStepsProps) {
  const [open, setOpen] = useState(false);
  return (
    <Step name="connect" state={state}>
      <p>{copy.dataConnect}</p>
      {settings.connectors.length > 0 && (
        <div className="ob-choices">
          {settings.connectors
            .filter((connector) => connector.enabled)
            .map((connector) => (
              <button
                key={connector.id}
                type="button"
                className="ob-choice"
                data-testid={`goal-use-connector-${connector.id}`}
                onClick={() => dispatch({ type: 'goal-answer', data: { connectorId: connector.id } })}
              >
                <span className="ob-choice-label">{copy.dataUse(connector.name)}</span>
              </button>
            ))}
        </div>
      )}
      {open ? (
        // The same steps as on the "Your data" page; what is connected there appears above as a choice.
        <ConnectorsView />
      ) : (
        <button type="button" data-testid="goal-open-connect" onClick={() => setOpen(true)}>
          {copy.dataOpen}
        </button>
      )}
      <StepLinks dispatch={dispatch} busy={false} />
    </Step>
  );
}

function HelperStep({ state, settings, dispatch }: GoalStepsProps) {
  const missing = missingForHelper(state.goal, state.data);
  const taking = state.phase === 'taking';
  const mailbox = settings.mail.mailboxes.find((entry) => entry.id === state.data.mailboxId);
  // What the helper is described as doing must be what this mailbox lets it do today.
  const gaps = state.goal === 'inbox' ? workflowGaps(GOAL_WORKFLOW[state.goal], mailbox) : [];
  return (
    <Step name="helper" state={state}>
      <p>{state.goal === 'inbox' && gaps.length > 0 ? copy.inboxHelperNoLabels : HELPER_INTRO[state.goal]}</p>
      {gaps.map((gap) => (
        <div key={gap.feature} className="banner banner-warn" role="status" data-testid="goal-helper-gap">
          <p>{gap.text}</p>
          {mailbox !== undefined && featureChange(mailbox, gap.feature, true).kind === 'save' ? (
            <button
              type="button"
              data-testid="goal-helper-gap-fix"
              onClick={() => {
                const change = featureChange(mailbox, gap.feature, true);
                if (change.kind === 'save') void updateMailbox(mailbox.id, (current) => ({ ...current, features: change.features }));
              }}
            >
              {copy.inboxSwitchOnTidy}
            </button>
          ) : (
            <p>{copy.inboxTidyBackOneStep}</p>
          )}
        </div>
      ))}
      {missing !== null && (
        <p className="banner banner-warn" data-testid="goal-helper-missing">
          {copy.goalHelperMissing[missing]}
        </p>
      )}
      <button type="button" data-testid="goal-take-helper" disabled={missing !== null || taking} onClick={() => dispatch({ type: 'take-helper', timezone: localTimezone() })}>
        {taking ? copy.goalTaking : copy.goalTakeHelper}
      </button>
      {state.error !== undefined && (
        <p className="banner banner-warn" role="alert" data-testid="goal-helper-error">
          {state.error === '' ? copy.goalHelperFailed : state.error}
        </p>
      )}
      <StepLinks dispatch={dispatch} busy={taking} />
    </Step>
  );
}

function TryStep({ state, dispatch }: GoalStepsProps) {
  const trying = state.phase === 'trying';
  const inbox = state.goal === 'inbox';
  if (state.data.botId === undefined) {
    return (
      <Step name="try" state={state}>
        <p>{copy.goalNoHelper}</p>
        <StepLinks dispatch={dispatch} busy={false} />
      </Step>
    );
  }
  return (
    <Step name="try" state={state}>
      <p>{inbox ? copy.inboxTry : copy.documentsTry}</p>
      {trying ? (
        <p role="status" data-testid="goal-trying">
          {inbox ? copy.goalTrying : copy.documentsTryWaiting}
        </p>
      ) : (
        <button type="button" data-testid="goal-try-it" onClick={() => dispatch({ type: 'try-helper' })}>
          {inbox ? copy.inboxTryButton : copy.documentsTryButton}
        </button>
      )}
      {state.error !== undefined && (
        <p className="banner banner-warn" role="alert">
          {copy.goalTryNotSent}
        </p>
      )}
      <StepLinks dispatch={dispatch} busy={trying} />
    </Step>
  );
}

function closingWords(state: GoalState): string {
  const helper = state.data.botId !== undefined;
  switch (state.goal) {
    case 'inbox':
      return !helper ? copy.goalNoHelper : state.tried === true ? copy.inboxDoneTried : copy.inboxDone;
    case 'documents':
      return !helper ? copy.goalNoHelper : state.tried === true ? copy.documentsDoneTried : copy.documentsDone;
    case 'monitor':
      return helper ? copy.monitorDone : copy.goalNoHelper;
    case 'data':
      return helper ? copy.dataDone : copy.goalNoHelper;
  }
}

function FinishStep({ state, dispatch }: GoalStepsProps) {
  const setView = useAppStore((s) => s.setView);
  return (
    <Step name="finish" state={state}>
      {/* For the inbox this is where it ends: on the drafts, with the sentence that nothing was sent. */}
      <p data-testid="goal-closing">{closingWords(state)}</p>
      <div className="row ob-links">
        <button type="button" data-testid="goal-done" onClick={() => dispatch({ type: 'goal-finish' })}>
          {copy.goalFinish}
        </button>
        {state.goal === 'inbox' && state.data.botId !== undefined && (
          <button
            type="button"
            className="ob-link"
            data-testid="goal-open-mail"
            onClick={() => {
              dispatch({ type: 'goal-finish' });
              setView('mail');
            }}
          >
            {copy.inboxOpenMail}
          </button>
        )}
      </div>
    </Step>
  );
}

/**
 * The steps of one helper goal. Each asks for one thing; the helper itself is
 * made by the guide's effect from the shared workflow, so what it may do is
 * exactly what the same card under Bots would give it.
 */
export function GoalSteps(props: GoalStepsProps) {
  // A goal that needs tools says so before anything is connected.
  const cannotUseTools = props.cannotUseTools === true;
  const step = ((): ReactNode => {
    switch (props.state.at) {
      case 'mailbox':
        return <MailboxStep {...props} />;
      case 'folder':
        return <FolderStep {...props} />;
      case 'address':
        return <AddressStep {...props} />;
      case 'look-for':
        return <LookForStep {...props} />;
      case 'often':
        return <OftenStep {...props} />;
      case 'connect':
        return <ConnectStep {...props} />;
      case 'helper':
        return <HelperStep {...props} />;
      case 'try':
        return <TryStep {...props} />;
      case 'finish':
        return <FinishStep {...props} />;
    }
  })();
  return (
    <>
      {cannotUseTools && props.state.at !== 'finish' && (
        <p className="banner banner-warn" data-testid="goal-needs-tools">
          {copy.goalNeedsTools}
        </p>
      )}
      {step}
    </>
  );
}
