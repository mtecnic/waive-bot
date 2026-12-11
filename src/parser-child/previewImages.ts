import type { PreviewBlock } from '../shared/attachments';
import type { Budget } from './budget';
import { ParseFailure } from './budget';
import type { ZipArchive } from './zip';

/**
 * The pictures stored inside an Office file, for the preview. Only PNG and
 * JPEG, recognised by their first bytes (not their names), and only until
 * their total reaches the cap; the rest are counted in a note.
 */
export function previewImages(zip: ZipArchive, folder: string, capBytes: number, budget: Budget): { blocks: PreviewBlock[]; notes: string[] } {
  const blocks: PreviewBlock[] = [];
  let used = 0;
  let overCap = 0;
  let otherKind = 0;
  for (const entry of zip.entries) {
    if (!entry.name.startsWith(folder) || entry.name.endsWith('/')) continue;
    budget.check();
    if (entry.size > capBytes - used) {
      overCap += 1;
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = zip.read(entry, capBytes);
    } catch (err) {
      // A bomb among the pictures is still a bomb; a merely unreadable picture is skipped.
      if (err instanceof ParseFailure && (err.reason === 'bomb' || err.reason === 'timeout' || err.reason === 'memory')) throw err;
      otherKind += 1;
      continue;
    }
    const png = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (!png && !jpeg) {
      otherKind += 1;
      continue;
    }
    used += bytes.length;
    blocks.push({ kind: 'image', mediaType: png ? 'image/png' : 'image/jpeg', dataBase64: Buffer.from(bytes).toString('base64') });
  }
  const notes: string[] = [];
  if (overCap > 0) notes.push(`${overCap} picture${overCap === 1 ? ' was' : 's were'} left out because the pictures in a preview may total ${capBytes / (1024 * 1024)} MB.`);
  if (otherKind > 0) notes.push(`${otherKind} picture${otherKind === 1 ? ' is' : 's are'} of a kind that is not shown in a preview (only PNG and JPEG are).`);
  return { blocks, notes };
}
