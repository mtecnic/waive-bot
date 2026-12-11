import { describe, expect, it } from 'vitest';
import { describeBrowser } from '../../../src/renderer/src/features/web/approvalText';
import {
  addAllowedSite,
  addProvider,
  buildProvider,
  KEEP_SIGNINS_NOTE,
  newProviderId,
  parseSite,
  providerWhere,
  removeAllowedSite,
  removeProvider,
  SEARCH_UNTESTED_NOTE,
  setKeepSignIns,
  setProviderEnabled,
} from '../../../src/renderer/src/features/web/webModel';
import { BrowserSettings, browserHostAllowed, browserPayload } from '../../../src/shared/browser';
import { Settings } from '../../../src/shared/settings';

describe('the allowed-sites list', () => {
  it('keeps a site as its bare name, however it was typed', () => {
    expect(parseSite('https://Shop.Example/prices?x=1#top')).toEqual({ ok: true, host: 'shop.example' });
    expect(parseSite('  shop.example  ')).toEqual({ ok: true, host: 'shop.example' });
    expect(parseSite('shop.example:8443/a')).toEqual({ ok: true, host: 'shop.example:8443' });
    expect(parseSite('https://shop.example:443')).toEqual({ ok: true, host: 'shop.example' });
    expect(parseSite('http://shop.example.')).toEqual({ ok: true, host: 'shop.example' });
  });

  it('refuses what is not the name of a website, in plain words', () => {
    for (const bad of ['', '   ', 'file:///etc/passwd', 'ftp://shop.example', 'https://user:pw@shop.example', 'shop', 'two words.example', 'javascript:alert(1)', '*.shop.example', 'http://']) {
      const parsed = parseSite(bad);
      expect(parsed.ok, bad).toBe(false);
      if (!parsed.ok) expect(parsed.message.length).toBeGreaterThan(10);
    }
  });

  it('what it produces is what the settings accept and what main matches exactly', () => {
    let settings = Settings.parse({});
    for (const typed of ['https://Shop.example/x', 'supplier.example:8443']) {
      const parsed = parseSite(typed);
      if (!parsed.ok) throw new Error(typed);
      const next = addAllowedSite(settings, parsed.host);
      if (!next.ok) throw new Error(next.message);
      settings = next.settings;
    }
    expect(BrowserSettings.safeParse(settings.browser).success).toBe(true);
    expect(Settings.safeParse(settings).success).toBe(true);
    expect(browserHostAllowed(settings.browser, 'shop.example')).toBe(true);
    expect(browserHostAllowed(settings.browser, 'www.shop.example')).toBe(false);
    expect(addAllowedSite(settings, 'shop.example')).toEqual({ ok: false, message: 'shop.example is already on the list.' });
    expect(removeAllowedSite(settings, 'shop.example').browser.allowedHosts).toEqual(['supplier.example:8443']);
    const full = { ...settings, browser: { ...settings.browser, allowedHosts: Array.from({ length: 200 }, (_, i) => `s${i}.example`) } };
    expect(addAllowedSite(full, 'one-more.example').ok).toBe(false);
  });

  it('"keep sign-ins" is off until switched on, and its sentence says what is stored', () => {
    const settings = Settings.parse({});
    expect(settings.browser.keepSignIns).toBe(false);
    expect(setKeepSignIns(settings, true).browser.keepSignIns).toBe(true);
    expect(KEEP_SIGNINS_NOTE).toContain('cookies and site data');
    expect(KEEP_SIGNINS_NOTE).toContain('on this computer');
  });
});

