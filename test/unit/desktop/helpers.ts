import { join } from 'node:path';
import { createFakeDesktopDriver, readDesktopScenario } from '../../../src/main/desktop/fakeDriver';
import type { DesktopScenario, FakeDesktopDriver } from '../../../src/main/desktop/fakeDriver';
import { createDesktopService } from '../../../src/main/desktop/service';
import type { DesktopService } from '../../../src/main/desktop/service';
import type { ApprovalToken } from '../../../src/shared/approvals';
import type { AuditInput } from '../../../src/shared/audit';
import { canonicalJson } from '../../../src/shared/canonical';
import type { DesktopAccess } from '../../../src/shared/desktop';
import { Settings } from '../../../src/shared/settings';

export const SCENARIO_FILE = join(__dirname, '..', '..', 'fixtures', 'desktop', 'scenario.json');

export function scenario(): DesktopScenario {
  const read = readDesktopScenario(SCENARIO_FILE);
  if (read === null) throw new Error('the desktop scenario fixture could not be read');
  return read;
}

export const PASSWORD_VALUES = ['hunter2-SECRET-VALUE', '4321-PIN-VALUE', 'role-SECRET-VALUE'];

export interface Rig {
  driver: FakeDesktopDriver;
  service: DesktopService;
  audits: AuditInput[];
  /** Hashes handed out for pictures, with the bytes kept under them. */
  quarantined: Map<string, Uint8Array>;
  /** The owner's settings; a test changes them to stand for the owner changing them. */
  access: Record<string, DesktopAccess>;
  enabled: boolean;
  nowMs: number;
  /** What the inbox would give for a yes to exactly this payload. Good once. */
  approve(payload: unknown, botId?: string): ApprovalToken;
  verified: unknown[];
  settings(): Settings;
}

/**
 * The service on the scripted driver, with an inbox that behaves like the
 * real one where it matters here: a yes is a token for one payload, and it
 * is accepted once.
 */
export function rig(options: { ownProcessIds?: number[]; scenario?: DesktopScenario } = {}): Rig {
  const from = options.scenario ?? scenario();
  const driver = createFakeDesktopDriver(from);
  const issued = new Map<string, string>();
  let seq = 0;
  const out: Rig = {
    driver,
    audits: [],
    quarantined: new Map(),
    access: { ledger: 'interact', viewer: 'read', selfish: 'interact', elevate: 'interact', closed: 'interact' },
    enabled: true,
    nowMs: Date.parse('2026-12-05T10:00:00.000Z'),
    verified: [],
    settings: () =>
      Settings.parse({
        bots: [{ id: 'assistant', name: 'Assistant', tools: ['desktop_look', 'desktop_act'] }],
        desktop: { enabled: out.enabled, apps: Object.entries(out.access).map(([appId, access]) => ({ appId, access })) },
      }),
    approve(payload, botId = 'assistant') {
      seq += 1;
      const approvalId = `ap-${seq}`;
      issued.set(approvalId, canonicalJson(payload));
      return { approvalId, payloadHash: 'h', scope: 'allow-once', botId, grantedAt: '2026-12-05T10:00:00.000Z' } as ApprovalToken;
    },
    service: undefined as unknown as DesktopService,
  };
  out.service = createDesktopService({
    driver,
    manifests: from.manifests,
    settings: () => out.settings(),
    verifyApproval: (token, payload) => {
      out.verified.push(payload);
      const ok = issued.get(token.approvalId) === canonicalJson(payload);
      // Used up whether or not it fitted, as the real inbox does.
      issued.delete(token.approvalId);
      return ok;
    },
    quarantine: (bytes) => {
      const sha256 = `${out.quarantined.size + 1}`.padStart(64, 'a');
      out.quarantined.set(sha256, bytes);
      return Promise.resolve({ sha256 });
    },
    ownProcessIds: () => options.ownProcessIds ?? driver.ownProcessIds(),
    audit: {
      append: (entry) => {
        out.audits.push(entry);
        return Promise.resolve({ ...entry, seq: out.audits.length, at: '', prevHash: '', hash: '' });
      },
    },
    now: () => new Date(out.nowMs),
    log: () => undefined,
  });
  return out;
}
