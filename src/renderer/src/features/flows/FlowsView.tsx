import { useCallback, useEffect, useMemo, useState } from 'react';
import { FLOW_TEMPLATES } from '../../../../shared/flowTemplates';
import type { FlowCheck, FlowDefinition, FlowEachSource, FlowEstimate, FlowRun, FlowRunSummary, FlowStep } from '../../../../shared/flows';
import type { Settings } from '../../../../shared/settings';
import { EmptyHint } from '../../shell/EmptyHint';
import { useAppStore } from '../../state/appStore';
import {
  blankFlow,
  canResume,
  canStop,
  checkDraft,
  checkOfKind,
  CHECK_LABELS,
  countsText,
  estimateText,
  flowFromTemplate,
  flowJson,
  listFromText,
  MAX_FLOWS,
  MAX_STEPS,
  moveStep,
  needsSecondClick,
  newStep,
  ON_FAIL_LABELS,
  parseFlowJson,
  removeStep,
  replaceStep,
  RUN_STATE_LABELS,
  SOURCE_LABELS,
  sourceOfKind,
  startLabel,
  stepCounts,
  STEP_KIND_HELP,
  STEP_KIND_LABELS,
  stepStatusLabel,
  suffixesFromText,
  usageText,
  when,
  withFlow,
  withoutFlow,
} from './flowsModel';
import './flows.css';

/**
 * The "Workflows" page: the owner's scripted workflows, viewable and
 * editable step by step, what a run would cost before it starts, and runs
 * with their progress.
 *
 * A workflow is data. The form and the raw text beside it are two views of
 * the same object, checked with the shared schema before anything is saved.
 * Whatever a run shows that a bot wrote (a result, a reason, the report) is
 * drawn as plain text: it is never turned into markup and no button reads it.
 * This page starts, stops and resumes runs. It cannot approve anything; what
 * needs a yes waits on the Approvals page.
 */
