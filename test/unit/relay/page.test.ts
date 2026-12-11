import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LIMIT_KEYS, PLAN_LIMITS, createUsageMeter } from '../../../src/main/relay/planLimits';
import { FEATURE_WORDS, RELAY_PAGE_COPY, planLineText, statusText } from '../../../src/renderer/src/features/relay/model';
import { RelayFeatures } from '../../../src/shared/relay';
import type { RelayStatus } from '../../../src/shared/relay';

const FREE = { tier: 'free' as const, valid: true, reason: 'No licence is entered. Everything in this app works without one.', grandfathered: false };

describe('the relay panel', () => {
  it('says plainly that the service does not exist', () => {
    const status: RelayStatus = { available: false, state: 'unavailable', message: 'x', peers: [], licence: FREE, features: RelayFeatures.parse({}) };
    expect(statusText(status)).toBe(RELAY_PAGE_COPY.none);
    expect(RELAY_PAGE_COPY.none).toMatch(/There is no relay service yet/);
    expect(RELAY_PAGE_COPY.none).toMatch(/Everything in this app works without one/);
    expect(RELAY_PAGE_COPY.never).toMatch(/never answer an approval/);
    expect(statusText({ ...status, available: true, state: 'online', message: 'Connected to the relay.' })).toBe('Connected to the relay.');
  });

  it('the plan lines on the page are the table: the numbers shown are the numbers enforced', async () => {
    const meter = createUsageMeter({ file: '/nonexistent/waivebot/usage.json', now: () => new Date('2026-12-05T10:00:00Z'), log: () => undefined });
    for (const plan of ['free', 'pro', 'team'] as const) {
      const lines = await meter.lines(plan, { pairedDevices: 1 });
      expect(lines.map((line) => line.key)).toEqual([...LIMIT_KEYS]);
      for (const line of lines) {
        const limit = PLAN_LIMITS[plan][line.key as (typeof LIMIT_KEYS)[number]];
        expect(line.limit).toBe(limit);
        const text = planLineText(line);
        if (limit === 0) expect(text).toBe(`${line.label}: not part of this plan.`);
        else if (limit !== null) expect(text).toBe(`${line.label}: ${String(line.used)} of ${limit.toLocaleString('en-US')}.`);
      }
    }
    expect(planLineText({ key: 'pairedDevices', label: 'Paired devices', limit: 3, used: 3, grandfathered: true })).toBe('Paired devices: 3 of 3. You keep what you already had; no more can be added.');
    expect(planLineText({ key: 'k', label: 'Things', limit: null, used: 1200, grandfathered: false })).toBe('Things: 1,200 so far, with no limit.');
  });

  it('no plan number is written into the page or its words', () => {
    for (const file of ['RelayPanel.tsx', 'model.ts']) {
      const source = readFileSync(new URL(`../../../src/renderer/src/features/relay/${file}`, import.meta.url), 'utf8');
      const numbers = new Set(Object.values(PLAN_LIMITS).flatMap((limits) => Object.values(limits)).filter((n): n is number => n !== null && n >= 10));
      for (const n of numbers) {
        expect(source, `${file} ${String(n)}`).not.toContain(String(n));
        expect(source, `${file} ${String(n)}`).not.toContain(n.toLocaleString('en-US'));
      }
    }
    expect(Object.keys(FEATURE_WORDS).sort()).toEqual(Object.keys(RelayFeatures.parse({})).sort());
    // Nothing on the page promises that an approval can be answered from elsewhere.
    expect(FEATURE_WORDS.remoteApprovals).toBe('Seeing approval requests on another device');
  });

  it('the page has the ids the brief names, and pairing and switches only exist when a relay does', () => {
    const page = readFileSync(new URL('../../../src/renderer/src/features/relay/RelayPanel.tsx', import.meta.url), 'utf8');
    for (const id of ['relay-panel', 'relay-status', 'relay-plan-lines', 'relay-pair', 'relay-sas', 'relay-confirm', 'relay-peer', 'relay-unpair', 'relay-unavailable']) expect(page, id).toContain(`"${id}"`);
    // Everything that can change something sits behind `available`.
    const gated = page.slice(page.indexOf('{available && ('));
    for (const id of ['relay-enable', 'relay-pair', 'relay-confirm', 'relay-unpair', 'relay-licence']) {
      expect(gated, id).toContain(id);
      expect(page.slice(0, page.indexOf('{available && (')), id).not.toContain(`"${id}"`);
    }
    // The page only talks to the relay part of the bridge.
    const calls = [...page.matchAll(/window\.waivebot\.([a-zA-Z]+)\./g)].map((m) => m[1]);
    expect(new Set(calls)).toEqual(new Set(['relay']));
  });
});
