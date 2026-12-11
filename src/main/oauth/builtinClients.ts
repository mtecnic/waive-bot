/**
 * The app registrations a packaging step put into this build, if any.
 *
 * The source code holds no client id. When the app is packaged, the build
 * reads `build/oauth-clients.json` (a file that is not in the repository;
 * `build/oauth-clients.example.json` shows its shape) and writes its content
 * into the main-process bundle as the constant below (see
 * electron.vite.config.ts and docs/OAUTH_SETUP.md). A build made without
 * that file has the constant undefined, and the owner enters their own
 * registration as before.
 *
 * What comes out of here is whatever the file held: it is checked by
 * `parseBuiltinOAuthClients` (src/shared/oauth.ts) before any of it is used.
 */
declare const __BUILTIN_OAUTH_CLIENTS__: unknown;

export function builtinOAuthClientsRaw(): unknown {
  // Under the test runner and the dev server nothing defines the constant; `typeof` is how to ask without failing.
  return typeof __BUILTIN_OAUTH_CLIENTS__ === 'undefined' ? undefined : __BUILTIN_OAUTH_CLIENTS__;
}
