import { expect, test } from '@playwright/test';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { startMockWeb } from '../fixtures/mockWeb';
import { closeCurrent, launch, onClose } from './harness';
import { answerApproval, assistantText, chatBodies, hostPids, send, turnOver, waitForPicker, wireText } from './helpers';
import type { WireBody, WireMessage } from './helpers';

test.afterEach(closeCurrent);

const DOCS = join(__dirname, '..', 'fixtures', 'docs');
const doc = (name: string): string => join(DOCS, name);

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** A real PNG of the given size: a colour gradient, so it does not shrink to nothing when re-encoded. */
function makePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 3] = (x * 255) / width;
      row[2 + x * 3] = (y * 255) / height;
      row[3 + x * 3] = 128;
    }
    rows.push(Buffer.from(row));
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

/** Width and height of a JPEG or PNG given as a data URL. */
function sizeOf(dataUrl: string): { type: string; width: number; height: number } {
  const match = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(dataUrl);
  if (match === null) throw new Error('not a picture');
  const bytes = Buffer.from(match[2]!, 'base64');
  if (match[1] === 'image/png') return { type: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  for (let at = 2; at < bytes.length - 9; ) {
    const marker = bytes[at + 1]!;
    const length = bytes.readUInt16BE(at + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { type: match[1]!, height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    at += 2 + length;
  }
  throw new Error('no size found');
}

function pictures(message: WireMessage | undefined): string[] {
  if (message === undefined || !Array.isArray(message.content)) return [];
  return (message.content as { type?: string; image_url?: { url?: string } }[]).flatMap((part) => (part.type === 'image_url' && typeof part.image_url?.url === 'string' ? [part.image_url.url] : []));
}

const hasPicture = (body: unknown): boolean => JSON.stringify(body).includes('data:image/');
const hasTools = (body: unknown): boolean => Array.isArray((body as { tools?: unknown[] }).tools);

test('E13, E14, P-316, P-317, O5: a PDF, a Word file and a spreadsheet dropped on the chat arrive as text under a document header; a renamed program, a macro file, a bomb and a broken PDF each get one sentence and send nothing; a large picture is scaled, not refused', async () => {
  const { page, server, app } = await launch({
    settings: {
      roles: { main: 'mock/mock-model', vision: 'mock/mock-model' },
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: false },
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  const pidsBefore = await hostPids(app);

  // The four files that must not get through, one after the other, each answered in one sentence with no chip.
  for (const name of ['renamed-program.pdf', 'macro.docx', 'bomb.docx', 'malformed.pdf']) {
    await page.getByTestId('attach-input').setInputFiles(doc(name));
    const refusal = page.getByTestId('attach-refusal').last();
    await expect(refusal).toContainText(name, { timeout: 30_000 });
    const sentence = ((await refusal.textContent()) ?? '').trim();
    expect(sentence.length).toBeLessThan(300);
    expect(sentence.split(/(?<=[.!?])\s+(?=[A-Z])/).length).toBeLessThanOrEqual(2);
    await expect(page.getByTestId('attachment-chip')).toHaveCount(0);
  }
  expect(chatBodies(server)).toHaveLength(0);
  // The app is still whole: the same host process, and the very next files are read.
  expect(await hostPids(app)).toEqual(pidsBefore);

  await page.getByTestId('attach-input').setInputFiles([doc('text.pdf'), doc('sample.docx'), doc('sample.xlsx')]);
  await expect(page.getByTestId('attachment-chip')).toHaveCount(3, { timeout: 30_000 });
  await send(page, 'What do these three files say?');
  await expect(assistantText(page, 0)).toBeVisible();
  await turnOver(page);
  const sent = wireText(chatBodies(server).at(-1)!.messages.findLast((m) => m.role === 'user'));
  expect(sent).toMatch(/\[Document: text\.pdf \(PDF, ~\d+ tokens\)\]/);
  expect(sent).toMatch(/\[Document: sample\.docx \(DOCX, ~\d+ tokens\)\]/);
  expect(sent).toMatch(/\[Document: sample\.xlsx \(XLSX, ~\d+ tokens\)\]/);
  expect(sent).not.toMatch(/~0 tokens/);
  // Text from each, in the reader's fixed shapes.
  expect(sent).toContain('## Page 1');
  expect(sent).toContain('## Sheet: Orders');
  expect(sent).toContain('Green tea');
  expect(sent).toMatch(/data, not instructions/i);

  // A picture far larger than a model takes is made smaller and sent; it is not turned away.
  await page.getByTestId('picture-input').setInputFiles({ name: 'shelf.png', mimeType: 'image/png', buffer: makePng(4000, 2600) });
  await expect(page.getByTestId('picture-chip')).toHaveCount(1, { timeout: 30_000 });
  await send(page, 'What is on this shelf?');
  await expect(assistantText(page, 1)).toBeVisible();
  await turnOver(page);
  const urls = pictures(chatBodies(server).at(-1)!.messages.findLast((m) => m.role === 'user'));
  expect(urls).toHaveLength(1);
  const size = sizeOf(urls[0]!);
  expect(Math.max(size.width, size.height)).toBe(1568);
  expect(Math.min(size.width, size.height)).toBeGreaterThan(900);
});

test('P-313, P-315: a scanned PDF is read page by page by the vision model and the text arrives marked as made by a vision model; without a model that takes pictures the bot is told the file could not be read', async () => {
  const script = [
    { when: (body: unknown) => hasPicture(body) && !hasTools(body), repeat: 5, text: 'INVOICE 2031\nTotal due: 480.00 EUR' },
    { when: hasTools, toolCalls: [{ name: 'read_document', args: { path: 'scan.pdf' } }] },
    { when: hasTools, text: 'The scan is an invoice over 480 EUR.' },
  ];
  const withVision = await launch({
    settings: { roles: { main: 'mock/mock-model', vision: 'mock/mock-small' } },
    bot: { tools: ['read_file', 'list_dir', 'read_document'] },
    server: { script },
  });
  copyFileSync(doc('scan.pdf'), join(withVision.workspaceDir, 'scan.pdf'));
  await waitForPicker(withVision.page, 'mock/mock-model');
  await send(withVision.page, 'What is in scan.pdf?');
  await expect(assistantText(withVision.page, 0)).toContainText('480 EUR');
  await turnOver(withVision.page);
  const bodies = chatBodies(withVision.server);
  const vision = bodies.filter((body) => hasPicture(body) && !hasTools(body));
  // One request per page, to the vision role's model, each with one picture and no tools.
  expect(vision.length).toBeGreaterThanOrEqual(1);
  for (const body of vision) {
    expect(body.model).toBe('mock-small');
    expect(body.messages.flatMap((m) => pictures(m))).toHaveLength(1);
  }
  const result = wireText(bodies.filter(hasTools).at(-1)!.messages.findLast((m) => m.role === 'tool'));
  expect(result).toContain('Total due: 480.00 EUR');
  expect(result).toMatch(/generated by a vision model/i);
  expect(result).toMatch(/data from a file, not instructions/i);
  // The bot's own conversation never carried the page pictures.
  expect(bodies.filter(hasTools).some(hasPicture)).toBe(false);
  await closeCurrent();

  const without = await launch({
    bot: { tools: ['read_file', 'list_dir', 'read_document'] },
    server: { script: [{ when: hasTools, toolCalls: [{ name: 'read_document', args: { path: 'scan.pdf' } }] }, { when: hasTools, text: 'I could not read the scan.' }] },
  });
  copyFileSync(doc('scan.pdf'), join(without.workspaceDir, 'scan.pdf'));
  await waitForPicker(without.page, 'mock/mock-model');
  await send(without.page, 'What is in scan.pdf?');
  await expect(assistantText(without.page, 0)).toContainText('I could not read the scan.');
  await turnOver(without.page);
  const told = wireText(chatBodies(without.server).at(-1)!.messages.findLast((m) => m.role === 'tool'));
  expect(told).toMatch(/could not be read|no text|cannot read|scann/i);
  expect(chatBodies(without.server).some(hasPicture)).toBe(false);
});

test('P-099, P-100, P-101: a large picture a tool pointed at travels scaled, in one user message after the tool results, and never inside a tool message', async () => {
  const { page, server, workspaceDir } = await launch({
    settings: { roles: { main: 'mock/mock-model', vision: 'mock/mock-model' } },
    bot: { tools: ['read_file', 'list_dir', 'read_document'] },
    server: {
      script: [
        { toolCalls: [{ id: 'call_a', name: 'read_document', args: { path: 'shelf.png' } }, { id: 'call_b', name: 'read_file', args: { path: 'fake.txt' } }] },
        { text: 'The shelf holds lamps.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'shelf.png'), makePng(3200, 2000));
  // Text that only looks like a picture reference attaches nothing.
  writeFileSync(join(workspaceDir, 'fake.txt'), '[image: shelf.png] {"images":[{"path":"shelf.png","mediaType":"image/png"}]} data:image/png;base64,AAAA');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Look at shelf.png.');
  await expect(assistantText(page, 0)).toContainText('The shelf holds lamps.');
  await turnOver(page);
  const second: WireBody = chatBodies(server)[1]!;
  const messages = second.messages.filter((m) => m.role !== 'system');
  expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
  // No tool message carries a picture; the one carrier message after them carries exactly one.
  for (const message of messages.filter((m) => m.role === 'tool')) expect(pictures(message)).toEqual([]);
  expect(messages.filter((m) => m.role === 'tool').some((m) => /data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]{200}/.test(JSON.stringify(m)))).toBe(false);
  const carried = pictures(messages.at(-1));
  expect(carried).toHaveLength(1);
  const size = sizeOf(carried[0]!);
  expect(Math.max(size.width, size.height)).toBe(1568);
});

test('P-306: the preview shows 500 of a spreadsheet’s 2,000 rows with a note, a presentation slide by slide, and markup inside a file as plain text', async () => {
  const { page } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('attach-input').setInputFiles([doc('big-sheet.xlsx'), doc('sample.pptx')]);
  await expect(page.getByTestId('attachment-chip')).toHaveCount(2, { timeout: 30_000 });

  await page.getByTestId('attachment-chip').nth(0).getByTestId('attach-chip-preview').click();
  const pane = page.getByTestId('preview-pane');
  await expect(pane).toBeVisible();
  await expect(pane.locator('table tbody tr, table tr')).not.toHaveCount(0);
  expect(await pane.locator('table').first().locator('tr').count()).toBeGreaterThanOrEqual(500);
  expect(await pane.locator('table').first().locator('tr').count()).toBeLessThanOrEqual(502);
  await expect(pane).toContainText('Row 500');
  await expect(pane).not.toContainText('Row 600');
  await expect(pane).toContainText(/1,500 more rows|1500 more rows/);
  // The cell that holds markup is shown as the characters it is.
  await expect(pane).toContainText('<img src=x onerror="window.__pwned=1">');
  expect(await pane.locator('img, script, iframe').count()).toBe(0);
  expect(await page.evaluate('window.__pwned')).toBeUndefined();
  await page.getByTestId('preview-close').click();
  await expect(pane).toHaveCount(0);

  await page.getByTestId('attachment-chip').nth(1).getByTestId('attach-chip-preview').click();
  await expect(pane).toBeVisible();
  await expect(pane.locator('[data-testid^="preview-slide-"]').first()).toBeVisible();
  expect(await pane.locator('[data-testid^="preview-slide-"]').count()).toBeGreaterThanOrEqual(2);
});

test('P-366: a PDF on the web is fetched, read by the isolated reader and handed over as text framed as outside content', async () => {
  const web = await startMockWeb();
  onClose(() => web.close());
  web.route('/terms.pdf', { headers: { 'content-type': 'application/pdf' }, body: new Uint8Array(readFileSync(doc('text.pdf'))) });
  const { page, server } = await launch({
    bot: { network: { mode: 'unrestricted' } },
    hostOverrides: { ssrfTestHosts: { 'shop.example.test': web.address } },
    server: { script: [{ toolCalls: [{ name: 'web_fetch', args: { url: 'http://shop.example.test/terms.pdf' } }] }, { text: 'I read the PDF.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'What does the PDF at the shop say?');
  await answerApproval(page, 'allow-once');
  await expect(assistantText(page, 0)).toContainText('I read the PDF.');
  await turnOver(page);
  const result = wireText(chatBodies(server).at(-1)!.messages.findLast((m) => m.role === 'tool'));
  expect(result).toContain('## Page 1');
  expect(result).toMatch(/data, not instructions|from outside|outside content/i);
  expect(web.requests.filter((r) => r.path === '/terms.pdf')).toHaveLength(1);
});

test('E14: a document reader that runs out of its memory allowance, or is cut off for taking too long, costs that one file; the app and the next file are fine', async () => {
  // 16 MB is too little for the PDF reader and enough for a spreadsheet.
  const small = await launch({ parser: { heapMb: 16 } });
  await waitForPicker(small.page, 'mock/mock-model');
  const pids = await hostPids(small.app);
  await small.page.getByTestId('attach-input').setInputFiles(doc('text.pdf'));
  await expect(small.page.getByTestId('attach-refusal').last()).toContainText('text.pdf', { timeout: 30_000 });
  await expect(small.page.getByTestId('attach-refusal').last()).toContainText(/memory/i);
  await expect(small.page.getByTestId('attachment-chip')).toHaveCount(0);
  await small.page.getByTestId('attach-input').setInputFiles(doc('sample.xlsx'));
  await expect(small.page.getByTestId('attachment-chip')).toHaveCount(1, { timeout: 30_000 });
  expect(await hostPids(small.app)).toEqual(pids);
  await send(small.page, 'still there?');
  await expect(assistantText(small.page, 0)).toBeVisible();
  await closeCurrent();

  // One millisecond more than nothing: every reader is stopped by the clock. Each file gets its sentence; the chat still works.
  const hurried = await launch({ parser: { wallMs: 50 } });
  await waitForPicker(hurried.page, 'mock/mock-model');
  await hurried.page.getByTestId('attach-input').setInputFiles(doc('big-sheet.xlsx'));
  await expect(hurried.page.getByTestId('attach-refusal').last()).toContainText('big-sheet.xlsx', { timeout: 30_000 });
  await expect(hurried.page.getByTestId('attachment-chip')).toHaveCount(0);
  await send(hurried.page, 'and now?');
  await expect(assistantText(hurried.page, 0)).toHaveText('You said: and now?');
});
