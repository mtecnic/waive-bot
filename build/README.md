Build resources for electron-builder live here (`electron-builder.yml`, `buildResources`).

- `oauth-clients.example.json` shows the shape of `oauth-clients.json`, the file a packager may put here to ship a sign-in registration with the app (`docs/OAUTH_SETUP.md`, section 12). The real file is never committed.
- `win/waivebot-run.exe` is written here by `npm run build:helper` on Windows: the helper of the command container, built from `native/waivebot-run`. It is not committed.
- Installer icons would go in this folder (`icon.ico` for Windows, `icons/` for Linux). There are none yet, so the installer carries the default Electron icon.

The installer is unsigned: there is no code-signing identity yet.
