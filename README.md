<p align="center">
  <img src="build/icon.png" width="96" height="96" alt="">
</p>

<h1 align="center">waivebot</h1>

<p align="center"><b>A small team of AI bots that runs on your own PC, and asks before it acts.</b></p>

<p align="center">
  <a href="https://github.com/mtecnic/waive-bot/actions/workflows/ci.yml"><img src="https://github.com/mtecnic/waive-bot/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
</p>

<p align="center">Made for Windows · open source under the <a href="LICENSE">MIT licence</a> · version 0.1.0, <a href="CHANGELOG.md">not yet released</a></p>

waivebot is a desktop app for people who run a small business and have no back office. Its bots read the inbox and write draft replies, pull the figures out of invoices and other documents, watch a web page or a price, and answer questions from your own data. They work with a model on your own computer or with a hosted one, whichever you choose. Keys and logins stay on your machine, and nothing is sent anywhere except to the model and the services you set up.

What is different: by default, anything that changes something waits for your yes, with the whole content shown first. You answer where you are, and you decide, bot by bot, how much runs without asking.

![A conversation in waivebot. The owner asked for an invoice. The bot's request to write the file is shown inside the conversation, with the whole text of the invoice and four answers: Allow once, Allow for this task, Always allow this, Don't allow](docs/screenshots/approval-in-chat.png)

Every picture in this file is taken from the running app by a test, with made-up data and a scripted stand-in for the model.

## What it does

- **Handles the inbox.** Sorts new mail, writes draft replies, and sends only what you allow. It connects to any mailbox by IMAP and SMTP with a password, and to Gmail and Microsoft 365 by sign-in once you have registered an app of your own with them. One-time codes, password resets and security alerts are kept from every bot and every model.
- **Reads your paperwork.** PDF, Word, Excel and PowerPoint files, the old Office formats included, in a separate limited process that is handed the bytes of one file and never a path.
- **Answers from your own data.** SQLite, PostgreSQL, MySQL, MariaDB and SQL Server, web services, a WooCommerce or Shopify shop, a Stripe account, your books in QuickBooks, a smart home on Home Assistant, spreadsheets in Google Sheets, and CSV files in a folder you share. A database is read-only unless you switch changes on.
- **Works to a schedule, or when something arrives.** A task runs at set times, when new mail matches, or when a file lands in a watched folder. If you choose it for a task, its result also reaches you as a direct message on Discord or Telegram. "Remind me at 5 to call Ada" works too, and needs no model at 5. A lead bot can split a goal into tasks, hand them to helper bots and write up the result.
- **Keeps going with the window closed.** On Windows it stays in the notification area. A bot can also be reached from Discord, Telegram or Slack.
- **Keeps a bot's commands in a container.** On Windows each command runs inside an AppContainer that the app tests at every start and uses only if every test passed; on Linux, inside namespaces. Where no container holds, every command asks first.
- **Counts what it uses.** Ceilings for tokens and cost, per task and per day, are held by the app and not by the model.

## You stay in charge

- **Answer where you are.** A request appears inside the conversation it belongs to, in a bar at the bottom of every other page, and on the Approvals page. If you switch it on, it also arrives as a direct message on Discord or Telegram, with buttons that answer only for your own account.
- **Five levels per bot.** "Read only", "Ask for everything" (the default), "Auto inside its folder", "Trusted" and "Full auto". Each says what runs without asking and what still asks.
- **Trust that is learned from your own answers.** Sending mail asks at every level. Allow the same kind of message to the same address three times in a row, and the next request offers to stop asking for exactly that. One "Don't allow" ends it, and every such rule is listed with a "Take back" button.
- **Things no level lifts.** Deleting a bot's whole folder, a command the app recognises as downloading, installing or sending something, a command that no container holds and a few more ask every time, at Full auto too. A bot that reads what strangers wrote, sees private data and has an unasked way out is held back until you allow that combination yourself.
- **Text cannot approve.** Nothing a model, a mail, a web page or a chat message says counts as a yes. Only your own answer does: a button in the app or, where you switched that on, a button in your own direct messages on Discord or Telegram.
- **A record you can check.** Every action a bot takes and every answer you give is a line in a chained activity log, in which a changed or missing line shows. The check catches accidental damage and simple edits, not a program that rewrites the whole record.

## Start it

You need Node.js 22 or newer (with npm) and Git. In PowerShell on Windows, or in a terminal on Linux:

```
git clone https://github.com/mtecnic/waive-bot.git
cd waive-bot
npm run setup
npm run build:helper
npm run dev
```

