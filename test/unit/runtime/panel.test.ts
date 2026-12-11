import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BACKEND_WORDS, copy, pagesWords, progressWords, sizeWords, smallWindowWarning, statusLine } from '../../../src/renderer/src/features/runtime/copy';
import { canStart, contextAdvice, contextChoices, fileName, hardwareLine, isBusy, isRunning, suggestedContext } from '../../../src/renderer/src/features/runtime/model';
import { ManagedRuntimeSettings, RuntimeBackend } from '../../../src/shared/runtime';
import type { ManagedRuntimeStatus } from '../../../src/shared/runtime';
import { MIN_LOCAL_CONTEXT } from '../../../src/shared/settings';

const GIB = 1024 ** 3;
const st = (state: ManagedRuntimeStatus['state'], more: Partial<ManagedRuntimeStatus> = {}): ManagedRuntimeStatus => ({ state, restarts: 0, ...more });

describe('runner panel: the status line', () => {
  it('has plain words for every state, and none of them is the state\'s code name', () => {
    for (const state of ['not-set-up', 'downloading', 'installed', 'starting', 'ready', 'failed', 'stopped'] as const) {
      const line = statusLine(st(state));
      expect(line.length).toBeGreaterThan(5);
      expect(line).toMatch(/^[A-Z]/);
      expect(line).not.toMatch(/not-set-up|undefined|NaN/);
    }
  });

  it('when it runs, says what one conversation can keep in mind: the figure the host read back', () => {
    expect(statusLine(st('ready', { perSlotContext: 16_384, loadedContext: 65_536 }))).toBe('Running. It can keep 16,384 tokens in mind in each conversation (about 25 pages of text).');
    expect(statusLine(st('ready'))).toBe('Running.');
  });

  it('says when it is being started again after stopping by itself', () => {
    expect(statusLine(st('starting', { restarts: 2 }))).toContain('try 2 of 3');
    expect(statusLine(st('starting'))).toContain('loading the model');
  });

  it('says which thing is being downloaded and how far it is', () => {
    expect(statusLine(st('downloading', { progress: { what: 'runner', receivedBytes: 1 } }))).toContain('model runner');
    expect(statusLine(st('downloading', { progress: { what: 'model', receivedBytes: 1 } }))).toContain('the model');
    expect(progressWords({ what: 'model', receivedBytes: 1.5 * GIB, totalBytes: 6 * GIB })).toBe('Model: 1.5 GB of 6.0 GB (25%)');
    expect(progressWords({ what: 'runner', receivedBytes: 30 * 1024 ** 2 })).toBe('Model runner: 30 MB so far');
    expect(progressWords({ what: 'model', receivedBytes: 7 * GIB, totalBytes: 6 * GIB })).toContain('(100%)');
  });

  it('sizes and windows are said the way a person would', () => {
    expect(sizeWords(0)).toBe('0 MB');
    expect(sizeWords(500 * 1024 ** 2)).toBe('500 MB');
    expect(sizeWords(12.4 * GIB)).toBe('12 GB');
    expect(pagesWords(32_768)).toBe('about 55 pages of text');
    expect(pagesWords(100)).toBe('about 5 pages of text');
  });

  it('a window below what bots need is called out with what to do', () => {
    expect(smallWindowWarning(8192, MIN_LOCAL_CONTEXT)).toContain('16,384');
    expect(smallWindowWarning(8192, MIN_LOCAL_CONTEXT)).toContain('only be able to chat');
  });
});

describe('runner panel: copy', () => {
  it('speaks of a "model runner" and never names llama.cpp flags, ports or vendors of AI models', () => {
    const all = [...Object.values(copy).map((value) => (typeof value === 'function' ? '' : value)), ...Object.values(BACKEND_WORDS)].join(' ');
    expect(all).toContain('model runner');
    expect(all).toContain('keep in mind');
    expect(all).not.toMatch(/--|n_ctx|\bctx\b|context window|127\.0\.0\.1|localhost|\bport\b|GGUF\b/);
    expect(all).not.toMatch(/Claude|Anthropic|OpenAI|GPT/i);
  });

  it('says plainly that downloading is not switched on and that the feature is untested with the real thing', () => {
    expect(copy.downloadOff).toContain('not switched on in this version');
    expect(copy.untested).toContain('only been tried with a stand-in program');
    expect(copy.installNote(['a.example', 'b.example'])).toBe('Nothing is downloaded until you press Download. Files come from: a.example, b.example.');
  });

  it('has words for every graphics choice the setting allows', () => {
    for (const backend of RuntimeBackend.options) expect(BACKEND_WORDS[backend].length).toBeGreaterThan(3);
  });
});

