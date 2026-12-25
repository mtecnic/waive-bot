import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeChangedParts, SettingsStore } from '../../src/main/settingsStore';
import { Settings } from '../../src/shared/settings';

const DEFAULTS = Settings.parse({});

function withProvider(id: string): Settings {
  return Settings.parse({
    providers: [
      {
        id,
        label: id,
        adapter: 'openai-chat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        auth: 'none',
        local: true,
      },
    ],
  });
}

describe('SettingsStore', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-settings-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns defaults when no file exists and writes nothing', async () => {
    const store = new SettingsStore(dir);
    expect(await store.load()).toEqual(DEFAULTS);
    expect(store.get()).toEqual(DEFAULTS);
    expect(await readdir(dir)).toEqual([]);
  });

  it('round-trips through a new instance', async () => {
    const store = new SettingsStore(dir);
    await store.load();
    const next = withProvider('ollama');
    next.ui.sendKey = 'ctrl-enter';
    next.roles.main = 'ollama/qwen3:8b';
    expect(await store.set(next)).toEqual(next);
    expect(store.get()).toEqual(next);

    const reopened = new SettingsStore(dir);
    expect(await reopened.load()).toEqual(next);
  });

  it('treats a settings file from before first-run setup existed as already set up', async () => {
    const legacy = {
      version: 1,
      providers: [
        { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true, compat: {}, enabled: true },
      ],
      roles: { main: 'ollama/qwen3:8b' },
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: true },
    };
    await writeFile(join(dir, 'settings.json'), JSON.stringify(legacy));
    const store = new SettingsStore(dir);
    const loaded = await store.load();
    expect(loaded.onboarding.status).toBe('done');
    expect(loaded.integrations.discord.enabled).toBe(false);
    expect(loaded.providers).toHaveLength(1);
    // Not quarantined: the old file is valid.
    expect(await readdir(dir)).toEqual(['settings.json']);

    // Once saved the state is explicit and survives a later change of mind.
    await store.set({ ...loaded, onboarding: { ...loaded.onboarding, status: 'in-progress' } });
    expect((await new SettingsStore(dir).load()).onboarding.status).toBe('in-progress');
  });

  it('starts first run for a new profile and for a file with no model chosen', async () => {
    expect((await new SettingsStore(dir).load()).onboarding.status).toBe('new');
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ version: 1, providers: [], roles: {} }));
    expect((await new SettingsStore(dir).load()).onboarding.status).toBe('new');
  });

  it('applies schema defaults to partial input', async () => {
    const store = new SettingsStore(dir);
    const saved = await store.set({ ui: { sendKey: 'ctrl-enter' } });
    expect(saved.ui).toEqual({ sendKey: 'ctrl-enter', autoScroll: true, simpleMode: true });
    expect(saved.providers).toEqual([]);
  });

  it('rejects invalid settings and keeps the previous value and file', async () => {
    const store = new SettingsStore(dir);
    const good = await store.set(withProvider('ollama'));
    const before = await readFile(join(dir, 'settings.json'), 'utf8');
    const listener = vi.fn();
    store.onChange(listener);

    await expect(store.set({ providers: [{ id: 'Not Valid!' }] })).rejects.toThrow();
    await expect(store.set('nonsense')).rejects.toThrow();
    await expect(store.set({ version: 99 })).rejects.toThrow();

    expect(store.get()).toEqual(good);
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it('quarantines a corrupt file and falls back to defaults', async () => {
    await writeFile(join(dir, 'settings.json'), '{"providers": [');
    const store = new SettingsStore(dir);
    expect(await store.load()).toEqual(DEFAULTS);
    expect((await readdir(dir)).sort()).toEqual(['settings.json.bad-1']);
    expect(await readFile(join(dir, 'settings.json.bad-1'), 'utf8')).toBe('{"providers": [');
  });

  it('quarantines a schema-invalid file under the next free number', async () => {
    await writeFile(join(dir, 'settings.json.bad-1'), 'older');
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ version: 1, providers: 'nope' }));
    const store = new SettingsStore(dir);
    expect(await store.load()).toEqual(DEFAULTS);
    expect((await readdir(dir)).sort()).toEqual(['settings.json.bad-1', 'settings.json.bad-2']);
    expect(await readFile(join(dir, 'settings.json.bad-1'), 'utf8')).toBe('older');

    // The store stays usable after recovery.
    await store.set(withProvider('lmstudio'));
    expect(await new SettingsStore(dir).load()).toEqual(withProvider('lmstudio'));
  });

  it('says nothing at start-up when the settings were fine or simply absent', async () => {
    const fresh = new SettingsStore(dir);
    await fresh.load();
    expect(fresh.notices()).toEqual([]);

    await fresh.set(withProvider('ollama'));
    const reopened = new SettingsStore(dir);
    await reopened.load();
    expect(reopened.notices()).toEqual([]);
  });

  it('tells the user when a file that is not JSON was set aside', async () => {
    await writeFile(join(dir, 'settings.json'), 'not json at all');
    const store = new SettingsStore(dir);
    await store.load();
    const notices = store.notices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('settings.json.bad-1');
    expect(notices[0]).toMatch(/Nothing was deleted/);
    // The path of the profile folder is not something to show.
    expect(notices[0]).not.toContain(dir);
  });

  it('sets aside a file that is valid JSON but fails the schema, keeps it byte for byte, and says so', async () => {
    const invalid = JSON.stringify({ version: 2, providers: [{ id: 'ollama' }], bots: 'none' });
    await writeFile(join(dir, 'settings.json'), invalid);
    const store = new SettingsStore(dir);
    expect(await store.load()).toEqual(DEFAULTS);
    expect((await readdir(dir)).sort()).toEqual(['settings.json.bad-1']);
    expect(await readFile(join(dir, 'settings.json.bad-1'), 'utf8')).toBe(invalid);
    expect(store.notices()).toHaveLength(1);
    expect(store.notices()[0]).toContain('settings.json.bad-1');
  });

  it('sets aside a file written by a newer version instead of rewriting it', async () => {
    const newer = JSON.stringify({ version: 9, providers: [], somethingNew: true });
    await writeFile(join(dir, 'settings.json'), newer);
    const store = new SettingsStore(dir);
    expect((await store.load()).version).toBe(8);
    expect(await readFile(join(dir, 'settings.json.bad-1'), 'utf8')).toBe(newer);
    expect(store.notices()).toHaveLength(1);
  });

  it('upgrades a version 1 file in place the next time it is saved, without setting it aside', async () => {
    const v1 = { version: 1, providers: [], roles: {}, ui: { sendKey: 'enter', autoScroll: true, simpleMode: true } };
    await writeFile(join(dir, 'settings.json'), JSON.stringify(v1));
    const store = new SettingsStore(dir);
    const loaded = await store.load();
    expect(loaded.version).toBe(8);
    expect(loaded.bots.map((b) => b.id)).toEqual(['assistant']);
    expect(store.notices()).toEqual([]);
    expect(await readdir(dir)).toEqual(['settings.json']);

    await store.set(loaded);
    const onDisk = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')) as { version: number; bots: unknown[] };
    expect(onDisk.version).toBe(8);
    expect(onDisk.bots).toHaveLength(1);
  });

  it('"Send approval requests from all my bots to my Discord DMs" survives a save only while the owner mark is the same approved account as before it', async () => {
    const ME = '600000000000000001';
    const OTHER = '600000000000000002';
    const discordOf = (s: Settings) => s.integrations.discord;
    const withDiscord = (s: Settings, change: Record<string, unknown>): Settings => Settings.parse({ ...s, integrations: { ...s.integrations, discord: { ...discordOf(s), ...change } } });
    const store = new SettingsStore(dir);
    await store.load();
    // Mark and switch in one save: the mark is new in that save, so the switch stays off.
    let now = await store.set(withDiscord(DEFAULTS, { enabled: true, allowedUserIds: [ME, OTHER], ownerUserId: ME, approvalsInDm: true }));
    expect(discordOf(now)).toMatchObject({ ownerUserId: ME, approvalsInDm: false });
    // With the mark already saved, the switch can be turned on, by any of the three ways to save.
    now = await store.update((current) => withDiscord(current, { approvalsInDm: true }));
    expect(discordOf(now).approvalsInDm).toBe(true);
    // An unrelated save leaves it on.
    now = await store.update((current) => ({ ...current, ui: { ...current.ui, sendKey: 'ctrl-enter' } }));
    expect(discordOf(now).approvalsInDm).toBe(true);
    // The mark moves, whoever saves it and whatever they say about the switch: off.
    const moved = await store.merge(withDiscord(now, { ownerUserId: OTHER, approvalsInDm: true }), now);
    expect(discordOf(moved)).toMatchObject({ ownerUserId: OTHER, approvalsInDm: false });
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).integrations.discord.approvalsInDm).toBe(false);
    // On for the new account, then that account is taken off the approved list, or the mark is taken away: off.
    now = await store.update((current) => withDiscord(current, { approvalsInDm: true }));
    expect(discordOf(now).approvalsInDm).toBe(true);
    expect(discordOf(await store.update((current) => withDiscord(current, { allowedUserIds: [ME] }))).approvalsInDm).toBe(false);
    await store.update((current) => withDiscord(current, { allowedUserIds: [ME, OTHER] }));
    now = await store.update((current) => withDiscord(current, { approvalsInDm: true }));
    const { ownerUserId: _gone, ...unmarked } = discordOf(now);
    expect(discordOf(await store.set(Settings.parse({ ...now, integrations: { ...now.integrations, discord: unmarked } }))).approvalsInDm).toBe(false);
    // Whoever listens is told what was really saved.
    const seen: boolean[] = [];
    store.onChange((s) => seen.push(discordOf(s).approvalsInDm));
    await store.update((current) => withDiscord(current, { ownerUserId: ME, approvalsInDm: true }));
    expect(seen).toEqual([false]);
  });

  it('switches finding by meaning off in the same save that moves its service, by any of the three ways to save', async () => {
    const at = (baseUrl: string, memory?: string): Settings => {
      const made = withProvider('ollama');
      return Settings.parse({ ...made, providers: made.providers.map((p) => ({ ...p, baseUrl })), roles: memory === undefined ? {} : { memory } });
    };
    const [HERE, THERE] = ['http://127.0.0.1:11434/v1', 'http://192.168.1.20:11434/v1'];
    const store = new SettingsStore(dir);
    await store.load();
    const seen: [string, string | undefined][] = [];
    store.onChange((s) => seen.push([s.providers[0]!.baseUrl, s.roles.memory]));
    const on = at(HERE, 'ollama/embed');
    const moved = at(THERE, 'ollama/embed');
    for (const save of [() => store.set(moved), () => store.update(() => moved), () => store.merge(moved, on)]) {
      await store.set(at(HERE));
      expect((await store.set(on)).roles.memory).toBe('ollama/embed');
      seen.length = 0;
      expect((await save()).roles.memory).toBeUndefined();
      // Told once, and never with both the new address and the old yes. The file says the same.
      expect(seen).toEqual([[THERE, undefined]]);
      expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))).toMatchObject({ providers: [{ baseUrl: THERE }], roles: {} });
      expect(store.get().roles.memory).toBeUndefined();
    }
    // Chosen again, it holds.
    expect((await store.merge(moved, at(THERE))).roles.memory).toBe('ollama/embed');
  });

  it('takes no choice for finding by meaning from a page that still showed the old address', async () => {
    const store = new SettingsStore(dir);
    await store.load();
    const shown = await store.set(withProvider('ollama'));
    await store.update((current) => ({ ...current, providers: current.providers.map((p) => ({ ...p, baseUrl: 'http://192.168.1.20:11434/v1' })) }));
    const saved = await store.merge({ ...shown, roles: { memory: 'ollama/embed' } }, shown);
    expect(saved.roles.memory).toBeUndefined();
    expect(saved.providers[0]?.baseUrl).toBe('http://192.168.1.20:11434/v1');
  });

  it('leaves no temp files behind', async () => {
    const store = new SettingsStore(dir);
    await store.set(withProvider('a'));
    await store.set(withProvider('b'));
    expect(await readdir(dir)).toEqual(['settings.json']);
  });

  it('notifies subscribers after a write and stops after unsubscribe', async () => {
    const store = new SettingsStore(dir);
    const seen: Settings[] = [];
    const off = store.onChange((s) => seen.push(s));
    store.onChange(() => {
      throw new Error('a faulty listener must not break the write');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const first = await store.set(withProvider('a'));
    off();
    await store.set(withProvider('b'));
    errors.mockRestore();

    expect(seen).toEqual([first]);
    expect(store.get()).toEqual(withProvider('b'));
  });

  it('serializes concurrent writes: last call wins and the file stays valid', async () => {
    const store = new SettingsStore(dir);
    const order: string[] = [];
    store.onChange((s) => order.push(s.providers[0]?.id ?? ''));

    const ids = Array.from({ length: 25 }, (_, i) => `p-${i}`);
    await Promise.all(ids.map((id) => store.set(withProvider(id))));

    expect(order).toEqual(ids);
    expect(store.get()).toEqual(withProvider('p-24'));
    const onDisk: unknown = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
    expect(Settings.parse(onDisk)).toEqual(withProvider('p-24'));
    expect(await readdir(dir)).toEqual(['settings.json']);
  });
  describe('changes made at the same moment', () => {
    it('update is given what every earlier write left behind, so two changes to different parts both hold', async () => {
      const store = new SettingsStore(dir);
      await store.load();
      // Both asked for before either is on disk: the second must not be worked out from the settings as they
      // were before the first. (Each used to be `set({ ...get(), part })`, and the later one undid the earlier.)
      const first = store.update((current) => ({ ...current, providers: withProvider('ollama').providers }));
      const second = store.update((current) => ({ ...current, ui: { ...current.ui, sendKey: 'ctrl-enter' } }));
      await Promise.all([first, second]);
      expect(store.get().providers.map((p) => p.id)).toEqual(['ollama']);
      expect(store.get().ui.sendKey).toBe('ctrl-enter');
      expect(Settings.parse(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')))).toEqual(store.get());
    });

    it('update rejects and changes nothing when the change is invalid or throws, and later writes still run', async () => {
      const store = new SettingsStore(dir);
      const good = await store.set(withProvider('ollama'));
      const listener = vi.fn();
      store.onChange(listener);
      await expect(store.update(() => ({ version: 99 }))).rejects.toThrow();
      await expect(store.update(() => { throw new Error('no'); })).rejects.toThrow('no');
      expect(store.get()).toEqual(good);
      expect(listener).not.toHaveBeenCalled();
      await store.update((current) => ({ ...current, ui: { ...current.ui, autoScroll: false } }));
      expect(store.get().ui.autoScroll).toBe(false);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('a page that saves a copy from a moment ago changes only what it changed: what was added meanwhile stays', async () => {
      const store = new SettingsStore(dir);
      const base = await store.load();
      // The app adds a provider (as it adds a mailbox after a sign-in) while the page still holds the older copy...
      const added = store.update((current) => ({ ...current, providers: withProvider('ollama').providers }));
      // ...and the page saves that older copy with one part of its own changed.
      const saved = store.merge({ ...base, ui: { ...base.ui, sendKey: 'ctrl-enter' } }, base);
      await Promise.all([added, saved]);
      expect(store.get().providers.map((p) => p.id)).toEqual(['ollama']);
      expect(store.get().ui.sendKey).toBe('ctrl-enter');
      // Saved whole, the same copy would have taken the provider away again: that is what `set` means.
      await store.set({ ...base, ui: { ...base.ui, sendKey: 'ctrl-enter' } });
      expect(store.get().providers).toEqual([]);
    });

    it('two changes to the same part, the second made before the first one’s answer came back, both hold (a site added, then "keep sign-ins")', async () => {
      const store = new SettingsStore(dir);
      const base = await store.load();
      // The page adds a site; before the answer is back it flips a switch in the same part, from the copy without the site.
      const added = store.merge({ ...base, browser: { ...base.browser, allowedHosts: ['shop.example'] } }, base);
      const switched = store.merge({ ...base, browser: { ...base.browser, keepSignIns: !base.browser.keepSignIns } }, base);
      await Promise.all([added, switched]);
      expect(store.get().browser.allowedHosts).toEqual(['shop.example']);
      expect(store.get().browser.keepSignIns).toBe(!base.browser.keepSignIns);
      // A list is one part: the page that changed it wins it whole. A part removed inside an object is removed.
      const now = store.get();
      expect(mergeChangedParts(now, { ...base, browser: { ...base.browser, allowedHosts: ['other.example'] } }, base).browser.allowedHosts).toEqual(['other.example']);
      const loose = (value: object): Settings => value as Settings;
      expect(mergeChangedParts(loose({ a: { x: 1, y: 2, z: 3 } }), loose({ a: { x: 1, z: 4 } }), loose({ a: { x: 1, y: 2, z: 3 } }))).toEqual({ a: { x: 1, z: 4 } });
      expect(mergeChangedParts(loose({ a: { x: 9, y: 2 } }), loose({ a: { x: 1, y: 5 } }), loose({ a: { x: 1, y: 2 } }))).toEqual({ a: { x: 9, y: 5 } });
      // Not an object on every side: taken whole.
      expect(mergeChangedParts(loose({ a: 'text' }), loose({ a: { x: 1 } }), loose({ a: { x: 2 } }))).toEqual({ a: { x: 1 } });
    });

    it('merge takes a part the page emptied or changed back, and rejects a copy that is not settings', async () => {
      const store = new SettingsStore(dir);
      const base = await store.set(withProvider('ollama'));
      await store.merge({ ...base, providers: [] }, base);
      expect(store.get().providers).toEqual([]);
      await expect(store.merge({ ...base, version: 99 }, base)).rejects.toThrow();
      await expect(store.merge(base, 'nonsense')).rejects.toThrow();
      const current = withProvider('p1');
      expect(mergeChangedParts(current, DEFAULTS, DEFAULTS)).toEqual(current);
      expect(mergeChangedParts(current, withProvider('p2'), DEFAULTS).providers.map((p) => p.id)).toEqual(['p2']);
    });
  });
});
