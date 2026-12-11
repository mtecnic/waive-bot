/**
 * Chromium, which draws the app's windows, has services of its own that call
 * out without being asked: it fetches spelling dictionaries, updates built-in
 * components, reports reliability figures, asks for the time, and more. The
 * app promises that with nothing set up but a model on this computer it
 * contacts nothing outside this computer, so these are switched off before
 * the first window exists.
 *
 * Found by recording every connection of a run (the SEC3 end-to-end test):
 * the page's text box had spell checking on, and Chromium then downloaded an
 * English dictionary from a Google server (redirector.gvt1.com), which also
 * made it test for IPv6 by opening a socket towards 2001:4860:4860::8888.
 *
 * Three things stop that. Spell checking is switched off for every session
 * (see `quietSession`). That alone does not stop the download: a session
 * looks for its dictionary when it is made, switched off or not. So in the
 * same turn the session is made Chromium is told its dictionaries are at a
 * file address that does not exist (`NO_DICTIONARY_URL`): the request is
 * turned away before a name is looked up. And the name of the server the
 * dictionaries come from is made unknown to Chromium (`host-resolver-rules`
 * below), as a second line. The rule alone was not enough: a request for
 * an unknown name still reaches Chromium's name resolver, and the resolver
 * tests for IPv6 (the socket towards 2001:4860:4860::8888) before it looks
 * at the name or at the rule. That was seen on a machine with IPv6, and in
 * Chromium's own log (`--log-net-log`) on one without. The other switches
 * are for services that were not seen calling out and must not start to.
 */

/** Where Chromium fetches spelling dictionaries (and its components) from. Never looked up, never contacted. */
export const DICTIONARY_HOSTS: readonly string[] = ['redirector.gvt1.com', '*.gvt1.com'];

export const QUIET_SWITCHES: readonly (readonly [name: string, value?: string])[] = [
  // Chromium's network code is told these names do not exist. It answers so itself, asking no name server.
  ['host-resolver-rules', DICTIONARY_HOSTS.map((host) => `MAP ${host} ~NOTFOUND`).join(', ')],
  // Chromium's own background requests (the updater's and the like).
  ['disable-background-networking'],
  // Built-in components are never updated from the network; they change with the app.
  ['disable-component-update'],
  // No reliability reports about the sites a window visited.
  ['disable-domain-reliability'],
  // No "ping" requests when a link with a ping attribute is followed (the bots' browser).
  ['no-pings'],
  // No account sync; the app has no browser account.
  ['disable-sync'],
  // No first-run or default-browser business.
  ['no-first-run'],
  ['no-default-browser-check'],
  [
    'disable-features',
    [
      // Hints about pages, fetched from a Google service.
      'OptimizationHints',
      // Looking for screens to cast to on the network.
      'MediaRouter',
      'DialMediaRouteProvider',
      // Asking a Google server what time it is.
      'NetworkTimeServiceQuerying',
      // A component fetched to check certificates' public logs.
      'CertificateTransparencyComponentUpdater',
      // Sending the shape of forms on a page to a server to learn how to fill them.
      'AutofillServerCommunication',
      // Offering to translate a page through a server.
      'Translate',
    ].join(','),
  ],
];

interface CommandLineLike {
  appendSwitch(name: string, value?: string): void;
}

/** Call before the app is ready: Chromium reads its switches once, at start. */
export function applyQuietSwitches(commandLine: CommandLineLike): void {
  for (const [name, value] of QUIET_SWITCHES) {
    if (value === undefined) commandLine.appendSwitch(name);
    else commandLine.appendSwitch(name, value);
  }
}

interface SpellCheckSessionLike {
  setSpellCheckerEnabled(enable: boolean): void;
  setSpellCheckerDictionaryDownloadURL?(url: string): void;
}

/**
 * Where Chromium is told its spelling dictionaries are: nowhere. It is a file address, not a web address, on
 * purpose: Chromium's network code does not serve files, so the request is turned away before a name is looked
 * up or a socket is opened. (A web address, even one on this computer such as http://127.0.0.1/, goes through
 * Chromium's name resolver, and that is what sets off its test for IPv6: seen in a recording.)
 */
export const NO_DICTIONARY_URL = 'file:///waivebot-fetches-no-dictionaries/';

/**
 * Whether spell checking stays on. Only on macOS, where the system's own
 * checker does the work and nothing is fetched. Elsewhere Chromium checks
 * with dictionaries it downloads from a Google server the first time a text
 * box is used, so there it is off: no red underlines, and no request.
 */
export function spellCheckStaysOn(platform: NodeJS.Platform): boolean {
  return platform === 'darwin';
}

/** For every session the app makes (its own page, the bots' browser, the hidden helpers). */
export function quietSession(target: SpellCheckSessionLike, platform: NodeJS.Platform = process.platform): void {
  if (spellCheckStaysOn(platform)) return;
  try {
    // First, and in the same turn in which the session was made: a new session looks on disk for its dictionary
    // and then fetches it, switched off or not, and the place it fetches from is read at that moment. The
    // setting is one for the whole program, so every later session has it from the start.
    target.setSpellCheckerDictionaryDownloadURL?.(NO_DICTIONARY_URL);
  } catch {
    // Not offered by this session: the rule in QUIET_SWITCHES still keeps the dictionary server unknown.
  }
  try {
    target.setSpellCheckerEnabled(false);
  } catch {
    // A session that cannot take the setting has no spell checker to switch off.
  }
}
