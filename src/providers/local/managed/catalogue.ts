import type { HardwareInfo, RuntimeBackend, RuntimeCatalogueEntry } from '../../../shared/runtime';

/**
 * What the app knows about the managed runner's builds, the models it could
 * fetch, and the model families it has dated facts about (D5, S1). A dated
 * table, not a live listing; the page shows the date.
 *
 * No download entry is shipped. A download is only safe when the archive's
 * SHA-256 is pinned here, and no real artefact could be fetched and hashed
 * from the environment this was built in. So `runtimeBuilds()` and
 * `modelCatalogue()` are empty, the page says that automatic download is not
 * switched on, and the owner points the app at a runner and a model file
 * they already have. The install path itself is built and tested against a
 * stand-in download server with a catalogue supplied by the test.
 */
export const RUNTIME_CATALOGUE_DATE = '2026-12-05';

export type ConcreteBackend = Exclude<RuntimeBackend, 'auto'>;

export interface RuntimeBuild {
  platform: NodeJS.Platform;
  arch: string;
  backend: ConcreteBackend;
  version: string;
  /** Path under the download base. */
  path: string;
  /** SHA-256 of the archive, hex. An archive whose hash differs is deleted, never unpacked. */
  sha256: string;
  bytes: number;
  /** The server program inside the archive. */
  binary: string;
}

export interface ModelCatalogueEntry extends RuntimeCatalogueEntry {
  files: { quant: string; path: string; sha256: string; bytes: number }[];
}

export function runtimeBuilds(): readonly RuntimeBuild[] {
  return [];
}

export function modelCatalogue(): readonly ModelCatalogueEntry[] {
  return [];
}

/** PCI vendor ids of the graphics cards a build exists for. */
const NVIDIA = 0x10de;
const AMD = 0x1002;
const INTEL = 0x8086;

/**
 * The build to use on this computer when the owner left the choice to the
 * app. An NVIDIA card gets the CUDA build. An AMD or Intel card gets the
 * Vulkan build (D9): neither has a CUDA, and Vulkan is the one graphics
 * build of llama.cpp that runs on both. No card, or one the table does not
 * know, gets the plain processor build, which always works.
 *
 * macOS gets the plain build: llama.cpp's macOS builds use Metal by
 * themselves and there is neither a CUDA nor a Vulkan build for it. CUDA is
 * only chosen on x64, where the published CUDA builds exist.
 *
 * Not built: the Ryzen AI NPU path (AMD's Lemonade server). A Ryzen AI
 * machine is treated as what its graphics adapter says, an AMD card, and
 * gets Vulkan; the NPU is not used.
 *
 * Pure: the same hardware always gives the same answer. Never run on real
 * graphics hardware from this build environment.
 */
export function chooseBackend(hw: HardwareInfo, platform: NodeJS.Platform, arch: string): ConcreteBackend {
  if (platform === 'darwin') return 'cpu';
  const vendors = new Set(hw.gpus.map((gpu) => gpu.vendorId));
  if (vendors.has(NVIDIA) && arch === 'x64') return 'cuda';
  if (vendors.has(NVIDIA) || vendors.has(AMD) || vendors.has(INTEL)) return 'vulkan';
  return 'cpu';
}

/**
 * The largest quant of a model whose stated memory need fits this computer,
 * or undefined when none does or the memory is not known. "Largest" is by
 * file size: a bigger file of the same model is the less compressed one.
 * A model that does not fit is never offered as if it did.
 */
export function chooseQuant(entry: Pick<RuntimeCatalogueEntry, 'quants'>, hw: HardwareInfo): string | undefined {
  if (!(hw.ramBytes > 0)) return undefined;
  let best: { quant: string; bytes: number } | undefined;
  for (const candidate of entry.quants) {
    if (candidate.minRamBytes > hw.ramBytes) continue;
    if (best === undefined || candidate.bytes > best.bytes) best = candidate;
  }
  return best?.quant;
}

/** The build for one computer and backend, when the catalogue holds one. */
export function findBuild(builds: readonly RuntimeBuild[], platform: NodeJS.Platform, arch: string, backend: ConcreteBackend): RuntimeBuild | undefined {
  const here = builds.filter((build) => build.platform === platform && build.arch === arch);
  // A graphics build that the catalogue lacks falls back to the plain one, which runs everywhere.
  return here.find((build) => build.backend === backend) ?? here.find((build) => build.backend === 'cpu');
}

// ---------------------------------------------------------------------------
// Model families
// ---------------------------------------------------------------------------

export interface Sampling {
  temperature?: number;
  topP?: number;
  topK?: number;
}

export interface ModelFamily {
  /** Catalogue id. A model whose id is exactly this is this family. */
  id: string;
  label: string;
  /** The day this row's facts were read from the family's makers. */
  checked: string;
  /**
   * Matched against the model's own name with any folder, organisation or
   * registry prefix removed, lower-cased, and only from its first character.
   * The first matching row wins, so specific rows come first.
   */
  pattern: RegExp;
  /** Whether the family reasons before it answers, and whether that can be switched off. */
  thinks: 'switchable' | 'always' | 'never';
  /** Its chat template opens the thinking block in the prompt, so a reply starts inside it with no opening tag. */
  promptOpensThinking: boolean;
  /**
   * How a tool call looks when the server hands it over as text instead of
   * as a call: `tool-call-tags` is `<tool_call>{json}</tool_call>`,
   * `harmony` is gpt-oss's channel format, `none` means the family was not
   * trained on a format and a call in text is not expected.
   */
  toolCallText: 'tool-call-tags' | 'harmony' | 'none';
  /** What the makers recommend, with thinking on and with it off. Absent when they recommend nothing. */
  sampling?: { thinking: Sampling; off: Sampling };
}

