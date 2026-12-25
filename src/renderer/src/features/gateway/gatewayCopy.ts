import type { GatewayPlatform, GatewayTier } from '../../../../shared/gateway';

// Every sentence the Messaging page shows, in one place so the wording can
// be reviewed without reading component code.

export interface PlatformCopy {
  name: string;
  /**
   * Where the owner creates the bot, when it is a page this app is allowed to
   * open in the browser. The other platforms' pages are described in words
   * (`guide`): they are not on the app's list of pages it may open.
   */
  pageUrl?: string;
  openPage?: string;
  /** What to do on that page, in order. */
  guide: readonly string[];
  tokenLabel: string;
  token2Label?: string;
  tokenPlaceholder: string;
  token2Placeholder?: string;
  /** What a shared place is called there. */
  place: string;
  places: string;
  placesIntro: string;
  placesToggle: string;
  /** Said on every screen of this platform: what has and has not been tried. */
  untested: string;
}

export const PLATFORM_COPY: Record<GatewayPlatform, PlatformCopy> = {
  discord: {
    name: 'Discord',
    pageUrl: 'https://discord.com/developers/applications',
    openPage: "Open Discord's bot page",
    guide: ['Press "New Application", give it a name and press "Create".', 'Open the "Bot" tab on the left.', 'Press "Reset Token", then "Copy".'],
    tokenLabel: 'Bot token',
    tokenPlaceholder: 'Paste it here',
    place: 'channel',
    places: 'Channels',
    placesIntro: 'Tick the channels where the bot may answer when someone @mentions it. Add the bot to your server first: the link is under Settings, Discord.',
    placesToggle: 'Answer when someone @mentions the bot in a ticked channel',
    untested: 'Not yet tested against the real Discord: it has only been tried against a stand-in server built from Discord’s documentation. Try it with a test server first.',
  },
  telegram: {
    name: 'Telegram',
    guide: ['Open the Telegram app, search for "BotFather" (the account with the blue tick) and start a chat with it.', 'Send /newbot and answer its two questions: a name, and a username that ends in "bot".', 'BotFather replies with a token: a number, a colon and a long code. Copy all of it.'],
    tokenLabel: 'Bot token',
    tokenPlaceholder: '123456789:AA…',
    place: 'group',
    places: 'Groups',
    placesIntro: 'Add the bot to a group and mention it once by its @username. The group then appears here, and the bot answers there only after you tick it.',
    placesToggle: 'Answer in ticked groups when someone mentions the bot or replies to it',
    untested: 'Not yet tested against the real Telegram: it has only been tried against a stand-in server built from Telegram’s documentation. Try it with a test bot first.',
  },
  slack: {
    name: 'Slack',
    guide: [
      'In your browser, open api.slack.com/apps and sign in to your workspace.',
      'Press "Create New App", choose "From scratch", name it and pick your workspace.',
      'Under "Socket Mode", switch Socket Mode on. Slack offers to create an app-level token: accept, and copy it (it starts with xapp-).',
      'Under "OAuth & Permissions", add the bot scopes chat:write, im:history and app_mentions:read, then press "Install to Workspace" and copy the "Bot User OAuth Token" (it starts with xoxb-).',
      'Under "Event Subscriptions", switch events on and subscribe to the bot events message.im and app_mention.',
    ],
    tokenLabel: 'Bot token (starts with xoxb-)',
    token2Label: 'App-level token (starts with xapp-)',
    tokenPlaceholder: 'xoxb-…',
    token2Placeholder: 'xapp-…',
    place: 'channel',
    places: 'Channels',
    placesIntro: 'Invite the bot to a channel and @mention it once. The channel then appears here, and the bot answers there only after you tick it.',
    placesToggle: 'Answer when someone @mentions the bot in a ticked channel',
    untested: 'Not yet tested against the real Slack: it has only been tried against a stand-in server built from Slack’s documentation. Try it in a test workspace first.',
  },
};

/**
 * "How the bot behaves": every word of that section. Plain sentences; a
 * setting is named by what it does for the people writing to the bot.
 */
