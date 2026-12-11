import { describe, expect, it } from 'vitest';
import { applyQuietSwitches, DICTIONARY_HOSTS, NO_DICTIONARY_URL, QUIET_SWITCHES, quietSession, spellCheckStaysOn } from '../../src/main/quietChromium';

/**
 * What keeps Chromium's own services from calling out (SEC3). The proof that
 * nothing is contacted is the end-to-end test that records every connection;
 * this pins what that result rests on, for every platform, on any platform.
 */
describe('Chromium is kept from calling out by itself', () => {
  it('hands every switch to the command line once, with its value where it has one', () => {
    const seen: [string, string | undefined][] = [];
    applyQuietSwitches({ appendSwitch: (name, value) => void seen.push([name, value]) });
    expect(seen.map(([name]) => name)).toEqual(QUIET_SWITCHES.map(([name]) => name));
    expect(new Set(seen.map(([name]) => name)).size).toBe(seen.length);
    for (const name of ['disable-background-networking', 'disable-component-update', 'disable-domain-reliability', 'no-pings']) expect(seen.map(([n]) => n)).toContain(name);
    const features = seen.find(([name]) => name === 'disable-features')?.[1]?.split(',') ?? [];
    expect(features).toEqual(expect.arrayContaining(['OptimizationHints', 'MediaRouter', 'NetworkTimeServiceQuerying']));
    // A switch name is given without its dashes, and a feature list has no spaces: either mistake is silently ignored by Chromium.
    for (const [name] of seen) expect(name).toMatch(/^[a-z][a-z-]*$/);
    expect(features.join(',')).toMatch(/^[A-Za-z]+(,[A-Za-z]+)*$/);
    // The server spelling dictionaries come from is made unknown: a session asks for its dictionary as it is made,
    // before spell checking can be switched off for it.
    expect(DICTIONARY_HOSTS).toContain('redirector.gvt1.com');
    expect(seen.find(([name]) => name === 'host-resolver-rules')?.[1]).toBe('MAP redirector.gvt1.com ~NOTFOUND, MAP *.gvt1.com ~NOTFOUND');
  });

  it('switches spell checking off where it would fetch a dictionary (Windows, Linux) and leaves the system\'s own on macOS', () => {
    expect(spellCheckStaysOn('win32')).toBe(false);
    expect(spellCheckStaysOn('linux')).toBe(false);
    expect(spellCheckStaysOn('darwin')).toBe(true);
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const calls: boolean[] = [];
      quietSession({ setSpellCheckerEnabled: (enable) => void calls.push(enable) }, platform);
      expect(calls, platform).toEqual(platform === 'darwin' ? [] : [false]);
    }
  });

  it('tells Chromium, before anything else and on Windows and Linux alike, that its dictionaries are at a file address: a web address, even one on this computer, would go through its name resolver and set off its IPv6 test', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const calls: string[] = [];
      quietSession({ setSpellCheckerEnabled: (enable) => void calls.push(`enabled:${String(enable)}`), setSpellCheckerDictionaryDownloadURL: (url) => void calls.push(`url:${url}`) }, platform);
      expect(calls, platform).toEqual(platform === 'darwin' ? [] : [`url:${NO_DICTIONARY_URL}`, 'enabled:false']);
    }
    const url = new URL(NO_DICTIONARY_URL);
    expect(url.protocol).toBe('file:');
    expect(url.host).toBe('');
    // Chromium appends the dictionary's file name, so the address has to end in a slash.
    expect(NO_DICTIONARY_URL.endsWith('/')).toBe(true);
    // A session that refuses the address still has spell checking switched off.
    const after: boolean[] = [];
    quietSession({ setSpellCheckerEnabled: (enable) => void after.push(enable), setSpellCheckerDictionaryDownloadURL: () => { throw new Error('not supported'); } }, 'win32');
    expect(after).toEqual([false]);
  });

  it('a session that cannot take the setting does not stop the app from starting', () => {
    expect(() =>
      quietSession(
        {
          setSpellCheckerEnabled: () => {
            throw new Error('not supported');
          },
        },
        'win32',
      ),
    ).not.toThrow();
  });
});
