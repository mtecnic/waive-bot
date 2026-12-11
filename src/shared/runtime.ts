import { z } from 'zod';

/**
 * Contract for the model runner the app manages itself (a llama.cpp server
 * process). Starting it, watching its health and choosing its context size
 * are built and tested here against a stand-in program; downloading the real
 * runner and real models is an interface whose artefacts cannot be checked
 * from a test, and the page says so.
 */
export const RuntimeBackend = z.enum(['auto', 'cpu', 'cuda', 'vulkan']);
export type RuntimeBackend = z.infer<typeof RuntimeBackend>;

export const ManagedRuntimeSettings = z.object({
  enabled: z.boolean().default(false),
  /** A runner the owner already has, chosen in the system's own dialog. Unset means the one the app installed. */
  binaryPath: z.string().min(1).max(4096).optional(),
  /** A model file the owner already has. Unset means the catalogue model below. */
  modelPath: z.string().min(1).max(4096).optional(),
  catalogueModelId: z.string().min(1).max(128).optional(),
  quant: z.string().min(1).max(32).optional(),
  /** The whole window the runner is started with; with more than one slot each conversation gets a share of it. */
  contextTokens: z.number().int().min(4096).max(262_144).default(16_384),
  /** Conversations served at once. */
  parallel: z.number().int().min(1).max(8).default(1),
  backend: RuntimeBackend.default('auto'),
  /** Start the runner when the app starts. */
  autoStart: z.boolean().default(false),
});
export type ManagedRuntimeSettings = z.infer<typeof ManagedRuntimeSettings>;

export interface ManagedRuntimeStatus {
  state: 'not-set-up' | 'downloading' | 'installed' | 'starting' | 'ready' | 'failed' | 'stopped';
  progress?: { what: 'runner' | 'model'; receivedBytes: number; totalBytes?: number };
  /** Loopback port the runner listens on while it runs. */
  port?: number;
  /** The window the runner really loaded, as it reported. */
  loadedContext?: number;
  /** What one conversation can use: the loaded window divided over the slots. */
  perSlotContext?: number;
  model?: string;
  /** Plain-language reason when state is 'failed'. */
  error?: string;
  /** Times the runner was started again after stopping unexpectedly. */
  restarts: number;
}

export interface HardwareInfo {
  platform: string;
  arch: string;
  ramBytes: number;
  cpuCores: number;
  gpus: { vendorId: number; deviceId: number; name?: string }[];
}

export const RuntimeInstallReq = z.object({
  modelId: z.string().min(1).max(128),
  quant: z.string().min(1).max(32),
});
export type RuntimeInstallReq = z.infer<typeof RuntimeInstallReq>;

/** One model the app can offer to fetch, as the page shows it. */
export interface RuntimeCatalogueEntry {
  id: string;
  label: string;
  /** Plain words: what it is good for and what it needs. */
  note: string;
  quants: { quant: string; bytes: number; minRamBytes: number }[];
  /** The context window the model was trained for. */
  trainedContext: number;
  /** The quant chosen for this computer, when one fits. */
  recommendedQuant?: string;
}

export interface RuntimeCatalogue {
  /** The day the list was last revised, ISO date. Shown, so nobody takes it for a live listing. */
  date: string;
  models: RuntimeCatalogueEntry[];
  /** Hosts the runner and the models are fetched from. */
  downloadHosts: string[];
}

/** The provider entry main keeps for the managed runner while it runs. Never editable by the page into anything but loopback. */
export const MANAGED_PROVIDER_ID = 'managed-llama';

/** Where the runner and the catalogue's models are fetched from. Listed under "Where waivebot connects". */
export const RUNTIME_DOWNLOAD_HOSTS: readonly string[] = ['github.com', 'objects.githubusercontent.com', 'huggingface.co'];

export function runtimeNotSetUp(): ManagedRuntimeStatus {
  return { state: 'not-set-up', restarts: 0 };
}

/**
 * What a chat is told when its model is the built-in runner's and the runner
 * is not running. One fixed sentence, shared so that the page can recognise
 * it and put a "Start" button beside it.
 */
export const RUNNER_NOT_RUNNING = 'The built-in model runner is not running, so this model cannot answer. Open Settings, find "Built-in model runner" and press Start. Or pick another model.';
