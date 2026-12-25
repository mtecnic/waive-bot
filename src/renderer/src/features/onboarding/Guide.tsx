import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { HealthProgress, HealthReport } from '../../../../shared/models';
import { PRESETS, findPreset, providerFromPreset, runtimeLabel, sameEndpoint, uniqueProviderId } from '../../../../shared/presets';
import type { ImportSource } from '../../../../shared/importer';
import { ImporterCard } from '../importer/ImporterCard';
import type { ProviderPreset } from '../../../../shared/presets';
import type { ModelRef, ProviderLocation, Settings } from '../../../../shared/settings';
import { providerLocation, splitModelRef } from '../../../../shared/settings';
import { providerFromDraft } from '../settings/presets';
import { applyWorkflow, GOALS_BUILT } from '../../../../shared/workflows';
import { BrandMark } from '../../shell/BrandMark';
import { useAppStore } from '../../state/appStore';
import { chatStore, useChatStore } from '../chat/store';
import { FolderCard } from './FolderCard';
import { errorText } from '../chat/errorMessages';
import { DiscordSetup } from '../discord/DiscordSetup';
import { GoalSteps } from './GoalSteps';
import { copy, offersNetworkModel } from './copy';
import { STEP_HEALTH, STEP_MODEL, resume, shortList, transition, withCandidate } from './guideMachine';
import type { Candidate, GuideContext, GuideEffect, GuideEvent, GuideState, HelperGoal, KeyFailure } from './guideMachine';
import { CUSTOM_SERVER_COPY, customServerDraft, customServerProblem, EMPTY_CUSTOM_SERVER } from './customServer';
import type { CustomServerInput } from './customServer';
import { HealthPanel } from './HealthPanel';
import { ModelDownload } from '../modelDownload/ModelDownload';
import { findOffer, MEANING_OFFER } from '../../../../shared/modelOffers';

export interface GuideProps {
  settings: Settings;
  /**
   * Sends a ready-made first message as the user, when they tap for it.
   * Returns false when nothing could be sent.
   */
  onStarter?: (text: string) => boolean;
  /**
   * The real conversation (the message list), or null before the first
   * message. The guide places it among its own steps; it must stay visible.
   */
  children?: ReactNode;
}

const STICK_THRESHOLD_PX = 48;
const STEP_TOP_GAP_PX = 8;
// Shorter than any real key, long enough that a stray pasted word is not sent off for testing.
const MIN_PASTED_KEY = 12;

function contextOf(settings: Settings | null): GuideContext {
  if (settings === null) return { providers: [] };
  const main = settings.roles.main;
  return {
    providers: settings.providers,
    ...(main !== undefined ? { main } : {}),
    mailboxIds: settings.mail.mailboxes.map((mailbox) => mailbox.id),
    connectorIds: settings.connectors.filter((connector) => connector.enabled).map((connector) => connector.id),
    botIds: settings.bots.map((bot) => bot.id),
  };
}

function classifyKeyError(error: unknown): KeyFailure {
  // The model list call fails the same way for a bad key and for no
  // connection; the wording of the failure is the only thing that tells them apart.
  return /\b(401|403)\b|unauthor|forbidden|api key|invalid.*key|rejected/i.test(errorText(error))
    ? 'rejected'
    : 'unreachable';
}

const HELPER_GOAL_CARDS: readonly { goal: HelperGoal; label: string; hint: string }[] = [
  { goal: 'inbox', label: copy.goalInbox, hint: copy.goalInboxHint },
  { goal: 'documents', label: copy.goalDocuments, hint: copy.goalDocumentsHint },
  { goal: 'monitor', label: copy.goalMonitor, hint: copy.goalMonitorHint },
  { goal: 'data', label: copy.goalData, hint: copy.goalDataHint },
];

/** A message from the guide. Drawn apart from the assistant's replies and never part of the conversation. */
function GuideMessage({ children }: { children: ReactNode }) {
  return (
    <div className="ob-message" data-testid="guide-message">
      <div className="ob-from">
        <BrandMark size={18} />
        {copy.guideName}
      </div>
      {children}
    </div>
  );
}

function Choice(props: {
  id: string;
  /** Used as it is, instead of the usual "guide-choice-<id>". */
  testId?: string;
  label: string;
  hint?: string;
  primary?: boolean;
  disabled?: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      className={props.primary === true ? 'ob-choice primary' : 'ob-choice'}
      data-testid={props.testId ?? `guide-choice-${props.id}`}
      disabled={props.disabled}
      onClick={props.onPick}
    >
      <span className="ob-choice-label">{props.label}</span>
      {props.hint !== undefined && <span className="ob-choice-hint">{props.hint}</span>}
    </button>
  );
}

function LinkChoice({ id, label, onPick }: { id: string; label: string; onPick: () => void }) {
  return (
    <button type="button" className="ob-link" data-testid={`guide-choice-${id}`} onClick={onPick}>
      {label}
    </button>
  );
}

/** "192.168.1.0/24" as the first and last address a person could recognise from their router. */
function friendlyRange(subnet: string): string {
  const match = /^(\d+\.\d+\.\d+)\.0\/24$/.exec(subnet);
  return match?.[1] === undefined ? subnet : `${match[1]}.1 to ${match[1]}.254`;
}

function ScanProgressBar() {
  const progress = useAppStore((s) => s.scan.progress);
  const subnets = progress?.subnets ?? [];
  const done = progress?.done ?? 0;
  const total = progress?.total ?? 0;
  const found = progress?.found ?? 0;
  return (
    <div className="ob-scan" data-testid="scan-progress" data-found={found}>
      <progress
        className="ob-scan-bar"
        aria-label={copy.scanning}
        {...(progress === null || total === 0 ? {} : { value: done, max: total })}
      />
      <div className="row ob-scan-text">
        <span>{progress?.phase === 'probe' ? copy.scanAsking : copy.scanLooking}</span>
        {total > 0 && <span className="muted">{copy.scanProgress(done, total)}</span>}
        <span className="spacer" />
        <strong data-testid="scan-found">{copy.scanFound(found)}</strong>
      </div>
      {subnets.length > 0 && (
        // Says exactly which addresses are being asked, so "my network" is not left to trust.
        <div className="muted ob-scan-where" data-testid="scan-where">
          {copy.scanWhere(subnets.map(friendlyRange).join(', '))}
        </div>
      )}
    </div>
  );
}

