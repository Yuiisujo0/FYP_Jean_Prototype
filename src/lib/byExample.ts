/**
 * Build from an example (FR-21, FR-22): the user gives a source table and a table made from it (for example last month's
 * reorder list made by hand), and this finds steps from the engine's fixed operations that turn one into the other.
 *
 * It works like the programming-by-example systems in Chapter 2: candidates are generated from what the example shows
 * (which source rows it holds, which columns, what order), and every candidate is run by the real engine in a dry run and
 * compared with the example cell by cell. A candidate is accepted only when it reproduces the example exactly, so the
 * answer is never a guess. When several readings reproduce it (the 5 highest scores, or every score above 85), the
 * simplest is chosen and the others are offered, because only the user knows which was meant. Runs entirely in the
 * browser: no cell value goes anywhere.
 *
 * A person can forget a row. A rule that fits such a list exactly is then often a strange one (stock 23 or more, to leave
 * out the one forgotten item). So simpler rules that give every example row and one or two more are looked at too, and
 * when one is clearly simpler the rows it adds are reported as a doubt, for the user to settle.
 *
 * Covered: filter (one to three conditions, including two columns compared and blanks kept or left out as the example
 * shows), sort, limit, choose, rename and order columns, remove duplicates, a calculated column (two columns added,
 * subtracted, multiplied or divided), a join with another table in the library, and group by one column with count, sum,
 * average, min and max.
 */
import { readDate } from './dates.ts';
import { checkCondition, formatNumber, runFlow, type RunContext, type Table } from './engine.ts';
import type { Step } from '../types';

type Row = Record<string, string>;
export interface BareStep { type: string; config: Record<string, string> }

export interface ExampleInput {
  /** The dataset the steps read, by its name in the Data library. */
  sourceName: string;
  source: Table;
  example: Table;
  /** Other tables in the library, which a join may take columns from. */
  others?: { name: string; table: Table }[];
  /** The date "today" means in conditions. */
  today?: string;
  /** At most this many candidates are run (each run is a dry run of the whole workflow). */
  budget?: number;
}

/** One set of steps that gives the example, with what the example settled or left open. */
export interface Reading { steps: BareStep[]; notes: string[] }

/** A simpler reading that gives every example row and these as well: left out on purpose, or forgotten? */
export interface Doubt extends Reading { rows: Row[] }

export interface ExampleOutcome {
  /** exact: the steps give the example exactly. close: the nearest steps found, with the rows that differ. none: nothing ran. */
  outcome: 'exact' | 'close' | 'none';
  steps: BareStep[];
  /** Example rows the steps also give (in the same place, for an exact match). */
  matched: number;
  total: number;
  /** For a close match: example rows the steps do not give, and rows the steps give that the example lacks. */
  missing: Row[];
  extra: Row[];
  /** Decisions the example settled or left open, in plain words (a limit that could be 5 to 8, blanks kept). */
  notes: string[];
  /** Other readings that also give the example exactly but would differ on other data. */
  alternatives: Reading[];
  /** Rows that may be missing from the example, with the simpler steps that would give them. */
  doubt?: Doubt;
  /** The steps only name the example's own rows (order_id in O15, O19, O21), so they would find nothing new next month. */
  noRule?: boolean;
  /** Why nothing exact could be found. */
  reason?: string;
  /** The result of the chosen steps, to show next to the example. */
  result?: Table;
  /** How many candidates were run. */
  tried: number;
}

/* ---------------- values ---------------- */

const isNumeric = (s: string) => s.trim() !== '' && Number.isFinite(Number(s.trim()));
const key = (s: string) => s.trim().toLowerCase();
const normName = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const isBlank = (s: string | undefined) => (s ?? '').trim() === '';
const numericColumn = (t: Table, c: string) => {
  const f = t.rows.map(r => r[c] ?? '').filter(v => !isBlank(v));
  return f.length > 0 && f.filter(isNumeric).length / f.length >= 0.8;
};

/** Two cells are the same when their text is, or when both are numbers of the same value (4.50 and 4.5). */
export function sameCell(a: string | undefined, b: string | undefined): boolean {
  const x = (a ?? '').trim(), y = (b ?? '').trim();
  if (x === y) return true;
  return isNumeric(x) && isNumeric(y) && Number(x) === Number(y);
}
const sameRow = (a: Row, b: Row, ca: string[], cb: string[]) => ca.every((c, i) => sameCell(a[c], b[cb[i]]));

/* ---------------- writing conditions ---------------- */

const PLAIN = /^[A-Za-z_][A-Za-z0-9_ ]*$/;
const col = (c: string) => (PLAIN.test(c) && !/\b(and|or|not|in|is|between|contains)\b/i.test(c) ? c : `"${c.replace(/"/g, "'")}"`);
const lit = (v: string) => (isNumeric(v) ? v.trim() : v.includes('"') ? `'${v.trim()}'` : `"${v.trim()}"`);
const list = (vs: string[]) => `(${vs.map(lit).join(', ')})`;
const fmt = formatNumber;

