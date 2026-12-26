# Setting up sign-in for Gmail, Google Sheets, Microsoft 365 and QuickBooks

Waivebot does not ship with an app registration of its own. To connect a Gmail or Microsoft 365 mailbox, the owner registers an app with Google or Microsoft once and enters its client id in the app (Mail, "Connect a mailbox"). A mailbox at any other provider needs none of this: it is connected with its server details and an app password. The Google Sheets connection (Your data, "Add a connection") uses the same Google registration as Gmail; there is no second client id to enter. A QuickBooks connection has a registration of its own, with Intuit: section 13.

**Read this first: nothing on this page has been run against Google, Microsoft or Intuit.** The sign-in, the two mail connections, the two calendars, the Google Sheets connection and the QuickBooks connection were built from the providers' published documentation and are tested against stand-in servers that run on the developer's machine (`test/fixtures/mockOAuth.ts`, `mockGoogle.ts`, `mockGraph.ts`, `mockSheets.ts`, `mockQuickbooks.ts`). The console steps below describe the providers' pages as documented; their wording changes often. Section 7 lists exactly what is and is not verified.

Registration is a long-lead item. For personal use ("testing" mode at Google, your own tenant at Microsoft) it takes about ten minutes. Offering the app to other people is different: Google's verification for the mail permissions and Microsoft's publisher verification can each take weeks.

## 1. How sign-in works, and what a registration must allow

- The app is a **public client**. It uses the authorization-code flow with **PKCE (S256)** in the **system browser**; the sign-in page is never shown inside the app and the app never sees the account password.
- The answer comes back to `http://127.0.0.1:<port>/oauth/callback`. The port is picked by the system for that one sign-in; the listener serves that one path, answers one callback and closes. It also closes after five minutes or when Cancel is pressed.
- Each sign-in carries a `state` value of 32 random bytes kept in the main process: single use, ten-minute life, tied to the provider and the port. A replayed, foreign or expired value ends the sign-in.
- The code is exchanged from the main process, to the provider's token address only, without following redirects.
- A mailbox is added only when the provider vouches for the address (section 5).
- Only one sign-in runs at a time. A sign-in that is cancelled, denied, timed out or fails leaves nothing in settings and nothing in secure storage.

So a registration must be of the "desktop" or "public client" kind and must allow a loopback redirect.

## 2. Google (Gmail, Google Calendar and Google Sheets)

1. Open the Google Cloud console (`https://console.cloud.google.com`) and create a project.
2. Under "APIs & Services", "Library", enable the **Gmail API**. Enable the **Google Calendar API** too if the calendar will be used, and the **Google Sheets API** if bots are to use spreadsheets. For spreadsheets alone the Gmail API is not needed.
3. Under "OAuth consent screen" (Google now also calls this "Google Auth Platform"), choose the user type:
   - **Internal** (Google Workspace only): everyone in your organisation can sign in; no review.
   - **External**: leave the app in **Testing** and add each address that will sign in as a **test user**. In Testing mode Google ends the sign-in after **seven days**, and the mailbox then shows "sign in again" (a Google Sheets connection says "Not signed in"). To avoid that the app has to be published, which for the mail permissions means Google's verification (and for the restricted ones a security assessment).
4. Add the permissions (scopes) from the table in section 4 that match the features you will switch on.
5. Under "Credentials", "Create credentials", choose **OAuth client ID**, application type **Desktop app**. No redirect address needs to be entered: Google allows any `http://127.0.0.1:<port>` address for this client type.
6. Copy the **client ID** and the **client secret** into the app.

About the client secret: Google issues one even to desktop apps and its token address refuses a request without it, while Google's own documentation says it is not treated as confidential for this client type. The app keeps it in secure storage (vault entry `oauthclient:google`), never in the settings file, sends it only to Google's token address, and has no way to show it again.

## 3. Microsoft (Microsoft 365, Outlook.com, calendar)

1. Open the Microsoft Entra admin centre (`https://entra.microsoft.com`), "App registrations", "New registration".
2. Choose the supported account types. This decides the "directory (tenant)" value in the app:
   - any organisation and personal Microsoft accounts: leave the field empty (`common`);
   - one organisation only: enter that directory's id or domain.
