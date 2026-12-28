/**
 * Runs a linear workflow on real rows, in the browser. Pure logic: everything that touches the outside world
 * (stored datasets, HTTP) comes in through RunContext, so this file can be tested on its own.
 *
 * A run works out the answer and does not act on it. A step that changes the outside world (saving a table) becomes a
 * planned action in the result; `carryOut` makes it, and the app calls that only after the person approves the result.
 *
 * FILTER conditions are parsed by a small hand-written parser. Nothing here uses eval or new Function.
 */
import type { Template } from './docxTemplate.ts';
import { memoTable, nameOf, planMemos } from './memoStep.ts';
import type { PlannedAction, PlannedMessage, RowRecord, RunException, RunRegister, RunResult, Step, StepTrace } from '../types';
import { compileExpression } from './calc.ts';
import { isEmailAddress } from './emailDraft.ts';
import { fillTemplate, unknownPlaceholders } from './mailMerge.ts';
import { isMonthName, localToday, looksLikeDate, readDate, readPeriod, todayNumber, valueDay } from './dates.ts';

export type Row = Record<string, string>;
export interface Table {
  columns: string[];
  rows: Row[];
  /** Set when a database table had more rows than the connection's row limit: only `rows.length` of `total` were read. */
  partial?: { total: number };
}
/**
 * `origin` is 'result' for a table a workflow saved, 'database' for a table in the company's database (read through the
 * connector, never written); absent or 'upload' means the user's own data.
 */
export interface DatasetRef { id: number; name: string; filename: string; origin?: 'upload' | 'result' | 'database'; link?: { label: string; production: boolean; table: string } }

/** What a Database step does when the table already exists. A model never sets this; it defaults to replace. */
export type SaveMode = 'replace' | 'append';
/** What was stored. A context that cannot say (a test double) may return nothing. */
export interface SaveResult { total: number; created: boolean }

export interface RunContext {
  listDatasets: () => Promise<DatasetRef[]>;
  loadDataset: (id: number) => Promise<Table>;
  fetchJson: (url: string) => Promise<unknown>;
  /** A memo template by its file name, for the "Fill in a memo" step. Throws when there is none with that name. */
  loadTemplate?: (name: string) => Promise<Template>;
  /** The date "today" means in conditions and calculations (2026-12-12). Absent: this browser's own date. */
  today?: string;
}

/** What carrying out approved actions needs: the one place a workflow writes. */
export interface ActContext {
  saveTable: (name: string, table: Table, mode: SaveMode) => Promise<SaveResult | void>;
}

/** Thrown in a preview when a step would reach outside the app (a web request). Not an error in the workflow itself. */
export class PreviewStop extends Error {}

export interface RunOptions {
  /** Compute the result without saving anything or calling the web. Used for the live preview. */
  dryRun?: boolean;
}

export type NodeReport = (id: string, state: 'running' | 'complete' | 'error', message: string) => void;

const EMPTY: Table = { columns: [], rows: [] };
const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/i, '');
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function saveModeOf(config: Record<string, string | undefined>): SaveMode {
  const raw = (config.mode ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'replace') return 'replace';
  if (raw === 'append') return 'append';
  throw new Error(`Unknown mode “${config.mode}”. Use replace or append.`);
}

/** The rows of `table` laid out in `target`'s columns, or null if the columns differ (header spelling and order are ignored). */
export function alignToColumns(target: string[], table: Table): Row[] | null {
  const byNorm = new Map(table.columns.map(c => [norm(c), c]));
  const same = [...byNorm.keys()].sort().join('\u0000') === target.map(norm).sort().join('\u0000');
  if (!same || byNorm.size !== table.columns.length) return null;
  return table.rows.map(r => Object.fromEntries(target.map(c => [c, r[byNorm.get(norm(c))!] ?? ''])));
}

export const columnMismatch = (name: string, target: string[], table: Table) =>
  `The columns do not match “${name}”. It has: ${target.join(', ')}. This workflow's result has: ${table.columns.join(', ')}.`;

/** Case- and punctuation-tolerant column lookup: "Stock", "stock" and "STOCK " all find the same column. */
function findColumn(columns: string[], name: string): string | undefined {
  return columns.find(c => c === name) ?? columns.find(c => norm(c) === norm(name));
}

function requireColumn(table: Table, name: string): string {
  const found = findColumn(table.columns, name);
  if (!found) {
    const have = table.columns.length ? table.columns.join(', ') : 'none (no data has been read yet)';
    throw new Error(`There is no column “${name}”. Available columns: ${have}.`);
  }
  return found;
}

/* ---------------- FILTER ---------------- */

type Operand = { col: string } | { lit: string; num?: number };
type Predicate = (row: Row) => boolean;

/** A cell that could not be compared: a blank or a non-number where the condition needs a number. */
export interface Undecided { column: string; value: string; /** What the cell should have held: a number unless said. */ as?: 'date' | 'yes/no' }
/**
 * `keep` is what Run does with the row (the long-standing rule: a blank or a non-number never satisfies a numeric
 * comparison, except `!=`). `decided` is false when that outcome hinged on such a value, in three-valued logic
 * (as SQL treats NULL): `stock < 5 or status == late` is decided for a late row with a blank stock count, because the
 * second part settles it; `stock < 5` alone is not.
 */
export interface CheckedOutcome { keep: boolean; decided: boolean; undecided: Undecided[] }
type Outcome = { keep: boolean; tri: boolean | null; undecided: Undecided[] };
type Evaluator = (row: Row) => Outcome;
const NONE: Undecided[] = [];
const definite = (v: boolean): Outcome => ({ keep: v, tri: v, undecided: NONE });

const isNumeric = (s: string) => s.trim() !== '' && Number.isFinite(Number(s));

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const re = /\s*(?:(\()|(\))|(,)|(<=|>=|!=|==|=|<|>)|("[^"]*"|'[^']*')|([^\s()<>=!"',]+))/y;
  let pos = 0;
  while (pos < text.length) {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m) {
      if (text.slice(pos).trim() === '') break;
      throw new Error(`Cannot read the condition near “${text.slice(pos).trim().slice(0, 12)}”.`);
    }
    tokens.push(m[0].trim());
    pos = re.lastIndex;
  }
  return tokens;
}

const WORD_OPS = new Set(['contains', 'in', 'between', 'during', 'is']);
/** `Qty On Hand is blank`, `Due Date is not empty`: the words that mean an empty cell. */
const BLANK_WORDS = new Set(['blank', 'empty', 'missing']);
const UNIT_WORD = /^(days?|weeks?|months?|years?)$/i;
/** How yes/no columns write their answers. */
export const YES_WORDS = new Set(['yes', 'true', 'y', 't', '1']);
export const NO_WORDS = new Set(['no', 'false', 'n', 'f', '0']);
const SYMBOL_OPS = new Set(['<', '<=', '>', '>=', '==', '=', '!=']);
const isKeyword = (t: string, k: string) => t.toLowerCase() === k;

/** True if a condition mixes `and` with `or` at the same bracket level, where `and` is applied first: easy to misread. */
export function mixesAndOr(condition: string): boolean {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return false; }
  const seen: { and: boolean; or: boolean }[] = [{ and: false, or: false }];
  let inBetween = false;   // the `and` in `x between 1 and 5` belongs to between, not to the logic
  for (const t of tokens) {
    const level = seen[seen.length - 1];
    if (t === '(') seen.push({ and: false, or: false });
    else if (t === ')') { if (seen.length > 1) seen.pop(); }
    else if (t.toLowerCase() === 'between') inBetween = true;
    else if (t.toLowerCase() === 'and') { if (inBetween) inBetween = false; else level.and = true; }
    else if (t.toLowerCase() === 'or') level.or = true;
    if (level.and && level.or) return true;
  }
  return false;
}