/** The roundest numbers inside an interval (5 between 4 and 8, 6000 between 5800 and 6200), with how round they are. */
function roundestIn(lo: number, hi: number, loOpen: boolean, hiOpen: boolean): { values: number[]; unit: number } | null {
  const inside = (x: number) => (loOpen ? x > lo + 1e-9 : x >= lo - 1e-9) && (hiOpen ? x < hi - 1e-9 : x <= hi + 1e-9);
  for (let p = 6; p >= -2; p--) {
    for (const unit of [10 ** p, 5 * 10 ** (p - 1)]) {
      const values: number[] = [];
      for (let x = Math.ceil((lo - 1e-9) / unit) * unit; x <= hi + 1e-9 && values.length < 50; x += unit) {
        const v = Math.round(x * 100) / 100;
        if (inside(v)) values.push(v);
      }
      if (values.length) return { values, unit };
    }
  }
  return null;
}

/**
 * A limit between the rows kept and the rows left out. `edge` is the kept value nearest the gap. Of the two ways to write
 * it (below 5, or 4 or less), the roundest number wins, then the one nearest the kept rows, then `<` for an upper limit
 * and `>=` for a lower one, as people usually say "below 5" and "10 or more".
 */
function limitBetween(kept: number, other: number, upper: boolean): { op: string; t: number } {
  const a = upper
    ? [{ op: '<', r: roundestIn(kept, other, true, false) }, { op: '<=', r: roundestIn(kept, other, false, true) }]
    : [{ op: '>=', r: roundestIn(other, kept, true, false) }, { op: '>', r: roundestIn(other, kept, false, true) }];
  const options = a.flatMap(({ op, r }) => (r ? r.values.map(t => ({ op, t, unit: r.unit })) : []));
  if (!options.length) return { op: upper ? '<=' : '>=', t: kept };
  options.sort((x, y) => y.unit - x.unit || Math.abs(x.t - kept) - Math.abs(y.t - kept));
  return options[0];
}

/* ---------------- conditions ---------------- */

interface Atom {
  text: string;
  /** Which rows it keeps (the engine's own rule: a blank never meets a numeric comparison). */
  keep: boolean[];
  /** Lower is simpler and more likely what a person meant. */
  cost: number;
  /** The columns it reads, to tell genuinely different readings apart. */
  cols: string[];
  note?: string;
  /** The single conditions joined by "and" to make it; absent for a single condition. */
  parts?: string[];
  /** Picks rows by a value almost every row has its own of (an id, a name). */
  names?: boolean;
}

const partsOf = (a: Atom) => a.parts ?? (a.text ? [a.text] : []);

/**
 * Which rows a condition keeps. With `wanted`, a condition that keeps a wanted row only by an undecided comparison (a blank
 * compared with a number as text) is refused: its plain-words meaning would not be what it does.
 */
function keepsOf(text: string, table: Table, today?: string, wanted?: boolean[]): boolean[] | null {
  try {
    const check = checkCondition(text, table.columns, today);
    const out = table.rows.map(r => check(r));
    if (wanted && out.some((o, i) => wanted[i] && o.keep && !o.decided)) return null;
    return out.map(o => o.keep);
  } catch {
    return null;
  }
}

