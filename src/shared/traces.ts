import { z } from 'zod';
import { isLoopbackUrl } from './url';

/**
 * Contract for traces: what each task did, as spans in the OpenTelemetry
 * shape, written to files on this computer. Spans hold names, counts, times
 * and outcomes; never a prompt, a reply, a tool's arguments or a secret.
 * Sending them anywhere is off unless the owner turns it on and names where.
 */
const OtlpEndpoint = z
  .string()
  .url()
  .max(2048)
  .refine((value) => /^https:\/\//i.test(value) || (/^http:\/\//i.test(value) && isLoopbackUrl(value)), 'Use an https address, or http on this computer.');

export const TraceSettings = z.object({
  enabled: z.boolean().default(true),
  exportEnabled: z.boolean().default(false),
  otlpEndpoint: OtlpEndpoint.optional(),
  retentionDays: z.number().int().min(1).max(90).default(14),
});
export type TraceSettings = z.infer<typeof TraceSettings>;

export const TraceId = z.string().regex(/^[0-9a-f]{32}$/);
export const SpanId = z.string().regex(/^[0-9a-f]{16}$/);

export interface TraceSpan {
  /** 32 hex digits. */
  traceId: string;
  /** 16 hex digits. */
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'task' | 'run' | 'model-call' | 'tool-call';
  startUnixMs: number;
  endUnixMs: number;
  status: 'ok' | 'error' | 'unset';
  attributes: Record<string, string | number | boolean>;
}

export interface TraceSummary {
  traceId: string;
  taskId: string;
  botId: string;
  title: string;
  /** ISO 8601. */
  startedAt: string;
  durationMs: number;
  spans: number;
  tokens: { input: number; cached: number; output: number };
  cost?: number;
}

export const TraceListReq = z.object({ limit: z.number().int().min(1).max(200) });
export const TraceReadReq = z.object({ traceId: TraceId });