/** The form for a server the app has no entry of its own for. The key typed here goes to the vault when the form is sent, and is cleared from the page. */
function CustomServerEntry(props: { phase: 'enter' | 'testing' | 'failed'; reason: KeyFailure | undefined; dispatch: (event: GuideEvent) => void }) {
  const { phase, reason, dispatch } = props;
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const [draft, setDraft] = useState<CustomServerInput>(EMPTY_CUSTOM_SERVER);
  const [problem, setProblem] = useState<string | null>(null);
  const testing = phase === 'testing';
  const failure =
    phase !== 'failed' || reason === undefined
      ? null
      : reason === 'rejected'
        ? CUSTOM_SERVER_COPY.rejected
        : reason === 'unreachable'
          ? CUSTOM_SERVER_COPY.unreachable
          : reason === 'no-models'
            ? CUSTOM_SERVER_COPY.noModels
            : reason === 'no-vault'
              ? CUSTOM_SERVER_COPY.noVault
              : CUSTOM_SERVER_COPY.notSaved;
  const needsKey = draft.auth !== 'none';

  return (
    <form
      className="ob-key ob-custom-server"
      data-testid="guide-custom-server"
      onSubmit={(e) => {
        e.preventDefault();
        const wrong = customServerProblem(draft, vaultAvailable !== false);
        setProblem(wrong);
        if (wrong !== null) return;
        dispatch({ type: 'submit-custom', server: { ...draft, baseUrl: draft.baseUrl.trim(), header: draft.header.trim(), key: draft.key.trim() } });
        // The key is on its way to the vault; the page keeps the address and forgets the key.
        setDraft((current) => ({ ...current, key: '' }));
      }}
    >
      <label className="ob-field">
        <span>{CUSTOM_SERVER_COPY.address}</span>
        <input
          data-testid="guide-custom-url"
          value={draft.baseUrl}
          maxLength={2048}
          spellCheck={false}
          autoComplete="off"
          placeholder={CUSTOM_SERVER_COPY.addressPlaceholder}
          disabled={testing}
          onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
        />
        <small className="muted">{CUSTOM_SERVER_COPY.addressHelp}</small>
      </label>
      <fieldset className="ob-field" disabled={testing}>
        <legend>{CUSTOM_SERVER_COPY.authTitle}</legend>
        {(['none', 'bearer', 'custom-header'] as const).map((choice) => (
          <label key={choice} className="ob-radio">
            <input type="radio" name="custom-server-auth" data-testid={`guide-custom-auth-${choice}`} checked={draft.auth === choice} onChange={() => setDraft({ ...draft, auth: choice })} />
            <span>
              {CUSTOM_SERVER_COPY.auth[choice]}
              <small className="muted"> {CUSTOM_SERVER_COPY.authHelp[choice]}</small>
            </span>
          </label>
        ))}
      </fieldset>
      {draft.auth === 'custom-header' && (
        <label className="ob-field">
          <span>{CUSTOM_SERVER_COPY.header}</span>
          <input
            data-testid="guide-custom-header"
            value={draft.header}
            maxLength={64}
            spellCheck={false}
            autoComplete="off"
            placeholder={CUSTOM_SERVER_COPY.headerPlaceholder}
            disabled={testing}
            onChange={(e) => setDraft({ ...draft, header: e.target.value })}
          />
        </label>
      )}
      {needsKey && (
        <label className="ob-field">
          <span>{CUSTOM_SERVER_COPY.key}</span>
          <input data-testid="guide-custom-key" type="password" value={draft.key} maxLength={4096} spellCheck={false} autoComplete="off" disabled={testing || vaultAvailable === false} onChange={(e) => setDraft({ ...draft, key: e.target.value })} />
          <small className="muted">{vaultAvailable === false ? CUSTOM_SERVER_COPY.noVault : CUSTOM_SERVER_COPY.keyHelp}</small>
        </label>
      )}
      <div className="row">
        <button type="submit" className="primary" data-testid="guide-choice-test-custom" disabled={testing}>
          {CUSTOM_SERVER_COPY.submit}
        </button>
      </div>
      {testing ? (
        <p className="muted" role="status" data-testid="guide-custom-testing">
          {CUSTOM_SERVER_COPY.testing}
        </p>
      ) : problem !== null || failure !== null ? (
        <p className="inline-error" role="alert" data-testid="guide-custom-error">
          {problem ?? failure}
        </p>
      ) : null}
    </form>
  );
}