/** Conditions that keep every wanted row and leave out at least one other. */
function atomsFor(table: Table, wanted: boolean[], today?: string): Atom[] {
  const rows = table.rows;
  const atoms: Atom[] = [];
  const push = (text: string, cost: number, cols: string[], note?: string, names?: boolean) => {
    if (atoms.some(a => a.text === text)) return;
    const keep = keepsOf(text, table, today, wanted);
    if (keep && keep.every((k, i) => k || !wanted[i]) && keep.some((k, i) => !k && !wanted[i])) atoms.push({ text, keep, cost, cols, note, names });
  };
  const numericCols = table.columns.filter(c => numericColumn(table, c));

  for (const c of table.columns) {
    const inside = rows.filter((_, i) => wanted[i]).map(r => r[c] ?? '');
    const outside = rows.filter((_, i) => !wanted[i]).map(r => r[c] ?? '');
    const blanksIn = inside.filter(isBlank).length;
    const blanksOut = outside.filter(isBlank).length;
    const filled = rows.map(r => r[c] ?? '').filter(v => !isBlank(v));
    const distinct = new Set(filled.map(key));
    // A column where almost every row differs (ids, names, prices): one value matching there is likely a coincidence.
    const varied = distinct.size > Math.max(6, rows.length * 0.5) ? 12 : 0;

    if (blanksIn === inside.length && blanksIn > 0) push(`${col(c)} is blank`, 1, [c]);
    if (blanksIn === 0 && blanksOut > 0) push(`${col(c)} is not blank`, 2, [c]);

    if (numericCols.includes(c)) {
      const nIn = inside.filter(isNumeric).map(Number);
      const all = filled.filter(isNumeric).map(Number).sort((a, b) => a - b);
      const orBlank = (cond: string) => (blanksIn > 0 ? `(${cond} or ${col(c)} is blank)` : cond);
      const blankNote = blanksIn > 0
        ? `Your example keeps the ${blanksIn === 1 ? 'row' : `${blanksIn} rows`} where ${c} is blank, so the steps keep blank ${c} too.`
        : blanksOut > 0 ? `Your example leaves out the ${blanksOut === 1 ? 'row' : `${blanksOut} rows`} where ${c} is blank, so the steps do too. The review will still list ${blanksOut === 1 ? 'it' : 'them'}.` : '';
      if (!nIn.length) continue;
      const max = Math.max(...nIn), min = Math.min(...nIn);
      const above = all.find(v => v > max);
      if (above !== undefined) {
        const { op, t } = limitBetween(max, above, true);
        const open = above - max > 1 || !Number.isInteger(max)
          ? ` Any limit between ${fmt(max)} and ${fmt(above)} keeps the same rows; jwork used ${c} ${op} ${fmt(t)}. Check that it is the limit you meant.` : '';
        push(orBlank(`${col(c)} ${op} ${fmt(t)}`), 3, [c], (blankNote + open).trim() || undefined);
      }
      const below = [...all].reverse().find(v => v < min);
      if (below !== undefined) {
        const { op, t } = limitBetween(min, below, false);
        const open = min - below > 1 || !Number.isInteger(min)
          ? ` Any limit between ${fmt(below)} and ${fmt(min)} keeps the same rows; jwork used ${c} ${op} ${fmt(t)}. Check that it is the limit you meant.` : '';
        push(orBlank(`${col(c)} ${op} ${fmt(t)}`), 3, [c], (blankNote + open).trim() || undefined);
      }
      // One exact number: natural for a count of 0 or a column with few values, a coincidence elsewhere.
      if (new Set(nIn).size === 1 && blanksIn === 0) push(`${col(c)} == ${fmt(nIn[0])}`, nIn[0] === 0 || distinct.size <= 6 ? 3 : 15, [c], blankNote || undefined);
      continue;
    }

    const valuesIn = [...new Map(inside.filter(v => !isBlank(v)).map(v => [key(v), v.trim()])).values()];
    const valuesOutOnly = [...new Map(outside.filter(v => !isBlank(v) && !valuesIn.some(w => key(w) === key(v))).map(v => [key(v), v.trim()])).values()];
    if (valuesIn.length && blanksIn === 0) {
      if (valuesIn.length === 1) push(`${col(c)} == ${lit(valuesIn[0])}`, 2 + varied, [c], undefined, varied > 0);
      else if (valuesIn.length <= 4) push(`${col(c)} in ${list(valuesIn)}`, 3 + valuesIn.length + varied, [c], undefined, varied > 0);
    }
    if (valuesOutOnly.length && valuesOutOnly.length <= 3 && distinct.size > valuesOutOnly.length) {
      if (valuesOutOnly.length === 1) push(`${col(c)} != ${lit(valuesOutOnly[0])}`, 3 + varied, [c]);
      else push(`${col(c)} not in ${list(valuesOutOnly)}`, 4 + valuesOutOnly.length + varied, [c]);
    }
  }

  // Two number columns compared (stock below its reorder level).
  for (const a of numericCols) for (const b of numericCols) {
    if (a === b) continue;
    for (const op of ['<', '<=', '>', '>=']) push(`${col(a)} ${op} ${col(b)}`, 3, [a, b]);
  }
  return atoms.sort((x, y) => x.cost - y.cost);
}

/** The most rows a list may be missing before another rule is simply another rule: none in a list of one or two. */
const mayMiss = (rows: number) => (rows < 3 ? 0 : rows < 6 ? 1 : 2);

/**
 * Conditions (one to three, joined by "and") that keep exactly the wanted rows, simplest first. `near` holds those that
 * keep the wanted rows and one or two more.
 */
function conditionsFor(table: Table, wanted: boolean[], today?: string, limit = 8): { found: Atom[]; near: Atom[] } {
  const everyRow: Atom = { text: '', keep: wanted.map(() => true), cost: 0, cols: [] };
  if (wanted.every(Boolean)) return { found: [everyRow], near: [] };
  const atoms = atomsFor(table, wanted, today);
  const found: Atom[] = [], near: Atom[] = [];
  const most = mayMiss(wanted.filter(Boolean).length);
  // Every condition here keeps all the wanted rows (atomsFor sees to it), so only the rows it adds need counting.
  const add = (a: Atom) => {
    let more = 0;
    for (let i = 0; i < wanted.length; i++) if (a.keep[i] && !wanted[i] && ++more > most) return;
    const into = more ? near : found;
    if (!into.some(f => f.text === a.text)) into.push(a);
  };
  add(everyRow);
  for (const a of atoms) add(a);
  const and = (x: Atom, y: Atom): Atom => ({
    text: `${x.text} and ${y.text}`, keep: x.keep.map((k, i) => k && y.keep[i]), cost: x.cost + y.cost + 1, cols: [...x.cols, ...y.cols], parts: [...partsOf(x), ...partsOf(y)],
    note: [x.note, y.note].filter(Boolean).join(' ') || undefined, names: x.names || y.names,
  });
  const top = atoms.slice(0, 40);
  for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
    if (top[i].cols.join() === top[j].cols.join() && top[i].cols.length === 1 && !/[<>]/.test(top[i].text + top[j].text)) continue;
    add(and(top[i], top[j]));
  }
  if (found.length < limit) {
    const few = atoms.slice(0, 16);
    for (let i = 0; i < few.length; i++) for (let j = i + 1; j < few.length; j++) for (let k = j + 1; k < few.length; k++) {
      add(and(and(few[i], few[j]), few[k]));
    }
  }
  const simplest = (l: Atom[]) => l.sort((a, b) => a.cost - b.cost).slice(0, limit);
  return { found: simplest(found), near: simplest(near) };
}

