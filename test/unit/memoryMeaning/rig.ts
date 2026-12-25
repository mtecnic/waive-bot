import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

export const LOCAL = ProviderConfig.parse({ id: 'ollama', label: 'Ollama', adapter: 'ollama-chat', baseUrl: 'http://127.0.0.1:11434', auth: 'none', local: true });
export const HOSTED = ProviderConfig.parse({ id: 'hosted', label: 'Hosted AI', adapter: 'openai-chat', baseUrl: 'https://api.example.com/v1', auth: 'bearer', local: false });
export const LOCAL_MODEL = 'ollama/nomic-embed-text:latest';
export const HOSTED_MODEL = 'hosted/text-embedding-3-small';

/** Everything at once; a test that is about waiting sets its own. How long a search waits is left as built. */
const NO_WAITS: Omit<MeaningWaits, 'searchMs'> = { startMs: 0, changeMs: 0, lateMs: 5000, batchMs: 5000, retryMs: [3_600_000], politeMs: 0 };

export interface Rig {
  dir: string;
  service: MockEmbeddings;
  store: MemoryStoreHandle;
  meter: BudgetMeterHandle;
  used: UsageEvent[];
  meaning: MeaningSearch;
  statuses: MeaningStatus[];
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

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const { waits, model, files, key = 'stand-in-key', start = true, ...over } = options;
  const dir = await mkdtemp(join(tmpdir(), 'waivebot-meaning-'));
  const memoryDir = join(dir, 'memory');
  const service = mockEmbeddings();
  const used: UsageEvent[] = [];
  const statuses: MeaningStatus[] = [];
  const base = Settings.parse({ providers: [LOCAL, HOSTED], roles: { main: 'hosted/chat', ...(model !== undefined ? { memory: model } : {}) } });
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
    const store = createMemoryStore(memoryDir, { openDb: openSqlite, now, onChange: () => meaning.memoryChanged() });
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
        readSince: () => Promise.resolve([]),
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
      await rm(dir, { recursive: true, force: true });
    },
  };
  Object.assign(self, build({}));
  if (start) {
    self.meaning.start();
    await self.meaning.settled();
  }
  return self;
}