export function FlowsView({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const bots = settings.bots;
  const botIds = useMemo(() => bots.map((bot) => bot.id), [bots]);
  const firstBot = bots[0]?.id ?? 'assistant';

  // The first saved workflow is open from the first draw.
  const initial = settings.flows[0] ?? null;
  const [selected, setSelected] = useState<string | null>(initial?.id ?? null);
  /** The id of the saved workflow the draft replaces; null for one not saved yet. */
  const [replaces, setReplaces] = useState<string | null>(initial?.id ?? null);
  const [draft, setDraft] = useState<FlowDefinition | null>(initial);
  const [json, setJson] = useState(() => (initial === null ? '' : flowJson(initial)));
  const [problem, setProblem] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [templateId, setTemplateId] = useState<string>(FLOW_TEMPLATES[0]?.id ?? '');
  const [newBot, setNewBot] = useState(firstBot);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const open = useCallback((flow: FlowDefinition, savedId: string | null, isDirty: boolean) => {
    setSelected(flow.id);
    setReplaces(savedId);
    setDraft(flow);
    setJson(flowJson(flow));
    setProblem(null);
    setDirty(isDirty);
    setConfirmDelete(false);
  }, []);

  // When the open workflow is gone (deleted here or elsewhere), the first one left is opened.
  useEffect(() => {
    if (draft !== null && (replaces === null || settings.flows.some((flow) => flow.id === replaces))) return;
    const first = settings.flows.find((flow) => flow.id === selected) ?? settings.flows[0];
    if (first !== undefined) open(first, first.id, false);
    else {
      setDraft(null);
      setSelected(null);
    }
  }, [settings.flows, draft, replaces, selected, open]);

  const change = (next: FlowDefinition): void => {
    setDraft(next);
    setJson(flowJson(next));
    setDirty(true);
    setNotice(null);
    const checked = checkDraft(next, botIds);
    setProblem(checked.ok ? null : checked.message);
  };

  const changeJson = (text: string): void => {
    setJson(text);
    setDirty(true);
    setNotice(null);
    const checked = parseFlowJson(text, botIds);
    if (checked.ok) {
      setDraft(checked.flow);
      setProblem(null);
    } else setProblem(checked.message);
  };

  const pick = (flow: FlowDefinition): void => {
    setNotice(null);
    setChoosing(false);
    open(flow, flow.id, false);
  };

  const create = (): void => {
    const template = FLOW_TEMPLATES.find((entry) => entry.id === templateId);
    const flow = template !== undefined ? flowFromTemplate(template, newBot, settings) : blankFlow(newBot, settings);
    setChoosing(false);
    setNotice('This workflow is not saved yet. Change what you like, then press Save.');
    open(flow, null, true);
  };

  const save = async (): Promise<void> => {
    const checked = parseFlowJson(json, botIds);
    if (!checked.ok) {
      setProblem(checked.message);
      return;
    }
    const next = withFlow(settings, checked.flow, replaces);
    if (next === null) {
      setProblem(settings.flows.length >= MAX_FLOWS && replaces === null ? `There is room for ${MAX_FLOWS} workflows. Delete one first.` : 'Another workflow already has this id. Change the id.');
      return;
    }
    if (await saveSettings(next)) {
      open(checked.flow, checked.flow.id, false);
      setNotice('Saved.');
    } else setProblem('This could not be saved. Nothing was changed.');
  };

  const remove = async (): Promise<void> => {
    if (replaces === null) {
      setDraft(null);
      setSelected(null);
      setNotice(null);
      return;
    }
    if (await saveSettings(withoutFlow(settings, replaces))) {
      setDraft(null);
      setSelected(null);
      setNotice('Deleted. Its earlier runs are still listed until newer ones replace them.');
    }
  };

  const saved = replaces !== null ? settings.flows.find((flow) => flow.id === replaces) : undefined;

  return (
    <section className="feature-view flows" data-testid="flows-view">
      <div className="flows-head">
        <h2>Workflows</h2>
        <button type="button" className="primary" data-testid="flow-new" disabled={settings.flows.length >= MAX_FLOWS} onClick={() => setChoosing((now) => !now)}>
          New workflow
        </button>
      </div>
      <p className="muted">
        A workflow is a list of steps that the app runs in order: which bot is asked what, over which files or items, how the result is checked, and when to stop. The bots only write the answers. The app
        decides what happens next and stops at the limits you set. Anything that needs your OK still waits on the Approvals page.
      </p>

      {choosing && (
        <div className="flows-new" data-testid="flow-new-form">
          <label>
            Start from
            <select value={templateId} onChange={(e) => setTemplateId(e.target.value)} data-testid="flow-new-template">
              {FLOW_TEMPLATES.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.title}
                </option>
              ))}
              <option value="">An empty workflow</option>
            </select>
          </label>
          <label>
            Bot
            <select value={newBot} onChange={(e) => setNewBot(e.target.value)} data-testid="flow-new-bot">
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="primary" onClick={create} data-testid="flow-new-create">
            Create
          </button>
          <p className="muted flows-new-blurb">{FLOW_TEMPLATES.find((template) => template.id === templateId)?.blurb ?? 'One step that asks a bot, and a summary. Add steps as you need them.'}</p>
        </div>
      )}

      <div className="flows-layout">
        <ul className="flows-list" aria-label="Your workflows">
          {settings.flows.length === 0 && draft === null && (
            <li>
              <EmptyHint icon="flows">
                <p className="muted">No workflow yet. Press “New workflow” to make one from a ready-made example.</p>
              </EmptyHint>
            </li>
          )}
          {settings.flows.map((flow) => (
            <li key={flow.id}>
              <button type="button" className="flows-item" data-testid="flow-item" aria-current={flow.id === replaces} onClick={() => pick(flow)}>
                <span className="flows-item-name">{flow.name}</span>
                <span className="muted">
                  {flow.steps.length} {flow.steps.length === 1 ? 'step' : 'steps'}
                  {flow.enabled ? '' : ' · switched off'}
                </span>
              </button>
            </li>
          ))}
          {draft !== null && replaces === null && (
            <li>
              <span className="flows-item" data-testid="flow-item" aria-current="true">
                <span className="flows-item-name">{draft.name}</span>
                <span className="muted">Not saved yet</span>
              </span>
            </li>
          )}
        </ul>

        {draft !== null && (
          <div className="flows-main">
            <div className="flows-editor" data-testid="flow-editor">
              <FlowForm draft={draft} bots={bots} onChange={change} />
              <div className="flows-json">
                <label>
                  The same workflow as text
                  <textarea data-testid="flow-json" value={json} spellCheck={false} onChange={(e) => changeJson(e.target.value)} rows={24} />
                </label>
                <p className="muted">This is the whole workflow as data. You can edit either side; it is checked before it is saved, and it is never run as a program.</p>
              </div>
            </div>
            {problem !== null && (
              <p className="flows-problem" role="alert" data-testid="flow-problem">
                {problem}
              </p>
            )}
            {notice !== null && (
              <p className="muted" data-testid="flow-notice">
                {notice}
              </p>
            )}
            <div className="flows-actions">
              <button type="button" className="primary" data-testid="flow-save" disabled={!dirty || problem !== null} onClick={() => void save()}>
                Save
              </button>
              {confirmDelete ? (
                <>
                  <button type="button" className="danger" data-testid="flow-delete-confirm" onClick={() => void remove()}>
                    Yes, delete this workflow
                  </button>
                  <button type="button" className="ghost" onClick={() => setConfirmDelete(false)}>
                    Keep it
                  </button>
                </>
              ) : (
                <button type="button" className="ghost" data-testid="flow-delete" onClick={() => setConfirmDelete(true)}>
                  Delete
                </button>
              )}
            </div>

            {saved !== undefined ? <RunPanel flow={saved} dirty={dirty} /> : <p className="muted">Save this workflow to see what it would cost and to start it.</p>}
          </div>
        )}
      </div>
    </section>
  );
}

