import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTestOverrides, relayTestSwitches } from '../../src/main/testOverrides';

const ENV = {
  WAIVEBOT_USER_DATA: '/tmp/profile',
  WAIVEBOT_TEST_SCAN_TARGETS: JSON.stringify({ subnets: [], extraHosts: ['127.0.0.1'], ports: [18080] }),
  WAIVEBOT_TEST_DISCORD_API: 'http://127.0.0.1:9000/api/',
};

describe('readTestOverrides', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads all three in a development build', () => {
    expect(readTestOverrides(ENV, false)).toEqual({
      userDataDir: '/tmp/profile',
      host: {
        scanTargets: { subnets: [], extraHosts: ['127.0.0.1'], ports: [18080] },
        discordApiBase: 'http://127.0.0.1:9000/api',
      },
    });
  });

  it('ignores every one of them in a packaged build', () => {
    expect(readTestOverrides(ENV, true)).toEqual({ host: {} });
  });

  it('is empty when nothing is set', () => {
    expect(readTestOverrides({}, false)).toEqual({ host: {} });
    expect(readTestOverrides({ WAIVEBOT_USER_DATA: '' }, false)).toEqual({ host: {} });
  });

  it('drops malformed scan targets', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(readTestOverrides({ WAIVEBOT_TEST_SCAN_TARGETS: '{not json' }, false).host).toEqual({});
    expect(readTestOverrides({ WAIVEBOT_TEST_SCAN_TARGETS: '{"ports":[99999]}' }, false).host).toEqual({});
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('redirects a provider only to an http loopback stand-in', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const good = { 'https://api.openai.com/v1': 'http://127.0.0.1:9100/v1' };
    expect(readTestOverrides({ WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify(good) }, false).host).toEqual({
      providerBaseUrls: good,
    });
    expect(readTestOverrides({ WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify(good) }, true).host).toEqual({});
    for (const to of ['https://evil.example/v1', 'http://192.168.1.9:9100/v1', 'https://127.0.0.1:9100/v1']) {
      const env = { WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify({ 'https://api.openai.com/v1': to }) };
      expect(readTestOverrides(env, false).host).toEqual({});
    }
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('accepts a mock of the site the versions are published on only on loopback over http', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const urls = ['https://github.example/', 'http://192.168.1.5:9000', 'https://127.0.0.1:9000', 'nonsense'];
    for (const url of urls) expect(readTestOverrides({ WAIVEBOT_TEST_RELEASES: url }, false).releasesOrigin, url).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(urls.length);
    expect(readTestOverrides({ WAIVEBOT_TEST_RELEASES: 'http://127.0.0.1:9300/' }, false).releasesOrigin).toBe('http://127.0.0.1:9300');
  });

  it('accepts a mock Discord server only on loopback over http', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const url of ['https://discord.example/api', 'http://192.168.1.5:9000', 'https://127.0.0.1:9000', 'nonsense']) {
      expect(readTestOverrides({ WAIVEBOT_TEST_DISCORD_API: url }, false).host).toEqual({});
    }
    expect(warn).toHaveBeenCalledTimes(4);
  });

  const HOST = {
    streamTimeouts: { firstOutputMs: 200, stallMs: 300, wallClockMs: 1000 },
    retryDelaysMs: [0, 5],
    schedulerTickMs: 50,
    carryOn: { gatherMs: 50, startMs: 50 },
    ssrfTestHosts: { 'example.test': '127.0.0.1:18081' },
    forceRunner: 'restricted-process',
    disableSqlite: true,
    subagentTimeoutMs: 500,
  };

  it('reads the host overrides from one JSON document', () => {
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify(HOST) }, false).host).toEqual(HOST);
  });

  it('takes a pretended PC for the model download, and no address with it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const read = (modelDownload: unknown): unknown => readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ modelDownload }) }, false).host;
    const full = { modelDownload: { memoryBytes: 16 * 1024 ** 3, freeBytes: 5, stallMs: 50 } };
    expect(read(full.modelDownload)).toEqual(full);
    expect(read({ memoryBytes: -1 })).toEqual({});
    expect(read({ rootUrl: 'http://127.0.0.1:1' })).toEqual({});
    // An installed app takes none of it.
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify(full) }, true).host).toEqual({});
  });

  it('takes shorter waits for finding memory by meaning, and nothing else about it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const full = { memoryMeaning: { startMs: 0, changeMs: 10, retryMs: 200 } };
    const read = (memoryMeaning: unknown): unknown => readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ memoryMeaning }) }, false).host;
    expect(read(full.memoryMeaning)).toEqual(full);
    expect(read({ startMs: -1 })).toEqual({});
    expect(read({ url: 'http://127.0.0.1:1' })).toEqual({});
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify(full) }, true).host).toEqual({});
  });

  it('drops the whole host document when any part of it is wrong', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bad: unknown[] = [
      '{not json',
      { ...HOST, forceRunner: 'windows-sandbox' },
      // The stand-in for a public host must be on this machine.
      { ssrfTestHosts: { 'example.test': '10.0.0.5:80' } },
      { ssrfTestHosts: { 'example.test': 'evil.example:80' } },
      // Not part of this document: these have their own, separately checked variables.
      { providerBaseUrls: { 'https://api.openai.com/v1': 'https://evil.example/v1' } },
      { discordApiBase: 'https://evil.example' },
      { unknownKey: true },
    ];
    for (const value of bad) {
      const raw = typeof value === 'string' ? value : JSON.stringify(value);
      expect(readTestOverrides({ WAIVEBOT_TEST_HOST: raw }, false).host).toEqual({});
    }
    expect(warn).toHaveBeenCalledTimes(bad.length);
  });

  it('reads the main-side overrides', () => {
    const env = {
      WAIVEBOT_TEST_APPROVAL_EXPIRY_MS: '1500',
      WAIVEBOT_TEST_LEARN_GAP_MS: '0',
      WAIVEBOT_TEST_PICK_FOLDER: '/tmp/picked',
      WAIVEBOT_TEST_DOCUMENTS: '/tmp/documents',
    };
    expect(readTestOverrides(env, false)).toEqual({
      host: {},
      approvalExpiryMs: 1500,
      learnGapMs: 0,
      pickFolder: '/tmp/picked',
      documentsDir: '/tmp/documents',
    });
  });

  it('refuses a gap between counted answers that is not a sensible number of milliseconds', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const raw of ['never', '-1', '1.5', '60001']) {
      expect(readTestOverrides({ WAIVEBOT_TEST_LEARN_GAP_MS: raw }, false)).toEqual({ host: {} });
    }
    expect(warn).toHaveBeenCalledTimes(4);
    expect(readTestOverrides({ WAIVEBOT_TEST_LEARN_GAP_MS: '250' }, false)).toEqual({ host: {}, learnGapMs: 250 });
    expect(readTestOverrides({ WAIVEBOT_TEST_LEARN_GAP_MS: '250' }, true)).toEqual({ host: {} });
  });

  it('refuses an approval expiry that is not a sensible number of milliseconds', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const raw of ['soon', '0', '-5', '1.5', '999999999999']) {
      expect(readTestOverrides({ WAIVEBOT_TEST_APPROVAL_EXPIRY_MS: raw }, false)).toEqual({ host: {} });
    }
    expect(warn).toHaveBeenCalledTimes(5);
  });

  /** Every variable the app knows, each set to a value a development build accepts. */
  const EVERYTHING: Record<string, string> = {
    ...ENV,
    WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify({ 'https://api.openai.com/v1': 'http://127.0.0.1:9100/v1' }),
    WAIVEBOT_TEST_HOST: JSON.stringify(HOST),
    WAIVEBOT_TEST_APPROVAL_EXPIRY_MS: '1500',
    WAIVEBOT_TEST_PICK_FOLDER: '/tmp/picked',
    WAIVEBOT_TEST_DOCUMENTS: '/tmp/documents',
  };

  it('a packaged build ignores each override on its own and all of them together', () => {
    // Guards the test itself: every one of these does something in a development build.
    for (const [name, value] of Object.entries(EVERYTHING)) {
      expect(readTestOverrides({ [name]: value }, false), name).not.toEqual({ host: {} });
      expect(readTestOverrides({ [name]: value }, true), name).toEqual({ host: {} });
    }
    expect(readTestOverrides(EVERYTHING, true)).toEqual({ host: {} });
  });
});

