import { useEffect, useRef, useState } from 'react';
import { LEARN_MAX_COUNT, LEARN_MIN_COUNT } from '../../../../shared/learnedTrust';
import type { RoleReadiness } from '../../../../shared/insights';
import type { SelfCheckRow } from '../../../../shared/providersExtra';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import type { ModelRef, Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { watchRunnerStatus } from '../../state/runnerStatus';
import { describeContainment } from '../approvals/describe';
import { LimitsEditor } from '../meters/LimitsEditor';
import {
  MAX_FALLBACKS,
  ROLES,
  ROLE_COPY,
  TOO_SMALL_NOTE,
  USE_MAIN,
  addFallback,
  expiryChoices,
  modelName,
  moveFallback,
  removeFallback,
  roleLine,
  learningCountChoices,
  settingsCopy,
  tooSmallForRole,
  withRole,
} from './settingsUi';

interface ModelOption {
  ref: ModelRef;
  label: string;
}

/**
 * Every model of every enabled provider, as the pickers list them. A model
 * on this computer that is known to be loaded with too little room for tools
 * is left out, and counted so the page can say why the list is shorter.
 */
function useModelOptions(settings: Settings): { options: ModelOption[]; tooSmall: number } {
  const lists = useAppStore((s) => s.models);
  const simple = settings.ui.simpleMode;
  let tooSmall = 0;
  const options = settings.providers
    .filter((p) => p.enabled)
    .flatMap((p) =>
      (lists[p.id]?.models ?? []).flatMap((m) => {
        if (tooSmallForRole(p, m)) {
          tooSmall += 1;
          return [];
        }
        return [{ ref: `${p.id}/${m.id}`, label: simple ? m.id : `${p.label} / ${m.id}` }];
      }),
    );
  return { options, tooSmall };
}

/** What the app found out by itself about each role's model: asked for once, then kept up to date as it changes. */
function useReadiness(): RoleReadiness[] {
  const [rows, setRows] = useState<RoleReadiness[]>([]);
  useEffect(() => {
    let live = true;
    const off = window.waivebot.insights.onReadiness((next) => {
      if (live) setRows(next);
    });
    window.waivebot.insights.readiness().then(
      (next) => {
        if (live) setRows((current) => (current.length > 0 ? current : next));
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, []);
  return rows;
}

function ModelSelect(props: {
  testId: string;
  label: string;
  value: ModelRef | '';
  options: ModelOption[];
  /** Text of the empty choice; absent when a model must be chosen. */
  emptyLabel?: string;
  onChange(ref: ModelRef | ''): void;
}) {
  const { value, options } = props;
  const listed = value === '' || options.some((o) => o.ref === value);
  return (
    <select
      data-testid={props.testId}
      aria-label={props.label}
      value={value}
      onChange={(e) => {
        props.onChange(e.target.value);
      }}
    >
      {props.emptyLabel !== undefined ? (
        <option value="">{props.emptyLabel}</option>
      ) : (
        <option value="" disabled>
          Choose a model
        </option>
      )}
      {/* Keeps the saved choice visible while its provider is still loading or unreachable. */}
      {!listed && <option value={value}>{modelName(value)} (unavailable)</option>}
      {options.map((o) => (
        <option key={o.ref} value={o.ref}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/**
 * Which model does which kind of work, with what is known about each right
 * now. Changing a role changes which model is asked; it grants nothing.
 */
export function ModelRoles({ settings, checks }: { settings: Settings; checks: readonly SelfCheckRow[] }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const health = useAppStore((s) => s.health);
  const { options, tooSmall } = useModelOptions(settings);
  const readiness = useReadiness();
  return (
    <section aria-labelledby="settings-roles" data-testid="settings-roles">
      <h3 id="settings-roles">Models for each kind of work</h3>
      {tooSmall > 0 && (
        <p className="muted" data-testid="role-too-small">
          {TOO_SMALL_NOTE(tooSmall)}
        </p>
      )}
      <ul className="card-list">
        {ROLES.map((role) => {
          const line = roleLine(role, settings, checks, health, readiness);
          const seen = readiness.find((row) => row.role === role);
          return (
            <li key={role} className="card settings-role" data-role={role}>
              <div className="card-head">
                <strong>{ROLE_COPY[role].label}</strong>
                <span className="spacer" />
                <ModelSelect
                  testId={`role-${role}`}
                  label={ROLE_COPY[role].label}
                  value={settings.roles[role] ?? ''}
                  options={options}
                  {...(role === 'main' ? {} : { emptyLabel: USE_MAIN })}
                  onChange={(ref) => {
                    void saveSettings(withRole(settings, role, ref));
                  }}
                />
              </div>
              <p className="muted">{ROLE_COPY[role].use}</p>
              {/* Filled in without anyone pressing a button: the app looks when it starts and when a model or service changes. */}
              <div data-testid={`insights-readiness-${role}`} data-state={seen?.state ?? 'unknown'}>
                <p className={`settings-readiness settings-readiness-${line.state}`} data-testid="role-readiness" data-role={role} data-state={line.state}>
                  {line.text}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * One live question to every service that is set up, on demand, as a table.
 * In the earlier project picture reading was broken for ten days before
 * anyone noticed; a check that can be run and read at a glance is the answer.
 */
export function SelfCheck({ rows, onRows }: { rows: readonly SelfCheckRow[]; onRows(rows: SelfCheckRow[]): void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = async (): Promise<void> => {
    setBusy(true);
    setFailed(false);
    try {
      onRows(await window.waivebot.providers.selfCheck());
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="settings-check" data-testid="settings-check">
      <h3 id="settings-check">Does everything work?</h3>
      <p className="muted">{settingsCopy.checkIntro}</p>
      <button type="button" data-testid="self-check-run" disabled={busy} onClick={() => void run()}>
        {busy ? settingsCopy.checking : settingsCopy.checkEverything}
      </button>
      {failed && (
        <p className="inline-error" role="alert">
          {settingsCopy.checkFailed}
        </p>
      )}
      {rows.length > 0 && (
        <table className="settings-check-table" data-testid="self-check-table">
          <tbody>
            {rows.map((row) => (
              <tr key={row.service} data-testid="self-check-row" data-service={row.service} data-state={row.state}>
                <th scope="row">{row.label}</th>
                <td className={`settings-check-${row.inherits === true ? 'inherits' : row.state}`}>{row.inherits === true ? settingsCopy.checkInherits : settingsCopy.checkState[row.state]}</td>
                <td>
                  {row.detail}
                  {row.fix !== undefined && row.fix !== '' && <div className="muted">{row.fix}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** The models tried, in order, when the chosen one does not answer. */
export function FallbackList({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const { options } = useModelOptions(settings);
  const list = settings.failover.fallbacks;
  const save = (fallbacks: ModelRef[]): void => {
    void saveSettings({ ...settings, failover: { ...settings.failover, fallbacks } });
  };
  const addable = options.filter((o) => !list.includes(o.ref));
  return (
    <section aria-labelledby="settings-fallbacks" data-testid="fallback-list">
      <h3 id="settings-fallbacks">{settingsCopy.backupTitle}</h3>
      <p className="muted">{settingsCopy.backupIntro}</p>
      {list.length === 0 && <p className="muted">{settingsCopy.backupEmpty}</p>}
      <ol className="settings-fallbacks">
        {list.map((ref, i) => (
          <li key={ref} data-testid="fallback-row" data-model={ref}>
            <span>{options.find((o) => o.ref === ref)?.label ?? modelName(ref)}</span>
            <span className="spacer" />
            <button
              type="button"
              className="ghost"
              data-testid="fallback-up"
              aria-label="Try earlier"
              title="Try earlier"
              disabled={i === 0}
              onClick={() => {
                save(moveFallback(list, i, -1));
              }}
            >
              ↑
            </button>
            <button
              type="button"
              className="ghost"
              data-testid="fallback-down"
              aria-label="Try later"
              title="Try later"
              disabled={i === list.length - 1}
              onClick={() => {
                save(moveFallback(list, i, 1));
              }}
            >
              ↓
            </button>
            <button
              type="button"
              className="ghost"
              data-testid="fallback-remove"
              onClick={() => {
                save(removeFallback(list, i));
              }}
            >
              Remove
            </button>
          </li>
        ))}
      </ol>
      {list.length < MAX_FALLBACKS && (
        <ModelSelect
          testId="fallback-add"
          label="Add a backup model"
          value=""
          options={addable}
          emptyLabel="Add a backup model…"
          onChange={(ref) => {
            if (ref !== '') save(addFallback(list, ref));
          }}
        />
      )}
    </section>
  );
}

/** Spending and work limits, how long a question waits, and how commands are contained here. */
export function SafetySettings({ settings, focus }: { settings: Settings; focus: boolean }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [capabilities, setCapabilities] = useState<RunnerCapabilities | null>(null);
  const [asked, setAsked] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (focus) sectionRef.current?.scrollIntoView({ block: 'start' });
  }, [focus]);

  useEffect(
    () =>
      watchRunnerStatus(
        (caps) => setCapabilities(caps),
        () => setAsked(true),
      ),
    [],
  );

  return (
    <section aria-labelledby="settings-limits" data-testid="settings-limits" ref={sectionRef}>
      <h3 id="settings-limits">Limits and safety</h3>
      <LimitsEditor
        limits={settings.limits}
        onChange={(limits) => {
          void saveSettings({ ...settings, limits });
        }}
      />
      <label className="settings-line">
        {settingsCopy.expiryLabel}
        <select
          data-testid="approvals-expiry"
          value={settings.approvals.expiryMinutes}
          onChange={(e) => {
            const expiryMinutes = Number(e.target.value);
            if (Number.isInteger(expiryMinutes)) void saveSettings({ ...settings, approvals: { ...settings.approvals, expiryMinutes } });
          }}
        >
          {expiryChoices(settings.approvals.expiryMinutes).map((c) => (
            <option key={c.minutes} value={c.minutes}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">{settingsCopy.expiryHint}</p>
      <h4>{settingsCopy.learningTitle}</h4>
      <label className="settings-check">
        <input
          type="checkbox"
          data-testid="learning-enabled"
          checked={settings.approvals.learning.enabled}
          onChange={(e) => void saveSettings({ ...settings, approvals: { ...settings.approvals, learning: { ...settings.approvals.learning, enabled: e.target.checked } } })}
        />
        <span>{settingsCopy.learningLabel}</span>
      </label>
      <label className="settings-line">
        {settingsCopy.learningCountLabel}
        <select
          data-testid="learning-count"
          value={settings.approvals.learning.count}
          disabled={!settings.approvals.learning.enabled}
          onChange={(e) => {
            const count = Number(e.target.value);
            if (Number.isInteger(count) && count >= LEARN_MIN_COUNT && count <= LEARN_MAX_COUNT) void saveSettings({ ...settings, approvals: { ...settings.approvals, learning: { ...settings.approvals.learning, count } } });
          }}
        >
          {learningCountChoices(settings.approvals.learning.count).map((count) => (
            <option key={count} value={count}>
              {count} times in a row
            </option>
          ))}
        </select>
      </label>
      <p className="muted" data-testid="learning-hint">
        {settingsCopy.learningHint}
      </p>
      <p className="muted">{settingsCopy.gitLearningIntro}</p>
      {(
        [
          ['gitPush', 'learning-git-push', settingsCopy.gitPushLabel, settingsCopy.gitPushHint, settingsCopy.gitPushWarning],
          ['gitAlone', 'learning-git-alone', settingsCopy.gitAloneLabel, settingsCopy.gitAloneHint, null],
        ] as const
      ).map(([key, testId, label, hint, warning]) => (
        <div key={key}>
          <label className="settings-check">
            <input
              type="checkbox"
              data-testid={testId}
              checked={settings.approvals.learning[key]}
              disabled={!settings.approvals.learning.enabled}
              onChange={(e) => void saveSettings({ ...settings, approvals: { ...settings.approvals, learning: { ...settings.approvals.learning, [key]: e.target.checked } } })}
            />
            <span>{label}</span>
          </label>
          <p className="muted">{hint}</p>
          {warning !== null && <p data-testid={`${testId}-warning`}>{warning}</p>}
        </div>
      ))}
      <h4>{settingsCopy.commandsTitle}</h4>
      {/* Said in the app's own fixed words, and never better than what this PC can really do. */}
      <p data-testid="exec-status" data-runner={capabilities?.kind} data-verified={capabilities?.verifiedHere} data-checking={capabilities?.checking === true ? 'yes' : undefined}>
        {asked || capabilities !== null ? describeContainment(capabilities) : 'Checking…'}
      </p>
      {capabilities !== null && capabilities.note !== '' && !settings.ui.simpleMode && <p className="muted">{capabilities.note}</p>}
    </section>
  );
}