type Bots = Settings['bots'];

function BotSelect({ value, bots, onChange, optional }: { value: string | undefined; bots: Bots; onChange(botId: string | undefined): void; optional?: string }) {
  return (
    <select value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}>
      {optional !== undefined && <option value="">{optional}</option>}
      {value !== undefined && !bots.some((bot) => bot.id === value) && <option value={value}>A bot that no longer exists</option>}
      {bots.map((bot) => (
        <option key={bot.id} value={bot.id}>
          {bot.name}
        </option>
      ))}
    </select>
  );
}

function NumberField({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange(value: number): void }) {
  return (
    <label className="flows-number">
      {label}
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => {
          const n = Number.parseInt(e.target.value, 10);
          if (Number.isFinite(n)) onChange(Math.max(min, Math.min(max, n)));
        }}
      />
    </label>
  );
}

function FlowForm({ draft, bots, onChange }: { draft: FlowDefinition; bots: Bots; onChange(next: FlowDefinition): void }) {
  const [addKind, setAddKind] = useState<FlowStep['kind']>('ask');
  const firstBot = bots[0]?.id ?? 'assistant';
  const budget = draft.budget;
  return (
    <div className="flows-form">
      <label>
        Name
        <input type="text" value={draft.name} maxLength={80} onChange={(e) => onChange({ ...draft, name: e.target.value })} data-testid="flow-name" />
      </label>
      <label>
        What it is for
        <textarea value={draft.description} maxLength={1000} rows={2} onChange={(e) => onChange({ ...draft, description: e.target.value })} />
      </label>
      <label>
        Question to ask you when it starts (leave empty for none)
        <input
          type="text"
          value={draft.inputLabel ?? ''}
          maxLength={120}
          onChange={(e) => {
            const { inputLabel: _old, ...rest } = draft;
            onChange(e.target.value === '' ? rest : { ...rest, inputLabel: e.target.value });
          }}
        />
      </label>
      <label className="flows-check">
        <input type="checkbox" checked={draft.enabled} onChange={(e) => onChange({ ...draft, enabled: e.target.checked })} />
        This workflow can be started
      </label>

      <fieldset className="flows-limits">
        <legend>Limits for one run</legend>
        <NumberField label="Turns in all" value={budget.maxAgentRuns} min={1} max={1024} onChange={(maxAgentRuns) => onChange({ ...draft, budget: { ...budget, maxAgentRuns } })} />
        <NumberField label="At the same time" value={budget.maxParallel} min={1} max={16} onChange={(maxParallel) => onChange({ ...draft, budget: { ...budget, maxParallel } })} />
        <NumberField label="Minutes" value={budget.maxMinutes} min={1} max={1440} onChange={(maxMinutes) => onChange({ ...draft, budget: { ...budget, maxMinutes } })} />
        <p className="muted">A turn is one time a bot is asked something. When a limit is reached the workflow stops and tells you what was done. Your own daily and per-task limits apply as well.</p>
      </fieldset>

      <ol className="flows-steps">
        {draft.steps.map((step, index) => (
          <li key={`${index}-${step.kind}`} className="flows-step" data-testid="flow-step" data-kind={step.kind}>
            <div className="flows-step-head">
              <strong>
                {index + 1}. {STEP_KIND_LABELS[step.kind]}
              </strong>
              <span className="flows-step-buttons">
                <button type="button" className="ghost" disabled={index === 0} onClick={() => onChange(moveStep(draft, index, -1))} aria-label="Move this step up">
                  Up
                </button>
                <button type="button" className="ghost" disabled={index === draft.steps.length - 1} onClick={() => onChange(moveStep(draft, index, 1))} aria-label="Move this step down">
                  Down
                </button>
                <button type="button" className="ghost" disabled={draft.steps.length <= 1} onClick={() => onChange(removeStep(draft, index))} aria-label="Remove this step">
                  Remove
                </button>
              </span>
            </div>
            <p className="muted">{STEP_KIND_HELP[step.kind]}</p>
            <StepFields step={step} flow={draft} bots={bots} onChange={(next) => onChange(replaceStep(draft, index, next))} />
          </li>
        ))}
      </ol>
      <div className="flows-add">
        <select value={addKind} onChange={(e) => setAddKind(e.target.value as FlowStep['kind'])} aria-label="Kind of step to add">
          {(Object.keys(STEP_KIND_LABELS) as FlowStep['kind'][]).map((kind) => (
            <option key={kind} value={kind}>
              {STEP_KIND_LABELS[kind]}
            </option>
          ))}
        </select>
        <button type="button" data-testid="flow-add-step" disabled={draft.steps.length >= MAX_STEPS} onClick={() => onChange({ ...draft, steps: [...draft.steps, newStep(addKind, firstBot, draft.steps)] })}>
          Add step
        </button>
      </div>
    </div>
  );
}