3. Under "Authentication", add the platform **Mobile and desktop applications**, and set **Allow public client flows** to Yes.
4. Add the redirect address **`http://127.0.0.1/oauth/callback`**. Microsoft ignores the port of a loopback address, so no port is entered. Microsoft's documentation says its form may refuse an `http://127.0.0.1` address; in that case open the **Manifest** tab and add it to `replyUrlsWithType` with type `InstalledClient`. This step is the least certain on this page: it follows Microsoft's documentation and has not been tried.
5. Under "API permissions", add the delegated Microsoft Graph permissions from section 4. None of them needs admin consent by Microsoft's defaults, but an organisation can require it for every app; then an administrator has to approve.
6. Copy the **Application (client) ID** into the app. There is no client secret: do not create one.

Publisher verification is only needed when people outside your own organisation should be able to consent.

## 4. Which permissions are asked for

The app asks for the least that the switched-on features need. A mailbox is connected for reading; each further feature is switched on per mailbox and **always through a new sign-in page**, so the list never grows without the owner seeing the provider's own consent screen. Switching a feature off takes effect in the app at once; the sign-in itself keeps the wider permission until the mailbox is disconnected or the app is removed on the account page.

| Feature | Google | Microsoft Graph |
|---|---|---|
| Always (sign-in) | `openid`, `email` | `openid`, `email`, `offline_access`, `User.Read` |
| Read (always on) | `gmail.readonly` | `Mail.Read` |
| Tidy up (labels, read state, moves, drafts saved in the mailbox) | `gmail.modify` (replaces `gmail.readonly`) | `Mail.ReadWrite` (replaces `Mail.Read`) |
| Send | `gmail.send` | `Mail.Send` |
| Calendar | `calendar.events` | `Calendars.ReadWrite` |

Google scopes are prefixed `https://www.googleapis.com/auth/`. Google is also asked for `access_type=offline` and `prompt=consent`, without which it gives no lasting sign-in.

Three things the providers decide, not the app:

- **Google has no permission for tidying up that excludes sending: `gmail.modify` also allows sending.** What prevents a message from being sent is the app's own gate: nothing is sent without the owner's approval or a sending rule the owner made. The mailbox screen says this next to the switch.
- Saving a draft in the provider's Drafts folder needs the "tidy up" permission on both providers. Without it drafts stay inside the app.
- Neither provider has a calendar permission for "add but never change". The calendar feature therefore holds one read-and-write permission; whether a bot may only look or also add is decided per bot in the app. The app itself only lists entries and adds new ones, each with approval. Changing and cancelling entries are not built.

If a permission is unticked on Google's consent page, the mailbox is not connected at all (and the sign-in just made is withdrawn) rather than left half working.

### Google Sheets

The Google Sheets connection has a sign-in of its own, made with the same registration. It asks for exactly one permission and not for `openid` or `email`:

| "Let bots ask for changes" | Permission | What Google says it allows |
|---|---|---|
| Off (the default) | `spreadsheets.readonly` | See all your Google Sheets spreadsheets |
| On | `spreadsheets` | See, edit, create, and delete all your Google Sheets spreadsheets |

- **Google has no permission here for single spreadsheets.** Both cover every spreadsheet of the account. That only the ones in your list are used, and that nothing is ever deleted, is enforced by the app and not by Google (`SECURITY.md`, "Google Sheets"). If that is not enough for you, sign in with a Google account that can open only the spreadsheets meant for bots.
- Ticking or unticking the box ends the use of the sign-in there is, reading included, until you have signed in again. A sign-in for reading is never widened, and one that may change things is not kept for reading only: it is deleted from this computer as soon as the box is saved, so ticking it again needs a new sign-in.
- Because neither permission says whose account it is, the app cannot tell one Google account from another here. What you ticked under "Bots may add rows here without asking" therefore ends with every new sign-in, also to the same account. In Testing mode that is at least once a week.
- Google Drive is never asked for. That is why a spreadsheet is added by its link and not picked from a list.
- A sign-in that comes back without the permission, or without a lasting token, is not kept.
- Add the permission you use on the consent screen (section 2, step 4). Which review Google asks for before an app with one of these permissions may be published was not looked up: read that at Google before you publish one.

## 5. Whose address it is

- **Google:** the address is taken from Google's userinfo answer and accepted only when `email_verified` is exactly `true`. Anyone can open a Google account on an address they do not control; an unverified one is refused and the sign-in is withdrawn.
- **Microsoft:** the address is `mail`, or else `userPrincipalName`, from Graph `/me`. **Microsoft gives no separate "verified" flag.** The value is the directory's own record of the account, which is the best statement available; a guest account's rewritten sign-in name (containing `#`) is refused.
- Signing an existing mailbox in again with a different account changes nothing and withdraws that sign-in.

