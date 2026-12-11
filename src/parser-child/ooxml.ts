import type { Budget } from './budget';
import { attr, decodeXmlBytes, parseXml } from './xml';
import type { ZipArchive } from './zip';

/** The largest single XML part that is read. A part beyond it is refused ('too-large'), not cut. */
export const PART_MAX_BYTES = 48 * 1024 * 1024;

export function readPart(zip: ZipArchive, name: string, max = PART_MAX_BYTES): string | null {
  const entry = zip.find(name);
  return entry === undefined ? null : decodeXmlBytes(zip.read(entry, max));
}

export interface Relationship {
  target: string;
  type: string;
  external: boolean;
}

/** `ppt/slides/slide1.xml` has its relationships in `ppt/slides/_rels/slide1.xml.rels`. */
export function relsPathFor(part: string): string {
  const slash = part.lastIndexOf('/');
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
}

/** Resolves a relationship target against the folder of the part that names it. Never leaves the archive root. */
export function resolveTarget(part: string, target: string): string {
  const base = target.startsWith('/') ? [] : part.split('/').slice(0, -1);
  for (const piece of target.split('/')) {
    if (piece === '' || piece === '.') continue;
    if (piece === '..') base.pop();
    else base.push(piece);
  }
  return base.join('/');
}

export function readRelationships(zip: ZipArchive, part: string, budget: Budget): Map<string, Relationship> {
  const out = new Map<string, Relationship>();
  const xml = readPart(zip, relsPathFor(part), 4 * 1024 * 1024);
  if (xml === null) return out;
  parseXml(
    xml,
    {
      open(name, attrs): void {
        if (name !== 'Relationship') return;
        const id = attr(attrs, 'Id');
        const target = attr(attrs, 'Target');
        if (id === undefined || target === undefined) return;
        const external = attr(attrs, 'TargetMode') === 'External';
        out.set(id, { target: external ? target : resolveTarget(part, target), type: attr(attrs, 'Type') ?? '', external });
      },
    },
    () => budget.check(),
  );
  return out;
}

/** Parts that are files of another kind carried inside the document. They are counted and never opened. */
export function embeddedCount(zip: ZipArchive): number {
  return zip.entries.filter((entry) => !entry.name.endsWith('/') && /(^|\/)(embeddings|activeX)\//i.test(entry.name)).length;
}
