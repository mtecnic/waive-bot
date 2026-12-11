import type { ModelRole } from './ids';

/**
 * What the app counted about its models, for the owner to see: how often a
 * local model's tool calls had to be repaired, and whether the model behind
 * each role can be reached right now. Counts and names only.
 */
export interface RepairCountRow {
  /** "providerId/modelId". */
  model: string;
  /** Tool calls the model made. */
  calls: number;
  /** Calls found written out in the reply's text and turned into real calls. */
  promotions: number;
  /** Calls whose arguments were not valid JSON until mended. */
  jsonRepairs: number;
  /** Calls whose arguments had the wrong shape until mended. */
  shapeRepairs: number;
  /** ISO 8601: when counting for this model began. */
  since: string;
}

export interface RoleReadiness {
  role: ModelRole;
  model?: string;
  state: 'ready' | 'unreachable' | 'not-set' | 'checking';
  /** Plain words. */
  detail?: string;
  /** ISO 8601. */
  checkedAt?: string;
}
