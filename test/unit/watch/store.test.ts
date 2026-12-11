import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findValue, firstDifference, normalisePageText } from '../../../src/agent-host/watch/compare';
import { createWatchStore, MAX_WATCH_ENTRIES, upgradeWatchData, UPGRADES, WATCH_FILE_NAME, WATCH_FILE_VERSION, watchKey, WatchStoreError } from '../../../src/agent-host/watch/store';
import type { WatchEntry } from '../../../src/agent-host/watch/store';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wb-watch-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const entry = (over: Partial<WatchEntry> = {}): WatchEntry => ({
  botId: 'watcher',
  url: 'https://shop.test/price',
  lookFor: 'Price:',
  kind: 'match',
  value: 'Price: 10 EUR',
  firstSeenAt: '2026-06-01T09:00:00.000Z',
  changedAt: '2026-06-01T09:00:00.000Z',
  checkedAt: '2026-06-01T09:00:00.000Z',
  ...over,
});

describe('the watch list on disk (X-17)', () => {
  it('starts empty, keeps what it is given, and writes its version into the file', async () => {
    const store = createWatchStore(join(dir, 'watch'));
    const key = watchKey('watcher', 'https://shop.test/price', 'Price:');
    expect(await store.get(key)).toBeNull();
    await store.put(key, entry());
    expect(await createWatchStore(join(dir, 'watch')).get(key)).toEqual(entry());
    const onDisk = JSON.parse(await readFile(join(dir, 'watch', WATCH_FILE_NAME), 'utf8')) as { version: number };
    expect(onDisk.version).toBe(WATCH_FILE_VERSION);
    expect(readdirSync(join(dir, 'watch'))).toEqual([WATCH_FILE_NAME]);
  });

  it('keeps bots, addresses and patterns apart', async () => {
    const store = createWatchStore(dir);
    const keys = [watchKey('a', 'https://shop.test/p', 'Price:'), watchKey('b', 'https://shop.test/p', 'Price:'), watchKey('a', 'https://shop.test/q', 'Price:'), watchKey('a', 'https://shop.test/p', 'Stock:')];
    expect(new Set(keys).size).toBe(4);
    await store.put(keys[0] ?? '', entry({ botId: 'a' }));
    await store.put(keys[1] ?? '', entry({ botId: 'b' }));
    expect((await store.list('a')).map((e) => e.botId)).toEqual(['a']);
  });

  it('does not lose a write when several are made at once', async () => {
    const store = createWatchStore(dir);
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.put(`k${String(i)}`, entry({ url: `https://shop.test/${String(i)}` }))));
    expect(await store.list('watcher')).toHaveLength(20);
  });

  it('drops the looks made longest ago past the cap', async () => {
    const entries: Record<string, WatchEntry> = {};
    for (let i = 0; i < MAX_WATCH_ENTRIES; i += 1) entries[`k${String(i)}`] = entry({ checkedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() });
    await writeFile(join(dir, WATCH_FILE_NAME), JSON.stringify({ version: WATCH_FILE_VERSION, entries }));
    const store = createWatchStore(dir);
    await store.put('newest', entry({ checkedAt: '2026-06-01T00:00:00.000Z' }));
    expect(await store.get('k0')).toBeNull();
    expect(await store.get('k1')).not.toBeNull();
    expect(await store.get('newest')).not.toBeNull();
  });

  it('brings an older file forward one version at a time', () => {
    // There is only one real version so far, so the chain is proven with made-up steps:
    // version 1 kept a bare list, version 2 keyed it, version 3 renamed a field.
    const upgrades = {
      1: (data: Record<string, unknown>) => ({ entries: Object.fromEntries((data.list as { id: string }[]).map((item) => [item.id, item])) }),
      2: (data: Record<string, unknown>) => ({ entries: data.entries, upgradedFrom: 2 }),
    };
    expect(upgradeWatchData({ version: 1, list: [{ id: 'a' }] }, upgrades, 3)).toEqual({ ok: true, data: { version: 3, entries: { a: { id: 'a' } }, upgradedFrom: 2 } });
    expect(upgradeWatchData({ version: 2, entries: {} }, upgrades, 3)).toEqual({ ok: true, data: { version: 3, entries: {}, upgradedFrom: 2 } });
    // A gap in the chain is an error, never a guess.
    expect(upgradeWatchData({ version: 1 }, { 2: (d) => d }, 3)).toEqual({ ok: false, reason: 'no-path' });
    expect(upgradeWatchData({ version: 4 }, upgrades, 3)).toEqual({ ok: false, reason: 'newer' });
    for (const junk of [null, [], 'text', {}, { version: '1' }, { version: 0 }]) expect(upgradeWatchData(junk, upgrades, 3)).toEqual({ ok: false, reason: 'not-a-watch-file' });
  });

  it('has a step for every version before the current one', () => {
    for (let version = 1; version < WATCH_FILE_VERSION; version += 1) expect(UPGRADES[version], `step from version ${String(version)}`).toBeTypeOf('function');
    expect(upgradeWatchData({ version: WATCH_FILE_VERSION, entries: {} })).toEqual({ ok: true, data: { version: WATCH_FILE_VERSION, entries: {} } });
  });

  it('never overwrites a file written by a newer version of the app', async () => {
    const newer = JSON.stringify({ version: WATCH_FILE_VERSION + 1, entries: {}, somethingNew: true });
    await writeFile(join(dir, WATCH_FILE_NAME), newer);
    const store = createWatchStore(dir);
    await expect(store.get('k')).rejects.toBeInstanceOf(WatchStoreError);
    await expect(store.put('k', entry())).rejects.toBeInstanceOf(WatchStoreError);
    expect(await readFile(join(dir, WATCH_FILE_NAME), 'utf8')).toBe(newer);
  });

  it('sets a damaged file aside instead of deleting it, and starts again', async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, WATCH_FILE_NAME), '{"version":1,"entries":{"k":{"botId":');
    const store = createWatchStore(dir, { now: () => new Date('2026-06-01T09:00:00Z') });
    expect(await store.get('k')).toBeNull();
    const aside = readdirSync(dir).filter((name) => name.startsWith(`${WATCH_FILE_NAME}.damaged-`));
    expect(aside).toHaveLength(1);
    expect(existsSync(join(dir, WATCH_FILE_NAME))).toBe(false);
    await store.put('k', entry());
    expect(await store.get('k')).toEqual(entry());
  });
});

