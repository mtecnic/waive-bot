# waivebot: plan and roadmap

This document sets out who waivebot is for, what it ships and in what order. It builds on design research done before the first line of code ("the design research"), which is not part of this repository. Requirement IDs (M, S, D, SEC, E, C, O, N, DC) refer to [`REQUIREMENTS.md`](REQUIREMENTS.md); the technical design is in [`ARCHITECTURE.md`](ARCHITECTURE.md); the onboarding design is in [`ONBOARDING.md`](ONBOARDING.md).

Where the design research marked something as unverified or inferred, this plan keeps that marking. Nothing here should be read as firmer than its source.

## 1. Summary and audience

**waivebot is a back office that runs on your own PC.** It is a Windows desktop app that hosts a small team of named bots. The bots do three jobs for a small business:

1. **Inbox.** Read the mail, sort it, and draft replies for the owner to approve.
2. **Invoices and documents.** Open attachments, pull out the figures, file them and answer questions about them.
3. **Monitoring.** Watch sites, prices and the business's own data, and report when something needs attention.

The app is MIT-licensed and free to use with the user's own local models or API keys. It works with local runtimes (vLLM, llama.cpp, Ollama, LM Studio) and hosted APIs (OpenAI, Anthropic, Google, xAI, OpenRouter, any OpenAI-compatible URL).

**Primary audience: small businesses with non-technical owners.** The model customer runs an online shop. They have one or two mailboxes full of customer questions, supplier invoices and platform notifications, a spreadsheet or a shop database, and no IT staff. They will not edit a config file, choose a quantization or read a tool schema. They need the app to work after a normal install and to never send anything in their name that they did not see first.

**Secondary audience: local-AI power users.** These are the people who already run Ollama, LM Studio or llama-server, who read Hacker News and the local-model communities, and who are the loudest critics of bloated agent apps and of cloud agents' lock-in. They are not the revenue base. They are the first testers, the word-of-mouth channel and the source of credibility: a product that the local-AI crowd trusts on sandboxing and model freedom is easier to sell to a shop owner's more technical friend.

The two audiences want the same engine and different front ends, which is why the app has a simple mode and a power mode (section 6).

## 2. Positioning

### 2.1 Where waivebot stands

Agent products today tend to fall into two groups. Hosted agents come with guardrails (approvals, a credential vault, an audit trail) but run on the vendor's computers, with the vendor's models. Local, open agent apps run on the owner's PC with any model but leave containment to the user. waivebot aims at the combination: local execution, model freedom and an operating-system sandbox on Windows, with the guardrails built in.

The small-business segment is already served by hosted products. What a local app can add is that it runs on the owner's PC, lets the owner choose the model, and reaches an office database without exposing it to the internet.

### 2.2 The wedge

**Email and documents, handled draft-first, with approvals the owner can see.**

The design research's requirement list was written for a general agent harness. This plan narrows the first release to the work a shop owner already does every day and already resents: the inbox and the paperwork attached to it. The claim waivebot makes is specific and checkable:

- Nothing is sent from your mailbox unless you approved that exact message, or it matched a rule you wrote.
- Your mail, your files and your passwords stay on your PC. The model sees only what the task needs and never sees a password.
- You choose the model, and you can see what each task cost.
- It keeps working after an update.

Privacy alone will not carry the product. Reliability and ease of setup matter more to most users than privacy does; the design research had only unverified evidence for that, and treats its direction as a warning. The positioning is therefore "dependable and under your control", with privacy as the reason the control is real, not the headline.

### 2.3 What waivebot does not claim

It does not claim free compute, phone or wearable clients, meeting attendance, or work that continues while the PC is off. Section 10 lists what is conceded and why.

## 3. Product pillars