describe('readTestOverrides: mail, sign-in, parser and file-pick switches', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const MAIL_HOST = {
    mailApiBases: { gmail: 'http://127.0.0.1:9101', graph: 'http://localhost:9102/v1.0', googleCalendar: 'http://127.0.0.1:9103' },
    mailTestHosts: { 'imap.example.test': '127.0.0.1:1993', 'smtp.example.test': '127.0.0.1:1465' },
    mailTestCaFile: '/tmp/test-ca.pem',
    mailPollMs: 200,
  };
  const OAUTH = {
    endpoints: {
      google: { authUrl: 'http://127.0.0.1:9200/auth', tokenUrl: 'http://127.0.0.1:9200/token', revokeUrl: 'http://127.0.0.1:9200/revoke', userinfoUrl: 'http://127.0.0.1:9200/userinfo' },
      microsoft: { authUrl: 'http://localhost:9201/authorize', tokenUrl: 'http://localhost:9201/token', userinfoUrl: 'http://localhost:9201/me' },
      quickbooks: { authUrl: 'http://127.0.0.1:9202/authorize', tokenUrl: 'http://127.0.0.1:9202/token', revokeUrl: 'http://127.0.0.1:9202/revoke' },
    },
    browser: 'fetch',
  };

  it('reads them in a development build', () => {
    const out = readTestOverrides(
      {
        WAIVEBOT_TEST_HOST: JSON.stringify(MAIL_HOST),
        WAIVEBOT_TEST_OAUTH: JSON.stringify(OAUTH),
        WAIVEBOT_TEST_PARSER: JSON.stringify({ wallMs: 500, heapMb: 64 }),
        WAIVEBOT_TEST_PICK_FILE: '/tmp/openapi.json',
      },
      false,
    );
    expect(out).toEqual({ host: MAIL_HOST, oauth: OAUTH, parser: { wallMs: 500, heapMb: 64 }, pickFile: '/tmp/openapi.json' });
  });

  it('ignores every one of them in a packaged build', () => {
    const env = {
      WAIVEBOT_TEST_HOST: JSON.stringify(MAIL_HOST),
      WAIVEBOT_TEST_OAUTH: JSON.stringify(OAUTH),
      WAIVEBOT_TEST_PARSER: JSON.stringify({ wallMs: 500 }),
      WAIVEBOT_TEST_PICK_FILE: '/tmp/openapi.json',
    };
    expect(readTestOverrides(env, true)).toEqual({ host: {} });
  });

  it('drops the whole host document when a mail stand-in is not plain http on this machine', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const gmail of ['https://127.0.0.1:9101', 'http://gmail.example.test', 'http://10.0.0.5:9101', 'http://127.0.0.1.evil.test:9101']) {
      const out = readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ ...MAIL_HOST, mailApiBases: { gmail }, schedulerTickMs: 50 }) }, false);
      expect(out.host, gmail).toEqual({});
    }
    for (const target of ['10.0.0.5:993', 'imap.gmail.com:993', '127.0.0.1']) {
      const out = readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ mailTestHosts: { 'imap.example.test': target } }) }, false);
      expect(out.host, target).toEqual({});
    }
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ mailPollMs: 10 }) }, false).host).toEqual({});
    expect(warn).toHaveBeenCalled();
  });

  it('accepts sign-in stand-ins only on this machine over plain http, and only in the documented shape', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bad = [
      { endpoints: { google: { ...OAUTH.endpoints.google, tokenUrl: 'https://oauth2.googleapis.com/token' } } },
      { endpoints: { google: { ...OAUTH.endpoints.google, tokenUrl: 'http://attacker.example/token' } } },
      { endpoints: { microsoft: { ...OAUTH.endpoints.microsoft, authUrl: 'https://localhost:9201/authorize' } } },
      { endpoints: { google: { authUrl: 'http://127.0.0.1:1/a' } } },
      { endpoints: { quickbooks: { ...OAUTH.endpoints.quickbooks, tokenUrl: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer' } } },
      { endpoints: { quickbooks: { ...OAUTH.endpoints.quickbooks, revokeUrl: 'http://10.0.0.5/revoke' } } },
      { browser: 'chrome' },
      { endpoints: {}, somethingElse: true },
      'not an object',
    ];
    for (const value of bad) expect(readTestOverrides({ WAIVEBOT_TEST_OAUTH: JSON.stringify(value) }, false).oauth, JSON.stringify(value)).toBeUndefined();
    expect(readTestOverrides({ WAIVEBOT_TEST_OAUTH: '{not json' }, false).oauth).toBeUndefined();
    expect(readTestOverrides({ WAIVEBOT_TEST_OAUTH: JSON.stringify({ browser: 'fetch' }) }, false).oauth).toEqual({ browser: 'fetch' });
    expect(warn).toHaveBeenCalled();
  });

  it('accepts parser limits only as bounded whole numbers', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const value of [{ wallMs: 1 }, { heapMb: 1 }, { wallMs: 500.5 }, { wallMs: 500, cpu: 1 }, { wallMs: '500' }]) {
      expect(readTestOverrides({ WAIVEBOT_TEST_PARSER: JSON.stringify(value) }, false).parser, JSON.stringify(value)).toBeUndefined();
    }
    expect(warn).toHaveBeenCalled();
  });
});

