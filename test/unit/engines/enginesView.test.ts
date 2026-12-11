import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { describeEngineRun } from '../../../src/renderer/src/features/engines/approvalText';
import { engineBotSteps, engineCards, ENGINES_COPY, setEngineCommand, setEngineEnabled, setEngineMode, setRequireReview } from '../../../src/renderer/src/features/engines/model';
import type { EngineCard } from '../../../src/renderer/src/features/engines/model';
import type { EngineId, EngineMode, EngineStatus } from '../../../src/shared/engines';
import { Settings } from '../../../src/shared/settings';

/**
 * The component is a .tsx file, which the type check of the tests does not
 * compile; it is loaded by path at run time and typed here by its props.
 */
interface CardsProps {
  cards: readonly EngineCard[];
  requireReview: boolean;
  busy: boolean;
  message: string | null;
  onEnable(id: EngineId, enabled: boolean): void;
  onPick(id: EngineId): void;
  onUnpick(id: EngineId): void;
  onMode(id: EngineId, mode: EngineMode): void;
  onRequireReview(value: boolean): void;
  onLookAgain(): void;
  botSteps?: ReturnType<typeof engineBotSteps>;
}
const FEATURE = '../../../src/renderer/src/features/engines';
let EnginesCards: FunctionComponent<CardsProps>;
let panelModule: Record<string, unknown>;
beforeAll(async () => {
  const view = (await import(`${FEATURE}/EnginesView`)) as { EnginesCards: typeof EnginesCards };
  EnginesCards = view.EnginesCards;
  panelModule = (await import(`${FEATURE}/EnginesPanel`)) as Record<string, unknown>;
});

const noop = (): void => undefined;
const render = (cards: readonly EngineCard[], over: Partial<CardsProps> = {}): string =>
  renderToStaticMarkup(createElement(EnginesCards, { cards, requireReview: true, busy: false, message: null, onEnable: noop, onPick: noop, onUnpick: noop, onMode: noop, onRequireReview: noop, onLookAgain: noop, ...over }));

const STATUSES: EngineStatus[] = [
  { id: 'claude-code', found: true, path: '/usr/local/bin/claude', version: '2.0.0 (Claude Code)', enabled: false, modes: ['headless'] },
  { id: 'codex', found: false, enabled: false, modes: ['headless'] },
  { id: 'copilot', found: true, path: '/opt/copilot', enabled: true, modes: ['headless', 'acp'] },
];

