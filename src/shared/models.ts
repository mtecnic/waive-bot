export interface ModelInfo {
  /** Model id as the endpoint expects it in requests. */
  id: string;
  /** Context window in tokens when the endpoint reports it. */
  contextLength?: number;
  /** For local runtimes: whether the model is loaded in memory right now. */
  loaded?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
}

export type LocalRuntimeKind = 'ollama' | 'lmstudio' | 'llamacpp' | 'openai-compatible';

/**
 * How the loaded context length was established. 'models-endpoint' is a value
 * read from the OpenAI-style model list (vLLM's max_model_len and similar).
 */
export type ContextSource =
  | 'ollama-ps'
  | 'lmstudio-loaded-instance'
  | 'llamacpp-props'
  | 'models-endpoint'
  | 'unknown';

export type RuntimeLocation = 'this-pc' | 'network';

export interface DetectedRuntime {
  kind: LocalRuntimeKind;
  /** Root URL that answered the probe, e.g. http://127.0.0.1:11434 */
  rootUrl: string;
  /** Base URL to use with the openai-chat adapter, e.g. http://127.0.0.1:11434/v1 */
  openaiBaseUrl: string;
  /** Host part of rootUrl without the port, e.g. 127.0.0.1 or 192.168.1.20 */
  host: string;
  /** 'this-pc' for loopback; 'network' for another machine on the local network. */
  location: RuntimeLocation;
  /** Time the server took to answer the probe, when measured. */
  latencyMs?: number;
  models: ModelInfo[];
  /** Smallest real loaded context among loaded models; undefined when it cannot be read. */
  loadedContext?: number;
  contextSource: ContextSource;
  /** Human-readable problems, each with the fix for this runtime. */
  warnings: string[];
}

/** Progress of a network scan: open ports are found first ('tcp'), then asked what they are ('probe'). */
export interface ScanProgress {
  phase: 'tcp' | 'probe' | 'done';
  done: number;
  total: number;
  found: number;
  /** The local networks being looked at, as /24 blocks (e.g. "192.168.1.0/24"). Empty when only this PC is checked. */
  subnets?: string[];
}

/**
 * Where a running model check is, for the page to say while it waits.
 * 'waiting': the question was sent. 'loading': nothing has come back for a while, which on a model server that
 * was just started usually means the model is still being loaded into memory. 'answering': the first words
 * arrived and the speed is being measured. 'tools': the second question, about tool use, is out.
 */
export interface HealthProgress {
  phase: 'waiting' | 'loading' | 'answering' | 'tools';
  /** The longest the check will wait for the model to start answering, in milliseconds. */
  maxWaitMs: number;
}

export interface HealthProblem {
  /** Stable id for tests and for choosing a fix button; never shown on its own. */
  code: string;
  /** Plain-language description. */
  message: string;
  /** What the user can do about it. */
  fix?: string;
}

export interface HealthReport {
  /** True when the model answered and nothing in `problems` blocks normal use. */
  ok: boolean;
  reachable: boolean;
  /** Time to the first streamed token. */
  ttftMs?: number;
  tokensPerSecond?: number;
  speed?: 'fast' | 'usable' | 'slow';
  contextLength?: number;
  /** Whether contextLength meets MIN_AGENT_CONTEXT; undefined when the length is unknown. */
  contextOk?: boolean;
  toolCalls?: 'yes' | 'no' | 'unknown';
  problems: HealthProblem[];
}

export interface SystemInfo {
  platform: string;
  arch: string;
  totalMemoryGb: number;
  cpuModel: string;
  gpuNames: string[];
}
