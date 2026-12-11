import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { crc32, deflateRawSync } from 'node:zlib';

/**
 * A stand-in for the sites the model runner and models would be downloaded
 * from. Serves fixed files with `Range` support, and can be told to cut a
 * transfer off, to ignore `Range`, or to redirect.
 */
export interface MockDownloadFile {
  body: Buffer;
  /** Close the connection after this many body bytes, on the first request for the file only. */
  cutAfterBytes?: number;
  /** Answer every request with the whole file, as a server without `Range` support does. */
  ignoreRange?: boolean;
  /** Pause between chunks, so a test can act while a download is running. */
  chunkDelayMs?: number;
}

export interface MockDownloadServer {
  /** `http://127.0.0.1:<port>` */
  url: string;
  /** Every request as "GET /path [range]". */
  requests: string[];
  setFile(path: string, file: MockDownloadFile): void;
  /** Answers `path` with a redirect to `location`. */
  setRedirect(path: string, location: string): void;
  close(): Promise<void>;
}

const CHUNK = 16 * 1024;

export async function startMockDownloads(files: Record<string, MockDownloadFile> = {}): Promise<MockDownloadServer> {
  const table = new Map(Object.entries(files));
  const redirects = new Map<string, string>();
  const served = new Map<string, number>();
  const requests: string[] = [];

  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    requests.push(`${req.method ?? 'GET'} ${path}${range !== undefined ? ` ${range}` : ''}`);
    const to = redirects.get(path);
    if (to !== undefined) {
      res.writeHead(302, { location: to });
      res.end();
      return;
    }
    const file = table.get(path);
    if (file === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const count = (served.get(path) ?? 0) + 1;
    served.set(path, count);

    let start = 0;
    const match = range === undefined || file.ignoreRange === true ? null : /^bytes=(\d+)-$/.exec(range);
    if (match !== null) {
      start = Number(match[1]);
      if (start >= file.body.length) {
        res.writeHead(416, { 'content-range': `bytes */${String(file.body.length)}` });
        res.end();
        return;
      }
    }
    const body = file.body.subarray(start);
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream', 'content-length': String(body.length) };
    if (match !== null) headers['content-range'] = `bytes ${String(start)}-${String(file.body.length - 1)}/${String(file.body.length)}`;
    res.writeHead(match !== null ? 206 : 200, headers);

    const cutAt = count === 1 ? file.cutAfterBytes : undefined;
    let sent = 0;
    const next = (): void => {
      if (res.destroyed) return;
      if (cutAt !== undefined && sent >= cutAt) {
        // A dropped connection, not a short but tidy answer.
        res.destroy();
        return;
      }
      if (sent >= body.length) {
        res.end();
        return;
      }
      const end = Math.min(body.length, sent + CHUNK, cutAt ?? Infinity);
      const piece = body.subarray(sent, end);
      sent = end;
      res.write(piece, () => {
        if (file.chunkDelayMs !== undefined) setTimeout(next, file.chunkDelayMs);
        else setImmediate(next);
      });
    };
    next();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    setFile: (path, file) => {
      table.set(path, file);
      served.delete(path);
    },
    setRedirect: (path, location) => {
      redirects.set(path, location);
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Bytes that do not compress and are the same on every run. */
export function fixtureBytes(length: number, seed = 1): Buffer {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** A small ZIP archive of the given files (deflated), for a stand-in runner build. */
export function makeZip(files: Record<string, Buffer | string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