function KeyEntry(props: {
  preset: ProviderPreset;
  phase: 'enter' | 'testing' | 'failed';
  reason: KeyFailure | undefined;
  dispatch: (event: GuideEvent) => void;
}) {
  const { preset, phase, reason, dispatch } = props;
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const [value, setValue] = useState('');
  const testing = phase === 'testing';

  if (vaultAvailable === false) {
    return <p className="banner banner-warn">{copy.keyNoVault}</p>;
  }

  const failure =
    phase !== 'failed' || reason === undefined
      ? null
      : reason === 'rejected'
        ? copy.keyRejected
        : reason === 'unreachable'
          ? copy.keyUnreachable(preset.label)
          : reason === 'no-models'
            ? copy.keyNoModels(preset.label)
            : reason === 'no-vault'
              ? copy.keyNoVault
              : copy.keyNotSaved;

  const submit = (key: string): void => {
    setValue('');
    dispatch({ type: 'submit-key', key });
  };

  return (
    <form
      className="ob-key"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim() !== '') submit(value);
      }}
    >
      {preset.keyPageUrl !== undefined && (
        <Choice
          id="open-key-page"
          label={copy.openKeyPage(preset.label)}
          primary
          onPick={() => {
            if (preset.keyPageUrl !== undefined) dispatch({ type: 'open-key-page', url: preset.keyPageUrl });
          }}
        />
      )}
      <div className="row">
        <input
          type="password"
          className="ob-key-input"
          data-testid="guide-key-input"
          autoComplete="off"
          spellCheck={false}
          aria-label={copy.keyLabel}
          placeholder={preset.keyHint === undefined ? copy.keyPlaceholder : `${copy.keyPlaceholder} (${preset.keyHint})`}
          disabled={testing}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
          }}
          onPaste={(e) => {
            // One paste is the whole step: a pasted key is tested straight away.
            const pasted = e.clipboardData.getData('text').trim();
            if (value !== '' || pasted.length < MIN_PASTED_KEY || /\s/.test(pasted)) return;
            e.preventDefault();
            submit(pasted);
          }}
        />
        <button type="submit" data-testid="guide-choice-test-key" disabled={testing || value.trim() === ''}>
          {copy.testKey}
        </button>
      </div>
      {testing ? (
        <p className="muted" role="status" data-testid="guide-key-testing">
          {copy.keyTesting}
        </p>
      ) : failure !== null ? (
        <p className="inline-error" role="alert" data-testid="guide-key-error">
          {failure}
        </p>
      ) : (
        <p className="muted">{copy.keyPrivacy}</p>
      )}
    </form>
  );
}

function modelName(model: ModelRef | undefined): string {
  return model === undefined ? '' : splitModelRef(model).modelId;
}

function candidateWhere(c: Candidate): 'this-pc' | 'network' | 'online' {
  return c.location;
}

