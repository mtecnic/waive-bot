import { z } from 'zod';

/**
 * Identifier alphabet shared by provider ids, bot ids and vault keys:
 * lowercase letters, digits and hyphens. It contains no path separator, dot
 * or colon, so an id is always safe as a file name and can never collide with
 * a namespaced vault key (those contain a colon).
 */
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** "providerId/modelId". The model id may itself contain slashes. */
export const ModelRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}\/.+$/);
export type ModelRef = z.infer<typeof ModelRef>;

export const ModelRole = z.enum(['main', 'planner', 'fast', 'vision']);
export type ModelRole = z.infer<typeof ModelRole>;

/**
 * What each role is called, everywhere it is named to the owner: the role
 * chooser in Settings, the "does everything work?" table, and the hints that
 * say which model is used when a role has none of its own. One table, so the
 * same model is never an "everyday model" in one place and a "main model" in
 * the next.
 */
export const ROLE_LABELS: Readonly<Record<ModelRole, string>> = {
  main: 'Everyday model',
  planner: 'Planning model',
  fast: 'Quick-job model',
  vision: 'Picture model',
};
/** How the model of the 'main' role is referred to inside a sentence. */
export const MAIN_MODEL_WORDS = 'the everyday model';

/** Names a bot. Same alphabet as provider ids. */
export const BotId = z.string().regex(ID_PATTERN);
export type BotId = z.infer<typeof BotId>;

/** Session ids become file names; anything outside this alphabet is refused before it reaches the file system. */
export const SessionId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export type SessionId = z.infer<typeof SessionId>;

/** Ids minted by the host for runs, tasks, approvals, routines and the like. */
export const OpaqueId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/);
export type OpaqueId = z.infer<typeof OpaqueId>;
