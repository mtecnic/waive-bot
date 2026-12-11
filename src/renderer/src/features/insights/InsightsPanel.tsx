import { useCallback, useEffect, useState } from 'react';
import type { RepairCountRow, RoleReadiness } from '../../../../shared/insights';
import type { Settings } from '../../../../shared/settings';
import { TraceSettings } from '../../../../shared/traces';
import type { TraceSpan, TraceSummary } from '../../../../shared/traces';
import { useAppStore } from '../../state/appStore';
import { FrictionPanel } from './FrictionPanel';
import { insightsCopy, LOCAL_PROFILE_CHOICES, modelName, readinessText, repairVerdict, spanLine, spanTree, traceHead } from '../settings/settingsUi';

/** How many finished tasks the list shows. Older ones are still in the files on this computer. */
const TRACE_LIST_LIMIT = 20;

/** Whether each role's model can be reached, as the app found out by itself. */
function Readiness() {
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
  return (
    <>
      <h4>{insightsCopy.readinessTitle}</h4>
      <p className="muted">{insightsCopy.readinessIntro}</p>
      {rows.length === 0 ? (
        <p className="muted" data-testid="insights-readiness-empty">
          {insightsCopy.readinessEmpty}
        </p>
      ) : (
        <ul className="card-list" data-testid="insights-readiness">
          {rows.map((row) => (
            <li key={row.role} data-testid={`insights-role-${row.role}`} data-state={row.state} className={`settings-readiness settings-readiness-${row.state === 'ready' ? 'ready' : row.state === 'unreachable' ? 'down' : 'unknown'}`}>
              {readinessText(row)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** How often each model's requests to use a tool had to be mended. Counts only. */
function Repairs({ simple }: { simple: boolean }) {
  const [rows, setRows] = useState<RepairCountRow[] | null>(null);
  useEffect(() => {
    let live = true;
    window.waivebot.insights.repairCounts().then(
      (next) => {
        if (live) setRows(next);
      },
      () => {
        if (live) setRows([]);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return (
    <>
      <h4>{insightsCopy.repairsTitle}</h4>
      <p className="muted">{insightsCopy.repairsIntro}</p>
      {rows !== null && rows.length === 0 && (
        <p className="muted" data-testid="insights-repairs-empty">
          {insightsCopy.repairsEmpty}
        </p>
      )}
      {rows !== null && rows.length > 0 && (
        <table className="settings-check-table" data-testid="insights-repairs">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Times it used a tool</th>
              {!simple && <th scope="col">Written as text</th>}
              {!simple && <th scope="col">Mended punctuation</th>}
              {!simple && <th scope="col">Mended values</th>}
              <th scope="col">In short</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.model} data-testid={`insights-repair-row-${row.model}`}>
                <th scope="row">{simple ? modelName(row.model) : row.model}</th>
                <td>{row.calls.toLocaleString('en-US')}</td>
                {!simple && <td>{row.promotions.toLocaleString('en-US')}</td>}
                {!simple && <td>{row.jsonRepairs.toLocaleString('en-US')}</td>}
                {!simple && <td>{row.shapeRepairs.toLocaleString('en-US')}</td>}
                <td>{repairVerdict(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** Recent tasks and, on request, the steps of one. Names, counts and times: a trace holds nothing else. */
function Traces({ simple }: { simple: boolean }) {
  const [list, setList] = useState<TraceSummary[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [spans, setSpans] = useState<TraceSpan[]>([]);

  const load = useCallback((): void => {
    window.waivebot.traces.list(TRACE_LIST_LIMIT).then(setList, () => {
      setList([]);
    });
  }, []);
  useEffect(load, [load]);

  const show = (traceId: string): void => {
    if (open === traceId) {
      setOpen(null);
      return;
    }
    setOpen(traceId);
    setSpans([]);
    window.waivebot.traces.read(traceId).then(setSpans, () => {
      setSpans([]);
    });
  };

  return (
    <>
      <button type="button" className="ghost" data-testid="traces-refresh" onClick={load}>
        Refresh
      </button>
      {list !== null && list.length === 0 && (
        <p className="muted" data-testid="traces-empty">
          {insightsCopy.tracesEmpty}
        </p>
      )}
      {list !== null && list.length > 0 && (
        <ul className="card-list" data-testid="traces-list">
          {list.map((trace) => (
            <li key={trace.traceId} className="card" data-testid={`trace-${trace.traceId}`}>
              <button type="button" className="ghost" aria-expanded={open === trace.traceId} data-testid={`trace-open-${trace.traceId}`} onClick={() => show(trace.traceId)}>
                {traceHead(trace, simple)}
              </button>
              {open === trace.traceId && (
                <ol className="trace-spans">
                  {spanTree(spans).map(({ span, depth }) => (
                    <li key={span.spanId} data-testid={`trace-span-${span.spanId}`} data-kind={span.kind} data-status={span.status} style={{ marginLeft: `${String(depth * 16)}px` }}>
                      {spanLine(span, simple)}
                    </li>
                  ))}
                </ol>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * Sending the records to another program (an OpenTelemetry collector). Off
 * unless the owner switches it on and names where; shown in advanced mode
 * only. The address is checked against the settings contract before it is
 * saved: https, or http on this computer.
 */
function SendTraces({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [address, setAddress] = useState(settings.traces.otlpEndpoint ?? '');
  const [invalid, setInvalid] = useState(false);
  const save = (exportEnabled: boolean): void => {
    const trimmed = address.trim();
    const next = TraceSettings.safeParse({ ...settings.traces, exportEnabled, ...(trimmed !== '' ? { otlpEndpoint: trimmed } : { otlpEndpoint: undefined }) });
    if (!next.success || (exportEnabled && trimmed === '')) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    void saveSettings({ ...settings, traces: next.data });
  };
  return (
    <div data-testid="traces-export">
      <label className="settings-line">
        Also send these records to{' '}
        <input
          data-testid="traces-endpoint"
          placeholder="https://… or http://127.0.0.1:4318/v1/traces"
          value={address}
          aria-invalid={invalid}
          onChange={(e) => {
            setAddress(e.target.value);
            setInvalid(false);
          }}
        />
      </label>
      <button type="button" data-testid="traces-export-on" onClick={() => save(true)}>
        {settings.traces.exportEnabled ? 'Save address' : 'Start sending'}
      </button>
      {settings.traces.exportEnabled && (
        <button type="button" className="ghost" data-testid="traces-export-off" onClick={() => save(false)}>
          Stop sending
        </button>
      )}
      {invalid && (
        <p className="inline-error" role="alert" data-testid="traces-endpoint-error">
          Type an address that starts with https://, or an http:// address on this computer.
        </p>
      )}
      <p className="muted">{insightsCopy.untested}</p>
    </div>
  );
}

/**
 * In Settings: whether the model behind each role can be reached right now,
 * how often each model's tool requests had to be mended, the choice of the
 * careful way of working for small models, and what recent tasks did step by
 * step. Everything here is read from this computer.
 */
export function InsightsPanel({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const simple = settings.ui.simpleMode;
  const { enabled, retentionDays, exportEnabled, otlpEndpoint } = settings.traces;
  const sending = enabled && exportEnabled && otlpEndpoint !== undefined;
  return (
    <section aria-labelledby="settings-insights-title" data-testid="settings-insights">
      <h3 id="settings-insights-title">{insightsCopy.title}</h3>
      <Readiness />
      <Repairs simple={simple} />
      {!simple && <FrictionPanel />}

      <label className="settings-line">
        {insightsCopy.profileLabel}
        <select
          data-testid="insights-local-profile"
          value={settings.agent.localProfile}
          onChange={(e) => {
            const choice = LOCAL_PROFILE_CHOICES.find((c) => c.value === e.target.value);
            if (choice !== undefined) void saveSettings({ ...settings, agent: { ...settings.agent, localProfile: choice.value } });
          }}
        >
          {LOCAL_PROFILE_CHOICES.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">{insightsCopy.profileHint}</p>

      <h4>{insightsCopy.tracesTitle}</h4>
      <label className="settings-line">
        <input
          type="checkbox"
          data-testid="traces-enabled"
          checked={enabled}
          onChange={(e) => {
            void saveSettings({ ...settings, traces: { ...settings.traces, enabled: e.target.checked } });
          }}
        />{' '}
        {insightsCopy.keepLabel}
      </label>
      <p className="muted" data-testid="traces-intro">
        {enabled ? insightsCopy.tracesIntro(retentionDays, sending) : insightsCopy.tracesOff}
      </p>
      {enabled && !simple && <SendTraces settings={settings} />}
      {enabled && <Traces simple={simple} />}
    </section>
  );
}
