import { describe, expect, it } from 'vitest';
import { samplingFor } from '../../../src/providers/catalog';
import { RUNTIME_CATALOGUE_DATE, chooseBackend, chooseQuant, familyFor, familySampling, findBuild, modelCatalogue, modelFamilies, runtimeBuilds } from '../../../src/providers/local/managed/catalogue';
import type { RuntimeBuild } from '../../../src/providers/local/managed/catalogue';
import type { HardwareInfo } from '../../../src/shared/runtime';

const GIB = 1024 ** 3;
const hw = (gpus: HardwareInfo['gpus'], ramBytes = 32 * GIB): HardwareInfo => ({ platform: 'win32', arch: 'x64', ramBytes, cpuCores: 8, gpus });
const NVIDIA = { vendorId: 0x10de, deviceId: 0x2684 };
const AMD = { vendorId: 0x1002, deviceId: 0x744c };
const INTEL = { vendorId: 0x8086, deviceId: 0x56a0 };
const UNKNOWN = { vendorId: 0x1234, deviceId: 1 };

describe('the shipped catalogue offers no download', () => {
  it('holds no build and no model: no artefact hash could be pinned, so nothing is offered', () => {
    expect(runtimeBuilds()).toEqual([]);
    expect(modelCatalogue()).toEqual([]);
    expect(RUNTIME_CATALOGUE_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('which build of the runner (D9)', () => {
  it.each([
    ['no graphics card', [], 'win32', 'x64', 'cpu'],
    ['an NVIDIA card', [NVIDIA], 'win32', 'x64', 'cuda'],
    ['an NVIDIA card on Linux', [NVIDIA], 'linux', 'x64', 'cuda'],
    ['an AMD card', [AMD], 'win32', 'x64', 'vulkan'],
    ['an AMD card on Linux', [AMD], 'linux', 'x64', 'vulkan'],
    ['an Intel card', [INTEL], 'win32', 'x64', 'vulkan'],
    ['Intel graphics beside an NVIDIA card (a laptop)', [INTEL, NVIDIA], 'win32', 'x64', 'cuda'],
    ['AMD graphics beside an NVIDIA card', [AMD, NVIDIA], 'win32', 'x64', 'cuda'],
    ['an NVIDIA card on an ARM computer, where there is no CUDA build', [NVIDIA], 'linux', 'arm64', 'vulkan'],
    ['a card the table does not know', [UNKNOWN], 'win32', 'x64', 'cpu'],
    ['a Mac, whose builds use the graphics chip by themselves', [{ vendorId: 0x106b, deviceId: 0 }], 'darwin', 'arm64', 'cpu'],
    ['a Mac with an AMD card', [AMD], 'darwin', 'x64', 'cpu'],
  ] as const)('%s', (_name, gpus, platform, arch, expected) => {
    expect(chooseBackend(hw([...gpus]), platform, arch)).toBe(expected);
  });

  it('is pure: the same hardware gives the same answer and the input is not changed', () => {
    const input = hw([AMD]);
    const copy = JSON.stringify(input);
    expect(chooseBackend(input, 'win32', 'x64')).toBe(chooseBackend(input, 'win32', 'x64'));
    expect(JSON.stringify(input)).toBe(copy);
  });

  it('a graphics build the catalogue lacks falls back to the plain one for the same computer, never to another computer\'s', () => {
    const build = (platform: NodeJS.Platform, arch: string, backend: RuntimeBuild['backend']): RuntimeBuild => ({ platform, arch, backend, version: 'b1', path: `${platform}-${arch}-${backend}.zip`, sha256: 'a'.repeat(64), bytes: 1, binary: 'llama-server' });
    const builds = [build('win32', 'x64', 'cpu'), build('win32', 'x64', 'cuda'), build('linux', 'x64', 'vulkan')];
    expect(findBuild(builds, 'win32', 'x64', 'cuda')?.backend).toBe('cuda');
    expect(findBuild(builds, 'win32', 'x64', 'vulkan')?.backend).toBe('cpu');
    expect(findBuild(builds, 'linux', 'x64', 'cuda')).toBeUndefined();
    expect(findBuild(builds, 'darwin', 'arm64', 'cpu')).toBeUndefined();
  });
});

describe('which size of a model', () => {
  const entry = {
    quants: [
      { quant: 'q8_0', bytes: 9 * GIB, minRamBytes: 16 * GIB },
      { quant: 'q4_k_m', bytes: 5 * GIB, minRamBytes: 8 * GIB },
      { quant: 'q6_k', bytes: 7 * GIB, minRamBytes: 12 * GIB },
    ],
  };
  it.each([
    [64, 'q8_0'],
    [16, 'q8_0'],
    [15, 'q6_k'],
    [12, 'q6_k'],
    [8, 'q4_k_m'],
    [7.9, undefined],
    [0, undefined],
  ])('%d GiB of memory: %s', (ram, expected) => {
    expect(chooseQuant(entry, hw([], ram * GIB))).toBe(expected);
  });

  it('nothing for a model with no sizes', () => {
    expect(chooseQuant({ quants: [] }, hw([], 64 * GIB))).toBeUndefined();
  });
});

describe('P-338: sampling comes from the dated family table', () => {
  it('Qwen with thinking: temperature 0.6, top-p 0.95, top-k 20', () => {
    for (const id of ['qwen3:8b', 'qwen3-14b-q4_k_m.gguf', 'Qwen/Qwen3-32B', 'hf.co/someone/Qwen3-8B-GGUF:Q4_K_M', '/models/qwen3-8b.gguf', 'C:\\models\\Qwen3-8B.gguf', 'qwen3', 'qwen3.8-27b', 'qwen3_8', 'Qwen3.8-Flash-Next']) {
      expect(samplingFor('llamacpp', id), id).toEqual({ temperature: 0.6, topP: 0.95, topK: 20 });
    }
  });

  it('Qwen with thinking off, and the builds that never think: 0.7, 0.8, 20', () => {
    expect(familySampling('qwen3:8b', false)).toEqual({ temperature: 0.7, topP: 0.8, topK: 20 });
    expect(samplingFor('ollama', 'qwen3-coder:30b')).toEqual({ temperature: 0.7, topP: 0.8, topK: 20 });
    expect(samplingFor('vllm', 'Qwen/Qwen3-4B-Instruct-2507')).toEqual({ temperature: 0.7, topP: 0.8, topK: 20 });
  });

  it('the values follow the thinking value of the request they are sent with', () => {
    expect(samplingFor('llamacpp', 'qwen3:8b', 'off')).toEqual({ temperature: 0.7, topP: 0.8, topK: 20 });
    expect(samplingFor('llamacpp', 'qwen3:8b', 'on')).toEqual({ temperature: 0.6, topP: 0.95, topK: 20 });
    // Nothing said about thinking: the model decides, which for this family means it thinks.
    expect(samplingFor('llamacpp', 'qwen3:8b')).toEqual({ temperature: 0.6, topP: 0.95, topK: 20 });
    // A build that never thinks has one set of values whatever is asked.
    expect(samplingFor('ollama', 'qwen3-coder:30b', 'on')).toEqual({ temperature: 0.7, topP: 0.8, topK: 20 });
    // A family that cannot stop thinking keeps its thinking values when thinking is asked off.
    for (const family of modelFamilies().filter((entry) => entry.thinks === 'always' && entry.sampling !== undefined)) {
      expect(familySampling(family.id, false), family.id).toEqual(family.sampling?.thinking);
    }
  });

  it('gpt-oss has one recommendation', () => {
    expect(samplingFor('lmstudio', 'openai/gpt-oss-20b')).toEqual({ temperature: 1.0, topP: 1.0 });
    expect(familySampling('gpt-oss:120b', false)).toEqual({ temperature: 1.0, topP: 1.0 });
  });

  it('a family with no recommendation gets none', () => {
    expect(samplingFor('ollama', 'deepseek-r1:14b')).toBeUndefined();
    expect(samplingFor('ollama', 'qwq:32b')).toBeUndefined();
  });

  it('Qwen 3.8 is its own row and Qwen3 "8B" is not it, however it is written', () => {
    for (const id of ['qwen3.8-27b', 'qwen3_8', 'qwen-3.8:27b']) expect(familyFor(id)?.id, id).toBe('qwen3.8');
    for (const id of ['qwen3-8b', 'qwen3:8b', 'qwen3_8b']) expect(familyFor(id)?.id, id).toBe('qwen3');
  });

  it('the most specific row wins', () => {
    expect(familyFor('qwen3-30b-a3b-thinking-2507')?.id).toBe('qwen3-thinking');
    expect(familyFor('qwen3-coder')?.id).toBe('qwen3-instruct');
    expect(familyFor('deepseek-r1-distill-qwen-14b')?.id).toBe('deepseek-r1');
  });

  it('an exact catalogue id is a lookup too', () => {
    for (const family of modelFamilies()) expect(familyFor(family.id)?.id).toBe(family.id);
  });

  it('X-22: an unknown model gets nothing, and a family name somewhere inside a name is not a match', () => {
    for (const id of [
      'my-qwen3-finetune',
      'notqwen3',
      'llama3.2:3b',
      'mistral-small',
      'phi-4-mini',
      'some-7b-model',
      'qwen2.5:7b',
      'qwen3.5:9b',
      'qwen30',
      'best-gpt-oss-clone',
      'gpt-ossified',
      'not-deepseek-r1',
      'qwqx',
      'thinking',
      '',
      '/',
      'constructor',
    ]) {
      expect(familyFor(id), id).toBeUndefined();
      expect(samplingFor('llamacpp', id), id).toBeUndefined();
    }
  });

  it('nothing is recommended to a hosted service, an unknown preset or no preset', () => {
    for (const preset of ['openai', 'anthropic', 'google', 'openrouter', 'bedrock', 'made-up', 'constructor', undefined]) {
      expect(samplingFor(preset, 'qwen3:8b'), String(preset)).toBeUndefined();
    }
    for (const preset of ['ollama', 'ollama-direct', 'lmstudio', 'llamacpp', 'vllm', 'custom']) {
      expect(samplingFor(preset, 'qwen3:8b'), preset).toBeDefined();
    }
  });

  it('hands out a copy: a caller that changes its answer does not change the table', () => {
    const first = samplingFor('ollama', 'qwen3:8b');
    if (first !== undefined) first.temperature = 2;
    expect(samplingFor('ollama', 'qwen3:8b')?.temperature).toBe(0.6);
  });

  it('every row is dated and says whether the family thinks and how it writes a tool call as text', () => {
    for (const family of modelFamilies()) {
      expect(family.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(['switchable', 'always', 'never']).toContain(family.thinks);
      expect(['tool-call-tags', 'harmony', 'none']).toContain(family.toolCallText);
      // Anchored: a pattern that could match in the middle of a name would be a guess.
      expect(family.pattern.source.startsWith('^')).toBe(true);
    }
    expect(familyFor('deepseek-r1:8b')).toMatchObject({ thinks: 'always', promptOpensThinking: true });
    expect(familyFor('qwen3:8b')).toMatchObject({ thinks: 'switchable', promptOpensThinking: false, toolCallText: 'tool-call-tags' });
    expect(familyFor('gpt-oss:20b')).toMatchObject({ thinks: 'always', toolCallText: 'harmony' });
  });
});