export const BEHAVIOUR_COPY = {
  title: 'How the bot behaves',
  intro: (platform: string): string => `Pick one of these to start from, then change anything below. It applies to ${platform} only, from the next message.`,
  presets: {
    'just-me': { label: 'Just me', hint: 'For a bot only you write to: it knows its memory and your latest chat in this app, and keeps its conversations when the app is closed.' },
    'approved-people': { label: 'People I approved', hint: 'For a few people you trust: it knows its memory, but nothing about you or your chats, and keeps its conversations when the app is closed.' },
    public: { label: 'Anyone', hint: 'For a bot many people can reach: it knows nothing from this PC, gives short answers, keeps each person apart and forgets when the app is closed.' },
  },
  presetCustom: 'Your own mix of the settings below.',
  presetNow: (label: string): string => `Now: ${label}.`,
  publicTools: (on: boolean): string =>
    on
      ? 'For a bot anyone can reach it is safest to leave tools off. That is the switch "People may ask this bot to use tools" on this page. It is on now; this button did not change it.'
      : 'For a bot anyone can reach it is safest to leave tools off. They are off now ("People may ask this bot to use tools" on this page); this button does not change that switch.',
  knows: {
    label: 'What the bot knows',
    options: { nothing: 'Nothing from this PC', 'bot-memory': 'What it has saved in its memory', 'memory-and-latest-chat': 'Its memory and, for me only, my latest chat in this app' },
    hints: {
      nothing: 'It answers from the conversation there and nothing else.',
      'bot-memory': 'It can use the notes saved for this bot under Memory. Nobody there can change them. Notes about you are shown only to you, in a direct message, and only once you marked yourself below with "This is me".',
      'memory-and-latest-chat':
        'As with its memory. And when you, and only you, write to it in a direct message, it also gets a short recap of your latest chat with this bot in the app. Nobody else gets that, and it is never used in a shared channel or group.',
    },
    needsOwner: 'Nobody is marked as you yet, so for now this works like "What it has saved in its memory" for everyone. Under "People you approved", press "This is me" next to your own name.',
  },
  answers: {
    label: 'When it answers',
    options: {
      direct: 'When someone writes to it directly, mentions it or uses its command',
      'all-in-channels': (places: string): string => `Also every message in the ${places} you ticked`,
    },
    hint: (places: string): string => `With every message it joins in whenever anyone writes in one of the ticked ${places}. People there can still only chat, unless you gave them more.`,
    stepsTitle: (platform: string): string => `What ${platform} needs for that:`,
  },
  conversations: {
    label: 'Conversations',
    scope: { channel: (place: string): string => `One conversation per ${place}, shared by everyone in it`, person: (place: string): string => `A separate conversation for each person in a ${place}` },
    scopeHint: 'A direct message is always one person\'s own conversation.',
    keep: 'How many messages it keeps in mind (2 to 40)',
    keepHint: 'Older messages of a conversation are left out. More costs more with a paid model.',
    remember: 'Keep conversations when waivebot is closed',
    rememberHint: 'They are then kept in a file on this PC and picked up again the next time. The file is deleted when you disconnect the bot or give it another token. Off: every conversation starts fresh when the app opens.',
  },
  talks: {
    label: 'How it talks',
    length: { normal: 'Normal replies', short: 'Short replies' },
    instruction: 'Your own instruction for this bot here (optional)',
    instructionPlaceholder: 'For example: Answer in Dutch. Do not discuss prices; send people to the shop page.',
    instructionHint: (left: number): string => `Added to the bot's rules for every conversation here. Nothing people type there can change it. ${left} characters left.`,
  },
  thisIsMe: 'This is me',
  notMe: 'Not me',
  me: 'You',
  thisIsMeLabel: (name: string): string => `Mark ${name} as me`,
  notMeLabel: (name: string): string => `${name} is not me`,
} as const;