function StepView(props: {
  state: GuideState;
  dispatch: (event: GuideEvent) => void;
  healthReport: (model: ModelRef) => HealthReport | undefined;
  /** Where a check that is running is, as the app last heard. */
  healthProgress: (model: ModelRef) => HealthProgress | undefined;
  onCancelHealth: (model: ModelRef) => void;
  simple: boolean;
  settings: Settings;
  /** Which of the Discord steps is on screen, as reported by them. */
  discordStep: string;
  onDiscordStep: (step: string) => void;
}) {
  const { state, dispatch, simple, discordStep } = props;
  // One that was started in Settings, or before a second look, is shown here too: this is where it leads.
  const downloading = useAppStore((s) => s.modelDownload.state === 'running');
  /** Ollama is here without a model: the app can have it download one. */
  const canDownload = downloading || ('ollamaHere' in state && state.ollamaHere === true);
  const downloadHere = canDownload ? (
    <>
      <ModelDownload place="guide" />
      <p className="muted">{copy.orElse}</p>
    </>
  ) : null;
  // The way to get Ollama, for a PC that has none.
  const getModel = canDownload ? null : (
    <Choice
      id="get-model"
      label={copy.getModelCard}
      hint={copy.getModelCardHint}
      onPick={() => {
        dispatch({ type: 'get-model' });
      }}
    />
  );
  const elsewhere = (
    <div className="row ob-links">
      <LinkChoice
        id="scan-network"
        label={copy.scanCard}
        onPick={() => {
          dispatch({ type: 'scan-network' });
        }}
      />
      <LinkChoice
        id="online"
        label={copy.onlineCard}
        onPick={() => {
          dispatch({ type: 'online' });
        }}
      />
    </div>
  );

  switch (state.step) {
    case 'detecting':
      return (
        <GuideMessage>
          <p role="status" data-testid="guide-detecting">
            {copy.detecting}
          </p>
        </GuideMessage>
      );

    case 'found': {
      const best = state.candidates[0];
      if (best === undefined) return null;
      const bestSource = best.sourceLabel === '' ? copy.runningWhere(candidateWhere(best)) : best.sourceLabel;
      const listed = state.showEvery === true ? state.candidates : shortList(state.candidates);
      return (
        <GuideMessage>
          {state.error !== undefined && (
            <p className="inline-error" role="alert">
              {copy.couldNotSave}
            </p>
          )}
          {offersNetworkModel(state.candidates) && (
            <p className="muted" role="note" data-testid="guide-network-plain">
              {copy.networkPlainHttp}
            </p>
          )}
          {!state.showAll ? (
            <>
              <p>
                {state.candidates.length === 1
                  ? copy.foundOne(best.modelId, candidateWhere(best))
                  : copy.foundSeveral(state.candidates.length, best.modelId, candidateWhere(best))}
              </p>
              <div className="ob-choices">
                <Choice
                  id="use-model"
                  primary
                  label={copy.useModel(best.modelId, candidateWhere(best))}
                  hint={best.loaded ? `${bestSource}, ${copy.modelReady}` : bestSource}
                  onPick={() => {
                    dispatch({ type: 'choose', key: best.key });
                  }}
                />
              </div>
              <div className="row ob-links">
                <LinkChoice
                  id="change"
                  label={copy.change}
                  onPick={() => {
                    dispatch({ type: 'show-all' });
                  }}
                />
              </div>
            </>
          ) : (
            <>
              <p>
                {copy.pickModel}
                {listed.some((c) => c.recommended === true) && state.showEvery !== true ? ` ${copy.recommendedModels}` : ''}
              </p>
              <div className="ob-choices">
                {listed.map((c, i) => (
                  <Choice
                    key={c.key}
                    id={`model-${String(i)}`}
                    primary={i === 0}
                    label={copy.modelOption(c.modelId, c.sourceLabel, candidateWhere(c))}
                    {...(c.loaded ? { hint: copy.modelReady } : {})}
                    onPick={() => {
                      dispatch({ type: 'choose', key: c.key });
                    }}
                  />
                ))}
              </div>
              {listed.length < state.candidates.length && (
                <div className="row ob-links">
                  <LinkChoice
                    id="show-every"
                    label={copy.showEvery(state.candidates.length)}
                    onPick={() => {
                      dispatch({ type: 'show-every' });
                    }}
                  />
                </div>
              )}
              <p className="muted">{copy.lookElsewhere}</p>
              {elsewhere}
            </>
          )}
        </GuideMessage>
      );
    }

    case 'nothing-found':
      return (
        <GuideMessage>
          <p data-testid="guide-nothing-found">{downloading ? copy.whenDownloaded : canDownload ? copy.emptyOllama : copy.nothingFound}</p>
          {state.emptyRuntimes
            .filter((name) => !(state.ollamaHere === true && name === runtimeLabel('ollama')))
            .map((name) => (
              <p key={name} className="banner banner-warn">
                {copy.emptyRuntime(name)}
              </p>
            ))}
          {downloadHere}
          <div className="ob-choices">
            {state.current !== undefined && (
              <Choice
                id="keep-current"
                primary
                label={copy.keepCurrent(modelName(state.current))}
                onPick={() => {
                  dispatch({ type: 'keep-current' });
                }}
              />
            )}
            <Choice
              id="scan-network"
              primary={state.current === undefined && downloadHere === null}
              label={copy.scanCard}
              hint={`${copy.scanCardHint} ${copy.scanPromise}`}
              onPick={() => {
                dispatch({ type: 'scan-network' });
              }}
            />
            <Choice
              id="online"
              label={copy.onlineCard}
              hint={copy.onlineCardHint}
              onPick={() => {
                dispatch({ type: 'online' });
              }}
            />
            {getModel}
          </div>
          {state.downloadOpened === true && (
            <p role="status" data-testid="guide-get-model-next">
              {copy.getModelNext}
            </p>
          )}
          <div className="row ob-links">
            <LinkChoice
              id="restart"
              label={copy.restart}
              onPick={() => {
                dispatch({ type: 'restart' });
              }}
            />
            <LinkChoice
              id="later"
              label={copy.later}
              onPick={() => {
                dispatch({ type: 'skip' });
              }}
            />
          </div>
        </GuideMessage>
      );

    case 'scanning':
      return (
        <GuideMessage>
          <p role="status">{copy.scanning}</p>
          <ScanProgressBar />
          <p className="muted">{copy.scanPromise}</p>
        </GuideMessage>
      );

    case 'scan-none':
      return (
        <GuideMessage>
          <p data-testid="guide-scan-none">{state.failed ? copy.scanFailed : copy.scanNone}</p>
          {canDownload && <p>{downloading ? copy.whenDownloaded : copy.emptyOllama}</p>}
          {downloadHere}
          <div className="ob-choices">
            <Choice
              id="online"
              primary={downloadHere === null}
              label={copy.onlineCard}
              hint={copy.onlineCardHint}
              onPick={() => {
                dispatch({ type: 'online' });
              }}
            />
            <Choice
              id="scan-network"
              label={copy.scanAgain}
              onPick={() => {
                dispatch({ type: 'scan-network' });
              }}
            />
            {getModel}
          </div>
          {state.downloadOpened === true && (
            <p role="status" data-testid="guide-get-model-next">
              {copy.getModelNext}
            </p>
          )}
          <div className="row ob-links">
            <LinkChoice
              id="restart"
              label={copy.restart}
              onPick={() => {
                dispatch({ type: 'restart' });
              }}
            />
            <LinkChoice
              id="later"
              label={copy.later}
              onPick={() => {
                dispatch({ type: 'skip' });
              }}
            />
          </div>
        </GuideMessage>
      );

    case 'online-pick':
      return (
        <GuideMessage>
          <p>{copy.onlinePick}</p>
          <div className="ob-choices ob-choices-grid">
            {PRESETS.filter((p) => p.kind === 'online' && p.advanced !== true).map((p, i) => (
              <Choice
                key={p.id}
                id={`provider-${p.id}`}
                label={p.label}
                // One clear default for someone who has no account anywhere yet.
                primary={i === 0}
                {...(p.blurb !== undefined ? { hint: p.blurb } : {})}
                onPick={() => {
                  dispatch({ type: 'pick-provider', presetId: p.id });
                }}
              />
            ))}
            {/* For a server the list has no entry for: its address and how it is signed in to. */}
            <Choice
              id="provider-custom-server"
              label={CUSTOM_SERVER_COPY.choice}
              hint={CUSTOM_SERVER_COPY.choiceHint}
              onPick={() => {
                dispatch({ type: 'pick-custom' });
              }}
            />
          </div>
          <div className="row ob-links">
            <LinkChoice
              id="restart"
              label={copy.restart}
              onPick={() => {
                dispatch({ type: 'restart' });
              }}
            />
            <LinkChoice
              id="later"
              label={copy.later}
              onPick={() => {
                dispatch({ type: 'skip' });
              }}
            />
          </div>
        </GuideMessage>
      );

    case 'custom-server':
      return (
        <GuideMessage>
          <p>{CUSTOM_SERVER_COPY.intro}</p>
          <CustomServerEntry phase={state.phase} reason={state.reason} dispatch={dispatch} />
          {state.phase !== 'testing' && (
            <div className="row ob-links">
              <LinkChoice
                id="other-provider"
                label={copy.otherProvider}
                onPick={() => {
                  dispatch({ type: 'online' });
                }}
              />
            </div>
          )}
        </GuideMessage>
      );

    case 'online-key': {
      const preset = findPreset(state.presetId);
      if (preset === undefined) return null;
      return (
        <GuideMessage>
          <p>{copy.onlineKeyIntro(preset.label)}</p>
          <KeyEntry preset={preset} phase={state.phase} reason={state.reason} dispatch={dispatch} />
          {state.phase !== 'testing' && (
            <div className="row ob-links">
              <LinkChoice
                id="other-provider"
                label={copy.otherProvider}
                onPick={() => {
                  dispatch({ type: 'online' });
                }}
              />
            </div>
          )}
        </GuideMessage>
      );
    }

    case 'connecting':
      return (
        <GuideMessage>
          <p role="status">{copy.connecting(state.candidate.modelId)}</p>
        </GuideMessage>
      );

    case 'health': {
      const name = modelName(state.model);
      const running = state.phase === 'running';
      return (
        <GuideMessage>
          <p>
            {running
              ? copy.healthRunning(name)
              : state.report?.reachable === true
                ? copy.healthNotReady(name)
                : copy.healthFailed(name)}
          </p>
          <HealthPanel
            report={running ? undefined : state.report}
            running={running}
            simple={simple}
            model={state.model}
            {...(running && props.healthProgress(state.model) !== undefined ? { progress: props.healthProgress(state.model) as HealthProgress } : {})}
            {...(running ? { onCancel: () => props.onCancelHealth(state.model) } : {})}
            onFixed={(model) => {
              dispatch({ type: 'context-fixed', ...(model !== undefined ? { model } : {}) });
            }}
          />
          {!running && state.report === undefined && <p className="banner banner-warn">{copy.healthNoAnswer}</p>}
          {!running && (
            <div className="ob-choices ob-choices-row">
              <Choice
                id="retry-health"
                primary
                label={copy.healthRetry}
                onPick={() => {
                  dispatch({ type: 'retry-health' });
                }}
              />
              <Choice
                id="pick-another"
                label={copy.healthPickAnother}
                onPick={() => {
                  dispatch({ type: 'pick-another' });
                }}
              />
            </div>
          )}
          {!running && state.report?.reachable === true && (
            <div className="row ob-links">
              <LinkChoice
                id="continue"
                label={copy.healthContinue}
                onPick={() => {
                  dispatch({ type: 'continue' });
                }}
              />
            </div>
          )}
        </GuideMessage>
      );
    }

    case 'handoff': {
      const report = state.report ?? (state.model !== undefined ? props.healthReport(state.model) : undefined);
      const warned = report !== undefined && report.problems.length > 0;
      const pickAnother = (): void => {
        dispatch({ type: 'pick-another' });
      };
      return (
        <GuideMessage>
          {report !== undefined && (
            <>
              <p data-testid="guide-health-result">
                {report.ok && report.problems.length === 0
                  ? copy.healthPassed(modelName(state.model))
                  : copy.healthWarnings(modelName(state.model))}
              </p>
              <HealthPanel
                report={report}
                running={false}
                simple={simple}
                {...(warned ? { onPickAnother: pickAnother } : {})}
                {...(state.model !== undefined ? { model: state.model } : {})}
                onFixed={(model) => {
                  dispatch({ type: 'context-fixed', ...(model !== undefined ? { model } : {}) });
                }}
              />
            </>
          )}
          {/* "All set" straight under a list of warnings would contradict them. */}
          <p data-testid="guide-handoff">{warned ? copy.handoffWithWarnings : copy.handoff}</p>
          <div className="ob-choices">
            <Choice
              id="say-hello"
              primary
              label={copy.sayHello}
              hint={`"${copy.helloMessage}"`}
              onPick={() => {
                dispatch({ type: 'say-hello' });
              }}
            />
          </div>
          <p className="muted">{copy.handoffHint}</p>
          {!warned && (
            <div className="row ob-links">
              <LinkChoice id="pick-another" label={copy.changeModel} onPick={pickAnother} />
            </div>
          )}
        </GuideMessage>
      );
    }

    case 'answering':
      return (
        <GuideMessage>
          <p role="status" data-testid="guide-answering">
            {copy.answering}
          </p>
        </GuideMessage>
      );

    case 'goals':
      return (
        <GuideMessage>
          <p data-testid="guide-goals">{copy.goals}</p>
          <div className="ob-choices">
            <Choice
              id="goal-chat"
              primary
              label={copy.goalChat}
              hint={copy.goalChatHint}
              onPick={() => {
                dispatch({ type: 'pick-goal', goal: 'chat' });
              }}
            />
            <Choice
              id="goal-discord"
              label={copy.goalDiscord}
              hint={copy.goalDiscordHint}
              onPick={() => {
                dispatch({ type: 'pick-goal', goal: 'discord' });
              }}
            />
            {/* Only goals whose parts are built and tested end to end are offered: no "coming soon" cards. */}
            {HELPER_GOAL_CARDS.filter((card) => GOALS_BUILT.includes(card.goal)).map((card) => (
              <Choice
                key={card.goal}
                id={`goal-${card.goal}`}
                testId={`goal-${card.goal}`}
                label={card.label}
                hint={card.hint}
                onPick={() => {
                  dispatch({ type: 'pick-goal', goal: card.goal });
                }}
              />
            ))}
          </div>
          {/* Offered beside the goals, after the first reply; it is never a step on the way to that reply. */}
          <FolderCard />
        </GuideMessage>
      );

    case 'discord':
      return (
        <GuideMessage>
          <p>{copy.discordIntro}</p>
          <DiscordSetup
            compact
            onDone={() => {
              dispatch({ type: 'discord-done' });
            }}
            onStep={props.onDiscordStep}
          />
          {/* The Discord steps have their own Back from step 2 on; the way out to the goals is offered only before that. */}
          {(discordStep === 'loading' || discordStep === 'create') && (
            <div className="row ob-links">
              <LinkChoice
                id="back-to-goals"
                label={copy.backToGoals}
                onPick={() => {
                  dispatch({ type: 'back-to-goals' });
                }}
              />
            </div>
          )}
        </GuideMessage>
      );

    case 'goal':
      return (
        <GuideMessage>
          <GoalSteps
            state={state}
            settings={props.settings}
            dispatch={dispatch}
            cannotUseTools={props.settings.roles.main !== undefined && props.healthReport(props.settings.roles.main)?.toolCalls === 'no'}
          />
        </GuideMessage>
      );

    case 'done':
    case 'skipped':
      return null;
  }
}