/* ---------------- columns ---------------- */

/** For each example column, the column of `table` it comes from: by name first, then by the values it holds. */
function planColumns(table: Table, example: Table): (string | null)[] {
  const from: (string | null)[] = example.columns.map(e => table.columns.find(s => s === e) ?? table.columns.find(s => normName(s) === normName(e)) ?? null);
  for (let i = 0; i < from.length; i++) {
    if (from[i]) continue;
    const values = example.rows.map(r => r[example.columns[i]] ?? '');
    const options = table.columns.filter(s => !from.includes(s)).filter(s => {
      const have = table.rows.map(r => r[s] ?? '');
      return values.every(v => have.some(h => sameCell(h, v)));
    });
    options.sort((a, b) => new Set(table.rows.map(r => key(r[b] ?? ''))).size - new Set(table.rows.map(r => key(r[a] ?? ''))).size);
    if (options.length) from[i] = options[0];
  }
  return from;
}

/** The steps after the filter that give the example's columns: rename, then choose and order. */
function columnSteps(table: Table, example: Table, from: string[]): string[] {
  const ops: string[] = [];
  const renamed = from.map((s, i) => (s === example.columns[i] ? null : [s, example.columns[i]] as const)).filter(Boolean) as [string, string][];
  for (const [s, e] of renamed) ops.push(`rename ${s} to ${e}`);
  const after = table.columns.map(c => renamed.find(r => r[0] === c)?.[1] ?? c);
  const same = after.length === example.columns.length && after.every((c, i) => c === example.columns[i]);
  if (!same) ops.push(`select columns ${example.columns.join(', ')}`);
  return ops;
}

/** A calculated example column: two number columns added, subtracted, multiplied or divided, row by row. */
function findCalc(table: Table, example: Table, e: string, matchedRows: number[][]): string | null {
  const values = example.rows.map(r => r[e] ?? '');
  if (!values.every(v => isBlank(v) || isNumeric(v))) return null;
  const nums = table.columns.filter(c => numericColumn(table, c));
  const ops: [string, (a: number, b: number) => number | null][] = [
    ['*', (a, b) => a * b], ['+', (a, b) => a + b], ['-', (a, b) => a - b], ['/', (a, b) => (b === 0 ? null : a / b)],
  ];
  for (const [sym, f] of ops) for (const a of nums) for (const b of nums) {
    if (a === b || ((sym === '*' || sym === '+') && a > b)) continue;
    const fits = values.every((v, i) => matchedRows[i].some(k => {
      const x = table.rows[k][a] ?? '', y = table.rows[k][b] ?? '';
      if (!isNumeric(x) || !isNumeric(y)) return isBlank(v);
      const out = f(Number(x), Number(y));
      return out !== null && sameCell(fmt(out), v);
    }));
    if (fits) return `add column ${e} = ${a} ${sym} ${b}`;
  }
  return null;
}

/* ---------------- running and comparing ---------------- */

const toSteps = (bare: BareStep[]): Step[] => bare.map((b, i) => ({ id: `s${i}`, type: b.type, name: b.type, description: '', config: b.config }));

function stepsOf(sourceName: string, pre: string[], filter: string, ops: string[]): BareStep[] {
  return [
    { type: 'READ_CSV', config: { file: sourceName, delimiter: ',' } },
    ...pre.map(operation => ({ type: 'TRANSFORM', config: { operation } })),
    ...(filter ? [{ type: 'FILTER', config: { condition: filter } }] : []),
    ...ops.map(operation => ({ type: 'TRANSFORM', config: { operation } })),
    { type: 'OUTPUT', config: { format: 'table' } },
  ];
}

function score(result: Table, example: Table) {
  const cols = example.columns;
  const sameCols = result.columns.length === cols.length && result.columns.every((c, i) => c === cols[i]);
  const rc = cols.map(c => result.columns.find(r => r === c) ?? result.columns.find(r => normName(r) === normName(c)) ?? c);
  let inPlace = 0;
  example.rows.forEach((e, i) => { if (result.rows[i] && sameRow(result.rows[i], e, rc, cols)) inPlace++; });
  const used = new Set<number>();
  const missing: Row[] = [];
  for (const e of example.rows) {
    const j = result.rows.findIndex((r, k) => !used.has(k) && sameRow(r, e, rc, cols));
    if (j >= 0) used.add(j); else missing.push(e);
  }
  const extra = result.rows.filter((_, k) => !used.has(k));
  const exact = sameCols && result.rows.length === example.rows.length && inPlace === example.rows.length;
  return { inPlace, inSet: example.rows.length - missing.length, exact, missing, extra };
}