| Pillar | What it means | Requirements that carry it |
|---|---|---|
| **Works out of the box** | One signed installer with no prerequisites; local runtimes detected and their context checked before the first run; a small default surface. | M1, M4, D8 |
| **Onboarding that is not a gauntlet** (named differentiator) | A guide in the chat that finds a model, proves it works and hands over to the real bot before asking for anything else; setup that starts from the owner's goal, can be skipped at every step and resumed later; a first real reply within 60 seconds and three clicks, with no typing, when a model is already running. | O1-O9, N1-N4 |
| **Email and documents first** | Mailbox connectors, attachment understanding, draft-first sending and email triggers are the first complete feature area, ahead of the general agent toolkit. | E1-E19, C1-C4 |
| **You stay in control** | One approvals inbox showing the full payload; deterministic rules, not model judgement, for send, spend, delete and publish; hard budgets; an audit log; an OS-level sandbox for anything a bot runs. | M9, D1, D2, D3, SEC1-SEC15, E7-E9 |
| **Any model** | Local runtimes and hosted APIs behind one provider layer; per-bot model choice; subscription logins only where the provider's terms allow. | M3, M4, S1, S8, S10, D5 |
| **Private by default** | Usable offline with a local runtime; no account, telemetry or training use by default; no traffic to a third party the user has not configured; per-bot credentials that the model never sees. | D4, D11, M11, SEC4, E4, C9 |

**Why onboarding is a pillar of its own.** A hosted agent needs no setup, and a guided first run does not by itself keep the default loadout small. A local app has more to set up than a hosted one, so it has to do more of that work itself: start from what the owner wants to do, and prove the model works before asking for anything else (`ONBOARDING.md` section 2).

## 4. Launch workflows

Four workflows ship at launch. Each comes with a tested default bot, a tool list, approval rules and a regression test, and the four together are the release regression suite: a release that breaks one does not ship. Breakage on update is one of the most concrete reasons users give for leaving an agent app.

| Workflow | What the owner gets | Default bot and tools | Default approval rules | Regression test |
|---|---|---|---|---|
| **Inbox triage with drafts** | New mail sorted into a few plain categories (needs reply, invoice, notification, junk); a draft reply for each message that needs one. | "Inbox" bot. Mail search, read thread, label/move, draft. No send tool unless the owner enables send rules. | Every send needs approval (E7). Optional deterministic rules (E8) for replies in an existing thread to known contacts, with a daily cap. Labelling and moving are allowed. | Seeded mailbox with known messages, including one-time codes and a prompt-injection message; asserts categories, that drafts exist, that nothing was sent, and that the pre-filtered messages never reached the model. |
| **Morning briefing** | A scheduled summary of yesterday's mail and today's calendar, delivered in the app. | "Briefing" bot. Mail search and read, calendar read. Read-only. | No outbound actions. Runs unattended under SEC8. | Scheduler fires a fresh session from a standalone prompt against a seeded mailbox and calendar; asserts the briefing is produced, within its token budget, and that a missed run is recorded when the app was not running. |
| **Invoice and document handling** | Invoices and other attachments extracted into structured fields, filed in a folder, listed in a spreadsheet, and searchable in plain language. | "Paperwork" bot. Mail read, attachment extraction (E13), file write in its workspace, spreadsheet append (C4). | File writes confined to the bot's workspace. Any outgoing attachment or mail needs approval. | Fixture set of PDF, DOCX, XLSX and scanned invoices; asserts extracted totals and dates against known values and that a macro-bearing or mis-typed file is quarantined, not parsed. |
| **Site and price monitoring** | A scheduled check of chosen pages or of the business's own data, with an alert when a condition is met. | "Watcher" bot. Fetch within a network allowlist, read-only connector queries (C2, C3). | No outbound actions except the in-app alert. Per-routine run cap and token budget. | Local test site whose price changes between runs; asserts one alert per change, no alert without a change, and a visible failure (not a hang) when the page is unreachable. |

Requirement D8 names six workflows. The other two, **code review with worktree-isolated coding** and **batch outreach or research fan-out under a budget**, move to the power-user track: they depend on worktree review (S3) and workflow mode (D10), which are phase 3, and they are not what a shop owner buys. They join the regression suite when they ship.

## 5. Feature set

### 5.1 Core

