import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthService } from '../../../src/main/oauth/oauthService';
import type { OAuthDeps, OAuthService } from '../../../src/main/oauth/oauthService';
import type { TestOAuthOverrides } from '../../../src/main/testOverrides';
import { Vault } from '../../../src/main/vault';
import type { Cipher } from '../../../src/main/vault';
import type { AuditInput } from '../../../src/shared/audit';
import { Settings } from '../../../src/shared/settings';
import { MOCK_CLIENT_ID } from '../../fixtures/mockOAuth';
import type { MockOAuth } from '../../fixtures/mockOAuth';

/** Reversible and obviously not encryption: enough to prove what is and is not handed to the vault. */
export class FakeCipher implements Cipher {
  up = true;
  isAvailable(): Promise<boolean> {
    return Promise.resolve(this.up);
  }
  encrypt(plain: string): Promise<Buffer> {
    return Promise.resolve(Buffer.from([...plain].reverse().join(''), 'utf8'));
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    return Promise.resolve({ value: [...data.toString('utf8')].reverse().join(''), shouldReEncrypt: false });
  }
}

export interface Rig {
  dir: string;
  cipher: FakeCipher;
  vault: Vault;
  audit: AuditInput[];
  opened: string[];
  fetched: string[];
  settings: Settings;
  service: OAuthService;
  deps: OAuthDeps;
  cleanup(): Promise<void>;
}

export function settingsWith(over: Record<string, unknown> = {}): Settings {
  return Settings.parse({
    bots: [
      { id: 'reader', name: 'Reader', tools: ['mail_search'] },
      { id: 'clerk', name: 'Clerk', tools: ['mail_send'] },
    ],
    integrations: { oauth: { google: { clientId: MOCK_CLIENT_ID }, microsoft: { clientId: MOCK_CLIENT_ID } } },
    ...over,
  });
}

/** The service as main builds it, pointed at the stand-in sign-in server, with a "browser" the test drives. */
export async function rig(mock: MockOAuth | null, options: { settings?: Settings; overrides?: TestOAuthOverrides | null; timeouts?: OAuthDeps['timeouts']; now?: () => Date } = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'waivebot-oauth-'));
  const cipher = new FakeCipher();
  const vault = new Vault(dir, cipher);
  const audit: AuditInput[] = [];
  const opened: string[] = [];
  const fetched: string[] = [];
  const out = { settings: options.settings ?? settingsWith() };
  const overrides: TestOAuthOverrides | undefined =
    options.overrides === null
      ? undefined
      : (options.overrides ?? (mock === null ? undefined : { endpoints: { google: mock.endpoints, microsoft: mock.microsoftEndpoints }, browser: 'fetch' }));
  const deps: OAuthDeps = {
    settings: () => out.settings,
    vault,
    openExternal: (url) => (opened.push(url), Promise.resolve()),
    fetch: ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      fetched.push(String(input));
      return fetch(input, init);
    }) as typeof fetch,
    now: options.now ?? (() => new Date()),
    audit: { append: (entry) => (audit.push(entry), Promise.resolve()) },
    ...(overrides !== undefined ? { overrides } : {}),
    ...(options.timeouts !== undefined ? { timeouts: options.timeouts } : {}),
  };
  const service = createOAuthService(deps);
  return {
    dir,
    cipher,
    vault,
    audit,
    opened,
    fetched,
    get settings() {
      return out.settings;
    },
    set settings(next: Settings) {
      out.settings = next;
    },
    service,
    deps,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

export const READ_ONLY = { organise: false, send: false, calendar: false };
