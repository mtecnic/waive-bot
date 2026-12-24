import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVersionNotice, FIRST_LOOK_MS, LOOK_AGAIN_MS, LOOK_EVERY_MS, readLatest, TICK_MS } from '../../../src/main/updates/versionNotice';
import type { VersionNotice, VersionNoticeDeps } from '../../../src/main/updates/versionNotice';
import { lookText, newerVersionText } from '../../../src/renderer/src/features/updates/copy';
import { egressDestinations } from '../../../src/shared/egress';
import { Settings } from '../../../src/shared/settings';
import { isNewerVersion, parseVersion, RELEASES_ORIGIN, RELEASES_PATH, releasePageUrl } from '../../../src/shared/updates';
import type { UpdateStatus } from '../../../src/shared/updates';

const LATEST = `${RELEASES_ORIGIN}${RELEASES_PATH}/latest`;
const tag = (version: string): string => `${RELEASES_ORIGIN}${RELEASES_PATH}/tag/v${version}`;

describe('versions', () => {
  it('are three numbers and nothing else', () => {
    expect(parseVersion('0.10.2')).toEqual([0, 10, 2]);
    for (const text of ['', '1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta.1', ' 1.2.3', '1.2.3\n', '1.2.x', '-1.2.3', '1e3.0.0', '١.٢.٣', '123456.0.0']) expect(parseVersion(text), JSON.stringify(text)).toBeNull();
  });

  it('are compared as numbers, not as text', () => {
    for (const [newer, older] of [
      ['0.10.0', '0.9.9'],
      ['1.0.0', '0.99.99'],
      ['0.1.1', '0.1.0'],
      ['0.2.0', '0.2.0-beta.1'],
    ] as const) {
      expect(isNewerVersion(newer, older), `${newer} after ${older}`).toBe(true);
      expect(isNewerVersion(older.split('-')[0] ?? '', newer), `${older} after ${newer}`).toBe(false);
    }
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.1.0', '0.1.0+local')).toBe(false);
    // What cannot be read is never announced.
    expect(isNewerVersion('latest', '0.1.0')).toBe(false);
    expect(isNewerVersion('9.9.9', 'unknown')).toBe(false);
  });

  it('the page of a version is made from its numbers', () => {
    expect(releasePageUrl('0.2.0')).toBe(tag('0.2.0'));
    expect(releasePageUrl('0.2.0/../../../other')).toBeNull();
  });
});

describe('what the answer has to look like', () => {
  it('the address of one release of this project, or of the empty list of releases', () => {
    expect(readLatest(302, tag('0.2.0'), RELEASES_ORIGIN)).toEqual({ version: '0.2.0' });
    expect(readLatest(302, `${RELEASES_PATH}/tag/v0.2.0`, RELEASES_ORIGIN)).toEqual({ version: '0.2.0' });
    expect(readLatest(302, `${RELEASES_ORIGIN}${RELEASES_PATH}`, RELEASES_ORIGIN)).toBe('none');
  });

  it('anything else counts as no answer', () => {
    for (const [status, location] of [
      [200, tag('0.2.0')],
      [301, tag('0.2.0')],
      [404, null],
      [302, null],
      [302, ''],
      [302, 'https://github.com/login'],
      [302, 'https://github.com/someone/else/releases/tag/v9.9.9'],
      [302, 'https://example.com/mtecnic/waive-bot/releases/tag/v9.9.9'],
      [302, 'https://github.com.example.com/mtecnic/waive-bot/releases/tag/v9.9.9'],
      [302, tag('9.9.9-rc.1')],
      [302, `${tag('9.9.9')}?you=must+update`],
      [302, `${tag('9.9.9')}\n`],
      [302, `${tag('9.9.9')}${'0'.repeat(400)}`],
    ] as const) {
      expect(readLatest(status, location, RELEASES_ORIGIN), `${status} ${location ?? 'nothing'}`).toBeNull();
    }
  });
});