| Feature | Description | IDs |
|---|---|---|
| **Roster of bots** | Named bots, each with its own role prompt, model, tool allowlist, memory, schedule and credentials. Bots hand work to each other and delegate read-heavy work to subagents that return summaries. Bots are kept separate by domain. | M5 |
| **Approvals inbox** | Every permission prompt, plan approval and tool input request lands in one place, with allow-once, allow-for-task and always-allow scopes. Each approval shows the full command or outbound payload. | M9 |
| **Cost meters and hard budgets** | Live token and cost meters per task, per bot and per day, including each bot's fixed context overhead. Per-task and per-day cost ceilings, worker and depth limits and retry caps enforced by the orchestrator, not the model. | M12, D2 |
| **Scheduler** | Scheduled and event-triggered routines stored in a database and run by a background process that outlives the window. Each run is a fresh session with a run-rate cap and a token budget; missed runs are recorded and shown. | M6, D7 |
| **Sandbox** | Every command a bot runs executes inside an OS-level sandbox with a network allowlist, with policy held where the bot cannot change it. | D1, SEC1, SEC2 |
| **Memory** | Plain Markdown files the owner can read, edit, reset and export, indexed for search. Writes to curated memory are reviewed. | M10, D6 |
| **Watchable browser** | Browser automation the owner can watch and take over, in an isolated profile per bot. On a login wall or captcha the bot pauses and hands over. | S5 |
| **Calendar** | Read events and draft new ones through the same Google and Microsoft connections as mail. | E19 |
| **First-run guide** | A scripted guide in the chat finds a model on this PC, offers a one-tap look on the local network or a guided online key, runs a plain-language health check, hands over to the real bot and then asks what the owner wants to do. A header pill keeps what is left. Built in the current slice. | O1-O9, N1-N4 |
| **Discord bot** | Put a bot in a Discord server in three steps: open Discord's developer page, paste the token, tap the invite link. It answers direct messages, mentions and `/ask` in the channels the owner ticks; strangers need a pairing code the owner approves. Chat only by default (tools can be switched on per platform since phase 2), and online only while the app is running. | DC1-DC8 |
| **Messaging gateway** | Reach bots from Telegram, Discord and Slack first, with unknown senders denied by default and permission tiers per sender. Discord is pulled forward (row above); the gateway process, tiers and other platforms follow. | S4 |
| **MCP and skills** | An MCP client for local and remote servers and Agent Skills loaded by progressive disclosure, both behind folder trust and a quarantine review. | M7, M8, SEC9, SEC10, SEC13 |

### 5.2 Email

Email is the headline feature. The full set is E1-E19; in summary:

- **Connect a mailbox**: Gmail, Microsoft 365/Outlook, or any IMAP and SMTP account (E1-E3). Credentials are held per bot and per mailbox in the vault and never enter the model's context (E4).
- **Read and understand**: a local cache with full-text search (E5), mail tools allowlisted per bot (E6), and attachment understanding for PDF, Word, Excel, PowerPoint, CSV, text and images, with a fallback for scans (E13).
- **Draft-first sending**: nothing is sent without approval unless a deterministic rule the owner wrote matches (E7, E8). The approval shows recipients, body and attachment names, sizes and hashes; editing the draft voids the approval (E9). Outgoing attachments come only from the bot's workspace or approved folders (E15).
- **Email as a trigger**: matching mail starts a routine (E16), and the owner can email a bot to give it work, with a reduced permission tier and no approvals by email (E17).
- **Safety**: inbound mail is treated as untrusted (E10); one-time codes, password resets and security alerts never reach the model (E11); no remote content is loaded (E12); attachments are quarantined and parsed in an isolated process (E14); every read, draft, send and trigger is logged (E18).

### 5.3 Connectors: "ask my own data"

A shop's useful facts live in its shop platform, its payment provider, its accounting package, a spreadsheet and sometimes a database on an office server. The connector story lets a bot answer "which orders from last week have not shipped?" without the owner exporting anything.

