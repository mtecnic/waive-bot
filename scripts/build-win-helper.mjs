#!/usr/bin/env node
// Builds the Windows command container's helper program: native/waivebot-run/WaivebotRun.cs ->
// build/win/waivebot-run.exe.
//
//   node scripts/build-win-helper.mjs      (npm run build:helper)
//
// It uses the C# compiler that is part of every Windows (.NET Framework 4, under the Windows folder), so nothing
// has to be installed and no package is fetched. The result is one small program that runs on x64 and, built
// as "anycpu", on arm64 as well. On any other system there is nothing to build: the script says so and exits 0,
// so `npm run dist:win` and the CI jobs can call it without asking where they are.
//
// The source is written to the language level of that compiler (C# 5). A construct from a later C# fails here,
// which is the point: the build on Windows is the check.
//
// On Windows it runs in every CI run, on the hosted Windows runner (the `windows-test` and `windows-installer`
// jobs of .github/workflows/ci.yml).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'native', 'waivebot-run', 'WaivebotRun.cs');
const outDir = join(root, 'build', 'win');
const out = join(outDir, 'waivebot-run.exe');

if (process.platform !== 'win32') {
  console.log('build-win-helper: skipped, the command container helper is only built on Windows.');
  process.exit(0);
}

const winDir = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
// The 64-bit compiler first; the 32-bit one produces the same "anycpu" program and is there on every Windows too.
const candidates = [join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')];
const csc = candidates.find((file) => existsSync(file));
if (csc === undefined) {
  console.error(`build-win-helper: the C# compiler of the .NET Framework was not found. Looked for:\n  ${candidates.join('\n  ')}\nIt is part of Windows (.NET Framework 4.x); without it the helper cannot be built, and the app runs commands without the container.`);
  process.exit(1);
}
if (!existsSync(source)) {
  console.error(`build-win-helper: the source file is missing: ${source}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
// /platform:anycpu (not "anycpu32bitpreferred"): 64-bit on x64, native on arm64. Warnings are shown, not made
// errors: which warnings this compiler raises could not be tried where the file was written.
const args = ['/nologo', '/optimize+', '/debug-', '/warn:4', '/platform:anycpu', '/target:exe', '/utf8output', `/out:${out}`, source];
const built = spawnSync(csc, args, { stdio: 'inherit', windowsHide: true });
if (built.error !== undefined) {
  console.error(`build-win-helper: the compiler could not be started: ${built.error.message}`);
  process.exit(1);
}
if (built.status !== 0) {
  console.error(`build-win-helper: the compiler ended with exit code ${String(built.status)}.`);
  process.exit(1);
}
if (!existsSync(out) || statSync(out).size === 0) {
  console.error(`build-win-helper: the compiler reported success but ${out} is not there.`);
  process.exit(1);
}

// The program must at least start and say what it is.
const said = spawnSync(out, ['--version'], { encoding: 'utf8', windowsHide: true });
if (said.status !== 0 || !/^waivebot-run \d+/.test(String(said.stdout).trim())) {
  console.error(`build-win-helper: the built program did not answer --version (exit ${String(said.status)}): ${String(said.stdout)}${String(said.stderr)}`);
  process.exit(1);
}
console.log(`build-win-helper: built ${out} (${String(statSync(out).size)} bytes, ${String(said.stdout).trim()}) with ${csc}`);
