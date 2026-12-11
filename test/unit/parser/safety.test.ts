import { describe, expect, it } from 'vitest';
import { BLOCKED_EXTENSIONS, PARSER_LIMITS } from '../../../src/shared/attachments';
import { ParseFailure, createBudget } from '../../../src/parser-child/budget';
import { isBlockedModule, lockdown } from '../../../src/parser-child/lockdown';
import { decodeXmlEntities, parseXml } from '../../../src/parser-child/xml';
import { openZip } from '../../../src/parser-child/zip';
import { docxParts, fakeProgram, filler, makeZip, nestedArchive, utf8 } from '../../fixtures/docs/make';
import { extract, fixture, run, sniff, text, textOf } from './helpers';

const budget = createBudget(PARSER_LIMITS, 0);

function failure(work: () => unknown): string {
  try {
    work();
  } catch (err) {
    if (err instanceof ParseFailure) return err.reason;
    throw err;
  }
  return 'no failure';
}

describe('E14: the four hostile files are each contained, and the next job still works', () => {
  it('a renamed executable is recognised by its content and never opened', async () => {
    const result = await extract('renamed-program.pdf');
    expect(result).toMatchObject({ ok: false, reason: 'blocked-type', sniff: { detected: 'executable', declared: 'pdf', mismatch: true } });
    expect(textOf(await extract('text.pdf'))).toContain('Invoice 2041');
  });

  it('a macro-enabled document is recognised under an innocent name and never parsed', async () => {
    const result = await extract('macro.docx');
    expect(result).toMatchObject({ ok: false, reason: 'macro', sniff: { detected: 'macro-office', macro: true, mismatch: true } });
    // Under its honest name it is refused just the same, and there is no mismatch to report.
    expect(await sniff('report.docm', fixture('macro.docx'))).toMatchObject({ detected: 'macro-office', declared: null, mismatch: false });
    // The macro part alone is enough, and so is the content type alone.
    const partOnly = makeZip(docxParts('<w:p/>', [{ name: 'word/vbaProject.bin', data: filler(64) }]));
    const typeOnly = makeZip(docxParts('<w:p/>', [], [['/word/document.xml', 'application/vnd.ms-word.document.macroEnabled.main+xml']]));
    expect((await sniff('a.docx', partOnly)).detected).toBe('macro-office');
    expect((await sniff('a.docx', typeOnly)).detected).toBe('macro-office');
    expect(textOf(await extract('sample.docx'))).toContain('Quarterly report');
  });

  it('a decompression bomb is refused from its directory, before anything is inflated', async () => {
    const started = Date.now();
    expect(await extract('bomb.docx')).toMatchObject({ ok: false, reason: 'bomb' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(textOf(await extract('sample.xlsx'))).toContain('## Sheet: Orders');
  });

  it('a bomb that lies about its size is cut off at the size it declared', async () => {
    expect(await extract('lying-bomb.docx')).toMatchObject({ ok: false, reason: 'bomb', sniff: { detected: 'docx' } });
  });

  it('a malformed PDF fails as "malformed" and the reader goes on to the next file', async () => {
    expect(await extract('malformed.pdf')).toMatchObject({ ok: false, reason: 'malformed', sniff: { detected: 'pdf' } });
    expect(textOf(await extract('text.pdf'))).toContain('Payment within 30 days.');
    // Nothing but the header: still a refusal, not an exception.
    expect(await extract('stub.pdf', text('%PDF-1.7 binary'))).toMatchObject({ ok: false, reason: 'malformed' });
  });

  it('an XML entity bomb is refused at the declaration: nothing is ever expanded', async () => {
    const result = await extract('entity-bomb.docx');
    expect(result).toMatchObject({ ok: false, reason: 'malformed' });
    expect(!result.ok && result.message).toMatch(/document type declaration/);
  });

  it('a deeply nested archive is an archive and is not unpacked, at any depth', async () => {
    expect(await extract('nested.zip')).toMatchObject({ ok: false, reason: 'blocked-type', sniff: { detected: 'archive' } });
    // An archive embedded in a document is counted and left closed (depth 1).
    const result = await extract('embedded-archive.docx');
    expect(textOf(result)).toContain('See the attached archive.');
    expect(result.ok && result.warnings).toEqual(['1 file embedded in this document was not opened.']);
  });

  it('runJob never throws, whatever it is handed', async () => {
    const inputs: [string, Uint8Array][] = [
      ['empty.pdf', new Uint8Array(0)],
      ['noise.docx', filler(4096, 11)],
      ['pk.docx', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])],
      ['half.docx', fixture('sample.docx').subarray(0, 900)],
      ['half.pdf', fixture('text.pdf').subarray(0, 400)],
      ['x.xlsx', makeZip([{ name: '[Content_Types].xml', data: '<Types/>' }, { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet' }])],
    ];
    for (const [name, bytes] of inputs) {
      for (const mode of ['sniff', 'extract', 'preview'] as const) {
        const outcome = await run(mode, name, bytes);
        expect(typeof outcome.reply.ok, `${name} ${mode}`).toBe('boolean');
      }
    }
    expect(await extract('empty.pdf', new Uint8Array(0))).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(await extract('half.docx', fixture('sample.docx').subarray(0, 900))).toMatchObject({ ok: false, reason: 'malformed' });
  });
});

describe('X-45: a container is judged by its structure, never by text near its start', () => {
  it('a document whose first entry is not the marker file is still a document', async () => {
    const bytes = fixture('late-marker.docx');
    // The earlier project's test would have failed this file: nothing in its first 4,000 bytes says "word/".
    expect(Buffer.from(bytes.subarray(0, 4000)).includes('word/')).toBe(false);
    expect(await sniff('late-marker.docx', bytes)).toMatchObject({ detected: 'docx', mismatch: false });
    expect(textOf(await extract('late-marker.docx'))).toContain('Found by structure.');
  });

  it('an archive that merely contains the marker text is not a document', async () => {
    const bytes = fixture('decoy.zip');
    expect(Buffer.from(bytes.subarray(0, 4000)).includes('word/document.xml')).toBe(true);
    expect(await sniff('decoy.docx', bytes)).toMatchObject({ detected: 'archive', declared: 'docx', mismatch: true });
    expect(await extract('decoy.docx', bytes)).toMatchObject({ ok: false, reason: 'blocked-type' });
  });

  it('the parts decide the kind: the same wrapper with other parts is another kind', async () => {
    expect((await sniff('a', fixture('sample.xlsx'))).detected).toBe('xlsx');
    expect((await sniff('a', fixture('sample.pptx'))).detected).toBe('pptx');
    // The parts without the content-types part are not an Office file.
    const noTypes = makeZip(docxParts('<w:p/>').filter((part) => part.name !== '[Content_Types].xml'));
    expect((await sniff('a.docx', noTypes)).detected).toBe('archive');
    // A Java archive and an Android package are programs.
    expect((await sniff('lib.zip', makeZip([{ name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0' }]))).detected).toBe('executable');
  });
});

describe('P-311: type by content; the name and the declared type are compared with it', () => {
  it('agreeing claims are no mismatch, and a declared type stands in for a missing extension', async () => {
    expect(await sniff('report.pdf', fixture('text.pdf'))).toMatchObject({ detected: 'pdf', declared: 'pdf', mismatch: false, sizeBytes: fixture('text.pdf').length });
    expect(await sniff('download', fixture('text.pdf'), 'application/pdf')).toMatchObject({ detected: 'pdf', declared: 'pdf', mismatch: false });
    expect(await sniff('download', fixture('text.pdf'))).toMatchObject({ detected: 'pdf', declared: null, mismatch: false });
  });

  it('flags a file whose name or declared type says one thing and whose bytes are another', async () => {
    expect(await sniff('report.docx', fixture('text.pdf'))).toMatchObject({ detected: 'pdf', declared: 'docx', mismatch: true });
    expect(await sniff('sheet.xlsx', fixture('sample.docx'))).toMatchObject({ detected: 'docx', declared: 'xlsx', mismatch: true });
    expect(await sniff('photo.png', text('just words'))).toMatchObject({ detected: 'txt', declared: 'png', mismatch: true });
    expect(await sniff('download', fixture('sample.docx'), 'application/pdf')).toMatchObject({ declared: 'pdf', detected: 'docx', mismatch: true });
    // A blocked extension on harmless content is a mismatch too: the name lies in the other direction.
    expect(await sniff('setup.exe', text('just words'))).toMatchObject({ detected: 'txt', mismatch: true });
    // An extract of a mismatched file says so in its warnings; the caller decides what that means.
    const result = await extract('report.docx', fixture('text.pdf'));
    expect(result.ok && result.warnings[0]).toBe('The name of this file does not match what it contains.');
  });

  it('inside the text family the name decides and nothing is flagged', async () => {
    expect(await sniff('data.csv', text('a,b\n1,2\n'))).toMatchObject({ detected: 'csv', mismatch: false });
    expect(await sniff('data.log', text('a,b\n1,2\n'))).toMatchObject({ detected: 'log', mismatch: false });
    expect(await sniff('page.txt', text('<!doctype html><html><body>x</body></html>'))).toMatchObject({ detected: 'txt', mismatch: false });
    expect(await sniff('noext', text('<!doctype html><html><body>x</body></html>'))).toMatchObject({ detected: 'html', declared: null });
    expect(await sniff('noext', text('<?xml version="1.0"?><a/>'))).toMatchObject({ detected: 'xml' });
  });

  it('recognises programs, scripts, shortcuts, installers, archives and old Office files by their bytes', async () => {
    const at = (offset: number, magic: number[] | string, size = 1024): Uint8Array => {
      const out = new Uint8Array(size);
      out.set(typeof magic === 'string' ? utf8(magic) : magic, offset);
      return out;
    };
    const ole = at(0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const cases: [Uint8Array, string][] = [
      [fakeProgram(), 'executable'],
      [at(0, [0x7f, 0x45, 0x4c, 0x46]), 'executable'],
      [at(0, [0xcf, 0xfa, 0xed, 0xfe]), 'executable'],
      [at(0, [0xca, 0xfe, 0xba, 0xbe]), 'executable'],
      [text('#!/bin/sh\necho hi\n'), 'script'],
      [text('Windows Registry Editor Version 5.00\n'), 'script'],
      [at(0, [0x4c, 0, 0, 0, 0x01, 0x14, 0x02, 0]), 'shortcut'],
      [text('[InternetShortcut]\nURL=http://example.test/\n'), 'shortcut'],
      [at(0, '!<arch>\n'), 'installer'],
      [at(0, [0xed, 0xab, 0xee, 0xdb]), 'installer'],
      [at(0x8001, 'CD001', 0x9000), 'installer'],
      [at(0, [0x1f, 0x8b, 0x08]), 'archive'],
      [at(0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), 'archive'],
      [at(0, 'Rar!\x1a\x07'), 'archive'],
      [at(257, 'ustar'), 'archive'],
      [ole, 'legacy-office'],
      [text('{\\rtf1\\ansi hello}'), 'legacy-office'],
      [at(0, 'GIF89a'), 'gif'],
      [at(0, [0xff, 0xd8, 0xff, 0xe0]), 'jpeg'],
      [filler(2048, 4), 'unknown'],
    ];
    for (const [bytes, expected] of cases) expect((await sniff('invoice.pdf', bytes)).detected, expected).toBe(expected);
    // Each of them is refused by an extract with the reason for its kind.
    expect(await extract('invoice.pdf', ole)).toMatchObject({ ok: false, reason: 'legacy-office' });
    expect(await extract('invoice.pdf', filler(2048, 4))).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(await extract('invoice.pdf', text('#!/bin/sh\n'))).toMatchObject({ ok: false, reason: 'blocked-type' });
  });

  it('text with a script extension is a script: script text has no signature of its own', async () => {
    for (const ext of BLOCKED_EXTENSIONS.script) {
      expect(await sniff(`run.${ext}`, text('echo hello\n')), ext).toMatchObject({ detected: 'script', mismatch: false });
    }
    expect(await extract('run.ps1', text('Remove-Item x'))).toMatchObject({ ok: false, reason: 'blocked-type' });
    // The same words in a file that does not claim to be a script are text.
    expect((await sniff('notes.txt', text('echo hello\n'))).detected).toBe('txt');
  });

  it('a password-protected new Office file (an OLE2 wrapper around the real one) is "encrypted"', async () => {
    // A minimal compound file: header, one FAT sector, one directory sector naming an EncryptedPackage stream.
    const bytes = new Uint8Array(512 * 3);
    const view = new DataView(bytes.buffer);
    bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    view.setUint16(30, 9, true);
    view.setUint32(48, 1, true);
    for (let i = 0; i < 109; i += 1) view.setUint32(76 + i * 4, 0xffffffff, true);
    view.setUint32(76, 0, true);
    view.setUint32(512 + 4, 0xfffffffe, true);
    const name = (entry: number, value: string, type: number): void => {
      const base = 1024 + entry * 128;
      for (let i = 0; i < value.length; i += 1) view.setUint16(base + i * 2, value.charCodeAt(i), true);
      view.setUint16(base + 64, (value.length + 1) * 2, true);
      view.setUint8(base + 66, type);
    };
    name(0, 'Root Entry', 5);
    name(1, 'EncryptedPackage', 2);
    expect(await sniff('budget.xlsx', bytes)).toMatchObject({ detected: 'legacy-office', encrypted: true });
    expect(await extract('budget.xlsx', bytes)).toMatchObject({ ok: false, reason: 'encrypted' });
  });
});

describe('the ZIP reader', () => {
  it('reads stored and deflated entries through the directory', () => {
    const zip = openZip(makeZip([{ name: 'a.txt', data: 'stored', store: true }, { name: 'dir/b.txt', data: 'deflated '.repeat(50) }]), budget);
    expect(zip.entries.map((entry) => [entry.name, entry.method])).toEqual([['a.txt', 0], ['dir/b.txt', 8]]);
    expect(Buffer.from(zip.read(zip.find('a.txt') ?? zip.entries[0]!, 100)).toString()).toBe('stored');
    expect(Buffer.from(zip.read(zip.find('dir/b.txt') ?? zip.entries[0]!, 1000)).toString()).toBe('deflated '.repeat(50));
  });

  it('refuses encrypted entries, zip64 and multi-disk archives', () => {
    const protectedZip = openZip(makeZip([{ name: 'a.txt', data: 'x', flags: 1 }]), budget);
    expect(failure(() => protectedZip.read(protectedZip.entries[0]!, 100))).toBe('encrypted');

    const plain = makeZip([{ name: 'a.txt', data: 'x' }]);
    const multiDisk = plain.slice();
    new DataView(multiDisk.buffer).setUint16(multiDisk.length - 22 + 4, 1, true);
    expect(failure(() => openZip(multiDisk, budget))).toBe('unsupported');

    const zip64 = plain.slice();
    new DataView(zip64.buffer).setUint16(zip64.length - 22 + 8, 0xffff, true);
    new DataView(zip64.buffer).setUint16(zip64.length - 22 + 10, 0xffff, true);
    expect(failure(() => openZip(zip64, budget))).toBe('unsupported');
  });

  it('enforces the entry count, the total inflated size, the ratio and the per-read cap: each breach is a bomb or a refusal', () => {
    const many = makeZip(Array.from({ length: 12 }, (_, i) => ({ name: `f${i}`, data: 'x' })));
    expect(failure(() => openZip(many, createBudget({ ...PARSER_LIMITS, maxZipEntries: 10 }, 0)))).toBe('bomb');

    const big = makeZip([{ name: 'a', data: new Uint8Array(3 * 1024 * 1024) }]);
    expect(failure(() => openZip(big, createBudget({ ...PARSER_LIMITS, maxInflatedBytes: 1024 * 1024 }, 0)))).toBe('bomb');
    expect(failure(() => openZip(big, budget))).toBe('bomb');
    // The same size at an honest ratio opens, and a caller's own cap for one part still applies.
    const honest = openZip(makeZip([{ name: 'a', data: filler(3 * 1024 * 1024), store: true }]), budget);
    expect(failure(() => honest.read(honest.entries[0]!, 1024))).toBe('too-large');
    expect(honest.read(honest.entries[0]!, 4 * 1024 * 1024)).toHaveLength(3 * 1024 * 1024);
  });

  it('two names for the same stored bytes (an overlapping-entry bomb) are refused', () => {
    const zip = makeZip([{ name: 'a', data: 'same', store: true }, { name: 'b', data: 'same', store: true }]);
    const view = new DataView(zip.buffer);
    // Point the second directory entry at the first entry's data.
    const second = zip.length - 22 - (46 + 1);
    expect(view.getUint32(second, true)).toBe(0x02014b50);
    view.setUint32(second + 42, 0, true);
    expect(failure(() => openZip(zip, budget))).toBe('bomb');
  });

  it('a truncated or scrambled archive is "malformed", never an exception of another kind', () => {
    const good = makeZip([{ name: 'a.txt', data: 'hello hello hello' }]);
    expect(failure(() => openZip(good.subarray(0, good.length - 5), budget))).toBe('malformed');
    const scrambled = good.slice();
    scrambled.fill(0xab, 30, 40);
    const opened = openZip(scrambled, budget);
    expect(failure(() => opened.read(opened.entries[0]!, 100))).toBe('malformed');
    expect(nestedArchive(2).length).toBeGreaterThan(0);
  });
});

describe('the XML tokenizer', () => {
  const events = (source: string): string[] => {
    const out: string[] = [];
    parseXml(source, { open: (name, attrs, selfClosing) => out.push(`<${name}${Object.keys(attrs).length > 0 ? ` ${JSON.stringify(attrs)}` : ''}${selfClosing ? '/' : ''}>`), close: (name) => out.push(`</${name}>`), text: (value) => out.push(value) });
    return out;
  };

  it('walks elements, attributes, text, CDATA and comments', () => {
    expect(events('<?xml version="1.0"?><a:r x="1 &gt; 0" b:y=\'q"\'><!-- no --><t>hi &amp; <![CDATA[<raw>]]></t><e/></a:r>')).toEqual(['<r {"x":"1 > 0","b:y":"q\\""}>', '<t>', 'hi & ', '<raw>', '</t>', '<e/>', '</r>']);
  });

  it('refuses any DOCTYPE or entity declaration', () => {
    expect(failure(() => events('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>'))).toBe('malformed');
    expect(failure(() => events('<a><!ENTITY x "y"></a>'))).toBe('malformed');
  });

  it('expands only the five predefined entities and numeric references', () => {
    expect(decodeXmlEntities('&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&custom;&#0;&#xD800;')).toBe('<>&"\'AB&custom;');
  });

  it('bounds nesting and rejects unbalanced or unfinished markup', () => {
    expect(failure(() => events('<a>'.repeat(300) + '</a>'.repeat(300)))).toBe('malformed');
    expect(failure(() => events('<a><b></a>'))).toBe('malformed');
    expect(failure(() => events('<a></a></a>'))).toBe('malformed');
    expect(failure(() => events('<a><b'))).toBe('malformed');
    expect(failure(() => events('<a><!-- never closed'))).toBe('malformed');
  });
});

describe('the cooperative budget (checked at page, entry and row boundaries)', () => {
  it('stops with "timeout" before the wall clock the supervisor enforces', () => {
    let now = 0;
    const timed = createBudget({ ...PARSER_LIMITS, wallMs: 1000 }, 0, { now: () => now, memory: () => ({ heapUsed: 0, external: 0 }) });
    now = 800;
    expect(failure(() => timed.check())).toBe('no failure');
    now = 900;
    expect(failure(() => timed.check())).toBe('timeout');
  });

  it('stops with "memory" when the heap or the memory outside it passes the allowance', () => {
    let used = { heapUsed: 0, external: 0 };
    const capped = createBudget({ ...PARSER_LIMITS, heapMb: 100 }, 1024 * 1024, { now: () => 0, memory: () => used });
    used = { heapUsed: 80 * 1024 * 1024, external: 0 };
    expect(failure(() => capped.check())).toBe('no failure');
    used = { heapUsed: 90 * 1024 * 1024, external: 0 };
    expect(failure(() => capped.check())).toBe('memory');
    used = { heapUsed: 0, external: 105 * 1024 * 1024 };
    expect(failure(() => capped.check())).toBe('memory');
  });

  it('a job that runs out of time answers "timeout" with what it already knew about the file', async () => {
    let now = 0;
    const { runJob } = await import('../../../src/parser-child/run');
    const outcome = await runJob({ mode: 'extract', sha256: 'a'.repeat(64), declaredName: 'text.pdf' }, fixture('text.pdf'), { ...PARSER_LIMITS, wallMs: 100 }, { now: () => (now += 60), memory: () => ({ heapUsed: 0, external: 0 }) });
    expect(outcome.reply).toMatchObject({ ok: false, reason: 'timeout', sniff: { detected: 'pdf' } });
  });
});

describe('the lockdown (a second line, not the containment)', () => {
  it('names the modules that reach a file, the network or a process, in every spelling', () => {
    for (const name of ['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'net', 'tls', 'http', 'https', 'http2', 'dgram', 'dns', 'node:dns/promises', 'child_process', 'worker_threads', 'cluster', 'electron']) expect(isBlockedModule(name), name).toBe(true);
    for (const name of ['zlib', 'node:crypto', 'buffer', 'util', 'string_decoder', './chunks/pdfjs.js', 'unpdf', 'zod']) expect(isBlockedModule(name), name).toBe(false);
  });

  it('replaces fetch, the built-in module lookup, the native bindings and the loader, and empties the environment', () => {
    const loaded: string[] = [];
    const loader = { _load: (request: string): string => (loaded.push(request), `module ${request}`) };
    const target = {
      global: { fetch: () => 'network' } as Record<string, unknown>,
      process: { env: { SECRET_TOKEN: 'x', PATH: '/bin' }, getBuiltinModule: (id: string) => `builtin ${id}`, binding: () => 'native', dlopen: () => 'native', kill: () => true } as Record<string, unknown>,
      loader,
    };
    const done = lockdown(target);
    expect(done).toEqual(expect.arrayContaining(['env', 'fetch', 'getBuiltinModule', 'process.binding', 'process.dlopen', 'process.kill', 'loader']));
    expect(target.process.env).toEqual({});
    expect(() => (target.global.fetch as () => unknown)()).toThrow(/no access to the network/);
    expect(() => (target.global.WebSocket as () => unknown)()).toThrow(/no access/);
    const lookup = target.process.getBuiltinModule as (id: string) => unknown;
    expect(() => lookup('node:fs')).toThrow(/no access/);
    expect(lookup('node:zlib')).toBe('builtin node:zlib');
    expect(() => (target.process.binding as () => unknown)()).toThrow(/no access/);
    expect(() => loader._load('child_process')).toThrow(/no access to the module child_process/);
    expect(() => loader._load('node:net')).toThrow(/no access/);
    expect(loader._load('./chunks/pdfjs.js')).toBe('module ./chunks/pdfjs.js');
    expect(loaded).toEqual(['./chunks/pdfjs.js']);
    // It cannot be undone by assigning the old function back.
    expect(() => {
      'use strict';
      target.global.fetch = () => 'network';
    }).toThrow();
  });
});
