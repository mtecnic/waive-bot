import { z } from 'zod';
import { BotId } from './ids';

/** 'shared' is the memory every bot with the shared scope reads; anything else is one bot's own. */
export const MemoryScopeId = z.union([z.literal('shared'), BotId]);
export type MemoryScopeId = z.infer<typeof MemoryScopeId>;

/** The curated files. Only a person, or a proposal a person applied, writes them. */
export const CURATED_FILES = ['MEMORY.md', 'USER.md', 'SOUL.md'] as const;
export type CuratedFile = (typeof CURATED_FILES)[number];

/** A curated file name or `daily/YYYY-MM-DD.md`. Nothing else is a memory path. */
export const MemoryPath = z.string().regex(/^(MEMORY\.md|USER\.md|SOUL\.md|daily\/\d{4}-\d{2}-\d{2}\.md)$/);
export type MemoryPath = z.infer<typeof MemoryPath>;

export interface MemoryEntry {
  scope: MemoryScopeId;
  path: string;
  content: string;
  /** ISO 8601. */
  updatedAt: string;
  /** Estimated tokens this file costs when it is put in a prompt. */
  tokenCost: number;
  /** SHA-256 (hex) of the content; pass it back as `expectedHash` to detect a concurrent edit. */
  hash: string;
  curated: boolean;
}

export interface MemorySearchHit {
  scope: MemoryScopeId;
  path: string;
  snippet: string;
  score: number;
  line?: number;
}

/** A change to curated memory waiting for the user's review. Applying one is the only way a bot's facts get in. */
export interface MemoryProposal {
  id: string;
  scope: MemoryScopeId;
  path: string;
  kind: 'append' | 'consolidate';
  facts: string[];
  diff: string;
  proposedBy: { botId: string; sessionId: string; runId: string };
  createdAt: string;
}

export type MemoryWriteResult =
  | { ok: true; entry: MemoryEntry }
  /** 'conflict': the file changed since `expectedHash` was read; `current` is what is there now. */
  | { ok: false; reason: 'conflict' | 'too-large' | 'invalid-path'; current?: MemoryEntry };

export const MEMORY_LIMITS = {
  /** Above this a curated file is offered for consolidation. */
  consolidateAtChars: 6000,
  /** A write that would pass this is refused. */
  capChars: 12000,
  /** At most this much of a scope's memory is placed in a prompt. */
  promptSliceChars: 3000,
} as const;