/**
 * First-run guide, shown in the chat area while settings.onboarding.status is
 * 'new' or 'in-progress'. The composer below stays usable throughout, and
 * nothing the guide says is sent to a model or stored with the conversation:
 * its messages exist only in this component.
 */
/** Where the column has to stand for a step to show from its first line, or its end when the step is shorter than the window. */
function stepTop(el: HTMLElement, start: HTMLElement | null): number {
  const bottom = el.scrollHeight - el.clientHeight;
  const top = start === null ? bottom : start.offsetTop - el.offsetTop - STEP_TOP_GAP_PX;
  return Math.max(0, Math.min(bottom, top));
}

export function Guide({ settings, onStarter, children }: GuideProps) {
  // Computed once: after that the machine, not the saved settings, says where the guide is.
  const [initial] = useState(() => resume(settings.onboarding, contextOf(settings)));
  const [state, setState] = useState<GuideState>(initial.state);
  const stateRef = useRef<GuideState>(initial.state);
  const starterRef = useRef(onStarter);
  starterRef.current = onStarter;
  // Saves run one after another: each builds on the settings the previous one stored.
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const dispatchRef = useRef<(event: GuideEvent) => void>(() => undefined);
  /** How many messages the helper's conversation held when its try began; null while no try runs. */
  const trySentFrom = useRef<number | null>(null);

  const runEffect = useCallback(async (effect: GuideEffect): Promise<void> => {
    const send = (event: GuideEvent): void => {
      dispatchRef.current(event);
    };
    const app = useAppStore.getState();
    const queued = <T,>(job: () => Promise<T>): Promise<T> => {
      const next = saveQueue.current.then(job, job);
      saveQueue.current = next.catch(() => undefined);
      return next;
    };

    switch (effect.type) {
      case 'detect':
        // The app already probes this PC when it opens; the watcher below picks up that answer.
        if (effect.again === true || app.detect.status !== 'loading') void app.runDetect();
        return;

      case 'scan': {
        await app.runNetworkScan();
        const scan = useAppStore.getState().scan;
        send(scan.status === 'error' ? { type: 'scan-failed' } : { type: 'scan-finished', runtimes: scan.runtimes });
        return;
      }

      case 'use-model': {
        const { candidate } = effect;
        const model = await queued(async (): Promise<ModelRef | null> => {
          const current = useAppStore.getState().settings;
          if (current === null) return null;
          const chosen = withCandidate(current, candidate);
          if (chosen === null) return null;
          // A different model has not been checked yet, whatever the last one scored.
          const completed = current.onboarding.completed.filter((s) => s !== STEP_HEALTH && s !== STEP_MODEL);
          const ok = await useAppStore.getState().saveSettings({
            ...chosen.settings,
            onboarding: { ...current.onboarding, status: 'in-progress', completed: [...completed, STEP_MODEL] },
          });
          return ok ? chosen.model : null;
        });
        send(model === null ? { type: 'model-failed' } : { type: 'model-ready', model });
        return;
      }

      case 'health-check': {
        const report = await app.runHealthCheck(effect.model);
        send({ type: 'health-result', model: effect.model, report });
        return;
      }

      case 'open-link':
        // Main only opens pages on its allowlist; a refusal needs no message here.
        await window.waivebot.app.openExternal(effect.url).catch(() => false);
        return;

      case 'test-key': {
        const preset = findPreset(effect.presetId);
        if (preset === undefined) {
          send({ type: 'key-failed', reason: 'not-saved' });
          return;
        }
        if (app.vaultAvailable === false) {
          send({ type: 'key-failed', reason: 'no-vault' });
          return;
        }
        // Step one: make sure the provider exists, so the key has something to belong to.
        const prepared = await queued(async (): Promise<{ id: string; label: string; added: boolean } | null> => {
          const current = useAppStore.getState().settings;
          if (current === null) return null;
          const existing = current.providers.find(
            (p) => p.preset === preset.id && sameEndpoint(p.baseUrl, preset.baseUrl),
          );
          if (existing !== undefined) return { id: existing.id, label: existing.label, added: false };
          let provider;
          try {
            provider = providerFromPreset(preset.id, {
              id: uniqueProviderId(
                current.providers.map((p) => p.id),
                preset.id,
              ),
              location: 'online',
            });
          } catch {
            return null;
          }
          const ok = await useAppStore.getState().saveSettings({
            ...current,
            providers: [...current.providers, provider],
            onboarding: {
              ...current.onboarding,
              status: current.onboarding.status === 'new' ? 'in-progress' : current.onboarding.status,
            },
          });
          return ok ? { id: provider.id, label: provider.label, added: true } : null;
        });
        if (prepared === null) {
          send({ type: 'key-failed', reason: 'not-saved' });
          return;
        }
        // A key that failed must not leave a half-set-up provider behind.
        const undo = async (): Promise<void> => {
          await window.waivebot.vault.deleteSecret(prepared.id).catch(() => undefined);
          if (prepared.added) {
            await queued(async () => {
              const current = useAppStore.getState().settings;
              if (current === null) return;
              await useAppStore
                .getState()
                .saveSettings({ ...current, providers: current.providers.filter((p) => p.id !== prepared.id) });
            });
          }
          void useAppStore.getState().refreshKey(prepared.id);
        };
        try {
          await window.waivebot.vault.setSecret(prepared.id, effect.key);
        } catch {
          await undo();
          send({ type: 'key-failed', reason: 'not-saved' });
          return;
        }
        void useAppStore.getState().refreshKey(prepared.id);
        try {
          // Listing models is the test: it only succeeds with a key the provider accepts.
          const models = await window.waivebot.providers.listModels(prepared.id);
          if (models.length === 0) {
            await undo();
            send({ type: 'key-failed', reason: 'no-models' });
            return;
          }
          void useAppStore.getState().loadModels(prepared.id);
          send({ type: 'key-ok', providerId: prepared.id, providerLabel: prepared.label, models });
        } catch (error) {
          await undo();
          send({ type: 'key-failed', reason: classifyKeyError(error) });
        }
        return;
      }

      case 'test-custom': {
        const server = effect.server;
        const needsKey = server.auth !== 'none';
        if (needsKey && app.vaultAvailable === false) {
          send({ type: 'key-failed', reason: 'no-vault' });
          return;
        }
        const draft = customServerDraft(server);
        if (draft === null) {
          send({ type: 'key-failed', reason: 'not-saved' });
          return;
        }
        // Step one: the provider, so the key has something to belong to. A server at the same address that is
        // already set up the same way is used as it is; anything else gets an entry of its own.
        const prepared = await queued(async (): Promise<{ id: string; label: string; added: boolean; location: ProviderLocation } | null> => {
          const current = useAppStore.getState().settings;
          if (current === null) return null;
          let provider;
          try {
            provider = providerFromDraft(draft, current.providers);
          } catch {
            return null;
          }
          const existing = current.providers.find((p) => p.preset === draft.presetId && sameEndpoint(p.baseUrl, provider.baseUrl) && p.auth === provider.auth && (p.authHeader ?? '') === (provider.authHeader ?? ''));
          if (existing !== undefined) return { id: existing.id, label: existing.label, added: false, location: providerLocation(existing) };
          const ok = await useAppStore.getState().saveSettings({
            ...current,
            providers: [...current.providers, provider],
            onboarding: { ...current.onboarding, status: current.onboarding.status === 'new' ? 'in-progress' : current.onboarding.status },
          });
          return ok ? { id: provider.id, label: provider.label, added: true, location: providerLocation(provider) } : null;
        });
        if (prepared === null) {
          send({ type: 'key-failed', reason: 'not-saved' });
          return;
        }
        // A server that did not answer must not leave a half-set-up entry or a key behind.
        const undo = async (): Promise<void> => {
          if (needsKey) await window.waivebot.vault.deleteSecret(prepared.id).catch(() => undefined);
          if (prepared.added) {
            await queued(async () => {
              const current = useAppStore.getState().settings;
              if (current === null) return;
              await useAppStore.getState().saveSettings({ ...current, providers: current.providers.filter((p) => p.id !== prepared.id) });
            });
          }
          void useAppStore.getState().refreshKey(prepared.id);
        };
        if (needsKey) {
          try {
            await window.waivebot.vault.setSecret(prepared.id, server.key);
          } catch {
            await undo();
            send({ type: 'key-failed', reason: 'not-saved' });
            return;
          }
          void useAppStore.getState().refreshKey(prepared.id);
        }
        try {
          // Listing models is the test: it succeeds only when the address is right and the server accepts the sign-in.
          const models = await window.waivebot.providers.listModels(prepared.id);
          if (models.length === 0) {
            await undo();
            send({ type: 'key-failed', reason: 'no-models' });
            return;
          }
          void useAppStore.getState().loadModels(prepared.id);
          send({ type: 'key-ok', providerId: prepared.id, providerLabel: prepared.label, models, location: prepared.location });
        } catch (error) {
          await undo();
          send({ type: 'key-failed', reason: classifyKeyError(error) });
        }
        return;
      }

      case 'save-onboarding':
        await queued(async () => {
          const current = useAppStore.getState().settings;
          if (current === null) return;
          const completed = [...new Set([...current.onboarding.completed, ...(effect.complete ?? [])])];
          if (effect.clearGoal === true) {
            // A merge cannot take a field away, so the goal is left out of a whole new record.
            const { goal: _goal, ...kept } = current.onboarding;
            await useAppStore.getState().saveSettings({ ...current, onboarding: { ...kept, completed } });
            return;
          }
          await useAppStore.getState().updateOnboarding({
            completed,
            ...(effect.status !== undefined ? { status: effect.status } : {}),
            ...(effect.goal !== undefined ? { goal: effect.goal } : {}),
          });
        });
        return;

      case 'send-hello':
        // Nothing went out (no model after all): there is no reply to wait for.
        if (starterRef.current?.(copy.helloMessage) !== true) send({ type: 'reply-finished' });
        return;

      case 'take-helper': {
        const outcome = await queued(async (): Promise<{ botId: string } | { message: string }> => {
          const current = useAppStore.getState().settings;
          if (current === null) return { message: '' };
          // The same pure function the cards under Bots use: the helper gets exactly what its card says.
          const result = applyWorkflow(current, effect.workflow, effect.params);
          if (!result.ok) return { message: result.message };
          if (!(await useAppStore.getState().saveSettings(result.settings))) return { message: '' };
          if (result.routine !== undefined) {
            try {
              // After the settings: a routine for a bot that does not exist yet would be refused.
              await window.waivebot.routines.save(result.routine);
            } catch {
              return { message: '' };
            }
          }
          return { botId: result.botId };
        });
        send('botId' in outcome ? { type: 'helper-ready', botId: outcome.botId } : { type: 'helper-failed', message: outcome.message });
        return;
      }

      case 'try-helper': {
        // The helper answers in a conversation of its own: a conversation belongs to the bot that started it.
        chatStore.getState().newChat();
        chatStore.getState().setBot(effect.botId);
        trySentFrom.current = 0;
        // The inbox try sends its job at once. The documents try waits for the owner to drop a file and send it.
        if (effect.goal === 'inbox' && starterRef.current?.(copy.inboxTryMessage) !== true) send({ type: 'try-failed' });
        return;
      }
    }
  }, []);

  const dispatch = useCallback(
    (event: GuideEvent): void => {
      const result = transition(stateRef.current, event, contextOf(useAppStore.getState().settings));
      stateRef.current = result.state;
      setState(result.state);
      for (const effect of result.effects) void runEffect(effect);
    },
    [runEffect],
  );
  dispatchRef.current = dispatch;

  // The work the opening step needs (looking at this PC, or re-running the
  // check after a restart) starts without a click. The ref keeps development
  // mode's double mount from starting it twice.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    for (const effect of initial.effects) void runEffect(effect);
  }, [initial, runEffect]);

  // Detection is owned by the app store (the context warning uses it too), so
  // its answer is read from there rather than returned by the effect.
  const detect = useAppStore((s) => s.detect);
  useEffect(() => {
    if (state.step !== 'detecting') return;
    if (detect.status === 'ready') dispatch({ type: 'detected', runtimes: detect.runtimes });
    else if (detect.status === 'error') dispatch({ type: 'detect-failed' });
  }, [state.step, detect, dispatch]);

  // A model the owner had Ollama download has arrived. While the guide still waits for one, it takes it from here
  // as if the look had found it; anywhere else the line below the page says that it is there.
  const download = useAppStore((s) => s.modelDownload);
  const downloadSeen = useAppStore((s) => s.modelDownloadSeen);
  useEffect(() => {
    if (state.step !== 'nothing-found' && state.step !== 'scan-none') return;
    // The model for the memory is none to talk to; the line below the page leads to where it is set up.
    if (download.state !== 'done' || download.run === downloadSeen || download.offerId === MEANING_OFFER.id) return;
    const tag = findOffer(download.offerId)?.tag;
    useAppStore.getState().dismissModelDownload();
    if (tag !== undefined) dispatch({ type: 'model-downloaded', tag });
  }, [state.step, download, downloadSeen, dispatch]);

  // The goals wait for the first reply, however the first message was sent:
  // a tap on "Say hello" and a typed message move the guide on alike.
  const sent = useChatStore((s) => s.messages.reduce((n, m) => (m.role === 'user' ? n + 1 : n), 0));
  const replying = useChatStore((s) => s.activeTurnId !== null);
  // Messages sent before the handoff appeared (while a model was being
  // changed, say) are not an answer to it.
  const sentAtHandoff = useRef<number | null>(null);
  const trying = state.step === 'goal' && state.phase === 'trying';
  useEffect(() => {
    if (state.step !== 'handoff') sentAtHandoff.current = null;
    if (state.step === 'handoff') {
      if (sentAtHandoff.current === null) sentAtHandoff.current = sent;
      else if (sent > sentAtHandoff.current) dispatch({ type: 'first-message' });
    } else if (state.step === 'answering' && !replying) {
      dispatch({ type: 'reply-finished' });
    } else if (trying && !replying && trySentFrom.current !== null && sent > trySentFrom.current) {
      // The helper's first job was sent and has been answered.
      trySentFrom.current = null;
      dispatch({ type: 'reply-finished' });
    }
  }, [state.step, trying, sent, replying, dispatch]);

  const [discordStep, setDiscordStep] = useState('loading');

  // Another assistant app's setup on this computer, looked for once and by existence only. Nothing is read
  // until the owner asks for a preview, and the offer appears only after the first conversation works.
  const [importSources, setImportSources] = useState<ImportSource[]>([]);
  const [importOffered, setImportOffered] = useState(true);
  useEffect(() => {
    let cancelled = false;
    void window.waivebot.importer.detect().then(
      (found) => {
        if (!cancelled) setImportSources(found.filter((source) => source.found));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const health = useAppStore((s) => s.health);
  const healthReport = (model: ModelRef): HealthReport | undefined => health[model]?.report;
  const healthProgress = (model: ModelRef): HealthProgress | undefined => health[model]?.progress;
  const cancelHealth = (model: ModelRef): void => void useAppStore.getState().cancelHealthCheck(model);

  // The newest step, or the newest part of a streaming reply, stays in view
  // unless the user has scrolled up to read.
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const stepStart = useRef<HTMLDivElement>(null);
  // The list of models to download comes a moment after its step, once the PC's memory is known, and is taller
  // than the window: its step then stays at its first line, where following the bottom would hide the list.
  const fromStart = 'ollamaHere' in state && state.ollamaHere === true;
  const follow = useCallback((): void => {
    const el = scroller.current;
    if (el === null || !stuck.current || !settings.ui.autoScroll) return;
    el.scrollTop = fromStart ? stepTop(el, stepStart.current) : el.scrollHeight;
  }, [fromStart, settings.ui.autoScroll]);
  useLayoutEffect(follow);
  useLayoutEffect(() => {
    // A new step is brought into view from its first line: one taller than
    // the window must not open at its bottom, with the instructions cut off.
    const el = scroller.current;
    if (el === null) return;
    const bottom = el.scrollHeight - el.clientHeight;
    el.scrollTop = stepTop(el, stepStart.current);
    // Following the bottom is only right when the whole step fits.
    stuck.current = bottom - el.scrollTop <= STICK_THRESHOLD_PX;
  }, [state.step, discordStep]);

  // A step can grow without the guide itself rendering again (the Discord
  // steps keep their own state), so growth is watched on the page itself.
  useEffect(() => {
    const el = scroller.current;
    if (el === null) return;
    const observer = new MutationObserver(follow);
    observer.observe(el, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
    };
  }, [follow]);

  return (
    <div className="guide ob-guide" data-testid="guide" data-guide-step={state.step}>
      <div
        className="ob-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD_PX;
        }}
      >
        <GuideMessage>
          <p>{copy.welcome}</p>
        </GuideMessage>
        {children}
        <div ref={stepStart} className="ob-step-start" />
        <StepView state={state} dispatch={dispatch} healthReport={healthReport} healthProgress={healthProgress} onCancelHealth={cancelHealth} simple={settings.ui.simpleMode} settings={settings}
          discordStep={discordStep}
          onDiscordStep={setDiscordStep}
        />
        {state.step === 'goals' && importOffered && importSources.length > 0 && (
          <ImporterCard
            sources={importSources}
            onDone={() => {
              setImportOffered(false);
            }}
          />
        )}
      </div>
      <div className="ob-footer">
        <button
          type="button"
          className="ob-link"
          data-testid="guide-skip"
          onClick={() => {
            dispatch({ type: 'skip' });
          }}
        >
          {copy.skip}
        </button>
      </div>
    </div>
  );
}
