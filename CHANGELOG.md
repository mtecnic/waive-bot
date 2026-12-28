# Changelog

What each version of waivebot holds, written for the person who uses it. The shape follows "Keep a Changelog" and the version numbers follow semantic versioning.

## 0.1.0 (unreleased)

The first version. Nothing has been released yet: there is no signed installer and no download other than the unsigned one each CI run builds.

Every line below is built. What kind of test stands behind it, and on which machine, is in the README under [What was proven, and where](README.md#what-was-proven-and-where). In short: mail providers, sign-in services, messaging platforms, web sites and every model answer were stand-ins; only the database engines were real servers; and nobody among the developers has run the app on a Windows desktop.

### Bots and chat

- Named bots, each with its own instructions, model, tools, folder and saved logins.
- Five ready-made helpers: handle my inbox, morning briefing, sort invoices and documents, watch a site or price, ask my own data.
- A first-run guide in the chat that looks for a model on this PC, checks it and offers six goals to start from.
- With Ollama installed and no model in it, the guide lists the models that fit this PC and has Ollama download the one you choose, with progress and a Stop button; Settings has the same list under "Download another model". Nothing is downloaded until you press the button.
- A chat in which every tool call is a card with one plain line, and a long task shows its to-do list.
- A task can be stopped, added to while it runs, or asked to show a plan first.
- A bot's file changes are kept, so one click undoes them, and a file opens beside the chat with its earlier versions.
- A bot can read web pages and search the web once you give it internet access and add a search service.
- Each bot has a hidden browser window of its own that you can show and watch.
- Memory is plain Markdown files: a bot suggests what to remember, and you accept, reword or decline.
- With a model you pick on the Memory page, a search in memory also finds lines that mean the same in other words. It is off until you pick one, and the page asks before memory is sent to a service elsewhere.
- A Team page shows who is working, waiting or resting, with a side chat for each task.
- A bot can hand a task to another bot, and two to six bots can share one group chat.
- When such a task comes back while you are elsewhere, the bot carries on with what you asked for, at most five times until you write again and only on the model you were using; one switch in Settings turns this off.
- A lead bot splits a goal into tasks, hands them to helpers or to copies of itself, and writes the final answer.
- Conversations are kept and reopen after a restart.
- Workflows run a list of steps with limits on turns, tokens, cost and time.
- A bot set to "review its changes first" works in a separate Git working copy, and you accept or reject each file.
- Replies can be read aloud by a voice of your own computer, on request or each time one is finished; nothing leaves the computer for that, and it is off until you switch voice on.
- Hold a button to talk instead of typing, once you supply a speech service.
- Handing a task to your own Claude Code, Codex CLI or GitHub Copilot CLI is off until you supply the program.
- A Hermes or OpenClaw folder can be brought across after a preview that names every file.

### Approvals and trust

- By default anything that changes something waits for your yes, with its complete content shown first.
- A request is answered inside the conversation it belongs to, in a bar at the bottom of every other page, or on the Approvals page.
- The answers are allow once, allow for this task, always allow and don't allow; a request shows only those that suit it.
- Each bot has one of five levels that say how much it does without asking: Read only, Ask for everything, Auto inside its folder, Trusted and Full auto.
- A level can also be chosen for one conversation, and Trusted and Full auto ask once whether you mean it.
- On Windows a bot at Full auto runs Python and Node scripts, and deletes by command, without asking: in its own folder only, inside the protective container, and while its commands have no internet. What the app recognises as an install or a download, and Git, go on asking. What is deleted this way does not go to Recently deleted.
- What a bot does while nobody is there is never answered by an "Allow for this task" and never runs at a looser level chosen in the chat.
- After three allows in a row for the same narrow kind of mail, the next request offers to stop asking for exactly that.
- The same is offered for one kind of Git command in one folder on Windows, while you are at the app.
- In a scheduled task a bot set up after reading things other people wrote, and after you put a file or a picture into the chat, a message such a rule covers asks all the same (except at Full auto).
- Two switches, both off, go further for Git on Windows: sending one named branch to one address can be learned too, by your own click only, and what was learned can go on while you are away. Read the warning beside the first one: a bot that was tricked could overwrite or delete that branch unless the server protects it.
- One "Don't allow" ends such a learned rule, a rule not used for 60 days ends by itself, and every rule is listed with "Take back".
- Some things ask at every level: deleting a bot's whole folder, a command with a warning sign, a command no container holds, and a file from outside handed to a bot.
- Nothing a model, a mail, a web page or a chat message says can approve anything.
- With the focus on a request, Enter allows it once and Esc does not allow it.

### Mail

- A mailbox connects by IMAP and SMTP with a password, or as Gmail or Microsoft 365 by sign-in with an app registration of your own.
- The server settings of the common providers are filled in from the address, and for any other address they can be looked up from its own domain.
- A bot you allow can search, read summaries, label and write drafts.
- Sending shows the whole message and asks, unless a sending rule you wrote or a learned rule of yours covers it.
- One-time codes, password resets and security alerts are kept from every bot and every model.
- Each message is read by a step that has no tools and passes on a summary.
- Attachments are read in a separate limited process: PDF, Word, Excel, PowerPoint, the Office formats from before 2007, CSV and text.
- A file can be looked at in a safe preview before it is sent to a bot.
- A bot can write Excel files with headings, dates, amounts and totals, and never replaces a workbook that another program saved.
- A message may carry up to 25 MB of attachments.
- Through the same Google or Microsoft sign-in a bot can read your calendar and add, move, change or cancel an entry.
- A mailbox connected with a password can have a calendar and contacts too (iCloud, Fastmail, Nextcloud and others that speak CalDAV and CardDAV): you enter the address, check it, and choose which calendars and address books bots may be allowed to use. Nobody can be invited through these calendars, and an entry that repeats is not changed. The question names the calendar an entry goes into, and an "Always" is for that one. Never tried against a real provider.
- A bot you allow can look somebody up in those contacts by name, organisation, email or phone. It cannot change them.
- Entries of any calendar, Google and Microsoft included, count as something other people wrote. A bot at Full auto that reads and writes a calendar is therefore held back by the rule on risky combinations until you tick its page.
- On Windows a mail server is also trusted through the certificate authorities in the computer's own store.

### Your data

- A smart home that runs on Home Assistant is connected with its address and a token: bots look up devices, sensors and what happened when, and may work lights, music, plugs, heating and scenes if you allow it. Locks, doors, garages, blinds, alarms and scripts ask every single time, at every level, wait five minutes at most for the answer, and only work from a chat with you, not from a goal, a workflow or a scheduled task.
- Shopify is connected with the client ID and secret of a small app you make there: bots look up orders, products, stock and customers, and may ask to write an order's note, tag an order, set a price or adjust the stock if you allow it. Shopify gives the orders of the last 60 days.
- WooCommerce and Stripe are connected with an address and a key: bots look up orders, stock, customers, payments and payouts, and in WooCommerce may ask to change an order's state, a stock figure or a price if you allow it.
- Spreadsheets in Google Sheets are added one by one by their link, after a sign-in with Google: bots read and search those and no others, and may ask to add rows or change cells if you allow it. You see the exact rows, or the old and the new value of each cell, first. For one spreadsheet at a time you can choose that bots add rows without asking, up to 200 a day.
- QuickBooks Online is connected for reading only, with the keys of a small app you make at Intuit: bots find and open customers, invoices, bills and accounts and read four reports. You begin with Intuit's free test company. You finish the sign-in by pasting the address of the page you land on.
- Any other web service is connected from its OpenAPI description or a form, and can reach only the addresses listed for it.
- SQLite, PostgreSQL, MySQL, MariaDB and SQL Server databases are read-only unless you switch changes on.
- A database on an office server can be reached through an SSH server, with the host key pinned.
- A database whose certificate cannot be checked can be trusted by its fingerprint.
- A bot can list and query CSV files in a folder you share and add a row; Excel files are read-only.
- A signed call from another program on this PC can start a task; the listener is off by default.
- Each bot sees only the connections you ticked for it.

### Scheduled and background work

- A task runs at set times with a bot of your choice, and its history shows each run.
- New mail that matches sender, recipient, subject, label or "has attachment" starts a task; the bot gets a summary, never the message.
- With "Only from these people" on, a mail from a listed sender is the job itself, accepted only when your mail service confirms the sender.
- A new file in a watched folder can start a task.
- With the window closed the app stays in the notification area; this is on by default on Windows.
- "Pause all bots" stops every bot at its next step and is kept across a restart.
- A scheduled time that passed while the app or the computer was off is made up once, late, unless you switched that off.
- Reminders, set in a chat ("remind me at 5 to call Ada") or on the Scheduled tasks page: the app shows the words at that time, with no model needed, and can also send them to your own direct messages on Discord, on Telegram or on both (each off by default).
- For each task you can choose to have its result sent to your own direct messages on Discord, on Telegram or on both as well; it is off by default, a bot cannot switch it on, and it goes to nobody but the account you marked as yours.
- A result that finished while Discord or Telegram could not be reached is sent there when the connection is back, once, unless it is more than a day old.
- Notifications say that something waits or finished, in fixed words and counts only, and each kind can be switched off.
- "Start with Windows" and "Keep this computer awake while a bot is working" exist and are off by default.
- On Windows a sleeping computer can be woken for a task or reminder: tick "If this computer is asleep, wake it for this" on its form. The form says so when the power plan does not allow it.

### Messaging

- A bot can be put in Discord, Telegram or Slack in a few steps, with the token tested at once.
- Unknown people are denied by default: a first direct message gets a short code and waits for your approval in the app.
- On a platform a bot gives words only, unless you switch tools on for that platform and tick them per person.
- Per platform you set what the bot knows, when it answers, how conversations are kept and how it talks.
- Approval requests from all your bots can be sent to your own direct messages on Discord, on Telegram or on both, with buttons that answer for your account only; each is off by default, and the first answer counts.
- In a private conversation with the lead bot, "goal: ..." starts a goal and "progress" says how it is going.

### Models

- Models on your own computer: Ollama, LM Studio, llama.cpp `llama-server`, vLLM and any OpenAI-compatible server.
- Hosted models: OpenAI, Anthropic, Google Gemini, xAI and OpenRouter, and as advanced choices OpenAI's Responses API and AWS Bedrock.
- Each bot has its own model, and four roles (main, planner, fast and vision) can each have one.
- A health check sends a real test message and reports reachability, speed, context size and tool use, with a fix where one exists. For a model on your own computer or network it reads the context size again once the model has answered, so a model that was not loaded before is judged too.
- For a small local model the app uses shorter instructions, at most twelve tools and one tool call at a time.
- The app can start, watch and stop a `llama-server` program and a model file you already have.
- A busy server is retried, a second key or a backup model can take over, and a model that stops answering is timed out.
- "Look on my network" asks private addresses around this PC for a model server, and only when you choose it.

### New versions

- The app can tell you when a newer version is out. It is off until you switch it on, asks github.com once a day, and never installs anything by itself.

### Safety

- Keys and logins are encrypted by the operating system, tied to the address they were saved for, and never shown to the page or the model.
- For most of them the app's main process puts the real value on the request as it leaves, and a bot holds only a stand-in.
- Ceilings for tokens and cost, per task and per day, are held by the app; the model is never told them.
- Every action a bot takes and every answer you give is a line in a hash-chained activity log that you can check in the app.
- A bot that reads text from strangers, sees private data and has an unasked way out is held back until you allow that combination.
- A command that names saved keys or the app's own data is refused without asking.
- On Linux a bot's commands run inside namespaces where the system allows it.
- A skill is checked and shown to you before a bot may use it.
- What an add-on (MCP) server says about its tools, and what its tools return, is treated as untrusted data.
- A plugin package states its permissions, and its signature is checked at install.
- A record of what each task did holds names, counts and times only, and is kept for 14 days.
- Settings lists every place your settings can make the app connect to; there is no telemetry.

### Windows

- Each command a bot runs is started inside an AppContainer with a job object, by a helper program of the app's own.
- The container is used only after the app tried it for real at start-up and every check passed.
- Where a check fails or the helper is missing, every command asks first and scheduled tasks cannot run commands.
- Git runs outside the container, on your approval of each command or by a learned rule while you are at the app, and never unattended.
- An unsigned installer for x64 and arm64, with the app's own icon, is built by CI on every pull request.
- The installed app has no developer tools and no Reload.
- Starting the app a second time brings up the one that is already running.

### Look

- Every page takes its colours, sizes and distances from one list.
- A light and a dark scheme follow the setting of your system.
- Simple mode, the default, hides technical detail and some pages.
- Keyboard focus is always visible, and motion is switched off for people who ask their system for less.
- The app's stylesheets fetch nothing: no font, no other stylesheet and no picture.

### Finding out how good a model is

- One command runs the project's test jobs with your own model, several times each, and prints how many were really done, how long they took and how many tokens they used.

### Not in this version

Taken from the README, which gives the reason for each under [What is not built, and what is not proven](README.md#what-is-not-built-and-what-is-not-proven).

- A signed installer, and auto-update.
- A Windows service: nothing runs while the app is not running or before you sign in to Windows.
- Installing a model app such as Ollama for you, or downloading a model runner.
- Text recognition (OCR) on this computer.
- Desktop control, and driving your own signed-in browser.
- A hosted relay for approvals and messages on a phone.
- Docker, WSL2 or SSH as a place to run commands.
- Answering a request from Slack; only Discord and Telegram have the buttons.
- WhatsApp, Teams, Signal, and email as a chat channel.
- In Google Sheets: deleting, clearing, formatting, sharing, formulas, and picking a spreadsheet from your Google Drive.
- In QuickBooks: creating or changing anything.
- Ready-made connections for other accounting tools, and an add-on catalogue.
- Windows sign-in and Microsoft Entra ID sign-in for SQL Server.
- A list of allowed sites for a bot's commands: inside a container a command has the whole internet or none.
- The newest MCP revisions, and MCP resources and prompts.
- A spending limit for outside services other than model use.
- A switch for light or dark in the app.
