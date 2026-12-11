// One command for a first run: checks Node, installs dependencies, makes sure Electron is there.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error(`[setup] Node.js 22 or newer is needed; this is ${process.versions.node}. Get it from https://nodejs.org`);
  process.exit(1);
}
const sh = (cmd, args) => spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' }).status === 0;
if (!process.argv.includes('--skip-install') || !existsSync(join(root, 'node_modules'))) {
  console.log('[setup] Installing dependencies...');
  if (!sh('npm', ['install'])) {
    console.error('[setup] npm install failed. See the messages above.');
    process.exit(1);
  }
}
if (!sh(process.platform === 'win32' ? `"${process.execPath}"` : process.execPath, [join('scripts', 'ensure-electron.mjs'), '--strict'])) process.exit(1);
console.log('\n[setup] Ready. Start the app with:  npm run dev');
