/**
 * A Word memo template: finds the blanks a person would fill in, and fills them without touching anything else in the file.
 * No AI is used here and the file never leaves the browser.
 *
 * What counts as a blank (the ways the university's memo templates mark them):
 *  - three or more X: "Fakulti XXX", "V XXXXX". Its name is the words before it, or the column heading inside a table.
 *  - an empty cell after a label and a colon: "Kod Projek iRIS | : | ".
 *  - an empty cell under the headings of a table.
 *  - a line that is only a label and a colon: "Rujukan   : ".
 *  - an empty box in front of a line of text, which is a box to tick.
 * The same name twice (the faculty in the letterhead and in "Melalui") is one blank with two places.
 *
 * The document is edited as text, at the exact places found, so fonts, tables and spacing stay as the template has them.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { meaningOf, type Meaning } from './memoWords.ts';

const MAX_UNZIPPED_BYTES = 50 * 1024 * 1024;   // a defence against zip bombs
const BODY = 'word/document.xml';

export interface MemoField {
  /** Short and stable: the known meaning ("faculty"), or made from the label. */
  id: string;
  /** The words of the template. */
  label: string;
  /** What it means in English, for the labels jwork knows. */
  english: string;
  kind: 'text' | 'date' | 'money' | 'tick';
  /** Often left blank (a reference number given by the office, the second row of a table), so never counted as missing. */
  optional: boolean;
  /** The same in every memo a person writes, so it can be remembered. */
  personal: boolean;
}

/** A piece of a line in the preview: words of the template, or a blank with what the template shows in it. */
export type Part = { text: string } | { field: string; shown: string };
export type Block = { kind: 'line'; parts: Part[] } | { kind: 'table'; /** Has a row of headings. */ headed: boolean; rows: Block[][][] };

/** Where one blank sits in the document's XML. */
type Place =
  | { field: string; how: 'replace'; nodes: { start: number; end: number; from: number; to: number }[] }
  | { field: string; how: 'insert'; paragraph: Paragraph; tab: boolean };

export interface Template {
  /** What the memo is about ("Perkara"), or '' if it does not say. */
  subject: string;
  fields: MemoField[];
  blocks: Block[];
  /** Its boxes to tick are drawn shapes, not cells of a table, so a tick cannot be put in them: the person does it in Word. */
  ticksByHand: boolean;
  /** All the words, for finding the template from a request. */
  text: string;
  /** Internal: the unzipped file, its XML and the places to fill. */
  source: { files: Record<string, Uint8Array>; xml: string; places: Place[] };
}

export class NotATemplate extends Error {}

/* ---------------- reading ---------------- */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] !== '#') return ENTITIES[e] ?? m;
  const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
});
/** Text for XML. Control characters are not allowed in a Word file, so they are dropped. */
const encode = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

interface TextNode { start: number; end: number; raw: string }
interface Piece { text: string; node?: TextNode }
interface Paragraph { start: number; bodyEnd: number; end: number; selfClosing: boolean; pieces: Piece[]; text: string }
interface Cell { items: Item[] }
interface TableNode { rows: Cell[][] }
type Item = { p: Paragraph } | { t: TableNode };

const TOKEN = /<w:t(?: [^>]*)?>([^<]*)<\/w:t>|<w:(tab|br)\/>|<(\/?)w:(p|tc|tr|tbl)(?: [^>]*?)?(\/?)>/g;

