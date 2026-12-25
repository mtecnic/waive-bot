import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copy, offersNetworkModel, PROBLEM_MESSAGES, problemText } from '../../src/renderer/src/features/onboarding/copy';
import {
  END_COPY,
  EXIT_WHY,
  PERMISSION_LABELS,
  READ_ONLY_COPY,
  RESULT_WORDS,
  STATUS_LABELS,
  STEER_COPY,
  THINKING_LABELS,
  TOOL_COPY,
  TOOL_WORDS,
  UNKNOWN_TOOL_WORDS,
} from '../../src/renderer/src/features/chat/statusCopy';
import { ROLE_COPY, settingsCopy, USE_MAIN } from '../../src/renderer/src/features/settings/settingsUi';
import { UNTITLED } from '../../src/renderer/src/features/sessions/model';
import { contextFixOffer } from '../../src/providers/local/contextFix';
import { words as meaningWords } from '../../src/renderer/src/features/memory/meaningWords';
import { copy as downloadCopy } from '../../src/renderer/src/features/modelDownload/copy';
import { MODEL_OFFERS } from '../../src/shared/modelOffers';
import { WORKFLOW_TEMPLATES } from '../../src/shared/workflows';

/** Every string the guide can show: plain strings, and each template filled with sample values. */
function allStrings(value: unknown, path: string, out: Map<string, string>): void {
  if (typeof value === 'string') {
    out.set(path, value);
  } else if (typeof value === 'function') {
    // Templates take names and counts; samples of both kinds exercise the wording around them.
    const fn = value as (...args: unknown[]) => unknown;
    allStrings(fn('Sample', 'Sample', 'this-pc'), `${path}(text)`, out);
    allStrings(fn(3, 7, 'network'), `${path}(numbers)`, out);
    allStrings(fn(1, 'Sample', 'online'), `${path}(one)`, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) allStrings(child, `${path}.${key}`, out);
  }
}

