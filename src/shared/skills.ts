import { z } from 'zod';

/**
 * Contract for skills: folders in the agentskills.io format (a SKILL.md with
 * front matter, plus optional files). A skill is text a stranger may have
 * written. It is kept apart until the owner has looked at it, it is pinned
 * to the hash of what they looked at, and nothing in it runs by itself: a
 * script a skill brings along goes through the same approval as any command.
 *
 * The record of what was reviewed is held by the main process, so nothing in
 * the agent host can mark a skill as reviewed.
 */
export const SkillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export type SkillName = z.infer<typeof SkillName>;

export type SkillSource = 'file' | 'workspace' | 'imported' | 'proposal' | 'plugin';

/**
 * 'quarantined': installed, not yet looked at; never offered to a bot.
 * 'reviewed': the owner approved exactly this content. 'changed': its files
 * no longer match what was approved. 'blocked', 'revoked' and 'expired' are
 * all "not offered", for different reasons the page explains.
 */
export type SkillState = 'quarantined' | 'reviewed' | 'blocked' | 'changed' | 'revoked' | 'expired';

export const SKILL_EXCERPT_MAX_CHARS = 48;

export interface SkillFinding {
  id: string;
  /** Which check found it, e.g. "hidden-text" or "asks-for-secret". */
  rule: string;
  severity: 'high' | 'medium' | 'low';
  /** Path inside the skill's folder. */
  file: string;
  /** At most SKILL_EXCERPT_MAX_CHARS characters, with control and invisible characters escaped. */
  excerpt: string;
}

export interface SkillSummary {
  name: string;
  /** From the skill's own front matter. Untrusted text. */
  description: string;
  source: SkillSource;
  state: SkillState;
  /** SHA-256 over the folder's files, hex. */
  hash: string;
  hasScripts: boolean;
  findings: SkillFinding[];
  /** ISO 8601. */
  installedAt: string;
  reviewedAt?: string;
  expiresAt?: string;
  /** Where it came from, in plain words: a folder, an imported setup, a plugin's name. */
  provenance: string;
}

export interface SkillReview {
  summary: SkillSummary;
  files: { path: string; bytes: number }[];
  /** The text of SKILL.md, shown to the owner as it is. */
  body: string;
}

/** A skill a bot would like to keep. Nothing is installed until the owner applies it, and then it starts quarantined. */
export interface SkillProposal {
  id: string;
  name: string;
  botId: string;
  /** ISO 8601. */
  createdAt: string;
  /** Against the installed skill of the same name; empty for a new one. */
  diff: string;
  body: string;
}

export interface SkillInstallResult {
  ok: boolean;
  name?: string;
  /** Plain words when ok is false, or a note when it is true. */
  message?: string;
  findings: SkillFinding[];
}

/** The most a proposed SKILL.md may hold. */
export const SKILL_BODY_MAX_CHARS = 60_000;

/** What the agent host is given of a reviewed skill: its text and the names of its other files. Data, like any file. */
export interface SkillContent {
  name: string;
  hash: string;
  /** SKILL.md, or the one other file that was asked for. */
  text: string;
  files: { path: string; bytes: number }[];
  hasScripts: boolean;
}

/** One skill as the agent host's index lists it for a bot: reviewed and switched on for that bot, nothing else. */
export interface SkillIndexEntry {
  name: string;
  description: string;
  hash: string;
  hasScripts: boolean;
}
