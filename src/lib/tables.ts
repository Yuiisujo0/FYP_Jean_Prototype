/**
 * Reads CSV text into columns and rows, in the browser, and holds the rules every table is read by (title lines, a TOTAL
 * line); Excel files are read in upload.ts on top of these. A port of backend/app/tables.py:
 * tests/tables.test.ts checks that both read the same files into identical tables (including odd cases such as blank
 * header cells, duplicate columns, dates, times and formulas), so uploads behave the same with or without the backend.
 *
 * Every cell becomes a string, as the engine expects. Nothing here is sent anywhere: the file never leaves the browser.
 */

export type Row = Record<string, string>;
export interface Table { columns: string[]; rows: Row[] }
export interface Parsed extends Table { sheet: string | null; notes: string[] }

export const MAX_ROWS = 50_000;

/** Case- and punctuation-insensitive key, the same as the engine's and the backend's `norm`. */
export const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
export const stripExt = (name: string) => name.replace(/\.[A-Za-z0-9]{1,5}$/, '');

/* ---------------- header and rows ---------------- */

/** A table as read from a file, with what the reader left out and why, to show the person before it is saved. */
export interface ReadTable extends Table { notes: string[] }

const filled = (r: string[]) => r.reduce((n, c) => n + (c.trim() !== '' ? 1 : 0), 0);
/** A last line that only totals the rows above ("TOTAL", "Grand total", "Jumlah"), not a row of its own. */
const TOTAL_LINE = /^(grand\s+)?(total|totals|jumlah)\s*:?$/i;

/** The header and rows only; see readMatrix. */
export function tableFromMatrix(matrix: string[][]): Table {
  const { columns, rows } = readMatrix(matrix);
  return { columns, rows };
}

/**
 * The header is the first non-empty row, except that title lines above it are skipped: company reports often start with
 * the company name, a title or "Prepared by ..." on lines of their own. A line with one filled cell counts as a title when
 * a line with two or more follows within the first 30 non-empty lines; that line is the header. Blank rows are skipped,
 * trailing empty columns are dropped, and a last line that is only a total ("TOTAL" in its first filled cell) is left out,
 * because it would count as one more row. Whatever is left out is said in `notes`. backend/app/tables.py does the same.
 */
export function readMatrix(matrix: string[][]): ReadTable {
  const lines = matrix.flatMap((r, i) => (filled(r) ? [i] : []));
  if (!lines.length) throw new Error('The file has no header row.');
  const wide = lines.slice(0, 30).find(i => filled(matrix[i]) >= 2);
  let at = wide ?? lines[0];
  const notes: string[] = [];
  const titles = lines.filter(i => i < at).length;
  if (titles) notes.push(`Skipped ${titles === 1 ? 'a title line' : `${titles} title lines`} above the table.`);
  const header = matrix[at].map(c => c.trim());
  while (header.length && !header[header.length - 1]) header.pop();
  const columns = header.map((h, i) => h || `column_${i + 1}`);
  if (new Set(columns.map(c => c.toLowerCase())).size !== columns.length) throw new Error('Column names must be unique.');
  const rows: Row[] = [];
  for (at++; at < matrix.length; at++) {
    const r = matrix[at];
    if (!r.some(c => c.trim() !== '')) continue;
    if (rows.length >= MAX_ROWS) throw new Error(`Too many rows (limit ${MAX_ROWS}).`);
    rows.push(Object.fromEntries(columns.map((col, i) => [col, i < r.length ? r[i].trim() : ''])));
  }
  const last = rows.length > 1 ? Object.values(rows[rows.length - 1]).find(v => v !== '') ?? '' : '';
  if (TOTAL_LINE.test(last)) {
    rows.pop();
    notes.push(`Left out the last line, “${last}”: it totals the rows above, so it would count as one more row.`);
  }
  return { columns, rows, notes };
}

/* ---------------- CSV ---------------- */

/** A CSV reader that follows the rules of Python's csv module (quotes, doubled quotes, newlines in cells, any line ending). */
function readCsv(text: string, delimiter: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let state: 'recordStart' | 'fieldStart' | 'field' | 'quoted' | 'afterQuote' = 'recordStart';
  const endField = () => { row.push(field); field = ''; };
  const endRecord = () => { out.push(row); row = []; state = 'recordStart'; };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const newline = c === '\n' || c === '\r';
    if (newline && c === '\r' && text[i + 1] === '\n' && state !== 'quoted') i++;   // \r\n is one line ending
    switch (state) {
      case 'recordStart':
      case 'fieldStart':
        if (c === '"') state = 'quoted';
        else if (c === delimiter) { endField(); state = 'fieldStart'; }
        else if (newline) { if (state === 'recordStart') out.push([]); else { endField(); endRecord(); } }
        else { field += c; state = 'field'; }
        break;
      case 'field':
        if (c === delimiter) { endField(); state = 'fieldStart'; }
        else if (newline) { endField(); endRecord(); }
        else field += c;
        break;
      case 'quoted':
        if (c === '"') state = 'afterQuote'; else field += c;
        break;
      case 'afterQuote':
        if (c === '"') { field += '"'; state = 'quoted'; }
        else if (c === delimiter) { endField(); state = 'fieldStart'; }
        else if (newline) { endField(); endRecord(); }
        else { field += c; state = 'field'; }   // lenient, as Python is: text after a closing quote is kept
        break;
    }
  }
  if (state !== 'recordStart') { endField(); out.push(row); }
  return out;
}

export function parseCsv(text: string, delimiter = ','): Table {
  const { columns, rows } = readCsvTable(text, delimiter);
  return { columns, rows };
}

export const readCsvTable = (text: string, delimiter: string) => readMatrix(readCsv(text.replace(/^﻿+/, ''), delimiter));
