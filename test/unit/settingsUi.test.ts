import { describe, expect, it } from 'vitest';
import type { HealthReport } from '../../src/shared/models';
import { ID_PATTERN } from '../../src/shared/ids';
import { PRESETS, providerFromPreset } from '../../src/shared/presets';
import type { SelfCheckRow } from '../../src/shared/providersExtra';
import { Settings } from '../../src/shared/settings';
import { withWorkspace } from '../../src/renderer/src/features/onboarding/workspace';
import { askForSection, takeSection } from '../../src/renderer/src/features/settings/focus';
import { providerFromDraft } from '../../src/renderer/src/features/settings/presets';
import {
  MAX_FALLBACKS,
  ROLES,
  ROLE_COPY,
  addFallback,
  contextPlain,
  contextText,
  draftFromIdentify,
  expiryChoices,
  learnedNotes,
  moveFallback,
  nextExtraKeyId,
  removeFallback,
  roleLine,
  withExtraKey,
  withRole,
  withoutExtraKey,
  withoutLearned,
} from '../../src/renderer/src/features/settings/settingsUi';
import { canSendPictures, turnWithoutTask } from '../../src/renderer/src/features/chat/chatLogic';
import type { ChatItem } from '../../src/renderer/src/features/chat/model';
import { MAX_PICTURES, MAX_PICTURE_BYTES, pictureProblem, pictureType, toBase64 } from '../../src/renderer/src/features/chat/pictures';

const base = (): Settings =>
  Settings.parse({
    providers: [providerFromPreset('ollama'), providerFromPreset('openai')],
    roles: { main: 'ollama/qwen3:8b' },
  });

const report = (reachable: boolean): HealthReport => ({ ok: reachable, reachable, problems: [] });

describe('model roles', () => {
  it('has one plain sentence per role, each unset one saying it uses the main model', () => {
    expect(ROLES).toEqual(['main', 'planner', 'fast', 'vision']);
    expect(ROLE_COPY.main.use).toMatch(/everyday/i);
    expect(ROLE_COPY.planner.use).toMatch(/plan/i);
    expect(ROLE_COPY.fast.use).toMatch(/summaries and titles/);
    expect(ROLE_COPY.vision.use).toMatch(/pictures/);
    for (const role of ROLES) {
      if (role !== 'main') expect(ROLE_COPY[role].use).toContain('Uses the everyday model when unset.');
    }
  });

  it('sets a role, and unsets it back to the main model; the main role cannot be emptied', () => {
    const set = withRole(base(), 'planner', 'openai/gpt-4.1');
    expect(set.roles).toEqual({ main: 'ollama/qwen3:8b', planner: 'openai/gpt-4.1' });
    expect(withRole(set, 'planner', '').roles).toEqual({ main: 'ollama/qwen3:8b' });
    expect(withRole(set, 'main', '')).toBe(set);
    // The result is still settings the main process will accept.
    expect(Settings.safeParse(set).success).toBe(true);
  });

  describe('P-044: a readiness line per role', () => {
    it('says which model a role comes to and that it has not been checked', () => {
      expect(roleLine('main', base(), [], {})).toEqual({
        role: 'main',
        ref: 'ollama/qwen3:8b',
        resolvedFrom: 'role',
        state: 'unknown',
        text: 'qwen3:8b: not checked yet.',
      });
      expect(roleLine('vision', base(), [], {})).toMatchObject({ resolvedFrom: 'main', ref: 'ollama/qwen3:8b', text: 'Uses the everyday model, qwen3:8b: not checked yet.' });
    });

    it('says so when there is no model at all', () => {
      const none = Settings.parse({});
      expect(roleLine('main', none, [], {})).toMatchObject({ resolvedFrom: 'none', state: 'none', text: 'No model chosen yet.' });
      expect(roleLine('fast', none, [], {}).text).toBe('No model yet: choose an everyday model first.');
    });

    it('shows a model that does not answer as down, with what to do', () => {
      const rows: SelfCheckRow[] = [
        { service: 'role:main', label: 'Everyday model', state: 'fail', detail: 'It did not answer.', fix: 'Open the model app, then check again.' },
        { service: 'role:planner', label: 'Planning model', state: 'pass', detail: 'Answered.' },
      ];
      const settings = withRole(base(), 'planner', 'openai/gpt-4.1');
      expect(roleLine('main', settings, rows, {})).toMatchObject({ state: 'down', text: 'qwen3:8b: not answering. Open the model app, then check again.' });
      expect(roleLine('planner', settings, rows, {})).toMatchObject({ state: 'ready', text: 'gpt-4.1: answering.' });
      // A role with no model of its own is exactly as ready as the main model.
      expect(roleLine('vision', settings, [...rows, { service: 'role:vision', label: 'Picture model', state: 'skip', detail: 'Not set.' }], {})).toMatchObject({
        resolvedFrom: 'main',
        state: 'down',
      });
    });

    it('falls back on the last model check when the table has not been run or skipped the role', () => {
      const skipped: SelfCheckRow[] = [{ service: 'role:main', label: 'Everyday model', state: 'skip', detail: 'Stopped.' }];
      expect(roleLine('main', base(), skipped, { 'ollama/qwen3:8b': { report: report(true) } }).state).toBe('ready');
      expect(roleLine('fast', base(), [], { 'ollama/qwen3:8b': { report: report(false) } })).toMatchObject({
        state: 'down',
        text: 'Uses the everyday model, qwen3:8b: not answering.',
      });
      // A check of some other model says nothing about this one.
      expect(roleLine('main', base(), [], { 'openai/gpt-4.1': { report: report(false) } }).state).toBe('unknown');
    });
  });
});