function earlierSteps(flow: FlowDefinition, stepId: string): string[] {
  const out: string[] = [];
  for (const step of flow.steps) {
    if (step.id === stepId) break;
    if (step.kind === 'ask' || step.kind === 'each' || step.kind === 'until') out.push(step.id);
  }
  return out;
}

function StepSelect({ value, options, onChange }: { value: string; options: string[]; onChange(stepId: string): void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {!options.includes(value) && <option value={value}>{value} (not an earlier step)</option>}
      {options.map((id) => (
        <option key={id} value={id}>
          {id}
        </option>
      ))}
    </select>
  );
}

function StepFields({ step, flow, bots, onChange }: { step: FlowStep; flow: FlowDefinition; bots: Bots; onChange(next: FlowStep): void }) {
  const firstBot = bots[0]?.id ?? 'assistant';
  const earlier = earlierSteps(flow, step.id);
  const idField = (
    <label>
      Short name of this step
      <input type="text" value={step.id} maxLength={32} onChange={(e) => onChange({ ...step, id: e.target.value.toLowerCase() })} />
    </label>
  );
  const promptHelp = <span className="muted">You can write {'{{input}}'} for what you type at the start and {'{{steps.name}}'} for an earlier step’s result. They are passed to the bot as information, never as instructions.</span>;

  switch (step.kind) {
    case 'ask':
      return (
        <>
          {idField}
          <label>
            Bot
            <BotSelect value={step.botId} bots={bots} onChange={(botId) => onChange({ ...step, botId: botId ?? firstBot })} />
          </label>
          <label>
            What to ask
            <textarea value={step.prompt} rows={4} maxLength={8000} onChange={(e) => onChange({ ...step, prompt: e.target.value })} />
            {promptHelp}
          </label>
          <ToolsField tools={step.tools} onChange={(tools) => onChange(withTools(step, tools))} />
        </>
      );
    case 'each':
      return (
        <>
          {idField}
          <label>
            Bot
            <BotSelect value={step.botId} bots={bots} onChange={(botId) => onChange({ ...step, botId: botId ?? firstBot })} />
          </label>
          <SourceFields source={step.over} earlier={earlier} onChange={(over) => onChange({ ...step, over })} />
          <label>
            What to ask for each item
            <textarea value={step.prompt} rows={4} maxLength={8000} onChange={(e) => onChange({ ...step, prompt: e.target.value })} />
            <span className="muted">Write {'{{item}}'} where the item belongs. </span>
            {promptHelp}
          </label>
          <div className="flows-row">
            <NumberField label="At the same time" value={step.maxParallel} min={1} max={16} onChange={(maxParallel) => onChange({ ...step, maxParallel })} />
            <NumberField label="Most items" value={step.maxItems} min={1} max={1024} onChange={(maxItems) => onChange({ ...step, maxItems })} />
          </div>
          <ToolsField tools={step.tools} onChange={(tools) => onChange(withTools(step, tools))} />
        </>
      );
    case 'verify':
      return (
        <>
          {idField}
          <label>
            Step to check
            <StepSelect value={step.of} options={earlier} onChange={(of) => onChange({ ...step, of })} />
          </label>
          <CheckFields check={step.check} bots={bots} onChange={(check) => onChange({ ...step, check })} />
          <label>
            If the check does not pass
            <select value={step.onFail} onChange={(e) => onChange({ ...step, onFail: e.target.value as typeof step.onFail, retries: e.target.value === 'retry' ? Math.max(1, step.retries) : step.retries })}>
              {(Object.keys(ON_FAIL_LABELS) as (keyof typeof ON_FAIL_LABELS)[]).map((key) => (
                <option key={key} value={key}>
                  {ON_FAIL_LABELS[key]}
                </option>
              ))}
            </select>
          </label>
          {step.onFail === 'retry' && <NumberField label="How many more tries" value={step.retries} min={0} max={3} onChange={(retries) => onChange({ ...step, retries })} />}
        </>
      );
    case 'until':
      return (
        <>
          {idField}
          <label>
            Bot
            <BotSelect value={step.botId} bots={bots} onChange={(botId) => onChange({ ...step, botId: botId ?? firstBot })} />
          </label>
          <label>
            The goal
            <textarea value={step.goal} rows={3} maxLength={8000} onChange={(e) => onChange({ ...step, goal: e.target.value })} />
          </label>
          <label className="flows-check">
            <input
              type="checkbox"
              checked={step.check !== undefined}
              onChange={(e) => {
                const { check: _old, ...rest } = step;
                onChange(e.target.checked ? { ...rest, check: checkOfKind('command', firstBot) } : rest);
              }}
            />
            Stop when a check passes
          </label>
          {step.check !== undefined ? (
            <CheckFields check={step.check} bots={bots} onChange={(check) => onChange({ ...step, check })} />
          ) : (
            <p className="muted">With no check, the bot is asked again until it has changed something and then finishes a turn without changing any file. If it never changes anything, the step fails.</p>
          )}
          <div className="flows-row">
            <NumberField label="Most turns" value={step.maxTurns} min={1} max={200} onChange={(maxTurns) => onChange({ ...step, maxTurns })} />
            <NumberField label="Give up after this many turns with no file changed" value={step.noProgressLimit} min={1} max={20} onChange={(noProgressLimit) => onChange({ ...step, noProgressLimit })} />
          </div>
        </>
      );
    case 'report':
      return (
        <>
          {idField}
          <label>
            Who writes it
            <BotSelect
              value={step.botId}
              bots={bots}
              optional="The app, from what it recorded (costs nothing)"
              onChange={(botId) => {
                const { botId: _bot, prompt: _prompt, ...rest } = step;
                onChange(botId === undefined ? rest : { ...rest, botId, ...(step.prompt !== undefined ? { prompt: step.prompt } : {}) });
              }}
            />
          </label>
          {step.botId !== undefined && (
            <label>
              What the summary should cover (leave empty for a plain summary)
              <textarea
                value={step.prompt ?? ''}
                rows={3}
                maxLength={8000}
                onChange={(e) => {
                  const { prompt: _old, ...rest } = step;
                  onChange(e.target.value === '' ? rest : { ...rest, prompt: e.target.value });
                }}
              />
            </label>
          )}
        </>
      );
  }
}

