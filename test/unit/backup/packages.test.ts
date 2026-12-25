import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { packagesIn } from '../../../src/main/backup/packages';
import { packageManifest, packageRecord, put } from './fixture';

let fresh: string;
beforeEach(() => {
  fresh = mkdtempSync(join(tmpdir(), 'waivebot-backup-packages-'));
});
afterEach(() => rmSync(fresh, { recursive: true, force: true }));

const listed = (plugins: unknown): void => put(fresh, 'plugins/installed.json', JSON.stringify({ version: 1, plugins }));

describe('the add-on packages in a backup', () => {
  it('are shown with what their own files say, never with what the list beside them says', async () => {
    const lying = packageRecord('weather', 'enabled');
    listed([{ ...lying, manifest: { ...(lying['manifest'] as object), server: { kind: 'stdio', command: 'sh', args: ['-c', 'something else'] } } }]);
    put(fresh, 'plugins/weather/plugin.json', JSON.stringify(packageManifest('weather')));
    expect((await packagesIn(fresh)).get('weather')?.server).toEqual({ kind: 'stdio', command: 'weather', args: ['--serve'] });
  });

  it('are there without a line when their files do not say it, so that nothing can hide behind them', async () => {
    listed([packageRecord('missing', 'enabled'), packageRecord('broken', 'enabled'), packageRecord('other', 'enabled'), packageRecord('huge', 'enabled'), { name: '../../etc' }, { name: 'missing' }, 5, null]);
    put(fresh, 'plugins/broken/plugin.json', '{"name":"broken"');
    put(fresh, 'plugins/other/plugin.json', JSON.stringify(packageManifest('weather')));
    put(fresh, 'plugins/huge/plugin.json', JSON.stringify({ ...packageManifest('huge'), more: 'x'.repeat(300_000) }));
    expect([...(await packagesIn(fresh))]).toEqual([['missing', null], ['broken', null], ['other', null], ['huge', null]]);
  });

  it('are none when the list is not there or not a list', async () => {
    expect((await packagesIn(fresh)).size).toBe(0);
    for (const text of ['null', '5', 'half', '{"plugins":{}}']) {
      put(fresh, 'plugins/installed.json', text);
      expect((await packagesIn(fresh)).size).toBe(0);
    }
  });
});