/** The document as nested paragraphs and tables, each remembering its place in the XML. */
function readBody(xml: string): Item[] {
  const root: Item[] = [];
  const tables: TableNode[] = [];
  let paragraph: Paragraph | null = null;
  const here = (): Item[] => {
    const row = tables.at(-1)?.rows.at(-1);
    return row?.at(-1)?.items ?? root;
  };
  for (const m of xml.matchAll(TOKEN)) {
    const at = m.index;
    if (m[1] !== undefined) {
      const start = at + m[0].indexOf('>') + 1;
      paragraph?.pieces.push({ text: decode(m[1]), node: { start, end: start + m[1].length, raw: m[1] } });
    } else if (m[2]) {
      paragraph?.pieces.push({ text: m[2] === 'tab' ? '\t' : '\n' });
    } else if (m[4] === 'p') {
      if (m[5]) here().push({ p: { start: at, bodyEnd: at, end: at + m[0].length, selfClosing: true, pieces: [], text: '' } });
      else if (!m[3]) paragraph = { start: at, bodyEnd: at, end: at, selfClosing: false, pieces: [], text: '' };
      else if (paragraph) {
        here().push({ p: { ...paragraph, bodyEnd: at, end: at + m[0].length, text: paragraph.pieces.map(p => p.text).join('') } });
        paragraph = null;
      }
    } else if (m[4] === 'tbl') {
      if (!m[3]) tables.push({ rows: [] });
      else { const t = tables.pop(); if (t) here().push({ t }); }
    } else if (m[4] === 'tr' && !m[3]) tables.at(-1)?.rows.push([]);
    else if (m[4] === 'tc' && !m[3]) tables.at(-1)?.rows.at(-1)?.push({ items: [] });
  }
  return root;
}

const cellParagraphs = (c: Cell) => c.items.flatMap(i => ('p' in i ? [i.p] : []));
const cellText = (c: Cell) => cellParagraphs(c).map(p => p.text).join(' ').replace(/\s+/g, ' ').trim();

/* ---------------- finding the blanks ---------------- */

const PLACEHOLDER = /X{3,}/g;
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();
/** "dan No Matrik: " is "No Matrik"; "Faks: 082-" is "Faks: 082". */
const labelBefore = (s: string) => tidy(s).replace(/^(dan|and|atau|or|serta)\s+/i, '').replace(/[\s:.,(\-–]+$/, '').replace(/^[\s:.,)\-–]+/, '');
const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'blank';