describe('runner panel: the amount to keep in mind, with advice for this computer', () => {
  it.each([
    [0, 16_384],
    [8, 16_384],
    [15.9, 16_384],
    [16, 32_768],
    [32, 32_768],
    [48, 65_536],
    [128, 65_536],
  ])('%d GB of memory: start at %i', (gb, expected) => {
    expect(suggestedContext({ ramBytes: gb * GIB })).toBe(expected);
  });

  it('never suggests less than bots need, also when the memory is unknown', () => {
    expect(suggestedContext(null)).toBe(MIN_LOCAL_CONTEXT);
    expect(suggestedContext({ ramBytes: 2 * GIB })).toBeGreaterThanOrEqual(MIN_LOCAL_CONTEXT);
  });

  it('the advice follows the choice', () => {
    const hw = { ramBytes: 16 * GIB };
    expect(contextAdvice(hw, 32_768)).toBe('This computer has 16 GB of memory. 32,768 is a good place to start.');
    expect(contextAdvice(hw, 131_072)).toContain('may be too much');
    expect(contextAdvice(hw, 131_072)).toContain('choose 32,768');
    expect(contextAdvice(hw, 16_384)).toContain('could probably manage 32,768');
    expect(contextAdvice(hw, 8192)).toContain('at least 16,384');
    expect(contextAdvice(null, 16_384)).toContain('could not read how much memory');
  });

  it('the list keeps an amount that was saved some other way, and every amount is one the setting accepts', () => {
    expect(contextChoices(16_384)).toEqual([8192, 16_384, 32_768, 65_536, 131_072]);
    expect(contextChoices(24_000)).toEqual([8192, 16_384, 24_000, 32_768, 65_536, 131_072]);
    for (const tokens of contextChoices(16_384)) expect(ManagedRuntimeSettings.safeParse({ contextTokens: tokens }).success).toBe(true);
  });

  it('says what the computer has, in one line', () => {
    expect(hardwareLine({ platform: 'win32', arch: 'x64', ramBytes: 32 * GIB, cpuCores: 16, gpus: [{ vendorId: 0x1002, deviceId: 1, name: 'AMD Radeon RX 7900' }] })).toBe(
      'This computer: 32 GB of memory, 16 processor cores, graphics: AMD Radeon RX 7900.',
    );
    expect(hardwareLine({ platform: 'linux', arch: 'x64', ramBytes: 0, cpuCores: 0, gpus: [] })).toBe('This computer: no graphics card found.');
    expect(hardwareLine({ platform: 'linux', arch: 'x64', ramBytes: 8 * GIB, cpuCores: 4, gpus: [{ vendorId: 0x1234, deviceId: 1 }] })).toContain('a graphics card');
    expect(hardwareLine(null)).toBe('');
  });
});

describe('runner panel: what can be pressed', () => {
  const none = ManagedRuntimeSettings.parse({});
  const both = ManagedRuntimeSettings.parse({ binaryPath: '/opt/llama/llama-server', modelPath: '/models/m.gguf' });

  it('Start needs something to start', () => {
    expect(canStart(none, st('not-set-up'))).toBe(false);
    expect(canStart(ManagedRuntimeSettings.parse({ binaryPath: '/x' }), st('not-set-up'))).toBe(false);
    expect(canStart(both, st('not-set-up'))).toBe(true);
    expect(canStart(none, st('installed'))).toBe(true);
    expect(canStart(both, st('failed', { error: 'x' }))).toBe(true);
    expect(canStart(both, st('stopped'))).toBe(true);
  });

  it('Start is off while it runs, starts or downloads', () => {
    for (const state of ['starting', 'ready', 'downloading'] as const) expect(canStart(both, st(state))).toBe(false);
    expect(isRunning(st('starting'))).toBe(true);
    expect(isRunning(st('ready'))).toBe(true);
    expect(isRunning(st('failed'))).toBe(false);
    expect(isBusy(st('downloading'))).toBe(true);
    expect(isBusy(st('ready'))).toBe(false);
  });

  it('shows the file\'s name, not its whole path', () => {
    expect(fileName('/home/someone/models/qwen3-8b.gguf')).toBe('qwen3-8b.gguf');
    expect(fileName('C:\\Users\\Someone\\llama\\llama-server.exe')).toBe('llama-server.exe');
    expect(fileName('plain')).toBe('plain');
  });
});

describe('runner panel: the page itself', () => {
  const source = readFileSync(join(__dirname, '../../../src/renderer/src/features/runtime/RuntimePanel.tsx'), 'utf8');

  it('carries every test id the end-to-end tests look for', () => {
    for (const id of ['settings-runtime', 'runtime-panel', 'runtime-status', 'runtime-pick-binary', 'runtime-pick-model', 'runtime-context', 'runtime-start', 'runtime-stop', 'runtime-progress', 'runtime-install', 'runtime-download-off-note', 'runtime-error']) {
      expect(source, id).toContain(`data-testid="${id}"`);
    }
  });

  it('gets file paths only from the system dialog in main: there is no box to type a path into', () => {
    expect(source).not.toMatch(/type="text"|<input(?![^>]*type="checkbox")/);
    expect(source).toContain('runtime.pickBinary()');
    expect(source).toContain('runtime.pickModel()');
  });

  it('asks for a download only from the Download button (nothing is fetched without a press)', () => {
    expect(source.match(/runtime\.install\(/g)).toHaveLength(1);
    expect(source).toContain('onInstall(quant)');
    // Not from an effect: the only effect reads status, hardware and the catalogue.
    const effect = source.slice(source.indexOf('useEffect('), source.indexOf('}, []);'));
    expect(effect).not.toContain('install');
    expect(effect).not.toContain('start(');
  });
});
