import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Folder boundaries are the security model in miniature: the renderer is
// untrusted UI, preload is the only bridge, shared is pure contract code that
// must load in every process. Each block below sets no-restricted-imports once
// per folder because flat config replaces (not merges) a rule's options.

const ELECTRON = {
  group: ['electron', 'electron/*'],
  message: 'Electron APIs are only available to main and preload.',
};
const NODE_BUILTINS = {
  group: ['node:*'],
  message: 'The renderer is sandboxed; ask main through the preload bridge instead.',
};

/**
 * Matches a sibling src folder reached by climbing out with '../'. A regex
 * rather than a glob so that same-folder files that merely share the name
 * (the renderer's own './main' entry) are not caught.
 */
const folder = (name, message) => ({
  regex: `^(\\.\\./)+(src/)?${name}(/|$)`,
  message,
});

const CHILD_PROCESS = {
  group: ['node:child_process', 'child_process'],
  message:
    'Processes are started only by the command runner in src/agent-host/sandbox, where every bound (timeout, output cap, scrubbed environment, containment) is applied.',
};

/**
 * Starting a process by a route the import rule cannot see (a dynamic import,
 * require, or the built-in module lookup).
 */
const NO_PROCESS_SPAWN = [
  {
    selector: "ImportExpression[source.value=/^(node:)?child_process$/]",
    message: CHILD_PROCESS.message,
  },
  {
    selector: "CallExpression[callee.name='require'][arguments.0.value=/^(node:)?child_process$/]",
    message: CHILD_PROCESS.message,
  },
  {
    selector: "CallExpression[callee.property.name='getBuiltinModule'][arguments.0.value=/^(node:)?child_process$/]",
    message: CHILD_PROCESS.message,
  },
];

/**
 * Message content is text or a list of parts. A string method called on it
 * directly works until the first picture arrives; `textOf` works always.
 * (`.length` is the one that compiles for both shapes and means something
 * different for each, so the type checker alone does not catch it.)
 */
const NO_RAW_CONTENT = [
  {
    selector:
      "MemberExpression[property.name=/^(length|split|trim|slice|substring|startsWith|endsWith|includes|indexOf|match|replace|toLowerCase)$/][object.type='MemberExpression'][object.property.name='content']",
    message: "Read message content through textOf() from shared/events: it may be a list of parts, not a string.",
  },
];

/** On Linux what Electron's `shell` opens is opened by a program from the owner's PATH, which may name a folder a bot can change. */
const NO_RAW_OPEN = [
  {
    selector: [
      "ImportDeclaration[source.value='electron'] ImportSpecifier[imported.name='shell']",
      "ExportNamedDeclaration[source.value='electron'] ExportSpecifier[local.name='shell']",
      'MemberExpression[object.name=/electron/i][property.name="shell"]',
      'MemberExpression[object.name=/electron/i][property.value="shell"]',
      "MemberExpression[object.property.name='shell'][property.name=/^(openExternal|openPath|showItemInFolder|trashItem)$/]",
      'VariableDeclarator[init.name=/electron/i] > ObjectPattern > Property[key.name="shell"]',
      "VariableDeclarator[init.argument.source.value='electron'] > ObjectPattern > Property[key.name='shell']",
    ].join(', '),
    message: 'Open a web page with openWebPage() from main/openWebPage.ts: it keeps the folders of the bots off PATH.',
  },
];

const restrict = (files, patterns, extra = {}) => ({
  files,
  ...(extra.ignores ? { ignores: extra.ignores } : {}),
  rules: {
    'no-restricted-imports': ['error', { patterns }],
    ...(extra.syntax ? { 'no-restricted-syntax': ['error', ...extra.syntax] } : {}),
  },
});