- **One mechanism** (C1). A connector is a manifest (name, auth type, allowed hosts, tools marked read or write) plus credentials held per bot in the vault. Every connector is exposed to bots as MCP tools, so built-in, custom and third-party connectors work the same way.
- **Custom API connector, no code** (C2). Import an OpenAPI/Swagger file or fill in a form. Each operation becomes a tool with a "test call" button. Write operations need an approval showing the full request.
- **Database connector** (C3). PostgreSQL, MySQL/MariaDB, Microsoft SQL Server and SQLite first. Read-only by default, with schema browsing so bots can answer plain-language questions. Writes need an approval that shows the exact SQL.
- **Files and spreadsheets** (C4). Watched folders of CSV and Excel files, and Google Sheets through the Google connection.
- **Tunnels** (C5, C6). Outbound: reach an office server through an SSH tunnel or the owner's existing VPN, opened only while the connector is in use. Inbound: HMAC-signed webhooks so a shop, payment or form tool can start a routine.
- **Plugins** (C7). A signed package with a manifest declaring permissions and network destinations, run out of process, installable from a file or a curated catalogue. There is no open public marketplace at launch, given the malicious-skill incidents seen in open marketplaces.
- **Prebuilt small-business connectors** (C8). Candidates are shop platforms, payments, accounting and spreadsheets. The first three are chosen with design partners, not assumed.
- **Security** (C9). Per-connector network allowlist, secrets injected by the broker, connector output treated as untrusted data, every call logged, per-bot enablement.

This is what lets a bot reach a system inside the owner's office without exposing it to the internet, and keeps each bot's credentials its own.

## 6. Simple mode, power mode and onboarding

### 6.1 Two modes over one engine

| | Simple mode (default) | Power mode |
|---|---|---|
| For | Shop owners | Local-AI users, developers |
| Main screen | Bots, their inboxes of drafts and approvals, today's activity and cost | Chat workspace with live tool calls, transcripts and the fleet board |
| Vocabulary | "Drafts", "Approvals", "Rules", "What it cost" | Tools, tokens, context, model roles, MCP servers |
| Model choice | A recommended option with a plain explanation; one switch to change it | Per-bot model and the four model roles, compatibility flags, fallback lists |
| Configuration | Forms with a test button | The same forms plus the underlying files |
| Hidden | Terminal, raw tool schemas, worktrees, MCP settings | Nothing |

Simple mode hides developer panes; it does not weaken any control. Approvals, budgets and the audit log are the same in both modes, and switching modes changes no permission.

### 6.2 Onboarding

The full design is in [`ONBOARDING.md`](ONBOARDING.md). This section is the summary.

**Two targets.**

- **First real reply within 60 seconds and three clicks, with no typing**, when a model server is already running on the PC. An owner who uses an online provider needs one paste. No step shows an error without a next action. (New; requirement O9.)
- **A useful draft reply within five minutes of first launch**, not counting model download time, for the email workflows. (Unchanged; it applies from phase 1c, when mailboxes exist.)

**Rules.** The app is usable at every moment and every step can be skipped. One question per step, with the recommended answer already selected. waivebot detects, scans and tests before it asks. The first reply from the owner's own model comes before any other setup. Only what the chosen goal needs is asked for. Progress is saved.

**The flow.**