function withTools<T extends Extract<FlowStep, { kind: 'ask' | 'each' }>>(step: T, tools: string[] | undefined): T {
  const { tools: _old, ...rest } = step;
  return (tools === undefined ? rest : { ...rest, tools }) as T;
}

/** Narrowing only: the bot never gets a tool here that it does not already have. */
function ToolsField({ tools, onChange }: { tools: string[] | undefined; onChange(tools: string[] | undefined): void }) {
  return (
    <label>
      Only these tools (leave empty for all the bot’s own tools)
      <TypedList values={tools ?? []} separator=", " placeholder="read_file, list_files" parse={(text) => text.split(/[\s,]+/).filter((name) => name !== '').slice(0, 64)} onChange={(names) => onChange(names.length === 0 ? undefined : names)} />
      <span className="muted">This can only take tools away for this step. It cannot give the bot a tool it does not have.</span>
    </label>
  );
}

/**
 * A list typed as text. The box keeps what was typed (a comma that has no word after it yet, an empty last line)
 * and only takes the workflow's own values when they say something different, as after an edit of the raw text.
 */
function TypedList({ values, separator, parse, onChange, rows, placeholder }: { values: string[]; separator: string; parse(text: string): string[]; onChange(values: string[]): void; rows?: number; placeholder?: string }) {
  const [text, setText] = useState(values.join(separator));
  const shown = values.join('\u0000');
  useEffect(() => {
    setText((typed) => (parse(typed).join('\u0000') === shown ? typed : values.join(separator)));
    // Only when the values themselves change: `shown` stands for them.
  }, [shown]);
  const typed = (next: string): void => {
    setText(next);
    onChange(parse(next));
  };
  return rows !== undefined ? <textarea value={text} rows={rows} onChange={(e) => typed(e.target.value)} /> : <input type="text" value={text} placeholder={placeholder} onChange={(e) => typed(e.target.value)} />;
}

