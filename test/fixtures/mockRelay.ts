import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { deviceId, generateDeviceKeys } from '../../src/main/relay/crypto';
import type { DeviceKeys } from '../../src/main/relay/crypto';
import { createPairingGuest } from '../../src/main/relay/pairing';
import type { PairedPeer, PairingGuest } from '../../src/main/relay/pairing';
import { createEnvelopeOpener, sealEnvelope } from '../../src/main/relay/protocol';
import type { EnvelopeOpener, RelayMessage, RelayPayloads } from '../../src/main/relay/protocol';
import type { RelayEnvelope, RelayMessageKind } from '../../src/shared/relay';
import { decodeWsFrames, encodeWsFrame, wsAcceptKey } from './mockDiscord';
import { WAIT_MS } from './waits';

/**
 * A relay on this computer, for tests. NO REAL RELAY EXISTS; this is the
 * only thing the relay client has ever spoken to, and its wire format was
 * made up together with the client's.
 *
 * It does what a relay would: it accepts a WebSocket, notes who said hello,
 * and passes frames on without being able to read a payload. It also holds
 * a scripted "phone": a second device with its own keys, which pairs and
 * sends through the same code paths the client uses to check them. The
 * phone is in this process, not behind a socket; what it sends reaches the
 * client as frames from the relay, exactly as a remote device's would.
 */
export interface MockRelayPhone {
  readonly id: string;
  readonly keys: DeviceKeys;
  /** Types the pairing code and says hello. */
  join(code: string, name?: string): void;
  /** The six digits the phone shows, once the computer has replied. */
  sas(): string | undefined;
  /** True once the computer's "done" verified: the phone has stored the pairing. */
  paired(): boolean;
  /** Seals and sends a message to the computer. Returns the envelope, so a test can replay or damage it. */
  send<K extends RelayMessageKind>(kind: K, payload: RelayPayloads[K], options?: { seq?: number; at?: Date; nonce?: Uint8Array }): RelayEnvelope;
  /** What the phone received and could open. */
  received: RelayMessage[];
  /** Everything said about why pairing did not work, for assertions. */
  problems: string[];
}

