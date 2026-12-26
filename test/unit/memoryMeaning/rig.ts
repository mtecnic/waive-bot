import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import { createBudgetMeter } from '../../../src/agent-host/budgets/meter';
import type { BudgetMeterHandle } from '../../../src/agent-host/budgets/meter';
import { createMeaningSearch } from '../../../src/agent-host/memory/meaning';
import type { MeaningDeps, MeaningSearch, MeaningWaits } from '../../../src/agent-host/memory/meaning';
import { createMemoryStore } from '../../../src/agent-host/memory/store';
import type { MemoryStoreHandle } from '../../../src/agent-host/memory/store';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import type { UsageEvent } from '../../../src/shared/budgets';
import type { MeaningStatus } from '../../../src/shared/meaning';
import { ProviderConfig, Settings } from '../../../src/shared/settings';
import { mockEmbeddings } from '../../fixtures/mockEmbeddings';
import type { MockEmbeddings } from '../../fixtures/mockEmbeddings';
import { removeTempDirAsync } from '../../fixtures/platform';

export const LOCAL = ProviderConfig.parse({ id: 'ollama', label: 'Ollama', adapter: 'ollama-chat', baseUrl: 'http://127.0.0.1:11434', auth: 'none', local: true });
export const HOSTED = ProviderConfig.parse({ id: 'hosted', label: 'Hosted AI', adapter: 'openai-chat', baseUrl: 'https://api.example.com/v1', auth: 'bearer', local: false });
export const LOCAL_MODEL = 'ollama/nomic-embed-text:latest';
export const HOSTED_MODEL = 'hosted/text-embedding-3-small';

/** Everything at once; a test that is about waiting sets its own. How long a search waits, and a lost folder is waited for, is left as built. */
const NO_WAITS: Omit<MeaningWaits, 'searchMs' | 'goneMs'> = { startMs: 0, changeMs: 0, lateMs: 5000, batchMs: 5000, retryMs: [3_600_000], politeMs: 0 };

export interface Rig {
  dir: string;
  service: MockEmbeddings;
  store: MemoryStoreHandle;
  meter: BudgetMeterHandle;
  used: UsageEvent[];
  meaning: MeaningSearch;
  statuses: MeaningStatus[];
  /** The models it asked to be switched off. The settings follow at once, as main sees to it. */
  switchedOff: string[];
  settings: Settings;
  /** Replaces the settings and tells the service, as the host does. */
  change(patch: (settings: Settings) => void): Promise<void>;
  /** Writes a memory file as another program would, and has it noticed. */
  put(scope: string, path: string, content: string): Promise<void>;
  /** A new run of the app on the same folder. */
  restart(over?: Partial<MeaningDeps>): Promise<void>;
  end(): Promise<void>;
}

export interface RigOptions extends Partial<Omit<MeaningDeps, 'waits'>> {
  waits?: Partial<MeaningWaits>;
  model?: string;
  files?: Record<string, string>;
  key?: string | null;
  start?: boolean;
}

/** Until that is so. Moves no clock, so it can be used in `withClock`; what never comes about ends with the time a test has. */
export async function until(so: () => boolean): Promise<void> {
  while (!so()) await new Promise((resolve) => setImmediate(resolve));
}

/** Whether a file is being read or written right now. Those take real time, more of it on a busy computer. */
const filesAreBusy = (): boolean => process.getActiveResourcesInfo().some((name) => name.startsWith('FSReq'));

/**
 * Runs with a clock of its own, so that hours pass in a moment. `pass` moves it on in steps and lets what that set
 * off (files, stand-in requests) come to an end after each, however long the files take: were the clock moved on
 * before that, the hours would hold less than they do. `put`, `change` and `settled` of the rig wait for the
 * real clock and are no use in here.
 */
