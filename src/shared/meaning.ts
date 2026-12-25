import { z } from 'zod';
import { ModelRef } from './ids';
import { providerLocation, splitModelRef } from './settings';
import type { ProviderConfig, ProviderLocation, Settings } from './settings';

/**
 * "Find by meaning" (docs/ARCHITECTURE.md, section 28): what the Memory page is told about it. The choice itself is
 * `roles.memory` in the settings. Below that: which services can do it, and when a save of the settings ends the choice.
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
  /** What a model made of the lines cannot be saved on this computer right now: another program holds the file, or there is no room. */
  'not-saved',
  /** It cannot be saved on this computer at all, and the service on the internet was sent all of the memory once today. */
  'once-a-day',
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
    /** False while what the model made of the lines is only held until the app is closed. */
    saved: z.boolean(),
    trouble: MeaningTrouble.nullable(),
    /** Only while it is off: it was switched off because this service, an Ollama, now passes the chosen model on to the internet. */
    passedOnBy: z.string().min(1).max(200).nullable(),
  })
  .strict();
export type MeaningStatus = z.infer<typeof MeaningStatus>;

export const MEANING_OFF: MeaningStatus = { model: null, looked: false, lines: 0, ready: 0, leftOut: 0, skipped: 0, saved: true, trouble: null, passedOnBy: null };

/** One model the owner can pick. */
export interface MeaningModel {
  ref: ModelRef;
  /** The model's name at its service. */
  name: string;
  /** The service, as the owner named it. */
  service: string;
  /** Where the lines of memory would go. A model an Ollama on this computer only passes on is 'online'. */
  where: ProviderLocation;
  /** The host they would go to. Empty when a service that passes them on does not give a full address. */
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

export type EmbedFormat = 'ollama' | 'openai';

/** Which of the two wire formats (providers/embeddings.ts) a service speaks, or null when it has neither (or the app reaches it in a way that has neither). */
export function embedFormat(provider: Pick<ProviderConfig, 'adapter' | 'preset' | 'managed' | 'signIn'>): EmbedFormat | null {
  // The built-in runner is started for one chat model, and a sign-in is good for chat alone.
  if (provider.managed === true || provider.signIn !== undefined) return null;
  if (provider.adapter === 'ollama-chat' || provider.preset === 'ollama') return 'ollama';
  if (provider.adapter === 'openai-chat' || provider.adapter === 'openai-responses') return 'openai';
  return null;
}

/** Where the memory goes with this provider, as one text to compare. Its key, label, timeouts and whether it is switched on are no part of it. */
function destination(provider: ProviderConfig): string {
  const { protocol, host, pathname, search } = new URL(provider.baseUrl);
  const path = pathname.replace(/\/+$/, '');
  // A bare address and the same one with /v1 are asked at the same place. Any other difference counts.
  return JSON.stringify([`${protocol}//${host}${path === '' ? '/v1' : path}${search}`, embedFormat(provider), providerLocation(provider)]);
}

export interface MeaningEnded {
  /** The service that was chosen, as the owner named it. */
  service: string;
  /** 'passed-on': an Ollama hands the model on to a service on the internet by now. The settings do not show that; the agent host finds it (`MeaningStatus.passedOnBy`). */
  why: 'moved' | 'removed' | 'passed-on';
}

/** What became of the service that was chosen in `before`: null when the memory would still go where it went, or when none was chosen. */
export function meaningEnded(before: Settings, after: Settings): MeaningEnded | null {
  if (before.roles.memory === undefined) return null;
  const { providerId } = splitModelRef(before.roles.memory);
  const was = before.providers.find((provider) => provider.id === providerId);
  const is = after.providers.find((provider) => provider.id === providerId);
  if (was === undefined && is === undefined) return null;
  if (was !== undefined && is !== undefined && destination(was) === destination(is)) return null;
  return { service: (was ?? is)?.label ?? providerId, why: is === undefined ? 'removed' : 'moved' };
}

/**
 * The owner said yes to one service at one address. This is what a save of the settings may leave of that yes: when
 * the memory would go somewhere else from now on, or the service is gone (another may come under its id), finding
 * by meaning is off. A model that is chosen in the very same save is a new yes, and stands.
 *
 * Applied by the main process to every save (main/settingsStore.ts), so that no page has to think of it.
 */
export function keepMeaningWhereChosen(before: Settings, wanted: Settings): Settings {
  const chosen = wanted.roles.memory;
  if (chosen === undefined || chosen !== before.roles.memory || meaningEnded(before, wanted) === null) return wanted;
  const { memory: _ended, ...roles } = wanted.roles;
  return { ...wanted, roles };
}