## 6. What is stored where, and removing access

| What | Where |
|---|---|
| Client id, tenant | Settings file (`integrations.oauth`). A client id is public by design. |
| Google client secret | Secure storage, `oauthclient:google`. Write-only from the page. |
| Refresh token, last access token, expiry, granted permissions | Secure storage, `mailbox:<id>`, bound to the mailbox's id, provider and address (for a password mailbox: also its user name, servers, ports and any certificate exception), so an entry saved for one account is never released for another. Never leaves the main process. |
| Google Sheets: refresh token, last access token, expiry, granted permission, the client id it was made with | Secure storage, one entry per connection (not per bot), bound to the connection and to whether changes are allowed. Neither token leaves the main process: the agent host gets a stand-in, and the main process puts the token on each request it has checked. |
| Access token in use (mail and calendar) | Handed to the agent host for one request at a time, and to a bot's work only when that bot was granted that use of that mailbox. Refreshed when under a minute remains. |
| PKCE verifier, `state` | Memory of the main process, for the length of one sign-in. |

Every save, release, refusal and removal is written to the activity log by name only.

Disconnecting a mailbox in the app deletes the saved sign-in from this computer, and optionally the downloaded mail.

- **Google:** the app also calls Google's revoke address, which ends the sign-in at Google.
- **Microsoft:** Microsoft offers an app no way to revoke its own sign-in, so the deletion is local only. To end it at Microsoft, remove the app at `https://account.microsoft.com` (Privacy, "Apps and services") for a personal account, or in "My Apps" / by an administrator for a work account.

**Google Sheets.** "Sign out", deleting the connection and switching changes on or off make the app forget the sign-in on this computer, and what a bot is using at that moment stops working at once. The app does **not** ask Google to end it: the same registration may hold the sign-in of your mailbox, and whether ending one also ends the other could not be tried. To end it at Google, take the app's access back in your Google account. The other way round is possible too: disconnecting a Gmail mailbox calls Google's revoke address, and if Google then ends everything given to this registration, the Google Sheets connection asks for a new sign-in.

