/**
 * Does the workflow do what the request SAYS? Checks that need no model and no reference answer, only the user's own
 * words, the workflow and the table it ran on. They exist because the failure analysis of the saved runs showed that
 * a small model's mistakes are consistent (three samples agree on the wrong answer) and usually of a few kinds:
 *
 *   unused_value    the request names a value in the data ("Monitor") that no filter uses: half the request was dropped;
 *   wrong_column    a value the request names is compared with the wrong column ("category == Delta Trading");
 *   invented_value  a filter compares with a value the request never mentions ("city == London");
 *   no_sort         the request asks for the highest, lowest, best... but nothing sorts the rows;
 *   mixed_logic     and / or are mixed without brackets (and is applied first, which is often not what was meant);
 *   wrong_dataset   no word of the request occurs in the dataset the workflow reads (its name, columns or values): the
 *                   request is probably about other data, or about data that has not been uploaded;
 *   missing_join    the request names a column that only another uploaded dataset has ("the country of its supplier"),
 *                   that dataset shares exactly one column with this one, and nothing joins it;
 *   unused_number   the request names a number ("attendance under 70") that no step uses;
 *   lost_not        the request says "not" / "except" right before a value, but the filter keeps that value (== or in);
 *   yes_no_value    a yes/no column is compared with True / False / 1 / 0 (the model cannot see that it holds words);
 *   extra_columns   a step keeps only some columns, but the request never asks for particular columns;
 *   wrong_sort      the request ranks by a number column ("the largest fines") but the rows are sorted by a text column;
 *   extra_count     a group or summarise adds a count the request never asks for ("total salary per department");
 *   wrong_aggregate the request asks for the average but the step sums (or the other way round);
 *   missing_select  the request asks for just some columns ("with just their name and department"), and no step picks them;
 *   bare_column     a filter is only a column name ("city"), on a column that does not hold yes/no answers;
 *   added_not       the filter leaves out a value the request asks for, and the request has no "not" / "except" at all;
 *   missing_drop    the request says "without the X and Y columns", and no step drops them;
 *   limit_before_sort  "the 5 highest" written as limit 5, then sort: the limit keeps the first rows in file order.
 *   wrong_bound     "fewer than 5" written as <= 5, "at least 10" as > 10: the row exactly at the limit goes the wrong way.
 *
 * Privacy: a finding quotes only words the user typed themselves, plus column names and the engine's own words. It never
 * contains a cell value the user did not already write in the request. Whether a word occurs in a column is stated
 * ("not found in that column"); what the column holds is not.
 *
 * These are hints that something may be wrong, not proof: the user's request is the only authority on what they meant.
 */
import { withoutMailVerb } from './recipient.ts';
import type { Step } from '../types';
import { readDate, readPeriod } from './dates.ts';
import { conditionComparisons, mixesAndOr } from './engine.ts';

export type GroundingKind = 'unused_value' | 'wrong_column' | 'invented_value' | 'no_sort' | 'mixed_logic' | 'wrong_dataset' | 'missing_join' | 'unused_number' | 'lost_not'
  | 'yes_no_value' | 'extra_columns' | 'wrong_sort' | 'extra_count' | 'wrong_aggregate' | 'missing_select' | 'bare_column' | 'added_not' | 'missing_drop' | 'limit_before_sort' | 'wrong_bound';

export interface Finding {
  kind: GroundingKind;
  stepId?: string;
  /** Written for the model and for the person reading the agent's rounds. */
  text: string;
  /** The same finding as data, so a rule (src/lib/repair.ts) can act on it. */
  column?: string;
  /** unused_value: the value as written in the data. wrong_column / invented_value: the value the filter uses. */
  value?: string;
  /** wrong_column: the column that really holds the value. yes_no_value: the word the column uses for that answer.
   *  wrong_sort: the number column the request ranks by. Used by the rules only, never put in `text`. */
  other?: string;
  /** wrong_sort: the request asks for the highest (true) or the lowest (false); absent when it does not say. */
  desc?: boolean;
  /** missing_select: the columns the request asks for, in its order. wrong_aggregate: [the one written, the one asked for]. */
  columns?: string[];
  /** unused_value: the request says "not", "except", ... right before the value. */
  negated?: boolean;
  /** invented_value: the word does appear in the request, but is not a value of any column. */
  inRequest?: boolean;
  /** wrong_dataset: the dataset the workflow reads. `other` then names the uploaded dataset that does share words with the request.
   *  missing_join: the dataset to join; `column` is the column the request names, `other` the column both datasets have. */
  dataset?: string;
}