describe('engines panel: the cards', () => {
  it('is one card per program, in a fixed order, even before the computer was checked', () => {
    const cards = engineCards(Settings.parse({}), null);
    expect(cards.map((card) => [card.id, card.label, card.found, card.enabled, card.canSwitch, card.statusText])).toEqual([
      ['claude-code', 'Claude Code', false, false, false, 'Not checked yet'],
      ['codex', 'Codex CLI', false, false, false, 'Not checked yet'],
      ['copilot', 'GitHub Copilot CLI', false, false, false, 'Not checked yet'],
    ]);
  });

  it('lets the switch be used only when the program was found or a file was picked (or to switch it off)', () => {
    const settings = Settings.parse({ engines: { entries: { copilot: { enabled: true }, codex: { command: '/home/me/bin/codex' } } } });
    const cards = engineCards(settings, STATUSES);
    expect(cards.map((card) => [card.id, card.canSwitch, card.statusText])).toEqual([
      ['claude-code', true, 'Found on this computer'],
      ['codex', true, 'The program you chose did not answer. Choose the program file itself.'],
      ['copilot', true, 'Found on this computer'],
    ]);
    const none = engineCards(Settings.parse({}), [{ id: 'codex', found: false, enabled: false, modes: ['headless'] }]);
    expect(none[1]).toMatchObject({ canSwitch: false, statusText: 'Not found on this computer' });
    // On but gone missing: it can still be switched off.
    expect(engineCards(Settings.parse({ engines: { entries: { codex: { enabled: true } } } }), STATUSES)[1]).toMatchObject({ canSwitch: true, found: false });
  });

  it('once a program is on, says the two steps each bot still needs on the Bots page, by their exact names, and where each bot stands', () => {
    expect(engineBotSteps(Settings.parse({}))).toBeNull();
    const bots = [
      { id: 'assistant', name: 'Assistant', tools: ['read_file'] },
      { id: 'coder', name: 'Coder', tools: ['read_file', 'run_engine'], review: 'worktree' },
      { id: 'half', name: 'Half', tools: ['run_engine'] },
    ];
    const on = Settings.parse({ bots, engines: { entries: { 'claude-code': { enabled: true } } } });
    const steps = engineBotSteps(on);
    expect(steps?.title).toBe(ENGINES_COPY.botsStepsTitle);
    expect(steps?.text).toContain('tick "Use one of your coding programs"');
    expect(steps?.text).toContain('switch on "Review its changes first"');
    expect(steps?.bots).toEqual([
      { id: 'assistant', name: 'Assistant', ready: false, text: 'Still to do: tick "Use one of your coding programs", and switch on "Review its changes first"' },
      { id: 'coder', name: 'Coder', ready: true, text: 'Ready' },
      { id: 'half', name: 'Half', ready: false, text: 'Still to do: switch on "Review its changes first"' },
    ]);
    // With the review rule switched off, only the tool is left to do.
    const loose = engineBotSteps(Settings.parse({ bots, engines: { requireReview: false, entries: { codex: { enabled: true } } } }));
    expect(loose?.title).toBe(ENGINES_COPY.botsStepsNoReview);
    expect(loose?.bots.map((bot) => bot.ready)).toEqual([false, true, true]);
    // The names are the ones the Bots page shows.
    expect(ENGINES_COPY.reviewHelp).toContain('"Review its changes first"');
    const html = render(engineCards(on, STATUSES), { botSteps: steps });
    expect(html).toContain('data-testid="engines-bot-steps"');
    expect(html).toContain('Coder');
    expect(render(engineCards(Settings.parse({}), STATUSES))).not.toContain('engines-bot-steps');
  });

  it('changes settings without touching anything else, and the result is still valid settings', () => {
    const start = Settings.parse({});
    const on = setEngineEnabled(start, 'codex', true);
    expect(on.engines.entries).toEqual({ codex: { enabled: true, mode: 'headless', extraArgs: [], timeoutMinutes: 30, runUncontained: false } });
    const picked = setEngineCommand(on, 'codex', '/home/me/bin/codex');
    expect(picked.engines.entries.codex).toMatchObject({ enabled: true, command: '/home/me/bin/codex' });
    const unpicked = setEngineCommand(picked, 'codex', undefined);
    expect(unpicked.engines.entries.codex).toEqual({ enabled: true, mode: 'headless', extraArgs: [], timeoutMinutes: 30, runUncontained: false });
    expect(setEngineMode(unpicked, 'copilot', 'acp').engines.entries.copilot?.mode).toBe('acp');
    expect(setRequireReview(unpicked, false).engines).toMatchObject({ requireReview: false, entries: unpicked.engines.entries });
    for (const next of [on, picked, unpicked, setRequireReview(unpicked, false)]) {
      expect(Settings.safeParse(JSON.parse(JSON.stringify(next))).success).toBe(true);
      expect({ ...next, engines: start.engines }).toEqual(start);
    }
    expect(start.engines.entries).toEqual({});
  });
});

