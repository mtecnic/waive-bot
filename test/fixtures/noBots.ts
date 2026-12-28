import { setBotFolders } from '../../src/agent-host/sandbox/botFolders';

/**
 * Runs before every test file (vitest.config.ts): there are no bots, so no program on PATH lies in the folder of
 * one. The app says which folders there are in its own start (agent-host/index.ts); until somebody has, a look
 * for a program starts nothing. A test about that sets its own answer.
 */
setBotFolders(() => Promise.resolve([]));