/** How a result compares with the example: exact, rows equal anywhere, and the rows that differ either way. */
export const matchExample = (result: Table, example: Table) => score(result, example);

interface Candidate {
  steps: BareStep[]; cost: number; notes: string[];
  /** What it means, to tell readings apart. */
  sign: string;
  /** Never offered as another reading (a top N by a text column). */
  odd?: boolean;
  /** The single conditions of its filter, to spot a reading that only adds a condition. */
  parts?: string[];
  names?: boolean;
}
interface Tried extends Candidate { result: Table; s: ReturnType<typeof score> }

/** A small limit (top 3, 5 or 10) is what people ask for; a limit of 17 is more likely a coincidence of a condition. */
const limitCost = (n: number) => (n <= 5 || n === 10 || n === 20 ? 2.5 : 6);
/** "The top 3" ranks by a number or a date. The first 2 rows in alphabetical order of a region is not a ranking. */
function rankable(t: Table, c: string): boolean {
  if (numericColumn(t, c)) return true;
  const f = t.rows.map(r => r[c] ?? '').filter(v => !isBlank(v));
  return f.length > 0 && f.filter(v => readDate(v)).length / f.length >= 0.8;
}

/** A list of three or more values that are just the values in the example rows fits by chance, not by meaning. */
const listsValues = (e: { parts?: string[] }) => (e.parts ?? []).some(p => /(?<!not )\bin \((?:[^(),]+, ){2,}[^()]+\)$/.test(p));

/** What a missing row costs: how much simpler a rule must be before the user is asked about the rows it adds. */
const MISSING_COST = 3;

const ODD_FOUR = 3;

/** The rows a result has beyond the example, when the rest of it is the example row for row; null when it is not. */
function rowsBeyond(result: Table, example: Table, most: number): Row[] | null {
  const cols = example.columns;
  if (result.columns.join('\n') !== cols.join('\n') || result.rows.length - example.rows.length > most) return null;
  const beyond: Row[] = [];
  let i = 0;
  for (const row of result.rows) {
    if (i < example.rows.length && sameRow(row, example.rows[i], cols, cols)) i++;
    else beyond.push(row);
  }
  return i === example.rows.length && beyond.length ? beyond : null;
}

/* ---------------- groups ---------------- */

type Agg = { fn: 'count' | 'sum' | 'average' | 'min' | 'max'; column?: string };
const aggName = (a: Agg) => (a.fn === 'count' ? 'count' : `${a.fn}_${a.column}`);
const aggWords = (a: Agg) => (a.fn === 'count' ? 'count' : `${a.fn} ${a.column}`);

function aggregate(rows: Row[], a: Agg): string {
  if (a.fn === 'count') return String(rows.length);
  const nums = rows.map(r => r[a.column!] ?? '').filter(isNumeric).map(Number);
  if (!nums.length) return a.fn === 'sum' ? '0' : '';
  const v = a.fn === 'sum' ? nums.reduce((x, y) => x + y, 0) : a.fn === 'average' ? nums.reduce((x, y) => x + y, 0) / nums.length
    : a.fn === 'min' ? Math.min(...nums) : Math.max(...nums);
  return fmt(v);
}

interface GroupPlan { filter: string; filterCost: number; by: { e: string; s: string } | null; /** One per example column other than the key. */ aggs: Agg[] }

