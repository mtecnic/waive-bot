# Dependencies

Every package the shipped app loads at run time, why it is there, and the one place in the source tree that may import it. `test/unit/staticRules.test.ts` holds the list and the import boundaries: adding a runtime dependency, or importing one of these from another folder, fails the unit tests.

The rule for adding one: prefer a Node built-in (`node:sqlite`, `node:tls`, `node:zlib`, `node:crypto`); take a package only where writing the thing by hand would be indefensible; choose a maintained, permissively licensed one with as few dependencies of its own as possible; confine it to one folder; write it down here.

## Runtime dependencies

| Package | Version installed | Licence | Why | May be imported by |
|---|---|---|---|---|
| `react` | 19.x | MIT | The page. | `src/renderer/**` |
| `react-dom` | 19.x | MIT | The page. | `src/renderer/**` |
| `zustand` | 5.x | MIT | Page state. | `src/renderer/**` |
| `zod` | 4.x | MIT | Every schema: settings, IPC payloads, tool arguments. | everywhere |
| `unpdf` | 2.2.3 | MIT (bundles Mozilla PDF.js, Apache-2.0) | PDF text and embedded-image extraction. A PDF reader cannot reasonably be written by hand. `unpdf` has no dependencies and needs no native canvas, unlike `pdfjs-dist`, whose optional `@napi-rs/canvas` would put a native module into the installer. | `src/parser-child/**` only |
| `ssh2` | 1.17.0 | MIT (its dependencies `asn1`, `bcrypt-pbkdf`, `safer-buffer`, `tweetnacl`: MIT, BSD-3-Clause, MIT, Unlicense) | SSH client for connector tunnels (C5): host-key pinning and `direct-tcpip` forwarding. Writing SSH key exchange by hand is not defensible. | `src/agent-host/connectors/tunnel/**` only (and test fixtures) |

Development only: `@types/ssh2` (MIT), with the existing tool chain (`electron`, `electron-vite`, `vite`, `vitest`, `@playwright/test`, `eslint`, `typescript`, `electron-builder`, `prettier`).

## How the two new packages are installed and built

- **Installed without install scripts.** `npm install --ignore-scripts unpdf ssh2`. `ssh2` has two optional native helpers (its own crypto binding and `cpu-features`, which pulls `nan` in as a build tool). They were not built, and must not be: a binary built for Node's ABI must never be loaded by Electron. Without them `ssh2` uses its pure-JavaScript paths, which is the configuration the app is tested in. `electron-builder.yml` sets `npmRebuild: false` so packaging does not build them either.
- **`unpdf` is compiled into the parser bundle.** It ships as ES modules only, and the main-process bundles are CommonJS, so `electron.vite.config.ts` excludes it from externalisation: its code is compiled into the build output as a chunk of its own (`out/main/chunks/pdfjs-*.js`, about 2 MB) that only `out/main/parserChild.js` loads. Everything else in this table is loaded from `node_modules` at run time.
- **`unpdf` runs only in the parser child**, a utility process started by the main process for one file at a time, with no file or network access (see `eslint.config.js`, the `src/parser-child/**` block) and under the limits in `PARSER_LIMITS` (`src/shared/attachments.ts`).

## What was checked, and what was not

Checked in this repository on Linux, on the day the packages were added:

- `unpdf` 2.2.3 loaded under plain Node and extracted the text of a one-page PDF built in the test (`extractText` returned the page's text and a page count of 1).
- `ssh2` 1.17.0 loaded under plain Node with no native helper present (`require('ssh2')` exposes `Client`, `Server` and `utils`).

- The bundling: `npm run build` produces the PDF.js chunk, the bundle contains no `require("unpdf")`, and the built `parserChild.js` extracts text under plain Node (`test/unit/parser/supervisor.test.ts` forks the built file when it exists, and in CI fails when it does not).

Checked since, at the phase 1c integration (2026-12-05), on Linux:

- `unpdf` inside a real Electron utility process started by the main process: the end-to-end tests read PDFs dropped on the chat, PDFs in a bot's folder and a PDF fetched from a web server through the real child (`test/e2e/attachments.spec.ts`), and show that a reader given too little memory or too little time fails that one file only.
- `ssh2` inside the Electron agent-host utility process, without its native helpers: a connector call through the stand-in SSH server, the tunnel closed afterwards, and a changed host key refused before sign-in (`test/e2e/connectors.spec.ts`, `test/e2e/contract.spec.ts`). The tunnel builder also ran handshakes with ed25519, RSA and ECDSA host keys and key and password sign-in there by hand.
- What an Electron utility process really honours, found by trying (and the reason the reader is described as limited, not sandboxed): an empty `env` object is treated as "not given" and the child inherits everything, so one marker variable is passed and the child clears what it finds; `--max-old-space-size` in `execArgv` is ignored while `--js-flags=--max-old-space-size=N` is applied; Node's permission flags are accepted and not applied, so they are not passed.

Not checked:

- Inside a packaged build: the PDF.js chunk inside an asar, and starting the reader with the run-as-Node fuse off. The `windows-installer` CI job packages the app with `npmRebuild: false` (the build tool reports that it skipped the rebuild) and starts it once, but that start reads no document and opens no tunnel.
- A Windows desktop, for both packages. On the hosted Windows CI runner the end-to-end tests that read PDFs through the real reader process (`test/e2e/attachments.spec.ts`) and that call a connector through the stand-in SSH server (`test/e2e/connectors.spec.ts`) pass, against the built app in `out/`, not a packaged one.
- `ssh2` against a real OpenSSH server.
- The licences were read from each package's `package.json` and licence file as installed; no separate licence audit was made.

## Decisions against a dependency

Written by hand on Node built-ins instead of taken as packages: ZIP, XML, DOCX, XLSX, PPTX and CSV readers (`node:zlib`), IMAP, SMTP and MIME (`node:net`, `node:tls`), the PostgreSQL, MySQL/MariaDB and SQL Server (TDS 7.4) wire clients (`node:net`, `node:tls`, `node:crypto`), SQLite (`node:sqlite`), OAuth with PKCE (`node:http`, `node:crypto`, `fetch`), and the OpenAPI importer.

## Phase 2: no package added

None added. The contract for phase 2 (2026-12-05) adds no runtime dependency and no development dependency: `package.json` is unchanged, and `test/unit/staticRules.test.ts` still pins the runtime list to `react`, `react-dom`, `ssh2`, `unpdf`, `zod` and `zustand`.

Decided against, with the reason:

- **An MCP SDK.** The protocol as this app uses it is JSON-RPC 2.0 over lines on a process's standard streams or over HTTP with server-sent events: a handshake, `tools/list` and `tools/call`. That is a few hundred lines on `JSON`, `fetch` and the SSE reader already in `src/providers/sse.ts`. An SDK would bring its own transports and process spawning into the agent host, where starting a process is allowed only through the command runner (a lint rule and a test hold that), and its own dependency tree to audit. Written by hand in `src/agent-host/mcp/`.
- **A YAML package.** A skill's front matter is a handful of flat `key: value` lines. It is read by hand, and anything outside that small subset is refused rather than interpreted. (The OpenAPI importer already has its own small YAML reader, for the same reason.)
- **An AWS SDK.** Bedrock needs Signature Version 4 and the event-stream framing; both are `node:crypto` and a CRC-32 (`src/providers/aws/`).
- **A WebSocket package** for Slack's Socket Mode: Node's built-in `WebSocket` is what the Discord gateway already uses.
- **A signature library** for plugin packages: Ed25519 verification is in `node:crypto`.

## Phase 3: no package added

None added. The contract for phase 3 (2026-12-05) adds no runtime dependency and no development dependency: `package.json` and `package-lock.json` are unchanged, and `test/unit/staticRules.test.ts` still pins the runtime list to `react`, `react-dom`, `ssh2`, `unpdf`, `zod` and `zustand`.

Decided against, with the reason:

- **An Agent Client Protocol (ACP) SDK** for driving the owner's coding programs. As this app uses it, ACP is JSON-RPC 2.0 over an agent's standard streams: a handshake, a new session, one prompt, a stream of updates, and a few requests from the agent that this side answers by code. That is a few hundred lines on `JSON` and the long-running process helper the model runner already uses (`src/agent-host/sandbox/longProcess.ts`; the plan had named the MCP client's stdio service, the code uses this one). An SDK would bring its own process spawning into the agent host, where starting a process is allowed only through the sandbox folder (a lint rule and a test hold that), and would decide for itself how an agent's permission questions are answered, which is exactly the part this app must decide. Written by hand in `src/agent-host/engines/acpClient.ts` (`engines/acp.ts` re-exports it).
- **A diff library** for review worktrees. The diff is git's own: a review worktree exists only when git is on the computer, and `git diff` and `git apply` are what produce the patch and land the accepted files. Showing a unified diff needs a line splitter, not a library. A second diff implementation beside git's would be a second opinion on what changed.
- **A WebSocket package** for the relay client. Node's built-in `WebSocket` (already used for the Discord gateway and Slack's Socket Mode) is enough for one outbound connection, and there is no relay to connect to in this build.
- **A crypto library** (libsodium, noble, tweetnacl) for the relay's end-to-end encryption and the licence check. `node:crypto` has X25519 key agreement, HKDF, AES-256-GCM and Ed25519 verification. These are the primitives the design uses; a library would add nothing but a second implementation to audit.
- **A speech SDK** (a vendor's client, or a local speech engine as a native module). Speech goes through an HTTP endpoint the owner names: a server on this computer or an API that speaks the common `/v1/audio/transcriptions` and `/v1/audio/speech` routes. That is `fetch` with a multipart body. A native speech engine would be a native module to build per platform, and a vendor SDK would tie voice to one vendor.

**At the phase 3 integration (2026-12-05): still none.** `package.json` and `package-lock.json` are unchanged after the nine builders and the integration. One correction to the list above: the relay's payload cipher is AES-256-GCM from `node:crypto`, as written. A builder had used ChaCha20-Poly1305, which Node offers and the runtime the app ships in (Electron, on BoringSSL) does not through `createCipheriv`; the first end-to-end run found it. The lesson for any later use of `node:crypto`: a primitive has to be tried inside Electron, not only under Node.

## Stage 5 (2026-12-07): no package added; one set of data files compiled in

`package.json` and `package-lock.json` are unchanged: the six runtime dependencies are the same six.

One thing was added that is not code and not a package: **the packed character tables ("CMaps") of PDF.js**, 168 files, 1.17 MB, compiled into the parser as `src/parser-child/pdfCmapData.ts` (base64 of one compressed block) with their licence beside it (`src/parser-child/pdfCmaps.LICENSE`). They are Adobe's tables, under the BSD 3-Clause licence, in the packed form PDF.js distributes. `unpdf` bundles PDF.js without them and looks for them in `pdfjs-dist` when that package is installed; without them, Chinese, Japanese and Korean text in a font that is not inside the PDF is silently left out. Adding `pdfjs-dist` as a dependency for 1 MB of data was the alternative; copying the data in, pinned to the release, was chosen because it adds no code.

- **Where they came from:** the `cmaps` folder of `pdfjs-dist` 6.5.438, the release `unpdf` 2.2.3 names as the PDF.js it was built from (its `devDependencies`). The package was downloaded once to run `scripts/pack-pdf-cmaps.mjs`, whose header gives the three commands; it is not installed and not a dependency.
- **What holds them to that:** `test/unit/parser/pdfFonts.test.ts` pins the count, the hash of the tables and the version against `unpdf`'s own, and the loader checks the hash before it uses them. When `unpdf` is updated to a PDF.js of another release, that test fails until the tables are packed again from the matching `pdfjs-dist`.
- **Not added:** the standard-font files of `pdfjs-dist`. PDF.js needs them to draw a page, which this app never does; text in the 14 standard fonts is read without them (tested).

The readers for old Office files, the encodings, the DNS and autoconfig lookups, the upload sessions and the certificate store use Node's own modules only (`node:tls`, `node:dns`, `node:crypto`, `node:zlib`, `node:child_process` for the one PowerShell call).
