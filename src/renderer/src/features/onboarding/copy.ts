// Every word the first-run guide says lives here, so the wording can be
// reviewed in one place and a test can keep jargon out of it.

export type Where = 'this-pc' | 'network' | 'online';

function wherePhrase(where: Where): string {
  if (where === 'this-pc') return 'on this PC';
  if (where === 'network') return 'on your network';
  return 'online';
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export const copy = {
  guideName: 'waivebot guide',
  skip: 'Skip for now',
  later: "I'll set this up later",
  change: 'Change',
  restart: 'Look again',

  welcome:
    "Hello! I'm the setup guide. I'll get waivebot ready in about a minute. Nothing here is required: you can skip it and come back any time.",
  detecting: 'Looking for an AI model on this PC…',

  foundOne: (model: string, where: Where): string => `I found ${model} ${wherePhrase(where)}. Shall I use it?`,
  foundSeveral: (count: number, model: string, where: Where): string =>
    `I found ${String(count)} models. ${model} ${wherePhrase(where)} looks like the best one. Shall I use it?`,
  useModel: (model: string, where: Where): string => `Use ${model} ${wherePhrase(where)}`,
  pickModel: 'Pick the model you want to use.',
  modelOption: (model: string, source: string, where: Where): string =>
    source === '' ? `${model} (${wherePhrase(where)})` : `${model} (${source}, ${wherePhrase(where)})`,
  modelReady: 'ready now',
  /** Under the one-tap card when the server has no name of its own. */
  runningWhere: (where: Where): string => (where === 'network' ? 'Running on your network' : 'Running on this PC'),
  showEvery: (count: number): string => `Show all ${String(count)} models`,
  recommendedModels: 'These are good ones to start with.',
  couldNotSave: 'I could not save that choice. Please try again.',
  lookElsewhere: 'Look somewhere else',

  nothingFound: 'I did not find an AI model running on this PC. That is fine. Where should I look next?',
  emptyRuntime: (name: string): string =>
    name === ''
      ? 'A model app is running on this PC but has no models yet. Add a model in it, then tap "Look again".'
      : `${name} is running on this PC but has no models yet. Add a model in ${name}, then tap "Look again".`,
  /** Instead of the line above when the app can have Ollama download a model: the list follows right under it. */
  emptyOllama: 'Ollama is running on this PC but has no models yet. I can have it download one for you.',
  whenDownloaded: 'As soon as the model is here, I will set it up and check that it works.',
  orElse: 'Or use a model from somewhere else.',
  keepCurrent: (model: string): string => `Keep using ${model}`,
  scanCard: 'Look on my network',
  scanCardHint: 'Finds models running on other computers in your home or office.',
  scanPromise: 'This only checks devices on your local network. Nothing is sent outside it.',
  /** Said wherever a model found on the network is offered (N4): the connection to it is plain HTTP. */
  networkPlainHttp:
    'A model on your network is reached without encryption: what you write and what it answers cross your network as plain text. Use it only on a network you trust.',
  onlineCard: 'Use an online AI service',
  onlineCardHint:
    'Such as OpenAI or Anthropic. You need an account with them and a secret key. I will show you where to get it.',
  getModelCard: 'Get a free model for this PC',
  getModelCardHint: 'First you install Ollama, a free app that runs AI models on your own computer. This opens its download page. After that I can have it download a model for you.',
  getModelNext:
    'I opened the Ollama download page in your browser. Install Ollama and open it, then come back and tap "Look again". I will then show you the models that fit this PC, and Ollama downloads the one you choose.',
  /** `ranges` is a ready-made list such as "192.168.1.1 to 192.168.1.254". */
  scanWhere: (ranges: string): string => `Looking at the devices on your network: ${ranges}.`,

  scanning: 'Looking on your network. This usually takes a few seconds.',
  scanLooking: 'Looking for devices…',
  scanAsking: 'Checking what I found…',
  scanProgress: (done: number, total: number): string => `Checked ${String(done)} of ${String(total)}`,
  scanFound: (found: number): string => `${String(found)} found`,
  scanNone: 'I did not find a model on your network.',
  scanFailed: 'I could not finish looking on your network. You can try again.',
  scanAgain: 'Look on my network again',

  onlinePick: 'Which AI service do you have an account with? If you have none yet, the first one is a good place to start.',
  onlineKeyIntro: (provider: string): string =>
    `You need a secret key from ${provider}. It works like a password that lets waivebot use your account. Open the key page, create a key, copy it and paste it here.`,
  openKeyPage: (provider: string): string => `Open the ${provider} key page`,
  keyLabel: 'Secret key',
  keyPlaceholder: 'Paste your key here',
  keyPrivacy: 'Your key is stored encrypted on this PC and is never shown again.',
  testKey: 'Test this key',
  keyTesting: 'Testing your key…',
  keyRejected: 'That key did not work. Check that you copied all of it, then paste it again.',
  keyUnreachable: (provider: string): string =>
    `I could not reach ${provider}. Check your internet connection, then try again.`,
  keyNoModels: (provider: string): string =>
    `The key works, but ${provider} did not list any models for it. Check your account with ${provider}, then try again.`,
  keyNotSaved: 'I could not save the key. Please try again.',
  keyNoVault:
    'This PC has no secure place to store keys, so I cannot save one. You can still use a model that runs on this PC or on your network.',
  otherProvider: 'Pick a different service',

  connecting: (model: string): string => `Setting up ${model}…`,
  healthRunning: (model: string): string => `Checking that ${model} works. This takes a few seconds, or a few minutes when the model has to be loaded first.`,
  /** What the check says while it waits, by where it is. */
  healthProgress: (phase: 'waiting' | 'loading' | 'answering' | 'tools', maxWaitMs: number): string => {
    const minutes = Math.max(1, Math.round(maxWaitMs / 60_000));
    switch (phase) {
      case 'waiting':
        return 'Waiting for the model to answer\u2026';
      case 'loading':
        return `Still waiting for the first word. A model that was just started has to be loaded into memory first, and a large one can take a few minutes. I will wait up to ${minutes} minute${minutes === 1 ? '' : 's'}; you can stop the check at any time.`;
      case 'answering':
        return 'The model is answering. Measuring how fast it is\u2026';
      case 'tools':
        return 'It answers. Checking whether it can use tools\u2026';
    }
  },
  healthCancel: 'Stop the check',
  healthPassed: (model: string): string => `${model} works.`,
  healthWarnings: (model: string): string => `${model} works, with a few things to know.`,
  healthNotReady: (model: string): string => `${model} answered, but it is not ready for everyday use yet.`,
  healthFailed: (model: string): string => `${model} did not answer.`,
  healthNoAnswer: 'The check did not finish. The model may still be starting up. Try again in a moment.',
  healthRetry: 'Try again',
  healthPickAnother: 'Pick another',
  healthContinue: 'Use it anyway',
  healthTitle: 'Model check',

  rowReachable: { pending: 'Checking that it answers…', ok: 'It answers', fail: 'It does not answer', skipped: 'Answers: not checked' },
  rowSpeed: {
    pending: 'Measuring speed…',
    fast: 'Speed: fast',
    usable: 'Speed: usable',
    slow: 'Speed: slow',
    unknown: 'Speed: could not measure',
  },
  rowContext: {
    pending: 'Checking how much it can remember…',
    ok: 'Memory: large enough for long tasks',
    small: 'Memory: too small for long tasks',
    unknown: 'Memory: could not check',
  },
  rowTools: {
    pending: 'Checking whether it can use tools…',
    yes: 'Can use tools: yes',
    no: 'Can use tools: no. Chat still works.',
    unknown: 'Can use tools: not sure yet',
  },
  fixPrefix: 'What to do:',
  /** Plain wording for the warnings a working model can carry, with the technical detail one tap away. */
  simpleProblems: {
    'context-too-small': 'This model has a short memory, so it may lose track in long jobs. Short chats work fine.',
    'no-tool-calls': 'This model can chat, but it cannot carry out tasks for you yet.',
    'tool-calls-as-text': 'This model can chat, but it cannot carry out tasks for you yet.',
    'tool-check-incomplete': 'I could not tell yet whether this model can carry out tasks for you. Chat works.',
    'reply-cut-short': 'This model thinks for a while before it answers, so I could not measure its speed. It works.',
  } as Record<string, string>,
  useDifferentModel: 'Use a different model',
  hideDetails: 'Hide details',
  genericProblem: 'Something is not right with this model.',

  handoff:
    'You are all set. From here on, your own assistant answers. Tap "Say hello" to try it, or type anything below.',
  handoffWithWarnings:
    'You can start chatting now. From here on, your own assistant answers. Tap "Say hello" to try it, or type anything below.',
  answering: 'Your assistant is answering…',
  handoffHint: 'Tip: drop a text file onto the chat, or paste an email, and ask about it.',
  sayHello: 'Say hello',
  helloMessage: 'Hello! What can you help me with?',
  changeModel: 'Use a different model',

  goals: 'What would you like to do first?',
  goalChat: 'Just chat',
  goalChatHint: 'Nothing more to set up.',
  goalDiscord: 'Put a bot in my Discord',
  goalDiscordHint: 'Three short steps. Your assistant answers in the places you choose.',
  discordIntro: 'Let us put your assistant in Discord.',
  backToGoals: 'Choose something else',

  // The four helper goals. Each asks only for what it needs, and every step can be skipped.
  goalInbox: 'Handle my inbox',
  goalInboxHint: 'Connect one mailbox (quickest with an app password; signing in with Google or Microsoft needs a longer one-time set-up first). A helper sorts new mail and writes draft replies. Nothing is sent without you.',
  goalDocuments: 'Sort invoices and documents',
  goalDocumentsHint: 'Choose a folder. A helper reads the documents in it and keeps a list of their figures.',
  goalMonitor: 'Watch a site or price',
  goalMonitorHint: 'Give a page address. A helper looks at it on a schedule and tells you when it changes.',
  goalData: 'Ask my own data',
  goalDataHint: 'Connect a database or a web service you use. A helper answers questions from it.',

  goalStepOf: (step: number, total: number): string => `Step ${String(step)} of ${String(total)}`,
  goalSkipStep: 'Skip this step',
  goalBack: 'Back',
  goalNext: 'Next',
  goalNeedsTools:
    'The model you chose cannot carry out tasks yet, so a helper cannot do this job with it. You can still set this up now and use a different model later.',

  goalTakeHelper: 'Take the helper',
  goalTaking: 'Setting up the helper…',
  goalHelperFailed: 'I could not set up the helper. Please try again.',
  goalHelperMissing: {
    mailbox: 'No mailbox is connected yet. Go back and connect one, or skip this step.',
    folder: 'No folder is chosen yet. Go back and choose one, or skip this step.',
    address: 'There is no page address yet. Go back and enter one, or skip this step.',
    connect: 'Nothing is connected yet. Go back and connect your data, or skip this step.',
  },
  goalTrying: 'Your helper is working…',
  goalTryNotSent: 'I could not start that. Check that a model is connected, then try again.',
  goalNoHelper: 'No helper was set up, so there is nothing to try. You can take one later under Bots.',
  goalFinish: 'Finish setup',

  inboxMailbox:
    'First, connect the mailbox the helper should work in. It starts with reading only. You choose what else it may do.',
  inboxUseMailbox: (label: string): string => `Use ${label}`,
  inboxHelper:
    'Now take the Inbox helper. It reads this mailbox, sorts messages with labels and writes drafts. It cannot send mail: it has nothing to send with.',
  inboxHelperNoLabels:
    'Now take the Inbox helper. It reads this mailbox, tells you what each message is and writes drafts. It cannot send mail: it has nothing to send with.',
  inboxSwitchOnTidy: 'Switch on Tidy up',
  inboxTidyBackOneStep: 'You can also go back one step and tick "Tidy up" on the mailbox there. Or carry on now and switch it on later.',
  inboxTry: 'The helper is ready. Shall it look at your newest message now? It says what kind of message it is and writes a draft if a reply is needed.',
  inboxTryButton: 'Try it on my latest mail',
  /** Sent as the user, on their tap. */
  inboxTryMessage:
    'Look at the newest message in my inbox. Decide which it is: needs-reply, invoice, notification or junk. Add that label if you are able to; otherwise just tell me which. If it needs a reply, write a draft. Do not send anything.',
  inboxDoneTried: 'Done. If a reply was needed, the draft is under Mail. Nothing was sent: every draft waits for you to read it and send it yourself.',
  inboxDone:
    'The Inbox helper is ready. While waivebot is open it looks at each new message and leaves drafts under Mail. Nothing is sent: every draft waits for you.',
  inboxOpenMail: 'Open Mail',

  documentsFolder: 'Which folder holds your invoices and documents? The helper reads and writes only inside it.',
  documentsPick: 'Choose the folder',
  documentsHelper:
    'Now take the Paperwork helper. It reads the documents in that folder and keeps a list of their figures in a file there, which opens in any spreadsheet app. Filling in an online spreadsheet directly comes in a later version.',
  documentsTry: 'Try it now: tap the button, then drop an invoice or another document onto the chat below and send it.',
  documentsTryButton: 'Try it on a file',
  documentsTryWaiting: 'Drop a document onto the chat below and send it. Your helper answers here.',
  documentsDoneTried: 'Done. The list is in your folder, in the file documents.csv.',
  documentsDone: 'The Paperwork helper is ready. Choose it in the chat, drop a document, and it adds the figures to the list in your folder.',

  monitorAddress: 'Which page should the helper watch? Paste its address.',
  monitorAddressLabel: 'Page address',
  monitorAddressPlaceholder: 'www.example.com/product',
  monitorAddressInvalid: 'That does not look like a page address. Copy it from the top of your browser.',
  monitorLookFor:
    'What should it look for on that page? For example: the price of the 5 kg bag. Leave this empty to hear about any change.',
  monitorLookForLabel: 'What to look for',
  monitorOften: 'How often should it look? It looks only while waivebot is open.',
  monitorEvery: { hour: 'Every hour', 'six-hours': 'Every six hours', day: 'Once a day' },
  monitorHelper:
    'Now take the Watcher helper. It can reach that one site and nothing else. Its first look only notes what the page says now; after that it tells you when something changed.',
  monitorDone:
    'The Watcher is ready. It looks at the page while waivebot is open and tells you under Scheduled tasks when the page changed, or when it could not be reached. The first time it looks, it waits under Approvals for your OK to open the site. Choose "Always allow" there, so later looks do not wait for you.',

  dataConnect: 'Connect the database or web service you want to ask about. A read-only login is the safe choice.',
  dataOpen: 'Connect my data',
  dataUse: (name: string): string => `Use ${name}`,
  dataHelper: 'Now take the Data helper. It looks things up in what you connected. It cannot change anything there.',
  dataDone: 'The Data helper is ready. Choose it in the chat and ask a question about your data.',

  // The one-tap fix beside a too-small memory.
  fixWorking: 'Working on it. This can take a minute…',
  fixSwitched: 'waivebot now uses the copy.',
  fixNotSwitched: 'I could not switch to the copy. Choose it yourself with "Use a different model".',
  fixFailed: 'That did not work, and nothing was changed.',

  pill: (left: number): string => `Finish setting up (${String(left)} left)`,
  pillDismiss: 'Dismiss',
  pillDismissLabel: 'Hide the setup reminder',
  emptyTitle: 'waivebot needs an AI model before it can answer',
  emptyBody: 'Setting one up takes about a minute. I will look for a model for you and check that it works.',
  emptyFinish: 'Finish setting up',
  emptySettings: 'Open Settings',
  noModelYet: 'No model yet',
  checklist: {
    model: 'Connect a model',
    health: 'Check it works',
    goal: 'Choose what to do first',
  },

  replay: 'Replay setup guide',
  replayHint: 'Shows the first-run guide again. Your models and keys stay as they are.',
  simpleMode: 'Simple mode',
  simpleModeHint: 'Hides technical details. Turn it off to see every option.',

  attachTooBig: (name: string): string =>
    `"${name}" is too big to attach. Files up to 200 KB work for now.`,
  attachWrongType: (name: string): string =>
    `I can't read "${name}" yet. For now these work: txt, md, csv, json, eml and log files.`,
  attachUnreadable: (name: string): string => `I could not read "${name}". Please try again.`,
  attachPasteTooBig: 'That text is too long to attach. Up to 200 KB works for now.',
  attachTooMany: (name: string, max: number): string =>
    `"${name}" was not attached. One message can carry up to ${String(max)} files.`,
  attachTotalTooBig: (name: string): string =>
    `"${name}" was not attached. The files in one message can add up to 1 MB.`,
  attachSeveralSkipped: (count: number, max: number): string =>
    `${String(count)} files were not attached. One message can carry up to ${String(max)} files and 1 MB in total.`,
  attachRemove: (name: string): string => `Remove ${name}`,
  attachPastedName: 'Pasted text',
  attachDropHint: 'Drop the file to attach it',
  attachmentSummary: (name: string): string => `Attached: ${name}`,
  attachments: (count: number): string => plural(count, '1 file attached', `${String(count)} files attached`),
  showDetails: 'Show details',

  attachPicture: 'Add a picture',
  pictureRemove: (name: string): string => `Remove ${name}`,
  pictureTooBig: (name: string): string => `"${name}" is too big to send. Pictures up to 4 MB work.`,
  pictureTooMany: (name: string, max: number): string =>
    `"${name}" was not added. One message can carry up to ${String(max)} pictures.`,
  pictureWrongType: (name: string): string => `I can't send "${name}". These picture types work: png, jpeg and webp.`,
  pictureUnreadable: (name: string): string => `I could not read "${name}". Please try again.`,
  picturesSent: (count: number): string => plural(count, 'With 1 picture', `With ${String(count)} pictures`),

  /** Offered once after the first reply; never a step before it. */
  folderCard: 'Give your bot a folder to work in',
  folderCardHint:
    'Your assistant can read and write files only inside the folder you choose. It asks before it changes anything.',
  folderPick: 'Choose a folder',
  folderSkip: 'Not now',
  folderDone: 'Done. Your assistant works in that folder from now on. You can change it under Bots.',
  folderFailed: 'I could not save that folder. You can choose one later under Bots.',
} as const;

/**
 * Plain wording for each problem the model check can report, by code. The
 * report's own message is shown when it has one; these cover a report that
 * arrives without wording, so a bare code never reaches the screen.
 */
export const PROBLEM_MESSAGES: Record<string, string> = {
  'not-implemented': 'The model check is not available yet. You can carry on and try the model yourself.',
  'model-unavailable': 'This model is no longer available. Pick another one.',
  'missing-key': 'No API key is saved for this provider. Open Settings and paste the key, then check again.',
  unreachable: 'The model did not answer. Make sure the app that runs it is open, then try again.',
  timeout: 'The model took too long to answer. It may still be loading. Try again in a moment.',
  auth: 'The provider did not accept the API key. Check the key in Settings.',
  billing: 'The provider refused the request because of the account balance or plan. Check your account with the provider.',
  'rate-limit': 'The provider is busy with too many requests. Wait a moment and try again.',
  overloaded: 'The model is busy right now. Try again shortly.',
  'server-error': "The model server reported an error of its own. Trying again is unlikely to help; check the server's log, or pick another model.",
  'model-not-found': 'The provider does not have this model any more. Pick another one.',
  'empty-reply': 'The model answered with nothing. Try again, or pick another model.',
  'no-reply': 'The model answered with nothing. Try again, or pick another model.',
  slow: 'This model answers slowly on this hardware. A smaller model will feel quicker.',
  'context-too-small':
    'The model is set up with too little memory for long tasks. Short chats work, but longer jobs may lose track.',
  'context-unknown': 'I could not check how much this model can remember. Short chats will still work.',
  'no-tool-calls': 'This model cannot use tools. It can chat, but it cannot carry out tasks for you.',
  'tool-calls-as-text':
    'This model tried to carry out a task, but the app that runs it passed the attempt on as plain words. It can chat, but it cannot carry out tasks for you yet.',
  'tool-calls-unknown': 'I could not confirm that this model can use tools. Chat will still work.',
  aborted: 'The check was stopped before it finished. Try again.',
  cancelled: 'The check was stopped before it finished. Try again.',
  refusal: 'The model declined to answer the test question. Try again, or pick another model.',
  'bad-request': 'The model did not understand the test question. Pick another model, or try again later.',
  'tool-check-incomplete': 'I could not finish checking whether this model can use tools. Chat will still work.',
  'reply-cut-short': 'The model was still thinking when the short test ended. It should work in chat.',
  unknown: 'Something went wrong while checking the model. Try again.',
};

/** The text to show for a problem: the report's wording, else ours for the code, else a generic line. */
export function problemText(problem: { code: string; message?: string }): string {
  const own = problem.message?.trim() ?? '';
  if (own !== '') return own;
  return PROBLEM_MESSAGES[problem.code] ?? copy.genericProblem;
}

/** Whether the plain-HTTP sentence is shown: as soon as one of the models on offer is on the network and not on this PC (N4). */
export function offersNetworkModel(candidates: readonly { location: Where }[]): boolean {
  return candidates.some((candidate) => candidate.location === 'network');
}