/** "Send approval requests from all my bots to my Discord DMs" (Discord). Fixed words; the name is the owner's own display name on Discord, shown as text. */
export const APPROVALS_IN_DM_COPY = {
  title: 'Approvals in your direct messages',
  label: 'Send approval requests from all my bots to my Discord DMs',
  intro:
    'When any of your bots needs your OK, the request can also be sent to your own direct messages on Discord, through the bot you connected here, with buttons to answer it: Approve, Always, Auto for this task and Decline. The message names the bot that asks. That includes what a bot asks in a chat in the app, what this bot asks while you talk to it on Discord (it then waits for your answer, up to ten minutes), and what a scheduled task or a task in the background asks while nobody is at the app (Approve and Decline only). You can still answer in waivebot; whichever comes first counts.',
  needsOwner: 'Nobody is marked as you yet, so there is nobody to send requests to. Under "People you approved", press "This is me" next to your own name. Then you can switch this on.',
  onFor: (name: string): string => `On. Requests go to ${name} in a direct message, and only that account can answer them there.`,
  offFor: (name: string): string => `Off. Nothing is sent. If you switch it on, requests go to ${name} in a direct message.`,
  limits:
    'The message shows what the bot wants to do and what it is aimed at (a command, a file, who a mail goes to and its subject, a site). It never shows the text of a mail or of a file. A direct message is kept by Discord: switch this on only if that is fine for what this bot works on. Typing "yes" or "approve" there answers nothing; only the buttons do. "Allow and stop asking for this" exists in waivebot only.',
} as const;

/** The same for Telegram. */
export const APPROVALS_ON_TELEGRAM_COPY = {
  title: 'Approvals in your own chat with the bot',
  label: 'Send approval requests from all my bots to my Telegram',
  intro:
    'When any of your bots needs your OK, the request can also be sent to your own private chat on Telegram, through the bot you connected here, with buttons to answer it: Approve, Always, Auto for this task and Decline. The message names the bot that asks. That includes what a bot asks in a chat in the app, what this bot asks while you talk to it on Telegram (it then waits for your answer, up to ten minutes), and what a scheduled task or a task in the background asks while nobody is at the app (Approve and Decline only). You can still answer in waivebot, or on Discord if you switched it on there too; whichever comes first counts.',
  needsOwner: APPROVALS_IN_DM_COPY.needsOwner,
  onFor: (name: string): string => `On. Requests go to ${name} in their private chat with the bot, and only that account can answer them there.`,
  offFor: (name: string): string => `Off. Nothing is sent. If you switch it on, requests go to ${name} in their private chat with the bot.`,
  limits:
    'The message shows what the bot wants to do and what it is aimed at (a command, a file, who a mail goes to and its subject, a site). It never shows the text of a mail or of a file. Telegram keeps the messages of this chat: switch this on only if that is fine for what your bots work on. Typing "yes" or "approve" there answers nothing; only the buttons do. "Allow and stop asking for this" exists in waivebot only.',
} as const;

/**
 * What a platform itself needs before the bot is sent every message of a
 * channel or group. Steps the owner takes outside this app, in order.
 */
export const ALL_MESSAGES_STEPS: Record<GatewayPlatform, readonly string[]> = {
  discord: [
    'Open the Discord Developer Portal (discord.com/developers/applications) and choose your application.',
    'Open the "Bot" tab and, under "Privileged Gateway Intents", switch on "Message Content Intent". Save.',
    'Come back here. The bot reconnects by itself. If Discord still refuses, this page says so and the bot stays off until you connect it again.',
  ],
  telegram: [
    'In Telegram, open the chat with BotFather and send /setprivacy.',
    'Choose your bot, then "Disable". Telegram then sends the bot every message of its groups.',
    'Remove the bot from each group and add it again, so the change takes effect there.',
  ],
  slack: [
    'Open api.slack.com/apps and choose your app.',
    'Under "OAuth & Permissions", add the bot scopes channels:history and groups:history.',
    'Under "Event Subscriptions", subscribe to the bot events message.channels and message.groups. Then reinstall the app to your workspace when Slack asks.',
  ],
};