describe('backup models', () => {
  it('keeps an ordered list without repeats, up to the limit', () => {
    let list = addFallback([], 'a/1');
    list = addFallback(list, 'b/2');
    list = addFallback(list, 'a/1');
    expect(list).toEqual(['a/1', 'b/2']);
    const full = Array.from({ length: MAX_FALLBACKS }, (_, i) => `p/${String(i)}`);
    expect(addFallback(full, 'q/new')).toEqual(full);
    expect(Settings.safeParse({ ...base(), failover: { fallbacks: full } }).success).toBe(true);
  });

  it('moves an entry up or down and stays put at the ends', () => {
    const list = ['a/1', 'b/2', 'c/3'];
    expect(moveFallback(list, 2, -1)).toEqual(['a/1', 'c/3', 'b/2']);
    expect(moveFallback(list, 0, 1)).toEqual(['b/2', 'a/1', 'c/3']);
    expect(moveFallback(list, 0, -1)).toEqual(list);
    expect(moveFallback(list, 2, 1)).toEqual(list);
    expect(removeFallback(list, 1)).toEqual(['a/1', 'c/3']);
  });
});

describe('a second key per provider', () => {
  it('names the key inside the id alphabet and apart from every provider and key in use', () => {
    const settings = base();
    const openai = settings.providers[1];
    if (openai === undefined) throw new Error('no provider');
    const first = nextExtraKeyId(openai, settings.providers);
    expect(first).toBe('openai-key2');
    expect(first).toMatch(ID_PATTERN);

    // Another provider that happens to be called like the key, and a key already listed elsewhere.
    const crowded = [...settings.providers, { id: 'openai-key2', extraKeyIds: ['openai-key3'] }];
    expect(nextExtraKeyId(openai, crowded)).toBe('openai-key4');
    expect(nextExtraKeyId({ id: 'x'.repeat(63) }, [])).toMatch(ID_PATTERN);
  });

  it('lists the key on its provider only, and takes it off again', () => {
    const added = withExtraKey(base(), 'openai', 'openai-key2');
    expect(added.providers.map((p) => p.extraKeyIds)).toEqual([[], ['openai-key2']]);
    expect(withExtraKey(added, 'openai', 'openai-key2').providers[1]?.extraKeyIds).toEqual(['openai-key2']);
    expect(Settings.safeParse(added).success).toBe(true);
    expect(withoutExtraKey(added, 'openai', 'openai-key2').providers[1]?.extraKeyIds).toEqual([]);
  });
});

