import type { Block, TableCaps } from './blocks';
import { TableBuilder } from './blocks';
import type { Budget } from './budget';
import { attr, parseXml } from './xml';
import type { ZipArchive } from './zip';
import { embeddedCount, readPart } from './ooxml';

export interface DocxContent {
  blocks: Block[];
  /** Footnotes and endnotes by the mark used in the text. */
  notes: { mark: string; text: string }[];
  warnings: string[];
}

interface StyleInfo {
  name: string;
  outline?: number;
}

function readStyles(zip: ZipArchive, budget: Budget): Map<string, StyleInfo> {
  const styles = new Map<string, StyleInfo>();
  const xml = readPart(zip, 'word/styles.xml');
  if (xml === null) return styles;
  let current: { id: string; info: StyleInfo } | null = null;
  parseXml(
    xml,
    {
      open(name, attrs): void {
        if (name === 'style') {
          const id = attr(attrs, 'styleId');
          current = id === undefined ? null : { id, info: { name: '' } };
        } else if (current !== null && name === 'name') current.info.name = attr(attrs, 'val') ?? '';
        else if (current !== null && name === 'outlineLvl') {
          const level = Number(attr(attrs, 'val'));
          if (Number.isInteger(level) && level >= 0 && level <= 8) current.info.outline = level;
        }
      },
      close(name): void {
        if (name === 'style' && current !== null) {
          styles.set(current.id, current.info);
          current = null;
        }
      },
    },
    () => budget.check(),
  );
  return styles;
}

/** numId -> level -> whether that level is numbered (true) or bulleted (false). */
function readNumbering(zip: ZipArchive, budget: Budget): Map<string, Map<number, boolean>> {
  const xml = readPart(zip, 'word/numbering.xml');
  const byNum = new Map<string, Map<number, boolean>>();
  if (xml === null) return byNum;
  const abstracts = new Map<string, Map<number, boolean>>();
  const numToAbstract = new Map<string, string>();
  let abstractId: string | null = null;
  let level: number | null = null;
  let numId: string | null = null;
  parseXml(
    xml,
    {
      open(name, attrs): void {
        if (name === 'abstractNum') {
          abstractId = attr(attrs, 'abstractNumId') ?? null;
          if (abstractId !== null) abstracts.set(abstractId, new Map());
        } else if (name === 'lvl' && abstractId !== null) level = Number(attr(attrs, 'ilvl') ?? '0');
        else if (name === 'numFmt' && abstractId !== null && level !== null) abstracts.get(abstractId)?.set(level, (attr(attrs, 'val') ?? 'bullet') !== 'bullet');
        else if (name === 'num') numId = attr(attrs, 'numId') ?? null;
        else if (name === 'abstractNumId' && numId !== null) numToAbstract.set(numId, attr(attrs, 'val') ?? '');
      },
      close(name): void {
        if (name === 'abstractNum') abstractId = null;
        else if (name === 'lvl') level = null;
        else if (name === 'num') numId = null;
      },
    },
    () => budget.check(),
  );
  for (const [num, abstract] of numToAbstract) byNum.set(num, abstracts.get(abstract) ?? new Map());
  return byNum;
}

function headingLevel(styleId: string | undefined, outline: number | undefined, styles: Map<string, StyleInfo>): number | null {
  if (outline !== undefined) return outline + 1;
  if (styleId === undefined) return null;
  const style = styles.get(styleId);
  const name = (style?.name ?? '').toLowerCase();
  const match = /^heading\s*(\d)$/.exec(name) ?? /^heading\s*(\d)$/i.exec(styleId);
  if (match?.[1] !== undefined) return Math.max(1, Math.min(6, Number(match[1])));
  if (name === 'title') return 1;
  if (name === 'subtitle') return 2;
  if (style?.outline !== undefined) return style.outline + 1;
  return null;
}

interface Para {
  text: string;
  style?: string;
  outline?: number;
  numId?: string;
  ilvl: number;
}