1. **Install.** One signed installer, no prerequisites, no account.
2. **Welcome.** A scripted guide in the chat says hello and is already looking for a model on this PC.
3. **Find a model.** If one is running, a one-tap card offers it. If not: "Look on my network" (one tap, opt-in, private addresses only; N2, N4) or "Use an online provider" (a button opens the provider's key page, the owner pastes the key and it is tested at once; O6). The design research is clear that a mainstream Windows laptop cannot run an agent model well, so an online provider stays a first-class path and local is an informed choice.
4. **Prove it works.** A short health check in view: it answers, speed in words, how much it can keep in mind, whether it can use tools. Each problem comes with its fix (O4).
5. **Handoff.** The guide steps back and the first real reply streams in. The owner can drop a text file or paste an email and ask about it (O5).
6. **Start with a goal.** Cards for what to do next. Built now: "Just chat" and "Put a bot in my Discord". Designed, and offered only when their parts exist: "Handle my inbox", "Sort invoices and documents", "Watch a site or price", "Ask my own data" (O2).
7. **Finish later.** A small pill in the header keeps what is left; closing the app loses nothing (O3).

From phase 1c the inbox goal continues: connect a mailbox (sign in with Google or Microsoft in the system browser, or enter IMAP and SMTP details), take the default inbox-triage bot, and see the first drafts. Nothing is sent.

**Also designed, not built:** "Bring your old setup", which detects a Hermes or OpenClaw folder on first run and shows a preview before importing anything (O7, with S7 in phase 2).

Both times are tracked.

## 7. Roadmap

### 7.1 Phases

| Phase | Scope | Exit criterion |
|---|---|---|
| **0 Long-lead** | Signing identity, sandbox spike, OpenAI programme application, Google and Microsoft OAuth app registration | Each has a go/no-go answer |
| **1a Skeleton** | Provider layer, streaming chat, vault | The skeleton's verification passes: type check and lint, unit tests against the mock model server, and the Playwright smoke test of the built app |
| **1a+ Onboarding and Discord** | First-run guide with handoff, opt-in network model scan, health check, guided online key, resumable checklist, text-file drop and paste (O1-O6, O8, O9, N1-N4); Discord bot for DMs, mentions and `/ask`, chat only, while the app is open (DC1-DC8) | The onboarding end-to-end tests pass on a fresh profile: a streamed real reply in three clicks with no typing; the online path with one paste; resume after restart; and Discord setup against a mock Discord service ends with a direct message answered |
| **1b Core** | Approvals, per-bot credentials, sandbox, meters and budgets, memory, roster, scheduler | One bot completes a tool task under sandbox and budgets |
| **1c Email and data beta** | E1-E19, calendar, launch workflows, connectors C1-C3 and C5 | Design-partner shops run inbox triage for two weeks with no unapproved send |
| **2** | Managed local runtime and local profile, fleet board, gateway (Telegram, Slack, permission tiers; Discord already shipped in 1a+), browser, credential broker, importer, MCP, skills, web search | Importer round-trips a Hermes home; local profile passes the workflow suite |
| **3** | Worktree review, desktop control, ChatGPT sign-in, external engines, workflow mode, voice, Pro relay | As first planned |

Connectors C4, C6 and C7 land in phase 2. C8 connectors are built as design partners ask for them. The specific tunnel services and database drivers are chosen at build time.

### 7.2 A deliberate change from the first planned order

**Email and connectors are pulled ahead of MCP and skills.** The first planned build order put MCP (M7), skills (M8) and web search (M13) in the first release and treated email as one channel of the phase 2 messaging gateway. This plan moves the email set (E1-E19), calendar and the first connectors (C1-C3, C5) into phase 1c, and moves MCP, skills and web search to phase 2.

The reason is the beachhead. That order suits a general agent harness aimed at technical users, for whom MCP and skills are the expected extension points. The primary customer here is a shop owner, who does not know what MCP is and will judge the product on whether it handles their inbox and can answer questions about their own orders. "Ask my own data" is part of the small-business pitch, so the connectors that deliver it ship with the email beta. MCP and skills matter most to the secondary audience and follow one phase later.

Two consequences are accepted:

- The connector framework uses MCP's tool shape from the start (C1), so nothing is rebuilt when the full MCP client for third-party servers arrives in phase 2. See `ARCHITECTURE.md`.
- Power users wait longer for MCP and skills than they would under the first order. The alpha is honest about this.

The three release-blocking differentiators the requirements name (D1 sandbox, D2 budgets, D4 per-bot credentials) are not moved. They stay in phase 1b, ahead of email, because a bot that reads untrusted mail must already be contained and budgeted.

**Discord is pulled ahead of the gateway.** The owner asked for a very easy Discord bot now. It is built in phase 1a+ as a narrow, chat-only integration inside the agent host (DC1-DC8), not as the phase 2 gateway. This is safe ahead of the sandbox only because a Discord sender gets no tools, no files and no memory: there is nothing for the sandbox to contain yet. No Discord sender is given a tool before phase 1b's sandbox, budgets and approvals exist, and the full gateway (its own process, permission tiers, more platforms) stays in phase 2.

### 7.3 What "done" means per phase

- **Phase 0** produces decisions, not code. Each long-lead item ends with "go", "no-go" or "go with this constraint".
- **Phase 1a** is the skeleton: streaming chat against local-style and hosted model servers, local runtime detection with the context warning, and the credential vault. Tools, approvals, the sandbox and email exist as interfaces only.
- **Phase 1a+** makes the skeleton usable by someone who has never configured a model: the guide, the scan, the health check and the Discord bot. Its checks run against mock model and Discord servers; a real network, real runtimes and the real Discord service are unverified (`ONBOARDING.md` section 13).
- **Phase 1b** makes a bot safe to give work to. No bot runs a tool against real data before the sandbox, per-bot credentials and budgets exist.
  - **As built (2026-12-04).** Approvals, per-bot logins, budgets and meters, memory, the roster with delegation, the scheduler and the agent loop with its tools are built and tested end to end on Linux against mock servers (`REQUIREMENTS.md`, "Status after phase 1b"). The audit of the porting ledger found, of the 309 rows this phase owned, 287 done, 15 partial and 7 open and handed to phases 1c and 2, with 15 phase 2 rows built early (`PORTING.md` section 6.1). **The exit criterion is met on Linux only.** The Windows sandbox (D1, release-blocking) is not built: the phase 0 spike has not been done, and nothing has been run on Windows. Until it is, commands on Windows run uncontained and every one asks first. The signed installer (M1), a background service for routines (D7, with the SEC3 control plane), the native Google and OpenAI Responses adapters (M3) and the one-tap context fixes (M4, O4) were placed in this phase and are also still open. Phase 1b is therefore not finished as a release gate; what remains needs a Windows machine.
- **Phase 1c** is the first release shown to customers. Its exit criterion is behavioural: two weeks of real inbox triage at design-partner shops with zero unapproved sends.
  - **As built (2026-12-05).** Mail (Gmail, Microsoft 365, IMAP and SMTP) with drafts and approved sending, send rules, mail-started routines and "email your bot"; the document reader with previews; calendar read and create; connectors for web services and for SQLite and PostgreSQL, optionally through an SSH tunnel; five ready-made helpers, four of them also offered as goals in the first-run guide; the scripted eval runner. All of it is built and tested end to end on Linux **against loopback stand-ins and a scripted model only** (`REQUIREMENTS.md`, "Status after phase 1c": 4,642 unit tests of which three timing-dependent ones fail now and then, 124 end-to-end tests, 10 eval tasks). Of the 17 ledger rows this phase owned, 16 are done and 1 is partial (`PORTING.md` section 6.1). **The exit criterion is not met and could not be attempted**: no real mailbox, database, SSH server or model has been used, nothing has run on Windows, and the owner's Google and Microsoft app registrations (phase 0, `OAUTH_SETUP.md`) are still to do. Placed in this phase and not built: MySQL and SQL Server (C3; built since, in stage 6 on 2026-12-07, see `REQUIREMENTS.md`, "Stage 6"), changing and cancelling calendar entries (E19). Built in part: scanned documents (E13), the document reader's isolation (E14), "email your bot" on Microsoft 365 (E17). The phase 1b items that need a Windows machine (D1, M1) and the background service (D7) are still open, so routines and mail checks run only while the app is open.
- **Phase 2** completes the general toolkit and the switching path from Hermes and OpenClaw.
  - **As built (2026-12-05).** A model runner the app starts itself and a careful way of working for small local models; the Team page with background tasks, hand-offs, group conversations, @mentions and side chats; a messaging gateway with Discord, Telegram and Slack and opt-in tools per platform; a browser window per bot; web search with no default provider; an MCP client (stdio and http); skills with review and folder trust; signed add-on packages; an importer for Hermes and OpenClaw folders; shared folders and CSV; calls from other apps on this computer; traces in local files; adapters for OpenAI Responses, Bedrock Converse and Ollama's own API; and a credential broker in the main process for every credential that travels over http. All of it is built and tested end to end on Linux **against stand-ins on one computer and a scripted model** (`REQUIREMENTS.md`, "Status after phase 2"). **The phase's aim is not shown to be met.** The switching path was tried only against two folders written by hand from documentation, never a real Hermes or OpenClaw installation; the local profile passed scripted tasks, not a real small model; no messaging platform, search service, MCP server, llama.cpp build or model download was real. Automatic download of a model runner is switched off because nothing has been pinned by hash. Mailbox, database, SSH and Discord secrets are still handed to the agent host. Of the 53 phase 2 ledger rows, 45 are done, one is partial (the browser self-check is not run at start-up) and seven were not built (search with attachments, research mode, files as artifacts, HTML preview, revision menu, long replies as files, a Docker backend) and move to phase 3 (`PORTING.md` 6.1, audited 2026-12-05 after the review fixes: type check clean and 6,124 unit tests passed; the end-to-end suite was last run at the integration, before those fixes). Also left for phase 3: the 2026-07-28 MCP revision and MCP sign-in, the owner's own browser, execution backends (S12), the remaining messaging channels, Google Sheets, and a per-bot rule for the trifecta split (SEC5). The background service (D7) and the Windows sandbox remain unbuilt.
- **Phase 3** adds the power-user track and the first paid service.
  - **As built (2026-12-05).** Review copies for a bot's file changes (a git worktree, a diff per file, accept or reject, Undo); the owner's own coding programs as a tool a bot can ask for, each run approved; workflows as data with fan-out, checks, budgets, stop and resume, and the two remaining launch workflows as templates; voice (push-to-talk into a draft, read-aloud); Sign in with ChatGPT as a route that is off until the owner enters their own programme details; sign-in for add-on servers and for connectors; changing and cancelling calendar entries; mail folders and server-announced mail; a file pane beside the chat; research; a friction report; and a per-bot rule that holds back the risky combination of outside content, private data and an unasked way out (SEC5). Interfaces only, with their rules built and tested against scripted stand-ins: desktop control, the owner's own browser, a Docker backend. Client side only, with no service behind it: the Pro relay (pairing, sealed messages, plan limits, licence check). All of it is tested end to end on Linux **against stand-ins on one computer and a scripted model** (`REQUIREMENTS.md`, "Status after phase 3", which begins with what was not verified). **The first paid service does not exist**: there is no relay, nothing is sold, and no licence can be valid in a shipped build. The background service (D7), the Windows sandbox (D1) and the signed installer (M1) remain unbuilt, so the release-blocking items of phase 1b are still open on Windows. Every row of the porting ledger is now done, rejected or deferred with its reason (`PORTING.md` section 6.1). Audited on 2026-12-05 after the review fixes: type check clean and 7,449 unit tests passed (2 marked to do); the end-to-end suite (205 tests) was last run at the integration, before those fixes. **The phase's aim is not shown to be met**: no power feature has met the real thing it stands in for, and three are interfaces with nothing behind them. Left for later: a desktop driver and reviewed apps (S6), the owner's own browser (S5), WSL2 and SSH backends and a real Docker run (S12), a remote switch for the sign-in route (S8), engines beyond the three named (S9), flows written by a bot (D10), the relay service itself, the 2026-07-28 MCP revision (M7), the remaining messaging channels (S4) and Google Sheets (C4).
- **After the phases: the stages of the Windows work (ended 2026-12-07).** The "as built" notes above each describe their own day and are left as written. Since then:
  - **Stage 1:** the tests run on hosted Linux and Windows CI runners on every pull request, and a third job builds the unsigned Windows installer and starts the packaged app once (`.github/workflows/ci.yml`: `check`, `windows-test`, `windows-installer`). The hosted Windows runner is a Windows Server machine, not a Windows desktop.
  - **Stage 2:** fixes for Windows found by those runs (programs installed as `.cmd` files, saving over a file another program holds, the check that a page is the app's own).
  - **Stage 3:** the Windows command sandbox (D1, SEC1), an AppContainer with a job object set up by the app's own helper and used only where its self-test passes. Git runs outside it, only on the owner's approval of each command and never unattended. Checked on the hosted runner only; D1 stays release-blocking until it has been tried on real desktops.
  - **Stage 4:** the app keeps working when its window is closed (D7 in part): an icon in the notification area, notifications, starting with Windows, missed scheduled times made up once. Stand-ins only; there is still no service that runs while the app does not.
  - **Stage 5:** first-week problems: mail settings from the address, the Windows certificate store, large attachments, the old Office formats, text in Windows code pages, a model that is still loading, any OpenAI-compatible server from the guide.
  - **Stage 6:** MySQL, MariaDB and SQL Server (C3), tried against real servers in containers.
  - **Stage 7:** a lead bot and goals, with tasks handed out side by side, tested with a scripted model.
  - **Stage 8:** the documents read against the code and corrected; no code changed.
  - **Still open as release gates:** a first run on a Windows desktop (the owner's), a signing identity for the installer (M1), and every "first run against the real service" listed in the README under "Before a release". Per-requirement status is in `REQUIREMENTS.md`.
