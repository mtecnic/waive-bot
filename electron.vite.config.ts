import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Absolute, because the renderer's root is src/renderer and the dev server resolves page inputs from there.
const page = (name: string): string => resolve(import.meta.dirname, 'src/renderer', name);

/**
 * App registrations for mailbox sign-in that a packaging step wants inside the app: the content of
 * build/oauth-clients.json (or the file WAIVEBOT_OAUTH_CLIENTS_FILE names), which is not in the repository.
 * Without the file the constant is undefined and the app has no built-in registration. What the file holds is
 * checked when the app reads it (src/shared/oauth.ts, parseBuiltinOAuthClients), not here.
 */
function builtinOAuthClients(): string {
  const file = process.env.WAIVEBOT_OAUTH_CLIENTS_FILE ?? resolve(import.meta.dirname, 'build/oauth-clients.json');
  try {
    return JSON.stringify(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return 'undefined';
  }
}

export default defineConfig({
  main: {
    define: { __BUILTIN_OAUTH_CLIENTS__: builtinOAuthClients() },
    build: {
      // Dependencies are loaded from node_modules at run time, except unpdf: it ships as ES modules only, and
      // the parser child is a CommonJS bundle, so it is compiled into that one bundle (the only place that imports it).
      externalizeDeps: { exclude: ['unpdf'] },
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          agentHost: 'src/agent-host/index.ts',
          // Each runs as a process or thread of its own, so each is an entry with a fixed file name.
          parserChild: 'src/parser-child/index.ts',
          sqliteWorker: 'src/agent-host/connectors/db/sqliteWorker.ts',
        },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: 'src/preload/index.ts', imageWorker: 'src/preload/imageWorker.ts' },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: 'src/renderer',
    build: {
      rollupOptions: {
        // Two pages: the app's window, and the hidden image worker.
        input: { index: page('index.html'), imageWorker: page('imageWorker.html') },
      },
    },
    plugins: [react()],
  },
});
