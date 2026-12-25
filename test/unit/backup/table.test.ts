import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DATA_TABLE, partOf, restoredEntries, rowOf } from '../../../src/main/backup/table';

const ROOT = join(__dirname, '../../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/** Every name the two processes put directly into the data folder: the first part after it in a `join(...)` or `resolve(...)`. */
function namesIn(source: string): string[] {
  const names = new Set<string>();
  const constants = new Map([...source.matchAll(/const ([A-Z][A-Z0-9_]*) = '([^']+)'/g)].map((match) => [match[1], match[2]]));
  for (const match of source.matchAll(/(?:join|resolve)\(\s*(?:(?:this\.)?(?:deps|options|env|init|ctx)\.)?(?:dir|dataDir|userDataDir|data)(?: as string)?,\s*(?:'([^']+)'|([A-Z][A-Z0-9_]*))/g)) {
    const name = match[1] ?? constants.get(match[2] ?? '');
    if (name !== undefined) names.add(name);
  }
  return [...names];
}

describe('the table of the data folder', () => {
  it('names everything the main process and the agent host keep there', () => {
    const found = new Set([...namesIn(read('src/main/index.ts')), ...namesIn(read('src/agent-host/index.ts'))]);
    // The search itself works: what is known to be there is found.
    for (const known of ['audit', 'approvals', 'trust', 'relay', 'plugins', 'sessions', 'memory', 'scheduler', 'mail', 'scan-cache.json', 'web-archive', 'timing']) expect(found).toContain(known);
    const missing = [...found].filter((name) => rowOf(name) === undefined);
    expect(missing, 'A new entry of the data folder: say in src/main/backup/table.ts whether it is in a backup, and why').toEqual([]);
  });

  it('names what other files put there', () => {
    for (const [file, name] of [
      ['src/main/policy/sandboxPolicy.ts', 'scratch'],
      ['src/main/policy/sandboxPolicy.ts', 'workspaces'],
      ['src/main/policy/sandboxPolicy.ts', 'mcp-work'],
      ['src/main/browser/browserService.ts', 'Partitions'],
      ['src/agent-host/sandbox/winContainer.ts', 'win-container'],
      ['src/main/settingsStore.ts', 'settings.json'],
      ['src/main/vault.ts', 'vault.json'],
    ] as const) {
      expect(read(file)).toContain(`'${name}'`);
      expect(rowOf(name)?.name).toBe(name);
    }
    // Any other file that joins a name to the data folder by its full name.
    const walk = (folder: string): string[] => readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(`${folder}/${entry.name}`) : entry.name.endsWith('.ts') ? [`${folder}/${entry.name}`] : []));
    const names = [...walk('src/main'), ...walk('src/agent-host')].flatMap((file) => [...read(file).matchAll(/userDataDir,\s*'([^']+)'/g)].map((match) => match[1] ?? ''));
    expect(names.length).toBeGreaterThan(3);
    expect(names.filter((name) => rowOf(name) === undefined)).toEqual([]);
  });

  it('names each entry once, with a reason', () => {
    const names = DATA_TABLE.map((row) => row.name);
    expect(new Set(names).size).toBe(names.length);
    for (const row of DATA_TABLE) expect(row.why.length).toBeGreaterThan(20);
  });

  it('has nothing in a backup that a restore would not put in place', () => {
    for (const row of DATA_TABLE) if (row.parts.length > 0) expect([row.name, row.restore]).toEqual([row.name, 'replace']);
  });

  it('keeps out what lets something run without asking, what belongs to one PC, and what is only a copy', () => {
    for (const path of [
      'approvals/grants.json',
      'approvals/learned.json',
      'approvals/inbox.json',
      'approvals/sheet-row-counts.json',
      'approvals/send-counts.json',
      'trust/folders.json',
      'relay/state.json',
      'Partitions/bot-a/Cookies',
      'vault.json',
      'audit/audit.jsonl',
      'gateway/telegram/state.json',
      'gateway/telegram/state.json.waiting.json',
      'mail/office.sqlite',
      'mail/outbox.sqlite-wal',
      'scheduler/scheduler.sqlite-wal',
      'memory/index.sqlite',
      'memory/vectors.sqlite',
      'memory/vectors.sqlite-wal',
      'win-container/proof.json',
      'runtime/llama-server',
      'watch-folders/state.json',
      'restore.json',
      'restore/x/new/settings.json',
      'before-restore-20261225-103000/vault.json',
      'settings.json/x',
      'sessions/../settings.json',
      'something-new',
      'skills/.incoming-1/SKILL.md',
      'attachments/quarantine/not-a-hash',
    ])
      expect([path, partOf(path)]).toEqual([path, null]);
    const moved = restoredEntries().map((entry) => entry.name);
    for (const name of ['approvals', 'trust', 'relay', 'Partitions', 'vault.json']) expect(moved).toContain(name);
    for (const name of ['audit', 'win-container', 'runtime', 'restore', 'before-restore', 'Local State']) expect(moved).not.toContain(name);
  });
});