describe('P-019: what was learned about a provider can be seen and reset', () => {
  const learned = {
    'gpt-5': { drop: ['temperature', 'top_p'], maxTokensField: 'max_completion_tokens' as const },
    'old-model': { drop: [], thinkBoolean: true },
    untouched: { drop: [] },
  };

  it('puts each model’s notes in one readable line', () => {
    expect(learnedNotes({ learned })).toEqual([
      'gpt-5: leaves out temperature, top_p; sets the reply length as max_completion_tokens',
      'old-model: switches thinking with a plain on or off',
    ]);
    expect(learnedNotes({})).toEqual([]);
  });

  it('forgets everything learned about that provider and nothing else', () => {
    const settings = base();
    const withNotes: Settings = { ...settings, providers: settings.providers.map((p) => ({ ...p, learned })) };
    const reset = withoutLearned(withNotes, 'openai');
    expect(reset.providers[1]?.learned).toBeUndefined();
    expect('learned' in (reset.providers[1] ?? {})).toBe(false);
    expect(reset.providers[0]?.learned).toEqual(learned);
    expect(reset.providers[1]?.compat).toEqual(settings.providers[1]?.compat);
  });
});

describe('P-042: the one box', () => {
  it('fills the form from a server that answered: its address in the stored form, no key', () => {
    const draft = draftFromIdentify({
      ok: true,
      input: '192.168.1.20:11434',
      rootUrl: 'http://192.168.1.20:11434',
      kind: 'ollama',
      presetId: 'ollama',
      models: [{ id: 'qwen3:8b', contextLength: 8192 }],
    });
    expect(draft).toEqual({ presetId: 'ollama', label: 'Ollama', baseUrl: 'http://192.168.1.20:11434/v1', auth: 'none' });
    if (draft === null) throw new Error('no draft');
    // What the form then saves carries the preset's quirks and is not treated as being on this PC.
    const provider = providerFromDraft(draft, []);
    expect(provider).toMatchObject({ adapter: 'openai-chat', local: false, compat: providerFromPreset('ollama').compat });
  });

  it('adds a server of no known kind as a custom one', () => {
    expect(draftFromIdentify({ ok: true, input: 'box:9000', rootUrl: 'http://box:9000', kind: 'openai-compatible', models: [] })).toEqual({
      presetId: 'custom',
      label: 'Model server',
      baseUrl: 'http://box:9000/v1',
      auth: 'none',
    });
  });

  it('keeps the preset, key included, for a service named in words', () => {
    const openai = PRESETS.find((p) => p.id === 'openai');
    expect(draftFromIdentify({ ok: true, input: 'OpenAI', presetId: 'openai' })).toEqual({
      presetId: 'openai',
      label: openai?.label,
      baseUrl: openai?.baseUrl,
      auth: 'bearer',
    });
  });

  it('offers nothing when nothing was found or the answer cannot be used', () => {
    expect(draftFromIdentify({ ok: false, input: 'nothing-there', error: 'No answer.' })).toBeNull();
    expect(draftFromIdentify({ ok: true, input: 'x' })).toBeNull();
    expect(draftFromIdentify({ ok: true, input: 'x', presetId: 'no-such-preset' })).toBeNull();
    expect(draftFromIdentify({ ok: true, input: 'x', rootUrl: 'not a url' })).toBeNull();
  });

  it('shows each model’s size as a number, or in plain words for simple mode', () => {
    expect(contextText(131072)).toBe('131,072 tokens');
    expect(contextText(undefined)).toBe('size not stated');
    expect(contextPlain(131072, 16000)).toBe('can keep long jobs in mind');
    expect(contextPlain(4096, 16000)).toMatch(/^short memory/);
    expect(contextPlain(undefined, 16000)).toBe('');
    expect(contextPlain(4096, 16000)).not.toMatch(/token|\d/);
  });
});

describe('approvals expiry and jumping to a section', () => {
  it('offers the usual waits, plus the saved one when it is unusual', () => {
    expect(expiryChoices(720).map((c) => c.minutes)).toEqual([60, 720, 1440, 4320, 10080]);
    expect(expiryChoices(90).map((c) => c.minutes)).toEqual([60, 90, 720, 1440, 4320, 10080]);
    for (const choice of expiryChoices(720)) {
      expect(Settings.safeParse({ ...base(), approvals: { expiryMinutes: choice.minutes } }).success).toBe(true);
    }
  });

  it('hands a requested section over once', () => {
    expect(takeSection()).toBeNull();
    askForSection('limits');
    expect(takeSection()).toBe('limits');
    expect(takeSection()).toBeNull();
  });
});