/** The name and column names of an uploaded dataset: all that is known about the ones the workflow does not read. */
export interface DatasetOutline { name: string; columns: string[] }

const MAX_DISTINCT = 500;      // a column with more distinct text values is free text or an id, not a list of choices
const SMALL_COLUMN = 2;        // yes / no style columns: a value the request does not mention is normal there
const RANKING = /\b(most|least|highest|lowest|top|best|worst|cheapest|dearest|largest|smallest|biggest|longest|shortest|oldest|newest|youngest)\b/i;

const isNumeric = (s: string) => s.trim() !== '' && Number.isFinite(Number(s));
const NEGATION = /\b(not|except|excluding|exclude|outside|without|never|neither|nor|other than)\b/;
/** True if "not", "except", ... comes within the three words before `value` in the (normalised) request. */
const negatedBefore = (asked: string, value: string): boolean => {
  const at = asked.indexOf(` ${value} `);
  return at > 0 && NEGATION.test(asked.slice(0, at).trim().split(' ').slice(-3).join(' '));
};
/** Lower case, punctuation turned to single spaces: "Delta-Trading," and "delta trading" compare equal. */
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

interface Index {
  /** column → normalised text values (numbers are left out) */
  values: Map<string, Set<string>>;
  /** normalised value → how it is written in the data, for naming it in a message */
  written: Map<string, string>;
  distinct: Map<string, number>;
}

function indexTable(columns: string[], rows: Record<string, string>[]): Index {
  const values = new Map<string, Set<string>>();
  const written = new Map<string, string>();
  const distinct = new Map<string, number>();
  for (const c of columns) {
    const seen = new Set<string>();
    const all = new Set<string>();
    for (const r of rows) {
      const raw = (r[c] ?? '').trim();
      if (!raw) continue;
      all.add(raw.toLowerCase());
      if (all.size > MAX_DISTINCT) break;
      if (isNumeric(raw)) continue;
      const n = norm(raw);
      if (n) { seen.add(n); if (!written.has(n)) written.set(n, raw); }
    }
    distinct.set(c, all.size);
    if (all.size <= MAX_DISTINCT) values.set(c, seen);
  }
  return { values, written, distinct };
}

const TRUE_WORDS = new Set(['yes', 'true', 'y', 't', '1']);
const FALSE_WORDS = new Set(['no', 'false', 'n', 'f', '0']);
/** How a column writes yes and no, when it holds exactly those two answers as words (yes/no, Y/N, true/false). */
function yesNoWords(index: Index, column: string): { yes: string; no: string } | null {
  const vals = index.values.get(column);
  if (!vals || vals.size !== 2 || index.distinct.get(column) !== 2) return null;
  const yes = [...vals].find(v => TRUE_WORDS.has(v));
  const no = [...vals].find(v => FALSE_WORDS.has(v));
  if (!yes || !no) return null;
  return { yes: index.written.get(yes) ?? yes, no: index.written.get(no) ?? no };
}

const FILLER = new Set(('a an the of in on at to for from by with and or not no is are was were be been do does did me my i we you it its this that these those '
  + 'show shows list give get find tell what which who whom whose where when how many much all any every each only just also than then there their them '
  + 'please want need would could should can will have has had more less over under above below between about out up down into per as if so '
  + 'everything anything something everyone rows row records record data table tables result results entries entry information info file sheet').split(' '));
/** The words of a text that say what it is about: no filler, no numbers. */
const contentWords = (text: string): string[] => norm(text).split(' ').filter(w => w.length > 2 && !FILLER.has(w) && !/^[0-9]+$/.test(w));
/** A word and its singular forms, so "employees", "employee" and "items", "item" meet. */
const forms = (w: string): string[] => {
  const out = [w];
  if (w.endsWith('ies')) out.push(`${w.slice(0, -3)}y`);
  if (w.endsWith('es')) out.push(w.slice(0, -2));
  if (w.endsWith('s') && !w.endsWith('ss')) out.push(w.slice(0, -1));
  if (w.endsWith('ed')) out.push(w.slice(0, -2), w.slice(0, -1));
  return out;
};