When a provider ends the sign-in itself (password change, access removed, Google's seven-day limit in Testing mode), the next refresh is answered `invalid_grant` and the mailbox shows "sign in again". A network fault during a refresh does not do that; it is tried again.

## 7. What has and has not been tested

Tested, against stand-in servers on loopback only (`test/unit/oauth`, `test/unit/mailRest`, `test/unit/calendar`):

- the authorize request (PKCE S256 challenge, loopback redirect, state, offline access), the code exchange with the matching verifier, single-use state and codes, denial, cancel, timeout, "busy";
- the verified-address rule, permission widening by a new consent, a consent with a permission unticked;
- token refresh, rotation of refresh tokens, `invalid_grant`, single-flight refresh, Google revoke;
- each Gmail and Graph mail operation the app uses, each calendar operation, and the mapping of 401, 403, 404/410, 429 and 5xx answers;
- since stage 5, sending a large message in pieces (a Graph upload session per file, Gmail's resumable upload), with a piece that fails picked up again (`test/unit/mailRest/graphLarge.test.ts`, `gmailLarge.test.ts`).

- Google Sheets (`test/unit/connectors/googleSheetsSignIn.test.ts`): which permission is asked for with changes off and on, a permission left unticked, a sign-in without a lasting token, no registration, a change of the connection while the browser is open, renewal, a sign-in Google has ended, signing out during a renewal, that the wider sign-in is gone when changes are switched off and on again, and that nothing given out under an ended sign-in works any more.

These tests run on the build machine and on the hosted Linux and Windows CI runners; the other side is a stand-in in all three places.

Not tested anywhere:

- **any real Google or Microsoft endpoint**: no real account, token or API call was involved at any point;
- the console steps in sections 2 and 3, including Microsoft's handling of the `http://127.0.0.1/oauth/callback` redirect address;
- whether a second Google sign-in with another permission and the same registration leaves the first one as it is (Gmail and Google Sheets side by side), and what revoking one does to the other;
- Google's Testing-mode seven-day expiry and its verification process; Microsoft admin consent and conditional-access policies;
- the providers' real error bodies, throttling behaviour and size limits (the app's limits are readings of the documentation: 25 MB of attachments on one message for every kind of mailbox; a draft kept in the mailbox of at most 25 MB for Gmail, and for Microsoft one whose files together are at most 25 MB (a draft over 3 MB goes up in pieces, as a large message does); a Gmail message of at most 35 MB as it is uploaded);
- Graph's change feed and immutable ids on a real mailbox, and Gmail's history expiry on a real mailbox;
- opening the system browser on Windows (the tests make the app fetch the sign-in address itself).

The first real sign-in with each provider should be watched closely, with a mailbox that does not matter.

## 8. Where the owner reads these steps

The installer carries the built app only (`electron-builder.yml`: `out/**`), not this file. The steps of sections 2 and 3 are therefore written out in full in the app itself (Mail, "Connect a mailbox", "Show the steps"; `src/renderer/src/features/mailboxes/mailboxCopy.ts`, `SETUP_GUIDE`), and the app never sends the owner to this file alone: the one message that names it (Google Sheets, when there is no registration) names those steps first. When a step here changes, change it there too. The form checks the shape of a client ID before saving it (Google: ends in `.apps.googleusercontent.com`; Microsoft: a GUID).

## 9. Sign in with ChatGPT (OpenAI's sign-in programme)

**What it is.** A way to use a model with a ChatGPT sign-in instead of an API key, through OpenAI's own programme for third-party apps. It is the only subscription sign-in waivebot has. There is none for an Anthropic, Google or xAI subscription, and the settings refuse those services' sign-in addresses. An API key always works and needs none of this.

**What you need.** Your own enrolment in the programme. waivebot ships with **no client id and no address** for it: nothing is built in, and the app copies no other product's registration. From your enrolment you need:

| Field in Power tools, "Sign in with ChatGPT" | What it is |
|---|---|
| Client id | The id the programme gave your registration |
| Sign-in address | The programme's authorization address (`https://...`) |
| Token address | The programme's token address |
| API address | The address model requests are sent to. The sign-in is only ever sent there |
| Sign-out address (optional) | With it, signing out here also withdraws the sign-in at the service |
| Permissions (optional) | The permissions your enrolment tells you to ask for |
| How model requests are sent | The request format the programme's API speaks |

The registration must allow a redirect to `http://127.0.0.1:<any port>/oauth/callback` and a public client with PKCE (S256), as in section 1.

**Steps.** Open Power tools (simple mode off), enter the fields, tick "Use this sign-in", Save, then Sign in. Your browser opens the programme's page; after you agree, a model provider called "ChatGPT (signed in)" appears in Settings. Sign out removes that provider, the saved sign-in and (with a sign-out address) the grant at the service.

**What is stored where.** The tokens are in secure storage (`signin:chatgpt`), bound to the client id and the three addresses: change any of them and the saved sign-in is no longer used. They never reach the page. The part of the app that talks to models receives a stand-in that the main process swaps for the token on a request to the API address only. A token with under two minutes left is renewed before use.

**Switching it off.** Untick "Use this sign-in". A file `signin/revoked.json` in the app's data folder that names the route also switches it off; **nothing fetches that file in this version**, so the route cannot yet be disabled from afar.

**Not tested.** Everything above ran against this project's own mock sign-in service (`test/fixtures/mockSignIn.ts`, `test/e2e/signin.spec.ts`). **Nothing was run against OpenAI's programme**: its real addresses, parameters, token lifetimes, error answers and terms are unverified, and whether the programme accepts a desktop app of this kind is a decision of OpenAI's (PLAN, phase 0 long-lead item).

## 10. Signing in to an add-on (MCP) server

**What it is.** Some add-on servers reached over the network want a sign-in instead of a key. In "Web and add-ons", add the server with "Sign in in the browser", then press Sign in on its card.

**What the app needs from you.** A **client id** for that server's sign-in service, obtained beforehand from whoever runs the server, entered on the server's card. Alternatively, where the service supports Client ID Metadata Documents, the address of such a document that you host (`mcp.clientMetadataUrl`). **The app never registers itself with a sign-in service automatically** (dynamic client registration); a server that offers only that gets one sentence saying so.

**What the app checks.** It reads the server's own published details to find its sign-in service (following no redirect), requires PKCE with S256, asks for access to that server's address only, checks that the answer names the same sign-in service it asked, and after signing in makes one request to the server to confirm the server accepts the result. The saved sign-in is bound to the server's address and to the sign-in service: if either changes, it is not used and you are asked to sign in again. The token reaches the part of the app that talks to the server only as a stand-in, usable at that server's address.

**Not tested.** Against this project's mock server and mock sign-in service only (`test/fixtures/mockMcpAuth.ts`, `test/e2e/mcp.spec.ts`). No real MCP server and no real sign-in service was contacted.

## 11. Signing in to one of your own web services (connectors)

A connection under "Your data" can use OAuth2: the service's authorization and token addresses, your client id and the permissions to ask for. Since phase 3 a registration that needs a **client secret** is supported: choose how the service wants it presented (in the form, or as a header), enter the secret on the connection, then Sign in. The secret is kept in secure storage (`connectoroauth:<connection>`), bound to the client id, the token address and how it is presented, and is read only in the main process, for the sign-in and for each renewal. A sign-in with no permissions to ask for sends no `scope` parameter. Tested against the stand-in sign-in service only (`test/e2e/connectors.spec.ts`).

## 12. Shipping a registration with the app

By default every owner makes their own registration (sections 2 and 3). Someone who packages the app for others can put a registration into the build instead, so that "Sign in with Google" (for Gmail and for Google Sheets) or "Sign in with Microsoft" works without that step. **The repository holds no client id, and none must be committed.**

How:

1. Make the registration as in section 2 or 3, as the publisher of the packaged app. For Google this means going through Google's own verification for the Gmail permissions; an unverified registration works for test users only.
2. Copy `build/oauth-clients.example.json` to `build/oauth-clients.json` and fill in what you have. Leave the rest as empty strings:

   ```json
   {
     "google": { "clientId": "", "clientSecret": "" },
     "microsoft": { "clientId": "" }
   }
   ```

   `build/oauth-clients.json` is listed in `.gitignore`. A build server can name another file with the environment variable `WAIVEBOT_OAUTH_CLIENTS_FILE`.
3. Build and package as usual (`npm run dist:win`). `electron.vite.config.ts` reads the file and writes its content into the main-process bundle. Without the file the build has no registration in it and nothing else changes.

What the app does with it:

- An entry that is not a well-formed client id (Google's end in `.apps.googleusercontent.com`; Microsoft's is a GUID) is ignored, so an empty or mistyped entry leaves that provider as it was.
- The owner's own registration always wins. The mailbox page says which is in use ("your own registration" or "the registration that came with this copy of waivebot") and offers the other.
- The client id never reaches the page; it asks only whether one exists.
- Google's client secret for a desktop registration is not confidential (Google's words), and its token address refuses a sign-in without it, so it may be put in the file. It is only ever sent with the client id it belongs to: the built-in secret with the built-in id, the owner's (from the vault) with the owner's.

