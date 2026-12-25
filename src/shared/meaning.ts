import { z } from 'zod';
import { ModelRef } from './ids';
import type { ProviderLocation } from './settings';

/**
 * "Find by meaning" (docs/ARCHITECTURE.md, section 28): what the Memory page is told about it. The choice itself is
 * `roles.memory` in the settings; everything here is shown and decides nothing.
 */

/**
 * The most lines of memory that are searched by meaning, all bots together. Every search compares with each line it
 * may see, one after the other; the limit keeps that short (test/unit/memoryMeaning/timing.test.ts). Word search
 * has no such limit.
 */
export const MAX_MEANING_LINES = 20_000;

/** Why finding by meaning does not work right now. The page has one sentence for each; nothing the service wrote is passed on. */
export const MeaningTrouble = z.enum([
  /** The service of the chosen model was removed or switched off, or has no way to do this. */
  'no-service',
  /** No key is saved for it, or it does not accept the one that is. */
  'key',
  /** The service answers and does not have the model (any more). */
  'no-model',
  'unreachable',
  /** The answer took longer than a search may wait. */
  'slow',
  /** It answered, and would not do it. */
  'refused',
  /** What it sent back is not what its interface describes. */
  'bad-answer',
  /** A limit under "Limits" in Settings is used up. */
  'budget',
  /** The owner paused all bots. */
  'paused',
]);
export type MeaningTrouble = z.infer<typeof MeaningTrouble>;

const Lines = z.number().int().min(0).max(100_000_000);

export const MeaningStatus = z
  .object({
    /** The chosen model, or null while finding by meaning is off. */
    model: ModelRef.nullable(),
    /** The files were looked at since the model was chosen or the app started. Until then the figures are 0 and say nothing. */
    looked: z.boolean(),
    /** Lines of memory that are to be found by meaning, at most MAX_MEANING_LINES. */
    lines: Lines,
    /** How many of these are ready. */
    ready: Lines,
    /** Lines beyond the maximum: found by their words only. */
    leftOut: Lines,
    /** Lines the service would not take: found by their words only. */
    skipped: Lines,
    trouble: MeaningTrouble.nullable(),
  })
  .strict();
export type MeaningStatus = z.infer<typeof MeaningStatus>;

export const MEANING_OFF: MeaningStatus = { model: null, looked: false, lines: 0, ready: 0, leftOut: 0, skipped: 0, trouble: null };

/** One model the owner can pick. */
export interface MeaningModel {
  ref: ModelRef;
  /** The model's name at its service. */
  name: string;
  /** The service, as the owner named it. */
  service: string;
  /** Where the lines of memory would go. A model an Ollama on this computer only passes on is 'online'. */
  where: ProviderLocation;
  /** The host they would go to. */
  host: string;
  /** The service, an Ollama, does not run this model itself: it hands everything on to `host`. */
  passedOn?: true;
}

export interface MeaningModels {
  models: MeaningModel[];
  /** Services that could have such a model and did not say what they have, by name. */
  silent: string[];
  /** An Ollama on this computer is connected and answers: the one-click download can be offered. */
  ollamaHere: boolean;
}
