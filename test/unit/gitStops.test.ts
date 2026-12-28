import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitStopsAbove } from '../../src/agent-host/sandbox/winContainer';
import { makeTempDir, removeTempDir, WINDOWS } from '../fixtures/platform';

/**
 * What the Windows container tells Git about where to stop looking for a repository (`gitStopsAbove`), tried with
 * the real Git of this machine. The container itself cannot be made to matter here: on the CI machine Git does not
 * run in it (its NUL device is closed). What can be shown is that Git takes the setting as it is written, the empty
 * entry in front and the path with "/" included, and that a repository in the bot's own folder is still found.
 */
const base = realpathSync.native(makeTempDir('wb-git-stops-'));
afterAll(() => removeTempDir(base));

/** The setting for a folder: by the function on Windows, and the same form with this system's separator elsewhere. */
const stops = (folder: string): string => (WINDOWS ? gitStopsAbove([folder]) : `${delimiter}${dirname(folder)}`);
const git = (cwd: string, args: string[], ceiling?: string) => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', ...(ceiling !== undefined ? { GIT_CEILING_DIRECTORIES: ceiling } : {}) };
  delete (env as Record<string, string | undefined>)['GIT_DIR'];
  const done = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  return { code: done.status, said: `${done.stdout}${done.stderr}`.trim() };
};

describe('Git and the folders above a bot’s own', () => {
  const holder = join(base, 'Holder of Bots');
  const bot = join(holder, 'My Bot');
  mkdirSync(join(bot, 'sub'), { recursive: true });
  execFileSync('git', ['init', '-q', '.'], { cwd: holder });

  it('without the setting Git goes up and finds what lies there; with it, it says that this is no repository', () => {
    expect(git(bot, ['rev-parse', '--show-toplevel']).code).toBe(0);
    for (const cwd of [bot, join(bot, 'sub')]) {
      const status = git(cwd, ['status'], stops(bot));
      expect(status.code, status.said).toBe(128);
      expect(status.said).toMatch(/not a git repository \(or any of the parent directories\)/);
    }
  });

  it('a repository in the bot’s own folder is found, from that folder and from one inside it', () => {
    execFileSync('git', ['init', '-q', '.'], { cwd: bot });
    for (const cwd of [bot, join(bot, 'sub')]) {
      const top = git(cwd, ['rev-parse', '--show-toplevel'], stops(bot));
      expect(top.code, top.said).toBe(0);
      expect(top.said.replace(/\\/g, '/').toLowerCase()).toBe(bot.replace(/\\/g, '/').toLowerCase());
    }
  });
});
