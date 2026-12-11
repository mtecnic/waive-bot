import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPageArchive } from '../../src/agent-host/web/archive';

const DAY = 24 * 3600 * 1000;
let dir: string;
let now: Date;

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), 'wb-archive-')), 'web-archive');
  now = new Date('2026-05-01T08:00:00Z');
});
afterEach(async () => {
  await rm(dirname(dir), { recursive: true, force: true });
});

const archive = () => createPageArchive(dir, DAY, { now: () => now });
const body = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('page archive (P-364)', () => {
  it('keeps a fetched page and serves it back for the same address', async () => {
    const stored = await archive().put({ url: 'https://example.com/a?x=1', status: 200, contentType: 'text/html', body: body('<p>hello</p>') });
    expect(stored).toMatchObject({ url: 'https://example.com/a?x=1', status: 200, contentType: 'text/html', fetchedAt: '2026-05-01T08:00:00.000Z' });
    // A new archive object over the same folder: nothing is held in memory.
    const found = await archive().get('https://example.com/a?x=1');
    expect(found).toEqual(stored);
    expect(readFileSync(found?.path ?? '', 'utf8')).toBe('<p>hello</p>');
    expect(await archive().get('https://example.com/a?x=2')).toBeNull();
    expect(await archive().get('https://example.com/a')).toBeNull();
  });

  it('a copy is served for 24 hours and not a moment longer', async () => {
    await archive().put({ url: 'https://example.com/', status: 200, contentType: 'text/html', body: body('x') });
    now = new Date('2026-05-02T07:59:59Z');
    expect(await archive().get('https://example.com/')).not.toBeNull();
    now = new Date('2026-05-02T08:00:00Z');
    expect(await archive().get('https://example.com/')).toBeNull();
  });

  it('a newer fetch of the same address replaces the older copy', async () => {
    await archive().put({ url: 'https://example.com/', status: 200, contentType: 'text/html', body: body('old') });
    now = new Date('2026-05-01T09:00:00Z');
    await archive().put({ url: 'https://example.com/', status: 200, contentType: 'text/plain', body: body('new') });
    const found = await archive().get('https://example.com/');
    expect(found?.contentType).toBe('text/plain');
    expect(readFileSync(found?.path ?? '', 'utf8')).toBe('new');
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it('prune removes what is too old and keeps the rest', async () => {
    await archive().put({ url: 'https://example.com/old', status: 200, contentType: 'text/html', body: body('old') });
    now = new Date('2026-05-02T07:00:00Z');
    await archive().put({ url: 'https://example.com/new', status: 200, contentType: 'text/html', body: body('new') });
    now = new Date('2026-05-02T09:00:00Z');
    expect(await archive().prune()).toBe(1);
    expect(readdirSync(dir)).toHaveLength(2);
    expect(await archive().get('https://example.com/new')).not.toBeNull();
    expect(await archive().prune()).toBe(0);
    expect(await createPageArchive(join(dir, 'missing'), DAY).prune()).toBe(0);
  });

  it('no address can name a file outside the archive folder', async () => {
    const hostile = ['https://example.com/../../../../etc/passwd', 'https://example.com/a\\..\\..\\b', 'https://example.com/%2e%2e%2f%2e%2e%2fx', `https://example.com/${'a'.repeat(5000)}`];
    for (const url of hostile) {
      const stored = await archive().put({ url, status: 200, contentType: 'text/html', body: body('x') });
      expect(dirname(stored.path)).toBe(dir);
      expect(stored.path).toMatch(/[0-9a-f]{64}\.body$/);
    }
    expect(readdirSync(dir).every((name) => /^[0-9a-f]{64}\.(json|body)$/.test(name))).toBe(true);
    expect(existsSync(join(dirname(dir), 'etc'))).toBe(false);
  });

  it('a damaged record is treated as no copy', async () => {
    const stored = await archive().put({ url: 'https://example.com/', status: 200, contentType: 'text/html', body: body('x') });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(stored.path.replace(/\.body$/, '.json'), '{not json');
    expect(await archive().get('https://example.com/')).toBeNull();
  });
});