export default tseslint.config(
  {
    ignores: [
      'out/**',
      'dist/**',
      'release/**',
      'node_modules/**',
      // Separate working copies of this repository that tools keep beside it; each is linted in its own checkout.
      '.claude/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
  },
  {
    // Setup scripts run under plain Node.
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly', fetch: 'readonly', URL: 'readonly', AbortSignal: 'readonly' } },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'test/**/*.{ts,tsx}', '*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
    },
  },
  restrict(
    ['src/renderer/**'],
    [
      folder('main', 'The renderer must not import main-process code.'),
      folder('preload', 'The renderer reaches preload only through the window bridge.'),
      folder('agent-host', 'The renderer must not import agent-host code.'),
      folder('providers', 'Provider adapters run in the agent host, never in the renderer.'),
      ELECTRON,
      NODE_BUILTINS,
    ],
    {
      // Model output, file content and web pages are data. React escapes text
      // by default; this closes the one door that would treat it as markup.
      syntax: [
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: 'Model and file text is data, never markup. Render it as text.',
        },
        {
          selector: "Property[key.name='dangerouslySetInnerHTML']",
          message: 'Model and file text is data, never markup. Render it as text.',
        },
        {
          selector: "MemberExpression[property.name=/^(innerHTML|outerHTML)$/]",
          message: 'Model and file text is data, never markup. Render it as text.',
        },
      ],
    },
  ),
  // The image worker is a page like any other: no Node, no Electron, nothing from the other processes.
  restrict(
    ['src/renderer/src/imageWorker/**'],
    [
      folder('main', 'The renderer must not import main-process code.'),
      folder('preload', 'The renderer reaches preload only through the window bridge.'),
      folder('agent-host', 'The renderer must not import agent-host code.'),
      folder('providers', 'Provider adapters run in the agent host, never in the renderer.'),
      ELECTRON,
      NODE_BUILTINS,
    ],
    {
      syntax: [
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: 'Model and file text is data, never markup. Render it as text.',
        },
        {
          selector: "Property[key.name='dangerouslySetInnerHTML']",
          message: 'Model and file text is data, never markup. Render it as text.',
        },
        {
          selector: "MemberExpression[property.name=/^(innerHTML|outerHTML)$/]",
          message: 'Model and file text is data, never markup. Render it as text.',
        },
      ],
    },
  ),
  // The parser child reads hostile files. It may compute and nothing else: no files, no network, no processes,
  // no Electron, and none of the app's other code. An allow-list by negation, like the preload rule.
  restrict(
    ['src/parser-child/**'],
    [
      {
        regex: '^(?!unpdf$)(?!node:(zlib|crypto|buffer|util|string_decoder)$)(?!\\./)(?!(\\.\\./)+shared(/|$))',
        message:
          "The parser child may import only its own files, ../shared, 'unpdf' and node:zlib, node:crypto, node:buffer, node:util, node:string_decoder. It reads hostile files and must not be able to reach a file, the network or a process.",
      },
      {
        // Climbing out of the folder to anything but shared.
        regex: '^(\\.\\./)+(?!shared(/|$))',
        message: 'The parser child must not import any other part of the app.',
      },
    ],
    {
      syntax: [
        {
          selector: "ImportExpression[source.value=/^(?!unpdf$)(?!\\.)/]",
          message: 'The parser child loads nothing at run time beyond its own files and unpdf.',
        },
        {
          selector: "CallExpression[callee.name='require']",
          message: 'The parser child loads nothing by require.',
        },
        {
          selector: "CallExpression[callee.property.name='getBuiltinModule']",
          message: 'The parser child must not look up built-in modules at run time.',
        },
      ],
    },
  ),
  restrict(
    ['src/preload/**'],
    [
      {
        // Allow-list by negation: anything that is not 'electron' or a path
        // into ../shared would widen what the bridge script can pull in.
        regex: '^(?!electron$)(?!(\\.\\./)+shared(/|$))',
        message: "Preload may import only 'electron' and ../shared.",
      },
    ],
  ),
  restrict(
    ['src/shared/**'],
    [
      folder('main', 'Shared code must not depend on other src folders.'),
      folder('preload', 'Shared code must not depend on other src folders.'),
      folder('renderer', 'Shared code must not depend on other src folders.'),
      folder('agent-host', 'Shared code must not depend on other src folders.'),
      folder('providers', 'Shared code must not depend on other src folders.'),
      {
        ...ELECTRON,
        message: 'Shared code loads in every process, including the sandboxed renderer.',
      },
    ],
  ),
  restrict(
    ['src/providers/**'],
    [
      folder('main', 'Providers must stay process-agnostic.'),
      folder('renderer', 'Providers must stay process-agnostic.'),
      folder('agent-host', 'Providers must stay process-agnostic.'),
      { ...ELECTRON, message: 'Providers must run under plain Node so they stay unit-testable.' },
      CHILD_PROCESS,
    ],
    { syntax: [...NO_PROCESS_SPAWN, ...NO_RAW_CONTENT] },
  ),
  restrict(
    ['src/agent-host/**'],
    [
      folder('main', 'The agent host must not import main-process code; it asks main over the control channel.'),
      folder('renderer', 'The agent host must not import renderer code.'),
      folder('preload', 'The agent host must not import the preload bridge.'),
      CHILD_PROCESS,
    ],
    { ignores: ['src/agent-host/sandbox/**'], syntax: [...NO_PROCESS_SPAWN, ...NO_RAW_CONTENT] },
  ),
  restrict(
    ['src/agent-host/sandbox/**'],
    [
      folder('main', 'The agent host must not import main-process code; it asks main over the control channel.'),
      folder('renderer', 'The agent host must not import renderer code.'),
      folder('preload', 'The agent host must not import the preload bridge.'),
    ],
  ),
  restrict(
    ['src/main/**'],
    [folder('renderer', 'Main must not import renderer code; talk over IPC.')],
    { syntax: NO_RAW_OPEN },
  ),
);
