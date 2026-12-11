import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Received {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  /** The body exactly as it arrived, byte for byte. */
  body: string;
}

export interface Recorder {
  origin: string;
  /** "127.0.0.1:<port>", the form the allowed-hosts list takes. */
  host: string;
  received: Received[];
  /** When set, a request is answered 401 unless this says yes. */
  accept: ((authorization: string | undefined) => boolean) | null;
  close(): Promise<void>;
}

/** A web service that writes down what it was sent and says it back as JSON. */
export async function startRecorder(): Promise<Recorder> {
  const received: Received[] = [];
  const recorder: Recorder = { origin: '', host: '', received, accept: null, close: () => Promise.resolve() };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const entry: Received = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      received.push(entry);
      if (recorder.accept !== null && !recorder.accept(req.headers.authorization)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'sign in first' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, got: entry.body.length }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  recorder.origin = `http://127.0.0.1:${port}`;
  recorder.host = `127.0.0.1:${port}`;
  recorder.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return recorder;
}
