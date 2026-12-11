import { app } from 'electron';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { readTestOverrides } from './testOverrides';
import type { TestOverrides } from './testOverrides';

let cached: TestOverrides | null = null;

/** Test-only overrides for this run; always empty in a packaged build. */
export function testOverrides(): TestOverrides {
  cached ??= readTestOverrides(process.env, app.isPackaged);
  return cached;
}

/**
 * Must run before `app` is ready and before the single-instance lock is
 * requested: Electron scopes both the lock and safeStorage to the userData
 * directory, so tests that override it get a fully isolated profile.
 */
export function configureUserDataDir(): void {
  const override = testOverrides().userDataDir;
  if (override === undefined) return;
  const dir = resolve(override);
  mkdirSync(dir, { recursive: true });
  app.setPath('userData', dir);
}

export function userDataDir(): string {
  return app.getPath('userData');
}

/**
 * Where default workspaces live: `<Documents>/waivebot/<botId>`. A test may
 * point it at a temporary folder; a packaged build always uses Documents.
 */
export function documentsDir(): string {
  return testOverrides().documentsDir ?? app.getPath('documents');
}
