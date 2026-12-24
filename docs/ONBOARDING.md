# waivebot onboarding

This document is the full design of what a new user meets the first time waivebot opens, and of how setup continues afterwards. Requirement IDs (O, N, DC and the older series) refer to [`REQUIREMENTS.md`](REQUIREMENTS.md); phases and strategy are in [`PLAN.md`](PLAN.md); the technical design of the network scan and of the Discord bot is in [`ARCHITECTURE.md`](ARCHITECTURE.md) sections 7 and 8. Where it says "the design research", it means research done before the first line of code, which is not part of this repository.

**Status.** Sections 3 to 9 describe the slice built in "phase 1a+" of the roadmap, and were written while it was being built; where they say "this slice", that is the slice meant. Section 12a lists what stage 5 changed afterwards. Section 10 (bringing an old setup across) is built since phase 2 and was tried only against two folders written by hand from documentation. All six goals in section 5 are built since phase 1c; the four added then were tested end to end against stand-in servers only (`test/e2e/workflows.spec.ts`). This document was written alongside the code; where the two differ after the slice lands, the code is right and this document is corrected.

## 1. Principles

Onboarding fails in one of two ways: it asks for too little and leaves the user with an empty window, or it asks for too much and becomes a gauntlet. Six rules keep waivebot out of both.

1. **The app is usable at every moment.** No step blocks the chat. Every step has "Skip for now", and skipping leaves a working app.
2. **One question per step.** One recommended answer is already selected. Everything else is behind a small "Change" link. Nothing is typed unless a key or a token is needed.
3. **waivebot works first and asks second.** It detects, scans and tests before it asks the user anything, so most questions arrive already answered.
4. **Value before configuration.** The first reply from the user's own model comes before any other setup.
5. **Only what the chosen goal needs is asked for.** Someone who wants to chat is never asked about mailboxes.
6. **Progress is saved.** Closing the app in the middle of setup loses nothing.

Two further rules follow from the product's promises:

- **Nothing leaves this PC unless the user says so.** This PC is checked automatically. The local network is looked at only when the user taps a button. An online provider is contacted only after the user picks one.
- **The guide is not the bot.** The guide is a scripted helper that needs no model. Its messages are marked as the guide's and are never sent to a model as conversation.

## 2. What a first run has to do

Three observations about first runs of agent apps shaped this design. They are observations, not measurements.

- **Ease of setup is the bar, not a bonus.** A hosted agent has no setup to speak of. A local app has more to set up and must hide more of it.
- **A wizard is not enough.** A guided first run that walks through every option is still a gauntlet, and a simple mode does not by itself keep the default loadout small.
- **Errors without a next step lose users on day one.** A broken sign-in path or an unclear gate at launch is remembered.

Starting the first run from the user's goal, and proving the chosen model works before asking for anything else, are this design's own choices. waivebot's design does not depend on being first at either.

## 3. The flow

The guide lives in the chat. It is the first thing in the message list on a fresh profile, and the real conversation appears underneath it when the handoff happens.

| Step | What the user sees | What waivebot does | Typing |
|---|---|---|---|
| **1 Welcome** | The guide says hello and says it is already looking for a model on this PC. "Skip for now" is visible from the first second. | Checks the known model-server ports on this PC (N1). No click is needed to start. | None |
| **2 Find a model** | One card: "I found *model* on this PC. Shall I use it?" with the recommended model already chosen and a "Change" link that lists the rest. | Ranks what it found (section 3.2). | None |
| **3 Prove it works** | A short check runs in view: it answers, how fast it is in words, how much it can keep in mind, whether it can use tools. | Sends a real test message through the same path the chat uses (section 6). | None |
| **4 Handoff** | The guide says the real bot is taking over. One tap sends a first message and the model's reply streams in. A line below suggests dropping a file or pasting an email to ask about it. | Starts a normal conversation with the chosen model. Guide messages stay out of it. | None |
| **5 Start with a goal** | Cards for what to do next (section 5). | Shows for each goal only the two or three things it needs. | Only if the goal needs a key or token |
| **6 Finish later** | A small pill in the header: "Finish setting up (2 left)". | Saves checklist state; the pill goes away when everything is done or the user dismisses it (section 8). | None |

### 3.1 Decision tree