describe('what is compared', () => {
  const page = 'Garden Shop\n  Compost   5 kg \nPrice:  12.50 EUR\nIn stock: yes\nDelivery\n3 days\n';

  it('takes the rest of the line after plain words, whatever their case', () => {
    expect(findValue(page, 'price:')).toBe('Price: 12.50 EUR');
    expect(findValue(page, 'In stock')).toBe('In stock: yes');
  });

  it('takes the next line too when the words end their line', () => {
    expect(findValue(page, 'Delivery')).toBe('Delivery 3 days');
  });

  it('reads * as the part that changes, within one line', () => {
    expect(findValue(page, 'Price: * EUR')).toBe('Price: 12.50 EUR');
    expect(findValue(page, 'Price: *')).toBe('Price: 12.50 EUR');
    expect(findValue(page, '* EUR')).toBe('EUR');
    expect(findValue(page, 'Compost * Price')).toBeNull();
    expect(findValue(page, '*')).toBeNull();
  });

  it('treats pattern characters as plain text and answers at once for a hostile pattern', () => {
    expect(findValue('Total (net): 5.00 [EUR]', 'Total (net): * [EUR]')).toBe('Total (net): 5.00 [EUR]');
    const started = Date.now();
    expect(findValue(`${'a'.repeat(200_000)}\n`, `${'a*'.repeat(200)}b`)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('says nothing was found rather than guessing', () => {
    expect(findValue(page, 'Discount:')).toBeNull();
    expect(findValue(page, '   ')).toBeNull();
  });

  it('ignores layout noise and shows the first lines that differ', () => {
    expect(normalisePageText('a  b\r\n\r\n\t c \n')).toBe('a b\nc');
    expect(firstDifference('head\nPrice: 10\nfoot', 'head\nPrice: 12\nfoot')).toEqual({ before: 'Price: 10', after: 'Price: 12' });
    expect(firstDifference('head\nfoot', 'head\nSale!\nfoot')).toEqual({ before: '(nothing here)', after: 'Sale!' });
  });
});
