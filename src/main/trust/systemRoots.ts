import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';

/**
 * The certificate authorities in the Windows certificate store, read through
 * Windows' own PowerShell. This is the second way the app learns them; the
 * first is Node's own reading of the store inside the agent host
 * (src/agent-host/net/trustRoots.ts), and this one is only asked for when
 * that one is missing or comes back empty.
 *
 * One call per run of the app, with fixed text and no input from anywhere:
 * the script lists the machine's and the user's "Trusted Root Certification
 * Authorities" and prints each certificate as one line of base64. It is
 * bounded in time and in output, runs without a profile and without a
 * window, and is started by its full path under the Windows folder, so a
 * program of the same name elsewhere on the search path is never run.
 * What comes back is parsed as certificates here; what does not parse is
 * dropped.
 *
 * NOT VERIFIED ON A WINDOWS PC. The parsing and the bounds are tested with
 * a stand-in for the PowerShell call.
 */

export const ROOTS_TIMEOUT_MS = 15_000;
export const ROOTS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const ROOTS_MAX_CERTIFICATES = 2000;

/** Fixed text. Nothing is put into it. */
export const ROOTS_SCRIPT =
  "$ErrorActionPreference = 'Stop'; " +
  "Get-ChildItem -Path 'Cert:\\LocalMachine\\Root','Cert:\\CurrentUser\\Root' | " +
  'ForEach-Object { [Convert]::ToBase64String($_.RawData) }';

export type RunPowerShell = (file: string, args: readonly string[], options: { timeout: number; maxBuffer: number; windowsHide: true }) => Promise<string>;

const runReal: RunPowerShell = (file, args, options) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, [...args], { ...options, encoding: 'utf8' }, (err, stdout) => {
      if (err !== null) reject(err);
      else resolve(stdout);
    });
  });

/** Where Windows keeps its own PowerShell. Null when the Windows folder is not known. */
export function powerShellPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const root = env.SystemRoot ?? env.windir;
  if (root === undefined || root === '' || !/^[A-Za-z]:\\/.test(root)) return null;
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** The lines of the script's output that are certificates, as base64 of their DER form, each once. */
export function parseRootsOutput(output: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.length > 64 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(line)) continue;
    if (out.length >= ROOTS_MAX_CERTIFICATES) break;
    try {
      const cert = new X509Certificate(Buffer.from(line, 'base64'));
      const der = cert.raw.toString('base64');
      if (seen.has(der)) continue;
      seen.add(der);
      out.push(der);
    } catch {
      /* Not a certificate: dropped. */
    }
  }
  return out;
}

export interface SystemRootsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: RunPowerShell;
}

/** One read of the store. Never throws: any failure is an empty list, and the app goes on with the authorities it ships with. */
export async function readWindowsRoots(options: SystemRootsOptions = {}): Promise<string[]> {
  if ((options.platform ?? process.platform) !== 'win32') return [];
  const file = powerShellPath(options.env);
  if (file === null) return [];
  try {
    const output = await (options.run ?? runReal)(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ROOTS_SCRIPT], {
      timeout: ROOTS_TIMEOUT_MS,
      maxBuffer: ROOTS_MAX_OUTPUT_BYTES,
      windowsHide: true,
    });
    return parseRootsOutput(output);
  } catch {
    return [];
  }
}

let cached: Promise<string[]> | undefined;

/** The store's authorities, read at most once per run however often they are asked for. */
export function windowsRootsOnce(options: SystemRootsOptions = {}): Promise<string[]> {
  cached ??= readWindowsRoots(options);
  return cached;
}

/** Forgets the cached answer. For tests. */
export function forgetWindowsRoots(): void {
  cached = undefined;
}
