import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Whether an address Chromium reports is the app's own page, or a file
 * shipped with it.
 *
 * Every call from the page to the main process is honoured only when the
 * frame's address passes this check, so a check that is too strict is as
 * fatal as one that is too loose: the app starts and nothing in it works.
 * Comparing two address strings is too strict. Chromium and Node do not
 * always write the same file the same way: which characters are
 * percent-encoded (`{`, `}`, `#`, `%`, a space, letters outside ASCII), and
 * on Windows the case of the drive letter and of every folder name, may
 * differ. So both sides are turned back into file paths and the paths are
 * compared: decoded, with `.` and `..` resolved, and on Windows without
 * regard to case. "Inside the app's folder" is decided on the path, part by
 * part, not by one string starting with another.
 *
 * The platform is an argument so the Windows rules are tested on any system
 * (test/unit/appPage.test.ts). NOT VERIFIED ON A WINDOWS DESKTOP: which
 * spelling Chromium really reports there has only been seen on the CI job.
 */

/** The file a `file:` address names, as a normalised path of that platform; null for anything else. */
export function fileUrlToPath(url: string, platform: NodeJS.Platform): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;
  // The page's own query and fragment do not change which file it is.
  parsed.hash = '';
  parsed.search = '';
  try {
    // Refuses what cannot be a local file: an encoded slash or backslash, a path without a drive on Windows,
    // a host name on the other systems. On Windows a host name gives the path of a network share.
    return normalisePath(fileURLToPath(parsed, { windows: platform === 'win32' }), platform);
  } catch {
    return null;
  }
}

/** One spelling per file: separators and dot-parts resolved, no trailing separator, and on Windows lower case. */
export function normalisePath(path: string, platform: NodeJS.Platform): string {
  const paths = platform === 'win32' ? win32 : posix;
  let out = paths.normalize(path);
  // The root itself (`/`, `C:\`) keeps its separator.
  if (out.length > paths.parse(out).root.length) out = out.replace(/[\\/]+$/, '');
  // Windows compares file names without case, and the drive letter comes in either case.
  return platform === 'win32' ? out.toLowerCase() : out;
}

/** True when `url` names exactly the file `file`. */
export function isFileUrlFor(url: string, file: string, platform: NodeJS.Platform): boolean {
  const path = fileUrlToPath(url, platform);
  return path !== null && path === normalisePath(file, platform);
}

/** True when `url` names a file somewhere below the folder `dir` (never the folder itself, never a sibling whose name starts the same). */
export function isFileUrlInside(url: string, dir: string, platform: NodeJS.Platform): boolean {
  const path = fileUrlToPath(url, platform);
  if (path === null) return false;
  const paths = platform === 'win32' ? win32 : posix;
  const rel = paths.relative(normalisePath(dir, platform), path);
  // Empty: the folder itself. Starting with `..`: outside. Absolute: another drive or share.
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
}