/** A condition in plain words, e.g. `stock < 5 and category == Tools` becomes `stock is less than 5 and category is Tools`. */
export function describeCondition(condition: string): string {
  let tokens: string[];
  condition = condition.replace(/`\s*([^`]*?)\s*`/g, '$1');   // `Monthly Salary (RM)` reads as Monthly Salary (RM)
  try { tokens = tokenize(condition); } catch { return condition; }
  const words: Record<string, string> = { '==': 'is', '=': 'is', '!=': 'is not', '<': 'is less than', '<=': 'is at most', '>': 'is more than', '>=': 'is at least', during: 'falls in' };
  // Compared with a date (2026-11-01, today - 30 days), the same signs read as before / after.
  const dateWords: Record<string, string> = { '<': 'is before', '<=': 'is on or before', '>': 'is after', '>=': 'is on or after', '==': 'is on', '=': 'is on' };
  const valueAfter = (at: number) => {
    const out: string[] = [];
    for (let k = at; k < tokens.length && !['and', 'or', ')'].includes(tokens[k].toLowerCase()); k++) out.push(tokens[k].replace(/^["']|["']$/g, ''));
    return out.join(' ');
  };
  return tokens
    .map((t, i) => (dateWords[t] && looksLikeDate(valueAfter(i + 1)) ? dateWords[t] : words[t.toLowerCase()] ?? words[t] ?? (t[0] === '"' || t[0] === "'" ? t.slice(1, -1) : t)))
    .join(' ')
    .replace(/\( /g, '(').replace(/ \)/g, ')').replace(/ ,/g, ',');
}

/** Compiles e.g. `stock < 5 and status contains "late"` into a row predicate. */
export function compileCondition(text: string, columns: string[], today?: string): Predicate {
  const evaluate = parseCondition(text, columns, undefined, today);
  return row => evaluate(row).keep;
}

/** Like compileCondition, but also says whether each row's outcome was really decided (see CheckedOutcome). */
export function checkCondition(text: string, columns: string[], today?: string): (row: Row) => CheckedOutcome {
  const evaluate = parseCondition(text, columns, undefined, today);
  return row => {
    const o = evaluate(row);
    return { keep: o.keep, decided: o.tri !== null, undecided: o.tri === null ? o.undecided : NONE };
  };
}

/** A column name the tokenizer would split: it has a space, a bracket, a comma, a quote or a comparison sign in it. */
const splitsWhenRead = (name: string) => /[\s()<>=!"',]/.test(name.trim());
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Company files name columns like `Monthly Salary (RM)` or `Full Name`. Before a condition is split into words, each such
 * name (any case, outside quoted text) becomes one word that still finds its column (`Monthly_Salary_RM`), so
 * `Monthly Salary (RM) > 6000` reads as a comparison on that column. Longest names first, so `Salary (RM)` cannot take
 * part of `Monthly Salary (RM)`. `written` maps each new word back to the text as it was written.
 */
function joinColumnNames(text: string, columns: string[]): { text: string; written: Map<string, string> } {
  const written = new Map<string, string>();
  const names = columns.filter(splitsWhenRead).sort((a, b) => b.length - a.length);
  if (!names.length && !text.includes('`')) return { text, written };
  if (!names.length) names.push('\u0000');   // nothing to join; the pass below still drops the backticks
  const pattern = new RegExp(`(?<![\\w])(${names.map(n => escapeRegExp(n.trim())).join('|')})(?![\\w])`, 'gi');
  // Quoted text is a value, never a column: leave it as it is. Backticks, as models write them round a column name
  // (`Monthly Salary (RM)`), are dropped with any space just inside them.
  const joined = text.split(/("[^"]*"|'[^']*')/).map((part, i) => (i % 2 ? part : part.replace(/`\s*([^`]*?)\s*`/g, ' $1 ').replace(pattern, match => {
    const word = norm(match).replace(/^./, ch => ch.toUpperCase()) || match;
    const column = findColumn(columns, match.trim());
    const safe = column && norm(column) === norm(word) ? word : match;
    written.set(safe, match);
    return safe;
  }))).join('');
  return { text: joined, written };
}

/** The columns a condition refers to, as written and as found (e.g. `stock` written, `Stock` found). */
export function conditionColumns(text: string, columns: string[]): { written: string; column: string }[] {
  let tokens: string[];
  const joined = joinColumnNames(text, columns);
  try { tokens = tokenize(joined.text); } catch { return []; }
  const out: { written: string; column: string }[] = [];
  for (const t of tokens) {
    if (t[0] === '"' || t[0] === "'" || SYMBOL_OPS.has(t) || ['(', ')', ','].includes(t)) continue;
    if (['and', 'or', 'not', ...WORD_OPS].includes(t.toLowerCase())) continue;
    const column = findColumn(columns, t);
    const as = joined.written.get(t) ?? t;
    if (column && !out.some(o => o.written === as)) out.push({ written: as, column });
  }
  return out;
}

/** A bare word that can be part of a value: not a bracket, comma, operator, quoted text or the words and / or. */
const isBareWord = (t: string | undefined): t is string =>
  t !== undefined && !SYMBOL_OPS.has(t) && !['(', ')', ','].includes(t) && t[0] !== '"' && t[0] !== "'" && !['and', 'or'].includes(t.toLowerCase());

/** One comparison inside a condition: a column against a written value (column-to-column comparisons are not listed). */
export interface Comparison { column: string; op: string; literal: string }

/** The column-against-value comparisons a condition makes, e.g. `region in (South, West)` gives two. Empty if it cannot be read. */
export function conditionComparisons(text: string, columns: string[]): Comparison[] {
  const found: Comparison[] = [];
  try { parseCondition(text, columns, found); } catch { return []; }
  return found;
}

