// Every sentence the Discord screens show, in one place so wording can be
// reviewed (and corrected against Discord's own documentation) without
// reading component code.

/**
 * The promise that makes step 1 short. It holds only while the bot limits
 * itself to direct messages, @mentions and the /ask command; if the bot ever
 * needs a switch turned on in Discord's bot page, change this one sentence.
 */
export const NO_SWITCHES_NOTE =
  'You do not need to change any other switches. Your bot answers direct messages, @mentions and the /ask command, and those need no special permissions.';

export const copy = {
  stepOf: (n: number): string => `Step ${n} of 3`,

  createTitle: 'Create your bot',
  createIntro:
    'Your assistant speaks in Discord through a bot that belongs to you. Creating one is free and takes about two minutes.',
  openPortal: "Open Discord's bot page",
  createGuide: [
    'Press "New Application".',
    'Give it a name, such as your business name, and press "Create".',
    'Open the "Bot" tab on the left.',
    'Press "Reset Token", then "Copy".',
  ],
  noSwitches: NO_SWITCHES_NOTE,
  haveToken: 'I have copied the token',

  tokenTitle: 'Paste the token',
  tokenIntro:
    'Paste the token you just copied. It is kept in the secure storage of this PC and is never shown again.',
  tokenLabel: 'Bot token',
  tokenPlaceholder: 'Paste it here',
  tokenCheck: 'Check',
  tokenChecking: 'Checking with Discord…',
  tokenFound: (name: string): string => `Found your bot: ${name}`,
  connect: 'Connect',
  connecting: 'Connecting…',
  tokenSwitchedOff: 'Your bot is switched off. Its token is still saved: connect again, or paste another token.',
  reconnect: 'Connect again',
  tokenEmpty: 'Paste the token first. You copy it from the Bot tab on Discord’s bot page.',
  tokenMalformed:
    'That does not look like a bot token. On Discord’s bot page, open the Bot tab, press "Reset Token", then "Copy", and paste it here.',
  tokenRejected:
    'Discord did not accept this token. Press "Reset Token" on the Bot tab, copy the new token and paste it here.',
  cannotReach:
    'waivebot could not reach Discord. Check your internet connection, then try again.',
  connectFailed:
    'The bot could not be started. Wait a moment and press Connect again.',
  back: 'Back',
  keepCurrentBot: 'Keep the bot I have',
  forgetBot: 'Forget this bot',

  inviteTitle: 'Invite it and choose where it answers',
  inviteIntro: 'Add the bot to your Discord server, then tick the channels where it may answer.',
  invite: 'Add to my server',
  inviteMissing: 'The invite link is not ready yet. Press Refresh in a moment.',
  channelsTitle: 'Channels',
  channelsEmpty:
    'No channels yet. This list fills in once the bot has been added to a server. Press "Add to my server" above, then Refresh.',
  channelsNone: 'The bot cannot see any text channels in this server.',
  refresh: 'Refresh',
  dmsTitle: 'Direct messages',
  dmsIntro:
    'When someone sends your bot a direct message for the first time, they get a short code. It appears here, and the bot answers them only after you approve it.',
  dmsEmpty: 'Nobody is waiting for approval.',
  dmsOff: 'Direct messages are turned off.',
  approvedTitle: 'People you approved',
  approvedUnknown: 'Someone you approved earlier',
  removePerson: 'Remove',
  removePersonLabel: (name: string): string => `Remove ${name}`,
  approve: 'Approve',
  deny: 'Deny',
  pairingFailed: 'That code is no longer valid. Ask them to message the bot again.',
  pairingCode: (code: string): string => `Code ${code}`,
  finish: 'Finish',
  finishNeedsOnline: 'Your bot is not online yet. Wait a few seconds and try again.',
  finishNeedsPlace:
    'Tick at least one channel first. Or send your bot a direct message and approve yourself here.',
  saveFailed: 'That change could not be saved. Try again.',

  doneOnline: 'Your bot is online',
  doneConnecting: 'Your bot is connecting',
  doneError: 'Your bot is not connected',
  doneOff: 'Your bot is off',
  onlyWhileOpen: 'The bot answers only while waivebot is open on this PC.',
  tryIt: (name: string): string => `Try it: in a channel you ticked, type "@${name} hello".`,
  close: 'Done',
  editPlaces: 'Change where it answers',
  changeToken: 'Use a different token',
  disconnect: 'Disconnect',
  disconnectForget: 'Disconnect and forget token',
  disconnectFailed: 'The bot could not be disconnected. Try again.',

  statusOff: 'Off',
  statusConnecting: 'Connecting…',
  statusOnline: 'Online',
  statusError: 'Not connected',
  statusErrorFallback: 'Discord could not be reached. Check your internet connection. waivebot keeps trying.',
  fallbackBotName: 'your bot',

  answersTitle: 'When it answers',
  respondToMentions: 'Answer when someone @mentions the bot in a ticked channel',
  respondToDms: 'Answer direct messages from people you approved',
  modelTitle: 'Model',
  modelSameAsChat: 'Same as chat',
  modelUnavailable: (ref: string): string => `${ref} (unavailable)`,
  toolsTitle: 'What people may ask it to do',
  /** Said on every Discord screen: what has and has not been tried. */
  untested:
    'Not yet tested against the real Discord: it has only been tried against a stand-in server built from Discord\u2019s documentation. Try it with a test server first.',
  loading: 'Loading…',
} as const;