export interface MockRelay {
  port: number;
  /** "ws://127.0.0.1:<port>". */
  url: string;
  /** Every frame a client sent, parsed. */
  frames: unknown[];
  /** How many sockets have connected. */
  connections(): number;
  /** Device ids that said hello. */
  hellos: string[];
  phone: MockRelayPhone;
  /** A second phone with fresh keys (someone else's device, or an attacker's). */
  otherPhone(): MockRelayPhone;
  /** Hands a raw frame to every connected client, as the relay itself. */
  inject(frame: unknown): void;
  /** Hands an envelope on, optionally changed on the way (a relay that meddles). */
  deliver(envelope: unknown): void;
  /** Drops every connection, as a relay restarting would. */
  dropConnections(): void;
  /** Resolves when a predicate over the frames holds. */
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

interface Connection {
  socket: Duplex;
  buffer: Buffer;
  fragments: Buffer[];
  open: boolean;
}

export async function startMockRelay(options: { now?: () => Date } = {}): Promise<MockRelay> {
  const now = options.now ?? (() => new Date());
  const connections = new Set<Connection>();
  const frames: unknown[] = [];
  const hellos: string[] = [];
  const phones: { onFrame(frame: { t?: unknown; room?: unknown; body?: unknown; envelope?: unknown }): void }[] = [];
  let connected = 0;

  const sendAll = (frame: unknown): void => {
    const data = encodeWsFrame(0x1, Buffer.from(JSON.stringify(frame), 'utf8'));
    for (const c of connections) if (c.open) c.socket.write(data);
  };

  const makePhone = (): MockRelayPhone => {
    const keys = generateDeviceKeys();
    const id = deviceId(keys);
    let guest: PairingGuest | null = null;
    let sas: string | undefined;
    let peer: PairedPeer | null = null;
    let opener: EnvelopeOpener | null = null;
    let seq = 0;
    const received: RelayMessage[] = [];
    const problems: string[] = [];
    phones.push({
      onFrame(frame) {
        if (frame.t === 'pair' && guest !== null) {
          const body = frame.body as { t?: unknown } | null;
          if (body?.t === 'reply') {
            const result = guest.receiveReply(body);
            if (result.ok) {
              sas = result.sas;
              sendAll({ t: 'pair', room: result.reveal.room, body: result.reveal });
            } else problems.push(`reply: ${result.reason}`);
          } else if (body?.t === 'done') {
            const result = guest.receiveDone(body);
            if (result.ok) {
              peer = result.peer;
              const stored = result.peer;
              opener = createEnvelopeOpener({ me: id, peers: { secretFor: (from) => (from === stored.id ? stored.secret : null) }, now });
            } else problems.push(`done: ${result.reason}`);
          }
        }
        if (frame.t === 'env' && opener !== null) {
          const opened = opener.open(frame.envelope);
          if (opened.ok) received.push(opened.message);
        }
      },
    });
    return {
      id,
      keys,
      join(code, name = 'Phone') {
        guest = createPairingGuest({ device: keys, name, code });
        sas = undefined;
        sendAll({ t: 'pair', room: guest.hello().room, body: guest.hello() });
      },
      sas: () => sas,
      paired: () => peer !== null,
      send(kind, payload, sendOptions = {}) {
        if (peer === null) throw new Error('the phone is not paired');
        seq = sendOptions.seq ?? seq + 1;
        const envelope = sealEnvelope({ secret: peer.secret, from: id, to: peer.id, kind, payload, seq, now: sendOptions.at ?? now(), ...(sendOptions.nonce !== undefined ? { nonce: sendOptions.nonce } : {}) });
        sendAll({ t: 'env', envelope });
        return envelope;
      },
      received,
      problems,
    };
  };

  const onText = (text: string): void => {
    let frame: { t?: unknown; device?: unknown };
    try {
      frame = JSON.parse(text) as { t?: unknown; device?: unknown };
    } catch {
      return;
    }
    frames.push(frame);
    if (frame.t === 'hello' && typeof frame.device === 'string') hellos.push(frame.device);
    // A relay passes things on; the scripted phones are the only other party.
    if (frame.t === 'pair' || frame.t === 'env') for (const phone of phones) phone.onFrame(frame);
  };

  const server: Server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`);
    const c: Connection = { socket, buffer: Buffer.alloc(0), fragments: [], open: true };
    connections.add(c);
    connected += 1;
    socket.on('error', () => undefined);
    socket.on('close', () => {
      c.open = false;
      connections.delete(c);
    });
    socket.on('data', (chunk: Buffer) => {
      const { frames: wsFrames, rest } = decodeWsFrames(Buffer.concat([c.buffer, chunk]));
      c.buffer = rest;
      for (const frame of wsFrames) {
        if (frame.opcode === 0x0 || frame.opcode === 0x1) {
          c.fragments.push(frame.payload);
          if (!frame.fin) continue;
          const text = Buffer.concat(c.fragments).toString('utf8');
          c.fragments = [];
          onText(text);
        } else if (frame.opcode === 0x8) {
          if (c.open) socket.write(encodeWsFrame(0x8, frame.payload.subarray(0, 2)));
          c.open = false;
          socket.end();
        } else if (frame.opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, frame.payload));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    url: `ws://127.0.0.1:${String(port)}`,
    frames,
    connections: () => connected,
    hellos,
    phone: makePhone(),
    otherPhone: makePhone,
    inject: sendAll,
    deliver: (envelope) => sendAll({ t: 'env', envelope }),
    dropConnections: () => {
      for (const c of connections) {
        c.open = false;
        c.socket.destroy();
      }
      connections.clear();
    },
    // The limit is for a failure, not a delay: at least WAIT_MS, however short a time the caller named.
    waitFor: async (predicate, timeoutMs = 3000) => {
      const until = Date.now() + Math.max(timeoutMs, WAIT_MS);
      while (!predicate()) {
        if (Date.now() > until) throw new Error('the mock relay waited too long');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of connections) c.socket.destroy();
        connections.clear();
        server.close(() => resolve());
      }),
  };
}