function parseCondition(text: string, columns: string[], collect?: Comparison[], todayText?: string): Evaluator {
  const tokens = tokenize(joinColumnNames(text, columns).text);
  if (!tokens.length) throw new Error('The filter condition is empty.');
  const today = todayNumber(todayText ?? localToday());
  let i = 0;
  let lastLeft: Operand | undefined;   // for `salary > 4000 and < 6000`: the second comparison reuses the column

  const operand = (isLeft: boolean): Operand => {
    const t = tokens[i++];
    if (t === undefined || SYMBOL_OPS.has(t) || t === '(' || t === ')') throw new Error(`The condition “${text}” is incomplete.`);
    if (t[0] === '"' || t[0] === "'") return { lit: t.slice(1, -1) };
    const col = findColumn(columns, t);
    if (col) return { col };
    // A number that starts a date or a span of time (`7 Nov 2026`, `30 days ago`) is read with the words after it.
    if (isNumeric(t) && !(isMonthName(tokens[i]) || UNIT_WORD.test(tokens[i] ?? ''))) return { lit: t, num: Number(t) };
    if (isLeft) {
      throw new Error(`There is no column “${t}”. Available columns: ${columns.join(', ') || 'none (no data has been read yet)'}.`);
    }
    // An unquoted value of several words, such as `supplier == Delta Trading`: the words up to the next and / or / bracket.
    let word = t;
    while (isBareWord(tokens[i]) && !WORD_OPS.has(tokens[i].toLowerCase()) && !findColumn(columns, tokens[i])) word += ` ${tokens[i++]}`;
    return { lit: word };
  };

  const value = (o: Operand, row: Row) => ('col' in o ? row[o.col] ?? '' : o.lit);

  /** One comparison between two operands. */
  const compareOperands = (left: Operand, right: Operand, o: string): Evaluator => {
    // Models write `"Qty On Hand" < 5`. Quoted text that names a column, ordered (< > <= >=) or compared with a number,
    // can only mean that column: the words of a column's name are never smaller than 5. Text against text stays a value.
    const ordering = ['<', '<=', '>', '>='].includes(o);
    const asColumn = (x: Operand, other: Operand): Operand => {
      if (!('lit' in x) || x.num !== undefined) return x;
      const col = findColumn(columns, x.lit);
      return col && (ordering || ('num' in other && other.num !== undefined)) ? { col } : x;
    };
    [left, right] = [asColumn(left, right), asColumn(right, left)];
    // A written date (2026-11-01, 7/11/2026, today - 30 days) makes this a comparison of dates: the cells are read as dates,
    // and a blank or unreadable one cannot be compared, so the row is reported, never quietly left out.
    const dateOf = (x: Operand) => ('lit' in x && x.num === undefined ? valueDay(x.lit, today) : null);
    const leftDay = dateOf(left), rightDay = dateOf(right);
    if (o !== 'contains' && (leftDay !== null || rightDay !== null)) {
      const day = (x: Operand, fixed: number | null, row: Row) => (fixed !== null ? fixed : 'col' in x ? readDate(row[x.col] ?? '')?.day ?? null : null);
      return row => {
        const a = day(left, leftDay, row), b = day(right, rightDay, row);
        if (a !== null && b !== null) return definite(compare(a, b, o));
        const undecided = [left, right].flatMap(x => ('col' in x && !readDate(row[x.col] ?? '') ? [{ column: x.col, value: row[x.col] ?? '', as: 'date' as const }] : []));
        return { keep: o === '!=', tri: null, undecided };
      };
    }
    if (collect && 'col' in left && 'lit' in right) collect.push({ column: left.col, op: o, literal: right.lit });
    const wantsNumber = ('num' in left && left.num !== undefined) || ('num' in right && right.num !== undefined);
    return row => {
      const a = value(left, row);
      const b = value(right, row);
      if (o === 'contains') return definite(a.toLowerCase().includes(b.toLowerCase()));
      if (isNumeric(a) && isNumeric(b)) return definite(compare(Number(a), Number(b), o));
      // Two columns of dates (Closed > Due): compared as dates, so 3/12/2026 comes after 28/11/2026.
      if ('col' in left && 'col' in right && ['<', '<=', '>', '>=', '==', '=', '!='].includes(o)) {
        const da = readDate(a), db = readDate(b);
        if (da && db) return definite(compare(da.day, db.day, o));
        if (da || db) {
          const odd = da ? right.col : left.col;
          return { keep: o === '!=', tri: null, undecided: [{ column: odd, value: row[odd] ?? '', as: 'date' as const }] };
        }
      }
      if (wantsNumber) {
        // A number is compared with text or a blank cell: never equal, never ordered. Run keeps that rule, but the
        // outcome is not really decided, so the cells involved are reported.
        const undecided = [left, right].flatMap(x => ('col' in x && !isNumeric(row[x.col] ?? '') ? [{ column: x.col, value: row[x.col] ?? '' }] : []));
        return { keep: o === '!=', tri: null, undecided };
      }
      const kept = compare(a.trim().toLowerCase(), b.trim().toLowerCase(), o);
      // Two columns, one holding a number and the other a blank or text: compared as text, which is not a real
      // comparison. The outcome (keep) is unchanged, but the cell is reported.
      if ('col' in left && 'col' in right && isNumeric(a) !== isNumeric(b)) {
        const odd = isNumeric(a) ? right.col : left.col;
        return { keep: kept, tri: null, undecided: [{ column: odd, value: row[odd] ?? '' }] };
      }
      return definite(kept);
    };
  };

  // Every part is evaluated (no short-circuit) so an undecided part is seen; the parts are pure, so `keep` is unchanged.
  const allOf = (parts: Evaluator[]): Evaluator => {
    if (parts.length === 1) return parts[0];
    return row => {
      const outs = parts.map(p => p(row));
      const tri = outs.some(x => x.tri === false) ? false : outs.some(x => x.tri === null) ? null : true;
      return { keep: outs.every(x => x.keep), tri, undecided: outs.flatMap(x => x.undecided) };
    };
  };

  const comparison = (): Evaluator => {
    if (tokens[i] === '(') {
      i++;
      const inner = or();
      if (tokens[i++] !== ')') throw new Error(`Missing a closing bracket in “${text}”.`);
      return inner;
    }
    // `not <comparison>`, as in `not returned` or `not (region == South)`: the opposite of what follows.
    if (tokens[i] !== undefined && isKeyword(tokens[i], 'not') && tokens[i + 1]?.toLowerCase() !== 'in') {
      i++;
      const inner = comparison();
      return row => { const o = inner(row); return { keep: !o.keep, tri: o.tri === null ? null : !o.tri, undecided: o.undecided }; };
    }
    const left = tokens[i] !== undefined && SYMBOL_OPS.has(tokens[i]) && lastLeft ? lastLeft : operand(true);
    lastLeft = left;
    // A column on its own (`returned`, `paid and region == South`) asks whether its yes/no answer is yes. A cell that is not
    // a yes/no word cannot answer that: the row is left out and reported as undecided.
    if ('col' in left && (tokens[i] === undefined || tokens[i] === ')' || isKeyword(tokens[i], 'and') || isKeyword(tokens[i], 'or'))) {
      const col = left.col;
      return row => {
        const v = (row[col] ?? '').trim().toLowerCase();
        if (YES_WORDS.has(v)) return definite(true);
        if (NO_WORDS.has(v)) return definite(false);
        return { keep: false, tri: null, undecided: [{ column: col, value: row[col] ?? '', as: 'yes/no' as const }] };
      };
    }
    let op = tokens[i++];
    let negate = false;
    if (op !== undefined && op.toLowerCase() === 'not' && tokens[i]?.toLowerCase() === 'in') { negate = true; op = tokens[i++]; }
    // `Qty On Hand is blank` / `is not blank`: always decided, so it is how a person asks for the rows a count is missing from.
    if (op?.toLowerCase() === 'is') {
      const not = tokens[i]?.toLowerCase() === 'not';
      if (not) i++;
      const word = tokens[i++]?.toLowerCase();
      if (!word || !BLANK_WORDS.has(word) || !('col' in left)) {
        throw new Error(`“is” must be followed by blank or not blank, such as Qty On Hand is blank, in “${text}”.`);
      }
      const col = left.col;
      return row => definite(((row[col] ?? '').trim() === '') !== not);
    }
    // `Claim Date during last month`: the cell's date falls in the period, first and last day included.
    if (op?.toLowerCase() === 'during') {
      const p = operand(false);
      const period = 'lit' in p ? readPeriod(p.lit, today) : null;
      if (!period || !('col' in left)) {
        throw new Error(`“during” needs a date column and a period such as this month, last month, this year, 2026-11 or November 2026, in “${text}”.`);
      }
      const col = left.col;
      return row => {
        const d = readDate(row[col] ?? '');
        return d ? definite(d.day >= period.from && d.day <= period.to) : { keep: false, tri: null, undecided: [{ column: col, value: row[col] ?? '', as: 'date' as const }] };
      };
    }
    if (op === undefined || !(SYMBOL_OPS.has(op) || WORD_OPS.has(op.toLowerCase()))) {
      throw new Error(`Expected a comparison such as < > == contains or in in “${text}”.`);
    }
    if (op.toLowerCase() === 'between') {
      const low = operand(false);
      if (tokens[i]?.toLowerCase() !== 'and') throw new Error(`“between” needs two values joined by and, such as salary between 4000 and 6000, in “${text}”.`);
      i++;
      const high = operand(false);
      return allOf([compareOperands(left, low, '>='), compareOperands(left, high, '<=')]);   // both ends included
    }
    if (op.toLowerCase() === 'in') {
      if (tokens[i++] !== '(') throw new Error(`“in” needs a list in brackets, such as region in (South, West), in “${text}”.`);
      const options: Operand[] = [];
      while (tokens[i] !== ')') {
        if (tokens[i] === undefined) throw new Error(`Missing a closing bracket in “${text}”.`);
        if (tokens[i] === ',') { i++; continue; }
        options.push(operand(false));
      }
      i++;
      if (!options.length) throw new Error(`The list after “in” is empty in “${text}”.`);
      if (collect && 'col' in left) for (const o of options) if ('lit' in o) collect.push({ column: left.col, op: negate ? 'not in' : 'in', literal: o.lit });
      const cell = (o: Operand, row: Row) => ('col' in o ? row[o.col] ?? '' : o.lit);
      return row => {
        const a = cell(left, row);
        const hit = options.some(o => {
          const b = cell(o, row);
          return isNumeric(a) && isNumeric(b) ? Number(a) === Number(b) : a.trim().toLowerCase() === b.trim().toLowerCase();
        });
        return definite(negate ? !hit : hit);
      };
    }
    const right = operand(false);
    return compareOperands(left, right, op.toLowerCase());
  };

  const and = (): Evaluator => {
    const parts = [comparison()];
    while (tokens[i] !== undefined && isKeyword(tokens[i], 'and')) { i++; parts.push(comparison()); }
    return allOf(parts);
  };

  const or = (): Evaluator => {
    const parts = [and()];
    while (tokens[i] !== undefined && isKeyword(tokens[i], 'or')) { i++; parts.push(and()); }
    if (parts.length === 1) return parts[0];
    return row => {
      const outs = parts.map(p => p(row));
      const tri = outs.some(x => x.tri === true) ? true : outs.some(x => x.tri === null) ? null : false;
      return { keep: outs.some(x => x.keep), tri, undecided: outs.flatMap(x => x.undecided) };
    };
  };

  const predicate = or();
  if (i < tokens.length) throw new Error(`Cannot read “${tokens.slice(i).join(' ')}” in the condition.`);
  return predicate;
}

function compare<T extends number | string>(a: T, b: T, op: string): boolean {
  switch (op) {
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '!=': return a !== b;
    default: return a === b; // '=' and '=='
  }
}

/* ---------------- TRANSFORM ---------------- */

const splitList = (s: string) => s.split(/\s*(?:,|;|\band\b)\s*/i).map(x => x.trim()).filter(Boolean);

export type AggFn = 'count' | 'average' | 'sum' | 'min' | 'max';
export interface Aggregate { fn: AggFn; column?: string }