const strings = new Map<string, string>();
allStrings(copy, 'copy', strings);
allStrings(PROBLEM_MESSAGES, 'problems', strings);
// Phase 1b: what the chat, the conversations list and the settings panel say
// in simple mode is held to the same list as the guide.
allStrings(
  {
    STATUS_LABELS,
    TOOL_WORDS,
    UNKNOWN_TOOL_WORDS,
    RESULT_WORDS,
    TOOL_COPY,
    // Endings that are not pauses have no reason to give.
    EXIT_WHY: Object.fromEntries(Object.entries(EXIT_WHY).filter(([, why]) => why !== '')),
    END_COPY,
    STEER_COPY,
    PERMISSION_LABELS,
    THINKING_LABELS,
    READ_ONLY_COPY,
  },
  'chat',
  strings,
);
allStrings({ settingsCopy, ROLE_COPY, USE_MAIN }, 'settings', strings);
allStrings({ UNTITLED }, 'sessions', strings);
// Phase 1c: the ready-made helpers' cards and the one-tap memory fix are read in simple mode too.
allStrings(
  WORKFLOW_TEMPLATES.map((template) => ({ title: template.title, summary: template.summary, botName: template.botName })),
  'workflows',
  strings,
);
// The model download is read in the guide and in Settings. Its templates take sizes and rows, not names.
allStrings(
  {
    ...downloadCopy,
    offerHint: MODEL_OFFERS.map(downloadCopy.offerHint),
    lowDisk: downloadCopy.lowDisk(3_100_000_000, 7_100_000_000),
    progress: downloadCopy.progress(2_100_000_000, 6_600_000_000),
    tooLarge: [downloadCopy.tooLarge(1, '16 GB'), downloadCopy.tooLarge(3, '16 GB')],
  },
  'download',
  strings,
);
// "Find by meaning" on the Memory page. Its templates take a model or a status.
const MODEL = { ref: 'hosted/embed', name: 'embed', service: 'Hosted AI', where: 'online', host: 'api.example.com' } as const;
const STATUS = { model: 'hosted/embed', looked: true, lines: 1200, ready: 300, leftOut: 0, skipped: 0, saved: true, trouble: null, passedOnBy: null } as const;
allStrings(
  {
    ...meaningWords,
    silent: [meaningWords.silent(['One']), meaningWords.silent(['One', 'Two'])],
    place: [MODEL, { ...MODEL, where: 'network' as const }, { ...MODEL, where: 'this-pc' as const }].map(meaningWords.place),
    askTitle: meaningWords.askTitle(MODEL),
    ask: [MODEL, { ...MODEL, where: 'network' as const }, { ...MODEL, passedOn: true as const }, { ...MODEL, passedOn: true as const, host: '' }].map(meaningWords.ask),
    yes: meaningWords.yes(MODEL),
    ended: (['moved', 'removed', 'passed-on'] as const).map((why) => meaningWords.ended({ service: 'Hosted AI', why })),
    working: meaningWords.working(STATUS),
    ready: [0, 1, 5].map((n) => meaningWords.ready({ ...STATUS, lines: n, ready: n })),
    leftOut: [meaningWords.leftOut(1), meaningWords.leftOut(3)],
    skipped: [meaningWords.skipped(1), meaningWords.skipped(3)],
  },
  'meaning',
  strings,
);
for (const kind of ['ollama', 'lmstudio'] as const) {
  const offer = contextFixOffer({
    ref: 'local/model:1',
    provider: { id: 'local', label: 'Local', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', auth: 'none', local: true } as never,
    modelId: 'model:1',
    kind,
    loadedContext: 4096,
    apiKey: null,
  });
  allStrings({ label: offer?.label, note: offer?.note }, `contextFix.${kind}`, strings);
}

// Words a small-business owner should never have to decode. "token" is banned
// outright: the guide says "API key", and has no other use for the word.
const BANNED: [string, RegExp][] = [
  ['endpoint', /endpoint/i],
  ['inference', /inference/i],
  ['token', /token/i],
  ['context window', /context (window|length)/i],
  ['localhost', /localhost|127\.0\.0\.1|loopback/i],
  ['HTTP', /\bhttps?\b/i],
  ['status numbers', /\b[45]\d\d\b/],
  ['runtime', /\bruntime\b/i],
  ['LLM', /\bLLMs?\b/],
  ['base URL', /\bURL\b/i],
  ['port', /\bport\b/i],
  ['IP address', /\bIP\b/],
  ['JSON as jargon', /\b(payload|schema|stack trace|exception)\b/i],
  ['undefined values', /undefined|\[object|NaN/],
];

describe('guide wording', () => {
  it('covers a useful number of strings', () => {
    expect(strings.size).toBeGreaterThan(80);
  });

  it.each(BANNED)('never says %s', (_name, pattern) => {
    const offenders = [...strings].filter(([, text]) => pattern.test(text)).map(([path, text]) => `${path}: ${text}`);
    expect(offenders).toEqual([]);
  });

  it('has no empty strings and ends sentences properly', () => {
    for (const [path, text] of strings) {
      expect(text.trim(), path).not.toBe('');
      expect(text, path).not.toMatch(/\s{2,}/);
    }
  });

  it('covers the run feedback, the settings panel and the new guide card', () => {
    expect(strings.size).toBeGreaterThan(230);
    for (const key of ['copy.folderCard', 'copy.folderDone', 'copy.picturesSent(numbers)', 'chat.TOOL_COPY.waitingApproval', 'settings.settingsCopy.checkEverything']) {
      expect(strings.has(key), key).toBe(true);
    }
  });

  it('offers the folder as something to skip, and promises only what is true about it', () => {
    expect(copy.folderSkip).toBe('Not now');
    expect(copy.folderCardHint).toMatch(/only inside the folder you choose/);
    expect(copy.folderCardHint).toMatch(/asks before it changes anything/);
    expect(copy.folderCardHint).not.toMatch(/safe|secure|cannot/i);
  });

  it('counts pictures in words', () => {
    expect(copy.picturesSent(1)).toBe('With 1 picture');
    expect(copy.picturesSent(3)).toBe('With 3 pictures');
    for (const type of ['png', 'jpeg', 'webp']) expect(copy.pictureWrongType('scan.tiff')).toContain(type);
  });

  it('says the true things about a model download', () => {
    // Who downloads, from where, and that it takes a press.
    expect(downloadCopy.intro).toMatch(/Ollama downloads it/);
    expect(downloadCopy.intro).toMatch(/internet/);
    expect(downloadCopy.intro).toMatch(/Nothing is downloaded until you press a button/);
    // The list has a day, the fit is an estimate, and nobody tried the models.
    expect(downloadCopy.untested).toMatch(/24 December 2026/);
    expect(downloadCopy.untested).toMatch(/estimate/);
    expect(downloadCopy.untested).toMatch(/not tried any of these models with waivebot/);
    expect(downloadCopy.nothingFits('8 GB')).toMatch(/8 GB[^]*online/);
    // Not promised: whether Ollama really goes on from there is up to Ollama.
    expect(downloadCopy.goesOn).toMatch(/usually goes on/);
    // The drive may be another one than the one that was looked at.
    expect(downloadCopy.lowDisk(1e9, 7e9)).toMatch(/normally keeps[^]*1\.0 GB free[^]*7\.0 GB[^]*another drive/);
    expect(copy.getModelCardHint).toMatch(/install Ollama/);
    expect(copy.getModelNext).toMatch(/Look again/);
  });

  it('covers the helper goals, and says the true things about them', () => {
    for (const key of ['copy.goalInbox', 'copy.goalDocuments', 'copy.goalMonitor', 'copy.goalData', 'copy.goalStepOf(numbers)', 'copy.monitorEvery.six-hours', 'workflows.0.summary', 'contextFix.ollama.note']) {
      expect(strings.has(key), key).toBe(true);
    }
    // The inbox goal ends on the sentence that nothing was sent, tried or not.
    expect(copy.inboxDoneTried).toMatch(/Nothing was sent/);
    expect(copy.inboxDone).toMatch(/Nothing is sent/);
    expect(copy.inboxHelper).toMatch(/cannot send/);
    // The watcher says when it runs, before the owner relies on it.
    expect(copy.monitorOften).toMatch(/only while waivebot is open/);
    expect(copy.monitorDone).toMatch(/could not be reached/);
    // Spreadsheet connections are a later phase, and the copy says so instead of implying them.
    expect(copy.documentsHelper).toMatch(/later version/);
    expect(copy.goalSkipStep).toBe('Skip this step');
    expect(copy.goalStepOf(2, 3)).toBe('Step 2 of 3');
  });

  it('names itself as the guide and keeps the three-word skip', () => {
    expect(copy.guideName).toBe('waivebot guide');
    expect(copy.skip).toBe('Skip for now');
  });

  it('says a model on the network is reached without encryption (N4)', () => {
    expect(copy.networkPlainHttp).toMatch(/without encryption/);
    expect(copy.networkPlainHttp).toMatch(/plain text/);
    expect(copy.networkPlainHttp).not.toMatch(/HTTP|TLS|port/);
    // Shown as soon as one model on offer is on the network; never for models on this PC or online ones alone.
    expect(offersNetworkModel([{ location: 'this-pc' }, { location: 'network' }])).toBe(true);
    expect(offersNetworkModel([{ location: 'this-pc' }, { location: 'online' }])).toBe(false);
    expect(offersNetworkModel([])).toBe(false);
  });

  it('says the network scan stays on the local network', () => {
    expect(copy.scanPromise).toMatch(/only checks devices on your local network/);
  });

  it('lists the file types that can be attached when one cannot', () => {
    const note = copy.attachWrongType('invoice.pdf');
    for (const ext of ['txt', 'md', 'csv', 'json', 'eml', 'log']) expect(note).toContain(ext);
  });

  it('counts steps in the header reminder', () => {
    expect(copy.pill(2)).toBe('Finish setting up (2 left)');
  });
});

describe('health problem messages', () => {
  // The codes are produced in the agent host, which the page cannot import;
  // reading the sources keeps this list honest when a code is added there.
  const sources = ['src/providers/health.ts', 'src/agent-host/index.ts'];
  const codes = new Set<string>();
  for (const file of sources) {
    const text = readFileSync(join(__dirname, '..', '..', file), 'utf8');
    for (const match of text.matchAll(/\bcode:\s*'([a-z0-9-]+)'/g)) {
      if (match[1] !== undefined) codes.add(match[1]);
    }
    // Codes passed to a helper, e.g. problem('context-too-small', ...).
    for (const match of text.matchAll(/\bproblems?(?:\.push)?\(\s*\{?\s*(?:code:\s*)?'([a-z0-9-]+)'/g)) {
      if (match[1] !== undefined) codes.add(match[1]);
    }
  }

  it('finds the codes the health report can produce', () => {
    expect(codes.has('model-unavailable')).toBe(true);
    expect(codes.has('missing-key')).toBe(true);
  });

  it('has a plain message for every code', () => {
    const missing = [...codes].filter((code) => PROBLEM_MESSAGES[code] === undefined);
    expect(missing).toEqual([]);
  });

  it("prefers the report's own wording, then ours, then a generic line", () => {
    expect(problemText({ code: 'missing-key', message: 'No key is saved for OpenAI.' })).toBe('No key is saved for OpenAI.');
    expect(problemText({ code: 'missing-key', message: '  ' })).toBe(PROBLEM_MESSAGES['missing-key']);
    expect(problemText({ code: 'never-heard-of-it' })).toBe(copy.genericProblem);
  });
});