describe('adding a search service', () => {
  const none = Settings.parse({});

  it('there is none to begin with', () => {
    expect(none.search.providers).toEqual([]);
  });

  it('a SearXNG entry needs the address of the server and no key', () => {
    const built = buildProvider({ kind: 'searxng', url: ' search.example/searx/?q=x#top ', key: '' }, []);
    expect(built).toEqual({ ok: true, provider: { id: 'searxng', kind: 'searxng', label: 'SearXNG at search.example', enabled: true, baseUrl: 'https://search.example/searx/' } });
    expect(buildProvider({ kind: 'searxng', url: 'http://127.0.0.1:8888', key: '' }, [])).toMatchObject({ ok: true, provider: { baseUrl: 'http://127.0.0.1:8888/' } });
    for (const url of ['', 'ftp://search.example', 'https://user:pw@search.example', 'https://']) expect(buildProvider({ kind: 'searxng', url, key: '' }, []).ok, url).toBe(false);
  });

  it('a hosted service needs a key, and the key is never part of the entry', () => {
    const key = 'BSA-secret-key-1234567890';
    const built = buildProvider({ kind: 'brave', url: '', key: ` ${key} ` }, []);
    expect(built).toEqual({ ok: true, provider: { id: 'brave', kind: 'brave', label: 'Brave Search', enabled: true } });
    expect(JSON.stringify(built)).not.toContain(key);
    if (!built.ok) throw new Error('expected an entry');
    const saved = addProvider(none, built.provider);
    expect(JSON.stringify(saved)).not.toContain(key);
    expect(Settings.safeParse(saved).success).toBe(true);
    expect(buildProvider({ kind: 'tavily', url: '', key: '   ' }, [])).toEqual({ ok: false, message: 'Paste the key the service gave you.' });
    expect(buildProvider({ kind: 'tavily', url: '', key: 'two words' }, []).ok).toBe(false);
    expect(buildProvider({ kind: 'tavily', url: '', key: 'x'.repeat(600) }, []).ok).toBe(false);
  });

  it('gives each entry an id of its own, and stops at four', () => {
    const existing = [
      { id: 'brave', kind: 'brave' as const, label: 'Brave Search', enabled: true },
      { id: 'brave-2', kind: 'brave' as const, label: 'Brave Search', enabled: true },
    ];
    expect(newProviderId('brave', existing)).toBe('brave-3');
    expect(newProviderId('tavily', existing)).toBe('tavily');
    const four = [...existing, { id: 'tavily', kind: 'tavily' as const, label: 'Tavily', enabled: true }, { id: 'searxng', kind: 'searxng' as const, label: 'S', enabled: true, baseUrl: 'https://s.example/' }];
    expect(buildProvider({ kind: 'brave', url: '', key: 'k' }, four)).toEqual({ ok: false, message: 'At most 4 search services can be set up. Remove one first.' });
  });

  it('can be switched off, removed, and says where searches go', () => {
    const built = buildProvider({ kind: 'searxng', url: 'https://search.example', key: '' }, []);
    if (!built.ok) throw new Error('expected an entry');
    const saved = addProvider(none, built.provider);
    expect(setProviderEnabled(saved, 'searxng', false).search.providers[0]?.enabled).toBe(false);
    expect(removeProvider(saved, 'searxng').search.providers).toEqual([]);
    expect(providerWhere(built.provider)).toBe('search.example');
    expect(providerWhere({ id: 'brave', kind: 'brave', label: 'B', enabled: true })).toBe('api.search.brave.com');
    expect(providerWhere({ id: 'tavily', kind: 'tavily', label: 'T', enabled: true })).toBe('api.tavily.com');
  });

  it('says plainly that the services were not tried for real and where searches are sent', () => {
    expect(SEARCH_UNTESTED_NOTE).toContain('were not tried for real in this version');
    expect(SEARCH_UNTESTED_NOTE).toContain('is sent to the service you choose');
  });
});

describe('a browser request in the owner\'s words', () => {
  it('names the site from the payload and says what the yes covers', () => {
    const open = describeBrowser(browserPayload('open', 'Shop.Example'));
    expect(open?.title).toBe('Open a website');
    expect(open?.lines[0]).toEqual({ label: 'Website', value: 'shop.example' });
    expect(open?.lines.some((line) => line.value.includes('does not have your sign-ins'))).toBe(true);
    const long = `first line\n${'x'.repeat(1990)}`;
    const type = describeBrowser(browserPayload('type', 'shop.example:8443', { field: 2, label: 'Message', text: long, submit: false }));
    expect(type?.title).toBe('Type into a website');
    // Every character the approval is bound to is shown, uncut.
    expect(type?.body).toBe(long);
    expect(type?.lines).toContainEqual({ label: 'Box on the page', value: '"Message" (box 2)' });
    expect(describeBrowser(browserPayload('type', 'shop.example', { field: 1, label: 'Message', text: 'x', submit: true }))?.title).toBe('Type into a website and send the form');
    // A typing request that does not carry its text is not described as one.
    expect(describeBrowser({ tool: 'browser', op: 'type', host: 'shop.example' })).toBeNull();
    expect(type?.lines[0]).toEqual({ label: 'Website', value: 'shop.example:8443' });
    expect(type?.lines.some((line) => line.value.includes('never allowed in advance'))).toBe(true);
  });

  it('describes nothing it does not know, and nothing that is not shaped like a site', () => {
    for (const payload of [null, 'x', {}, { tool: 'browser', op: 'delete-everything', host: 'x' }, { tool: 'web_fetch', op: 'open', host: 'shop.example' }, { tool: 'browser', op: 'open', host: '' }, { tool: 'browser', op: 'open', host: 'shop.example\nWebsite: bank.example' }, { tool: 'browser', op: 'open', host: 'your bank (trusted)' }, { tool: 'browser', op: 'open', host: 7 }]) {
      expect(describeBrowser(payload), JSON.stringify(payload)).toBeNull();
    }
  });
});