export const TIER_COPY: Record<GatewayTier, { label: string; hint: string }> = {
  chat: { label: 'Chat only', hint: 'The bot talks. It uses no tools for this person.' },
  read: { label: 'Chat and look things up', hint: 'The bot may use the ticked tools that only read. Tools that change something are left out.' },
  act: { label: 'Chat and do things', hint: 'The bot may use the ticked tools. Anything that needs your yes waits in Approvals in this app.' },
};

export const gatewayCopy = {
  title: 'Messaging',
  intro:
    'Let people reach a bot from Discord, Telegram or Slack. Whatever they write is treated as a message, never as an instruction to this app: nobody there can change a setting, approve a person or say yes to an approval.',
  onlyWhileOpen: 'A bot is online only while waivebot is open on this PC.',
  stepOf: (n: number): string => `Step ${n} of 3`,
  step1: 'Create the bot',
  step2: (two: boolean): string => (two ? 'Paste the two tokens' : 'Paste the token'),
  step3: 'Check that it is online',
  step3Before: 'After you press Connect, this line shows whether the bot is online.',
  setUp: 'Set up',
  hideSteps: 'Hide the steps',
  cardOff: 'Off',
  answeredBy: 'Which bot answers here',
  answeredByHint: (platform: string): string =>
    `People who write to you on ${platform} talk to this bot, with its instructions and its notes. The tools you can tick for a person further down are this bot's own tools. A change applies from the next message.`,
  addressHint: 'If the page does not open, type this address into your browser:',
  tokenIntro: (two: boolean): string => `${two ? 'The tokens are' : 'The token is'} checked first and then kept in the secure storage of this PC. ${two ? 'They are' : 'It is'} never shown again.`,
  connect: 'Connect',
  connecting: 'Checking and connecting…',
  tokenEmpty: (two: boolean): string => (two ? 'Paste both tokens first.' : 'Paste the token first.'),
  connectFailed: 'The bot could not be connected. Check the token and your internet connection, then try again.',
  savedToken: 'A token is saved. Connect again with it, paste another one, or forget it.',
  reconnect: 'Connect again',
  found: (name: string): string => `Connected as ${name}.`,
  statusOff: 'Off',
  statusConnecting: 'Connecting…',
  statusOnline: 'Online',
  statusError: 'Not connected',
  disconnect: 'Disconnect',
  forget: 'Disconnect and forget token',
  forgetOnly: 'Forget the saved token',
  disconnectFailed: 'The bot could not be disconnected. Try again.',
  waitingTitle: 'Waiting for your approval',
  waitingIntro: 'Someone who writes to the bot directly for the first time gets a short code and appears here. The bot answers them only after you approve them.',
  waitingEmpty: 'Nobody is waiting.',
  approve: 'Approve',
  deny: 'Decline',
  approveAs: 'They may',
  pairingFailed: 'That code is no longer valid. Ask them to message the bot again.',
  pairingCode: (code: string): string => `Code ${code}`,
  peopleTitle: 'People you approved',
  peopleEmpty: 'Nobody yet.',
  remove: 'Remove',
  removeLabel: (name: string): string => `Remove ${name}`,
  mayLabel: (name: string): string => `What ${name} may ask the bot to do`,
  placeMayLabel: (name: string): string => `The most anyone may ask the bot to do in ${name}`,
  toolsFor: 'Tools the bot may use for them:',
  noTools: 'The bot that answers here has no tools of its own, so there is nothing to tick. Give it tools under Bots first.',
  noToolsTicked: 'No tool is ticked yet, so this is still chat only.',
  allowTools: 'People may ask this bot to use tools',
  allowToolsHint:
    'Off: everyone there can only chat with the bot, whatever is set below. On: the people you choose below can make the bot use the tools you tick for them; anything that needs your yes still waits in Approvals in this app.',
  toolsOffNote: 'These choices are saved but do nothing while the switch above is off.',
  placeTierHint: 'In a shared place the lower of the two applies: what the person may do, and what the place allows.',
  saveFailed: 'That change could not be saved. Try again.',
  loading: 'Loading…',
} as const;
