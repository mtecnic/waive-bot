import { join } from 'node:path';
import { BASE_ENV_NAMES, isSecretName, windowsHomeVars } from '../../shared/sandbox';
import type { SandboxPolicy } from '../../shared/sandbox';

// The two lists live in shared so the main process, which resolves the policy for an add-on server, applies the
// same rule to the names an owner typed as the runner applies when it starts a process.
export { BASE_ENV_NAMES, isSecretName, windowsHomeVars } from '../../shared/sandbox';

/**
 * The environment a child process gets: only the names on the policy's
 * allowlist are taken from the host, HOME/TEMP (and their Windows spellings)
 * point into the session's scratch folder, and nothing that looks like a
 * credential is ever passed on, allowlisted or not.
 */
export function buildChildEnv(
  policy: Pick<SandboxPolicy, 'envAllowlist'>,
  hostEnv: Record<string, string | undefined>,
  dirs: { home: string; temp: string },
): Record<string, string> {
  // Windows names are case-insensitive (Path, PATH), so the allowlist is compared without case.
  const allowed = new Set([...BASE_ENV_NAMES, ...policy.envAllowlist].map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(hostEnv)) {
    if (value === undefined || value.includes('\0')) continue;
    if (!allowed.has(name.toUpperCase()) || isSecretName(name)) continue;
    env[name] = value;
  }

  // A private home and temp folder: tools keep credentials and history in
  // HOME, and the user's real one is not the bot's to read or to fill.
  env['HOME'] = dirs.home;
  env['USERPROFILE'] = dirs.home;
  // On Windows these two are filled in from the app's own environment when left out, and would name the real profile.
  Object.assign(env, windowsHomeVars(dirs.home));
  env['APPDATA'] = join(dirs.home, 'AppData', 'Roaming');
  env['LOCALAPPDATA'] = join(dirs.home, 'AppData', 'Local');
  env['TEMP'] = dirs.temp;
  env['TMP'] = dirs.temp;
  env['TMPDIR'] = dirs.temp;

  // Nobody is at a terminal: a program that pages its output or waits for a
  // password would sit there until the timeout with no visible cause.
  env['TERM'] = 'dumb';
  env['PAGER'] = 'cat';
  env['GIT_PAGER'] = 'cat';
  env['GIT_TERMINAL_PROMPT'] = '0';
  return env;
}

/**
 * The host's own values for the base names only (PATH, SystemRoot and the
 * like), for a long-running program the app starts itself. Read here because
 * this folder is the one place in the host that may look at its environment.
 */
export function baseHostEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  const wanted = new Set(BASE_ENV_NAMES.map((name) => name.toUpperCase()));
  for (const [name, value] of Object.entries(process.env)) {
    if (wanted.has(name.toUpperCase()) && !isSecretName(name)) out[name] = value;
  }
  return out;
}