export async function withClock(run: (pass: (ms: number, step?: number) => Promise<void>) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await run(async (ms, step = ms) => {
      for (let left = ms; left > 0; left -= step) {
        await vi.advanceTimersByTimeAsync(Math.min(step, left));
        for (let still = 0; still < 40; still = filesAreBusy() ? 0 : still + 1) await new Promise((resolve) => setImmediate(resolve));
      }
    });
  } finally {
    vi.useRealTimers();
  }
}

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const { waits, model, files, key = 'stand-in-key', start = true, ...over } = options;
  const dir = await mkdtemp(join(tmpdir(), 'waivebot-meaning-'));
  const memoryDir = join(dir, 'memory');
  const service = mockEmbeddings();
  const used: UsageEvent[] = [];
  const statuses: MeaningStatus[] = [];
  const switchedOff: string[] = [];
  const base = Settings.parse({ providers: [LOCAL, HOSTED], bots: ['books', 'mail'].map((id) => ({ id, name: id })), roles: { main: 'hosted/chat', ...(model !== undefined ? { memory: model } : {}) } });
  const now = (): Date => new Date(2026, 11, 25, 10, 0, 0);

  const put = async (scope: string, path: string, content: string): Promise<void> => {
    const file = join(memoryDir, scope, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
  };
  for (const [name, content] of Object.entries(files ?? {})) {
    const at = name.indexOf('/');
    await put(name.slice(0, at), name.slice(at + 1), content);
  }

  const build = (more: Partial<MeaningDeps>): { store: MemoryStoreHandle; meter: BudgetMeterHandle; meaning: MeaningSearch } => {
    const store = createMemoryStore(memoryDir, { openDb: openSqlite, now, onChange: (cleared) => meaning.memoryChanged(cleared) });
    const meter = createBudgetMeter({
      limits: () => self.settings.limits,
      botLimits: (id) => self.settings.bots.find((bot) => bot.id === id)?.limits,
      prices: () => self.settings.prices,
      providerIsLocal: (id) => self.settings.providers.find((p) => p.id === id)?.local === true,
      store: {
        append: (event) => {
          used.push(event);
          return Promise.resolve();
        },
        // What was used before a restart is read again, as from the files.
        readSince: () => Promise.resolve([...used]),
        flush: () => Promise.resolve(),
      },
      now,
      paused: () => self.settings.background.paused,
    });
    const meaning = createMeaningSearch({
      dir: memoryDir,
      words: store,
      openDb: openSqlite,
      settings: () => self.settings,
      access: (provider) => Promise.resolve({ apiKey: provider.auth === 'none' ? null : key, fetch: service.fetch }),
      meter,
      yieldToChat: () => Promise.resolve(),
      working: () => false,
      onStatus: (status) => statuses.push(status),
      switchOff: (model) => {
        switchedOff.push(model);
        const { memory: _ended, ...roles } = self.settings.roles;
        self.settings = { ...self.settings, roles };
        self.meaning.settingsChanged();
      },
      now,
      ...over,
      ...more,
      waits: { ...NO_WAITS, ...waits, ...more.waits },
    });
    return { store, meter, meaning };
  };

  const self: Rig = {
    dir: memoryDir,
    service,
    used,
    statuses,
    switchedOff,
    settings: base,
    ...({} as Pick<Rig, 'store' | 'meter' | 'meaning'>),
    async change(patch) {
      const next = structuredClone(self.settings);
      patch(next);
      self.settings = next;
      self.meaning.settingsChanged();
      await self.meaning.settled();
    },
    async put(scope, path, content) {
      await put(scope, path, content);
      self.meaning.memoryChanged();
      await self.meaning.settled();
    },
    async restart(more = {}) {
      await self.meaning.stop();
      self.meaning.close();
      self.store.close();
      Object.assign(self, build(more));
      self.meaning.start();
      await self.meaning.settled();
    },
    async end() {
      await self.meaning.stop();
      self.meaning.close();
      self.store.close();
      await removeTempDirAsync(dir);
    },
  };
  Object.assign(self, build({}));
  if (start) {
    self.meaning.start();
    await self.meaning.settled();
  }
  return self;
}