export type TransformOp =
  | { kind: 'select' | 'drop'; names: string[] }
  | { kind: 'rename'; from: string; to: string }
  | { kind: 'sort'; column: string; desc: boolean }
  | { kind: 'limit'; n: number }
  | { kind: 'dedupe'; by: string[] }
  | { kind: 'group'; by: string | null; aggregates: Aggregate[] }
  | { kind: 'join'; dataset: string; left: string; right: string }
  | { kind: 'calc'; name: string; expression: string }
  | { kind: 'unknown'; why: string };

const AGG_WORDS: Record<string, AggFn> = { count: 'count', average: 'average', avg: 'average', mean: 'average', sum: 'sum', total: 'sum', min: 'min', minimum: 'min', max: 'max', maximum: 'max' };

function parseAggregates(list: string): Aggregate[] | string {
  const out: Aggregate[] = [];
  for (const part of splitList(list)) {
    const m = /^(count|average|avg|mean|sum|total|min|minimum|max|maximum)\b\s*(?:of\s+)?(.*)$/i.exec(part);
    if (!m) return `“${part}” is not something that can be calculated (use count, average, sum, min or max).`;
    const fn = AGG_WORDS[m[1].toLowerCase()];
    const column = m[2].trim();
    if (fn !== 'count' && !column) return `“${m[1]}” needs a column, for example “${m[1]} score”.`;
    out.push(fn === 'count' ? { fn } : { fn, column });
  }
  return out.length ? out : 'Say what to calculate, for example “count, average score”.';
}

