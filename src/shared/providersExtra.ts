import type { ModelRef, ModelRole } from './ids';
import type { LocalRuntimeKind, ModelInfo } from './models';

/** One line of the self-check table: a live call per configured service. */
export interface SelfCheckRow {
  /** Stable key, e.g. "role:main" or "runner". */
  service: string;
  label: string;
  state: 'pass' | 'fail' | 'skip';
  detail: string;
  fix?: string;
  /** A role with no model of its own: the everyday model does its work. Not a fault, and nothing to set up. */
  inherits?: boolean;
}

export interface RoleReadiness {
  role: ModelRole;
  ref?: ModelRef;
  /** 'main' when the role has no model of its own and falls back to the main one. */
  resolvedFrom: 'role' | 'main' | 'none';
  /** Undefined when it was not checked. */
  reachable?: boolean;
  detail: string;
}

/** Answer of the one-box connection: what the typed address turned out to be. */
export interface IdentifyResult {
  ok: boolean;
  /** What the user typed, trimmed. */
  input: string;
  rootUrl?: string;
  kind?: LocalRuntimeKind;
  models?: ModelInfo[];
  /** Set when the input named a known hosted provider rather than an address. */
  presetId?: string;
  error?: string;
  fix?: string;
}

/** A way to give a local model enough context with one click, where its server allows it. */
export interface ContextFixOffer {
  /** 'ollama-variant': make a copy of the model with a larger context. 'lmstudio-reload': load it again with one. */
  kind: 'ollama-variant' | 'lmstudio-reload';
  /** The button's words. */
  label: string;
  targetContext: number;
  /** What it does and what it costs (memory, a short wait), in plain words. */
  note: string;
}

export interface ContextFixResult {
  ok: boolean;
  /** The model to chat with from now on, when the fix made a new one. */
  newModel?: ModelRef;
  message: string;
}