/** Carried over from the earlier project, where these rows were in use. */
const CARRIED = '2026-09-07';

// Qwen's own recommendation. With the common default (temperature 0.8 to
// 1.0, no top-k) a thinking Qwen repeats itself and loops on tool calls.
const QWEN: { thinking: Sampling; off: Sampling } = {
  thinking: { temperature: 0.6, topP: 0.95, topK: 20 },
  off: { temperature: 0.7, topP: 0.8, topK: 20 },
};
const GPT_OSS: Sampling = { temperature: 1.0, topP: 1.0 };

/**
 * Dated facts per model family (P-338). Data, not a rule of the app: a
 * sampling value the owner or a request sets wins over these.
 *
 * Order matters, most specific first:
 * - Qwen 3.8 before Qwen 3, and never Qwen3 "8B" however it is written
 *   (`qwen3-8b`, `qwen3:8b`): a digit or a `b` after the 8 is a size.
 * - Builds that only think (`-thinking`, DeepSeek-R1 and its distils, QwQ)
 *   before the family they were made from.
 * - Qwen3 builds that never think (`-instruct`, `coder`) have no
 *   thinking preset and get the non-thinking one.
 */
const FAMILIES: readonly ModelFamily[] = [
  {
    id: 'qwen3.8',
    label: 'Qwen 3.8',
    checked: CARRIED,
    pattern: /^qwen[-_]?3[._]8(?![\db])/,
    thinks: 'switchable',
    promptOpensThinking: false,
    toolCallText: 'tool-call-tags',
    sampling: QWEN,
  },
  {
    id: 'deepseek-r1',
    label: 'DeepSeek R1',
    checked: CARRIED,
    pattern: /^deepseek[-_.]?r1(?![a-z0-9])/,
    thinks: 'always',
    promptOpensThinking: true,
    toolCallText: 'none',
  },
  {
    id: 'qwq',
    label: 'QwQ',
    checked: CARRIED,
    pattern: /^qwq(?![a-z0-9])/,
    thinks: 'always',
    promptOpensThinking: true,
    toolCallText: 'tool-call-tags',
  },
  {
    id: 'qwen3-thinking',
    label: 'Qwen 3 (thinking only)',
    checked: CARRIED,
    pattern: /^qwen[-_]?3(?![.\d])[a-z0-9._:-]*thinking/,
    thinks: 'always',
    promptOpensThinking: true,
    toolCallText: 'tool-call-tags',
    sampling: { thinking: QWEN.thinking, off: QWEN.thinking },
  },
  {
    id: 'qwen3-instruct',
    label: 'Qwen 3 (no thinking)',
    checked: CARRIED,
    pattern: /^qwen[-_]?3(?![.\d])[a-z0-9._:-]*(instruct|coder)/,
    thinks: 'never',
    promptOpensThinking: false,
    toolCallText: 'tool-call-tags',
    sampling: { thinking: QWEN.off, off: QWEN.off },
  },
  {
    id: 'qwen3',
    label: 'Qwen 3',
    checked: CARRIED,
    pattern: /^qwen[-_]?3(?![.\d])/,
    thinks: 'switchable',
    promptOpensThinking: false,
    toolCallText: 'tool-call-tags',
    sampling: QWEN,
  },
  {
    id: 'gpt-oss',
    label: 'gpt-oss',
    checked: CARRIED,
    pattern: /^gpt-oss(?![a-z0-9])/,
    thinks: 'always',
    promptOpensThinking: false,
    toolCallText: 'harmony',
    sampling: { thinking: GPT_OSS, off: GPT_OSS },
  },
];

/**
 * The part of a model id that is the model's own name: without a registry
 * or organisation prefix (`hf.co/someone/Qwen3-8B-GGUF:Q4_K_M`,
 * `Qwen/Qwen3-8B`) and without a folder (`/models/qwen3-8b.gguf`,
 * `C:\models\qwen3-8b.gguf`), lower-cased.
 */
function ownName(modelId: string): string {
  const cut = Math.max(modelId.lastIndexOf('/'), modelId.lastIndexOf('\\'));
  return modelId.slice(cut + 1).trim().toLowerCase();
}

/**
 * The catalogue's row for a model: by exact catalogue id, or by a pattern
 * anchored at the start of the model's own name. An unknown model gets
 * `undefined`, never a guess from a word found somewhere in its name
 * (X-22: `my-qwen3-finetune`, `notqwen3`, `small` or `7b` name no family).
 *
 * The earlier projects matched anywhere in the name, which is how a model
 * called after another one inherited its settings.
 */
export function familyFor(modelId: string): ModelFamily | undefined {
  const exact = FAMILIES.find((family) => family.id === modelId);
  if (exact !== undefined) return exact;
  const name = ownName(modelId);
  if (name === '') return undefined;
  return FAMILIES.find((family) => family.pattern.test(name));
}

/** Every family, for a page that lists them. */
export function modelFamilies(): readonly ModelFamily[] {
  return FAMILIES;
}

/**
 * The sampling a family's makers recommend for this model, for a turn with
 * thinking on or off. Undefined for an unknown model or a family with no
 * recommendation: the server's own default then applies.
 */
export function familySampling(modelId: string, thinking: boolean): Sampling | undefined {
  const family = familyFor(modelId);
  if (family?.sampling === undefined) return undefined;
  // A family that cannot stop thinking thinks whatever was asked for, and one that never thinks does not.
  const really = family.thinks === 'always' ? true : family.thinks === 'never' ? false : thinking;
  const chosen = really ? family.sampling.thinking : family.sampling.off;
  return { ...chosen };
}