export function groundingFindings(request: string, steps: Step[], input: { columns: string[]; rows: Record<string, string>[] } | undefined, datasets: DatasetOutline[] = [], resultRows?: number): Finding[] {
  const out: Finding[] = [];
  const asked = ` ${norm(request)} `;
  // "keyboards" in the request names the value Keyboard: a plural ending counts as a mention.
  const mentions = (n: string) => n !== '' && (asked.includes(` ${n} `) || asked.includes(` ${n}s `) || asked.includes(` ${n}es `));
  const filters = steps.filter(s => s.type === 'FILTER');

  for (const f of filters) {
    if (mixesAndOr(f.config.condition ?? '')) {
      out.push({ kind: 'mixed_logic', stepId: f.id, value: f.config.condition, text: `The condition “${f.config.condition}” mixes and with or without brackets, and and is applied before or. Add brackets, or write several values of one column as in (a, b), so it means what the request says.` });
    }
  }

  // A number the request names that no step uses: "attendance under 70" became a filter on the course alone.
  const stepText = ` ${steps.map(st => Object.values(st.config).join(' ')).join(' ')} `;
  // A date in the request ("before 1 February 2026", "in March 2026") is one value, not loose numbers: it counts as used
  // when a step has the same date or month in any way of writing it (2026-02-01, 1/2/2026, 2026-03, March 2026).
  const { text: undated, dates } = takeDates(request);
  const stepDays = datesIn(stepText);
  for (const d of dates) {
    const used = d.kind === 'day' ? stepDays.days.has(d.from) : stepDays.months.has(d.from) || [...stepDays.days].some(x => x >= d.from && x <= d.to);
    if (!used) out.push({ kind: 'unused_number', value: d.words, text: `Your request mentions ${d.words}, but no step uses it.` });
  }
  for (const n of new Set(undated.match(/(?<![\w.,])\d+(?:\.\d+)?(?![\w.,%]?\w)/g) ?? [])) {
    if (!new RegExp(`(?<![\\w.])${n.replace('.', '\\.')}(?![\\w])`).test(stepText)) {
      out.push({ kind: 'unused_number', value: n, text: `Your request mentions ${n}, but no step uses it.` });
    }
  }

  if (!input) return out;   // nothing was read, so there is no data to compare the words with
  const index = indexTable(input.columns, input.rows);
  const comparisons = filters.flatMap(f => conditionComparisons(f.config.condition ?? '', input.columns).map(c => ({ ...c, stepId: f.id })));
  const used = comparisons.map(c => norm(c.literal)).filter(Boolean);

  // 1. A value of the data that the request names, but that no filter uses.
  const reported = new Set<string>();
  for (const [column, vals] of index.values) {
    for (const v of vals) {
      if (v.length < 3 || reported.has(v) || !mentions(v)) continue;   // very short values ("no") match too many words
      if (used.some(u => u === v || (u.length >= 3 && (u.includes(v) || v.includes(u))))) continue;
      reported.add(v);
      out.push({ kind: 'unused_value', column, value: index.written.get(v) ?? v, negated: negatedBefore(asked, v), text: `Your request mentions “${index.written.get(v) ?? v}”, which is a value in the column ${column}, but no filter uses it.` });
    }
  }

  // 2 and 3. A filter value in the wrong column, or one the request never mentions.
  const checked = new Set<string>();
  for (const c of comparisons) {
    // A yes/no column compared with True / False / 1 / 0: the model guessed the format, the meaning is clear.
    const yn = ['==', '=', '!='].includes(c.op) ? yesNoWords(index, c.column) : null;
    const lit = norm(c.literal);
    if (yn && (TRUE_WORDS.has(lit) || FALSE_WORDS.has(lit))) {
      const want = TRUE_WORDS.has(lit) ? yn.yes : yn.no;
      if (norm(want) !== lit) out.push({ kind: 'yes_no_value', stepId: c.stepId, column: c.column, value: c.literal, other: want, text: `The filter compares ${c.column} with “${c.literal}”, but ${c.column} holds its answers as words, not as true / false or 1 / 0.` });
      continue;
    }
    if (!['==', '=', '!=', 'in', 'not in'].includes(c.op) || isNumeric(c.literal)) continue;
    const n = norm(c.literal);
    const key = `${c.column}|${n}`;
    if (!n || checked.has(key)) continue;
    checked.add(key);
    const inColumn = index.values.get(c.column)?.has(n) ?? false;
    if (mentions(n)) {
      if (inColumn && ['==', '=', 'in'].includes(c.op) && negatedBefore(asked, n)) {
        out.push({ kind: 'lost_not', stepId: c.stepId, column: c.column, value: c.literal, text: `Your request says not “${c.literal}”, but the filter keeps the rows where ${c.column} is “${c.literal}”.` });
      }
      if (inColumn && ['!=', 'not in'].includes(c.op) && !NEGATION.test(asked) && !LEAVE_OUT.test(asked)) {
        out.push({ kind: 'added_not', stepId: c.stepId, column: c.column, value: c.literal, text: `The filter leaves out the rows where ${c.column} is “${c.literal}”, but the request asks for “${c.literal}” and says nothing about leaving it out.` });
      }
      if (inColumn) continue;
      const other = [...index.values].find(([col, vals]) => col !== c.column && vals.has(n))?.[0];
      if (other) out.push({ kind: 'wrong_column', stepId: c.stepId, column: c.column, value: c.literal, other, text: `The filter compares ${c.column} with “${c.literal}”, but “${c.literal}” is a value in the column ${other}, not in ${c.column}.` });
      // The word is in the request but is no value of any column (a noun such as "staff" taken for a department). Reported, not
      // repaired by rule: the user may really be asking for a value that is not there.
      else out.push({ kind: 'invented_value', stepId: c.stepId, column: c.column, value: c.literal, inRequest: true, text: `The filter compares ${c.column} with “${c.literal}”, which is not a value found in that column (or in any other).` });
    } else if (!inColumn) {
      out.push({ kind: 'invented_value', stepId: c.stepId, column: c.column, value: c.literal, text: `The filter compares ${c.column} with “${c.literal}”, which your request does not mention and which is not found in that column.` });
    } else if ((index.distinct.get(c.column) ?? 0) > SMALL_COLUMN) {
      out.push({ kind: 'invented_value', stepId: c.stepId, column: c.column, value: c.literal, text: `The filter compares ${c.column} with “${c.literal}”, which your request does not mention.` });
    }
  }

  // 5. The request shares no word with the data the workflow reads. Only said when the request has words that say anything
  // (not "show everything"); every uploaded dataset that does share words with it is named, so a rule can switch to it.
  const wanted = contentWords(request);
  // Said only about an EMPTY result: a request may use words the data does not ("staff" for an employees table) and still
  // get the right rows, and the check cannot tell a synonym from another subject.
  if (wanted.length && resultRows === 0) {
    const source = steps.find(s => s.type === 'READ_CSV')?.config.file ?? '';
    const vocabulary = new Set<string>();
    for (const w of [...contentWords(source), ...input.columns.flatMap(contentWords), ...[...index.values.values()].flatMap(v => [...v].flatMap(contentWords))]) forms(w).forEach(f => vocabulary.add(f));
    if (!wanted.some(w => forms(w).some(f => vocabulary.has(f)))) {
      const fits = datasets.filter(d => d.name !== source).filter(d => {
        const words = new Set([...contentWords(d.name), ...d.columns.flatMap(contentWords)].flatMap(forms));
        return wanted.some(w => forms(w).some(f => words.has(f)));
      });
      const named = fits.length ? ` The uploaded dataset${fits.length > 1 ? 's' : ''} that share${fits.length > 1 ? '' : 's'} words with it: ${fits.map(d => d.name).join(', ')}.` : ' None of your other uploaded datasets shares words with it either, so the data it needs may not be uploaded.';
      out.push({ kind: 'wrong_dataset', dataset: source || undefined, other: fits.length === 1 ? fits[0].name : undefined, text: `Nothing in the request matches the data this workflow reads${source ? ` (${source})` : ''}: no word of it is in the dataset's name, columns or values.${named}` });
    }
  }

  // 6. A column the request names that only another dataset has, with one shared column to join on, and no join.
  // Generic words are filler already; a column the read table also has is never counted.
  const own = new Set(input.columns.map(norm));
  const joined = new Set(steps.filter(s => s.type === 'TRANSFORM').map(s => /^\s*join\s+(.+?)\s+on\b/i.exec(s.config.operation ?? '')?.[1].trim().toLowerCase()).filter(Boolean));
  const source = steps.find(s => s.type === 'READ_CSV')?.config.file ?? '';
  // "employees" in a request about the employees table names that table, not another table's `employee` column.
  const ownName = new Set(contentWords(source.replace(/\.[a-z0-9]+$/i, '')).flatMap(forms));
  const asks = new Set(contentWords(withoutMailVerb(request)).filter(w => !forms(w).some(f => ownName.has(f))).flatMap(forms));
  const names = (column: string) => { const n = norm(column); return n.includes(' ') ? asked.includes(` ${n} `) : forms(n).some(f => asks.has(f)); };
  for (const d of datasets) {
    if (d.name === source || joined.has(d.name.toLowerCase())) continue;
    const shared = d.columns.filter(c => own.has(norm(c)));
    if (shared.length !== 1) continue;
    const column = d.columns.find(c => !own.has(norm(c)) && !FILLER.has(norm(c)) && names(c));
    if (!column) continue;
    out.push({ kind: 'missing_join', dataset: d.name, column, other: shared[0], text: `Your request mentions “${column}”, which is a column of the dataset ${d.name}, not of ${source || 'the data this workflow reads'}, and nothing joins ${d.name}. It can be joined on ${shared[0]}: join ${d.name} on ${shared[0]}.` });
  }

  // 4. Highest / lowest / best asked for, but nothing sorts.
  // "at least" and "at most" are limits, not rankings; a group or summarise step answers "the lowest / largest per group".
  const ranking = RANKING.exec(request.replace(/\bat (least|most)\b/gi, ' '));
  const sorts = steps.some(s => s.type === 'TRANSFORM' && /^\s*(sort|group|summari[sz]e|aggregate)\b/i.test(s.config.operation ?? ''));
  if (ranking && !sorts) {
    out.push({ kind: 'no_sort', text: `Your request says “${ranking[0]}”, but no step sorts the rows. A limit alone keeps the first rows in file order. Sort by the column the request is about, then limit.` });
  }

  // 7. A step keeps only some columns, but nothing in the request asks for particular columns. Models add one "to be
  // helpful", and the person then gets a table without the columns they did not think to mention. A select that feeds
  // remove duplicates, group or summarise (before or after it) is part of the calculation, so it is left alone.
  steps.forEach(s => {
    const m = s.type === 'TRANSFORM' ? /^\s*(?:select|keep)\b\s*(?:columns?\b)?\s*:?\s*(.+)$/i.exec(s.config.operation ?? '') : null;
    if (!m) return;
    const others = steps.filter(x => x.type === 'TRANSFORM' && x !== s).map(x => x.config.operation ?? '');
    if (others.some(op =>/^\s*(?:(?:remove|drop|delete)\s+(?:the\s+)?duplicates?|dedupe|deduplicate|unique|group|summari[sz]e|aggregate)\b/i.test(op))) return;
    const cols = m[1].split(',').map(c => c.trim()).filter(Boolean);
    if (!cols.length || asksForColumns(request, cols)) return;
    out.push({ kind: 'extra_columns', stepId: s.id, text: `A step keeps only the columns ${cols.join(', ')}, but the request does not ask for particular columns, so the other columns are left out of the result.` });
  });

  // 8. "The largest fines" sorted by a text column (borrower): the ranking is by the one number column the request names.
  if (ranking) {
    const numeric = new Set(input.columns.filter(c => {
      let filled = 0, numbers = 0;
      for (const r of input.rows) { const v = (r[c] ?? '').trim(); if (!v) continue; filled++; if (isNumeric(v)) numbers++; }
      return filled > 0 && numbers / filled >= 0.8;
    }));
    const named = [...numeric].filter(c => mentionsColumn(request, c, ownName));
    for (const s of steps) {
      const m = s.type === 'TRANSFORM' ? /^\s*(?:sort|order)(?:\s+by)?\s+(.+?)(?:\s+(?:asc|desc|ascending|descending))?\s*$/i.exec(s.config.operation ?? '') : null;
      const column = m ? input.columns.find(c => norm(c) === norm(m[1])) : undefined;
      if (!column || numeric.has(column) || named.length !== 1) continue;
      const desc = HIGH.test(request) ? true : LOW.test(request) ? false : undefined;
      out.push({ kind: 'wrong_sort', stepId: s.id, column, other: named[0], desc, text: `Your request asks for the ${ranking[0]} by ${named[0]}, but the rows are sorted by ${column}, which holds text.` });
    }
  }

  // 14. "The 5 highest scores" written as limit 5, then sort: the limit keeps the first 5 rows in file order.
  if (ranking) {
    const at = (re: RegExp) => steps.findIndex(s => s.type === 'TRANSFORM' && re.test(s.config.operation ?? ''));
    const limitAt = at(/^\s*limit\s+\d+\s*$/i), sortAt = at(/^\s*sort\b/i);
    if (limitAt >= 0 && sortAt > limitAt && !steps.slice(limitAt + 1, sortAt).some(s => s.type === 'TRANSFORM' && /^\s*(group|summari[sz]e|aggregate)\b/i.test(s.config.operation ?? ''))) {
      out.push({ kind: 'limit_before_sort', stepId: steps[limitAt].id, text: `Your request says “${ranking[0]}”, but the rows are cut to the first ones in file order before they are sorted. Sort first, then limit.` });
    }
  }

  // 9 and 10. A group or summarise step that counts when the request never asks how many ("total salary per department"
  // became count, sum salary), or that sums when the request asks for the average (or the other way round).
  const wantsAvg = AVERAGE_WORDS.test(request), wantsSum = SUM_WORDS.test(request);
  for (const s of steps) {
    const m = s.type === 'TRANSFORM' ? AGGREGATE_STEP.exec(s.config.operation ?? '') : null;
    if (!m) continue;
    const aggs = m[2].split(',').map(a => a.trim()).filter(Boolean);
    if (aggs.length > 1 && aggs.some(a => /^count$/i.test(a)) && !COUNT_WORDS.test(request)) {
      out.push({ kind: 'extra_count', stepId: s.id, text: `The step “${s.config.operation}” also counts the rows, but the request does not ask how many.` });
    }
    if (wantsAvg !== wantsSum) {
      const [wrong, right] = wantsAvg ? ['sum', 'average'] : ['average', 'sum'];
      const kind = (a: string) => (/^(sum|total)\s/i.test(a) ? 'sum' : /^(average|avg|mean)\s/i.test(a) ? 'average' : '');
      if (aggs.some(a => kind(a) === wrong) && !aggs.some(a => kind(a) === right)) {
        out.push({ kind: 'wrong_aggregate', stepId: s.id, columns: [wrong, right], text: `The request asks for the ${right === 'sum' ? 'total' : 'average'}, but the step “${s.config.operation}” works out the ${wrong === 'sum' ? 'total' : 'average'}.` });
      }
    }
  }

  // 11. "with just their name and department", "only the employee and the amount": the columns the request asks for. Said
  // when no step picks columns, or when a plain select picks others. Only for a clause that is nothing but column names
  // after "just" / "only", so "only the items that are out of stock" is not taken for a list of columns.
  const asksFor = askedColumns(request, [...input.columns, ...datasets.filter(d => joined.has(d.name.toLowerCase())).flatMap(d => d.columns)], ownName);
  if (asksFor.length && !steps.some(s => s.type === 'TRANSFORM' && /^\s*(group|summari[sz]e|aggregate|drop|remove|delete|dedupe|deduplicate|unique)\b/i.test(s.config.operation ?? ''))) {
    const selects = steps.filter(s => s.type === 'TRANSFORM' && /^\s*(select|keep)\b/i.test(s.config.operation ?? ''));
    const picked = selects.length === 1 ? (/^\s*(?:select|keep)\b\s*(?:columns?\b)?\s*:?\s*(.+)$/i.exec(selects[0].config.operation ?? '')?.[1] ?? '').split(',').map(c => norm(c)).filter(Boolean) : [];
    const same = picked.length === asksFor.length && asksFor.every((c, k) => norm(c) === picked[k]);
    if (selects.length <= 1 && !same) {
      out.push({ kind: 'missing_select', stepId: selects[0]?.id, columns: asksFor, text: `The request asks for just ${asksFor.join(', ')}, but ${selects.length ? `the step “${selects[0].config.operation}” keeps other columns` : 'no step picks those columns'}.` });
    }
  }

  // 13. "without the attendance and submitted columns", "remove the claim id column": those columns, and no step drops them.
  const gone = droppedColumns(request, [...input.columns, ...datasets.filter(d => joined.has(d.name.toLowerCase())).flatMap(d => d.columns)]);
  if (gone.length) {
    const drops = steps.filter(s => s.type === 'TRANSFORM' && /^\s*(drop|remove|delete)\s+(?:the\s+)?columns?\b/i.test(s.config.operation ?? ''));
    const dropped = new Set(drops.flatMap(s => (/columns?\s*:?\s*(.+)$/i.exec(s.config.operation ?? '')?.[1] ?? '').split(',').map(c => norm(c))));
    if (!gone.every(c => dropped.has(norm(c)))) {
      const select = steps.find(s => s.type === 'TRANSFORM' && /^\s*(select|keep)\b/i.test(s.config.operation ?? ''));
      out.push({ kind: 'missing_drop', stepId: select?.id, columns: gone, text: `The request asks to leave out ${gone.join(', ')}, but no step drops ${gone.length > 1 ? 'those columns' : 'that column'}.` });
    }
  }

  // 15. "fewer than 5" written as <= 5, "at least 10" as > 10: the request's own words say which side of the limit a row
  // exactly at it belongs on. Said only when the request uses that number with one kind of limit.
  for (const c of comparisons) {
    if (!['<', '<=', '>', '>='].includes(c.op) || !isNumeric(c.literal)) continue;
    const want = askedBound(request, c.literal);
    if (!want || want.op === c.op) continue;
    out.push({ kind: 'wrong_bound', stepId: c.stepId, column: c.column, value: c.literal, other: want.op, text: `Your request says “${want.words}”, but the filter compares ${c.column} ${c.op} ${c.literal}, ${want.op[0] === c.op[0] ? `so a row with exactly ${c.literal} goes the wrong way` : `which keeps the other side of ${c.literal}`}.` });
  }

  // 12. A filter that is only a column name ("city"): it means yes for a yes/no column (the engine reads it so), and
  // nothing for any other column.
  for (const f of filters) {
    const m = /^\s*(?:not\s+)?["'`]?([^"'`\s()<>=!]+)["'`]?\s*$/i.exec(f.config.condition ?? '');
    const column = m ? input.columns.find(c => norm(c) === norm(m[1])) : undefined;
    if (column && !yesNoWords(index, column)) {
      out.push({ kind: 'bare_column', stepId: f.id, column, text: `The filter “${f.config.condition}” is only a column name. ${column} does not hold yes/no answers, so it does not say which rows to keep.` });
    }
  }
  return out;
}

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_PHRASES = [
  `\\b\\d{4}-\\d{1,2}-\\d{1,2}\\b`, `\\b\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{4}\\b`,
  `\\b\\d{1,2}(?:st|nd|rd|th)?[\\s-]+${MONTH}\\.?,?[\\s-]+\\d{4}\\b`, `\\b${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b`,
  `\\b${MONTH}\\.?,?\\s+\\d{4}\\b`, `\\b\\d{4}-\\d{1,2}\\b`,
];
/** The dates and months a text names, each with its first and last day, and the text with them blanked out. */
function takeDates(text: string): { text: string; dates: { words: string; kind: 'day' | 'month'; from: number; to: number }[] } {
  const dates: { words: string; kind: 'day' | 'month'; from: number; to: number }[] = [];
  let rest = text;
  for (const p of DATE_PHRASES) {
    rest = rest.replace(new RegExp(p, 'gi'), m => {
      const day = readDate(m);
      const month = day ? null : readPeriod(m, 0);
      if (day) dates.push({ words: m, kind: 'day', from: day.day, to: day.day });
      else if (month) dates.push({ words: m, kind: 'month', from: month.from, to: month.to });
      else return m;
      return ' '.repeat(m.length);
    });
  }
  return { text: rest, dates };
}
/** Every day and month a step's text names, in any way of writing it. */
function datesIn(text: string): { days: Set<number>; months: Set<number> } {
  const found = takeDates(text).dates;
  return { days: new Set(found.filter(d => d.kind === 'day').map(d => d.from)), months: new Set(found.filter(d => d.kind === 'month').map(d => d.from)) };
}

const NUM_BEFORE = String.raw`(?:rm|\$|usd|myr)?\s*`;
/** Phrases that set a limit, longest first: "no more than 5" must not be read as "more than 5". */
const BOUNDS: { op: string; before?: string; after?: string }[] = [
  { op: '<=', before: 'at most|no more than|not more than|up to|a maximum of|maximum of|maximum' , after: 'or fewer|or less|or below|or under' },
  { op: '>=', before: 'at least|no less than|not less than|no fewer than|a minimum of|minimum of|minimum', after: 'or more|or above|or over|or greater|or higher' },
  { op: '<', before: 'fewer than|less than|under|below|lower than|smaller than|beneath' },
  { op: '>', before: 'more than|over|above|greater than|higher than|exceeding|exceeds|exceed|bigger than|larger than' },
];
/** The one kind of limit the request puts on the number `n` ("fewer than 5" → <), or null when it says none or several. */
function askedBound(request: string, n: string): { op: string; words: string } | null {
  let text = ` ${request.toLowerCase()} `;   // same length as the request, so a match can be quoted as the user wrote it
  const num = `${NUM_BEFORE}${n.replace('.', '\\.')}(?![\\d.])`;
  const found: { op: string; words: string }[] = [];
  for (const b of BOUNDS) {
    const parts = [b.before && `\\b(?:${b.before})\\s+${num}`, b.after && `(?<![\\d.])${num}\\s+(?:${b.after})\\b`].filter(Boolean).join('|');
    const re = new RegExp(parts, 'g');
    for (const m of text.matchAll(re)) found.push({ op: b.op, words: ` ${request} `.slice(m.index, m.index + m[0].length).trim() });
    text = text.replace(re, m => ' '.repeat(m.length));   // so a shorter phrase inside it is not counted again
  }
  const ops = new Set(found.map(f => f.op));
  return ops.size === 1 ? found[0] : null;
}

/** Other ways a request says to leave rows out ("leaving out the cancelled ones"): added_not stays quiet when any is there. */
const LEAVE_OUT = /\b(leav(e|es|ing)|left|apart|aside|but|skip|skipping|ignor(e|es|ing)|remov(e|es|ed|ing)|drop|dropping|exclud(es|ed|ing)|non|other|others|isn|aren|don|doesn|didn|haven|hasn|wasn|weren|cannot|can t|won t)\b/;
const COUNT_WORDS =/\b(how many|number of|numbers of|count|counts|counted|counting|headcount|tally|how often|frequency)\b/i;
const AVERAGE_WORDS = /\b(average|averages|mean|avg)\b/i;
const SUM_WORDS = /\b(total|totals|sum|altogether)\b/i;
const AGGREGATE_STEP = /^\s*(group(?:ed)?\s+by\s+[^:]+:|summari[sz]e\s*:?|aggregate\s*:?)\s*(.+)$/i;
const LIST_WORDS = new Set(['the', 'their', 'its', 'his', 'her', 'and', 'or', 'plus', 'also', 'column', 'columns', 'of', 'each']);

/** The columns named in "without the X and Y columns" / "remove the X column", when the words between are only column names. */
function droppedColumns(request: string, columns: string[]): string[] {
  const m = /\b(?:without|except|excluding|minus|drop|remove|leave out|hide)\b(.+?)\bcolumns?\b/i.exec(request);
  if (!m) return [];
  // The word "column" says these are column names, so a word of the table's own name ("loan" in loan_id) counts too.
  return namesOnly(norm(m[1]).split(' ').filter(Boolean), columns, new Set<string>());
}

/** The columns the words name, in order, when every word is a column word or a list word; otherwise none. */
function namesOnly(words: string[], columns: string[], ownName: Set<string>): string[] {
  const found: string[] = [];
  for (const w of words) {
    if (LIST_WORDS.has(w)) continue;
    const hits = [...new Set(columns.filter(c => columnMentions([w], c, ownName).length || norm(c) === w))];
    if (hits.length !== 1) {
      // "claim id" names claim_id with two words: a word that is part of the column just found is fine.
      if (found.length && norm(found[found.length - 1]).split(' ').includes(w)) continue;
      return [];
    }
    if (!found.includes(hits[0])) found.push(hits[0]);
  }
  return found;
}

/** The columns named after "just" / "only" (or "showing just"), when that part of the request is nothing but column names. */
function askedColumns(request: string, columns: string[], ownName: Set<string>): string[] {
  for (const clause of request.split(/[.;:?!]/)) {
    const m = /\b(?:just|only)\b(.*)$/i.exec(clause);
    if (!m) continue;
    const words = norm(m[1]).split(' ').filter(Boolean);
    const found: string[] = [];
    let ok = words.length > 0;
    for (const w of words) {
      if (LIST_WORDS.has(w)) continue;
      const hits = columns.filter(c => columnMentions([w], c, ownName).length || norm(c) === w);
      const unique = [...new Set(hits)];
      if (unique.length !== 1) { ok = false; break; }
      if (!found.includes(unique[0])) found.push(unique[0]);
    }
    if (ok && found.length) return found;
  }
  return [];
}

const HIGH = /\b(most|highest|top|best|largest|biggest|longest|greatest|dearest|newest)\b/i;
const LOW = /\b(least|lowest|worst|cheapest|smallest|shortest|oldest)\b/i;

/** Where in the request's words a column is named: by one of its own words (not filler, not the table's own name). */
function columnMentions(words: string[], column: string, ownName: Set<string> = new Set()): number[] {
  const parts = new Set(norm(column).split(' ').filter(w => w.length > 2 && !FILLER.has(w)).flatMap(forms));
  const at: number[] = [];
  words.forEach((w, i) => { if (forms(w).some(f => parts.has(f) && !ownName.has(f))) at.push(i); });
  return at;
}
const mentionsColumn = (request: string, column: string, ownName?: Set<string>) => columnMentions(norm(request).split(' '), column, ownName).length > 0;

const ASKS_FOR_COLUMNS = /\b(only|just|showing|show me|show the|show their|list the|give me|with the|with their|with its|how much|what is|what are|and their|and its|and the)\b/;

/**
 * Whether the request asks for particular columns: it names one of them next to a word such as "only", "just", "show the",
 * "with the", "and their" ("the borrower and the fine"), names two of them joined by "and" ("name and course title"), or asks
 * "who ... what".
 */
function asksForColumns(request: string, columns: string[]): boolean {
  const text = norm(request);
  const words = text.split(' ');
  const hits = columns.map(c => columnMentions(words, c));
  if (/\bwho\b.*\bwhat\b/.test(text)) return true;
  if (hits.some(h => h.length) && ASKS_FOR_COLUMNS.test(text)) return true;
  for (let a = 0; a < hits.length; a++) {
    for (let b = 0; b < hits.length; b++) {
      if (a === b) continue;
      for (const i of hits[a]) for (const j of hits[b]) {
        if (j > i && j - i <= 4 && words.slice(i + 1, j).includes('and')) return true;
      }
    }
  }
  return false;
}
