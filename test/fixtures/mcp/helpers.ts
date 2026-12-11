import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonRpcMessage, McpTransport } from '../../../src/agent-host/mcp/types';
import type { SandboxPolicy } from '../../../src/shared/sandbox';

// `__dirname` works both under vitest and in the end-to-end tests, which are compiled another way.
export const STDIO_SERVER = join(__dirname, 'stdioServer.mjs');

/** The policy main would resolve for an add-on server: its own working folder inside a hidden data folder, no network. */
export function servicePolicyIn(dir: string, id: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  const data = join(dir, 'appdata');
  const work = join(data, 'mcp-work', id);
  mkdirSync(work, { recursive: true });
  mkdirSync(join(data, 'vault'), { recursive: true });
  mkdirSync(join(dir, 'outside'), { recursive: true });
  return {
    botId: `mcp-${id}`,
    workspaceRoot: work,
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [data],
    readOnlyPaths: [],
    scratchDir: join(work, '.scratch'),
    stateDir: join(work, '.state'),
    network: { mode: 'off' },
    envAllowlist: ['PATH', 'HOME', 'LANG'],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 2 * 1024 * 1024, maxStderrBytes: 512 * 1024 },
    preset: 'ask',
    ...over,
  };
}

export interface ScriptedTransport extends McpTransport {
  sent: JsonRpcMessage[];
  /** Hands the client a message as if the server had sent it. */
  receive(message: unknown): void;
  drop(reason: string): void;
  closed: boolean;
}

/** A transport with no server behind it: the test plays the server by hand. */
export function scriptedTransport(onSend?: (message: JsonRpcMessage, transport: ScriptedTransport) => void): ScriptedTransport {
  const messageListeners: ((message: JsonRpcMessage) => void)[] = [];
  const closeListeners: ((reason: string) => void)[] = [];
  const transport: ScriptedTransport = {
    sent: [],
    closed: false,
    start: () => Promise.resolve(),
    send(message) {
      transport.sent.push(message);
      onSend?.(message, transport);
      return Promise.resolve();
    },
    onMessage: (cb) => {
      messageListeners.push(cb);
    },
    onClose: (cb) => {
      closeListeners.push(cb);
    },
    close() {
      transport.closed = true;
      return Promise.resolve();
    },
    receive(message) {
      for (const cb of messageListeners) cb(message as JsonRpcMessage);
    },
    drop(reason) {
      for (const cb of closeListeners) cb(reason);
    },
  };
  return transport;
}

/** Answers the handshake and nothing else, so a test can script what follows. */
export function handshake(revision?: string): (message: JsonRpcMessage, transport: ScriptedTransport) => void {
  return (message, transport) => {
    if (message['method'] !== 'initialize') return;
    const params = message['params'] as { protocolVersion: string };
    queueMicrotask(() => transport.receive({ jsonrpc: '2.0', id: message['id'], result: { protocolVersion: revision ?? params.protocolVersion, capabilities: {} } }));
  };
}