```
First launch (no model set up)
│
├─ Check this PC (automatic, about a second)
│   │
│   ├─ One or more models found
│   │    └─ Card: "Use <best model> on this PC"   [Change → full list]
│   │         └─ tap → health check ─┬─ passes ................→ Handoff
│   │                                ├─ passes with warnings ..→ Handoff, warnings stay visible with fixes
│   │                                └─ fails ..................→ "Check again" · "Pick another" · fix text
│   │
│   ├─ A model server is running but has no models
│   │    └─ "<Runtime> is running but has no models yet. Add one in <Runtime>, then tap Look again."
│   │         plus the two cards below
│   │
│   └─ Nothing found
│        ├─ Card A: "Look on my network"  (says first: only devices on your local network are checked)
│        │    └─ tap → live progress ─┬─ found → same "Use <model> on your network" card → health check
│        │                            └─ none  → "Look again" · Card B · "I'll set this up later"
│        │
│        ├─ Card B: "Use an online provider"
│        │    └─ pick a provider (one tap)
│        │         └─ "Open the <provider> key page" (opens the system browser)
│        │              └─ paste the key → tested at once ─┬─ works → best model chosen → health check → Handoff
│        │                                                 ├─ key refused ......→ "Check you copied all of it, then paste again"
│        │                                                 ├─ cannot reach .....→ "Check your internet connection, then try again"
│        │                                                 └─ no models listed .→ "Check your account with <provider>"
│        │
│        └─ "I'll set this up later" → app opens normally; the pill says what is left
│
└─ "Skip for now" (any step) → status saved as skipped; the app works; the guide can be replayed from Settings
```

After the handoff, every path joins at step 5.

A profile that already has a provider and a main model (an existing user updating the app) is treated as finished and never sees the guide (the settings migration marks it done).

### 3.2 How the recommended model is chosen

When more than one model is found, the card recommends one and "Change" shows the rest. The order is:

1. **Where it runs**: this PC, then the local network, then online.
2. **Ready now**: a model that is already loaded beats one that would have to load first.
3. **Room to think**: a larger loaded context beats a smaller or unknown one.
4. **Response time**, where detection measured how quickly the server answered.

The ranking only chooses the default. The user can pick any model on the list, and the health check then tells them the truth about it.

### 3.3 The online-provider path

- The provider list is the shared preset table (OpenAI, Anthropic, xAI, OpenRouter, and "something else" for any compatible address).
- One button opens that provider's key page in the system browser. Only a fixed list of https addresses can be opened this way; the app never opens an arbitrary link.
- The key is pasted into one field. This is the only typing on this path, and it is a paste.
- The key is tested immediately by asking the provider for its model list. The result is one plain sentence.
- The key goes straight to the vault. The guide says: "Your key is stored encrypted on this PC and is never shown again."
- The guide does not suggest a price or a plan. It says an account and a key are needed, and nothing more (see open questions on cost guidance).

### 3.4 The nothing-found path

Nothing found, nothing on the network and no online key is the one wall this slice cannot remove: the user has no model server and no account. The guide says so plainly, offers the three ways forward (install a model app such as Ollama or LM Studio, with a button to its site; use an online provider; come back later) and leaves the app open. It does not show an error. Section 14 records what would remove this wall.

Since 2026-12-24 the wall is lower. When Ollama runs on this PC and has no model, the guide lists the models that fit the PC's memory, and one press has Ollama download the chosen one; the guide then takes it as if the look had found it. Without Ollama the link to its download page stays: the owner installs it, comes back and presses "Look again", which leads to the list. How it works is in `ARCHITECTURE.md` section 24.

## 4. Looking on the network

Models often run on another machine in the same home or office: a desktop with a graphics card, a small server. Typing an address is the step most likely to stop a non-technical user, so the guide offers to look.

- **It is a button, never automatic.** The card says before the tap: "This only checks devices on your local network. Nothing is sent outside it."
- **It is fast.** The scan first knocks on each address to see whether anything is listening, which rules out almost every address in about a second, and only then asks the few that answered what they are. The algorithm, limits and privacy rules are in `ARCHITECTURE.md` section 7 and requirements N2 to N4.
- **Progress is live.** "Looking for devices…" with a count, then "Checking what I found…", then the result.
- **A network model is labelled.** It is shown as "on your network", and the guide says once that the connection to it is not encrypted, which is normal on a home or office network and worth knowing on a shared one.
- **Found servers are remembered** so the next launch checks just those, not the whole network (N3).

## 5. Start with a goal

