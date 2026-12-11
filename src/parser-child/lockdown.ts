/**
 * Takes away what the parser never needs: the network, other processes, the
 * file system and the module loader's way to them.
 *
 * This is a SECOND line, not the containment. The containment is that the
 * parser is its own short-lived process, started with an empty environment
 * and a heap cap, handed bytes instead of paths, killed on a wall clock, and
 * that the lint rules for this folder let it import nothing that reaches a
 * file, a socket or a process. Code that already runs with the process's
 * full authority (a memory-corruption exploit in a decoder, say) is not
 * stopped by replacing functions; this only turns a mistake or a library's
 * unexpected habit (fetching a font, reading a file) into an error.
 */

const BLOCKED_MODULES: ReadonlySet<string> = new Set([
  'net',
  'tls',
  'http',
  'https',
  'http2',
  'dgram',
  'dns',
  'child_process',
  'worker_threads',
  'cluster',
  'fs',
  'inspector',
  'repl',
  'electron',
]);

const ENVIRONMENT = 'env';

/** 'node:fs/promises' and 'fs' both name the module 'fs'. */
function moduleRoot(request: string): string {
  const bare = request.startsWith('node:') ? request.slice(5) : request;
  return bare.split('/')[0] ?? bare;
}

export function isBlockedModule(request: string): boolean {
  return BLOCKED_MODULES.has(moduleRoot(request));
}

function refuse(what: string): never {
  throw new Error(`The document parser has no access to ${what}.`);
}

export interface LockdownTargets {
  global: Record<string, unknown>;
  process: Record<string, unknown>;
  /** The CommonJS loader's constructor (`module.constructor`), where one exists. */
  loader?: { _load?: (request: string, ...rest: unknown[]) => unknown } | undefined;
}

/** Applies the lockdown to the given objects and reports what it could replace. */
export function lockdown(targets: LockdownTargets): string[] {
  const done: string[] = [];
  const replace = (owner: Record<string, unknown>, key: string, value: unknown, label: string): void => {
    try {
      Object.defineProperty(owner, key, { value, writable: false, configurable: false, enumerable: false });
      done.push(label);
    } catch {
      // A property that cannot be replaced is left as it is: this is not the containment.
    }
  };

  // The parser is started with next to no environment; whatever is there is not for it or for a library in it.
  // Nothing is read from it (a rule of this code base, held by a test): it is only emptied.
  const env = targets.process[ENVIRONMENT];
  if (typeof env === 'object' && env !== null) {
    for (const key of Object.keys(env)) delete (env as Record<string, unknown>)[key];
    done.push('env');
  }

  for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource']) {
    replace(targets.global, name, () => refuse('the network'), name);
  }

  const original = targets.process.getBuiltinModule;
  replace(
    targets.process,
    'getBuiltinModule',
    (request: string): unknown => {
      if (typeof request !== 'string' || isBlockedModule(request) || typeof original !== 'function') return refuse(`the module ${String(request)}`);
      return (original as (id: string) => unknown).call(targets.process, request);
    },
    'getBuiltinModule',
  );
  for (const name of ['binding', '_linkedBinding', 'dlopen', 'kill', 'chdir']) {
    replace(targets.process, name, () => refuse(`process.${name}`), `process.${name}`);
  }

  const loader = targets.loader;
  if (loader !== undefined && typeof loader._load === 'function') {
    const load = loader._load;
    loader._load = function guardedLoad(this: unknown, request: string, ...rest: unknown[]): unknown {
      if (typeof request === 'string' && isBlockedModule(request)) return refuse(`the module ${request}`);
      return load.call(this, request, ...rest);
    };
    done.push('loader');
  }
  return done;
}

/** The loader of the running bundle. Absent when this file is loaded as an ES module (the unit tests). */
function findLoader(): LockdownTargets['loader'] {
  const main = (process as unknown as { mainModule?: { constructor?: unknown } }).mainModule;
  const fromMain = main?.constructor;
  // `module` exists only in the CommonJS build, which is what ships.
  const fromModule = typeof module !== 'undefined' ? (module as unknown as { constructor?: unknown }).constructor : undefined;
  const found = fromMain ?? fromModule;
  return found !== undefined && found !== Object ? (found as LockdownTargets['loader']) : undefined;
}

export function lockdownThisProcess(): string[] {
  return lockdown({
    global: globalThis as unknown as Record<string, unknown>,
    process: process as unknown as Record<string, unknown>,
    loader: findLoader(),
  });
}
