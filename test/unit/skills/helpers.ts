import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditInput } from '../../../src/shared/audit';
import { defaultBot } from '../../../src/shared/bots';
import { Settings } from '../../../src/shared/settings';

export const FIXTURES = join(__dirname, '..', '..', 'fixtures', 'skills');

export const tempDir = (label: string): string => mkdtempSync(join(tmpdir(), `waivebot-${label}-`));

/**
 * Copies a fixture folder, filling in the markers. The fixtures hold
 * `[[JOIN]]` inside credential-shaped values and `[[U+xxxx]]` for invisible
 * characters, so that no file in the repository carries either as such.
 */
export function materialise(fixture: string, destRoot: string, as: string = fixture): string {
  const dest = join(destRoot, as);
  const copy = (from: string, to: string): void => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      const src = join(from, name);
      if (statSync(src).isDirectory()) {
        copy(src, join(to, name));
        continue;
      }
      const bytes = readFileSync(src);
      if (bytes.includes(0)) writeFileSync(join(to, name), bytes);
      else {
        const text = bytes
          .toString('utf8')
          .replaceAll('[[JOIN]]', '')
          .replace(/\[\[U\+([0-9A-F]{4})\]\]/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
        writeFileSync(join(to, name), text);
      }
    }
  };
  copy(join(FIXTURES, fixture), dest);
  return dest;
}

/** Writes a skill folder from a name and a body. */
export function writeSkill(root: string, name: string, description: string, body = 'Do the job in three steps.', folder: string = name): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
  return dir;
}

export interface AuditSpy {
  entries: AuditInput[];
  append(input: AuditInput): Promise<never>;
}

export function auditSpy(): AuditSpy {
  const entries: AuditInput[] = [];
  return {
    entries,
    append: (input) => {
      entries.push(input);
      return Promise.resolve(undefined as never);
    },
  };
}

/** Settings with one bot that has the given skills switched on. */
export const settingsWith = (skills: string[], botId = 'assistant'): Settings => Settings.parse({ bots: [{ ...defaultBot(), id: botId, skills }] });