export function readTemplate(bytes: Uint8Array): Template {
  let files: Record<string, Uint8Array>;
  let size = 0;
  try {
    files = unzipSync(bytes, { filter: f => { size += f.originalSize; if (size > MAX_UNZIPPED_BYTES) throw new NotATemplate('This file is too large to open.'); return true; } });
  } catch (e) {
    throw e instanceof NotATemplate ? e : new NotATemplate('This is not a Word (.docx) file. Open it in Word and save it as .docx first.');
  }
  if (!files[BODY]) throw new NotATemplate('This is not a Word (.docx) file. Open it in Word and save it as .docx first.');
  const xml = strFromU8(files[BODY]);
  const body = readBody(xml);

  const fields: MemoField[] = [];
  const places: Place[] = [];
  let subject = '';
  let ticksByHand = false;

  /** The blank with this label, made the first time it is met. */
  const fieldFor = (label: string, options: { tick?: boolean; row?: number } = {}): string => {
    const known: Meaning | undefined = options.tick ? undefined : meaningOf(label);
    const base = options.tick ? `tick_${slug(label)}` : known?.id ?? slug(label);
    const id = options.row ? `${base}_${options.row}` : base;
    if (!fields.some(f => f.id === id)) {
      const n = options.row ? ` (row ${options.row})` : '';
      fields.push({
        id, label: `${label}${n}`, english: known ? `${known.english}${n}` : '', kind: options.tick ? 'tick' : known?.kind ?? 'text',
        optional: !!options.tick || !!known?.optional || (options.row ?? 1) > 1, personal: !!known?.personal,
      });
    }
    return id;
  };

  /** Replaces every XXX of a paragraph. `heading` names it inside a table, where the words before it are only a unit. */
  const lineParts = (p: Paragraph, heading?: { label: string; row?: number }): Part[] => {
    const parts: Part[] = [];
    let from = 0;
    for (const m of p.text.matchAll(PLACEHOLDER)) {
      const before = p.text.slice(from, m.index);
      const field = heading ? fieldFor(heading.label, { row: heading.row }) : fieldFor(labelBefore(before) || 'Isi');
      const nodes: { start: number; end: number; from: number; to: number }[] = [];
      let at = 0;
      for (const piece of p.pieces) {
        const a = Math.max(m.index, at), b = Math.min(m.index + m[0].length, at + piece.text.length);
        // Offsets inside a node are only the same as in the text when it has no entities (&amp;); a run of X never needs one,
        // and what comes before it in the node is measured in the encoded form.
        if (piece.node && b > a) {
          const lead = encodedLength(piece.node.raw, a - at);
          nodes.push({ start: piece.node.start, end: piece.node.end, from: piece.node.start + lead, to: piece.node.start + lead + (b - a) });
        }
        at += piece.text.length;
      }
      if (before) parts.push({ text: before });
      parts.push({ field, shown: m[0] });
      places.push({ field, how: 'replace', nodes });
      from = m.index + m[0].length;
    }
    if (from < p.text.length) parts.push({ text: p.text.slice(from) });
    return parts;
  };

  const blankLine = (p: Paragraph, field: string, tab = false): Part => {
    places.push({ field, how: 'insert', paragraph: p, tab });
    return { field, shown: '' };
  };

  const tableBlock = (t: TableNode): Block => {
    const texts = t.rows.map(r => r.map(cellText));
    const ticks = texts.length > 0 && texts.every(r => r.length === 2 && !r[0] && !!r[1]);
    const drawn = ticks && t.rows.some(r => cellParagraphs(r[0]).some(p => /<w:(pict|drawing|object)\b|<v:/.test(xml.slice(p.start, p.end))));
    if (drawn) ticksByHand = true;
    const headed = texts.length > 1 && texts[0].length >= 3 && texts[0].every(x => !!x && x !== ':') && texts.slice(1).every(r => r.length === texts[0].length);
    return {
      kind: 'table',
      headed,
      rows: t.rows.map((row, r) => row.map((cell, c) => {
        const own = texts[r][c];
        const empty = !own && cellParagraphs(cell).length > 0 && cell.items.every(i => 'p' in i);
        // Which blank an empty cell is, if it is one.
        let field: string | null = null;
        if (empty && ticks && !drawn && c === 0) field = fieldFor(texts[r][1], { tick: true });
        else if (empty && headed && r > 0) field = fieldFor(texts[0][c], { row: texts.length > 2 ? r : undefined });
        else if (empty && c > 1 && /^[:：]$/.test(texts[r][c - 1]) && texts[r][c - 2]) field = fieldFor(labelBefore(texts[r][c - 2]));
        const heading = headed && r > 0 ? { label: texts[0][c], row: texts.length > 2 ? r : undefined } : undefined;
        let placed = false;
        return cell.items.map((item): Block => {
          if ('t' in item) return tableBlock(item.t);
          if (field && !placed) { placed = true; return { kind: 'line', parts: [blankLine(item.p, field)] }; }
          return { kind: 'line', parts: lineParts(item.p, heading) };
        });
      })),
    };
  };

  const blocks = body.map((item): Block => {
    if ('t' in item) return tableBlock(item.t);
    const { p } = item;
    const about = /^\s*(?:perkara|subject|re)\s*\t*\s*:\s*(.+)$/i.exec(p.text);
    if (about && !subject) subject = tidy(about[1].replace(PLACEHOLDER, ''));
    // "Rujukan <tab> : ": a label, a tab and a colon with nothing after it.
    const label = /^\s*([^:\t]{2,40}?)\s*\t+\s*:\s*$/.exec(p.text);
    if (label) return { kind: 'line', parts: [{ text: p.text.trimEnd() + '\t' }, blankLine(p, fieldFor(tidy(label[1])), true)] };
    return { kind: 'line', parts: lineParts(p) };
  });

  const words = (bs: Block[]): string => bs.map(b => (b.kind === 'line' ? b.parts.map(x => ('text' in x ? x.text : ' ')).join('') : b.rows.map(r => r.map(words).join(' ')).join(' '))).join(' ');
  return { subject, fields, blocks, ticksByHand, text: tidy(words(blocks)), source: { files, xml, places } };
}