describe('pictures', () => {
  it('accepts png, jpeg and webp up to 4 MB, at most four', () => {
    expect(pictureType('Shop Front.PNG')).toBe('image/png');
    expect(pictureType('a.jpg')).toBe('image/jpeg');
    expect(pictureType('a.jpeg')).toBe('image/jpeg');
    expect(pictureType('a.webp')).toBe('image/webp');
    expect(pictureType('a.gif')).toBeNull();
    expect(pictureType('noextension')).toBeNull();
    expect(pictureProblem('a.png', MAX_PICTURE_BYTES, 0)).toBeNull();
    expect(pictureProblem('a.png', MAX_PICTURE_BYTES + 1, 0)).toBe('size');
    expect(pictureProblem('a.png', 10, MAX_PICTURES)).toBe('count');
    expect(pictureProblem('a.svg', 10, 0)).toBe('type');
    expect(MAX_PICTURES).toBe(4);
  });

  it('encodes bytes of any size', () => {
    expect(toBase64(new Uint8Array([104, 105]))).toBe('aGk=');
    const big = new Uint8Array(100_000).fill(255);
    expect(Buffer.from(toBase64(big), 'base64').length).toBe(100_000);
    // Four full pictures as base64 fit what one message may carry.
    expect(Math.ceil(MAX_PICTURE_BYTES / 3) * 4).toBeLessThanOrEqual(6 * 1024 * 1024);
  });

  it('can be sent only when a model that reads pictures is set, or the chosen model says it can', () => {
    const settings = base();
    expect(canSendPictures(settings, 'ollama/qwen3:8b', {})).toBe(false);
    expect(canSendPictures(settings, 'ollama/llava', { ollama: { models: [{ id: 'llava', supportsVision: true }] } })).toBe(true);
    expect(canSendPictures(settings, 'ollama/qwen3:8b', { ollama: { models: [{ id: 'llava', supportsVision: true }, { id: 'qwen3:8b' }] } })).toBe(false);
    expect(canSendPictures(withRole(settings, 'vision', 'ollama/llava'), 'ollama/qwen3:8b', {})).toBe(true);
    expect(canSendPictures(settings, undefined, {})).toBe(false);
  });
});

describe('the optional folder card of the guide', () => {
  it('sets the folder on the everyday bot and leaves other bots alone', () => {
    const settings = Settings.parse({ bots: [{ id: 'assistant', name: 'Assistant' }, { id: 'books', name: 'Bookkeeper', workspaceRoot: '/elsewhere' }] });
    const next = withWorkspace(settings, '/home/sam/Documents/shop');
    expect(next.bots.map((bot) => bot.workspaceRoot)).toEqual(['/home/sam/Documents/shop', '/elsewhere']);
    // Choosing a folder changes where the bot works, not what it may do unasked.
    expect(next.bots[0]?.preset).toBe(settings.bots[0]?.preset);
    expect(Settings.safeParse(next).success).toBe(true);
  });
});

describe('P-204: where the undo control goes', () => {
  const fileCall = { index: 0, id: 'c', name: 'write_file', argsText: '', done: true, result: { ok: true, status: 'ok' as const, summary: '', ui: { kind: 'file' as const, path: 'a.txt', change: 'created' as const } } };
  const step = (calls: (typeof fileCall)[]) => ({ kind: 'step' as const, text: '', reasoning: '', reasoningDone: true, toolCalls: calls, closed: true });
  const turn = (id: string, turnId: string, calls: (typeof fileCall)[], over: Partial<ChatItem> = {}): ChatItem => ({ role: 'assistant', id, turnId, parts: [step(calls)], streaming: false, ...over }) as ChatItem;

  it('asks for the task of the newest finished turn that changed files, across the blocks a steered turn is drawn as', () => {
    const messages = [turn('b1', 't1', [fileCall]), { role: 'user', id: 'u', text: 'also', steered: true } as ChatItem, turn('b2', 't1', [])];
    expect(turnWithoutTask(messages)).toBe('t1');
  });

  it('asks for nothing while the turn runs, when no file changed, or when the task is already known', () => {
    expect(turnWithoutTask([])).toBeNull();
    expect(turnWithoutTask([turn('b', 't', [fileCall], { streaming: true })])).toBeNull();
    expect(turnWithoutTask([turn('b', 't', [])])).toBeNull();
    expect(turnWithoutTask([turn('b', 't', [fileCall], { taskId: 'task-1' })])).toBeNull();
    // An older turn's changes are not the newest task's to undo.
    expect(turnWithoutTask([turn('old', 't0', [fileCall]), turn('new', 't1', [])])).toBeNull();
  });
});