describe('readTestOverrides: messaging, search, the model runner, the browser and the importer (phase 2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const HOST = {
    telegramApiBase: 'http://127.0.0.1:9301',
    slackApiBase: 'http://localhost:9302',
    googleSheetsApiBase: 'http://127.0.0.1:9306',
    quickbooksApiBase: 'http://127.0.0.1:9307',
    searchApiBases: { brave: 'http://127.0.0.1:9303', tavily: 'http://127.0.0.1:9304' },
    managedRuntime: { downloadBase: 'http://127.0.0.1:9305', cataloguePath: '/tmp/catalogue.json', nodeBinary: true },
    gatewayPollMs: 20,
    folderPollMs: 25,
    mcpConnectTimeoutMs: 500,
    readinessDelayMs: 0,
  };
  const host = (document: unknown): ReturnType<typeof readTestOverrides>['host'] => readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify(document) }, false).host;

  it('reads each of them in a development build', () => {
    expect(host(HOST)).toEqual(HOST);
    // One at a time: none depends on another being there.
    for (const [key, value] of Object.entries(HOST)) expect(host({ [key]: value }), key).toEqual({ [key]: value });
    // A trailing slash on a platform's address is taken off, as it is for Discord.
    expect(host({ telegramApiBase: 'http://127.0.0.1:9301/', slackApiBase: 'http://127.0.0.1:9302/api/' })).toEqual({ telegramApiBase: 'http://127.0.0.1:9301', slackApiBase: 'http://127.0.0.1:9302/api' });
    expect(readTestOverrides({ WAIVEBOT_TEST_BROWSER: '{"allowLoopback":true}' }, false)).toEqual({ host: {}, browser: { allowLoopback: true } });
    expect(readTestOverrides({ WAIVEBOT_TEST_IMPORT_HOMES: JSON.stringify({ hermes: '/tmp/hermes', openclaw: '/tmp/openclaw' }) }, false)).toEqual({ host: {}, importHomes: { hermes: '/tmp/hermes', openclaw: '/tmp/openclaw' } });
    expect(readTestOverrides({ WAIVEBOT_TEST_IMPORT_HOMES: '{"hermes":"/tmp/hermes"}' }, false).importHomes).toEqual({ hermes: '/tmp/hermes' });
  });

  it('a packaged build ignores every one of them, each on its own and all together', () => {
    const env = { WAIVEBOT_TEST_HOST: JSON.stringify(HOST), WAIVEBOT_TEST_BROWSER: '{"allowLoopback":true}', WAIVEBOT_TEST_IMPORT_HOMES: '{"hermes":"/tmp/hermes"}' };
    expect(readTestOverrides(env, true)).toEqual({ host: {} });
    for (const [name, value] of Object.entries(env)) expect(readTestOverrides({ [name]: value }, true), name).toEqual({ host: {} });
    for (const [key, value] of Object.entries(HOST)) expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ [key]: value }) }, true), key).toEqual({ host: {} });
  });

  it('drops the whole host document when an address a token, a key or a download would go to is not plain http on this machine', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bad = ['https://api.telegram.org', 'http://192.168.1.9:9301', 'https://127.0.0.1:9301', 'http://evil.example'];
    for (const url of bad) {
      // The bot token is sent to these two.
      expect(host({ ...HOST, telegramApiBase: url }), url).toEqual({});
      expect(host({ ...HOST, slackApiBase: url }), url).toEqual({});
      // A Google token is sent here.
      expect(host({ ...HOST, googleSheetsApiBase: url }), url).toEqual({});
      // An Intuit token is sent here.
      expect(host({ ...HOST, quickbooksApiBase: url }), url).toEqual({});
      // A search key is sent here.
      expect(host({ ...HOST, searchApiBases: { brave: url } }), url).toEqual({});
      // The runner's program would be fetched from here and started.
      expect(host({ ...HOST, managedRuntime: { downloadBase: url } }), url).toEqual({});
    }
    expect(warn).toHaveBeenCalledTimes(bad.length * 6);
  });

  it('drops a document, a browser switch or import homes that are not in the documented shape', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(host({ ...HOST, managedRuntime: { downloadBase: 'http://127.0.0.1:9305', runAs: 'root' } })).toEqual({});
    expect(host({ ...HOST, searchApiBases: { google: 'http://127.0.0.1:9303' } })).toEqual({});
    expect(host({ ...HOST, gatewayPollMs: 0 })).toEqual({});
    expect(host({ ...HOST, somethingElse: true })).toEqual({});
    // The browser switch can only be the one thing it is for; it cannot name hosts or switch a check off by another name.
    for (const raw of ['{"allowLoopback":false}', '{"allowLoopback":true,"allowPrivate":true}', '{"allowedHosts":["evil.example"]}', 'true', '{not json']) {
      expect(readTestOverrides({ WAIVEBOT_TEST_BROWSER: raw }, false).browser, raw).toBeUndefined();
    }
    for (const raw of ['{"hermes":""}', '{"chatgpt":"/tmp/x"}', '["/tmp/x"]']) expect(readTestOverrides({ WAIVEBOT_TEST_IMPORT_HOMES: raw }, false).importHomes, raw).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(4 + 5 + 3);
  });

  it('the host tap is one fixed switch, and a packaged build ignores it', () => {
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST_TAP: '1' }, false)).toEqual({ host: {}, hostTap: true });
    for (const raw of ['0', 'true', 'yes', '']) expect(readTestOverrides({ WAIVEBOT_TEST_HOST_TAP: raw }, false), raw).toEqual({ host: {} });
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST_TAP: '1' }, true)).toEqual({ host: {} });
  });

  it('phase 3: the programs the host starts, and its shortened waits, travel in the host document and are ignored when packaged', () => {
    const phase3 = { programPaths: { git: '/usr/bin/git', docker: '/tmp/mock-docker.mjs' }, engineTimeoutMs: 500, worktreeStaleMs: 0, imapIdleRefreshMs: 100, flowRetryDelayMs: 0 };
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify(phase3) }, false).host).toEqual(phase3);
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify(phase3) }, true)).toEqual({ host: {} });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // A program is named by its full path: a bare name would be whatever PATH makes of it.
    for (const programPaths of [{ git: 'git' }, { docker: './docker' }, { git: '../../bin/git' }, { ssh: '/usr/bin/ssh' }]) {
      expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ ...phase3, programPaths }) }, false).host, JSON.stringify(programPaths)).toEqual({});
    }
    expect(readTestOverrides({ WAIVEBOT_TEST_HOST: JSON.stringify({ engineTimeoutMs: 1 }) }, false).host).toEqual({});
    expect(warn).toHaveBeenCalledTimes(5);
  });

  it('phase 3: a scripted desktop is named by the full path of its scenario file, and a packaged build has none', () => {
    const env = { WAIVEBOT_TEST_DESKTOP: JSON.stringify({ fake: '/tmp/desktop-scenario.json' }) };
    expect(readTestOverrides(env, false)).toEqual({ host: {}, desktop: { fake: '/tmp/desktop-scenario.json' } });
    expect(readTestOverrides(env, true)).toEqual({ host: {} });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const raw of ['{"fake":"scenario.json"}', '{"fake":""}', '{"fake":"/tmp/x.json","driver":"real"}', '{"real":true}', 'true', '{not json']) {
      expect(readTestOverrides({ WAIVEBOT_TEST_DESKTOP: raw }, false).desktop, raw).toBeUndefined();
    }
    expect(warn).toHaveBeenCalledTimes(6);
  });

  it('phase 3: a relay exists only as a mock on this computer in a test build; a packaged build cannot be given one', () => {
    const key = 'ab'.repeat(32);
    const env = { WAIVEBOT_TEST_RELAY: JSON.stringify({ url: 'ws://127.0.0.1:9400', licenceKeys: [key] }) };
    expect(readTestOverrides(env, false)).toEqual({ host: {}, relay: { url: 'ws://127.0.0.1:9400', licenceKeys: [key] } });
    expect(readTestOverrides({ WAIVEBOT_TEST_RELAY: JSON.stringify({ url: 'ws://localhost:9400/relay' }) }, false).relay).toEqual({ url: 'ws://localhost:9400/relay', licenceKeys: [] });
    expect(readTestOverrides(env, true)).toEqual({ host: {} });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bad = [
      // Anywhere but this computer, and anything but plain ws on it.
      { url: 'wss://relay.example.com' },
      { url: 'ws://relay.example.com:9400' },
      { url: 'ws://192.168.1.9:9400' },
      { url: 'wss://127.0.0.1:9400' },
      { url: 'http://127.0.0.1:9400' },
      { url: 'ws://127.0.0.1:9400', licenceKeys: ['not-hex'] },
      { url: 'ws://127.0.0.1:9400', features: { remoteApprovals: true } },
      { licenceKeys: [key] },
    ];
    for (const value of bad) expect(readTestOverrides({ WAIVEBOT_TEST_RELAY: JSON.stringify(value) }, false).relay, JSON.stringify(value)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(bad.length);
  });

  it('the picker switches answer every new picker, and are still ignored when packaged', () => {
    const env = { WAIVEBOT_TEST_PICK_FOLDER: '/tmp/a-skill', WAIVEBOT_TEST_PICK_FILE: '/tmp/llama-server', WAIVEBOT_TEST_PICK_BACKUP: '/tmp/a.waivebackup' };
    expect(readTestOverrides(env, false)).toEqual({ host: {}, pickFolder: '/tmp/a-skill', pickFile: '/tmp/llama-server', pickBackup: '/tmp/a.waivebackup' });
    expect(readTestOverrides(env, true)).toEqual({ host: {} });
  });
});

