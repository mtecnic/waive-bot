import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PARSER_LIMITS } from '../../../src/shared/attachments';
import type { ExtractionResult, ParserJob, ParserLimits, ParserReply, PreviewResult, SniffResult } from '../../../src/shared/attachments';
import type { JobOutcome } from '../../../src/parser-child/run';
import { runJob } from '../../../src/parser-child/run';
import { FIXTURE_DIR } from '../../fixtures/docs/make';

export const SHA = 'a'.repeat(64);

/** A committed fixture's bytes. */
export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_DIR, name)));
}

export const text = (value: string): Uint8Array => new TextEncoder().encode(value);

export async function run(mode: ParserJob['mode'], name: string, bytes: Uint8Array, limits: Partial<ParserLimits> = {}, mime?: string): Promise<JobOutcome> {
  return runJob({ mode, sha256: SHA, declaredName: name, ...(mime !== undefined ? { declaredMime: mime } : {}) }, bytes, { ...PARSER_LIMITS, ...limits });
}

export async function extract(name: string, bytes: Uint8Array = fixture(name), limits: Partial<ParserLimits> = {}): Promise<ExtractionResult> {
  return (await run('extract', name, bytes, limits)).reply as ExtractionResult;
}

export async function preview(name: string, bytes: Uint8Array = fixture(name)): Promise<PreviewResult> {
  return (await run('preview', name, bytes)).reply as PreviewResult;
}

export async function sniff(name: string, bytes: Uint8Array = fixture(name), mime?: string): Promise<SniffResult> {
  const reply = (await run('sniff', name, bytes, {}, mime)).reply as { ok: true; sniff: SniffResult };
  return reply.sniff;
}

/** The text of a result that must have succeeded. */
export function textOf(result: ExtractionResult): string {
  if (!result.ok) throw new Error(`expected text, got ${result.reason}: ${result.message}`);
  return result.text;
}

/**
 * Stands in for the main process's supervisor in host-side tests: the same
 * parser code, run in this process instead of a child, reading the file from
 * the quarantine folder by hash and storing page pictures there.
 */
export function inProcessParser(attachmentsDir: string): { runParser(job: ParserJob): Promise<ParserReply>; calls: ParserJob[] } {
  const quarantine = join(attachmentsDir, 'quarantine');
  const calls: ParserJob[] = [];
  return {
    calls,
    async runParser(job): Promise<ParserReply> {
      calls.push(job);
      const bytes = await readFile(join(quarantine, job.sha256)).catch(() => null);
      if (bytes === null) return { ok: false, reason: 'unavailable', message: 'gone' };
      const outcome = await runJob(job, new Uint8Array(bytes), PARSER_LIMITS);
      const reply = outcome.reply;
      if (!(reply.ok && 'text' in reply) || outcome.pageImages === undefined) return reply;
      mkdirSync(quarantine, { recursive: true });
      const pageImages = outcome.pageImages.map((image) => {
        const sha256 = createHash('sha256').update(image.bytes).digest('hex');
        writeFileSync(join(quarantine, sha256), image.bytes);
        return { page: image.page, sha256, mediaType: image.mediaType };
      });
      return { ...reply, pageImages };
    },
  };
}
