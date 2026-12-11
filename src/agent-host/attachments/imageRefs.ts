import { readFile, realpath, stat } from 'node:fs/promises';
import { IMAGE_MAX_BYTES, IMAGE_MAX_EDGE } from '../../shared/attachments';
import type { PreparedImage } from '../../shared/ipc';
import type { HostServices, Log, ToolImageRef } from '../contracts';
import { toolImageKey } from '../contracts';
import { isInsidePath } from '../workspace/paths';
import type { ImagePreparer, ResolveToolImages } from './types';

export interface ImagePreparerDeps {
  /** attachments/ under the profile folder. */
  dir: string;
  /** The way to the image worker, which only the main process can start. */
  link: { prepareImage(sha256: string, opts: { maxEdge: number; maxBytes: number }): Promise<PreparedImage> };
  /** Puts a workspace picture into quarantine so it can be named by hash. */
  put(bytes: Uint8Array): Promise<{ sha256: string; sizeBytes: number }>;
  log: Log;
}

/** A file larger than this is not even read: the image worker refuses it anyway (see main's imageHeader). */
export const IMAGE_FILE_MAX_BYTES = 10 * 1024 * 1024;

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * Turns a picture reference into something a model can be sent.
 *
 * The host never decodes a picture. A file from a workspace is copied into
 * quarantine (as a transient entry) so that it has a hash, and main's image
 * worker is asked for a checked, scaled-down copy by that hash: between the
 * host and main no path is ever passed. A picture that cannot be prepared
 * is `null`, never an error: one bad picture must not fail a turn.
 */
export function createImagePreparer(deps: ImagePreparerDeps): ImagePreparer {
  return {
    async prepare(source, opts) {
      const limits = { maxEdge: opts?.maxEdge ?? IMAGE_MAX_EDGE, maxBytes: opts?.maxBytes ?? IMAGE_MAX_BYTES };
      try {
        let sha256: string;
        if ('sha256' in source) {
          if (!SHA256.test(source.sha256)) return null;
          sha256 = source.sha256;
        } else {
          const info = await stat(source.path);
          if (!info.isFile() || info.size === 0 || info.size > IMAGE_FILE_MAX_BYTES) return null;
          sha256 = (await deps.put(await readFile(source.path))).sha256;
        }
        const prepared = await deps.link.prepareImage(sha256, limits);
        if (!prepared.ok) {
          deps.log(`a picture could not be prepared (${prepared.reason})`);
          return null;
        }
        return { mediaType: prepared.mediaType, data: prepared.dataBase64 };
      } catch (err) {
        deps.log('a picture could not be prepared', err);
        return null;
      }
    },
  };
}

async function real(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/**
 * Builds the loop's hook that loads the pictures tool results point at.
 *
 * The references come from a tool's structured `images` field and from
 * nowhere else (the loop and the renderer see to that). Even so a path is
 * checked again here, after following links, against the folders the bot
 * may read: this function is the one place that opens a file because a
 * record names it. A picture that cannot be loaded is left out of the
 * answer; the request renderer puts a one-line note in its place.
 */
export function resolveToolImages(deps: { images: ImagePreparer; policy: HostServices['policy']; log: Log }): ResolveToolImages {
  const allowed = async (path: string, botId: string): Promise<string | null> => {
    const policy = await deps.policy.sandbox(botId);
    if (policy === null) return null;
    const target = await real(path);
    if (target === null) return null;
    for (const denied of policy.deniedPaths) {
      const root = (await real(denied)) ?? denied;
      if (isInsidePath(target, root)) return null;
    }
    for (const folder of [policy.workspaceRoot, policy.scratchDir, ...policy.readablePaths, ...policy.writablePaths]) {
      const root = await real(folder);
      if (root !== null && isInsidePath(target, root)) return target;
    }
    return null;
  };

  return async (refs, owner, signal) => {
    const out = new Map<string, Awaited<ReturnType<ImagePreparer['prepare']>> & object>();
    for (const ref of refs) {
      if (signal.aborted) break;
      try {
        const source = await sourceOf(ref, (path) => allowed(path, owner.botId));
        if (source === null) {
          deps.log('a tool picture was outside the folders this bot may read and was left out');
          continue;
        }
        const image = await deps.images.prepare(source);
        if (image !== null) out.set(toolImageKey(ref), image);
      } catch (err) {
        deps.log('a tool picture could not be loaded', err);
      }
    }
    return out;
  };
}

async function sourceOf(ref: ToolImageRef, allowed: (path: string) => Promise<string | null>): Promise<{ sha256: string } | { path: string } | null> {
  // Exactly one of the two: a reference that names both, or neither, is not one a tool of ours made.
  if ((ref.sha256 !== undefined) === (ref.path !== undefined)) return null;
  if (ref.sha256 !== undefined) return SHA256.test(ref.sha256) ? { sha256: ref.sha256 } : null;
  const path = await allowed(ref.path ?? '');
  return path === null ? null : { path };
}