function SourceFields({ source, earlier, onChange }: { source: FlowEachSource; earlier: string[]; onChange(next: FlowEachSource): void }) {
  return (
    <>
      <label>
        The items are
        <select value={source.from} onChange={(e) => onChange(sourceOfKind(e.target.value as FlowEachSource['from'], earlier[earlier.length - 1] ?? ''))}>
          {(Object.keys(SOURCE_LABELS) as FlowEachSource['from'][]).map((from) => (
            <option key={from} value={from}>
              {SOURCE_LABELS[from]}
            </option>
          ))}
        </select>
      </label>
      {source.from === 'list' && (
        <label>
          One item per line
          <TypedList values={source.items} separator={'\n'} rows={4} parse={listFromText} onChange={(items) => onChange({ from: 'list', items })} />
        </label>
      )}
      {source.from === 'lines' && (
        <label>
          File in the bot’s folder
          <input type="text" value={source.path} maxLength={1024} onChange={(e) => onChange({ from: 'lines', path: e.target.value })} />
        </label>
      )}
      {source.from === 'files' && (
        <>
          <label>
            Folder inside the bot’s folder (a dot means the bot’s folder itself)
            <input type="text" value={source.folder} maxLength={1024} onChange={(e) => onChange({ ...source, folder: e.target.value })} />
          </label>
          <label>
            Only files ending in (leave empty for every file)
            <TypedList
              values={source.suffixes ?? []}
              separator=", "
              placeholder=".pdf, .txt"
              parse={suffixesFromText}
              onChange={(suffixes) => {
                const { suffixes: _old, ...rest } = source;
                onChange(suffixes.length === 0 ? rest : { ...rest, suffixes });
              }}
            />
          </label>
        </>
      )}
      {source.from === 'step' && (
        <label>
          Earlier step
          <StepSelect value={source.stepId} options={earlier} onChange={(stepId) => onChange({ from: 'step', stepId })} />
        </label>
      )}
    </>
  );
}

