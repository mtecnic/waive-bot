# The documents

Start with the [README](../README.md): it says what the app is, how to start it, and what has and has not been proven. The files here go deeper.

| If you want to know | Read |
|---|---|
| How to get from a fresh install to a first working bot | [ONBOARDING.md](ONBOARDING.md) |
| How to connect Gmail, Google Sheets, Microsoft 365 or QuickBooks (you register your own app with them) | [OAUTH_SETUP.md](OAUTH_SETUP.md) |
| What protects your data, what a bot can and cannot do without asking, and the known weaknesses | [../SECURITY.md](../SECURITY.md) |
| How the app is put together: its processes, where things are stored, how mail, models and data connections work, and every known limit (section 3.1) | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Every requirement by its ID, whether it is done, and what was not verified | [REQUIREMENTS.md](REQUIREMENTS.md) |
| The behaviours the app set out to have, each with its status and the test that shows it | [PORTING.md](PORTING.md) |
| Which packages the app loads, and why there are so few | [DEPENDENCIES.md](DEPENDENCIES.md) |
| Who the app is for, what it set out to be, and the phases it was built in, each with a dated note of what was really built | [PLAN.md](PLAN.md) |
| What version 0.1.0 holds, one sentence per feature, and what is not in it | [../CHANGELOG.md](../CHANGELOG.md) |
| How to build from source, run the tests and send a change | [../CONTRIBUTING.md](../CONTRIBUTING.md) |

The pictures under [screenshots/](screenshots/) are made by a test (`test/e2e/screenshots.spec.ts`) from the running app, not drawn by hand. They show made-up shops and people, reserved example addresses and a scripted stand-in for the model.
