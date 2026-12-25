/**
 * The seams of the connector subsystem. Types only.
 *
 * A connector's tools are ordinary tools: they go through the same
 * registry, executor, approval and audit path as the built-in ones. What a
 * connected API or database returns is untrusted input.
 */
import type { Duplex } from 'node:stream';
import type { ConnectorConfig, ConnectorCredential, ConnectorTestResult, ConnectorVerifyResult, OpenApiImportResult, SshTunnelConfig } from '../../shared/connectors';
import type { ConnectorTestCallReq, DbSchemaResult, ProbeHostKeyResult } from '../../shared/ipc';
import type { Settings } from '../../shared/settings';
import type { AnyToolSpec, Log, ToolRegistry } from '../contracts';

export interface ConnectorDeps {
  /**
   * Asks main, per call. Null when nothing is released; a connector that needs no secret gets an empty credential.
   * 'not-answering' when what is saved has to be exchanged for a token first and that address gave no usable answer.
   */
  credential(connectorId: string, botId: string): Promise<ConnectorCredential | 'not-answering' | null>;
  tunnel: TunnelOpener;
  /** Asks main, per call: the places on this computer nothing is opened in, whatever a connection names. Null when main did not say. */
  protectedPlaces(): Promise<string[] | null>;
  settings(): Settings;
  now(): Date;
  log: Log;
}

/** One kind of connector: how its tools are built from its configuration, and how it is checked. */
export interface ConnectorKindHandler<C extends ConnectorConfig = ConnectorConfig> {
  kind: C['kind'];
  /** Tool specs named `<connectorId>__<operation>`. */
  tools(connector: C, deps: ConnectorDeps): AnyToolSpec[];
  verify(connector: C, botId: string, deps: ConnectorDeps, signal: AbortSignal): Promise<ConnectorVerifyResult>;
  /** Runs one tool for the owner's test button. A call that would change something runs only with `confirmWrite`. */
  testCall?(connector: C, req: ConnectorTestCallReq, deps: ConnectorDeps, signal: AbortSignal): Promise<ConnectorTestResult>;
}

/** An open tunnel: one stream to the target, through the SSH server. Closed by whoever opened it, as soon as the call ends. */
export interface TunnelHandle {
  stream: Duplex;
  close(): Promise<void>;
}

export type TunnelErrorKind = 'host-key-changed' | 'auth' | 'unreachable' | 'timeout' | 'refused';

export class TunnelError extends Error {
  readonly kind: TunnelErrorKind;
  /** With 'host-key-changed': what the server presented instead of the pinned key. */
  readonly seenFingerprint?: string;

  constructor(kind: TunnelErrorKind, message: string, seenFingerprint?: string) {
    super(message);
    this.name = 'TunnelError';
    this.kind = kind;
    if (seenFingerprint !== undefined) this.seenFingerprint = seenFingerprint;
  }
}

export interface TunnelOpener {
  /** Rejects with a TunnelError. A server whose key is not the pinned one is never authenticated to. */
  open(config: SshTunnelConfig, secret: { key?: string; passphrase?: string; password?: string }, target: { host: string; port: number }, signal: AbortSignal): Promise<TunnelHandle>;
  /** Connects far enough to read the server's host key, sends no credential, and disconnects. */
  probeHostKey(host: string, port: number, signal: AbortSignal): Promise<{ fingerprint: string; keyType: string }>;
}

export interface ConnectorService {
  /** Registers the tools of every enabled connector and removes those of connectors that are gone or off. */
  sync(settings: Settings): void;
  testCall(req: ConnectorTestCallReq): Promise<ConnectorTestResult>;
  verify(connectorId: string, botId: string): Promise<ConnectorVerifyResult>;
  dbSchema(connectorId: string, botId: string): Promise<DbSchemaResult>;
  importOpenApi(text: string): Promise<OpenApiImportResult>;
  probeHostKey(host: string, port: number): Promise<ProbeHostKeyResult>;
}

export interface ConnectorServiceParts {
  registry: ToolRegistry;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- handlers of different connector kinds share one list, and their config parameter is contravariant
  handlers: ConnectorKindHandler<any>[];
  deps: ConnectorDeps;
}