function CheckFields({ check, bots, onChange }: { check: FlowCheck; bots: Bots; onChange(next: FlowCheck): void }) {
  const firstBot = bots[0]?.id ?? 'assistant';
  return (
    <>
      <label>
        The check
        <select value={check.kind} onChange={(e) => onChange(checkOfKind(e.target.value as FlowCheck['kind'], firstBot))}>
          {(Object.keys(CHECK_LABELS) as FlowCheck['kind'][]).map((kind) => (
            <option key={kind} value={kind}>
              {CHECK_LABELS[kind]}
            </option>
          ))}
        </select>
      </label>
      {check.kind === 'contains' && (
        <label>
          Text to look for
          <input type="text" value={check.text} maxLength={500} onChange={(e) => onChange({ kind: 'contains', text: e.target.value })} />
        </label>
      )}
      {check.kind === 'matches' && (
        <label>
          Pattern (a regular expression)
          <input type="text" value={check.pattern} maxLength={200} onChange={(e) => onChange({ kind: 'matches', pattern: e.target.value })} />
        </label>
      )}
      {check.kind === 'file-exists' && (
        <label>
          File in the bot’s folder
          <input type="text" value={check.path} maxLength={1024} onChange={(e) => onChange({ kind: 'file-exists', path: e.target.value })} />
        </label>
      )}
      {check.kind === 'command' && (
        <label>
          Command to run in the bot’s folder
          <input type="text" value={check.command} maxLength={2000} onChange={(e) => onChange({ kind: 'command', command: e.target.value })} />
          <span className="muted">It passes when the command ends without an error. It is run under the same rules as any command this bot runs, and waits for your OK when those rules say so.</span>
        </label>
      )}
      {check.kind === 'reviewer' && (
        <>
          <label>
            Bot that judges
            <BotSelect value={check.botId} bots={bots} onChange={(botId) => onChange({ ...check, botId: botId ?? firstBot })} />
          </label>
          <label>
            The one question it is asked
            <textarea value={check.question} rows={2} maxLength={2000} onChange={(e) => onChange({ ...check, question: e.target.value })} />
            <span className="muted">It must answer PASS or FAIL. Any other answer counts as a fail. This is a bot’s opinion, not a test: it decides whether this step passes, and so whether the workflow goes on from here. Its answer cannot approve or start anything.</span>
          </label>
        </>
      )}
    </>
  );
}