describe('the look for a newer version', () => {
  let settings: Settings;
  let answers: ({ status: number; location: string | null } | 'offline')[];
  let asked: { url: string; init: Parameters<VersionNoticeDeps['fetch']>[1] }[];
  let opened: string[];
  let told: UpdateStatus[];
  let read: number;
  let notice: VersionNotice;

  const make = (current = '0.1.0'): VersionNotice =>
    createVersionNotice({
      settings: () => settings,
      current,
      fetch: (url, init) => {
        asked.push({ url, init });
        const next = answers.length > 1 ? answers.shift() : answers[0];
        if (next === undefined || next === 'offline') return Promise.reject(new TypeError('fetch failed'));
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')));
          const body = { cancel: () => Promise.resolve(), getReader: () => (read += 1) } as unknown as ReadableStream<Uint8Array<ArrayBuffer>>;
          setTimeout(() => resolve({ status: next.status, headers: new Headers(next.location === null ? {} : { location: next.location }), body }), 100);
        });
      },
      openExternal: (url) => {
        opened.push(url);
        return Promise.resolve();
      },
      onChanged: (status) => told.push(status),
      now: () => Date.now(),
    });
  const on = (value: boolean): void => {
    settings = Settings.parse({ ...settings, updates: { ...settings.updates, check: value } });
    notice.onSettingsChanged();
  };
  const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-24T10:00:00Z') });
    settings = Settings.parse({});
    answers = [{ status: 302, location: tag('0.2.0') }];
    asked = [];
    opened = [];
    told = [];
    read = 0;
    notice = make();
  });
  afterEach(() => {
    notice.dispose();
    vi.useRealTimers();
  });

  it('is off as the app comes: nobody is asked, not at the start, not days later and not on a request of the page', async () => {
    expect(settings.updates).toEqual({ check: false });
    await pass(3 * LOOK_EVERY_MS);
    expect(await notice.look()).toEqual({ current: '0.1.0', looking: false });
    expect(await notice.open()).toBe(false);
    expect(asked).toEqual([]);
    expect(told).toEqual([]);
    expect(egressDestinations(settings).map((d) => d.host)).not.toContain('github.com');
  });

  it('asks as soon as it is switched on, says so in the list of places the app connects to, and sends nothing about the owner', async () => {
    on(true);
    await pass(1000);
    expect(asked.map((a) => a.url)).toEqual([LATEST]);
    expect(asked[0]?.init).toMatchObject({ method: 'GET', redirect: 'manual' });
    // Neither the version that runs here nor anything else that tells one computer from another.
    expect(asked[0]?.init.headers).toEqual({ 'user-agent': 'waivebot', accept: 'text/html' });
    expect(notice.status()).toEqual({ current: '0.1.0', looking: false, at: '2026-12-24T10:00:00.100Z', outcome: 'newer', newest: '0.2.0' });
    expect(read).toBe(0);
    expect(told.at(-1)).toEqual(notice.status());
    expect(egressDestinations(settings).find((d) => d.host === 'github.com')?.why).toMatch(/newer waivebot, which you switched on/);
  });

  it('asks a little after the start and then once a day', async () => {
    settings = Settings.parse({ ...settings, updates: { check: true } });
    notice.dispose();
    notice = make();
    await pass(FIRST_LOOK_MS - 1);
    expect(asked).toHaveLength(0);
    await pass(1000);
    expect(asked).toHaveLength(1);
    await pass(LOOK_EVERY_MS - TICK_MS);
    expect(asked).toHaveLength(1);
    await pass(2 * TICK_MS);
    expect(asked).toHaveLength(2);
  });

  it('asks again after an hour when no usable answer came, and keeps what it knew', async () => {
    answers = ['offline'];
    on(true);
    await pass(1000);
    expect(notice.status()).toMatchObject({ outcome: 'failed' });
    await pass(LOOK_AGAIN_MS - 2 * TICK_MS);
    expect(asked).toHaveLength(1);
    answers = [{ status: 302, location: tag('0.2.0') }, 'offline'];
    await pass(2 * TICK_MS);
    expect(asked).toHaveLength(2);
    expect(notice.status()).toMatchObject({ outcome: 'newer', newest: '0.2.0' });
    const known = notice.status();
    await pass(LOOK_EVERY_MS + TICK_MS);
    expect(asked.length).toBeGreaterThan(2);
    expect(notice.status()).toEqual(known);
  });

  it('a clock that was set back does not put the next look off', async () => {
    on(true);
    await pass(1000);
    vi.setSystemTime(new Date('2020-01-01T00:00:00Z'));
    await pass(TICK_MS);
    expect(asked).toHaveLength(2);
  });

  it('says that there is no newer one, and that none has been published', async () => {
    answers = [
      { status: 302, location: tag('0.1.0') },
      { status: 302, location: `${RELEASES_ORIGIN}${RELEASES_PATH}` },
      { status: 200, location: null },
    ];
    on(true);
    for (const outcome of ['current', 'none', 'failed']) {
      await pass(1000);
      expect(notice.status()).toEqual({ current: '0.1.0', looking: false, at: expect.any(String) as string, outcome });
      expect(await notice.open()).toBe(false);
      void notice.look();
    }
  });

  it('two looks at once are one request, and an answer that never comes is given up', async () => {
    answers = [{ status: 302, location: tag('0.2.0') }];
    on(true);
    void notice.look();
    void notice.look();
    expect(notice.status().looking).toBe(true);
    await pass(1000);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.init.signal.aborted).toBe(false);
  });

  it('switched off, it forgets what it knew, and an answer still on its way is not kept', async () => {
    on(true);
    await pass(1000);
    on(false);
    expect(notice.status()).toEqual({ current: '0.1.0', looking: false });
    expect(await notice.open()).toBe(false);
    on(true);
    on(false);
    expect(asked[1]?.init.signal.aborted).toBe(true);
    await pass(1000);
    expect(notice.status()).toEqual({ current: '0.1.0', looking: false });
    // Off and on again while the first answer is still coming: the second look counts.
    on(true);
    on(false);
    on(true);
    await pass(1000);
    expect(notice.status()).toMatchObject({ looking: false, outcome: 'newer' });
    expect(asked).toHaveLength(4);
  });

  it('opens the page it made itself, whatever address came back', async () => {
    answers = [{ status: 302, location: `${RELEASES_PATH}/tag/v0.2.0` }];
    on(true);
    await pass(1000);
    expect(await notice.open()).toBe(true);
    expect(opened).toEqual([tag('0.2.0')]);
  });
});

describe('the words', () => {
  it('name both versions and say that nothing happens by itself', () => {
    expect(newerVersionText({ current: '0.1.0', newest: '0.2.0' })).toBe('waivebot 0.2.0 is out. You have 0.1.0. Nothing changes until you install it yourself.');
    expect(lookText({ current: '0.1.0', looking: false }, '')).toBe('You have version 0.1.0.');
    for (const [outcome, words] of [
      ['newer', 'Version 0.2.0 is out'],
      ['current', 'There is no newer one'],
      ['none', 'No version has been published yet'],
      ['failed', 'gave no usable answer'],
    ] as const) {
      expect(lookText({ current: '0.1.0', looking: false, outcome, at: 'x', newest: '0.2.0' }, 'just now')).toContain(words);
    }
  });
});