describe('every test switch, taken from the source itself (phase 3 integration)', () => {
  // One valid value for each variable the app reads. A variable added to the source without an entry here fails
  // the first test below, so a new switch cannot ship without the packaged-build check covering it.
  const SAMPLES: Record<string, string> = {
    WAIVEBOT_USER_DATA: '/tmp/profile',
    WAIVEBOT_TEST_SCAN_TARGETS: JSON.stringify({ subnets: [], extraHosts: ['127.0.0.1'], ports: [18080] }),
    WAIVEBOT_TEST_DISCORD_API: 'http://127.0.0.1:9000/api/',
    WAIVEBOT_TEST_APPROVAL_EXPIRY_MS: '500',
    WAIVEBOT_TEST_BACKGROUND: JSON.stringify({ tray: 'fake', packagedUi: true }),
    WAIVEBOT_TEST_BROWSER: JSON.stringify({ allowLoopback: true, failStartupCheck: true }),
    WAIVEBOT_TEST_CONTAINER_CHECK: '/tmp/e2e/container-check.json',
    WAIVEBOT_TEST_DESKTOP: JSON.stringify({ fake: '/tmp/scenario.json' }),
    WAIVEBOT_TEST_DOCUMENTS: '/tmp/documents',
    WAIVEBOT_TEST_HOST: JSON.stringify({ programPaths: { git: '/usr/bin/git', docker: '/usr/bin/docker' }, engineTimeoutMs: 500, worktreeStaleMs: 1000, imapIdleRefreshMs: 500, flowRetryDelayMs: 10 }),
    WAIVEBOT_TEST_HOST_TAP: '1',
    WAIVEBOT_TEST_IMPORT_HOMES: JSON.stringify({ hermes: '/tmp/hermes' }),
    WAIVEBOT_TEST_LEARN_GAP_MS: '250',
    WAIVEBOT_TEST_OAUTH: JSON.stringify({ browser: 'fetch' }),
    WAIVEBOT_TEST_PARSER: JSON.stringify({ wallMs: 500 }),
    WAIVEBOT_TEST_PICK_FILE: '/tmp/picked.txt',
    WAIVEBOT_TEST_PICK_BACKUP: '/tmp/picked.waivebackup',
    WAIVEBOT_TEST_PICK_FOLDER: '/tmp/picked',
    WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify({ 'https://api.openai.com/v1': 'http://127.0.0.1:9100/v1' }),
    WAIVEBOT_TEST_RELEASES: 'http://127.0.0.1:9300/',
    WAIVEBOT_TEST_RELAY: JSON.stringify({ url: 'ws://127.0.0.1:9400', licenceKeys: ['ab'.repeat(32)], features: { mailPush: true, inboundWebhooks: true } }),
  };
  /** Read where its cipher is chosen, guarded there by the same "not packaged" test; see safeStorageCipher.ts. */
  const ELSEWHERE = ['WAIVEBOT_TEST_INSECURE_VAULT'];

  const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []));
  const SRC = join(__dirname, '..', '..', 'src');

  it('knows every WAIVEBOT_ variable the source reads', () => {
    const read = new Set<string>();
    for (const file of sourceFiles(SRC)) for (const match of readFileSync(file, 'utf8').matchAll(/env(?:\.|\[')(WAIVEBOT_[A-Z0-9_]+)/g)) read.add(match[1] as string);
    expect([...read].sort()).toEqual([...Object.keys(SAMPLES), ...ELSEWHERE].sort());
    // The one read outside the reader is behind its own packaged-build test.
    expect(readFileSync(join(SRC, 'main', 'safeStorageCipher.ts'), 'utf8')).toMatch(/!app\.isPackaged && process\.env\.WAIVEBOT_TEST_INSECURE_VAULT === '1'/);
  });

  it('each sample is taken in a development build (so the next test proves something), and a packaged build ignores each one alone and all together', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const [name, value] of Object.entries(SAMPLES)) {
      expect(readTestOverrides({ [name]: value }, false), `${name} in development`).not.toEqual({ host: {} });
      expect(readTestOverrides({ [name]: value }, true), `${name} when packaged`).toEqual({ host: {} });
    }
    expect(readTestOverrides(SAMPLES, true)).toEqual({ host: {} });
    expect(relayTestSwitches(readTestOverrides(SAMPLES, true).relay)).toEqual({});
  });

  it('the shared check of the Windows command container is taken only as a full path, and then believed without a second check', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(readTestOverrides({ WAIVEBOT_TEST_CONTAINER_CHECK: 'C:\\Temp\\wb\\check.json' }, false).host.containerCheck).toEqual({ file: 'C:\\Temp\\wb\\check.json', trust: true });
    expect(readTestOverrides({ WAIVEBOT_TEST_CONTAINER_CHECK: '/tmp/wb/check.json' }, false).host.containerCheck).toEqual({ file: '/tmp/wb/check.json', trust: true });
    expect(readTestOverrides({ WAIVEBOT_TEST_CONTAINER_CHECK: 'check.json' }, false).host.containerCheck).toBeUndefined();
    expect(readTestOverrides({ WAIVEBOT_TEST_CONTAINER_CHECK: 'C:\\Temp\\wb\\check.json' }, true).host.containerCheck).toBeUndefined();
  });
});
