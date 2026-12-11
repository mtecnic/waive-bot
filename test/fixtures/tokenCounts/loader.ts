import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * Recorded token counts (register entry X-36): a text, and how many tokens a
 * real server said it was. The format and the rules for adding one are in
 * README.md beside this file. A file without a `source`, or whose source is
 * not a recording, is refused: an estimate must never be filed as a
 * measurement.
 */
export const TOKEN_COUNT_DIR = __dirname;

export const TokenCountScript = z.enum(['latin', 'cjk', 'code', 'mixed']);
export type TokenCountScript = z.infer<typeof TokenCountScript>;

const Source = z
  .object({
    kind: z.literal('recorded'),
    service: z.string().min(1),
    model: z.string().min(1),
    recordedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    how: z.string().min(1),
  })
  .strict();

const Base = { id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/), script: TokenCountScript, source: Source, serverTokens: z.number().int().positive() };

export const TokenCountFixture = z.discriminatedUnion('counts', [
  z.object({ ...Base, counts: z.literal('text'), text: z.string().min(1) }).strict(),
  z
    .object({ ...Base, counts: z.literal('messages'), messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string() }).strict()).min(1) })
    .strict(),
]);
export type TokenCountFixture = z.infer<typeof TokenCountFixture>;

/** One file's content as a fixture; throws with the file's name when it is not one. */
export function parseTokenCountFixture(name: string, text: string): TokenCountFixture {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${name}: not JSON`);
  }
  const parsed = TokenCountFixture.safeParse(raw);
  if (!parsed.success) throw new Error(`${name}: not a recorded token count (${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')})`);
  if (`${parsed.data.id}.json` !== name) throw new Error(`${name}: the id must be the file's name`);
  return parsed.data;
}

/** Every recording in the folder, by file name. Throws on the first file that is not a valid recording. */
export function loadTokenCountFixtures(dir: string = TOKEN_COUNT_DIR): TokenCountFixture[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => parseTokenCountFixture(name, readFileSync(join(dir, name), 'utf8')));
}