interface OpenTable {
  builder: TableBuilder;
  row: string[] | null;
  cell: string[] | null;
}

interface Walked {
  blocks: Block[];
  notes: Map<string, string>;
}

/** Reads the body of a Word part (the document, or the footnotes) into blocks. */
function walk(xml: string, styles: Map<string, StyleInfo>, numbering: Map<string, Map<number, boolean>>, caps: TableCaps, budget: Budget, notePrefix: string): Walked {
  const blocks: Block[] = [];
  const notes = new Map<string, string>();
  const paras: Para[] = [];
  const tables: OpenTable[] = [];
  const counters = new Map<string, number[]>();
  let inText = false;
  let inParaProps = 0;
  let skip = 0;
  let note: { id: string; texts: string[]; real: boolean } | null = null;

  const finishParagraph = (para: Para): void => {
    const text = para.text.replace(/[ \t]+\n/g, '\n').trim();
    const table = tables[tables.length - 1];
    if (table?.cell != null) {
      if (text !== '') table.cell.push(text);
      return;
    }
    // A text box sits inside a paragraph; its text joins that paragraph's.
    const outer = paras[paras.length - 1];
    if (outer !== undefined) {
      if (text !== '') outer.text += `${outer.text === '' ? '' : '\n'}${text}`;
      return;
    }
    if (text === '') return;
    if (note !== null) {
      note.texts.push(text);
      return;
    }
    const level = headingLevel(para.style, para.outline, styles);
    if (level !== null) blocks.push({ kind: 'heading', level, text: text.replace(/\n/g, ' ') });
    else if (para.numId !== undefined && para.numId !== '0') {
      const ordered = numbering.get(para.numId)?.get(para.ilvl) ?? false;
      const levels = counters.get(para.numId) ?? [];
      levels[para.ilvl] = (levels[para.ilvl] ?? 0) + 1;
      // A shallower item starts the numbering beneath it again.
      levels.length = para.ilvl + 1;
      counters.set(para.numId, levels);
      blocks.push({ kind: 'list', ordered, level: para.ilvl, n: levels[para.ilvl] ?? 1, text });
    } else blocks.push({ kind: 'paragraph', text });
  };

  parseXml(
    xml,
    {
      open(name, attrs, selfClosing): void {
        if (skip > 0 || name === 'Fallback') {
          // A drawing's content is stored twice (new and compatible form); the second copy is not read.
          if (!selfClosing) skip += 1;
          return;
        }
        const para = paras[paras.length - 1];
        switch (name) {
          case 'p':
            if (!selfClosing) paras.push({ text: '', ilvl: 0 });
            break;
          case 'pPr':
            if (!selfClosing) inParaProps += 1;
            break;
          case 'pStyle':
            if (para !== undefined && inParaProps > 0) para.style = attr(attrs, 'val') ?? '';
            break;
          case 'outlineLvl': {
            const level = Number(attr(attrs, 'val'));
            if (para !== undefined && inParaProps > 0 && Number.isInteger(level) && level >= 0 && level <= 8) para.outline = level;
            break;
          }
          case 'numId':
            if (para !== undefined && inParaProps > 0) para.numId = attr(attrs, 'val') ?? '0';
            break;
          case 'ilvl': {
            const level = Number(attr(attrs, 'val'));
            if (para !== undefined && inParaProps > 0 && Number.isInteger(level) && level >= 0 && level <= 8) para.ilvl = level;
            break;
          }
          case 't':
            inText = !selfClosing;
            break;
          case 'tab':
            // Inside paragraph properties this element defines a tab stop; in a run it is a tab character.
            if (para !== undefined && inParaProps === 0) para.text += '\t';
            break;
          case 'br':
          case 'cr':
            if (para !== undefined && inParaProps === 0) para.text += '\n';
            break;
          case 'noBreakHyphen':
            if (para !== undefined) para.text += '-';
            break;
          case 'footnoteReference':
          case 'endnoteReference': {
            const id = attr(attrs, 'id');
            if (para !== undefined && id !== undefined) para.text += `[^${name === 'endnoteReference' ? 'e' : ''}${id}]`;
            break;
          }
          case 'footnote':
          case 'endnote': {
            const type = attr(attrs, 'type');
            note = { id: attr(attrs, 'id') ?? '', texts: [], real: type === undefined || type === 'normal' };
            break;
          }
          case 'tbl':
            if (!selfClosing) tables.push({ builder: new TableBuilder(caps), row: null, cell: null });
            break;
          case 'tr': {
            const table = tables[tables.length - 1];
            if (table !== undefined && !selfClosing) table.row = [];
            break;
          }
          case 'tc': {
            const table = tables[tables.length - 1];
            if (table !== undefined && !selfClosing) table.cell = [];
            break;
          }
          default:
            break;
        }
      },
      text(text): void {
        if (skip > 0 || !inText) return;
        const para = paras[paras.length - 1];
        if (para !== undefined) para.text += text;
      },
      close(name): void {
        if (skip > 0) {
          skip -= 1;
          return;
        }
        switch (name) {
          case 't':
            inText = false;
            break;
          case 'pPr':
            inParaProps = Math.max(0, inParaProps - 1);
            break;
          case 'p': {
            const para = paras.pop();
            if (para !== undefined) finishParagraph(para);
            break;
          }
          case 'tc': {
            const table = tables[tables.length - 1];
            if (table?.cell != null) {
              table.row?.push(table.cell.join('\n'));
              table.cell = null;
            }
            break;
          }
          case 'tr': {
            const table = tables[tables.length - 1];
            if (table?.row != null) {
              table.builder.add(table.row);
              table.row = null;
              budget.check();
            }
            break;
          }
          case 'tbl': {
            const table = tables.pop();
            if (table === undefined) break;
            const outer = tables[tables.length - 1];
            if (outer?.cell != null) {
              // A table inside a cell is flattened into that cell.
              outer.cell.push(table.builder.rows.map((row) => row.join(' | ')).join('; '));
            } else if (note !== null) note.texts.push(table.builder.rows.map((row) => row.join(' | ')).join('; '));
            else if (table.builder.rows.length > 0) blocks.push({ kind: 'table', rows: table.builder.rows, moreRows: table.builder.moreRows, moreCols: table.builder.moreCols });
            break;
          }
          case 'footnote':
          case 'endnote':
            if (note !== null && note.real && note.texts.length > 0) notes.set(`${notePrefix}${note.id}`, note.texts.join(' '));
            note = null;
            break;
          default:
            break;
        }
      },
    },
    () => budget.check(),
  );
  return { blocks, notes };
}

export function readDocx(zip: ZipArchive, budget: Budget, caps: TableCaps): DocxContent {
  const body = readPart(zip, 'word/document.xml');
  if (body === null) return { blocks: [], notes: [], warnings: [] };
  const styles = readStyles(zip, budget);
  const numbering = readNumbering(zip, budget);
  const main = walk(body, styles, numbering, caps, budget, '');
  const notes: { mark: string; text: string }[] = [];
  for (const [part, prefix] of [
    ['word/footnotes.xml', ''],
    ['word/endnotes.xml', 'e'],
  ] as const) {
    const xml = readPart(zip, part);
    if (xml === null) continue;
    for (const [id, text] of walk(xml, styles, numbering, caps, budget, prefix).notes) notes.push({ mark: `[^${id}]`, text });
  }
  const warnings: string[] = [];
  const embedded = embeddedCount(zip);
  if (embedded > 0) warnings.push(`${embedded} file${embedded === 1 ? '' : 's'} embedded in this document ${embedded === 1 ? 'was' : 'were'} not opened.`);
  return { blocks: main.blocks, notes, warnings };
}