Not tested: a build made with a real registration. The tests give the app a stand-in for the build's constant and run the sign-in against the mock sign-in server.

## 13. QuickBooks (Intuit)

The steps for the owner stand in the app itself (Your data, "Add a connection", "QuickBooks"; `src/renderer/src/features/connectors/QuickBooksEditor.tsx`). When a step here changes, change it there too.

### What you need

- An account at Intuit's developer site. It is free, and Intuit adds a test company with made-up customers and invoices to it.
- For your real books: a QuickBooks Online subscription, and a QuickBooks user who may manage the company (an administrator). QuickBooks Desktop is another product and does not work.

### Your own app at Intuit

1. Sign in at `https://developer.intuit.com/dashboard`. In the app dashboard add an app, give it a name and choose the permission "Accounting".
2. In the app open "Settings", "Redirect URIs", and there "Development" (for the test company) or "Production" (for your real books). Add exactly this address: `https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl`
3. Open "Keys and credentials", choose "Development" or "Production" again and switch on "Show credentials". Copy the client id and the client secret into the connection.

**Intuit gives out the keys for real books only after a questionnaire**, also when nobody but you uses the app. Among other things it asks whether what is read goes to an AI model. Answer that for the way you use waivebot: with a hosted model it does, with a model on your computer it does not leave it. Start with the test company; it needs no questionnaire.

Development keys open test companies only, production keys open real books only. Changing "The test company" to "My real books" therefore needs the other pair of keys and a new sign-in.

### Signing in, with an address you paste

For real books Intuit sends the answer of a sign-in to a secure web address only, never to a program on your computer. So this sign-in does not end like the others:

1. "Sign in with Intuit" opens Intuit's page in your browser. Sign in there, choose the company, allow access.
2. The browser ends on a page of Intuit's own (its "OAuth 2.0 Playground"). The answer stands in the address of that page. **Do not press anything on it.** A button there may use up the answer.
3. Copy the whole address from the address bar, paste it into the connection and press "Finish". Give the address to nobody else: until it is used, it is as good as the sign-in.

What the app checks before it uses the address: that it is a page of `https://developer.intuit.com` with nothing odd in it, that the one-time value in it belongs to the sign-in that is waiting, and that it names a company. An address that is something else, or one whose end is missing, is turned away and the sign-in goes on waiting, also while you look at another page of the app. One with the wrong one-time value ends it. After ten minutes without an address the sign-in ends by itself. No port is opened on this computer.

Intuit's documentation does not mention PKCE, so this sign-in has none. What stands in for it: the code is worth nothing without the client secret, which never leaves the main process, and it can be used once.

### Which permission is asked for

| Permission | What Intuit says it allows |
|---|---|
| `com.intuit.quickbooks.accounting` | Access to the accounting data of the company, reading and changing |

**Intuit has no permission for reading only in this interface.** Its page therefore says that the app may change things. That this connection only reads is enforced by the app and not by Intuit (`SECURITY.md`, "QuickBooks").

### What is stored, and signing out

| What | Where |
|---|---|
| Client id, test company or real books | Settings file, with the connection. |
| Client secret | Secure storage, `connectoroauth:<connection>`, bound to the client id and Intuit's token address. Write-only from the page. |
| Refresh token, last access token, expiry, the company's number and name | Secure storage, one entry per connection, bound to the client id and to which books it is for. Neither token leaves the main process. |

- An access token lasts an hour. The refresh token changes about once a day, and from then on Intuit no longer takes the one before. The app therefore writes the new one down before it uses it. If that fails, the page says so, and the app tries again each time a bot needs the books; if it is closed before that works, you have to sign in again.
- When Intuit no longer accepts the sign-in, the page says "No longer signed in" from the moment a bot, or "Save and check", has met it. The app does not ask Intuit by itself, so before that the page cannot know.
- Signing in, signing out and renewing wait for one another. If Intuit is not answering just then, that can take some 20 seconds, and so can Cancel once the address has been pasted.
- After a renewal that failed the app waits half a minute before it sends the same refresh token again. Intuit warns that sending it over and over can cost the sign-in.
- A sign-in that is not used for 100 days ends, and every sign-in ends after five years at the latest.
- **After a restore on a second computer only one of the two stays signed in**, because each renewal ends the other one's token. Sign in again on the one you want to use.
- "Sign out" deletes the sign-in here first and then asks Intuit to end it there. If Intuit does not confirm, the app says so: you can end it in QuickBooks yourself, among your connected apps. The same happens to a sign-in that is given up in another way: when you delete the connection, choose other books or another client id, or sign in to another company.
- **Ending one sign-in at Intuit can end others.** Intuit writes that it "removes permissions", and those belong to your app and the company, not to one sign-in. So while another connection here is signed in to the same company with the same keys, the app does not end the one you give up; it forgets it and says so. It cannot know about other computers: if you use the same keys there, expect to sign in again there after you signed out here.
- A backup you made earlier still holds the sign-in of that time, locked with your password. Once Intuit has renewed or ended it, that one is worth nothing.

### What has and has not been tested

Tested against the stand-in only (`test/unit/connectors/quickbooksSignIn.test.ts`, `quickbooksTools.test.ts`, `test/unit/broker/quickbooksGuard.test.ts`, `test/e2e/connectors.spec.ts`): the address that is opened, what is taken for the pasted address, cancel, time-out, a used or foreign one-time value, missing keys, keys for the other books, the exchange, the renewal with a changed token, a renewal that cannot be saved or gets no answer, a sign-in Intuit no longer accepts, signing out in the middle of a bot's work, two connections to the same company.

Not tested anywhere:

- **anything at the real Intuit**: no account, key, sign-in or company was involved;
- **whether the page of the playground can be used as the return address for real books, and whether its address still holds the answer once it has loaded.** Intuit's current documentation recommends the playground to apps that cannot take part in a sign-in themselves, but does not name its address as a return address. That it works for real books too was found in an older help article of Intuit's and in other people's guides. It is the first thing to watch when you try it; if it does not work, this way of signing in is good for the test company only;
- the names of the pages and buttons in the steps above;
- the questionnaire, how long Intuit takes for it and what it accepts.