After the first real reply the guide asks what the user wants waivebot for. Each card says what it needs. A goal whose parts do not exist yet is **not offered in the app**; it is listed here so the design is complete.

| Goal | What it needs, and nothing else | Available |
|---|---|---|
| **Just chat** | A working model. | **Now** (phase 1a+) |
| **Put a bot in my Discord** | A working model; a bot token pasted from Discord's developer page; one tap on the invite link; ticks for the channels it may answer in. | **Now** (phase 1a+; DC1-DC8). Online only while waivebot is open until the background service exists (D7, phase 1b). |
| **Handle my inbox** | One mailbox sign-in (Google, Microsoft, or IMAP details). Then one tap takes the Inbox helper, which says what each new message is and writes drafts; it labels messages only when "Tidy up" is switched on for the mailbox (a new mailbox starts with reading only), and the step says so and offers the switch where it is one click. It has nothing to send with: no send tool, no send permission on the mailbox. A "try it on my latest mail" step ends on the draft and the sentence that nothing was sent. | **Now** (phase 1c). Gmail and Microsoft need the owner's own app registration first (`OAUTH_SETUP.md`); the mailbox step shows where to enter it. |
| **Sort invoices and documents** | The folder the documents are in. Then one tap takes the Paperwork helper, which reads documents and keeps `documents.csv` in that folder. "Try it" waits for a document dropped on the chat. | **Now** (phase 1c) for a folder and dropped files. Watching a folder by itself and reading mail attachments unasked are later (C4, phase 2). |
| **Watch a site or price** | The page address; what to look for, or nothing for any change; how often. Then one tap takes the Watcher, which may reach that one site and nothing else. | **Now** (phase 1c). Only while waivebot is open. The first look waits under Approvals for the owner's OK to open the site; the closing step says to choose "Always allow" there. |
| **Ask my own data** | One connection: a database (SQLite, PostgreSQL, MySQL or MariaDB, or SQL Server; a read-only login is recommended) or a web service description. Then one tap takes the Data helper, which gets the connection's read tools only. | **Now** (phase 1c) for SQLite, PostgreSQL and web services; MySQL, MariaDB and SQL Server since stage 6. Files and spreadsheets are later. |

What the four helper goals share, as built (`src/shared/workflows.ts`, `features/onboarding/GoalSteps.tsx`): each helper is made by one function, `applyWorkflow`, which the cards under Bots and the evals use too, so a helper is the same wherever it is taken. Progress is saved step by step; typed answers (an address, a folder) are not kept across a restart until the helper exists. A fifth helper, the morning briefing, is offered as a card under Bots, not as a goal.

Rules for goal cards:

- A goal is shown only when every part it needs is built and tested. No "coming soon" cards in the app.
- Picking a goal adds its steps to the checklist and nothing else.
- A goal that needs a stronger model than the one chosen says so before any other setup, with the health check's own wording, so the user does not connect a mailbox and then discover the model cannot use tools.
- "Just chat" finishes onboarding at once.

### 5.1 Discord in three steps

Creating a bot in Discord's developer portal cannot be avoided for a bot the user hosts. Everything else is removed:

1. **Open the portal.** A button opens Discord's developer page. The guide says in two sentences what to click there.
2. **Paste the bot token.** It is checked on paste and the bot's name is shown back, so the user knows it is the right one. A wrong token gets a sentence that says how to get a new one.
3. **Invite the bot.** A button opens the invite link waivebot generated, already carrying the right permissions.

Then a picker lists the servers and channels the bot can see, and the user ticks where it may answer. Nothing is ticked by default. Someone who messages the bot directly and is not yet approved gets a short code; the owner sees the request in waivebot and approves or declines it. Strangers are declined by default. The setup screen says plainly that the bot is online only while waivebot is open.

## 6. The health check

The health check is the difference between "a model was found" and "this will work". It runs in view after a model is chosen, takes a few seconds, and can be re-run from Settings at any time (O4).

### 6.1 What is measured