`npm run build:helper` compiles the small Windows helper of the command container; on other systems it says "skipped". When the window opens, a guide in the chat looks for a model server on this PC (Ollama, LM Studio, llama.cpp or vLLM) and offers the one it finds, or takes a key for a hosted one. With a model already running, a first reply takes two clicks and no typing. If you have no model yet, install [Ollama](https://ollama.com/download) and open it: the guide then offers to have it download a model that fits your PC.

This is a run from the source code, which is weaker than an installed app and is meant for trying it out. [Install and start on Windows](#install-and-start-on-windows) says why, has the installer, and says what to do when something does not start.

## How far this has been proven

Every pull request is tested on hosted Linux and Windows machines. There the Windows installer is built and the packaged app is started once. The database clients were tried against real servers. **Everything else outside the app was a stand-in** (mail providers, Microsoft, Google, Discord, Telegram, Slack, web sites), **and every model answer in every test came from a script.**

One person has installed it on their own Windows PC and reported, on 2026-12-24, that it works. What they tried was not written down, so nothing more is claimed from it. No test has run in a Windows desktop session, with a real model, a real mail account or a hosted database: the hosted Windows machine is a Windows Server with nobody at the screen. The installer is not signed. How well a real model does the work can now be measured with one command (`node scripts/scorecard.mjs`); no result has been published yet.

Two sections say exactly what was shown and what was not: [What was proven, and where](#what-was-proven-and-where) and [What is not built, and what is not proven](#what-is-not-built-and-what-is-not-proven).

**Contents**

- [Install and start on Windows](#install-and-start-on-windows)
- [Feature tour](#feature-tour)
  - [First run](#first-run)
  - [Models](#models)
  - [Chat and the agent](#chat-and-the-agent)
  - [Commands on Windows: the protective container](#commands-on-windows-the-protective-container)
  - [Approvals, levels and learned trust](#approvals-levels-and-learned-trust)
  - [Budgets, the activity log and the safety rules](#budgets-the-activity-log-and-the-safety-rules)
  - [Memory](#memory)
  - [Bots, the Team page, group chats, hand-offs, the lead bot and goals](#bots-the-team-page-group-chats-hand-offs-the-lead-bot-and-goals)
  - [Scheduled and mail-triggered tasks](#scheduled-and-mail-triggered-tasks-scheduled-tasks-page)
  - [Working with the window closed](#working-with-the-window-closed)
  - [Email, attachments and calendar](#email-attachments-and-calendar-mail-page)
  - [Your data: web services, databases, folders, webhooks](#your-data-web-services-databases-folders-webhooks)
  - [Messaging](#messaging)
  - [Web and add-ons](#web-and-add-ons-web-search-mcp-servers-skills-plugin-packages)
  - [Workflows and Power tools](#workflows-and-power-tools)
  - [Seeing what happened](#seeing-what-happened-traces-the-friction-report-and-where-waivebot-connects)
  - [Bringing a Hermes or OpenClaw setup across](#bringing-a-hermes-or-openclaw-setup-across)
- [Feature status table](#feature-status-table)
- [What was proven, and where](#what-was-proven-and-where)
- [What is not built, and what is not proven](#what-is-not-built-and-what-is-not-proven)
- [How it is built](#how-it-is-built)
- [For developers: all commands](#for-developers-all-commands)
- [Before a release](#before-a-release)
- [Documentation](#documentation)
- [Licence](#licence)

## Install and start on Windows

You need **Node.js 22 or newer** (with npm) and **Git**. Everything else is fetched by npm.

**From the source code** (the way to follow the newest changes). In PowerShell:

```
git clone https://github.com/mtecnic/waive-bot.git   # the first time only
cd waive-bot
git pull                 # later: get the newest version
npm run setup            # checks Node, installs what is needed, makes sure Electron was downloaded
npm run build:helper     # compiles the small helper that keeps bots' commands in a protective container
npm run dev              # starts the app
```

- `npm run build:helper` uses the C# compiler that is part of Windows, so nothing has to be installed for it. It writes `build\win\waivebot-run.exe`. Run it again after a `git pull` that changed `native\waivebot-run`. **Without the helper the app still works**, but commands are not contained: every command a bot wants to run then asks you first, and scheduled tasks cannot run commands. Settings and the Approvals page say which case applies.
- A run from the source code is weaker than an installed app: the strict content policy and the request filter are not installed under the development server, and the developer tools are available. Do not use it with data you cannot afford to expose. "Start with Windows" cannot be switched on in a run from the source code.
- At the first start the app checks the container, which takes ten seconds and more on a slow PC. Until that has finished the bots wait, and the chat says that the protective container is being checked.

**As an installed app.** `npm run dist:win` builds the helper, the app and then an installer in the `release` folder (`waivebot Setup 0.1.0.exe`, for x64 and arm64). The same installer is built by the `windows-installer` CI job on every pull request and can be downloaded from that run on GitHub (the artifact named `waivebot-windows-installer-unsigned`). It is **not signed**, so Windows may warn about an unknown publisher. It is set up to install for your own account and to let you choose the folder, and it carries the app's own icon. There is no auto-update. **Installing it was never tried by the developers**: the CI job starts the unpacked app that is made beside the installer and installs nothing.

**If it does not start**

- `Error: Electron uninstall`: Electron's program was not downloaded during install. `npm run dev` repairs this itself; to do it by hand run `node node_modules/electron/install.js`.
- `Cannot find native binding` during setup: this PC would not load the native helper Electron's installer unpacks with (often a Windows security policy or antivirus rule; the message about an npm bug is misleading). Setup then unpacks the same verified download with `tar` or PowerShell instead. To do it by hand in PowerShell:

  ```
  $v = (Get-Content node_modules/electron/package.json | ConvertFrom-Json).version
  $zip = Get-ChildItem "$env:LOCALAPPDATA\electron\Cache" -Recurse -Filter "electron-v$v-win32-*.zip" | Select-Object -First 1
  Expand-Archive $zip.FullName node_modules/electron/dist -Force
  Set-Content -NoNewline node_modules/electron/path.txt electron.exe
  ```
- PowerShell refuses to run `setup.ps1`: use `npm run setup` instead; it does the same.
- `Port 5173 is in use`: not an error. Another development server holds that port and the next free one is used.
- `npm run build:helper` says the C# compiler was not found: it looks under the Windows folder (`Microsoft.NET\Framework64\v4.0.30319\csc.exe`, then the same under `Framework`). The app works without the helper, as described above.

On Linux and macOS the same commands work (`./setup.sh` or `npm run setup`, then `npm run dev`); `npm run build:helper` says "skipped" there. macOS was never tried.

## Feature tour

Each section ends with a **State** line. It uses one of five phrases:

- **Works (tested here)**: the feature needs no outside service, and its real code ran in the tests, on the hosted Linux and Windows runners unless the section says otherwise (see [What was proven, and where](#what-was-proven-and-where)). The model was still a script.
- **Tested against mock services only**: it talks to something outside the app, and that something was a stand-in.
- **Interface only**: the screens and rules exist, but nothing behind them does the work.
- **Off until you supply ...**: it does nothing until you bring the named thing.
- **Not built**: nothing exists yet. (Used in the status table only.)

The pictures are taken from the app by the test suite (`test/e2e/screenshots.spec.ts`), all of them on 2026-12-16 with the look the app has now. They show test data: made-up shops and people, addresses that end in `.example` or `example.com`, temporary folders, and a scripted stand-in model, shown as `qwen3:14b`, `Mock / qwen3:14b` or `mock-model` depending on the test.

Two words that come up often: a **token** is the unit models count text in (roughly three quarters of a word), and a model's **context** is how many tokens it can keep in mind at once.

### First run

- A guide appears in the chat on a fresh profile. It needs no model itself. It looks for a model server on this PC and offers the one it finds. A first reply takes two clicks and no typing.
- If Ollama is running but empty, the guide lists the models that fit this PC's memory, and one press has Ollama download the one you choose, with progress and a Stop button. The model comes from Ollama's own library, and Ollama checks every file. Nothing is downloaded without that press. If you have no Ollama, the guide opens its download page; install it, come back and press "Look again". The list has a date, the fit is an estimate, and none of these models was tried with this app. In Settings the same list is under "Download another model".
- If nothing is found, you can pick a hosted provider and paste a key, which is tested at once. A refused key is not saved. "Another server" takes any OpenAI-compatible server by its address, with no key, a key sent the usual way, or a key in a header you name.
- "Look on my network" is opt-in. It asks only private addresses around this PC whether a model server answers, and sends no key and none of your text. Servers found once are asked again at each start, until you press Forget.
- A health check sends a real test message and reports reachability, speed, memory (context size) and tool use, with a fix where one exists. For Ollama and LM Studio a too-small context can be fixed with one tap. The first check of a model on this computer or on a server of your own waits up to five minutes, because the model may still be loading, says so, and can be stopped.
- After the first reply the guide offers six goals: just chat, a bot in Discord, handle my inbox, sort invoices and documents, watch a site or price, ask my own data. Each asks only for what it needs. Setup can be left and resumed.

<p>
<img src="docs/screenshots/onboarding-found.png" width="49%" alt="The setup guide in the chat says it found a model on this PC and offers one button to use it">
<img src="docs/screenshots/onboarding-health.png" width="49%" alt="The guide's model check with four ticks: it answers, speed usable, memory large enough, can use tools">
</p>

![The guide asks what to do first and lists the goal cards (the sixth, "Ask my own data", is partly out of view)](docs/screenshots/onboarding-goals.png)

Gaps: the network look never ran on a real network. The one-tap fix reaches 32,768 tokens, below the 64,000 the app prefers. The "five-minute onboarding" was never timed.

State: Tested against mock services only

### Models

- **Local runtimes**: Ollama, LM Studio, llama.cpp `llama-server`, vLLM and any OpenAI-compatible server. The app reads the context the model is really loaded with. An advanced preset talks to a local Ollama through Ollama's own API instead.
- **Hosted APIs**: presets for OpenAI, Anthropic, Google Gemini, xAI and OpenRouter, plus two advanced ones: OpenAI's Responses API and AWS Bedrock. Adapters are checked against recorded or hand-written example streams.
- The advanced presets and the "any OpenAI-compatible server" option appear only with simple mode off (simple mode is the default; see [Chat and the agent](#chat-and-the-agent)).
- **Roles**: a bot has its own model, and four roles can each have a model: main, planner, fast and vision (for reading pictures). The role settings are shown only with simple mode off; unset roles use the main model.
- **Small-model profile**: for a local model with a small context the app uses shorter instructions, at most twelve tools, one tool call at a time, and mends broken tool calls once. The numbers are design values, not measurements.
- **Managed runner**: point the app at a `llama-server` program and a model file you already have. It starts, watches, restarts and stops the runner. Downloading a runner or a model for you is switched off: the catalogue is empty.
- **Failover**: a busy server is retried, a second key or a backup model can take over, and a model that stops answering is timed out.

![Settings panel for the built-in model runner, shown running with a 16,384-token window and a note that only a stand-in was used](docs/screenshots/settings-model-runner.png)

(In this picture the file name `mockLlamaBinary.mjs` is the test stand-in, used for both the runner and the model file. The group chat behind the panel has nothing to do with it, and the panel is scrolled, so its first line belongs to the setting above.)

Gaps: no real runtime, hosted API, GPU or model file was ever used. Subscription limits are not shown beside API spend.

State: Tested against mock services only

### Chat and the agent

- Each tool call shows as a card with one plain line. A long task shows its to-do list. You can stop it, add to it while it runs, or ask for a plan first.
- **A bot that needs your yes asks in the conversation.** The card of the action shows the whole request (what will be done, where, any warning) with its answer buttons, and says how you answered once you have. A plan waiting for your yes is answered in its own card the same way. You do not have to leave the chat. The picture at the top of this file shows such a card; [Approvals](#approvals-levels-and-learned-trust) has the rest.
- **Files and commands**: a bot works in a folder you give it. File changes are kept so one click undoes them. On Linux with user namespaces (a Linux feature that fences a program in) a command can change files only in the bot's folder, cannot open protected places such as saved keys, and has no internet unless that bot's network rule is unrestricted. It can still read other files on the computer. This was tested as root in a container only, not as an ordinary user. On Windows the same holds inside the Windows container where its start-up check passes (there a command cannot read your other files at all; see [the next section](#commands-on-windows-the-protective-container)); that was checked on a hosted CI machine only.
- **Web fetch**: a bot can read a page once you give it network access (off by default). Each page asks first with its exact address, unless you chose "always allow" for that site or set the bot to Trusted or Full auto. If you limit a bot to named sites, any other site is refused without asking.
- **Browser**: each bot has its own hidden browser window that you can show and watch. It is separate from your browser and does not know your sign-ins. Typing into a page asks, with the exact text, at every level but Full auto.
- **Web search**: works once you add a search service (SearXNG, Brave or Tavily). There is none by default.
- A file a bot wrote opens beside the chat with its earlier versions and a line-by-line difference.
- Conversations are kept and reopen after a restart. "Simple mode" (the default) hides technical detail and some pages; this file says where.
- **Light and dark.** The window follows the light or dark setting of your system. There is no switch for it in the app.

<p>
<img src="docs/screenshots/core-chat-done.png" width="49%" alt="Chat after a task: the card of a command says You allowed this once, then the final answer, an undo link for one file, the to-do list complete and the file the bot wrote">
<img src="docs/screenshots/look-dark.png" width="49%" alt="A finished conversation in the dark scheme: the owner's message, two files the bot changed, each marked You allowed this once, the answer and an undo link">
</p>

![Chat on the left and the file pane on the right, showing an earlier version of a plan and what changed since](docs/screenshots/power-file-pane.png)

Gaps: undo covers file tools, not what a command changed. On macOS, on Linux without namespaces, and on Windows where the container's start-up check fails or its helper is missing, commands are not contained and every command asks first. Inside the Linux container other files stay readable, and nothing shows that an ordinary user can set that container up. On Windows a Git command runs outside the container, on your yes each time or by a rule learned from your answers (see [Commands on Windows](#commands-on-windows-the-protective-container)). Web sites and search services were stand-ins. Driving your own signed-in browser is an interface only.

State: Tested against mock services only

### Commands on Windows: the protective container

A bot can run commands (PowerShell on Windows) in its own folder. The app starts each command through a small helper program of its own, inside a Windows **AppContainer** with a **job object**. In plain words:

- **Files.** A command can change files only in the bot's folder and its private scratch folder. It cannot read your profile, other programs' data or the app's own data at all. It can read the Windows folder and Program Files, as every such program can, and extra folders you made readable for that bot.
- **Internet.** A bot whose internet is off, or limited to a list of sites, gets no network at all in its commands, because a list of sites cannot be enforced for a command. A bot that may open any website gets the internet.
- **Stop.** Stop and the time limit end the command and everything it started.
- **Checked before it is believed.** Each time the app starts, it tries all of this for real in a fresh container: a write inside must work; a write outside, a read outside and a connection to this computer must fail; a started program must be gone after the helper is ended; PowerShell must run inside. Only if every check passed is the container used. The result is remembered for the next start and checked again in the background.
- **If any check fails, or the helper is missing**, the app says which check failed (in Settings and in Approvals) and falls back: commands run as ordinary programs under your account, **every command asks first**, "Always allow" is not offered for commands, and scheduled tasks cannot run commands.

With the container in force, "Always allow" is offered only for a single read-only command from a short fixed list (such as `Get-ChildItem` or `Get-Content` with plain arguments). Everything else asks each time at the default level. From "Auto inside its folder" up, a command that is held inside the container and carries no warning sign runs without asking (see [the levels](#approvals-levels-and-learned-trust)); a command with a warning sign asks, with one exception at Full auto (same place).

**Limits you will meet:**

- **Git asks, and runs outside the container.** On the machines tried so far, Windows does not let a program inside the container open its NUL device, and Git needs that at every start. So a Git command is put to you as a request, with a plain statement that it will run outside the container, as an ordinary program under your account. There is no "Always allow" for it. After you have allowed the same kind of Git command in the same folder three times in a row, the request offers "Allow and stop asking for this" (see [learned trust](#approvals-levels-and-learned-trust)); that choice holds while you are at the app. A scheduled task, a workflow and any other run with nobody there cannot use Git unless you switch that on (below), and a workflow's check command never can. A `push` asks every time unless you switch on that it can be learned too. A command that can throw work away (`reset`, `clean`, `checkout`, `rebase` and the like) and `clone` always ask. When the app's own look at the repository finds something through which Git could start a program or go somewhere else, the card says so. The app starts it in the bot's folder, stops it at its time limit and switches off Git's hooks, but nothing keeps it in that folder: read the command before you say yes.
- **Other programs that need the NUL device fail inside.** In the command prompt, `> nul` fails with "Access is denied". PowerShell's own `| Out-Null` and `> $null` work. The bot is told why.
- **Python, and other tools outside Program Files.** The app makes readable the folders of the PowerShell, Git and Node it found, and Python's for a command that names Python; the first such command of each bot takes some seconds longer. The app can open a folder only if your account may change its access rights. For a Python that an administrator installed outside Program Files (in `C:\Python313`, say) it may not: then the command runs without Python, and its card in the chat says so, with one line an administrator can run once. The app shows that line only there, in a part of its own headed "From waivebot". Do not run one that a bot writes or that stands in what a command printed: any program can print such words. Installing Python for all users into Program Files settles it as well. Any other tool installed outside Program Files is "not found" inside. In Python, `tempfile.mkdtemp` and `TemporaryDirectory` fail inside.
- **A Node script that reads what another program prints waits for ever**, until the command's time is up. That is how `execSync`, `spawn` and `fork` work by default, and tools that split their work over several processes (some test runners) are built on it. A script that lets the other program print directly or into a file works, and so do worker threads and `npm run`. The bot is told.
- **`del` of the command prompt fails inside.** PowerShell's `Remove-Item` (also as `rm` and `del`) works. The bot is told. As always in PowerShell, the folder a command stands in cannot be deleted, moved or renamed; it has to go to another one first.
- **Nobody sees a window that a command opens.** Commands are kept away from your screen, and that works both ways: a chart from Python or a program a command starts stays invisible. Bots save a picture instead. Where a PC does not manage that, Settings and Approvals say that commands could see your screen.
- **A command cannot reach a program on this PC**, for example a local model server on 127.0.0.1. Windows blocks that for every AppContainer, and the app adds no exemption.
- **The access entries the helper writes on folders stay** until the app removes them: when a bot is deleted, given another folder or loses an extra one, and at each start for what is left over ([SECURITY.md](SECURITY.md) names the few that stay longer).
- **It is not a virtual machine.** An AppContainer shares the Windows kernel and your session; a flaw in Windows can lead out of it.
- **Add-on programs and coding programs.** A local add-on (MCP) program is started inside the same container; if it cannot start there it is not started outside, unless you switch on "Run without the container" for that one program. A coding program (Claude Code, Codex CLI, Copilot CLI) cannot read its own sign-in from inside and is expected to need that switch.

Where this was checked: on the hosted Windows Server CI runner only, by tests that run real commands in the real container. Never on a Windows 10 or 11 desktop, on arm64, with tools installed per user, or beside a security product. The full description, with every known limit, is in [SECURITY.md](SECURITY.md) under "Commands a bot runs".

On Linux a similar container is built from namespaces (`unshare` and `setpriv`); it was tested as root in a container only. On macOS, and wherever no container is in force, every command asks first.

State: Works (tested here), on the hosted Windows runner only

### Approvals, levels and learned trust

**One inbox for every question, answered where you are.** A file write, a command, a web page, an email, a hand-off: each waits with its complete content. The answers are allow once, allow for this task, always allow, or don't allow; a request shows only the answers that suit it. "Allow for this task" is for the time you are there: what the bot asks for later in the same task while nobody is there is put to you again. Sending mail has no "always allow" button; that is what a sending rule, or learned trust, is for. With no answer, nothing is done.

**Three places to answer, all in the app's window.**

- **In the chat**, inside the card of the action that asks. The card shows the whole request (what will be done, where, any warning) with its answers, and says how you answered once you have. A plan waiting for your yes is answered in its own card the same way. The picture at the top of this file shows it.
- **On any other page, and with Settings open**, in a bar at the bottom of the window: the oldest waiting request in one line with its warnings and the same buttons, how many more wait, and the whole request on one click.
- **On the Approvals page**, which lists everything, including what a bot left while nobody was there, and where standing permissions are taken back.

An action is shown as waiting only when you are really being asked: one that a rule or a standing permission allows never says so.

<p>
<img src="docs/screenshots/approval-bar.png" width="49%" alt="The Activity page with the approval bar at the bottom of the window: Office helper wants to write ledger.csv, with Allow once, Allow for this task, Always allow this and Don't allow, and links to the whole request, the chat and the Approvals page">
<img src="docs/screenshots/core-approvals-command.png" width="49%" alt="Approvals page with a request to run a command: the exact command, its folder, that it has no internet, a time limit, and the answer buttons">
</p>

**Keyboard.** With the focus on a request, Enter allows it once and Esc does not allow it; every answer is also a button you reach with Tab. A new request in the chat takes the focus only when you are not typing, and never from a message box with text in it. Typing a message and pressing Enter sends the message and answers nothing.

**Text can never approve.** Nothing a model, another bot, a web page or a chat message says counts as a yes. That includes your own messages on Discord and Telegram: there only a button counts, and only where you switched that on.

#### Five levels, per bot

How much a bot does without asking is yours to set on the Bots page, and for one conversation in the chat's "Asking" picker, which shows the bot's level until you choose another. A level counts from the moment you choose it, also for a question that is waiting on the screen: it goes away by itself if the new level allows it. In a group chat it counts for every bot that answers there. On the Bots page a level counts once it is saved, and a bot set to "Read only" there stays that way in every chat. A looser level chosen in a chat counts while you are there; what runs there without you is held to the stricter of the two:

| Level | Runs without asking | Still asks |
|---|---|---|
| Read only | reading, listing, searching | nothing else is allowed |
| Ask for everything (the default) | reading | every change, command, delete and web request |
| Auto inside its folder | also file changes in its folder, moving files to Recently deleted (up to 200 files and 500 MB), and commands that are held inside the protective container and carry no warning sign | the web, add-ons, its browser, databases, sending, anything outside its folder |
| Trusted | also web pages and web search, pages in its browser, its add-on tools, handing work to the bots you ticked for it, its own scheduled tasks and plans | sending, changes through a connection or a database, typing into a web page, another app, a coding program, invitations |
| Full auto | also changes through the connections and databases you gave it write access to, web forms, coding programs, other apps, invitations; on Windows also Python and Node scripts and deletes by command in its own folder | sending mail or a message and Git outside the container (unless you stopped being asked for exactly that, see learned trust below), and the few things below |

Some things ask at every level, Full auto included: deleting a bot's whole folder or anything from Recently deleted, a delete too large to be moved there, any command with a warning sign, any command where no container holds it, and handing a bot a file that came from outside. There is one exception to the warning signs: on Windows, a bot at Full auto runs Python and Node scripts and deletes by command without asking, inside the protective container, in its own folder only and while its commands have no internet (off, or limited to sites you list). What the app recognises as installing or downloading, and Git, go on asking. What a script or a command deletes or overwrites does not go to Recently deleted. Choosing Trusted or Full auto asks once whether you mean it. A goal runs at the strictest level among its lead and helpers; people on Discord, Telegram or Slack never get more than "Auto inside its folder" without commands or deletes, whatever the bot is set to.

<p>
<img src="docs/screenshots/bot-levels.png" width="49%" alt="A bot's page with the list under How much it does without asking open: Read only, Ask for everything, Auto inside its folder, Trusted, Full auto">
<img src="docs/screenshots/bot-level-confirm.png" width="49%" alt="The same field set to Auto inside its folder, with the sentence that says what that level does without asking, the tick box for learned trust, and the question the app asks before it sets a bot to Trusted">
</p>

(The first of these two is a picture of the screen and not of the page, because the system draws an open list outside the page.)

#### Learned trust: what you allow the same way three times in a row can stop asking

Sending mail, and on Windows a Git command, ask at every level. The app counts your own answers for them.

- **The offer.** After three "allow" in a row for the same narrow thing, the next request offers "Allow and stop asking for this" and says exactly what will stop asking. The narrow thing is one bot writing to one address from one mailbox, replies or new messages, with or without files; or one kind of Git command in one folder: looking, changing the repository without throwing anything away, or fetching from one address. For a business domain it also offers "anyone at" that domain; never for gmail.com and the like. Each address is trusted by itself: after messages to two people, a message to one of them goes too.
- **How it ends.** One "Don't allow" ends it. That also holds for a request of your own chat that no rule covered at that moment: everything learned for those recipients, or for that folder, goes. (A no to a push or a reset takes nothing away from what you allowed for looking.) A rule not used for 60 days ends, and every rule is listed on the Approvals page with "Take back".
- **At Full auto** a bot stops asking by itself at the third allow and tells you.
- **Limits that stay.** No more by rule once the bot has sent 20 messages from that mailbox that day, and the mailbox's own daily ceiling. Never another recipient. A file only if it is from the bot's own folder and the app cannot find that it arrived from outside. A conversation that has read things other people wrote, in this turn or an earlier one, still asks (except at Full auto), a file, a picture or a long text you put into the chat included, and so does every run of a scheduled task a bot set up in such a conversation, and where the app has no record of what a conversation read it takes it that it has.
- **Git is a list of what is known to be harmless:** the options a command may carry, the settings and attributes a repository may hold, what its `.git` folder may contain, and the address, which must be the one the rule was learned for. Anything else asks: an unknown or abbreviated option, an option whose value is written as a word of its own (`--max-count 5`; write `--max-count=5`), a path outside the bot's folder, any setting not on the list (an alias, a filter, a signing program, Git LFS), a half-done rebase or merge, a link (on Windows also a junction), another repository or a submodule inside, a Git setting in the private home folder other than your name and e-mail address. A command that throws work away and `clone` are never learned, and a `push` only where you switched that on.
- **With nobody there.** With a rule, a scheduled task may send that message with nobody there. Git is different: unless you switch it on, a Git rule answers only while you are at the app, and with nobody there a Git command outside the container is refused.
- **Two switches for Git, both off** (Settings, "Things that always ask"). *Sending with Git (push) can stop asking too:* for one branch, to one address, from one folder, only when the command names both (`git push origin main`), and only after your own click on “Allow and stop asking for this”, also at Full auto. It asks again once the bot has read anything from outside in that conversation, a pull and the other side's answer to an earlier push included, and after 20 in a day. One no to a push, or to a Git line that may hold one for all the app can tell, forgets all of it for that folder, whichever bot learned it, and for all the bot's folders where the app cannot tell which one was meant. *Git goes on while I am away:* what you stopped being asked about then also runs in scheduled tasks and workflows and with the window closed; in a task or workflow anything else is refused, and a push never goes this way from a workflow. **Before you switch on the first one:** the app cannot say what a push carries, so whatever the bot, or another bot with the same folder, puts in there can go to that address. And a bot that was tricked could overwrite or delete that one branch there, not only add to it, unless the server protects it (“branch protection” on many Git services).
- **Only your own answers in the app's window count:** nothing a model, a file or a message says can make or widen a rule. Learned trust can be switched off, for everything in Settings or for one bot on its page.

<p>
<img src="docs/screenshots/trust-offer.png" width="49%" alt="A request to send a reply, in the conversation. Under the message's fields a box says: You have allowed this 3 times in a row, names exactly what would stop asking (replies from Inbox helper to one address in existing threads, without attachments), and offers Allow and stop asking for this, or the same for anyone at that domain (the message's subject and text are in the part of the card above and below what is shown)">
<img src="docs/screenshots/trust-learned-rules.png" width="49%" alt="Approvals page, What you stopped being asked about: one learned rule with what it covers, how it came about, how often it was used, and a Take back button">
</p>

#### A fourth place, if you want it: your own direct messages on Discord or Telegram

Off by default. On the Messaging page, under Discord, mark yourself with "This is me" and switch on "Send approval requests from all my bots to my Discord DMs". From then on, when **any of your bots** needs your OK, the bot you put on Discord also sends you one direct message with buttons. The message names the bot that asks, and adds "Passed on by …" when that is not the bot it comes from.

- **It covers three situations.**
  - A request a chat in the app is waiting on.
  - A request the bot on Discord makes **while you talk to it in your own direct messages**: the turn then waits for your answer, up to ten minutes (five for a lock or a door of a smart home) and up to three times in one turn, with the buttons right there in the conversation, and carries on with it (what you type meanwhile is answered afterwards and answers nothing).
  - A request a **scheduled task, a mail-started task or a background task** of any bot (your Inbox helper at night, say) made while nobody was at the app, or one from a turn that answered somebody else on a platform. These offer "Approve" and "Decline" only, and "Approve" does what "Allow" on the Approvals page does for them: a waiting mail goes out, a background task is started again, anything else is allowed once for its next run.
- **What somebody else set in motion on a platform is held to less:** a mail, a calendar entry or anything the message cannot show in full offers "Decline" only and asks you to read it in waivebot, and an "Approve" for a command, a file or an address from such a turn lasts one hour.
- **The buttons:** "Approve" (once), "Always" and "Auto for this task" where the app's own card would offer them, and "Decline".
- **What the message says:** which bot, what kind of action and what it is aimed at (the exact command line and its folder; the file; for a mail the mailbox, every recipient, the subject and whether files are attached; for a web request the address, without what follows a "?"), with the same warnings as the card, and where "Always" is offered, what that would allow from then on. It never shows the text of a mail or of a file, and for kinds it can only name in a line (an add-on tool, a change through a connection, a plan and the like) it says "There is more to read in waivebot". A command line, a folder, a path, an address or a list of recipients that is too long to show whole, or holds characters that cannot be shown as what they are, offers only "Decline" and says "Open waivebot to read all of it".
- **What is not sent:** something you started yourself in the app, such as a draft you send from the Mail page.
- **Only you can press.** The bot's main process checks that the press came from the account you marked, in your direct messages, on the message it sent, with a single-use code it made for that one request. Anybody else is told "This is not yours to answer". Typing "approve" or "yes" there answers nothing.
- **Whichever place you answer in first counts;** the message is then edited to say what happened ("Approved", "Declined", "Answered in the app", "No longer needed") and loses its buttons.
- **Nobody can fill your direct messages.** At most five requests have a message at one time and at most twenty are made in an hour (of which two and five for what other people set in motion); beyond that one line counts the rest. While "Pause all bots" is on, nothing is sent and nothing can be answered there.
- **It never teaches the app anything.** An "Approve" given on Discord never counts toward learned trust, and "Allow and stop asking for this" exists in the app only.
- **After a restart, and when you switch it off.** After the app was restarted, an old button answers "This request has to be answered in waivebot"; and when you switch this off, move the "This is me" mark or put another bot on Discord, every open message is withdrawn at once with the same words.

![Messaging page, Discord: the owner is marked as You, and under Approvals in your direct messages the switch Send approval requests from all my bots to my Discord DMs is on, with the text that says what is sent, what the message shows and that only the buttons answer](docs/screenshots/discord-approvals-switch.png)

There is no picture of the message itself: in the tests Discord is a stand-in that keeps messages in memory and draws nothing, so a picture of one would have to be made up.

**On Telegram** it works the same way, in your own private chat with the bot you connected there. The switch is "Send approval requests from all my bots to my Telegram", on the Messaging page under Telegram. It is a switch of its own, off by default, and needs "This is me" on your own name there. You can use Discord, Telegram, both or neither:

- **With both on,** a request arrives in both places. The first answer counts, wherever you give it. The other message then says so ("Answered on Telegram") and loses its buttons.
- **Each has its own limits,** the ones named above, and one that is slow or offline does not hold up the other.
- **A press while waivebot is closed answers nothing.** Telegram keeps it for up to a day and hands it over when the app is open again. By then the button is one from before the restart, and you are told to answer in waivebot.

Gaps:

- **Answering from Discord** was tried against a stand-in Discord service only, never the real one. Those tests ran on the hosted Linux and Windows runners. It rests on your Discord account (whoever can use it can answer what is sent there) and on the part of the app that holds the Discord connection: the main process takes that part's word for which account pressed a button, so code running inside that part, if it were taken over, could ask and answer for that bot ([SECURITY.md](SECURITY.md) says exactly what it could and could not do; a model cannot do this by what it writes). You answer from a short form, so a yes there is a yes to a mail or a file you have not read in full unless you open the app. That a conversation is your own direct messages is told to the main process by the part that holds the Discord connection. A request made while the bot was offline, or one still waiting after a restart, is sent when the connection is back; the message from before a restart stays there with buttons that no longer answer. Old messages keep their buttons across a restart until one is pressed.
- **Answering from Telegram** never met the real Telegram either. The tests used a stand-in written from Telegram's documentation. What is said above of Discord holds for it: it rests on your Telegram account and on the part of the app that holds the connection.
- **Learned trust** was tried with a scripted model and a stand-in mail service only. Its Git part needs the Windows container: it was tested piece by piece on every machine, and its one end-to-end test has run on the hosted Windows runner only, never on a Windows desktop. A recipient you trust can still receive something a bot was tricked into writing. For Git, the lists of what is harmless are the app's reading of Git 2.43: a listed setting or option that can start a program after all would not be caught, the check and the start of the command are two moments (which is why a Git rule answers only with you there, and never for a push, unless you switch those on), the system-wide Git settings are not read, and a rule for fetching trusts the computer it fetches from. Projects with links, submodules, nested repositories, Git LFS or more than 100,000 files never stop asking. The Windows forms of paths and command lines were tested as text only ([SECURITY.md](SECURITY.md) has the rules in full and what is left).
- **Answering in the chat and from the bar** ran on the hosted Linux and Windows runners, and was not tried with a screen reader. A request a bot left while nobody was there is answered on the Approvals page, not from the bar.
- **The levels.** Trusted and Full auto were tried with a scripted model only; what a bot at Full auto changes through a connection, a database, a web form or a coding program cannot be undone by the app, and neither can what its scripts and deletes by command do to the files in its own folder. "Plan first" does not hold a plan for you at those two levels.

State: Works (tested here). Learned trust and answering from Discord or Telegram: Tested against mock services only

### Budgets, the activity log and the safety rules

- **Budgets held by the app.** Ceilings for tokens and cost per task and per day, a limit on bots running at once and on how deep hand-offs go. The model is never told the limits. A cost ceiling works only for a model you entered a price for; otherwise only the token ceilings apply. A local model shows "no charge".
- **Activity log.** Every action a bot takes and every answer you give is a line in a hash-chained record (each line carries a fingerprint of the one before, so a changed or missing line shows) that you can check in the app. It lists what was touched, not the content. A request to the model that fails is a line too: what went wrong (for a fault the model server names, its short name) and the size of the request, never what it said. Two things you do yourself are not logged: test calls on a database connection, and edits to the known-contacts list.
- **Saved keys and logins.** They are stored encrypted by the operating system, tied to the address they were saved for, and never shown to the page or the model. For most of them the part that works for a bot holds only a stand-in, and the app's main process (the "broker") puts the real value on the request as it leaves. Each bot's logins are held separately.
- **Protected places.** A command that names saved keys or the app's own data is refused without asking.
- **The risky combination.** A bot that reads text from strangers, sees private data and has an unasked way out is held back until you tick an override on its page. This holds at every level: for such a bot, Trusted and Full auto add nothing that reaches outside this PC, and the request says that this is why it asks. At Full auto only, a second box, "I accept this risk for this bot", stops that asking for that one bot; ticking or unticking it is written to the activity log.
- **Unattended runs** (scheduled, background, messaging) do without asking only what their bot's level lets through, and send the messages a learned rule of yours covers. Whatever would ask is queued for you and not done; a Git command outside the container is refused, unless you switched on that Git goes on while you are away and a rule of yours covers it.

![Activity log with a green note that the record is in order, above a list of what the bot did and what was allowed](docs/screenshots/core-activity.png)

<p>
<img src="docs/screenshots/safety-risky-combination.png" width="49%" alt="A bot's page explaining the risky combination: the three abilities that are safe one at a time and risky together, and the first lines of what is held back">
<img src="docs/screenshots/safety-risky-override.png" width="49%" alt="The lower half of the same card: what is held back for this bot, how to avoid it by taking one of the three away, and the tick box I understand, let this bot do all three">
</p>

Gaps: there is no spending limit for outside services other than model use. There is no cap on a bot's fixed context overhead, and if today's usage file cannot be read, the day's totals start again from zero. The log check catches accidental damage and simple edits, not a program that rewrites the whole record. Mail, database, SSH and Discord secrets still reach the agent process. Conversations, the approvals inbox and the log are plain files, not encrypted.

State: Works (tested here)

### Memory

- Memory is plain Markdown files on your PC, per bot and shared: what the bot knows, about you, and who the bot is.
- A bot can only suggest something to remember. You accept, reword or decline it here.
- You can read, edit, search, clear and export any of it. Each file shows what it costs in tokens.
- If you pick a model for it on the Memory page, a search also finds lines that mean the same in other words. The model can run on your PC; if it runs elsewhere, the page asks you before your memory is sent there. Off by default, and not tried with a real model yet.

![Memory page with one suggested fact waiting for review, buttons to save or not, and the list of memory files](docs/screenshots/core-memory.png)

State: Works (tested here)

### Bots, the Team page, group chats, hand-offs, the lead bot and goals

- **Bots**: named bots, each with its own instructions, model, tools, folder and saved logins. One bot's logins cannot be used by another.
- **Ready-made helpers**: handle my inbox, morning briefing, sort invoices and documents, watch a site or price, ask my own data.
- **Team page**: who is working, waiting or resting, with Stop, the conversation, and a side chat for each task. Resting bots collapse.
- **Hand-offs**: a bot can hand a task to another bot in the background and gets a summary back. You can name a bot with @ to give it a task; a name inside a file you attach calls nobody.
- **Carrying on by itself**: when a job a bot handed out comes back and you are not talking to that bot, it reads the result and goes on with what you had asked for. The conversation says so first, in the app's words: "A background job came back, so Assistant carried on by itself.", with the name of the job.
  - *It gets no new power.* Whatever needs your yes waits on the Approvals page and is not done, as with a scheduled task. An "Allow for this task" you gave while you were there does not answer for it, and a looser level you chose in that chat does not count. "Allow next time" is for exactly what you were shown, once, whichever comes first: you write there, or the bot carries on by itself again.
  - *It stays on your model.* It runs on the model you last used in that conversation and on no other, not even one you set up to fall back on. If that model cannot be reached, the result waits for you.
  - *It cannot go on for ever.* At most five times until you write again, however many jobs it handed out and however far apart they come back, and at most ten times an hour in one conversation. Your token and cost limits hold as well. When one of these is reached, the conversation says so once and the result waits for you.
  - *You go first.* Write while it works and it stops and answers you. After you press Stop, also in the moment before it has begun, it stays quiet until you write again. "Pause all bots" holds it too.
  - *The switch* is in Settings: "When a background job comes back, carry on without waiting for me". It is on by default. Switched off, the result waits for your next message.
- **Group chats**: two to six bots share one conversation and can pass a question on a limited number of times.
- **A lead bot and goals**: tick "This is the lead bot" on one bot. Give it a goal on the Team page and it plans the work as tasks, hands them to the bots it may hand work to or to copies of itself, waits for them and writes the final answer. The plan is shown as a tree: every task with its bot, its state, what it has used so far and a short result, with Stop on one task or on everything. Below the level Trusted, the lead asks for your OK before it hands out tasks, and shows the whole plan.
  - *Side by side, within limits.* Tasks run at the same time where the model server can take it: one at a time on a model on this computer or network, four on an online service, both yours to change; the rest wait their turn. A task has its own limits on tokens, minutes and model calls, the goal as a whole on tokens, minutes and model calls, and your app-wide limits apply on top. One task failing does not stop the others.
  - *A helper never has more than the lead.* A task gets the tools, folders, internet access, mailboxes and permission mode that its bot and the lead both have. An "always allow" or a sending rule counts for a task only when the lead has it too. What a helper needs your OK for waits on the Approvals page, labelled with the goal and the task; the Team page shows which task waits and leads to its request.
  - *After a restart* a goal that was going is marked as interrupted, with every task that had not finished. Nothing starts again by itself; "Continue the goal" tells the lead where things stood.
  - *From Discord, Telegram or Slack*, when the bot that answers there is the lead: you, in a private conversation, can send "goal: ..." to start one and "progress" to see how it is going. The answer is posted there when the goal ends.

<p>
<img src="docs/screenshots/fleet-team.png" width="49%" alt="Team page: one bot working on a background task with Stop, Open conversation and Side chat, its daily token meter, two resting bots folded away, and below them the place where a goal is given (no bot is the lead in this picture)">
<img src="docs/screenshots/fleet-group-chat.png" width="49%" alt="A group conversation of three bots where a question is passed between them with @-mentions">
</p>

![A goal on the Team page: Find out why the March figures are off. The lead bot's three tasks are listed, two finished by copies of the lead with their token counts, one still worked on by another bot, with a note that this bot works without the lead's folder, and Stop for one task or for everything](docs/screenshots/fleet-goal.png)

![Part of a bot's page: the list of things it may do, each with a tick box and a plain sentence, and a note that web search cannot work while internet access is off](docs/screenshots/bots-tools.png)

Gaps: a bot that handed out many jobs whose results come back one by one stops after five of them and waits for you; the rest are read when you write. Carrying on by itself was tried with scripted bots only, so nothing is known about how sensibly a real model goes on, or what that costs. It happens in your own chats in the app and nowhere else: in a group chat a result waits for your next message, and what a scheduled task handed out is shown on the Team page. Goals: every "bot" in the tests was a script, so nothing is known about how well a real model plans or how much a goal costs. Two bots with folders of their own share none, so a helper that is not a copy of the lead works without files unless both bots are given the same folder. A continued goal starts its unfinished tasks from the beginning. While a goal is going, scheduled tasks and other background tasks wait for it. A goal started from a messaging platform loses its "reply here" when the app restarts.

State: Works (tested here)

### Scheduled and mail-triggered tasks (Scheduled tasks page)

- **Scheduled**: a task runs at set times with a bot of your choice. Its history shows each run. Times missed while the app was not running are shown when you open it again, and the task then runs once, late, unless you switched that off for the task or it is more than a day late (see [Working with the window closed](#working-with-the-window-closed)).
- **Mail-triggered**: new mail that matches sender, recipient, subject, label or "has attachment" starts a task. The bot gets a short summary, never the message itself.
- **Email your bot**: with "Only from these people" on, mail from listed senders is the job itself, accepted only when your mail service confirms the sender.
- A new file in a watched folder or a signed call from another program can also start a task (see [Your data](#your-data-web-services-databases-folders-webhooks)).

#### Reminders

"Remind me at 5 to call Ada": tell a bot in a chat, or press "New reminder" on the Scheduled tasks page. A reminder does nothing but show you its words, so no bot runs and no model is asked when it is due; it also comes when your model server is off.

- **How you see it.** A bar at the bottom of every page shows the words until you press "Done" or choose when to be reminded again (in 10 minutes, in an hour, in 3 hours, tomorrow at 9). It is still there after a restart. With the window closed a notification says that a reminder is due, without its words.
- **On your phone.** Two switches on the Scheduled tasks page, both off by default: "Also send my reminders to my Discord direct messages" and "Also send my reminders to my Telegram chat with my bot". Each is for all reminders and sends them to the account you marked "This is me" there. The words then go through that service, which keeps them.
- **Whose words they are.** The bar and the message say when a bot wrote a reminder, also after you gave it a new time. Deleting the bot does not switch its reminders off. A bot asks before it sets one, unless its level or your "Always allow" covers it.
- **Once or repeating.** At a time, in so many minutes, or every day, week or month. A bot can have one repeat every 15 minutes at the most, and 200 can wait at once.
- **An existing bot does not have this tool by itself.** Tick "Set reminders for you" on the bot's page. New bots have it.

Gaps: a reminder comes only while the app is running (its window may be closed) and up to half a minute late; one that came due while the app was closed is shown when it is open again, marked as late. While "Pause all bots" is on, reminders wait too. A bot can neither list, change nor delete reminders; you do that on the page. Never tried against the real Discord or Telegram.

State: Works (tested here); the messages on Discord and Telegram against mock services only

#### Send me the result: on Discord or Telegram

A result is always in the app. For each task you can also tick, on its form, "In the app and in my Discord direct messages", "In the app and in my Telegram chat with my bot", or both. The morning briefing then reaches you when you are out. What follows is written for Discord and holds for Telegram in the same way; what is different there stands at the end of the list.

- **What it needs:** your bot on Discord connected, and your own account marked "This is me" on the Messaging page. The form says which of the two is missing. It does not need the switch for approval requests, and does not turn it on.
- **What arrives:** the task's name, which bot, when, and then what the bot wrote, marked as the bot's own words. A long result comes in up to four messages, the last one ending "Open waivebot to read the rest". A task that failed, reached its spending limit, missed its time or stopped without an answer sends one short line. A quiet check-in that found nothing sends nothing, and neither does a run you stopped yourself.
- **Only to you.** It goes to the account you marked and to nobody else. When you move or remove that mark, or put another bot on Discord, the choice ends for every task and you make it again.
- **Only you can choose it.** A bot that sets up a task for itself cannot switch this on. If anything but your own form changes a task that has it on (its instructions, name, bot or start), the choice ends before anything more is sent, and the Activity page says so. A run that had already begun when you made the choice or changed the task is not sent.
- **The text goes through Discord and is kept there.** Choose it only for tasks where that is fine. Nothing is attached, nobody is notified by a name in the text, a link shows its real address, an invitation to a Discord server cannot be pressed, and Discord is asked to draw no preview of a link (for a preview it would open the address by itself). Passwords and keys the app has used since it was started are taken out if the bot repeats them; do not rely on that alone, because it cannot know every way of writing one.
- **When Discord cannot be reached,** the result waits and is sent when the connection is back, unless it is more than a day old by then. It is sent once: if the app is closed or the connection breaks at the very moment of sending, waivebot does not send it again, so a result can be missing on Discord but does not come twice.
- **Limits.** At most twelve results an hour for all tasks together, and at most six of them from tasks that new mail, a webhook or a new file starts; one line then says how many were held back. While "Pause all bots" is on nothing is sent; what finished just before is sent when you resume. Only a message that is being handed to Discord in the very moment you press Pause can still arrive.
- **On Telegram.** The choice, the queue and the limits are its own: twelve results an hour there, whatever went to Discord. If one of the two is offline or says no, the other still gets the result. The bot's words stand in a quotation. A web address can be pressed and is shown as what it really leads to. Everything else that Telegram's apps would make pressable is broken up with a small gap, so that no text can send a command as you, open a chat or invite you somewhere: `/ pay`, `@ name`, `t . me/…`. If you blocked the bot, the result stays in the app and the Activity page says that Telegram did not accept it.

<p>
<img src="docs/screenshots/core-routines.png" width="49%" alt="Scheduled tasks page with a task set for 08:00 on weekdays (shown in its advanced form, 0 8 * * 1-5) and one finished run">
<img src="docs/screenshots/data-mail-task.png" width="49%" alt="The form of a task that new mail starts: the mailbox, fields for sender, recipient, subject and label, at most six runs an hour, a note that the bot gets a summary and never the message, and the switch Only from these people">
</p>

Gaps: tasks run only while the app is running (its window may be closed, see the next section). The token budget of a mail-started task is fixed at 200,000 with no field. Emailing a bot is not available on Microsoft 365 mailboxes, and on a mailbox connected with a password only after you enter the name your mail server signs its checks with. The sender check was never tried against a real mail service. Mail above the hourly limit still costs one summary call per message. The timed part needs no outside service; the mail part ran against stand-in mail servers. Sending a result to Discord ran against a stand-in for Discord only, with a scripted model: that Discord draws no preview when asked not to, and how the messages look there, rest on its documentation. The same holds for Telegram: a stand-in only, and what its apps make pressable was read in its documentation. Results do not go to Slack or mail, and there is no picture of such a message for the reason given under [Approvals](#approvals-levels-and-learned-trust).

State: Tested against mock services only

### Working with the window closed

- **The notification area.** With "Keep running when the window is closed" on (Settings, "When the window is closed"; on by default on Windows, off elsewhere), closing the window hides it and the app stays as an icon in the notification area. The first time, a notification says so: "waivebot is still running. It stays in the notification area so your bots can work. To quit, use the menu of its icon there." The icon's menu has Open waivebot, the number of requests waiting for your answer (it opens Approvals), Pause all bots or Resume all bots, and Quit waivebot. Starting the app a second time brings up the one that is already running.
- **Pause all bots** stops every bot at its next step and starts nothing new until you resume. It is kept across a restart, and the window says so at the top while it is on. Scheduled times that pass meanwhile are missed. A background job that comes back meanwhile is looked at once you resume. A goal that is going is put on hold ("On hold: all bots were paused" on the Team page); after you resume, nothing of it starts again by itself: choose "Continue the goal", and the lead bot is told where each task stood.
- **Start with Windows** (off by default): the installed app starts when you sign in, in the notification area with no window. In a run from the source code the switch is shown but cannot be pressed, with the reason.
- **Notifications** (each kind can be switched off): a request is waiting for your answer; a scheduled or background task finished, did not finish or was missed (a bot that carried on by itself counts as a background task); a reminder is due; a bot was stopped by a safety rule (a spending limit, or the rule against repeating one step). They are shown only while you are not looking at the waivebot window. Several close together become one with a count, the same kind is shown at most once a minute, and all kinds together at most six times in ten minutes. A notification holds fixed words and counts only: never what a message, a file or a request says, and never the name of a bot or a task. Clicking it opens the page with the details.
- **Missed scheduled times.** When the app starts, or the computer wakes up, and scheduled times have passed, each task runs **once** for them, not once for each, and one task after another rather than all together. The run is told that it is late and when it was due, and the Activity page says "ran late: was due at ...". Each task has its own switch for this on its form ("If a time passes while waivebot or this computer is off, run once when it is back", on by default) and its own limit ("but not if that would be more than this many hours late", 24 by default). A time that is not made up is listed as missed, with the reason.
- **Wake this computer for a task** (Windows; off for every task until you tick it). On the form of a task or reminder with a time: "If this computer is asleep, wake it for this". It is woken a minute before, stays awake while a bot works on the task, and may then go back to sleep as usual; it does not stay awake for a task that waits for your answer. The app has to be running and you have to be signed in; a computer that is switched off stays off. Windows has a setting of its own for this ("Allow wake timers", in the power plan), often switched off on battery: the form says so when it is in the way. A bot cannot tick it.
- **Keep this computer awake while a bot is working** (off by default): only while a task is actually running, never while one waits for your answer.
- **The installed app has no developer tools and no Reload**: not in its menu, not by F12, Ctrl+Shift+I or Ctrl+R. A run from the source code keeps them.

There is no picture of this part: the notification area is outside the app's window.

Gaps: the icon, its menu, starting with Windows and real notifications were never run on a Windows desktop or on any real desktop; in the tests they ran against stand-ins that keep the menu and the notifications in memory (one test puts the real icon into the notification area of the hosted Windows runner, where nobody sees it). Whether a Linux desktop has a usable notification area is decided from the desktop's name (KDE, Xfce, Cinnamon, MATE, LXQt, Budgie, Ubuntu's GNOME and a few more count; plain GNOME does not), which can be wrong in either direction. Nothing runs while the app is not running: a time missed then is made up only at the next start. Waking the computer was never tried on a computer that was really asleep: the hosted Windows runner only shows that the timer is set and goes off. Whether yours wakes from it depends on the computer, on its power plan and on how it sleeps (many laptops use "Modern Standby", and a sleep can turn into hibernation after some hours). "Pause all bots" drops mail and webhook events that arrive while it is on, like switching scheduled tasks off does. The app can still be driven through Chromium's debugging port by whoever starts it with that switch on its command line; that is a different door from the developer tools and is not closed.

State: Tested against mock services only

### Email, attachments and calendar (Mail page)

- **Connect a mailbox**: any mailbox by IMAP and SMTP with a password or app password (the quickest way), or Gmail and Microsoft 365 by sign-in once you have registered an app of your own (or your copy of the app came with a registration; the source code holds none).
- **Settings from the address**: the server settings of Gmail, Outlook.com and Microsoft 365, Yahoo, iCloud, Fastmail and Proton (through Proton Mail Bridge) are filled in from the address. For any other address, "Look up the settings for this address" asks that address's own domain and nobody else, and what it finds is a suggestion you check before anything connects.
- **Certificates**: a mail server is reached only with encryption. On Windows the app also trusts the certificate authorities in the computer's own store (a company's or an antivirus program's), as the browser on the same PC does, and says so when that is what made a server trusted.
- **Draft first**: a bot you allow can search, read summaries, label and write drafts. Sending is a question that shows the whole message, at every level. Two things of your own making can answer it for you: a sending rule you wrote, and [learned trust](#approvals-levels-and-learned-trust), once you chose to stop being asked for exactly that kind of message. A message may carry up to 25 MB of attachments; through Gmail and Microsoft 365 a large message goes up in pieces.
- **Mail is treated as untrusted**: a step with no tools reads each message and passes on a summary. One-time codes, password resets and security alerts are kept from every bot; you can release a held message yourself, which cannot be taken back.
- **Attachments and documents**: PDF, Word, Excel, PowerPoint (current files, and the `.doc`, `.xls` and `.ppt` files from before 2007), CSV and text are read by a separate limited process. A CSV exported on a Windows PC in its own code page is read with its letters, and the reader is told which character set was assumed. You can look at a safe preview before sending a file to a bot.
- **Excel files**: a bot you allow can write one, with headings, filters, dates, amounts and totals. The app makes the file from the bot's columns and rows, so a bot cannot put a formula, a link or a macro into it, and it never replaces a workbook that you or another program saved. The request shows every cell. A new Paperwork helper has this switched on; for a bot you already have, tick "Write Excel files" on the Bots page.
- **Calendar**: through the same Google or Microsoft sign-in a bot can read your day and add, move, change or cancel an entry. It asks first below the level Trusted, and at Trusted whenever other people would be invited.
- **Calendar and contacts of other providers** (CalDAV and CardDAV): for a mailbox connected with a password, enter where the calendar and the address book are, under Mail, Mailboxes, "Calendar and contacts". The addresses of iCloud and Fastmail are filled in for you; Nextcloud and other servers of this kind take an address you type. "Check" says in plain words whether the sign-in worked and what is there, and you tick what bots may be allowed to use. Off until you set it up, and then still off for every bot until you allow it. The same calendar tools and the same questions apply; the question names the calendar an entry goes into, and your yes is for that one. Contacts can only be looked up (name, organisation, email, phone), never changed, and somebody found there does not become a contact a sending rule trusts.

<p>
<img src="docs/screenshots/data-mail-access.png" width="49%" alt="Mail page, Who can do what: per-bot ticks for read, write drafts, tidy, ask to send and calendar">
<img src="docs/screenshots/data-approval-send.png" width="49%" alt="Approval to send a reply, showing sender, every recipient, subject and attachments before anything leaves (the message text follows below the part shown)">
</p>

<p>
<img src="docs/screenshots/data-mail-messages.png" width="49%" alt="Mail page, Messages: a verification-code message marked Kept from bots, with a note that no bot and no model is shown it">
<img src="docs/screenshots/data-document-preview.png" width="49%" alt="A safe preview of a spreadsheet in the chat, with a note that more columns were left out and a hidden sheet marked">
</p>

Gaps: no real mail server, Gmail or Microsoft 365 account was ever used, and reading the Windows certificate store was tried against stand-ins only. An IMAP mailbox signs in with a password only. There is no text recognition (OCR) on this computer: a scanned page is read only when it holds a picture, and then by the model you chose for pictures. Text in Greek, Turkish, Baltic, Hebrew, Arabic and East Asian code pages is not recognised as such and comes out wrong, with a note. No `.doc`, `.xls` or `.ppt` file written by Microsoft Office itself was tried. Words inside an attachment are searchable only after a bot has read it. The local mail copy is not encrypted. The document reader is a limited process, not a sandbox. The Microsoft calendar has unit tests only.

Gaps of the calendar and contacts of a password mailbox: **never tried against a real iCloud, Fastmail or Nextcloud**, only against a stand-in written from the standards. Nobody can be invited through these calendars, and an entry with other people on it is not changed or cancelled; neither is an entry that repeats, one time of it included. Repeats of an unusual form are shown once, with a note. The server needs a certificate from a recognised authority: one you made yourself is not accepted here. A server that sends the app on to another host is refused, except for iCloud's own hosts; you can enter the other address yourself.

State: Tested against mock services only

### Your data: web services, databases, folders, webhooks

- **Shops, ready-made**: pick WooCommerce, Shopify or Stripe, give the shop's address and a key, tick the bots, and the app checks at once whether it works. Bots can then look up orders, products, stock, customers and sales figures (WooCommerce), orders, products, stock per location and customers (Shopify), or payments, invoices, payouts, disputes and the balance (Stripe). Amounts and dates arrive readable, and only the parts of an answer that matter: a customer's network address or a payment token is left out before a bot sees it. For WooCommerce you can also let bots ask to set an order's state, add a note, or change a stock figure or a price, and for Shopify to write an order's note, tag an order, set a price, or add to and take from the stock; refunds are never offered. For Shopify you make a small app of your own in Shopify's Dev Dashboard, with only the rights you want to give, and enter its client ID and secret; the check names the rights that are still missing. Stripe is reading only, and a live key that can do everything there is turned away in favour of a restricted one.
- **Smart home, through Home Assistant**: give the address it has at home and a token, and bots can say what is on, how warm it is, whether a door was opened last night. If you allow it they also work the devices, and how often you are asked depends on what can go wrong. Lights, music, fans and a robot vacuum can run by themselves at Trusted, or once you said "Always". A plug, a scene or a thermostat asks until you said "Always" for that very one. Locks, doors, garages, blinds, the alarm and scripts ask every single time, at every level, and the question waits five minutes at most. They only work from a chat with you in the app or from your own direct messages on Discord or Telegram: a scheduled task, a goal, a workflow, a bot's helper and other people are refused. A bot cannot switch the alarm off. Where people are on the map, the street address a phone reports, camera pictures and their keys are left out before a bot sees an answer.
- **Google Sheets**: sign in with Google and paste the link of each spreadsheet a bot may use, at most 20. The app shows its real title and tabs; a bot can reach these and no other. Bots can then read rows and find rows by a word or by the value in a column. If you allow it they also ask to add rows at the end or to change cells: you see the exact rows as a table, or for each cell what it holds now and what it will hold, and if anything in that row was changed in the meantime nothing is written. For a single spreadsheet you can tick that bots may add rows without asking, also while you are away; it is off until you do, and if that spreadsheet is shared, a bot that was tricked could write private things there for others to read. The app still asks after 200 such rows a day, and for a value that looks like a formula, hides characters or is blank. The tick also holds those bots back elsewhere (words only on Discord, Telegram and Slack, a question before each web page and each mail), unless you allow a bot the risky combination. Nothing is ever deleted, cleared, formatted or shared, and what a bot writes never becomes a formula. It uses the same Google app registration as Gmail ([how to make one](docs/OAUTH_SETUP.md)).
- **QuickBooks Online, reading only**: ask a bot who still owes you money, what a customer bought, which bills are due, or how the quarter went. Bots find and open customers, invoices, bills and accounts, and read four reports: profit and loss, balance sheet, who owes you and what you owe. They cannot change anything: every request is checked on your computer, and only reading, in the one company you signed in to, is let through. You register your own small app with Intuit and begin with its free test company ([how to](docs/OAUTH_SETUP.md#13-quickbooks-intuit)). With a hosted model, names, amounts and notes from your books go to that service.
- **HTTP APIs**: connect any other web service from its OpenAPI description (a standard file that lists what a web service offers) or a form, with an API key, a login or an OAuth sign-in. Each connection can reach only the addresses listed for it.
- **Databases**: SQLite, PostgreSQL, MySQL or MariaDB, and Microsoft SQL Server, read-only unless you switch changes on. A change shows the exact statement and asks every time, unless you set that bot to Full auto. A database whose certificate cannot be checked (one it made itself, say) can be trusted by its fingerprint: you are shown it, and any other certificate is refused from then on.
- **Tunnels**: a database on an office server can be reached through an SSH server, with the host key pinned.
- **Watched folders**: a bot can list and query CSV files in a folder you share (Excel files read-only) and add a row after you say yes (at Full auto, without asking).
- **Webhooks**: a signed call from another program on this PC can start a task. The listener is off by default and bound to this computer.
- Each bot sees only the connections you ticked for it.

![Your data page with a web service and a database connection, the allowed addresses, and warnings about an unencrypted local address](docs/screenshots/data-connectors.png)

(The red warnings are intended: the test service is at a plain-http address on the same computer.)

Gaps: SQL Server signs in with a SQL Server user name and password only (no Windows sign-in, no Microsoft Entra ID), and it has no read-only switch, so there the app checks each statement and undoes whatever a question did, and a read-only login is what really protects the data. MySQL and MariaDB sign in with a password the usual ways (MariaDB's ed25519 and PAM sign-ins are not built). None of the three was tried against a hosted service such as Azure SQL. Tunnel fields exist on the database page only; for a web service a tunnel must be written in the settings file. Google Sheets was tried against a stand-in built from Google's description of its interface, never against the real Google; Google's own permission covers all your spreadsheets, and that only the listed ones are used is enforced by the app; rows can only be added under headings in row 1, dates a bot writes arrive as text, a search looks at the first 10,000 rows, and an Excel file kept in Google Drive cannot be used. WooCommerce, Shopify and Stripe were tried against a stand-in built from their documentation, never against a real shop or account. Shopify gives only the orders of the last 60 days unless the shop asked it for more, hides who ordered until the app is cleared for customer data there, and there are no sales reports and no shipping or cancelling; a web server that drops the sign-in header before it reaches WooCommerce does not work with it (the check then says that the sign-in was not accepted). QuickBooks was tried against a stand-in built from Intuit's documentation, never against the real one: whether its sign-in, which you finish by pasting an address, works for real books is still to be seen, and Intuit wants a questionnaire filled in before it gives out the keys for them. No ready-made connection yet for another accounting tool. Database passwords and SSH credentials are still handed to the agent process for the length of one call.

State: Tested against mock services only

### Messaging

- Put a bot in **Discord, Telegram or Slack**. Setup is a few steps with the token tested at once.
- Unknown people are denied by default. A first direct message gets a short code, and the bot answers only after you approve that person in the app.
- On a platform a bot gives words only. Tools are off unless you switch them on for that platform and tick them per person. Whatever the bot's level does not let through still waits in Approvals (for people on a platform a bot never gets more than "Auto inside its folder", without commands or deletes), and nothing typed on a platform can approve it. The one exception to the waiting is you, on Discord or Telegram, once you switched on that approval requests are sent to you there: then the bot waits for your button in your own direct messages.
- **Approvals in your own direct messages (Discord and Telegram, off by default).** "Send approval requests from all my bots to my Discord DMs", or "to my Telegram", lets the bot there send you, and only you, the requests of all your bots with buttons to answer them; see [Approvals](#approvals-levels-and-learned-trust), which also has the picture of the switch. It needs "This is me" on your own name, and goes off again when that mark moves or the bot gets another token. Slack has no such buttons.
- **Results of scheduled tasks in your own direct messages (Discord and Telegram, chosen per task).** See [Send me the result](#send-me-the-result-on-discord-or-telegram). It is a choice of its own and works with approval requests on or off.
- **How the bot behaves** is set per platform, with three presets to start from ("Just me", "People I approved", "Anyone") and the settings themselves below them:
  - *What the bot knows.* By default nothing from this PC. You can let it use the answering bot's saved memory (read only). The notes about you, and a short recap of your latest chat with that bot in the app, go only to the approved person you marked with "This is me", and only in a direct message with them. Without that mark nobody gets either.
  - *When it answers.* By default direct messages, mentions and its command. It can also answer every message in the channels or groups you ticked. Each platform needs a switch of its own for that (Discord: the Message Content intent; Telegram: group privacy off; Slack: two more event subscriptions); the page lists the steps. If Discord refuses the intent the bot stops and says so.
  - *Conversations.* One per channel or one per person, how many messages are kept in mind (2 to 40, 20 by default), and whether conversations are kept when the app is closed. Kept conversations are a plain file on this PC, deleted when you disconnect the bot or give it another token.
  - *How it talks.* Normal or short replies, and an instruction of your own for that platform.
- When the model server fails while answering someone on a platform, they are told only that there was an error. The server's own words and the size of the request are under Activity in the app.

<p>
<img src="docs/screenshots/gateway-overview.png" width="49%" alt="Messaging page with Discord, Telegram and Slack, all off, and the statement that nobody there can change a setting or approve anything">
<img src="docs/screenshots/discord-setup.png" width="49%" alt="Step three of the Discord setup: the bot is online, channels are ticked, and a person waits with a code to be approved or denied">
</p>

![Messaging page, Telegram connected: the bot is online, one person waits with a code to be approved or declined, tools for people there are off, and the presets for how the bot behaves begin below](docs/screenshots/gateway-telegram.png)

Gaps: none of the three real platforms was ever reached, so "every message in the ticked channels" and the buttons for approvals on Discord and Telegram in particular rest on each platform's documentation alone. A bot is online only while the app is running (its window may be closed). On Discord, people waiting for approval are forgotten at a restart. Changing "When it answers" on Discord reconnects the bot. Kept conversations are not encrypted. A reply on a platform that uses tools no longer gets the bot's memory unless you choose "What the bot knows" for that platform. WhatsApp, Teams and Signal are not built.

State: Tested against mock services only

### Web and add-ons: web search, MCP servers, skills, plugin packages

- **Web search and the bot browser** are set up here: the search service, the sites a bot may open without asking, and whether a bot's browser keeps its sign-ins.
- **MCP servers** (Model Context Protocol, a common way to plug tools into a model): tool servers over a local program or over http, with a key or a sign-in, on a page with ticks per tool and per bot. Tool descriptions and results are treated as untrusted data.
- **Skills**: step-by-step instructions (`SKILL.md`). Each skill is checked, shown to you and switched on per bot. A skill cannot let a bot do anything you have not allowed.
- **Plugin packages**: signed folders with a manifest that states their permissions. The signature is checked at install.
- The MCP servers page and the plugin packages page appear only when simple mode is switched off. In simple mode this page shows web search, the browser and skills.
- A folder's own instruction file is used only after you say you trust that folder.

<p>
<img src="docs/screenshots/tools-skill-review.png" width="49%" alt="Review of a skill before use: the check found a line that downloads a program and runs it, above the skill's file list and text">
<img src="docs/screenshots/tools-addon-server.png" width="49%" alt="A local tool server's page: a note on how it is contained, then each tool with a tick to offer it, a tick for read-only and the bots to give it to; one tool's description tries to give orders and is shown as plain text">
</p>

Gaps: the client speaks MCP revisions up to 2025-06-18, not 2026-07-28, and has no resources or prompts. A local add-on program is contained only where a command container is in force (Linux namespaces, or the Windows container); elsewhere, and on macOS, it runs with your rights. On Windows an add-on started with `npx` (a `.cmd` file) can now be started; that is checked on the Windows CI job with a stand-in, not on a real desktop and not with a real `npx`. A local add-on package that declares any site gets the whole network. There is no add-on catalogue and no built-in publisher key. No real MCP server was used.

State: Tested against mock services only

### Workflows and Power tools

Workflows and Power tools (coding programs, desktop control, Sign in with ChatGPT, relay) are hidden in simple mode, and so is the switch that makes a bot review its changes first. Voice is in Settings in both modes. Everything here is off until you switch it on; the relay and desktop control cannot be switched on in this build, and Docker has no screen.

| Feature | What you can do | State |
|---|---|---|
| Worktree review | A bot set to "review its changes first" works in a Git worktree (a second working copy of a Git project) of its folder. You accept or reject each file and can undo. Needs Git and a Git project. Ran with real Git on Linux and, in the end-to-end tests, on the hosted Windows runner; not on a Windows desktop. | Works (tested here) |
| Workflow mode | A list of steps as data: ask, the same job for each item, check, repeat until a check passes, report. Limits on turns, tokens, cost and time. Stop and resume. Two ready-made workflows. | Works (tested here) |
| External engines | Hand one task to your own Claude Code, Codex CLI or GitHub Copilot CLI. Every run asks first, at every level but Full auto. Such a program is not contained by waivebot (on Windows with the command container in force it is started inside it, where it is expected to fail for lack of its own sign-in until you switch on "Run without the container" for it). Only stand-in programs were run. On Windows, where npm installs these as `.cmd` files, they can now be started (checked on the Windows CI job with stand-ins only); a task for such a program has to fit on one line. | Off until you supply the coding program |
| Voice | Replies are read aloud by a voice of your own computer, when you press a button or, if you choose so, each time one is finished; nothing leaves the computer for that. With a speech service: hold a button to talk, and the words land in the message box for you to send. | Read aloud: off until you switch it on. Talking: off until you supply a speech service |
| Sign in with ChatGPT | Meant to let you use a ChatGPT subscription as the model without an API key. The standard sign-in flow, with nothing built in. | Off until you supply your own enrolment in OpenAI's programme |
| Relay client | A relay would pass approvals and messages between this PC and a phone. Pairing, sealed messages and plan limits exist. No relay service exists and the build has no address for one. | Interface only |
| Desktop control | Per-app access levels and, below Full auto, an approval for every click and key. No driver exists for any system, so the tools are never offered. | Interface only |
| Docker for commands | Can be named in the settings file only. Never run against Docker. | Interface only |

<p>
<img src="docs/screenshots/power-review.png" width="49%" alt="Changes to review: two changed files from a bot's separate copy, one accepted with its differences shown, and a button to apply it">
<img src="docs/screenshots/power-workflow-run.png" width="49%" alt="A finished workflow run with three steps done, a result per file and a summary">
</p>

![Approval to start a coding program with a task: the program (a test stand-in), its options, the folder it works in and the task text, with a warning that waivebot cannot limit what it does](docs/screenshots/power-engine-approval.png)

<p>
<img src="docs/screenshots/voice-talk.png" width="49%" alt="Chat with voice on: a Hold to talk button, and the words that were spoken waiting in the message box with the note Read it, then send it yourself">
<img src="docs/screenshots/power-relay.png" width="49%" alt="The lower part of the Power tools page: the Relay panel says There is no relay service yet, nothing is connected and nothing is sent, and lists the limits the app would apply if one existed">
</p>

(The spoken words in the first of these came from a stand-in speech service and a made-up sound source, not from a microphone.)

Gaps: the "check my code changes" workflow needs contained commands that can run Git, so it works on Linux with namespaces only (on Windows Git runs outside the container and only while you are there, never from a workflow) and has unit tests only. A review copy cannot be made for a project that uses Git LFS.

State: see the table, it differs per feature

### Seeing what happened: traces, the friction report and where waivebot connects

All three are in Settings.

- **Traces**: a record of what each task did (which model was asked, which tools ran, how long each took), kept on this computer for 14 days. It holds names, counts and times only, never what you typed or what a model wrote. You can also have the records sent to a program of your own.
- **Friction report**: counted from the traces, how often a tool call failed or was refused, by kind and by tool, with the date it was last seen. Commands that failed are counted apart, because a failing test is part of the work.
- **Where waivebot connects**: a list of every place your settings can make the app connect to. It says in a sentence what it cannot name: the look on your network, and add-on programs and coding programs that connect by themselves.

![Settings, scrolled to the friction report and the trace switch: one tool use and no failures in the last 30 days, and the option to send records elsewhere (the group chat behind the panel is unrelated)](docs/screenshots/settings-insights.png)

Gaps: sending traces out was tried against a stand-in only.

State: Works (tested here)

### Hearing about a newer version

Off until you switch it on (Settings, "New versions"). waivebot then asks github.com for the number of the newest version, shortly after it starts and once a day. When there is one, a bar at the top names it and opens its page in your browser if you want. "Not now" keeps the bar away until the next version.

GitHub sees the internet address of your computer, as with any page you open. Nothing about you, your bots or the version you have is sent. waivebot never downloads or installs a version by itself.

Gaps: no version has been published yet, so there is nothing it could tell you about today. The real page was asked by hand once and gave the answer the app expects for "none published".

State: Works (tested here, against a stand-in)

### A backup, and moving to a new PC

In Settings, under "Backup and moving".

1. **Make a backup.** Type a password twice (at least 12 characters) and choose where to save the file. Everything waivebot holds goes into this one locked file: bots and settings, saved keys and passwords, conversations, memory, tasks, reminders and drafts. With a tick, the files in the bots' own folders too; the page says first how much that adds. Write the password down and keep it apart from the file. **Without it nobody can open the file, us included.**
2. **Close waivebot on the old PC** (Quit in the icon's menu). With both running, both would answer messages and run your tasks twice.
3. **Restore on the new PC.** Install waivebot, choose the file and type the password. Before anything changes you see: what is inside, how much each bot may do without asking, which tasks go on and what starts them, the add-ons and coding programs with what they start or where they connect, every address waivebot will connect to, and who counts as you on Discord, Telegram and Slack. Tick the folders on this PC your bots may use again; one button ticks all of them. Then press "Replace what is on this PC". waivebot closes and opens again with what was in the backup.
4. **All bots are paused, and some things are off.** Go through the list of what is left to do, then press Resume.

The files of your bots go into new folders, and the page says where. waivebot puts nothing into a folder that is there already. A bot whose folder you did not tick works in a new one of its own.

These are off after every restore, also on the same PC, and you switch on again what you use: add-ons, coding programs, Discord, Telegram and Slack (one click each, "Connect again"), the built-in model runner, voice and quick entry, starting tasks from other programs, signing in with ChatGPT, and sending traces.

You allow these again after every restore: whatever could happen without asking, a level above "Auto inside its folder", internet access of a bot, skills you had approved, publishers of packages you trust, and what people on Discord, Telegram and Slack may do. A task that took orders by mail from people you had named is off until you name them again. The list says which of these you had. Trusted folders, sign-ins in the bots' browser and paired devices are said again too.

On a new PC you also download the models again, and choose the folders that are not there. Mailboxes stay connected and are fetched again. A mail that was waiting for your yes comes back as a draft.

Only restore a backup you made yourself. The page shows the names of the tasks but not what they or your bots are told to do, and after Resume the bots do what is in the file.

What was on the PC before a restore is kept in a folder beside it. waivebot never deletes it, and Settings says where it is.

Gaps: the automatic tests pass on Linux and Windows, but nobody has used it by hand on a Windows PC, and it was never tried between two real PCs. There is no backup by schedule.

State: Works (tested here)

### Bringing a Hermes or OpenClaw setup across

Hermes and OpenClaw are two other open-source agent apps. There is no screenshot of this part.

- If a Hermes or OpenClaw folder is on the PC, the guide offers to bring it across after the first reply. It checks only that the folder exists until you ask. You can also choose the folder yourself, and on Windows the app looks for such a folder in the home folders of Linux installations under WSL.
- A preview names every file before anything is copied. You tick what comes over: persona, memory, workspace instructions and skills.
- Skills go into quarantine for review. Command allowlists are shown but not applied.
- Secrets come over only if you tick them, only from a short list, by name and straight into the vault. Subscription sign-in files are never opened.
- The source folder is not changed.

Gap: tried only on folders written by hand for the tests, never on a real installation. The look under WSL ran against a stand-in for the file system only.

State: Tested against mock services only

More pictures, not shown above: [core-approvals](docs/screenshots/core-approvals.png) (the Approvals page with the invoice request), [core-bots](docs/screenshots/core-bots.png), [data-helpers](docs/screenshots/data-helpers.png), [data-activity](docs/screenshots/data-activity.png), [fleet-needs-ok](docs/screenshots/fleet-needs-ok.png), [fleet-approval-rerun](docs/screenshots/fleet-approval-rerun.png), [tools-web-search](docs/screenshots/tools-web-search.png), [power-review-waiting](docs/screenshots/power-review-waiting.png), [power-tools](docs/screenshots/power-tools.png), [settings-voice](docs/screenshots/settings-voice.png).

## Feature status table

This is the single reference for the state of every feature. The tour sections above repeat only the main points.

<details>
<summary>Status of every feature</summary>

| Area | State | Main gap |
|---|---|---|
| First-run guide and health check | Tested against mock services only | Never ran with a real model server or on a real network |
| Local runtimes | Tested against mock services only | No real Ollama, LM Studio, llama-server or vLLM was used |
| Having Ollama download a model | Tested against a mock service only | No real Ollama was asked, and none of the offered models was tried |
| Hosted APIs | Tested against mock services only | No real API was called |
| Managed model runner | Off until you supply `llama-server` and a model file | Download is switched off; no real runner was used |
| Small-model profile | Tested against mock services only | Design values; never run with a real small model, so nothing is known about how often one finishes a task |
| Chat, files, undo | Works (tested here) | Undo does not cover what a command changed |
| Commands | Works (tested here) | Contained on Linux with namespaces (tested as root only; other files stay readable) and on Windows in an AppContainer where its start-up check passes (hosted CI only, no real desktop). Git on Windows runs outside the container, on a per-command approval or, while the owner is at the app, a rule learned from their answers; never unattended |
| Web fetch and bot browser | Tested against mock services only | No real web site; your own browser is an interface only |
| Web search | Off until you supply a search service | Only stand-in services were used |
| Approvals inbox, answered in the chat, in the bar and on its page | Works (tested here) | Not tried with a screen reader; what a bot left while nobody was there is not offered in the bar |
| The five levels per bot | Works (tested here) | Trusted and Full auto were tried with a scripted model only; what Full auto changes outside the bot's folder cannot be undone by the app |
| Learned trust (mail, and Git on Windows) | Tested against mock services only | Stand-in mail service and a scripted model; the Git part ran end to end on the hosted Windows runner only; its lists are a reading of Git 2.43 |
| Answering a request from your direct messages on Discord or Telegram | Tested against mock services only | Never met the real Discord or Telegram; rests on your account there and on the part of the app that holds the connection |
| Budgets and meters | Works (tested here) | Cost ceilings need a price you entered; no spending limit for outside services; no cap on fixed context overhead; no subscription-limit states |
| Activity log | Works (tested here) | Cannot catch a rewrite of the whole record; database test calls and contact-list edits are not logged |
| Risky-combination rule | Works (tested here) | Once overridden, the bot rests on approvals alone |
| Credential vault and broker | Tested against mock services only | Real `safeStorage` (Electron's link to the operating system's key store) never exercised; mail, database, SSH and Discord secrets still reach the agent process |
| Memory | Works (tested here); finding by meaning: tested against mock services only | No real model has been tried for finding by meaning, so how well it finds things is unknown |
| Bots, Team page, hand-offs, group chats | Works (tested here), with scripted models only | After a late result a bot carries on by itself in your own chats in the app only, not in a group chat or for a scheduled task |
| Lead bot and goals (tasks handed out side by side) | Works (tested here), with a scripted model only | How a real model plans is unknown; a helper that is not a copy of the lead has no folder unless both bots share one; a continued goal restarts its unfinished tasks; routines wait while a goal runs |
| Scheduled tasks | Works (tested here) | Run only while the app is running; a missed time is made up once, at the next start. Waking a sleeping computer for one (Windows) was never tried on a computer that slept |
| Reminders | Works (tested here) | Only while the app is running, late afterwards; a bot cannot list or delete them; an existing bot gets the tool only when you tick it; sending them to Discord or Telegram ran against stand-ins only |
| Results of scheduled tasks in your direct messages on Discord or Telegram | Tested against mock services only | Never met the real Discord or Telegram; the text is kept by the service; a result can be missing there after a crash or a broken connection, never doubled |
| Working with the window closed (notification area, start with Windows, notifications, pause) | Tested against mock services only | Never run on a Windows desktop or any real desktop; no service outlives the app |
| Mail-triggered tasks | Tested against mock services only | Fixed token budget; "email your bot" not on Microsoft 365, and its sender check never met a real mail service |
| Mail (IMAP, Gmail, Microsoft 365) | Tested against mock services only | No real mail server or account; Google and Microsoft need an app registration (your own, or one that came with your copy) |
| Attachments and documents | Works (tested here) | No text recognition on this computer; scanned pages without an embedded picture are not read; no old Office file written by Microsoft Office was tried |
| Writing Excel files | Works (tested here) | Opened with LibreOffice and an Excel library, never with Microsoft Excel. No charts, no formulas but the app's own totals, and a change means writing the whole file again |
| Calendar | Tested against mock services only | Microsoft calendar has unit tests only |
| Calendar and contacts of a password mailbox (iCloud, Fastmail, Nextcloud and the like) | Tested against mock services only | Never tried with a real provider. No invitations, no change to an entry that repeats or has other people on it; contacts are read only |
| HTTP API connectors | Tested against mock services only | No tunnel fields on the page |
| Ready-made shop connections (WooCommerce, Shopify, Stripe) | Tested against mock services only | Never tried with a real shop or account; Shopify gives the orders of the last 60 days only; Stripe is reading only |
| Smart home (Home Assistant) | Tested against mock services only | Never tried with a real Home Assistant. The stand-in follows the code of its release 2026.12.3. One device per action; no camera pictures, no switching the alarm off |
| Google Sheets | Tested against mock services only | Never tried with the real Google. The stand-in follows Google's description of the interface. At most 20 spreadsheets, each added by its link; no clearing, deleting or formatting; Google's permission covers all your spreadsheets, the app holds it to your list |
| QuickBooks, reading only | Tested against mock services only | Never tried with the real Intuit. The stand-in follows Intuit's documentation. You need an app of your own there; for real books Intuit asks for a questionnaire first. Nothing can be created or changed |
| Databases | Tested against real servers, on the Linux CI runner and on the build machine (SQLite, PostgreSQL 16, and MySQL 8.4, MariaDB 11.4 and SQL Server 2022 in containers) | No hosted service was tried. SQL Server: no Windows or Entra ID sign-in, and read-only rests on the login |
| SSH tunnels | Tested against mock services only | Stand-in SSH server only |
| Watched folders | Works (tested here) | Excel is read-only |
| Webhooks | Works (tested here) | Local calls only; no relay |
| Discord, Telegram, Slack | Tested against mock services only | Never met the real platforms; the behaviour settings (what the bot knows, answering every message, kept conversations) were tried against the stand-ins only |
| MCP servers | Tested against mock services only | Not the newest revision; a local program is contained only where a command container is in force; page hidden in simple mode |
| Skills | Works (tested here) | No page sets an expiry or withdraws a skill |
| Plugin packages | Tested against mock services only | No catalogue, no built-in publisher key; a local package that declares any site gets the whole network |
| Worktree review | Works (tested here) | Git on Windows: on the CI job only, never on a desktop |
| Workflow mode | Works (tested here) | One ready-made workflow needs contained commands |
| External engines | Off until you supply the coding program | Real programs never run; not contained; on Windows a `.cmd` program takes a one-line task only |
| Voice | Read aloud works with the computer's own voice; talking is off until you supply a speech service | Never heard: on the hosted Windows runner the app finds the voices of Windows, but none of them can speak there; no real microphone or speech service |
| Sign in with ChatGPT | Off until you supply your own programme enrolment | Never met the real programme |
| Relay client | Interface only | No relay service exists |
| Desktop control | Interface only | No driver for any system |
| Docker for commands | Interface only | Never run against Docker |
| Hermes and OpenClaw import | Tested against mock services only | Hand-written folders only |
| Backup in one locked file, and moving to a new PC | Works (tested here) | Automatic tests on Linux and Windows only; never used by hand on a Windows PC or between two real PCs. No backup by schedule |
| Traces and the friction report | Works (tested here) | Sending traces out was tried against a stand-in only |
| A Windows service, or anything that runs while the app does not | Not built | The app stays in the notification area instead; when it quits, everything stops |
| Windows command container | Works (tested here), on the hosted Windows CI runner only | Release-blocking until tried on real desktops (Windows 10 and 11, arm64, per-user tool installs, security products) |
| Windows installer | Built unsigned by the `windows-installer` CI job, and the packaged app started once there | Installed on one Windows PC, whose owner reported that it works (2026-12-24); what was tried was not written down. Not signed; no auto-update |
| Light and dark scheme | Works (tested here) | Only the two lists of colours are held together by a test; no test looks at a page in the dark scheme (one picture of it was taken and looked at), and nobody has seen either scheme on a Windows desktop |

</details>

## What was proven, and where

Written on 2026-12-16. "Proven" here means that a test ran and passed in the place named. It never means more than that place.

**The evidence is the CI workflow, [.github/workflows/ci.yml](.github/workflows/ci.yml).** It runs on every pull request and on every push to `main`. It has four jobs. Three test the app; the fourth only makes throwaway passwords for the database servers of the first:

| Job | Machine | What it does |
|---|---|---|
| `check` | A hosted Linux runner (Ubuntu) | Type check, lint, the build, the unit tests (with real MySQL 8.4, MariaDB 11.4 and SQL Server 2022 servers started for the run, and a PostgreSQL the tests start themselves), then the end-to-end tests, which drive the built app |
| `windows-test` | A hosted Windows runner | Type check, builds the helper of the command container, the build, the unit tests, then the same end-to-end tests on Windows. The linter is not run here |
| `windows-installer` | A hosted Windows runner | Builds the unsigned Windows installer (`npm run dist:win`), starts the packaged app once (`npm run smoke:packaged`: a window opens, the page draws, one call through the app's bridge is answered), and keeps the installer as a download of that run |
| `test-db-passwords` | A hosted Linux runner | Tests nothing. It makes the passwords the database servers of `check` are started with, new for each run |

The hosted Windows runner is a **Windows Server** machine (the run read for this file said Windows Server 2025, build 26100), with an administrator account and nobody at the screen. It is not a Windows 11 desktop.

### The numbers

Every number in this table is from **one run of the four jobs, on 2026-12-16, on commit `8dbe803`**: the tree that holds every feature described in this file. All four jobs passed. The change that brought this file's pictures adds six tests that only retake pictures; an ordinary run skips them, so from that change on the end-to-end totals are six higher and all six are skipped. The checks shown on a pull request on GitHub are the current word.

| Job | Unit tests | End-to-end tests | Also |
|---|---|---|---|
| `check` (Ubuntu 26.04) | 9,167 passed, 45 skipped, 2 marked to do: 9,214 tests in 376 files | 269 passed, 10 skipped: 279 tests in 53 files | Type check and lint clean |
| `windows-test` (Windows Server 2025) | 8,945 passed, 267 skipped, 2 marked to do: the same 9,214 tests | 269 passed, 10 skipped: the same 279 tests | Type check clean |
| `windows-installer` (Windows Server 2025) | none | none | The installer `waivebot Setup 0.1.0.exe` (x64 and arm64, unsigned) was built; the packaged x64 app started and reported its command container as in force |

What was skipped, and why. On the Linux runner: the six tests that retake the pictures of this file, three that need the Linux command container (the runner may not create namespaces), and one that needs the Windows notification area. On the Windows runner: the same six, and four that are for Linux only (the Linux container, twice; a Linux notification area; and the test that records every network connection, which needs `strace`). Among the unit tests the Windows runner skips more because the real database servers are started for the Linux job only, and because some tests are for Linux only; [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) lists them under "Tests that do not run on Windows, and why".

### What each place shows

| Where | What ran there | What that shows |
|---|---|---|
| **Hosted Linux CI runner** | All of `check` | The app's logic, its database clients against real servers, and one test that records every network connection the app makes. The Linux command container cannot be set up on this runner, so the tests of that container skip there |
| **Hosted Windows CI runner** (Windows Server) | All of `windows-test` and `windows-installer` | The app starts and works on Windows as far as tests can drive it. The Windows command container passes its own checks on that machine, runs PowerShell and Node inside, and ends a hung command; Git runs through the approved route outside it, also by a learned rule. The real notification area took the app's icon there, with nobody to see it. The installer can be built and the packaged app opens |
| **The build machine** (a Linux container, running as root) | Everything in `check` except the tests against real MySQL, MariaDB and SQL Server servers (none was running for these runs), and `npm run evals`. On the tree of this file, on 2026-12-16: 9,140 unit tests passed, 72 were skipped and 2 are marked to do (9,214 tests in 376 files; the skipped ones need a MySQL, MariaDB or SQL Server test server, or run only on Windows); 272 end-to-end tests passed and 13 were skipped (285 tests in 53 files; the twelve that retake the pictures and the one that needs the Windows notification area); 11 evals passed | The same as the Linux runner without the three database servers, and also the Linux command container (root may create namespaces here) |
| **Real servers** | PostgreSQL 16, MySQL 8.4, MariaDB 11.4 and SQL Server 2022 (Developer edition, on Linux): in service containers on the Linux CI runner, and at other times in containers on the build machine | Signing in, reading, the read-only rules, limits, value types, and trusting a self-made certificate by its fingerprint. No hosted database (Azure SQL, Amazon RDS and the like) was tried |
| **Stand-ins only** | Mail servers (IMAP, SMTP, Gmail, Microsoft Graph), Google and Microsoft sign-in and calendars, calendar and contacts servers (CalDAV, CardDAV), Discord, Telegram, Slack, web sites, search services, add-on (MCP) servers, coding programs, a speech service, an SSH server, and (everywhere but in the one Windows test named above) the notification area and its notifications | That the app does the right thing when the other side behaves as its documentation says. Nothing about the real services |
| **A script** | Every model answer in every test | That the app does what it should when a model asks for something. Nothing about how well a real model uses the tools or plans a goal, or about what a task costs |

### Never run anywhere real

- **A Windows 11 desktop session, by the developers.** The owner runs the app on their own PC; the developers have only the hosted Windows Server runner. Not tried at all: Windows 10, an arm64 PC, an ordinary account without administrator rights, a PC with a third-party security product, and an installed copy (the installer is built and the unpacked app is started, but nothing is installed on the runner).
- **The icon in the notification area as a person sees it, real Windows notifications and the "Start with Windows" entry.** They are tested against stand-ins that keep the menu and the notifications in memory. One end-to-end test uses the real notification area and runs on Windows only; it passed on the hosted runner, where nobody is at the screen.
- **A real model**, on this computer or hosted. No real Ollama, LM Studio, llama.cpp, vLLM or hosted API was called.
- **A real mail account**: no real IMAP server, no Gmail or Microsoft 365 mailbox, no real Google or Microsoft sign-in.
- **A hosted database**, a real SSH server, the real Discord, Telegram or Slack, a real MCP server, a real coding program, a real microphone or speech service.
- **The operating system's key store.** The tests use a stand-in cipher; Electron's `safeStorage` (DPAPI on Windows) was never exercised by a test.

### Other things to know

- **Nothing runs while the app is not running.** Scheduled tasks, messaging bots, watched folders and the model runner live inside the app. On Windows, closing the window does not quit it (it stays in the notification area, see [Working with the window closed](#working-with-the-window-closed)); Quit does. There is no Windows service, and nothing runs before you sign in to Windows.
- **The installer is not signed and there is no auto-update.** The app can tell you that a newer version is out, once you switch that on; you install it yourself. What a release still needs is listed in [Before a release](#before-a-release).
- **The tests are not shown to be stable.** Before 2026-12-15 a few unit tests that waited a fixed length of time failed now and then and passed when run again (in `mailWire/imap.test.ts` and `discordIntegration.test.ts`; one run ended with an unhandled error from `approvalInbox.test.ts`), and three more failed on the slower hosted Windows machine. Those tests now wait for the thing they check. The run read for this file passed in full, which is one run and does not show that they are fixed. One end-to-end test ("Handle my inbox" in `workflows.spec.ts`) has failed now and then, cause not found.
- Of the 101 written requirements, 55 are built, 44 are built in part and 2 are an interface only. "Built" never means checked on a Windows desktop or against a real service. The list is in [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md).

## What is not built, and what is not proven

Each line was checked against the code on 2026-12-07, and looked up in the code again on 2026-12-16.

**Not built**

- **Installing a model app or a model runner for you.** You install Ollama or another model server yourself. Once Ollama runs, the app can have it download a model. For the built-in runner the catalogue the download code reads is empty: you point the app at a `llama-server` program and a model file you already have.
- **A signed installer and auto-update.** The installer is built unsigned; no update feed is configured. The app has an icon of its own (`build/icon.ico` and `build/icon.png`, rendered from `build/icon.svg` by `node scripts/make-icons.mjs`).
- **A Windows service.** Nothing runs while the app is not running or before you sign in to Windows. The app can wake a sleeping computer for a task, not start one that is switched off.
- **Text recognition (OCR) on this computer.** A scanned page is read only when the PDF holds a picture of it, and then by the model you chose for pictures; if that model is online, the picture leaves your computer.
- **Desktop control and driving your own signed-in browser.** The rules and approvals exist; no part that reads or clicks in another app exists for any system, so neither is offered.
- **A hosted relay** (approvals and messages on a phone). The client side exists; there is no service and the app has no address for one.
- **Docker, WSL2 or SSH as a place to run commands.** Docker is an interface that was never run against Docker; the other two do not exist.
- **For SQL Server: Windows (integrated) sign-in and Microsoft Entra ID sign-in.** Only a SQL Server user name and password. For MariaDB: the ed25519 and PAM sign-ins. No ODBC.
- **A list of allowed sites for a bot's commands.** Inside a container a command has the whole internet or none.
- **A low-integrity container** as a second line on Windows, should PowerShell prove unusable inside an AppContainer somewhere. Agreed as the fallback, not built.
- **WhatsApp, Teams, Signal**, and email as a chat channel.
- **Answering a request from Slack.** Only Discord and Telegram have the buttons. Also not built for those two: "Always" for a request that was left for later, and a wait for your button in a turn with any bot other than the one that answers you there.
- **Sending a task's result anywhere but the app, Discord and Telegram.** Mail and Slack are not planned yet.
- **Learned trust for anything but sending mail and Git on Windows.** A command that throws work away and `clone` are never learned, a `push` only where you switched that on, and nothing is learned from an answer given on Discord or Telegram.
- **A switch for light or dark in the app.** The window follows the system's setting.
- **In Google Sheets:** making, deleting, clearing, formatting or sharing anything, formulas, and picking a spreadsheet from a list of your Google Drive. **In Excel files a bot writes:** formulas, charts, and changes to a workbook that another program saved.
- **In QuickBooks:** creating or changing anything.
- **Ready-made connections** for other accounting tools, an add-on catalogue, and a publisher key that ships with the app.
- **The newest MCP revisions** (2025-11-25 and 2026-07-28), and MCP resources and prompts.
- **A spending limit for outside services** other than model use, and subscription limits shown beside API spend.
- **Sign-in to an IMAP mailbox other than by password**, and "email your bot" on Microsoft 365 mailboxes.
- **A remote switch-off for "Sign in with ChatGPT"**, which the requirement asks for.
- **Carrying on by itself outside your own chats in the app**: when a background result arrives in a group chat or for a scheduled task, and posting such a follow-up to Discord, Telegram or Slack.

**Built, and not proven where it matters**

- **Anything on a Windows desktop.** See [What was proven, and where](#what-was-proven-and-where): hosted Windows Server only. That includes the command container, the Git route outside it and the rules learned for it.
- **The notification area icon, Windows notifications and starting with Windows**: stand-ins only.
- **Waking the computer for a scheduled task**: the timer was set and went off on the hosted Windows runner, which never sleeps. No computer was woken by it yet.
- **Installing the app**: one owner installed it on their own Windows PC and reported that it works (2026-12-24). Which Windows version, and what was tried, was not written down.
- **Answering a request from Discord.** Proven only against the project's stand-in for Discord, with a scripted model, on the hosted Linux and Windows runners. Not known: whether the real service reports a pressed button in a direct message the way its documentation says (if it does not, no button answers and requests wait in the app as before), and how the messages look in the real app.
- **Results of scheduled tasks, and reminders, on Discord.** Proven only against the project's stand-in for Discord, with a scripted model. Not known: whether the real Discord draws no preview of a link when asked not to, how the messages look there, and whether twelve results an hour stay under its own limits.
- **Requests, results and reminders on Telegram.** Proven only against the project's stand-in for Telegram, with a scripted model. Not known: whether a pressed button is reported the way the documentation says, whether an empty set of buttons takes them off a message, what exactly Telegram's apps make pressable in a plain text and where they end an address, and how the messages look on a phone.
- **Everything that talks to an outside service except the four database engines**: stand-ins only. For databases: no hosted service, no SQL Server on Windows, no certificate from a public authority.
- **Everything a real model does**: how well it uses the tools, splits a goal into tasks, respects "this is data", behaves at Trusted or Full auto, or what any of it costs.
- **The Linux command container for an ordinary user**: tested as root in a container only.
- **macOS**: never run.
- **The operating system's key store**: the tests use a stand-in cipher.

## How it is built

```mermaid
flowchart TD
    R["Renderer<br/>React page, sandboxed<br/>no keys, no policy"]
    P["Preload bridge<br/>narrow, schema-checked calls"]
    M["Main process<br/>vault, approvals, activity log,<br/>settings, sandbox policy,<br/>credential broker"]
    H["Agent host (utility process)<br/>agent loop, tools, providers, memory,<br/>scheduler, mail, connectors, messaging"]
    C["Child processes<br/>a bot's commands, add-on servers,<br/>model runner, git, coding programs"]
    D["Parser child<br/>one per document, gets bytes, never a path"]
    I["Image worker<br/>hidden window, scales pictures"]
    B["Bot browser<br/>one hidden window per bot"]

    R <--> P
    P <-->|IPC| M
    P <-->|message port: chat stream| H
    M -->|starts and supervises| H
    H -->|asks: approval, secret, policy| M
    H -->|spawns| C
    M -->|starts| D
    M -->|starts| I
    M -->|owns| B
```

- **Renderer** shows things and holds nothing. It has no keys and no rules of its own.
- **Main process** is the only part that touches the vault, answers an approval, writes the activity log or decides a bot's sandbox policy. It also makes most outgoing requests that carry a key, so the key is attached where the request leaves.
- **Agent host** does everything that talks to a model or acts for a bot. It cannot approve anything and cannot write settings itself. Two narrow reports from it are written into settings by the main process: what it learned about a model server's quirks, and the entry for the built-in model runner. For most credentials it holds only a handle. It is restarted by the main process if it stops.
- **Parser child**, **image worker** and **bot browser** are started by the main process only. The parser and image worker are limited processes, not operating-system sandboxes.

**Secrets and policy.** Keys and logins are in `vault.json`, encrypted by the operating system through Electron `safeStorage`, and never shown to the page. If the system has no secure storage, the app refuses to save a secret. Each secret is tied to the address it was saved for. Approvals, standing permissions, send rules and the rules learned from your answers are kept by the main process, where a bot's command cannot write.

**Data.** Everything is in the app's profile folder on your PC: `settings.json`, conversations as append-only files, memory as Markdown, the scheduler and the mail copy in SQLite, the activity log, usage counts and traces. Only `vault.json` holds keys and passwords. One exception: if you switch "keep sign-ins" on for the bots' browser, each bot's cookies are kept in Electron's own session storage for that bot. The rest is not encrypted. Nothing is sent anywhere except to the model and services you set up; there is no telemetry.

**Dependencies.** The shipped app loads six packages: `react`, `react-dom`, `zustand`, `zod`, `unpdf` (PDF reading) and `ssh2` (tunnels). The rule is to prefer what Node already has (`node:sqlite`, `node:tls`, `node:crypto`) and to take a package only where writing it by hand would be indefensible. `unpdf` and `ssh2` may each be imported from one folder only, the three page packages only from the renderer, and `zod` anywhere. A unit test fails if `unpdf` or `ssh2` is imported elsewhere or if a seventh package is added. See [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md).

Full detail is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## For developers: all commands

**Prerequisites.** Node.js 22 or newer and npm. For the end-to-end tests on Linux without a display: `xvfb`. Optional: Git (worktree review), `strace` (one end-to-end test skips without it), `openssl` (three end-to-end tests skip without it), and `unshare` with `setpriv` for contained commands on Linux. For the database tests against real servers: a PostgreSQL on the machine, and the `WAIVEBOT_TEST_MYSQL_*`, `WAIVEBOT_TEST_MARIADB_*` and `WAIVEBOT_TEST_MSSQL_*` variables naming test servers (see the `check` job in [.github/workflows/ci.yml](.github/workflows/ci.yml)); without them those tests skip and say which server they wanted.

```
npm run setup          # first run: checks Node, installs dependencies, makes sure Electron was downloaded
npm install            # install dependencies
npm run dev            # start the app in development mode
npm run typecheck      # TypeScript, main and renderer projects
npm run lint           # ESLint, including the folder-boundary rules
npm run build          # production bundle into out/
npm test               # unit tests (Vitest), about two minutes; run the build first
npm start              # preview the production build
npm run test:e2e       # end-to-end tests (Playwright driving Electron)
npm run evals          # whole tasks against a scripted model
node scripts/scorecard.mjs --model <name>   # the same tasks with a real model, several times each: how well does it do the work?
npm run dist:dir       # build, then an unpacked app folder in release/
npm run build:helper   # Windows only: compile the command container's helper (native/waivebot-run) to build/win/waivebot-run.exe
                       # with the C# compiler that is part of Windows; elsewhere it says "skipped" and does nothing
npm run dist:win       # the helper, the build, then an unsigned Windows installer (x64 and arm64)
npm run smoke:packaged # start the packaged app under release/ once and check that it opens
```

Notes:

- The end-to-end tests launch the bundle in `out/`, so run `npm run build` first. Eight unit tests start the built document reader as a process of its own and skip when `out/` is not there, so build before `npm test` too. (The CI jobs build before the unit tests, and with `CI` set a missing `out/` is a failure, not a skip.) On a machine without a display use `xvfb-run -a npm run test:e2e`.
- The pictures in this file are made on request with `WAIVEBOT_SCREENSHOTS=1 xvfb-run -a -s "-screen 0 2560x1800x24" npx playwright test test/e2e/screenshots.spec.ts --trace off`, after `npm run build`. They need the large screen. One of them (the open list of levels) is a picture of the screen and needs ImageMagick's `import`; without it that one test is skipped. The pictures are taken at twice the pixels and then reduced to 256 colours, which more than halves the files and cannot be seen: `for f in docs/screenshots/*.png; do convert "$f" -strip -dither None -colors 256 "PNG8:$f"; done`.
- Development mode is weaker than a built app: the strict content policy and request filter are not installed under the dev server. Do not use it with real data.
- What ran where, and when, is in [What was proven, and where](#what-was-proven-and-where). `npm run dist:win` and `npm run smoke:packaged` on Windows have only ever been run by the `windows-installer` CI job.

## Before a release

These need the owner and real machines. None can be done by a test on a hosted runner.

1. **The Windows sandbox on real desktops.** The app and its command container (an AppContainer set up by the app's own helper) have run on the hosted Windows Server CI machine only. Before a release they need trying on real Windows 10 and 11 PCs, on arm64, with tools installed per user, and beside common security products. Git has proved unusable inside the AppContainer on the CI machine (it cannot open the NUL device there), so a Git command runs outside it, on a per-command approval or a rule learned from the owner's answers, and never unattended; that needs trying on real PCs too. If PowerShell proves unusable inside an AppContainer, the agreed fallback is a low-integrity container, which is not built. The same goes for the icon in the notification area, the notifications and starting with Windows, which have met stand-ins and a hosted runner with nobody at the screen.
2. **Code signing and the installer.** The installer is built by CI and is unsigned; it has been installed on one PC. A signing identity is needed, then an installed copy tried on more PCs, and an update channel.
3. **App registrations at Google, Microsoft and Intuit.** Gmail, Google Sheets, Microsoft 365 and QuickBooks sign-in work only with an app registration. Today each user must make their own, unless whoever packaged their copy put a registration into it (the source code holds none); the steps for all three are in [docs/OAUTH_SETUP.md](docs/OAUTH_SETUP.md). Whether Google's verification or Microsoft's publisher check applies to a shipped app is not settled.
4. **OpenAI's sign-in programme.** "Sign in with ChatGPT" needs enrolment in the programme and its real details. A way to switch the route off remotely is also not built.
5. **A first run against real services.** A real model on a real runtime, a real mailbox, a real Discord, Telegram or Slack bot, a real MCP server, a hosted database, real `safeStorage`. Expect surprises: scopes, error wording, rate limits and server quirks were taken from documentation.

## Documentation

[docs/README.md](docs/README.md) is the index: it says which file answers which question.

| File | What is in it |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | What version 0.1.0 holds, in one sentence per feature, and what is not in it |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to build from source, what a change has to pass, and the rules that are not obvious from the code |
| [SECURITY.md](SECURITY.md) | How to report a vulnerability, what is protected today, and the list of weaknesses |
| [docs/ONBOARDING.md](docs/ONBOARDING.md) | The first-run guide, the health check and the importer |
| [docs/OAUTH_SETUP.md](docs/OAUTH_SETUP.md) | Registering your own app for Gmail, Google Sheets, Microsoft 365 or QuickBooks, and the other sign-ins |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Processes, storage, the provider layer, mail and connector design; section 3.1 lists every known limit |
| [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) | Every requirement by ID with its status, and what was not verified |
| [docs/PORTING.md](docs/PORTING.md) | The behaviour ledger: 385 behaviours the app set out to have, each with its status and the test that proves it (373 done, 9 partial, 2 deferred, 1 rejected), and the register of practices it must not adopt |
| [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md) | Every package the app loads, and why |
| [docs/PLAN.md](docs/PLAN.md) | Who the app is for, the product's pillars and first workflows, its feature set, simple and power mode, and the phases it was built in, each with a dated note of what was really built |
| [.github/workflows/ci.yml](.github/workflows/ci.yml) | The four jobs that run on every pull request: `check`, `windows-test`, `windows-installer`, and `test-db-passwords`, which makes the passwords for the first |

## Licence

MIT. See [LICENSE](LICENSE).