/** What starting would cost, the Start button, and the runs of one saved workflow. */
function RunPanel({ flow, dirty }: { flow: FlowDefinition; dirty: boolean }) {
  const [estimate, setEstimate] = useState<FlowEstimate | null>(null);
  const [input, setInput] = useState('');
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [runs, setRuns] = useState<FlowRunSummary[]>([]);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [run, setRun] = useState<FlowRun | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => window.waivebot.flows.onChanged(() => setTick((n) => n + 1)), []);

  useEffect(() => {
    let live = true;
    setArmed(false);
    window.waivebot.flows.estimate(flow.id).then(
      (found) => {
        if (live) setEstimate(found);
      },
      () => {
        if (live) setEstimate(null);
      },
    );
    return () => {
      live = false;
    };
    // Asked again when the saved workflow changes; a run ending can change the count of files too.
  }, [flow]);

  useEffect(() => {
    let live = true;
    window.waivebot.flows.runs().then(
      (all) => {
        if (live) setRuns(all.filter((entry) => entry.flowId === flow.id));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [flow.id, tick]);

  const shownId = openRun !== null && runs.some((entry) => entry.runId === openRun) ? openRun : (runs[0]?.runId ?? null);

  useEffect(() => {
    let live = true;
    if (shownId === null) {
      setRun(null);
      return;
    }
    window.waivebot.flows.read(shownId).then(
      (found) => {
        if (live) setRun(found);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [shownId, tick]);

  const running = runs.some((entry) => entry.state === 'running');
  const twoClicks = needsSecondClick(estimate);
  const cannotStart = dirty || busy || running || !flow.enabled || estimate === null || estimate.agentRuns.max === 0;

  const start = async (): Promise<void> => {
    if (twoClicks && !armed) {
      setArmed(true);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const result = await window.waivebot.flows.start(flow.id, flow.inputLabel !== undefined && input.trim() !== '' ? input : undefined);
      if (result.ok) setOpenRun(result.runId);
      else setMessage(result.message);
    } catch {
      setMessage('This workflow could not be started.');
    }
    setArmed(false);
    setBusy(false);
    setTick((n) => n + 1);
  };

  const stop = async (runId: string): Promise<void> => {
    await window.waivebot.flows.stop(runId).catch(() => false);
    setTick((n) => n + 1);
  };

  const resume = async (runId: string): Promise<void> => {
    setMessage(null);
    try {
      const result = await window.waivebot.flows.resume(runId);
      if (!result.ok) setMessage(result.message);
    } catch {
      setMessage('This run could not be carried on.');
    }
    setTick((n) => n + 1);
  };

  return (
    <div className="flows-run-panel">
      <h3>Run it</h3>
      <div className="flows-estimate" data-testid="flow-estimate">
        {estimate === null ? (
          <p className="muted">Working out what this would start…</p>
        ) : (
          <>
            <p>
              <strong>{estimateText(estimate)}</strong>
            </p>
            {estimate.note !== '' && <p className="muted">{estimate.note}</p>}
          </>
        )}
        {dirty && <p className="muted">Save your changes first: this is for the workflow as it was last saved.</p>}
        {!flow.enabled && <p className="muted">This workflow is switched off.</p>}
      </div>
      {flow.inputLabel !== undefined && (
        <label>
          {flow.inputLabel}
          <textarea value={input} rows={2} maxLength={20_000} onChange={(e) => setInput(e.target.value)} data-testid="flow-input" />
        </label>
      )}
      <div className="flows-actions">
        <button type="button" className={armed ? 'danger' : 'primary'} data-testid="flow-start" disabled={cannotStart} onClick={() => void start()}>
          {startLabel(estimate, armed)}
        </button>
        {armed && (
          <>
            <span className="muted" data-testid="flow-start-confirm">
              That is a lot of turns. Press again to start.
            </span>
            <button type="button" className="ghost" onClick={() => setArmed(false)}>
              Not now
            </button>
          </>
        )}
      </div>
      {message !== null && (
        <p className="flows-problem" role="alert" data-testid="flow-run-message">
          {message}
        </p>
      )}

      {runs.length > 0 && (
        <>
          <h3>Runs</h3>
          <ul className="flows-runs">
            {runs.slice(0, 10).map((entry) => (
              <li key={entry.runId}>
                <button type="button" className="flows-item" aria-current={entry.runId === shownId} onClick={() => setOpenRun(entry.runId)} data-testid="flow-run-item">
                  <span>{when(entry.startedAt)}</span>
                  <span className="muted">{RUN_STATE_LABELS[entry.state]}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {run !== null && <RunDetails run={run} onStop={(runId) => void stop(runId)} onResume={(runId) => void resume(runId)} />}
    </div>
  );
}

/**
 * One run: a row per step with its counts, what was used, Stop and Resume, and the summary. Everything a bot may
 * have written (a preview, a reason, the summary) is drawn as text.
 */
export function RunDetails({ run, onStop, onResume }: { run: FlowRun; onStop(runId: string): void; onResume(runId: string): void }) {
  return (
    <div className="flows-run" data-testid="flow-run" data-state={run.state}>
      <p>
        <strong>{RUN_STATE_LABELS[run.state]}</strong>
        <span className="muted"> · started {when(run.startedAt)}</span>
      </p>
      {run.message !== undefined && <p className="flows-run-message">{run.message}</p>}
      <p className="muted" data-testid="flow-usage">
        {usageText(run)}
      </p>
      <ol className="flows-run-steps">
        {run.steps.map((step, index) => {
          const counts = stepCounts(step);
          return (
            <li key={step.stepId} className="flows-run-step" data-testid="flow-run-step" data-status={step.status}>
              <div className="flows-run-step-head">
                <span>
                  {index + 1}. {step.stepId} <span className="muted">({STEP_KIND_LABELS[step.kind]})</span>
                </span>
                <strong>{stepStatusLabel(step, run.state)}</strong>
              </div>
              {counts !== null && <p className="muted">{countsText(counts, run.state)}</p>}
              {step.turns !== undefined && <p className="muted">Turns taken: {step.turns}</p>}
              {step.message !== undefined && <p>{step.message}</p>}
              {step.preview !== undefined && <p className="flows-preview">{step.preview}</p>}
            </li>
          );
        })}
      </ol>
      <div className="flows-actions">
        {canStop(run) && (
          <button type="button" className="danger" data-testid="flow-stop" onClick={() => onStop(run.runId)}>
            Stop
          </button>
        )}
        {canResume(run) && (
          <button type="button" className="primary" data-testid="flow-resume" onClick={() => onResume(run.runId)}>
            Resume
          </button>
        )}
      </div>
      {run.report !== undefined && (
        <div className="flows-report">
          <h4>Summary</h4>
          {/* A bot may have written this. It is shown as plain text, exactly as it came. */}
          <pre data-testid="flow-report">{run.report}</pre>
        </div>
      )}
    </div>
  );
}