| Measured | How | Shown as |
|---|---|---|
| **Reachable** | A short real message ("Reply with the single word: ready") is sent through the same adapter the chat uses. Any streamed text counts. | "It answers" or the problem |
| **Speed** | Time to the first piece of the reply, and tokens per second over the reply. | One word: **fast**, **usable** or **slow** |
| **Memory size** | The context the model is actually loaded with, read from the running server (never from the model's advertised maximum). | "Can keep long tasks in mind" or the warning |
| **Tools** | A second message asks the model to call one small test tool. | "Can use tools", "Cannot use tools" or "Could not tell" |

### 6.2 Thresholds

| Measure | Threshold | Result |
|---|---|---|
| Speed | 20 tokens per second or more | fast |
| Speed | 5 to under 20 tokens per second | usable |
| Speed | under 5 tokens per second | slow |
| Speed, when the reply is too short to measure a rate | whole reply within 2 s / within 10 s / longer | fast / usable / slow |
| Memory size | loaded context of 64,000 tokens or more (the standard-profile figure, M4) | fine; below it, a warning with the fix |
| Whole check | 30 seconds, counted from the model's first word (stage 5) | "The model took too long to answer." |
| Wait for the first word, first check of a model on this PC or a server of the owner's own (stage 5) | 5 minutes, with "the model may be loading" shown after 8 seconds and a "Stop the check" button | "The model did not start answering within 5 minutes." |

The speed bands are design choices for this slice, not researched figures. They are to be reviewed against real hardware in the alpha.

**Pass, warn, fail.** The check *passes* when the model answered. A small memory size, a slow speed and missing tool use are *warnings*: the model can still chat, and the guide says so ("works, with a few things to know"). The check *fails* only when no usable reply came back. Warnings matter later: goals that need tools or a long memory refuse to start on a model that lacks them and say why.

### 6.3 Wording and fixes

Every problem is one sentence saying what is wrong and one saying what to do. No code is shown.

| Problem | What the user reads | Fix offered |
|---|---|---|
| Cannot reach a model on this PC or network | "waivebot could not reach *name*." | "Check that the model server is running, then check again. If it runs on another computer, make sure that computer is on and on the same network." |
| Cannot reach an online provider | "waivebot could not reach *name*." | "Check your internet connection, then check again." |
| Key refused | "*Name* did not accept the key." | "Open Settings and paste the key again. Make sure all of it was copied and that it has not been cancelled." |
| No credit | "The account for *name* has no credit left." | "Add credit on the provider's website, then check again." |
| Too slow to answer | "The model took too long to answer." | "If the model is still loading, wait a minute and check again. If it is always this slow, choose a smaller model." |
| Memory too small | "This model can keep about 4,096 tokens in mind at once. Longer tasks need at least 64,000, so it may lose track of them." | The fix for that runtime (for example the Ollama context setting), taken from detection |
| Cannot use tools | "This model can chat but cannot use tools." | "Choose a model trained for tool use." |
| Model not there | "*Name* does not have a model called *model*." | "Download or load this model on the model server, or pick another model from the list." |
| Busy | "*Name* is receiving too many requests right now." | "Wait a minute, then check again." |

"Tokens" appears in the memory warning because the fix text for each runtime uses that word in the runtime's own settings; it is the one piece of technical vocabulary the health check keeps, and it always comes with the number to set.

In this slice the fixes are instructions. One-tap fixes (for example setting Ollama's context for the user) belong to M4's phase 1b part.

## 7. First-minute value

The first reply is from the user's own model, and the first useful thing follows directly (O5):

- **Say hello in one tap.** The handoff offers a ready-made first message, so the first real reply needs no typing.
- **Drop a file or paste an email.** A text file dropped on the chat, or text pasted into it, becomes part of the next message, and the suggestion under the handoff says so: "Drop a file or paste an email and ask about it."
- **What works now:** plain-text files (text, Markdown, CSV, JSON, saved emails and logs) up to about 200 KB each, and pasted text, with a plain message when a file is too large or not text.
- **What does not work yet:** PDF, Word, Excel and images. These need the attachment pipeline designed for email (E13, E14) and arrive with it in phase 1c. Until then a dropped PDF gets a sentence saying so and suggesting copy and paste.

### 7.1 What phase 1b changed in the first minute

Nothing in the path to a first reply: with a model on this PC it is still two taps and no typing (the end-to-end test allows three and counts them on the page itself), and skipping the guide still leaves a working chat. What changed underneath:

- **The first reply is now an ordinary agent turn.** The request carries the bot's system prompt and its tool descriptions and none of the guide's words; the test checks the request body for them.
- **A folder card in the goals step.** It is optional. A bot works in a folder of its own under Documents unless the owner picks another; nothing has to be chosen before the first reply.
- **A model too small for tools still answers.** If what the model can read at once cannot hold the tool descriptions (a 4,096-token window cannot), the turn is sent without tools and the chat says, in one line, that this model will answer in words only and that a model that can read more is needed for the bot to do things. Before, such a turn would have failed.
- **The health check tells two cases apart** that used to look the same: a model that cannot use tools, and a server whose tool calls are switched off (the model writes the call out as text). The second has its own fix per kind of server.

## 8. The resumable checklist

- **State.** Settings hold the onboarding status (new, in progress, done, skipped), the chosen goal, the list of completed steps and whether the pill was dismissed. It is saved on every step.
- **Steps.** In this slice: choose a model, check that it works, pick a goal. A goal adds its own steps (for Discord: connect the bot, choose where it answers).
- **The pill.** While steps remain, the chat header shows "Finish setting up (N left)". Opening it lists what is left in plain words and reopens the guide at the first unfinished step. It can be dismissed, and it disappears on its own when nothing is left.
- **Resume.** Closing the app at any step and reopening it returns to that step, with the model already chosen and the checks already passed still in place. Checks that describe the outside world (is the model server running?) are re-run, not remembered.
- **Replay.** Settings has "Run the setup guide again".

## 9. Simple mode and advanced

Simple mode is the default (`ui.simpleMode`) and is what the guide assumes.

| | Simple mode | Advanced |
|---|---|---|
| Model choice | One recommended model and a "Change" link | Model roles (main, planner, fast, vision), compatibility flags, custom addresses |
| Health check | Words: fast, usable, slow; plain warnings | The same, plus the measured numbers |
| Providers | "On this PC", "On your network", "Online" | Addresses, adapter type, auth type |
| Tool activity | Hidden until tools exist | Tool-call cards |
| Guide | Shown on first run | One tap on "Skip for now"; everything is in Settings |

Rules:

- Every setting the guide chooses for the user is visible and changeable in Settings. The guide hides options; it does not remove them.
- Simple mode weakens no control. It changes what is shown, not what is allowed (`PLAN.md` 6.1).
- A power user is never forced through the guide: skip is one tap and is remembered.

## 10. Bring your old setup (built against fixture folders)

**Status: Built in phase 2, unverified against a real installation.** The importer (`src/main/importer/`), the card after the first reply and the panel in Settings exist and are tested end to end (`test/e2e/dataIn.spec.ts`): no card on a computer with no earlier setup; the card only after the first reply; a preview that names every file and every secret by name; Decline imports nothing; secrets only with a tick and only from a short list; sign-in files never opened; skills into quarantine; the source folder untouched; export of a bot and a preview of that export. **The Hermes and OpenClaw folders in those tests were written by hand from the layouts this section describes. No real folder of either app was ever read, so the layouts may be wrong in ways only a real installation will show.** The preview says so to the owner. Differences from the design below: the preview shows a 400-character excerpt of the persona and memory files, not the whole text; an ElevenLabs key is named and not brought over (nothing here uses it); only skills that came in through an import are included when a bot is exported. The text below is the design as it was written before the build.

**Detection.** On first run waivebot looks for a Hermes home (the folder `HERMES_HOME` names; else `%LOCALAPPDATA%\hermes` on Windows and `~/.hermes` on other systems) and an OpenClaw folder (`~/.openclaw`) (`src/main/importer/importer.ts`). It only checks whether the folders exist; it reads nothing until the user asks. Since stage 5 the owner can also choose a folder, and on Windows the app looks for `.hermes` and `.openclaw` in the home folders of Linux installations under WSL (`src/main/importer/wsl.ts`).

**Offer.** If one is found, the guide adds one card after the handoff: "I found a Hermes setup on this PC. Bring it across?" It is never the first question, and declining it is one tap.

**Preview before import.** Tapping the card shows what would be brought across, item by item, before anything is copied. Nothing is imported without this preview.

| Item | Imported | Notes |
|---|---|---|
| Persona (`SOUL.md`) | Yes, after preview | Becomes a bot's role text |
| Memory (`MEMORY.md`, `USER.md`) | Yes, after preview | Shown in full; the user can untick either |
| Workspace instructions (`AGENTS.md`) | Yes, after preview | |
| Skills | Yes, into quarantine | Each one goes through the SEC10 review before it can run; none is enabled by the import |
| Command allowlists | Shown, **not** applied | waivebot's approvals are rule-based (SEC7); an imported allowlist is offered as suggestions, never as live rules |
| Messaging settings | Channel names only | Tokens follow the secrets rule below |
| Secrets | **Only on opt-in, only from the allowlist** | Off by default. The allowlist follows Hermes's own importer, as its documentation describes it: Telegram, OpenRouter, OpenAI, Anthropic, ElevenLabs. Each is listed by name, never by value, and goes straight to the vault. |
| Claude or Gemini sign-in tokens | **Never** | Those providers prohibit third-party use of their subscription logins (S7) |
| Anything else in the folder | No | Logs, caches, session databases and unknown files are listed as "left behind" |

**After import.** The source folder is not changed or deleted. The preview is kept as a record of what came across.

## 11. Copy guidelines

Every word the guide says is kept in one file per feature so it can be reviewed in one place and tested.

- **Plain language.** Write for a shop owner. Short sentences. One idea per sentence.
- **One question per step.** If a step needs two answers, it is two steps or one of them has a default.
- **Say what waivebot is doing.** "Looking for an AI model on this PC…", not a spinner.
- **Every problem has a next action.** A message that says what went wrong must also say what to do. No error codes, status numbers or raw server messages.
- **Name the place, not the mechanism.** "On this PC", "on your network", "online".
- **Promise only what is true.** "Stored encrypted on this PC" is true; "completely secure" is not said.
- **Buttons say what happens.** "Use *model* on this PC", "Open the *provider* key page", "Look again".

**Words the guide does not use**, with what to say instead:

| Not this | Say this |
|---|---|
| endpoint, base URL, host, port | address (only in Advanced) |
| localhost, loopback, 127.0.0.1 | this PC |
| LAN, subnet, IP range | your network |
| inference, runtime, backend | model app, model server |
| LLM | AI model, model |
| context window, context length | how much it can keep in mind (the number and the word "tokens" appear only in the memory warning and its fix) |
| function calling, tool calls | can use tools |
| TTFT, latency, throughput | fast, usable, slow |
| authenticate, credentials, bearer | key, sign in |
| 401, 403, 404, 429, 500, ECONNREFUSED, timeout codes | the sentence for that problem |
| quantization, VRAM, GGUF | not mentioned in simple mode |
| intents, gateway, snowflake, OAuth scope | not mentioned; Discord steps name the button to press |
| config, YAML, JSON, schema | settings |

"API key" is kept, because it is the phrase printed on the providers' own pages and the user has to find it there. "Token" is kept for Discord for the same reason.

A unit test checks the guide's copy against the banned list (section 12).

## 12. Targets and how each is tested

| Target | Measure | Test |
|---|---|---|
| **First real reply within 60 seconds** when a model server is already running | Time from window shown to the first streamed text of the model's reply | End-to-end test on a fresh profile against the mock model server asserts the reply arrives within the budget. On mock servers this proves the app adds no meaningful delay; real model load time is measured in the alpha (section 13). |
| **Three clicks, zero typing** on the same path | Clicks: use the found model, continue after the check, send the suggested first message. Keystrokes: none. | The same end-to-end test performs exactly three clicks and no keyboard input and asserts a streamed reply. A fourth required click fails the test. |
| **One paste** for an online provider | The only keyboard input on that path is pasting the key | End-to-end test on a fresh profile with nothing detected: pick a provider, paste once, reach a streamed reply. |
| **No error without a next action** | Every problem the guide, the health check or the Discord setup can show has fix text | Unit tests over every health problem and every guide and Discord failure state assert a non-empty next step and no status codes; a copy test checks the banned-word list. |
| **Resumable** | Closing mid-setup and reopening returns to the same step | End-to-end test closes the app after the model step and asserts the pill and step on relaunch. |
| **Skip leaves a working app** | After "Skip for now" the chat, Settings and adding a provider all work | End-to-end test. |
| **The health check gives a fix** | A too-small context produces the warning and that runtime's fix | End-to-end test against a mock server reporting a small context; unit tests for each outcome. |
| **The network scan finds a model without typing** | One tap finds a server that is not on the default local ports | End-to-end test with injected scan targets pointing at a second mock server on this machine. |
| **Discord in three steps** | Token, invite, channels; a direct message is answered | Unit tests against a mock Discord service; end-to-end test of setup against the same mock. |

These are requirement O9.

## 12a. What stage 5 changed (2026-12-07)

- **The check waits for a model that is still loading** (section 6.2): the first check of a model since the app started waits up to five minutes for its first word, says what it is waiting for, and can be stopped. Before, one 30-second limit covered loading and answering, and a large model on a slow disk was called broken.
- **"Another server" in the list of services** (section 3.3): an address and one of three ways of signing in (no key, a key sent the usual way, a key in a header the owner names). It is the simple-mode way to connect any OpenAI-compatible server; the full form in Settings has the same choice.
- **The importer takes a folder the owner chooses** (section 10), and on Windows looks for `.hermes` and `.openclaw` in the home folders of Linux installations under `\\wsl.localhost\`. The page never names a path: main shows the folder window and reads the folder.
- **An unknown context window is taken as 64,000 tokens**, not 8,192, and the notice says "a guess of 64,000 tokens".

None of this was tried on a Windows desktop; see `docs/REQUIREMENTS.md`, "Stage 5".

## 13. What could not be verified yet

- **A real local network.** The scan is tested against servers on this machine. Its speed and behaviour on a real home or office network, on Wi-Fi, and across more than one network adapter are untested.
- **Real model servers.** Detection, the scan and the health check run against emulated Ollama, LM Studio, llama.cpp and generic servers. None has been run against the real programs.
- **Firewall prompts.** Whether scanning triggers a Windows firewall or security-software prompt, and what that prompt says to a non-technical user, is unknown.
- **The real Discord service.** The bot is tested against a mock. The claim that direct messages, mentions and the `/ask` command need no privileged switch in Discord's developer portal is being verified against Discord's documentation and has not been exercised against Discord itself.
- **Sixty seconds on real hardware.** A local model that has to load from disk can take longer than the whole budget before its first word. The target as tested covers the app's own overhead only.
- **The speed bands.** 20 and 5 tokens per second are starting values.
- **Hardware details.** The app can usually read the graphics card's vendor but not its model or memory, so hardware advice in this slice is limited to total memory and processor.
- **The importer.** Section 10 is built (phase 2), against folders written by hand. The folder layouts come from a reading of Hermes's README, not from importing a real Hermes or OpenClaw home, and the look under WSL ran against a stand-in for the file system.
- **Real users.** No non-technical owner has gone through this flow. The click and time targets are proxies for "did not feel like a gauntlet", which only the design-partner stage can test.

## 14. Open questions

- **One-click local model download.** (Partly answered on 2026-12-24: with Ollama installed, the app has Ollama download a model; see section 3.4 and `ARCHITECTURE.md` section 24. Installing Ollama is still the owner's own step.) A user with no model server and no online account still hits a wall. A managed download ("Get a model for this PC", with progress) would remove it. That is requirement S1 (phase 2), and it depends on hardware detection good enough to choose a model that will actually run. Should a minimal version be pulled forward? (Since phase 2 the app can start and watch a `llama-server` the owner supplies; the download itself is switched off, because its catalogue is empty and nothing is pinned by hash. The wall is still there.)
- **A hosted starter allowance.** A small amount of free hosted use would let anyone get a first reply with no setup at all. It conflicts with "no model resale" and "no account", costs money per install, and is a Pro decision, not an onboarding one.
- **Cost guidance on the online path.** The plan says the app "explains what that costs". Prices change and none is researched here, so the guide currently says only that an account and key are needed. What can be said truthfully and kept current?
- **Hardware advice.** The design research says a mainstream Windows laptop cannot run an agent model well. When should the guide recommend an online provider over a local model it found, and how firmly?
- **Scan beyond one network.** The scan covers the networks this PC is directly on, a block of 254 addresses each. Offices with larger or routed networks need "add an address" in Advanced; is that enough?
- **A shared waivebot Discord bot.** A bot run through the Pro relay would remove the developer-portal step. It means Discord messages pass through a waivebot service, which the privacy pillar has to allow first.
- **Reading whole channels.** Answering every message in a channel (not only mentions) needs a privileged switch in Discord's portal. It is designed as a later option with instructions; whether to offer it at all is open. (Decided and built since: "every message in the channels you ticked" is a setting per platform, off by default, and the page lists the steps for the switch in Discord's portal. Never tried against Discord.)
- **Measuring the targets in the field.** There is no telemetry by default (D11), so time-to-first-reply outside tests is known only from design partners who agree to share it.
- **Goal cards before their phase.** Showing unbuilt goals as "later" would advertise the roadmap but breaks the rule against dead ends. The current answer is no.
