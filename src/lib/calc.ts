/**
 * Calculated columns: the expression of `add column Stock Value = Qty On Hand * Unit Price (RM)`, read by a small
 * hand-written parser (nothing here uses eval or new Function), like FILTER conditions.
 *
 *   arithmetic     + - * / and brackets, with numbers and column names (names with spaces and brackets are fine:
 *                  the longest column name that fits is read first, so "Unit Price (RM)" is one name, not a bracket)
 *   days since X   whole days from the date in X to today (days until X: from today to X)
 *   days between X and Y   whole days from the date in X to the date in Y
 *
 * A row whose cell is blank, or not a number (or not a date where a date is needed), gets a BLANK result, never a guessed
 * one, and the engine reports those rows. Division by zero is blank too.
 */
import { readDate } from './dates.ts';

type Row = Record<string, string>;

export interface Missing { column: string; value: string; why: 'blank' | 'text' | 'date' | 'zero' }
export interface Calculated { value: number | null; missing: Missing[] }
export type Expression = (row: Row) => Calculated;

const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const isNumeric = (s: string) => s.trim() !== '' && Number.isFinite(Number(s));
const noSuchColumn = (word: string, columns: string[]) =>
  new Error(`There is no column “${word}”. Available columns: ${columns.join(', ') || 'none (no data has been read yet)'}.`);