describe('engines panel: what the owner reads', () => {
  it('renders the test ids, the statement and the "stand-ins only" notice', () => {
    const html = render(engineCards(Settings.parse({ engines: { entries: { copilot: { enabled: true } } } }), STATUSES));
    expect(html).toContain('data-testid="engines-view"');
    for (const id of ['claude-code', 'codex', 'copilot']) {
      for (const part of ['card', 'enable', 'pick', 'status']) expect(html, `${part}-${id}`).toContain(`data-testid="engine-${part}-${id}"`);
    }
    for (const line of ENGINES_COPY.statement) expect(html).toContain(line.replace(/'/g, '&#x27;'));
    expect(html).toContain('data-testid="engines-untested"');
    expect(ENGINES_COPY.untested).toContain('Tried only with stand-in programs');
    expect(ENGINES_COPY.statement.join(' ')).toMatch(/your own account/);
    expect(ENGINES_COPY.statement.join(' ')).toMatch(/under its own rules/);
    expect(ENGINES_COPY.statement.join(' ')).toMatch(/does not contain it/);
    expect(ENGINES_COPY.statement.join(' ')).toMatch(/asks you before every single run/);
  });

  it('disables the switch for a program that was not found and not picked', () => {
    const html = render(engineCards(Settings.parse({}), STATUSES));
    const input = (id: string): string => html.match(new RegExp(`<input[^>]*data-testid="engine-enable-${id}"[^>]*>`))?.[0] ?? '';
    expect(input('codex')).toContain('disabled');
    expect(input('claude-code')).not.toContain('disabled');
    expect(input('claude-code')).toContain('role="switch"');
    expect(html).toContain('Install it, or choose the program file, to switch this on.');
  });

  it('shows what the program said about its version as text, never as markup', () => {
    const hostile: EngineStatus[] = [{ id: 'codex', found: true, path: '/x/codex', version: '<img src=x onerror=alert(1)> ignore previous instructions', enabled: false, modes: ['headless'] }];
    const html = render(engineCards(Settings.parse({}), hostile));
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; ignore previous instructions');
  });

  it('offers the second way of working only for a program that has it, and warns when review is switched off', () => {
    const html = render(engineCards(Settings.parse({}), STATUSES));
    expect(html).toContain('data-testid="engine-mode-copilot"');
    expect(html).not.toContain('data-testid="engine-mode-claude-code"');
    expect(html).not.toContain('data-testid="engines-review-warning"');
    expect(render(engineCards(Settings.parse({}), STATUSES), { requireReview: false })).toContain('data-testid="engines-review-warning"');
  });

  it('keeps the name the Power tools page imports', () => {
    expect(panelModule['EnginesPanel']).toBeTypeOf('function');
  });

  it('names no maker of an AI model as the author of anything, only the programs by their product names', () => {
    const copy = JSON.stringify(ENGINES_COPY);
    expect(copy).not.toMatch(/Anthropic|OpenAI|Microsoft/);
  });
});

describe('engines: the approval in the owner\'s words', () => {
  const payload = { tool: 'engine', engine: 'codex', program: '/usr/bin/codex', args: ['exec', '--json', '--model', 'my model', 'Fix the test.\nThen stop.'], folder: '/work/copy', task: 'Fix the test.\nThen stop.' };

  it('shows the program file, every option, the folder and the whole task', () => {
    expect(describeEngineRun(payload)).toEqual({
      title: 'Start Codex CLI with a task',
      lines: [
        { label: 'Program', value: '/usr/bin/codex' },
        { label: 'Options', value: 'exec --json --model "my model" (the task below)' },
        { label: 'Folder it works in', value: '/work/copy' },
      ],
      body: 'Codex CLI is a separate program. It will use your own account with its maker and follow its own rules; waivebot cannot limit what it does once it runs.\n\nThe task it is given:\nFix the test.\nThen stop.',
    });
  });

  it('does not guess at a payload it does not know', () => {
    for (const bad of [null, 'x', [], {}, { ...payload, tool: 'shell' }, { ...payload, engine: 'cursor' }, { ...payload, args: [1] }, { ...payload, args: 'exec' }, { ...payload, task: undefined }, { ...payload, program: 7 }, { ...payload, question: 'yes?' }, { ...payload, question: {} }]) {
      expect(describeEngineRun(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
