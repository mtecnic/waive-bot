import type { Budget } from './budget';
import { attr, parseXml, prefixedAttr } from './xml';
import type { ZipArchive } from './zip';
import { readPart, readRelationships } from './ooxml';

export interface SlideContent {
  n: number;
  title?: string;
  lines: string[];
  notes?: string;
}

export interface DeckContent {
  slides: SlideContent[];
  moreSlides: number;
}

/** Placeholders that repeat on every slide and say nothing about it. */
const FURNITURE: ReadonlySet<string> = new Set(['sldNum', 'dt', 'ftr', 'hdr', 'sldImg']);

interface Shape {
  placeholder?: string;
  paragraphs: string[];
}

/** The text of one slide part, shape by shape. */
function readShapes(xml: string, budget: Budget): { shapes: Shape[]; loose: string[] } {
  const shapes: Shape[] = [];
  const loose: string[] = [];
  let shape: Shape | null = null;
  let para: string | null = null;
  let inText = false;
  let row: string[] | null = null;
  let cell: string[] | null = null;
  parseXml(
    xml,
    {
      open(name, attrs, selfClosing): void {
        if (name === 'sp' && !selfClosing) shape = { paragraphs: [] };
        else if (name === 'ph' && shape !== null) shape.placeholder = attr(attrs, 'type') ?? 'body';
        else if (name === 'p' && !selfClosing) para = '';
        else if (name === 't') inText = !selfClosing;
        else if (name === 'br' && para !== null) para += '\n';
        else if (name === 'tr' && !selfClosing) row = [];
        else if (name === 'tc' && !selfClosing) cell = [];
      },
      text(text): void {
        if (inText && para !== null) para += text;
      },
      close(name): void {
        if (name === 't') inText = false;
        else if (name === 'p' && para !== null) {
          const text = para.trim();
          para = null;
          if (text === '') return;
          if (cell !== null) cell.push(text);
          else if (shape !== null) shape.paragraphs.push(text);
          else loose.push(text);
        } else if (name === 'tc' && cell !== null) {
          row?.push(cell.join(' '));
          cell = null;
        } else if (name === 'tr' && row !== null) {
          if (row.some((text) => text !== '')) loose.push(row.join(' | '));
          row = null;
        } else if (name === 'sp' && shape !== null) {
          shapes.push(shape);
          shape = null;
        }
      },
    },
    () => budget.check(),
  );
  return { shapes, loose };
}

export function readPptx(zip: ZipArchive, budget: Budget, maxSlides: number): DeckContent {
  const deckPart = 'ppt/presentation.xml';
  const rels = readRelationships(zip, deckPart, budget);
  const paths: string[] = [];
  parseXml(
    readPart(zip, deckPart) ?? '',
    {
      open(name, attrs): void {
        if (name !== 'sldId') return;
        // The order of the deck is the order of this list, not of the file names.
        const id = prefixedAttr(attrs, 'id');
        const rel = id === undefined ? undefined : rels.get(id);
        if (rel !== undefined && !rel.external) paths.push(rel.target);
      },
    },
    () => budget.check(),
  );

  const slides: SlideContent[] = [];
  for (const [index, path] of paths.slice(0, maxSlides).entries()) {
    budget.check();
    const xml = readPart(zip, path);
    if (xml === null) continue;
    const { shapes, loose } = readShapes(xml, budget);
    const slide: SlideContent = { n: index + 1, lines: [] };
    for (const shape of shapes) {
      if (shape.placeholder !== undefined && FURNITURE.has(shape.placeholder)) continue;
      const isTitle = shape.placeholder === 'title' || shape.placeholder === 'ctrTitle';
      if (isTitle && slide.title === undefined && shape.paragraphs.length > 0) slide.title = shape.paragraphs.join(' ').replace(/\s+/g, ' ');
      else slide.lines.push(...shape.paragraphs);
    }
    slide.lines.push(...loose);

    for (const rel of readRelationships(zip, path, budget).values()) {
      if (rel.external || !/notesSlide$/.test(rel.type)) continue;
      const notesXml = readPart(zip, rel.target);
      if (notesXml === null) continue;
      const text = readShapes(notesXml, budget)
        .shapes.filter((shape) => shape.placeholder === 'body')
        .flatMap((shape) => shape.paragraphs)
        .join('\n');
      if (text !== '') slide.notes = text;
    }
    slides.push(slide);
  }
  return { slides, moreSlides: Math.max(0, paths.length - maxSlides) };
}

export function deckToMarkdown(deck: DeckContent): string {
  const parts = deck.slides.map((slide) => {
    const out = [`## Slide ${slide.n}${slide.title !== undefined ? `: ${slide.title}` : ''}`];
    if (slide.lines.length > 0) out.push(slide.lines.join('\n'));
    if (slide.notes !== undefined) out.push(`Notes: ${slide.notes}`);
    return out.join('\n\n');
  });
  if (deck.moreSlides > 0) parts.push(`[${deck.moreSlides} more slide${deck.moreSlides === 1 ? ' was' : 's were'} left out.]`);
  return parts.join('\n\n');
}
