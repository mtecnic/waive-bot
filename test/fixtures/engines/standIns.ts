import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The stand-in coding programs as the app is to start them on this system.
 *
 * On Linux and macOS each is its script, started through its `#!` line, the
 * way an installed program is. Windows cannot start a script that way; what
 * npm installs there is a `.cmd` file beside the script, and that is what
 * the owner's real programs are (`claude.cmd`, `codex.cmd`, `copilot.cmd`).
 * So on Windows each stand-in gets such a file next to it, written here on
 * first use, and the tests name THAT as the program: the app's own way of
 * starting a `.cmd` file (src/agent-host/sandbox/winCommand.ts) is what
 * runs, and what the tests compare is the arguments the script received,
 * which it writes down itself (`--fake-record`).
 */
export const ENGINE_FIXTURES = resolve(__dirname);

export type StandIn = 'fakeClaude' | 'fakeCodex' | 'fakeCopilot' | 'fakeAcpAgent';

/** What a shim npm writes comes down to: the script beside it, with every argument handed on. */
export function cmdShimText(script: string): string {
  return `@echo off\r\nnode "%~dp0${script}" %*\r\n`;
}

/**
 * Writes `<name>.cmd` beside `<name>.mjs` unless it is already there, and returns its path. Several test
 * processes may ask at once: the file appears whole (written under another name, then renamed), and whoever
 * loses the race uses the winner's.
 */
export function ensureCmdShim(dir: string, name: string, script = `${name}.mjs`): string {
  const shim = join(dir, `${name}.cmd`);
  const text = cmdShimText(script);
  try {
    if (readFileSync(shim, 'utf8') === text) return shim;
  } catch {
    // Not there yet.
  }
  const draft = `${shim}.${String(process.pid)}.${String(Date.now())}.tmp`;
  writeFileSync(draft, text);
  try {
    renameSync(draft, shim);
  } catch (err) {
    rmSync(draft, { force: true });
    if (!existsSync(shim)) throw err;
  }
  return shim;
}

/** The program file to put in the settings for a stand-in, on the system the tests run on. */
export function standInProgram(name: StandIn, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? ensureCmdShim(ENGINE_FIXTURES, name) : join(ENGINE_FIXTURES, `${name}.mjs`);
}