function groupPlans(table: Table, example: Table, today: string | undefined, max: number): GroupPlan[] {
  const out: GroupPlan[] = [];
  const numericCols = table.columns.filter(c => numericColumn(table, c));
  const fns: Agg[] = [{ fn: 'count' }, ...numericCols.flatMap(c => (['sum', 'average', 'min', 'max'] as const).map(fn => ({ fn, column: c })))];
  const keyOptions: { e: string; s: string }[] = [];
  for (const e of example.columns) {
    const values = example.rows.map(r => key(r[e] ?? ''));
    if (new Set(values).size !== values.length) continue;
    for (const s of table.columns) {
      if (normName(s) === normName(e) || values.every(v => table.rows.some(r => key(r[s] ?? '') === v))) keyOptions.push({ e, s });
    }
  }
  keyOptions.sort((x, y) => Number(normName(y.s) === normName(y.e)) - Number(normName(x.s) === normName(x.e)));
  const byOptions: ({ e: string; s: string } | null)[] = example.rows.length === 1 ? [null, ...keyOptions] : keyOptions;
  if (!byOptions.length) return out;

  const filters: { text: string; keep: boolean[]; cost: number }[] = [{ text: '', keep: table.rows.map(() => true), cost: 0 }];
  for (const c of table.columns) {
    const vals = [...new Map(table.rows.map(r => (r[c] ?? '').trim()).filter(v => v).map(v => [key(v), v])).values()];
    const cand: string[] = [];
    if (table.rows.some(r => isBlank(r[c]))) cand.push(`${col(c)} is blank`, `${col(c)} is not blank`);
    if (!numericCols.includes(c) && vals.length <= 12) for (const v of vals) cand.push(`${col(c)} == ${lit(v)}`, `${col(c)} != ${lit(v)}`);
    if (numericCols.includes(c)) {
      const nums = [...new Set(vals.map(Number))].sort((a, b) => a - b);
      for (let i = 0; i + 1 < nums.length && cand.length < 60; i++) {
        const lo = limitBetween(nums[i], nums[i + 1], true), hi = limitBetween(nums[i + 1], nums[i], false);
        cand.push(`${col(c)} ${lo.op} ${fmt(lo.t)}`, `${col(c)} ${hi.op} ${fmt(hi.t)}`);
      }
    }
    for (const text of cand) {
      const keep = keepsOf(text, table, today);
      if (keep && keep.some(Boolean) && !keep.every(Boolean)) filters.push({ text, keep, cost: 3 });
    }
  }

  for (const f of filters) {
    const rows = table.rows.filter((_, i) => f.keep[i]);
    for (const by of byOptions) {
      const groups = new Map<string, Row[]>();
      for (const r of rows) {
        const k = by ? key(r[by.s] ?? '') : '';
        groups.set(k, [...(groups.get(k) ?? []), r]);
      }
      if (groups.size !== example.rows.length) continue;
      if (by && !example.rows.every(e => groups.has(key(e[by.e] ?? '')))) continue;
      const rowsOf = (e: Row) => (by ? groups.get(key(e[by.e] ?? ''))! : rows);
      const aggs: Agg[] = [];
      let ok = true;
      for (const e of example.columns) {
        if (by && e === by.e) continue;
        const fits = (a: Agg) => example.rows.every(x => sameCell(aggregate(rowsOf(x), a), x[e]));
        const pick = fns.find(a => normName(aggName(a)) === normName(e) && fits(a))
          ?? fns.find(a => a.column && normName(e).includes(normName(a.column)) && !aggs.some(b => aggName(b) === aggName(a)) && fits(a))
          ?? fns.find(a => !aggs.some(b => aggName(b) === aggName(a)) && fits(a));
        if (!pick) { ok = false; break; }
        aggs.push(pick);
      }
      if (!ok || !aggs.length) continue;
      out.push({ filter: f.text, filterCost: f.cost, by, aggs });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/* ---------------- main ---------------- */

/** A table to search from: the source itself, or the source after a join or a calculated column. */
interface Base { pre: string[]; table: Table; from: string[]; cost: number }

export async function findStepsFromExample(input: ExampleInput): Promise<ExampleOutcome> {
  const { source, example } = input;
  const budget = input.budget ?? 600;
  const others = input.others ?? [];
  const names = [input.sourceName, ...others.map(o => o.name)];
  const tables = [source, ...others.map(o => o.table)];
  const ctx: RunContext = {
    listDatasets: async () => names.map((name, id) => ({ id, name, filename: name })),
    loadDataset: async id => tables[id],
    fetchJson: async () => { throw new Error('No web requests while searching.'); },
    today: input.today,
  };
  let tried = 0;
  const done: Tried[] = [];
  const doubts: (Candidate & { rows: Row[]; total: number })[] = [];
  const run = async (steps: BareStep[]): Promise<Table | null> => {
    try {
      const r = await runFlow(toSteps(steps), ctx, () => {}, { dryRun: true });
      return { columns: r.columns, rows: r.rows };
    } catch {
      return null;
    }
  };
  const attempt = async (c: Candidate): Promise<boolean> => {
    if (tried >= budget) return false;
    tried++;
    const result = await run(c.steps);
    if (!result) return false;
    const s = score(result, example);
    done.push({ ...c, result, s });
    return s.exact;
  };

  /** For the doubt, "the top 4" counts as odd: a list of four is more often a top 5 with one forgotten. */
  const doubtCost = (d: Candidate) => d.cost + (d.steps.some(s => /^limit 4$/.test(s.config.operation ?? '')) ? ODD_FOUR : 0);
  /** Runs a simpler candidate and keeps it when it gives the example and a row or two more. Has its own small budget. */
  let asked = 0;
  const most = mayMiss(example.rows.length);
  const doubtful = async (c: Candidate): Promise<boolean> => {
    if (asked >= 200) return false;
    asked++;
    const result = await run(c.steps);
    const rows = result && rowsBeyond(result, example, most);
    if (rows) doubts.push({ ...c, rows, total: c.cost + MISSING_COST * rows.length });
    return !!rows;
  };

  const none = (reason: string): ExampleOutcome => ({ outcome: 'none', steps: [], matched: 0, total: example.rows.length, missing: example.rows, extra: [], notes: [], alternatives: [], tried, reason });
  if (!example.rows.length || !example.columns.length) return none('The example table is empty.');

  /* The tables to search from. */
  const bases: Base[] = [];
  const addBase = async (pre: string[], cost: number) => {
    const table = pre.length ? await run(stepsOf(input.sourceName, pre, '', [])) : source;
    if (!table) return;
    let from = planColumns(table, example);
    // Columns still missing may be calculated from two number columns of the matched rows.
    if (from.some(f => !f)) {
      const known = example.columns.map((e, i) => (from[i] ? i : -1)).filter(i => i >= 0);
      if (!known.length) return;
      const matched = example.rows.map(e => table.rows.flatMap((r, k) => (known.every(i => sameCell(r[from[i]!], e[example.columns[i]])) ? [k] : [])));
      if (!matched.every(m => m.length)) return;
      const calcs: string[] = [];
      for (let i = 0; i < from.length; i++) {
        if (from[i]) continue;
        const op = findCalc(table, example, example.columns[i], matched);
        if (!op) return;
        calcs.push(op);
      }
      const withCalc = await run(stepsOf(input.sourceName, [...pre, ...calcs], '', []));
      if (!withCalc) return;
      from = planColumns(withCalc, example);
      if (from.some(f => !f)) return;
      bases.push({ pre: [...pre, ...calcs], table: withCalc, from: from as string[], cost: cost + calcs.length });
      return;
    }
    bases.push({ pre, table, from: from as string[], cost });
  };
  await addBase([], 0);
  if (!bases.length) {
    // A join: another table that shares a column with the source.
    for (const o of others) for (const a of source.columns) {
      const b = o.table.columns.find(c => normName(c) === normName(a));
      if (!b) continue;
      await addBase([b === a ? `join ${o.name} on ${a}` : `join ${o.name} on ${a} = ${b}`], 1);
    }
  }

  /* Row mode: every example row is a row of the base (perhaps with fewer, renamed or calculated columns). */
  for (const base of bases) {
    const t = base.table;
    const all = example.rows.map(e => t.rows.flatMap((r, i) => (base.from.every((s, k) => sameCell(r[s], e[example.columns[k]])) ? [i] : [])));
    // A row typed by hand (or changed) is not in the source: search with the rows that are, so the result is a close
    // match that names the odd row, rather than nothing.
    const cand = all.filter(c => c.length);
    if (cand.length < Math.max(1, example.rows.length / 2)) continue;
    const tail = columnSteps(t, example, base.from);
    const used = new Set<number>();
    cand.forEach(c => used.add(c.find(x => !used.has(x)) ?? c[0]));
    const variants: { wanted: boolean[]; dedupe: boolean }[] = [{ wanted: t.rows.map((_, i) => used.has(i)), dedupe: false }];
    const union = new Set(cand.flat());
    if (union.size > used.size) variants.push({ wanted: t.rows.map((_, i) => union.has(i)), dedupe: true });
    const sorts = ['', ...t.columns.flatMap(c => [`sort by ${c}`, `sort by ${c} desc`])];
    const n = cand.length;

    for (const v of variants) {
      const ded = v.dedupe ? ['remove duplicates'] : [];
      // A condition that keeps exactly the example's rows, then the order.
      const { found, near } = conditionsFor(t, v.wanted, input.today);
      for (const cond of found) {
        for (const sort of sorts) {
          const ok = await attempt({
            steps: stepsOf(input.sourceName, base.pre, cond.text, [...(sort ? [sort] : []), ...tail, ...ded]),
            cost: base.cost + cond.cost + (sort ? 1 : 0) + (v.dedupe ? 0.5 : 0), notes: cond.note ? [cond.note] : [],
            sign: `filter:${[...new Set(cond.cols)].sort().join('+')}`, parts: partsOf(cond), names: cond.names,
          });
          if (ok) break;
        }
      }
      // The first rows, in the file's order or after a sort (the 5 highest scores), with no condition or a loose one.
      const loose: Atom[] = [{ text: '', keep: t.rows.map(() => true), cost: 0, cols: [] }, ...atomsFor(t, v.wanted, input.today).slice(0, 8)];
      for (const cond of loose) {
        for (const sort of sorts) {
          const ok = await attempt({
            steps: stepsOf(input.sourceName, base.pre, cond.text, [...(sort ? [sort] : []), `limit ${n}`, ...tail, ...ded]),
            cost: base.cost + cond.cost + (sort ? 1 : 0) + limitCost(n) + (v.dedupe ? 0.5 : 0)
              + (sort && !rankable(t, sort.replace(/^sort by /, '').replace(/ desc$/, '')) ? 4 : 0)
              // "The first 10 rows" is a normal request; "the first 2 East orders in file order" is not.
              + (!sort && cond.text ? 3 : 0),
            notes: cond.note ? [cond.note] : [],
            sign: `top:${sort.replace(/ desc$/, '')}:${[...new Set(cond.cols)].sort().join('+')}`,
            odd: !!sort && !rankable(t, sort.replace(/^sort by /, '').replace(/ desc$/, '')), parts: partsOf(cond),
          });
          if (ok) break;
        }
      }
      // Simpler rules that would add a row or two. Not when a row of the example is not in the source at all.
      if (v.dedupe || n < example.rows.length || !most) continue;
      const best = Math.min(...done.filter(d => d.s.exact).map(doubtCost));
      for (const cond of near) {
        if (base.cost + cond.cost + MISSING_COST >= best) break;
        if (listsValues({ parts: partsOf(cond) })) continue;
        for (const sort of sorts) {
          const ok = await doubtful({
            steps: stepsOf(input.sourceName, base.pre, cond.text, [...(sort ? [sort] : []), ...tail]),
            cost: base.cost + cond.cost + (sort ? 1 : 0), notes: cond.note ? [cond.note] : [], sign: '',
          });
          if (ok) break;
        }
      }
      for (const size of [3, 5, 10, 20].filter(s => s > n && s - n <= most)) for (const cond of loose.slice(0, 4).filter(c => !listsValues({ parts: partsOf(c) }))) {
        for (const sort of sorts.filter(s => s && rankable(t, s.replace(/^sort by /, '').replace(/ desc$/, '')))) {
          const cost = base.cost + cond.cost + 1 + limitCost(size);
          if (cost + MISSING_COST * (size - n) >= best) continue;
          await doubtful({ steps: stepsOf(input.sourceName, base.pre, cond.text, [sort, `limit ${size}`, ...tail]), cost, notes: cond.note ? [cond.note] : [], sign: '' });
        }
      }
    }
  }

  /* Group mode: counts or totals for each value of one column. */
  if (!done.some(d => d.s.exact)) {
    for (const base of bases.length ? bases : [{ pre: [], table: source, from: [], cost: 0 }]) {
      for (const g of groupPlans(base.table, example, input.today, 60)) {
        const aggText = g.aggs.map(aggWords).join(', ');
        const op = g.by ? `group by ${g.by.s}: ${aggText}` : `summarise: ${aggText}`;
        const made = [...(g.by ? [g.by.s] : []), ...g.aggs.map(aggName)];
        const others2 = example.columns.filter(e => e !== g.by?.e);
        const renames = [
          ...(g.by && g.by.s !== g.by.e ? [`rename ${g.by.s} to ${g.by.e}`] : []),
          ...g.aggs.flatMap((a, k) => (aggName(a) !== others2[k] ? [`rename ${aggName(a)} to ${others2[k]}`] : [])),
        ];
        const finalNames = [...(g.by ? [g.by.e] : []), ...others2];
        const order = finalNames.every((c, i) => c === example.columns[i]) ? [] : [`select columns ${example.columns.join(', ')}`];
        for (const sort of ['', ...made.flatMap(c => [`sort by ${c}`, `sort by ${c} desc`])]) {
          const ok = await attempt({
            steps: stepsOf(input.sourceName, base.pre, g.filter, [op, ...(sort ? [sort] : []), ...renames, ...order]),
            cost: base.cost + g.filterCost + 1 + (sort ? 1 : 0), notes: [], sign: `group:${g.filter}`,
          });
          if (ok) break;
        }
        if (done.some(d => d.s.exact)) break;
      }
    }
  }

  const doubtOver = (cost: number): Doubt | undefined => {
    const d = doubts.sort((a, b) => a.total - b.total)[0];
    return d && d.total < cost ? { steps: d.steps, notes: d.notes, rows: d.rows } : undefined;
  };
  const exacts = done.filter(d => d.s.exact).sort((a, b) => a.cost - b.cost);
  // The chosen condition with more conditions added that change nothing in the example: not a different reading, clutter.
  const addsOnly = (w: Candidate, e: Candidate) =>
    !!w.parts?.length && !!e.parts && e.parts.length > w.parts.length && w.parts.every(p => e.parts!.includes(p));
  if (exacts.length) {
    const win = exacts[0];
    const alternatives: Reading[] = [];
    const seen = new Set([win.sign]);
    for (const e of exacts.slice(1)) {
      // A top N by a text column (the first 3 names A to Z) is never offered: it fits by chance, not by meaning.
      if (seen.has(e.sign) || alternatives.length >= 2 || e.odd || addsOnly(win, e) || listsValues(e)) continue;
      seen.add(e.sign);
      alternatives.push({ steps: e.steps, notes: e.notes });
    }
    return { outcome: 'exact', steps: win.steps, matched: example.rows.length, total: example.rows.length, missing: [], extra: [], notes: win.notes, alternatives, doubt: doubtOver(doubtCost(win)), noRule: win.names || undefined, result: win.result, tried };
  }
  const near = [...done].sort((a, b) => b.s.inSet - a.s.inSet || b.s.inPlace - a.s.inPlace || (a.s.missing.length + a.s.extra.length) - (b.s.missing.length + b.s.extra.length) || a.cost - b.cost)[0];
  const reason = !bases.length
    ? 'Some columns of the example do not come from the source table, or from a table it can be joined with, as they are.'
    : 'No combination of the supported steps gives exactly these rows.';
  if (near && near.s.inSet > 0) {
    return { outcome: 'close', steps: near.steps, matched: near.s.inSet, total: example.rows.length, missing: near.s.missing, extra: near.s.extra, notes: near.notes, alternatives: [], doubt: doubtOver(Infinity), result: near.result, tried, reason };
  }
  return { ...none(reason), doubt: doubtOver(Infinity) };
}