/** How many characters of the encoded text make up the first `n` characters of the decoded text. */
function encodedLength(raw: string, n: number): number {
  let i = 0;
  for (let done = 0; done < n && i < raw.length; done++) {
    const entity = /^&(#x[0-9a-f]+|#\d+|[a-z]+);/i.exec(raw.slice(i, i + 12));
    i += entity ? entity[0].length : 1;
  }
  return i;
}

/* ---------------- filling ---------------- */

/** The look of the text in a paragraph: its own mark's formatting, without what belongs only to the mark. */
function runLook(xml: string, p: Paragraph): string {
  if (p.selfClosing) return '';
  const props = /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(xml.slice(p.start, p.bodyEnd))?.[1] ?? '';
  const look = /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(props)?.[0] ?? '';
  return look.replace(/<w:(ins|del|rPrChange)\b[\s\S]*?(\/>|<\/w:\1>)/g, '').replace(/<w:highlight [^>]*\/>/g, '');
}

/** A tick in a font that has it, whatever font the template uses. */
const TICK = '<w:r><w:rPr><w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol" w:eastAsia="Segoe UI Symbol" w:cs="Segoe UI Symbol"/><w:sz w:val="18"/></w:rPr><w:t>\u2713</w:t></w:r>';

/**
 * Word needs a line after a table, so a template that ends with a table has an empty one. When a long detail takes an extra
 * line, that empty line alone lands on a new page. Without its height the memo stays on its page and looks the same.
 */
const EMPTY_END = /(<\/w:tbl><w:p(?: [^>]*)?)(?:\/>|>(?:<w:pPr>(?:(?!<\/w:pPr>|<w:sectPr)[\s\S])*<\/w:pPr>)?<\/w:p>)(?=<w:sectPr(?:(?!<w:p[ >])[\s\S])*<\/w:body>)/;
const flatEnd = (xml: string) => xml.replace(EMPTY_END, '$1><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>');

/** The template with these values written in. A blank without a value stays exactly as the template has it. */
export function fillTemplate(template: Template, values: Record<string, string>): Uint8Array {
  const { files, xml, places } = template.source;
  const kinds = new Map(template.fields.map(f => [f.id, f.kind]));
  const edits: { start: number; end: number; text: string }[] = [];
  for (const place of places) {
    const value = (values[place.field] ?? '').trim();
    if (!value) continue;
    if (place.how === 'replace') {
      place.nodes.forEach((n, i) => {
        edits.push({ start: n.from, end: n.to, text: i === 0 ? encode(value.replace(/\s*\n\s*/g, ', ')) : '' });
        // The yellow marking says "still to fill in", so it goes with the XXX it marked.
        const run = Math.max(xml.lastIndexOf('<w:r>', n.start), xml.lastIndexOf('<w:r ', n.start));
        const mark = run < 0 ? null : /<w:highlight [^>]*\/>/.exec(xml.slice(run, n.start));
        if (mark) edits.push({ start: run + mark.index, end: run + mark.index + mark[0].length, text: '' });
      });
      continue;
    }
    const { paragraph: p, tab } = place;
    const lines = value.split(/\s*\n\s*/).map(encode).map(l => `<w:t xml:space="preserve">${l}</w:t>`).join('<w:br/>');
    const run = kinds.get(place.field) === 'tick' ? TICK : `<w:r>${runLook(xml, p)}${tab ? '<w:tab/>' : ''}${lines}</w:r>`;
    if (p.selfClosing) edits.push({ start: p.start, end: p.end, text: `${xml.slice(p.start, p.end).replace(/\/>$/, '>')}${run}</w:p>` });
    else edits.push({ start: p.bodyEnd, end: p.bodyEnd, text: run });
  }
  // From the end to the start, so an edit never moves the place of one still to be made. The same marking can be met twice.
  const seen = new Set<string>();
  let out = xml;
  for (const e of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    const key = `${e.start}:${e.end}`;
    if (e.end > e.start && seen.has(key)) continue;
    seen.add(key);
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return zipSync({ ...files, [BODY]: strToU8(edits.length ? flatEnd(out) : out) });
}
