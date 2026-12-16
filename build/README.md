Build resources for electron-builder live here (`electron-builder.yml`, `buildResources`).

- `oauth-clients.example.json` shows the shape of `oauth-clients.json`, the file a packager may put here to ship a sign-in registration with the app (`docs/OAUTH_SETUP.md`, section 12). The real file is never committed.
- `win/waivebot-run.exe` is written here by `npm run build:helper` on Windows: the helper of the command container, built from `native/waivebot-run`. It is not committed.
- `icon.svg` is the drawing of the waivebot mark. `icon.ico` (Windows: the program, its installer and shortcuts; 16 to 256 pixels) and `icon.png` (512 pixels: Linux, and the window's own icon) are rendered from it by `node scripts/make-icons.mjs` and committed. After changing the drawing, run the script again and commit all three. The mark in the app's menu (`src/renderer/src/shell/BrandMark.tsx`) repeats the same shapes, and the icon in the notification area is drawn in code to the same plan (`src/main/background/trayIcon.ts`).

The installer is unsigned: there is no code-signing identity yet.