/** The column a written name refers to, ignoring case and punctuation ("unit_price_rm" finds "Unit Price (RM)"). */
function resolve(name: string, columns: string[]): string | undefined {
  const n = name.trim().replace(/^[`"']|[`"']$/g, '');
  return columns.find(c => c === n) ?? columns.find(c => norm(c) === norm(n));
}

type Token = { col: string } | { num: number } | { op: string };

function tokenize(text: string, columns: string[]): Token[] {
  const byLength = [...columns].sort((a, b) => b.length - a.length);
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    // A quoted or backticked column name: `Unit Price (RM)`.
    if (ch === '`' || ch === '"' || ch === "'") {
      const end = text.indexOf(ch, i + 1);
      if (end < 0) throw new Error(`A quote is not closed in “${text}”.`);
      const col = resolve(text.slice(i + 1, end), columns);
      if (!col) throw noSuchColumn(text.slice(i + 1, end), columns);
      tokens.push({ col });
      i = end + 1;
      continue;
    }
    const rest = text.slice(i).toLowerCase();
    const name = byLength.find(c => {
      const lc = c.trim().toLowerCase();
      return lc && rest.startsWith(lc) && !/[a-z0-9_]/i.test(text[i + lc.length] ?? '') && !/[a-z0-9_]/i.test(text[i - 1] ?? '');
    });
    if (name) { tokens.push({ col: name }); i += name.trim().length; continue; }
    const num = /^\d+(?:\.\d+)?/.exec(text.slice(i));
    if (num) { tokens.push({ num: Number(num[0]) }); i += num[0].length; continue; }
    if ('+-*/()×÷'.includes(ch)) { tokens.push({ op: ch === '×' ? '*' : ch === '÷' ? '/' : ch }); i++; continue; }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
    if (word) {
      const col = resolve(word[0], columns);
      if (!col) throw noSuchColumn(word[0], columns);
      tokens.push({ col });
      i += word[0].length;
      continue;
    }
    throw new Error(`Cannot read “${text.slice(i, i + 12)}” in the calculation “${text}”. Use + - * / and brackets with numbers and column names.`);
  }
  return tokens;
}

const blankOf = (column: string, value: string): Missing => ({ column, value, why: value.trim() === '' ? 'blank' : 'text' });

function arithmetic(text: string, columns: string[]): Expression {
  const tokens = tokenize(text, columns);
  if (!tokens.length) throw new Error('The calculation is empty.');
  let i = 0;
  const isOp = (t: Token | undefined, ...ops: string[]) => !!t && 'op' in t && ops.includes(t.op);

  const factor = (): Expression => {
    const t = tokens[i++];
    if (!t) throw new Error(`The calculation “${text}” is incomplete.`);
    if ('num' in t) { const v = t.num; return () => ({ value: v, missing: [] }); }
    if ('col' in t) {
      const col = t.col;
      return row => {
        const cell = row[col] ?? '';
        return isNumeric(cell) ? { value: Number(cell), missing: [] } : { value: null, missing: [blankOf(col, cell)] };
      };
    }
    if (t.op === '-') { const inner = factor(); return row => { const r = inner(row); return { value: r.value === null ? null : -r.value, missing: r.missing }; }; }
    if (t.op === '(') {
      const inner = sum();
      if (!isOp(tokens[i++], ')')) throw new Error(`Missing a closing bracket in “${text}”.`);
      return inner;
    }
    throw new Error(`The calculation “${text}” has “${t.op}” where a number or a column was expected.`);
  };

  const binary = (next: () => Expression, ops: string[]) => (): Expression => {
    let left = next();
    while (isOp(tokens[i], ...ops)) {
      const op = (tokens[i++] as { op: string }).op;
      const a = left, b = next();
      left = row => {
        const x = a(row), y = b(row);
        const missing = [...x.missing, ...y.missing];
        if (x.value === null || y.value === null) return { value: null, missing };
        if (op === '/' && y.value === 0) return { value: null, missing: [...missing, { column: '', value: '0', why: 'zero' }] };
        const value = op === '+' ? x.value + y.value : op === '-' ? x.value - y.value : op === '*' ? x.value * y.value : x.value / y.value;
        return { value, missing };
      };
    }
    return left;
  };
  const term = binary(factor, ['*', '/']);
  const sum = binary(term, ['+', '-']);

  const expression = sum();
  if (i < tokens.length) throw new Error(`Cannot read the end of the calculation “${text}”.`);
  return expression;
}

function dateColumn(name: string, columns: string[]): string {
  const col = resolve(name, columns);
  if (!col) throw noSuchColumn(name.trim(), columns);
  return col;
}

/** Days from the date in column `a` (or today) to the date in column `b` (or today). */
function daysFrom(a: string | null, b: string | null, today: number): Expression {
  const day = (col: string | null, row: Row): { day: number | null; missing: Missing[] } => {
    if (col === null) return { day: today, missing: [] };
    const cell = row[col] ?? '';
    const d = readDate(cell);
    return d ? { day: d.day, missing: [] } : { day: null, missing: [{ column: col, value: cell, why: cell.trim() === '' ? 'blank' : 'date' }] };
  };
  return row => {
    const x = day(a, row), y = day(b, row);
    const missing = [...x.missing, ...y.missing];
    return x.day === null || y.day === null ? { value: null, missing } : { value: y.day - x.day, missing };
  };
}

/** Reads a calculation for the given columns. `today` is a day number (src/lib/dates.ts). Throws on anything it cannot read. */
export function compileExpression(text: string, columns: string[], today: number): Expression {
  const s = text.trim();
  let m = /^(?:the\s+)?(?:number\s+of\s+)?days\s+(since|until|till|to)\s+(.+)$/i.exec(s);
  if (m) {
    const col = dateColumn(m[2], columns);
    return /since/i.test(m[1]) ? daysFrom(col, null, today) : daysFrom(null, col, today);
  }
  m = /^(?:the\s+)?(?:number\s+of\s+)?days\s+(?:between|from)\s+(.+?)\s+(?:and|to)\s+(.+)$/i.exec(s);
  if (m) return daysFrom(dateColumn(m[1], columns), dateColumn(m[2], columns), today);
  return arithmetic(s, columns);
}

/** The columns a calculation reads, as found (for explanations and checks). Empty if it cannot be read. */
export function expressionColumns(text: string, columns: string[]): string[] {
  const s = text.trim();
  const m = /^(?:the\s+)?(?:number\s+of\s+)?days\s+(?:since|until|till|to)\s+(.+)$/i.exec(s)
    ?? /^(?:the\s+)?(?:number\s+of\s+)?days\s+(?:between|from)\s+(.+?)\s+(?:and|to)\s+(.+)$/i.exec(s);
  try {
    if (m) return m.slice(1).filter(Boolean).map(x => dateColumn(x, columns));
    return [...new Set(tokenize(s, columns).flatMap(t => ('col' in t ? [t.col] : [])))];
  } catch { return []; }
}
