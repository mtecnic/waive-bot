# Contributing to waivebot

Thank you for looking. This file says how to get the app running from source, what a change has to pass, and the few rules that are not obvious from the code.

If you found a security problem, do not open an issue. [SECURITY.md](SECURITY.md) says how to report it privately.

## Get it running

You need Node.js 22 or newer and npm. Git is optional.

```
git clone https://github.com/mtecnic/waive-bot.git
cd waive-bot
npm run setup     # checks Node, installs dependencies, makes sure Electron was downloaded
npm run dev       # starts the app in development mode
```

On Windows, `setup.ps1` does the same from PowerShell; on Linux and macOS, `setup.sh`.

Development mode is weaker than a built app (the strict content policy and the request filter are not installed under the dev server). Do not use it with real mail or real data. For that, run `npm run build` and then `npm start`.

## What a change has to pass

Run these before you open a pull request. CI runs the same on Linux and on Windows.

```
npm run typecheck
npm run lint
npm run build
npm test                 # unit tests; build first, some of them start the built document reader
npm run test:e2e         # end-to-end tests; they drive the bundle in out/
```

On Linux without a display, wrap the end-to-end tests: `xvfb-run -a npm run test:e2e`.

A pull request is merged when all four CI jobs are green on its last commit: `check` (Linux), `windows-test`, `windows-installer` and `test-db-passwords`. The [README](README.md#what-was-proven-and-where) says what each job does.

## Rules that are not obvious

**Six runtime dependencies, and a test that counts them.** The app ships `react`, `react-dom`, `zustand`, `zod`, `unpdf` and `ssh2`, and nothing else. A new runtime dependency needs a reason in [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md) and a change to the test that pins the list. Most things the app needs (mail protocols, database wire protocols, MIME, the Discord gateway) are written in the repository for this reason.

**The folders have boundaries, and the linter holds them.** The renderer cannot import from the main process or the agent host; the agent host cannot import from the main process; `src/shared` imports from none of them. `npm run lint` fails when a boundary is crossed. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains which process may do what.

**Decisions about permission are made in the main process.** Nothing a model writes, no tool result, no mail, no message from a chat platform and no file content may create, widen or satisfy an approval. If your change touches approvals, grants, send rules, learned trust, the vault or the sandbox, read [SECURITY.md](SECURITY.md) first and say in the pull request which of its rules you relied on.

**Tests wait for the thing they check.** A test never sleeps for a fixed time and then asserts: that fails on a slow machine and wastes time on a fast one. Use `vi.waitFor`, `expect.poll`, or the helpers in `test/fixtures/waits.ts`. A check that something did *not* happen uses `quiet()` from that file, with a comment saying what would have happened.

**Tests never talk to a real service.** Mail servers, sign-in services, Discord, Telegram, Slack, web sites and models are stand-ins under `test/fixtures`. A stand-in enforces what the real service documents; it is not the real service, and the documents say so wherever it matters.

**A failing test is fixed at its cause.** Do not skip, weaken or delete a test to get a green run. If behaviour changed on purpose, change the test and say why in the pull request.

**No secrets, real names, real addresses or real hostnames in the repository.** Test data uses `example.test`, `example.com` and made-up names. A unit test scans the tree for things that look like keys and for hostnames that are not on its list.

**Say what was proven, and where.** The documents in this repository separate "a test passed on this machine" from "it works". If your change was tried only against a stand-in, or only on Linux, write that down in the place the documents already keep such notes.

## Writing

The app is for owners of small businesses, not for developers. Text that a user reads (labels, errors, approval cards, the documents) is written in plain words: what happened, what it means, what to do next. No codes without a sentence, and no jargon where an ordinary word exists.

Comments in the code say why, not what.

## Where to start reading

| If you want to change | Start with |
|---|---|
| What a bot is allowed to do, and when it asks | `src/shared/approvals.ts`, `src/main/approvals/`, [SECURITY.md](SECURITY.md) |
| The agent loop and tools | `src/agent-host/loop/`, `src/agent-host/tools/` |
| Models and providers | `src/providers/` |
| Mail | `src/agent-host/mail/` |
| Databases and other data | `src/agent-host/connectors/` |
| Discord, Telegram, Slack | `src/agent-host/gateway/` |
| The Windows command container | `native/waivebot-run/`, `src/agent-host/sandbox/` |
| The pages of the app | `src/renderer/src/features/` |

[docs/README.md](docs/README.md) lists every document and what it is for.

## Licence

By contributing you agree that your contribution is licensed under the [MIT licence](LICENSE) of this repository.
