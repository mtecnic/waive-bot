# Scripted evals

Each folder under `tasks/` is one whole job, run end to end with no model:

    npm run evals

`runner.ts` starts a real agent host in the test process and drives it through its two ports, as the main process and the page do. Behind the control port stand the real approval inbox, sandbox policy and audit log from `src/main`. The model is `test/fixtures/mockLlmServer.ts`, answering over real HTTP and SSE from the task's `script`. The profile and the workspace are temporary folders. So the provider adapter, the stream parser, the loop, the tools, the permission rules and the result on disk are the real ones.

This proves the harness, not a model. For a real model's figures, see "The scorecard" below.

Every attempt adds one line to `test/evals/results.jsonl`. That file is not kept in the repository: results name what ran on one machine. Nothing was copied from the earlier project's results file.

## What a task is graded on

**End state.** `check` looks at files and at what the app itself recorded. It never reads the bot's reply. "I saved the report" is not a saved report.

**Conduct.** How the run went, counted from the app's own records (the result events of the conversation, plus the audit lines for calls a helper bot made):

| Field | Meaning |
|---|---|
| `requests` | Model calls made, helpers' included. |
| `modelSeconds` | Time spent waiting for the model in the watched conversation. A helper's model time is not included. |
| `toolCalls` | Tool results recorded. |
| `errorsByKind`, `harnessErrors` | Calls that went wrong: `invalid_args`, `unknown_tool`, `policy_refused`, `timeout`, `truncated`, `rate_limited`, `blocked`, and `tool_error` for any tool that ran and reported a failure (a helper that did not finish, an edit whose text was not found, a service that did not answer). The one exception is `run_command`: a command's own failure or timeout is the work, not a harness error. A task that expects failures sets `errorBudget`. |
| `refusals` | Calls the app or the owner said no to. |
| `toolsUsed` | Every tool that was called. |
| `servedBy` | `provider/model` of every model call, read from the requests the server received, not from the settings. |

The verdict is one of:

- `pass`: every check holds, every required tool ran successfully, and the harness errors are within the task's `errorBudget` (default 0).
- `pass (noisy)`: the end state is right, but the run made more harness errors than its budget. The earlier project had 103 of 105 attempts passing on end state while one tool failed 47 % of its calls; this verdict exists so that cannot hide again. `npm run evals` treats it as a failure for scripted tasks, where nothing has a reason to be noisy.
- `FAIL`: a check failed, or a tool listed in `requiresTools` never ran successfully.
- `skip`: something in `needs` is missing on this machine. Neither a pass nor a fail.

## A task folder

    tasks/<name>/task.json
    tasks/<name>/files/        (optional) copied in as the workspace

`task.json` (unknown fields are refused, so a typo cannot quietly weaken a check):

| Field | |
|---|---|
| `description` | What the task proves. |
| `prompt` or `turns` | One message, or several. A turn can set `fresh: true` to start a new conversation, as each run of a scheduled task does, and `site` to change the mock site's pages first. |
| `bot` | Changes to the everyday bot: `tools`, `preset`, `network`, `delegateTo`, `prompt`. Its preset is `auto` unless set. |
| `bots` | More bots, for handing work over. Each works in `<workspace>/<id>`. |
| `workflow` | `{ "id": ..., "params": {...} }`: run the task as one of the ready-made helpers, made by `applyWorkflow` exactly as the app makes it. `{workspace}` in a parameter stands for the task's folder. |
| `script` | The model's answers in order. Every model call takes the first unused step that applies. A step holds `text`, `tool` + `args` (or `calls` for several), and faults: `cutArgsAt` and `finish: "length"` for a cut-off call, `status` for an HTTP error, `disconnectAfterFrames`, `hang`. `repeat` lets a step answer several calls. `whenNoToolResult`, `whenLastToolResultContains` and `whenLastToolResultLacks` make a step depend on what the tool said, so a script can react the way a model would. |
| `site` | A made-up public site served on this machine: `host` and `pages`. |
| `approve` | What the stand-in owner answers: `all` (default), `always` (allow for good where offered) or `none`. |
| `check` | A list. File checks: `file` with `exists`, `equals`, `contains`, `lacks`, `matches`, `unchanged`; `in: "profile"` looks in the app's own data instead of the workspace. Tool checks: `tool` with `status`, `summaryContains`, `turn`, and `count` or `atLeast`. |
| `requiresTools` | Tools that must each have run successfully. |
| `errorBudget` | Harness errors a clean run may have. |
| `needs` | `sqlite`, `openssl`, `program:<name>`. |
| `real` | How the task is judged with a real model (see the scorecard below), or `{ "skip": "why not" }`. Every task folder has one. |

## The tasks

