import { z } from 'zod';

export const AuditKind = z.enum(['tool', 'approval', 'guard', 'grant', 'secret', 'schedule', 'memory', 'budget', 'policy', 'mail', 'calendar', 'connector', 'trigger', 'credential', 'attachment', 'gateway', 'browser', 'mcp', 'skill', 'plugin', 'trust', 'broker', 'webhook', 'import', 'runtime', 'fleet', 'engine', 'desktop', 'review', 'flow', 'voice', 'relay', 'signin', 'model', 'backup']);
export type AuditKind = z.infer<typeof AuditKind>;

/**
 * What a writer supplies. The log adds the sequence number, the time and the
 * hash chain. `detail` and `resource` are short descriptions, never payloads
 * and never secret values.
 */
export const AuditInput = z.object({
  kind: AuditKind,
  botId: z.string().max(64).optional(),
  runId: z.string().max(96).optional(),
  sessionId: z.string().max(64).optional(),
  tool: z.string().max(64).optional(),
  action: z.string().max(64).optional(),
  status: z.string().min(1).max(64),
  resource: z.string().max(2048).optional(),
  detail: z.string().max(4000).optional(),
  payloadHash: z.string().max(128).optional(),
});
export type AuditInput = z.infer<typeof AuditInput>;

/** One line of the append-only log. `hash` covers the entry and `prevHash`, so an edit or a removed line is detectable. */
export interface AuditEntry extends AuditInput {
  seq: number;
  /** ISO 8601. */
  at: string;
  prevHash: string;
  hash: string;
}

export const AuditListReq = z.object({
  limit: z.number().int().min(1).max(500),
  beforeSeq: z.number().int().min(0).optional(),
});
export type AuditListReq = z.infer<typeof AuditListReq>;

export interface AuditVerifyResult {
  ok: boolean;
  brokenAtSeq?: number;
}
