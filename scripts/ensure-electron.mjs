// Makes sure Electron's own program was downloaded and unpacked. `npm install` normally does this, but
// install scripts can be skipped, and Electron's installer unpacks with a native helper that some PCs
// refuse to load (a Windows policy or antivirus rule against unsigned native modules). When that
// happens this script unpacks the same verified zip with a tool the system already has.
// Node built-ins only, plus @electron/get, which Electron itself depends on.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electronDir = join(root, 'node_modules', 'electron');

/** The program inside the unpacked folder, as Electron's installer names it. */
export function platformPath(platform) {
  if (platform === 'darwin' || platform === 'mas') return 'Electron.app/Contents/MacOS/Electron';
  if (platform === 'win32') return 'electron.exe';
  return 'electron';
}

/** Unpack commands to try in order, each using only what the system ships. */
export function unpackCommands(platform, zip, dir) {
  if (platform === 'win32') {
    const q = (s) => `'${s.replace(/'/g, "''")}'`;
    return [
      ['tar', ['-xf', zip, '-C', dir]],
      ['powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath ${q(zip)} -DestinationPath ${q(dir)} -Force`]],
    ];
  }
  if (platform === 'darwin') return [['ditto', ['-x', '-k', zip, dir]], ['unzip', ['-o', '-q', zip, '-d', dir]]];
  return [['unzip', ['-o', '-q', zip, '-d', dir]]];
}

/** Every message in an error's cause chain, outermost first. */
export function causeChain(err) {
  const out = [];
  for (let e = err, n = 0; e && n < 12; e = e.cause, n += 1) out.push(String(e.message ?? e).split('\n')[0]);
  return out;
}

function present() {
  const pathFile = join(electronDir, 'path.txt');
  if (!existsSync(pathFile)) return false;
  return existsSync(join(electronDir, 'dist', readFileSync(pathFile, 'utf8').trim()));
}

async function fallback() {
  const require = createRequire(join(electronDir, 'package.json'));
  const { version } = require('./package.json');
  const { downloadArtifact } = await import(pathToFileURL(require.resolve('@electron/get')).href);
  const platform = process.env.ELECTRON_INSTALL_PLATFORM || process.env.npm_config_platform || process.platform;
  const arch = process.env.ELECTRON_INSTALL_ARCH || process.env.npm_config_arch || process.arch;
  let zip;
  try {
    zip = await downloadArtifact({
      version,
      artifactName: 'electron',
      cacheRoot: process.env.electron_config_cache,
      checksums: require('./checksums.json'),
      platform,
      arch,
    });
  } catch (err) {
    console.error(`[setup] Downloading Electron failed: ${causeChain(err).join(' <- ')}`);
    console.error('[setup] Check your internet connection or proxy, then run: npm run setup');
    return false;
  }
  const dist = join(electronDir, 'dist');
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  let unpacked = false;
  for (const [cmd, args] of unpackCommands(process.platform, zip, dist)) {
    const run = spawnSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    if (run.status === 0 && existsSync(join(dist, platformPath(platform)))) {
      unpacked = true;
      break;
    }
    console.log(`[setup] ${cmd} could not unpack it${run.error ? ` (${run.error.message})` : run.stderr?.length ? ` (${String(run.stderr).trim().split('\n')[0]})` : ''}.`);
  }
  if (!unpacked) {
    console.error(`[setup] Could not unpack ${zip}`);
    console.error(`[setup] Unpack it by hand into ${dist} and write "${platformPath(platform)}" into ${join(electronDir, 'path.txt')}. See README, "If it does not start".`);
    return false;
  }
  const types = join(dist, 'electron.d.ts');
  if (existsSync(types)) renameSync(types, join(electronDir, 'electron.d.ts'));
  writeFileSync(join(electronDir, 'path.txt'), platformPath(platform));
  return present();
}

async function main() {
  const strict = process.argv.includes('--strict');
  if (!existsSync(join(electronDir, 'install.js'))) {
    console.log('[setup] Electron is not installed yet. Run: npm install');
    return strict ? 1 : 0;
  }
  if (present()) return 0;
  console.log("[setup] Electron's program is missing. Downloading it now (about 100 MB, once)...");
  const run = spawnSync(process.execPath, [join(electronDir, 'install.js')], { cwd: electronDir, stdio: ['ignore', 'inherit', 'pipe'] });
  if (run.status === 0 && present()) {
    console.log('[setup] Electron is ready.');
    return 0;
  }
  const first = String(run.stderr ?? '').trim().split('\n')[0] ?? '';
  console.log(`[setup] Electron's own installer did not finish${first ? `: ${first}` : '.'}`);
  if (/native binding/i.test(String(run.stderr))) {
    console.log("[setup] This PC would not load the installer's native unpacker (often a Windows security policy or antivirus rule).");
  }
  console.log("[setup] Unpacking with the system's own tools instead...");
  if (await fallback()) {
    console.log('[setup] Electron is ready (unpacked without the native helper).');
    return 0;
  }
  return strict ? 1 : 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) process.exit(await main());