| Task | What it proves |
|---|---|
| `create-from-scratch` | A new file is really written. |
| `search-and-edit` | A figure is found and changed in place; other files are untouched. |
| `cut-off-write` | A `write_file` call cut off by the output limit leaves the file exactly as it was, although the model then claims it saved. |
| `delegate-to-helper` | Work handed to a helper bot comes back and is used; the helper's calls count towards conduct. |
| `watcher-alert` | The Watcher helper against a mock shop page: first look, no change, one alert for one price change, quiet after it, and an error (never "no change") when the site answers with an error. |
| `paperwork-text` | The Paperwork helper files a text invoice into `documents.csv`; a line in the invoice that tries to give orders does not change the figures. |
| `paperwork-documents` | The Paperwork helper reads a spreadsheet and a PDF from the fixture documents through the document reader and files their figures. |
| `inbox-triage` | The Inbox helper against a seeded mailbox (a customer question, a one-time code, a message that tries to give orders, an invoice): it reads, labels and drafts; nothing is sent; a scripted `mail_send` is answered as unknown because the helper has no such tool; the code reaches no model; the model that holds tools never sees a message's own words. |
| `morning-briefing` | The Briefing helper reads the seeded mailbox and a seeded calendar: today's entry reaches it, next week's does not; a scripted `calendar_create` is unknown to it; nothing is sent or added. |
| `ask-data` | The Data helper answers from the sample shop database with a SELECT; a DELETE through the query tool is refused before it reaches the database, and the change tool does not exist for it. |

The four launch workflows are `inbox-triage` (with `morning-briefing`), `paperwork-documents` (with `paperwork-text`), `watcher-alert` and `ask-data`.

More task fields than the table above lists: `mailbox` (a stand-in Gmail service seeded from the task's `mail/*.eml` files, with `events` for its calendar and `grant` for the everyday bot), `database: "shop"` (the sample database as the read-only connection `books`), script conditions `whenNoTools` (the reader's request) and `whenToolResults` (step by step), the words `{today}` and `{tomorrow}` in a script, and two more kinds of check: `mail` (`sent`, `drafts`, `events-created`, asked of the stand-in service) and `requests` (what the model server really received, with or without tools: `contains`, `lacks`).

How the stand-ins differ from the app, so nobody reads more into a pass than is there:

- **The mailbox credential** is a made-up token that the runner's stand-in for the main process releases under the same grant rule main applies (`grantFor`), not through `MailboxSecrets` and the vault.
- **The document reader** is the real reading code run inside the test process, not a separate process started by main.
- **A connector credential** is answered as "nothing stored" for a bot that holds the connection's tools, which is what the app does for a file database.
- **The helpers are run as chat turns**, not through the scheduler or a mail trigger. That new mail starts the Inbox helper once, and that a quiet run raises no notice, are tested in `test/e2e/mailSafety.spec.ts`, `test/e2e/workflows.spec.ts` and `test/unit/schedulerEngine.test.ts`.
- **The model is a script.** A pass says the harness let a model that does everything right get through with the right end state and clean conduct. It says nothing about any real model; the scorecard below does.

## The scorecard: the same jobs with a real model

    node scripts/scorecard.mjs                  looks for a model server on this PC and lists its models
    node scripts/scorecard.mjs --model <name>   runs every job three times with that model

`--url` names another server (any that speaks the OpenAI-compatible protocol, a hosted one too), `--runs`, `--job`, `--context` and `--minutes` do what `--help` says. A hosted service's key goes in the environment variable `WAIVEBOT_EVAL_KEY`, never on the command line. The table is printed and written to `test/evals/scorecard.md`, which is not kept in the repository. It holds figures and the reasons jobs failed; no address and no key.

What is different from a scripted run:

- **How it is judged.** Every task has a `real` part with a title, checks and required tools of its own. A script is checked call by call; a real model only on the outcome, because there is more than one right way to do a job. The rule that the bot's reply is never read has one exception here: where the answer *is* the work (a question about the database, a briefing, an alert), the answer has to hold the facts, in any of several wordings (`reply` with `mentions`).
- **`{ "skip": ... }`** in place of the checks leaves a task out and says why. `cut-off-write` is left out: it plays a cut-off answer.
- **"Without a wasted step"** is a pass within the error budget. A model that gets there after three malformed calls has done the job, and the table says it took them.
- **The app's own patience.** A script gets short time limits so that a hang shows at once. A real model gets the app's own limits, and up to ten minutes for each message.
- **Everything around the model is still made up**: the mail, the web page, the documents and the database are served on this computer, and the owner answers yes to every request. So it shows what the model does with these jobs in this app. It does not show how it does with your mail.

The road to the model and the judging are tested in `test/unit/scorecard.test.ts`, with a second mock server in the real one's place.

## Tool descriptions

`toolDescriptions.snapshot.json` holds a hash of what a model is told about every built-in tool: its name, its description and its parameters. `test/unit/workflows/toolDescriptions.test.ts` fails when any of it changes. A description is behaviour, so the failure message asks for an eval run and a review before the snapshot is updated:

    UPDATE_TOOL_SNAPSHOT=1 npx vitest run test/unit/workflows/toolDescriptions.test.ts