/** Reads a TRANSFORM operation. Used both to run it and to explain it, so the two cannot drift apart. */
export function parseTransform(operation: string): TransformOp {
  const text = operation.trim();
  let m = /^(?:remove|drop|delete)\s+(?:the\s+)?(?:duplicates?|duplicate\s+rows?)\b\s*(?:by|on)?\s*:?\s*(.*)$/i.exec(text)
    ?? /^(?:dedupe|deduplicate|unique)\b\s*(?:by|on)?\s*:?\s*(.*)$/i.exec(text);
  if (m) return { kind: 'dedupe', by: splitList(m[1]) };
  m = /^group(?:ed)?\s+by\s+(.+?)\s*:\s*(.+)$/i.exec(text);
  if (m) {
    const aggregates = parseAggregates(m[2]);
    return typeof aggregates === 'string' ? { kind: 'unknown', why: aggregates } : { kind: 'group', by: m[1].trim(), aggregates };
  }
  m = /^(?:summari[sz]e|aggregate)\s*:?\s*(.+)$/i.exec(text);
  if (m) {
    const aggregates = parseAggregates(m[1]);
    return typeof aggregates === 'string' ? { kind: 'unknown', why: aggregates } : { kind: 'group', by: null, aggregates };
  }
  m = /^join\s+(.+?)\s+on\s+(.+?)(?:\s*=\s*(.+))?$/i.exec(text);
  if (m) return { kind: 'join', dataset: m[1].trim(), left: m[2].trim(), right: (m[3] ?? m[2]).trim() };
  m = /^(select|keep)\b\s*(?:columns?\b)?\s*:?\s*(.*)$/i.exec(text);
  if (m) {
    const names = splitList(m[2]);
    return names.length ? { kind: 'select', names } : { kind: 'unknown', why: '“select columns” needs the column names.' };
  }
  m = /^(drop|remove)\b\s*(?:columns?\b)?\s*:?\s*(.*)$/i.exec(text);
  if (m) {
    const names = splitList(m[2]);
    return names.length ? { kind: 'drop', names } : { kind: 'unknown', why: '“drop columns” needs the column names.' };
  }
  // `add column Stock Value = Qty On Hand * Unit Price (RM)`, `add column Days Open = days since Opened`
  m = /^(?:add|create|calculate|compute)\s+(?:a\s+)?(?:new\s+)?column\s+(.+?)\s*=\s*(.+)$/i.exec(text);
  if (m) {
    const name = m[1].trim().replace(/^[`"']|[`"']$/g, '').trim();
    return name ? { kind: 'calc', name, expression: m[2].trim() } : { kind: 'unknown', why: '“add column” needs a name, such as add column value = price * quantity.' };
  }
  m = /^rename\s+(.+?)\s+(?:to|as)\s+(.+)$/i.exec(text);
  if (m) return { kind: 'rename', from: m[1].trim(), to: m[2].trim() };
  m = /^sort(?:\s+by)?\s+(.+?)(?:\s+(asc|desc|ascending|descending))?$/i.exec(text);
  if (m) return { kind: 'sort', column: m[1].trim(), desc: /^desc/i.test(m[2] ?? '') };
  m = /^(?:limit|top|first)\s+(\d+)$/i.exec(text);
  if (m) return { kind: 'limit', n: Number(m[1]) };
  return { kind: 'unknown', why: `“${text}” is not an operation the engine understands.` };
}

/** A table together with, for each row, the source rows it stands for (one for a plain row, several for a group). */
interface Tracked { table: Table; ids: number[][] }

type Note = Omit<RunException, 'id' | 'stepId' | 'stepName'> & { key: string };

interface TransformOutcome extends Tracked {
  message: string;
  /** Source rows the step removed, and why (limit, duplicates). */
  dropped?: { ids: number[]; reason: string }[];
  /** The step did not run: why. */
  skipped?: string;
  /** Things worth a person's attention (blank values in a sort, cells left out of an average, unmatched joins). */
  notes?: Note[];
  /** Extra dataset the step read, so a later DATABASE step cannot overwrite it. */
  readDataset?: string;
}

/** Whole numbers stay whole; otherwise at most 2 decimals, so Excel and the reference answers agree. */
export function formatNumber(x: number): string {
  if (Number.isInteger(x)) return String(x);
  return String(Math.round(x * 100) / 100);
}

const sameKey = (s: string) => s.trim().toLowerCase();
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function aggregateName(a: Aggregate, column?: string): string {
  return a.fn === 'count' ? 'count' : `${a.fn}_${column}`;
}

function groupRows(table: Table, ids: number[][], op: Extract<TransformOp, { kind: 'group' }>): TransformOutcome {
  const by = op.by === null ? null : requireColumn(table, op.by);
  const aggs = op.aggregates.map(a => ({ a, column: a.column ? requireColumn(table, a.column) : undefined }));
  const names = aggs.map(({ a, column }) => aggregateName(a, column));
  if (new Set(names).size !== names.length) throw new Error('The same calculation is listed twice.');
  if (by !== null && names.includes(by)) throw new Error(`A calculated column would be named “${by}”, the same as the column grouped by.`);

  const groups = new Map<string, { label: string; idx: number[] }>();
  table.rows.forEach((row, i) => {
    const raw = by === null ? '' : (row[by] ?? '');
    const key = sameKey(raw);
    const g = groups.get(key) ?? { label: raw.trim(), idx: [] };
    g.idx.push(i);
    groups.set(key, g);
  });
  if (by === null && !groups.size) groups.set('', { label: '', idx: [] });

  const columns = by === null ? names : [by, ...names];
  const skippedCells = new Map<string, number[]>();   // aggregate column -> source rows whose cell was blank or text
  const rows: Row[] = [];
  const outIds: number[][] = [];
  for (const g of groups.values()) {
    const row: Row = {};
    if (by !== null) row[by] = g.label;
    aggs.forEach(({ a, column }, k) => {
      if (a.fn === 'count') { row[names[k]] = String(g.idx.length); return; }
      const nums: number[] = [];
      for (const i of g.idx) {
        const cell = table.rows[i][column!] ?? '';
        if (isNumeric(cell)) nums.push(Number(cell));
        else skippedCells.set(column!, [...(skippedCells.get(column!) ?? []), ...ids[i]]);
      }
      if (!nums.length) { row[names[k]] = a.fn === 'sum' ? '0' : ''; return; }
      const value = a.fn === 'sum' ? nums.reduce((x, y) => x + y, 0)
        : a.fn === 'average' ? nums.reduce((x, y) => x + y, 0) / nums.length
        : a.fn === 'min' ? Math.min(...nums) : Math.max(...nums);
      row[names[k]] = formatNumber(value);
    });
    rows.push(row);
    outIds.push(g.idx.flatMap(i => ids[i]));
  }

  const notes: Note[] = [];
  for (const [column, source] of skippedCells) {
    const rowsLeft = [...new Set(source)];
    notes.push({
      key: `aggregate:${column}`, kind: 'aggregate_skipped', severity: 'warning', column, rows: rowsLeft,
      message: `${count(rowsLeft.length, 'row')} ${plural(rowsLeft.length, 'has', 'have')} a blank or non-numeric ${column}, so ${plural(rowsLeft.length, 'it is', 'they are')} left out of the average, sum, min and max of ${column}.`,
    });
  }
  if (by !== null) {
    const blankKey = groups.get('');
    if (blankKey) {
      const rowsBlank = blankKey.idx.flatMap(i => ids[i]);
      notes.push({
        key: `groupkey:${by}`, kind: 'aggregate_skipped', severity: 'warning', column: by, rows: rowsBlank,
        message: `${count(rowsBlank.length, 'row')} ${plural(rowsBlank.length, 'has', 'have')} a blank ${by} and ${plural(rowsBlank.length, 'forms', 'form')} a group with an empty name.`,
      });
    }
  }
  return {
    table: { columns, rows }, ids: outIds,
    message: by === null ? `Summarised ${count(table.rows.length, 'row')} into one` : `Grouped ${count(table.rows.length, 'row')} into ${count(rows.length, 'group')} by ${by}`,
    ...(notes.length ? { notes } : {}),
  };
}

function dedupeRows(table: Table, ids: number[][], op: Extract<TransformOp, { kind: 'dedupe' }>): TransformOutcome {
  const cols = op.by.length ? op.by.map(n => requireColumn(table, n)) : table.columns;
  const first = new Map<string, number>();
  const rows: Row[] = [];
  const outIds: number[][] = [];
  const dropped: { ids: number[]; reason: string }[] = [];
  table.rows.forEach((row, i) => {
    const key = cols.map(c => sameKey(row[c] ?? '')).join('\u0000');
    const at = first.get(key);
    if (at === undefined) { first.set(key, ids[i][0]); rows.push(row); outIds.push(ids[i]); }
    else dropped.push({ ids: ids[i], reason: `duplicate of row ${at}` });
  });
  const removed = table.rows.length - rows.length;
  return {
    table: { columns: table.columns, rows }, ids: outIds,
    message: `Removed ${count(removed, 'duplicate row')} (matched on ${op.by.length ? cols.join(', ') : 'all columns'})`,
    ...(dropped.length ? { dropped } : {}),
  };
}

async function joinRows(table: Table, ids: number[][], op: Extract<TransformOp, { kind: 'join' }>, ctx: RunContext, source?: RunResult['input']): Promise<TransformOutcome> {
  const found = findDataset(await ctx.listDatasets(), op.dataset);
  if (!found) throw new Error(`No dataset matches “${op.dataset}” to join with. Upload it under Knowledge base, Data.`);
  const other = await ctx.loadDataset(found.id);
  const left = requireColumn(table, op.left);
  const right = requireColumn(other, op.right);

  const index = new Map<string, Row[]>();
  for (const r of other.rows) {
    const key = sameKey(r[right] ?? '');
    if (key === '') continue;
    index.set(key, [...(index.get(key) ?? []), r]);
  }
  const added = other.columns.filter(c => !(c === right && right === left));
  const taken = new Set(table.columns);
  const addedNames = added.map(c => {
    let name = c;
    if (taken.has(name)) name = `${c}_${norm(found.name) || 'other'}`;
    while (taken.has(name)) name += '_2';
    taken.add(name);
    return name;
  });

  const unmatched: number[] = [];
  const several: number[] = [];
  const rows = table.rows.map((row, i) => {
    const matches = index.get(sameKey(row[left] ?? '')) ?? [];
    if (!matches.length) unmatched.push(...ids[i]);
    if (matches.length > 1) several.push(...ids[i]);
    const m = matches[0];
    const out: Row = { ...row };
    added.forEach((c, k) => { out[addedNames[k]] = m ? (m[c] ?? '') : ''; });
    return out;
  });

  // The rows only the other list has. One whose match an earlier step left out is not missing, so the source is asked, not only
  // the rows that are left.
  const keysOf = (rows: Row[], column: string) => rows.map(r => sameKey(r[column] ?? ''));
  const before = source && findColumn(source.columns, left);
  const known = new Set([...keysOf(table.rows, left), ...(before ? keysOf(source.rows, before) : [])]);
  const unused = keysOf(other.rows, right).flatMap((key, i) => (key === '' || !known.has(key) ? [i] : []));

  const notes: Note[] = [];
  if (unused.length) notes.push({
    key: `join-unused:${left}`, kind: 'join_unused', severity: 'warning', column: left, rows: [],
    message: `${count(unused.length, 'row')} of “${found.name}” ${plural(unused.length, 'has', 'have')} no match in ${source?.name ?? 'the first list'}, so ${plural(unused.length, 'it is', 'they are')} not in the result.`,
    other: { dataset: found.name, rows: unused.map(i => i + 1), values: unused.map(i => other.rows[i][right] ?? '') },
  });
  if (unmatched.length) notes.push({
    key: `join-unmatched:${left}`, kind: 'join_unmatched', severity: 'warning', column: left, rows: unmatched,
    message: `${count(unmatched.length, 'row')} ${plural(unmatched.length, 'has', 'have')} no match for ${left} in “${found.name}”, so the added columns are blank.`,
  });
  if (several.length) notes.push({
    key: `join-multiple:${left}`, kind: 'join_multiple', severity: 'critical', column: left, rows: several,
    message: `${count(several.length, 'row')} ${plural(several.length, 'matches', 'match')} more than one row in “${found.name}”; only the first match is used, so values may be missing.`,
  });
  return {
    table: { columns: [...table.columns, ...addedNames], rows }, ids,
    message: `Joined “${found.name}” on ${left}: ${rows.length - unmatched.length} of ${count(rows.length, 'row')} matched`,
    readDataset: found.name,
    ...(notes.length ? { notes } : {}),
  };
}

/** `add column Stock Value = Qty On Hand * Unit Price (RM)`: a new column worked out for every row. A row whose cells cannot
 *  be used (blank, text, not a date, a division by zero) gets a blank, and those rows are reported, never filled with a guess. */
function calcColumn(table: Table, ids: number[][], op: Extract<TransformOp, { kind: 'calc' }>, today: string): TransformOutcome {
  if (findColumn(table.columns, op.name)) throw new Error(`A column named “${op.name}” already exists. Give the new column another name.`);
  const expression = compileExpression(op.expression, table.columns, todayNumber(today));
  const missing = new Map<string, { column: string; why: string; ids: number[] }>();
  const rows = table.rows.map((row, i) => {
    const r = expression(row);
    if (r.value === null) {
      for (const m of r.missing) {
        const key = `${m.column}:${m.why === 'blank' ? 'blank' : m.why}`;
        const g = missing.get(key) ?? { column: m.column, why: m.why, ids: [] };
        g.ids.push(...ids[i]);
        missing.set(key, g);
      }
    }
    return { ...row, [op.name]: r.value === null ? '' : formatNumber(r.value) };
  });
  const notes: Note[] = [...missing.values()].map(g => {
    const n = new Set(g.ids).size;
    const what = g.why === 'zero' ? 'divides by zero' : `${plural(n, 'has', 'have')} ${g.why === 'blank' ? 'a blank' : g.why === 'date' ? 'no readable date in' : 'text instead of a number in'} ${g.column}`;
    return {
      key: `calc:${op.name}:${g.column}:${g.why}`, kind: 'calc_blank' as const, severity: 'warning' as const, column: g.column || op.name, rows: [...new Set(g.ids)],
      message: `${count(n, 'row')} ${what}, so ${op.name} is left blank for ${themOrIt(n)}.`,
    };
  });
  const filled = rows.length - new Set(notes.flatMap(x => x.rows)).size;
  return {
    table: { columns: [...table.columns, op.name], rows }, ids,
    message: `Added ${op.name}: worked out for ${filled} of ${count(rows.length, 'row')}`,
    ...(notes.length ? { notes } : {}),
  };
}

/** A few plain-English operations. Anything else is reported as skipped rather than guessed. */
async function transform({ table, ids }: Tracked, operation: string, ctx: RunContext, today: string, source?: RunResult['input']): Promise<TransformOutcome> {
  const op = parseTransform(operation);
  switch (op.kind) {
    case 'select': {
      const cols = op.names.map(n => requireColumn(table, n));
      return { table: { columns: cols, rows: table.rows.map(r => Object.fromEntries(cols.map(c => [c, r[c] ?? '']))) }, ids, message: `Kept ${count(cols.length, 'column')}` };
    }
    case 'drop': {
      const gone = new Set(op.names.map(n => requireColumn(table, n)));
      const cols = table.columns.filter(c => !gone.has(c));
      return { table: { columns: cols, rows: table.rows.map(r => Object.fromEntries(cols.map(c => [c, r[c] ?? '']))) }, ids, message: `Dropped ${count(gone.size, 'column')}` };
    }
    case 'rename': {
      const from = requireColumn(table, op.from);
      if (op.to !== from && table.columns.includes(op.to)) throw new Error(`A column named “${op.to}” already exists.`);
      const cols = table.columns.map(c => (c === from ? op.to : c));
      return { table: { columns: cols, rows: table.rows.map(r => Object.fromEntries(table.columns.map(c => [c === from ? op.to : c, r[c] ?? '']))) }, ids, message: `Renamed ${from} to ${op.to}` };
    }
    case 'sort': {
      const col = requireColumn(table, op.column);
      const dir = op.desc ? -1 : 1;
      // A column of dates (and no plain numbers) is sorted by date, so 3/12/2026 comes after 28/11/2026; rows whose cell
      // is not a date go last, either way round, and are reported.
      const days = table.rows.map(r => readDate(r[col] ?? '')?.day ?? null);
      const byDate = days.some(d => d !== null) && !table.rows.some(r => isNumeric(r[col] ?? ''));
      const order = table.rows.map((_, i) => i).sort((i, j) => {
        if (byDate) {
          const a = days[i], b = days[j];
          return a !== null && b !== null ? dir * (a - b) : a !== null ? -1 : b !== null ? 1 : 0;
        }
        const x = table.rows[i][col] ?? '';
        const y = table.rows[j][col] ?? '';
        return dir * (isNumeric(x) && isNumeric(y) ? Number(x) - Number(y) : x.localeCompare(y));
      });
      // A mostly numeric (or date) column with blanks or text: those rows are not placed by value.
      const odd = table.rows.flatMap((r, i) => ((byDate ? days[i] !== null : isNumeric(r[col] ?? '')) ? [] : ids[i]));
      const numeric = table.rows.length - odd.length;
      return {
        table: { columns: table.columns, rows: order.map(i => table.rows[i]) },
        ids: order.map(i => ids[i]),
        message: `Sorted by ${col} (${dir === 1 ? 'ascending' : 'descending'})`,
        ...(numeric > 0 && odd.length > 0 ? { notes: [{
          key: `sort:${col}`, kind: 'sort_values' as const, severity: 'warning' as const, column: col, rows: odd,
          message: `${count(odd.length, 'row')} ${odd.length === 1 ? 'has' : 'have'} a blank or ${byDate ? 'unreadable date in' : 'non-numeric'} ${col}, so ${odd.length === 1 ? 'its' : 'their'} place in the order is not by ${byDate ? 'date' : 'value'}.`,
        }] } : {}),
      };
    }
    case 'limit': {
      const kept = Math.min(op.n, table.rows.length);
      return {
        table: { columns: table.columns, rows: table.rows.slice(0, op.n) },
        ids: ids.slice(0, op.n),
        message: `Kept the first ${count(kept, 'row')}`,
        ...(ids.length > op.n ? { dropped: ids.slice(op.n).map(g => ({ ids: g, reason: `after the first ${count(op.n, 'row')}` })) } : {}),
      };
    }
    case 'calc': return calcColumn(table, ids, op, today);
    case 'dedupe': return dedupeRows(table, ids, op);
    case 'group': return groupRows(table, ids, op);
    case 'join': return joinRows(table, ids, op, ctx, source);
    default:
      return {
        table, ids,
        message: `Skipped: ${op.why} Rows passed through unchanged. Try “select columns a, b”, “drop columns a”, “rename a to b”, “sort by a desc”, “limit 10”, “remove duplicates by a”, “group by a: sum b”, “join other on a” or “add column c = a * b”.`,
        skipped: op.why,
      };
  }
}

/* ---------------- Sources ---------------- */

export function findDataset(datasets: DatasetRef[], file: string): DatasetRef | undefined {
  const want = [norm(file), norm(stripExt(file))];
  return datasets.find(d => [norm(d.name), norm(d.filename), norm(stripExt(d.filename))].some(k => want.includes(k)));
}

function recordsToTable(data: unknown): Table {
  let list: unknown = data;
  if (!Array.isArray(list) && list && typeof list === 'object') {
    list = Object.values(list).find(Array.isArray);
  }
  if (!Array.isArray(list) || !list.every(x => x && typeof x === 'object' && !Array.isArray(x))) {
    throw new Error('The response is not a list of records (expected JSON like [{"a": 1}, {"a": 2}]).');
  }
  const columns: string[] = [];
  for (const rec of list as Record<string, unknown>[]) for (const k of Object.keys(rec)) if (!columns.includes(k)) columns.push(k);
  const text = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return { columns, rows: (list as Record<string, unknown>[]).map(rec => Object.fromEntries(columns.map(c => [c, text(rec[c])]))) };
}

/* ---------------- CSV export ---------------- */

export function toCsv(table: Table): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  const lines = [table.columns.map(cell).join(','), ...table.rows.map(r => table.columns.map(c => cell(r[c] ?? '')).join(','))];
  return lines.join('\r\n') + '\r\n';
}

/* ---------------- Runner ---------------- */

/** "Stock is blank" / "Stock is “n/a”, not a number", for the rows a condition could not decide. */
function describeUndecided(list: Undecided[]): string {
  const seen = new Map<string, string>();
  for (const u of list) {
    if (!seen.has(u.column)) seen.set(u.column, u.value.trim() === '' ? `${u.column} is blank` : `${u.column} is “${u.value}”, not ${u.as === 'date' ? 'a date' : u.as === 'yes/no' ? 'a yes/no answer' : 'a number'}`);
  }
  return [...seen.values()].join(' and ');
}

const themOrIt = (n: number) => (n === 1 ? 'it' : 'them');

/** How many of the rows each step passed on are kept in its trace, for the Logs panel (shown on screen only, never sent to the AI). */
export const STEP_SAMPLE_ROWS = 50;

export async function runFlow(steps: Step[], ctx: RunContext, report: NodeReport, options: RunOptions = {}): Promise<RunResult> {
  const today = ctx.today ?? localToday();
  let cur: Tracked = { table: EMPTY, ids: [] };
  const sources = new Set<string>();
  const trace: StepTrace[] = [];
  const exceptions: RunException[] = [];
  const actions: PlannedAction[] = [];
  // The row register of the current source: one record per source row, all "kept" until a step removes the row.
  const ledger: { source: string; rows: RowRecord[] } = { source: '', rows: [] };
  let input: RunResult['input'];

  const raise = (step: Step, key: string, e: Omit<RunException, 'id' | 'stepId' | 'stepName'>) =>
    exceptions.push({ id: `${step.id}:${key}`, stepId: step.id, stepName: step.name, ...e });

  const mark = (id: number, status: 'excluded' | 'flagged', step: Step, reason: string) => {
    ledger.rows[id - 1] = { row: id, status, stepId: step.id, reason };
  };

  const startSource = (step: Step, label: string, table: Table, from?: string): Tracked => {
    const unused = ledger.rows.filter(r => r.status === 'kept').length;
    if (ledger.source && unused) {
      raise(step, 'replaced', {
        kind: 'replaced_source', severity: 'warning', rows: [],
        message: `The ${count(unused, 'row')} from ${ledger.source} were not used: “${step.name}” reads ${label} instead.`,
      });
    }
    ledger.source = label;
    ledger.rows = table.rows.map((_, i) => ({ row: i + 1, status: 'kept' }));
    input = { name: label, columns: table.columns, rows: table.rows, ...(from ? { from } : {}) };
    return { table, ids: table.rows.map((_, i) => [i + 1]) };
  };

  for (const step of steps) {
    report(step.id, 'running', 'Running…');
    const rowsIn = cur.table.rows.length;
    const columnsIn = cur.table.columns;
    let skipped = false;
    try {
      let message = '';
      switch (step.type) {
        case 'INPUT':
          for (const id of cur.ids.flat()) mark(id, 'excluded', step, `“${step.name}” starts again with no data`);
          cur = { table: EMPTY, ids: [] };
          message = 'Started';
          break;

        case 'READ_CSV': {
          const file = step.config.file ?? '';
          const found = findDataset(await ctx.listDatasets(), file);
          if (!found) throw new Error(`No dataset matches “${file}”. Upload it under Knowledge base, Data, or pick one in this step's settings.`);
          const from = found.origin === 'database' && found.link ? `the ${found.link.label} database` : undefined;
          const loaded = await ctx.loadDataset(found.id);
          cur = startSource(step, `“${found.name}”`, loaded, from);
          sources.add(norm(found.name));
          message = `Read ${count(cur.table.rows.length, 'row')} from ${found.name}${from ? ` in ${from}` : ''}`;
          if (loaded.partial && loaded.partial.total > loaded.rows.length) {
            const left = loaded.partial.total - loaded.rows.length;
            message += ` (the table has ${count(loaded.partial.total, 'row')})`;
            raise(step, 'partial', {
              kind: 'partial_read', severity: 'critical', rows: [],
              message: `Only the first ${count(loaded.rows.length, 'row')} of “${found.name}” were read: the table has ${count(loaded.partial.total, 'row')}, more than ${from ?? 'the database'} allows in one read. The other ${count(left, 'row')} are not in this result, so totals and lists may be incomplete. Ask IT for a smaller view of the table (for example the last 30 days), or raise the row limit for this connection.`,
            });
          }
          break;
        }

        case 'HTTP_REQUEST': {
          const method = (step.config.method ?? 'GET').toUpperCase();
          const url = step.config.url ?? '';
          if (method !== 'GET') throw new Error('Only GET requests are supported.');
          if (!/^https?:\/\//i.test(url)) throw new Error('The URL must start with http:// or https://.');
          if (options.dryRun) throw new PreviewStop(`This workflow fetches data from ${url}. The preview does not call web addresses; press Run to fetch it.`);
          cur = startSource(step, url, recordsToTable(await ctx.fetchJson(url)));
          message = `Fetched ${count(cur.table.rows.length, 'record')}`;
          break;
        }

        case 'FILTER': {
          const condition = step.config.condition ?? '';
          const check = checkCondition(condition, cur.table.columns, today);
          const plain = describeCondition(condition);
          const rows: Row[] = [];
          const ids: number[][] = [];
          // Rows whose outcome hinged on a blank or non-number, grouped by what happened, the column and the kind of value.
          const groups = new Map<string, { kept: boolean; column: string; blank: boolean; as?: Undecided['as']; ids: number[] }>();
          let flagged = 0;
          cur.table.rows.forEach((row, i) => {
            const own = cur.ids[i];
            const o = check(row);
            if (o.keep) { rows.push(row); ids.push(own); }
            if (!o.decided) {
              const seen = new Set<string>();
              for (const u of o.undecided) {
                const blank = u.value.trim() === '';
                const key = `${o.keep ? 'kept' : 'left'}:${u.column}:${blank ? 'blank' : 'text'}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const g = groups.get(key) ?? { kept: o.keep, column: u.column, blank, as: u.as, ids: [] };
                g.ids.push(...own);
                groups.set(key, g);
              }
              if (!o.keep) {
                flagged++;
                for (const id of own) mark(id, 'flagged', step, `${describeUndecided(o.undecided)}, so “${plain}” could not be checked`);
              }
            } else if (!o.keep) {
              for (const id of own) mark(id, 'excluded', step, `does not match “${plain}”`);
            }
          });
          for (const [key, g] of groups) {
            const what = g.blank ? 'blank' : g.as === 'date' ? 'not a date' : g.as === 'yes/no' ? 'not a yes/no answer' : 'not a number';
            raise(step, key.replace(/^left/, 'undecided'), g.kept
              ? { kind: 'kept_undecided', severity: 'warning', column: g.column, rows: g.ids,
                  message: `${count(g.ids.length, 'row')} kept although ${g.column} is ${what}: “${plain}” could not really be checked on ${themOrIt(g.ids.length)}.` }
              : { kind: 'undecided_rows', severity: 'critical', column: g.column, rows: g.ids,
                  message: `${count(g.ids.length, 'row')} left out because ${g.column} is ${what}, so “${plain}” could not be checked on ${themOrIt(g.ids.length)}.` });
          }
          cur = { table: { columns: cur.table.columns, rows }, ids };
          message = `${rows.length} of ${rowsIn} rows matched${flagged ? `; ${count(flagged, 'row')} could not be checked` : ''}`;
          break;
        }

        case 'TRANSFORM': {
          const out = await transform(cur, step.config.operation ?? '', ctx, today, input);
          cur = { table: out.table, ids: out.ids };
          message = out.message;
          if (out.readDataset) sources.add(norm(out.readDataset));
          for (const d of out.dropped ?? []) for (const id of d.ids) mark(id, 'excluded', step, d.reason);
          if (out.skipped) {
            skipped = true;
            raise(step, 'skipped', {
              kind: 'skipped_step', severity: 'critical', rows: [],
              message: `“${step.name}” did not run: ${out.skipped} Rows passed through unchanged, so the result may not be what was asked for.`,
            });
          }
          for (const { key, ...note } of out.notes ?? []) raise(step, key, note);
          break;
        }

        case 'LLM':
          skipped = true;
          message = 'Skipped: LLM steps do not run yet. Rows passed through unchanged.';
          raise(step, 'skipped', {
            kind: 'skipped_step', severity: 'critical', rows: [],
            message: `“${step.name}” did not run: AI steps do not run yet. Rows passed through unchanged, so the result may not be what was asked for.`,
          });
          break;

        case 'DATABASE': {
          const name = (step.config.table ?? '').trim();
          if (!name) throw new Error('This step needs a table name.');
          const mode = saveModeOf(step.config);
          if (sources.has(norm(name))) throw new Error(`“${name}” is a dataset this workflow reads. Use a different table name so the source data is not overwritten.`);
          const existing = (await ctx.listDatasets()).find(d => norm(d.name) === norm(name));
          if (existing?.origin === 'database') {
            throw new Error(`“${name}” is a table in your company database, and jwork never writes to it. Use a different table name.`);
          }
          if (mode === 'replace' && existing?.origin === 'upload') {
            throw new Error(`“${name}” is data you uploaded, and replacing it would overwrite it. Use a different table name, or set mode to append to add rows to it.`);
          }
          const table = cur.table;
          const rows = count(table.rows.length, 'row');
          if (mode === 'append' && existing) {
            // Checked in a preview too, so the preview shows the same failure a run would.
            const target = await ctx.loadDataset(existing.id);
            if (!alignToColumns(target.columns, table)) throw new Error(columnMismatch(existing.name, target.columns, table));
            if (options.dryRun) {
              message = `Would add ${rows} to “${existing.name}”, which would then have ${count(target.rows.length + table.rows.length, 'row')} (nothing is saved in a preview)`;
              break;
            }
          } else if (options.dryRun) {
            message = mode === 'append'
              ? `Would create “${name}” with ${rows} (nothing is saved in a preview)`
              : `Would save ${rows} to “${name}” (nothing is saved in a preview)`;
            break;
          }
          // Every check above has passed; the save itself waits for the person's approval.
          actions.push({ kind: 'save', stepId: step.id, stepName: step.name, table: name, mode, columns: table.columns, rows: table.rows });
          message = mode === 'append'
            ? `Will add ${rows} to “${name}” when you approve the result (nothing is saved yet)`
            : `Will save ${rows} to “${name}” when you approve the result (nothing is saved yet)`;
          break;
        }

        case 'EMAIL': {
          // One email per row, filled in here. Nothing is sent: after approval each opens as a draft the person sends.
          const table = cur.table;
          const written = (step.config.to ?? '').trim();
          if (!written) throw new Error('This step needs the column that holds the email address.');
          const column = requireColumn(table, written);
          const subject = step.config.subject ?? '';
          const body = step.config.body ?? '';
          if (!subject.trim() && !body.trim()) throw new Error('This step needs a subject or a message.');
          const unknown = [...new Set([...unknownPlaceholders(subject, table.columns), ...unknownPlaceholders(body, table.columns)])];
          if (unknown.length) {
            throw new Error(`The message uses ${unknown.map(n => `{${n}}`).join(', ')}, but ${unknown.length === 1 ? 'that is not a column' : 'those are not columns'}. Available columns: ${table.columns.join(', ')}.`);
          }
          const messages: PlannedMessage[] = [];
          const blank: number[] = [];
          const bad: number[] = [];
          const badSample: string[] = [];
          const byAddress = new Map<string, number[]>();
          table.rows.forEach((row, i) => {
            const address = (row[column] ?? '').trim();
            const src = cur.ids[i] ?? [];
            if (!address) { blank.push(...src); return; }
            if (!isEmailAddress(address)) { bad.push(...src); if (badSample.length < 3) badSample.push(address); return; }
            const seen = address.toLowerCase();
            byAddress.set(seen, [...(byAddress.get(seen) ?? []), ...src]);
            messages.push({ to: address, subject: fillTemplate(subject, row, table.columns), body: fillTemplate(body, row, table.columns), rows: src });
          });
          if (blank.length) {
            raise(step, 'no-email', {
              kind: 'no_email', severity: 'critical', rows: blank, column,
              message: `${count(blank.length, 'row')} ${plural(blank.length, 'has', 'have')} no address in “${column}”, so no email will be prepared for ${themOrIt(blank.length)}.`,
            });
          }
          if (bad.length) {
            raise(step, 'bad-email', {
              kind: 'bad_email', severity: 'critical', rows: bad, column,
              message: `${count(bad.length, 'row')} ${plural(bad.length, 'has', 'have')} an address in “${column}” that is not an email address (${badSample.map(a => `“${a}”`).join(', ')}), so no email will be prepared for ${themOrIt(bad.length)}.`,
            });
          }
          const repeated = [...byAddress.values()].filter(rows => rows.length > 1);
          if (repeated.length) {
            raise(step, 'same-email', {
              kind: 'same_email', severity: 'warning', rows: repeated.flat(), column,
              message: `${count(repeated.length, 'address', 'addresses')} ${plural(repeated.length, 'appears', 'appear')} on more than one row, so ${plural(repeated.length, 'that person gets', 'those people get')} one email for each row.`,
            });
          }
          const emails = count(messages.length, 'email');
          if (!messages.length) message = 'No email to prepare: no row has an email address';
          else if (options.dryRun) message = `Would prepare ${emails}, one per person (nothing is sent in a preview)`;
          else {
            actions.push({ kind: 'email', stepId: step.id, stepName: step.name, column, messages });
            message = `Will prepare ${emails}, one per person, when you approve the result (nothing is sent)`;
          }
          break;
        }

        case 'MEMO': {
          // One memo per row (or one memo when nothing was read), put together here. The Word files are made after approval.
          const name = (step.config.template ?? '').trim();
          if (!name) throw new Error('This step needs a memo template.');
          if (!ctx.loadTemplate) throw new Error('Memo templates cannot be opened here.');
          const template = await ctx.loadTemplate(name);
          const list = ledger.source ? cur.table : null;
          const plan = planMemos(template, step.config, list, cur.ids, today);
          const memos = count(plan.memos.length, 'memo');
          if (!plan.memos.length) { message = 'No memo to prepare: no row is left'; break; }
          if (plan.emptyEverywhere.length) {
            const empty = plan.emptyEverywhere;
            raise(step, `blank:${empty.map(f => f.id).join(',')}`, {
              kind: 'memo_blank', severity: 'critical', rows: [],
              message: `${count(empty.length, 'blank')} still ${plural(empty.length, 'has', 'have')} nothing in ${themOrIt(empty.length)}${list ? ' on every memo' : ''}: ${empty.map(nameOf).join(', ')}. Type ${themOrIt(empty.length)} on the memo, or say why ${plural(empty.length, 'it stays', 'they stay')} blank.`,
            });
          }
          for (const { field, columns, rows } of plan.emptyOnRows) {
            raise(step, `row-blank:${field.id}`, {
              kind: 'memo_blank', severity: 'critical', rows, column: columns[0],
              message: `${count(rows.length, 'memo')} ${plural(rows.length, 'has', 'have')} no ${nameOf(field)}: “${columns.join('” or “')}” is blank in the list. Fill it in there and run again, or say why it stays blank.`,
            });
          }
          if (!list) {
            const table = memoTable(template, plan.memos[0]);
            cur = { table, ids: table.rows.map(() => []) };
          }
          if (options.dryRun) message = `Would prepare ${memos} (nothing is made in a preview)`;
          else {
            actions.push({
              kind: 'memo', stepId: step.id, stepName: step.name, template: name, subject: template.subject || name.replace(/\.docx$/i, ''), single: !list,
              names: Object.fromEntries(template.fields.map(f => [f.id, nameOf(f)])), memos: plan.memos,
            });
            message = `Will make ${memos} in Word when you approve the result`;
          }
          break;
        }

        case 'OUTPUT':
          message = `${count(cur.table.rows.length, 'row')} delivered`;
          break;

        default:
          throw new Error(`“${step.type}” cannot be run yet.`);
      }
      trace.push({
        stepId: step.id, stepName: step.name, type: step.type, rowsIn, rowsOut: cur.table.rows.length, columnsIn, columnsOut: cur.table.columns, message, skipped,
        sample: { rows: cur.table.rows.slice(0, STEP_SAMPLE_ROWS), source: cur.ids.slice(0, STEP_SAMPLE_ROWS) },
      });
      report(step.id, 'complete', message);
    } catch (e) {
      if (e instanceof PreviewStop) throw e;
      const text = e instanceof Error ? e.message : 'Step failed.';
      report(step.id, 'error', text);
      throw new Error(`“${step.name}” stopped the run. ${text}`);
    }
  }

  let register: RunRegister | null = null;
  if (ledger.source) {
    const tally = (s: RowRecord['status']) => ledger.rows.filter(r => r.status === s).length;
    const kept = tally('kept');
    const keptRows = new Set(ledger.rows.filter(r => r.status === 'kept').map(r => r.row));
    const balanced = kept + tally('excluded') + tally('flagged') === ledger.rows.length
      && (() => { const used = cur.ids.flat(); return used.length === kept && new Set(used).size === kept && used.every(id => keptRows.has(id)); })();
    register = { source: ledger.source, total: ledger.rows.length, kept, excluded: tally('excluded'), flagged: tally('flagged'), rows: ledger.rows, balanced };
    const last = steps[steps.length - 1];
    if (!balanced) {
      raise(last, 'unbalanced', {
        kind: 'unbalanced', severity: 'critical', rows: [],
        message: 'The row count does not add up: some rows cannot be accounted for. Do not rely on this result.',
      });
    }
    const inp = input as RunResult['input'];
    if (inp) {
      // Identical rows that both reach the result are counted twice by anything that counts or adds. A "remove
      // duplicates" step takes the copies out of the result, so only workflows that keep them are warned.
      const used = new Set(cur.ids.flat());
      const firstSeen = new Map<string, number>();
      const copies: number[] = [];
      inp.rows.forEach((row, i) => {
        if (!used.has(i + 1)) return;
        const key = inp.columns.map(c => (row[c] ?? '').trim().toLowerCase()).join('\u0000');
        if (firstSeen.has(key)) copies.push(i + 1); else firstSeen.set(key, i + 1);
      });
      if (copies.length) {
        raise(last, 'duplicates', {
          kind: 'duplicate_rows', severity: 'warning', rows: copies,
          message: `${count(copies.length, 'row')} ${plural(copies.length, 'is', 'are')} an exact copy of an earlier row and ${plural(copies.length, 'is', 'are')} counted again in the result. Add a “remove duplicates” step if the copies should not count.`,
        });
      }
    }
    if (cur.table.rows.length === 0) {
      raise(last, 'no-rows', { kind: 'no_rows', severity: 'warning', rows: [], message: 'The result has no rows.' });
    }
  }

  return {
    columns: cur.table.columns, rows: cur.table.rows,
    message: `Ran ${count(steps.length, 'step')}. The result has ${count(cur.table.rows.length, 'row')}.`,
    lineage: cur.ids, trace, exceptions, register, input, today,
    ...(options.dryRun ? {} : { actions }),
  };
}

/** Makes the approved actions, in order, and says what each one did. Call it only for an approved result. */
export async function carryOut(actions: PlannedAction[], ctx: ActContext): Promise<{ stepId: string; message: string }[]> {
  const done: { stepId: string; message: string }[] = [];
  for (const a of actions) {
    if (a.kind === 'email') {
      // Nothing leaves the browser here: the person opens each draft and sends it from their own email.
      done.push({ stepId: a.stepId, message: `${count(a.messages.length, 'email')} ready to open, one per person. Each opens as a draft you send yourself.` });
      continue;
    }
    if (a.kind === 'memo') {
      done.push({ stepId: a.stepId, message: `${count(a.memos.length, 'memo')} ready to download as Word files.` });
      continue;
    }
    const rows = count(a.rows.length, 'row');
    const saved = await ctx.saveTable(a.table, { columns: a.columns, rows: a.rows }, a.mode);
    const message = a.mode === 'replace' ? `Saved ${rows} to “${a.table}” in the Data library (replaces earlier contents)`
      : saved && saved.created ? `Created “${a.table}” in the Data library with ${rows}`
      : `Added ${rows} to “${a.table}”${saved ? `, which now has ${count(saved.total, 'row')}` : ''}`;
    done.push({ stepId: a.stepId, message });
  }
  return done;
}
