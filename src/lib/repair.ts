/**
 * Rule-based repairs: the agent's own tools, tried BEFORE asking the model again.
 *
 * A small model that is asked "this looks wrong, fix it" often changes nothing useful. Most of what the grounding checks
 * find (src/lib/grounding.ts) has a mechanical remedy, because the finding already says what is wrong:
 *
 *   wrong_column    the value is in another column  → compare that column instead;
 *   invented_value  the filter uses a value the request never mentions → take that comparison out;
 *   unused_value    the request names a value no filter uses → add `column == value` (or `!=` after "not", `in (...)` for several);
 *   mixed_logic     or-terms on one column next to and → put brackets round the or-terms;
 *   no_sort         "highest / lowest ..." with no sort → add `sort by <the column the request names>` (before any limit);
 *   wrong_dataset   the request shares words with exactly one other uploaded dataset → read that one instead;
 *   missing_join    the request names a column only another dataset has → join that dataset on the one column both share,
 *                   or read it instead when nothing needs a column only the current dataset has;
 *   lost_not        "not X" in the request, but the filter keeps X → == becomes !=, in becomes not in;
 *   yes_no_value    a yes/no column compared with True / False → compare it with the word the column uses;
 *   extra_columns   a step keeps columns the request never asked for → take that step out;
 *   wrong_sort      "the largest fines" sorted by a text column → sort by the number column the request names;
 *   wrong_bound     "fewer than 5" written as <= 5 → the comparison the request's words give (<).
 *
 * repairRecipient takes out an "Email each person" step when the request writes to one person ("email the manager the items"):
 * that is one list for them, not a letter to whoever is in the rows. It needs no finding either.
 *
 * repairPhrasing rewrites operations the engine does not read but whose meaning is plain ("select distinct city",
 * "sum salary", "order by price") into the operations it does read. It needs no finding, only the steps.
 *
 * A plan that stops on a column its table does not have gets no findings, so repairRunError handles it the same way.
 *
 * unused_number ("under 70" dropped) has no rule: which column and which comparison the number belongs to is the model's call.
 *
 * Anything a rule cannot decide (which column to sort by is not named, an or between different columns) is left to the
 * model. Every repair is reported in plain words, shown to the user in the agent's rounds, and the user still reviews and
 * approves the final workflow. Nothing here reads or sends a cell value: a repair is built from the request, the workflow
 * and the column names (the value written is one the user typed, as it appears in the data).
 */
import type { Step } from '../types';
import { parseTransform, tokenize } from './engine.ts';
import type { DatasetOutline, Finding } from './grounding.ts';
import { makeId } from './id.ts';
import { oneRecipient, type Recipient } from './recipient.ts';

export interface Repaired {
  steps: Step[];
  /** One plain sentence per change. */
  notes: string[];
}

const SYMBOL = new Set(['<', '<=', '>', '>=', '==', '=', '!=']);
const isConn = (t: string | undefined): t is string => t !== undefined && ['and', 'or'].includes(t.toLowerCase());
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const unquote = (t: string) => (t[0] === '"' || t[0] === "'" ? t.slice(1, -1) : t);
const quote = (v: string) => (/[\s,()<>=!]/.test(v) ? `"${v}"` : v);
const tidy = (tokens: string[]) => tokens.join(' ').replace(/\( /g, '(').replace(/ \)/g, ')').replace(/ ,/g, ',');
const hasOr = (tokens: string[]) => tokens.some(t => t.toLowerCase() === 'or');

/** The tokens of a written value starting at `i`: one quoted token, or bare words up to a connector, bracket or comma. */
function valueAt(tokens: string[], i: number): { text: string; end: number } | null {
  const t = tokens[i];
  if (t === undefined || t === '(' || t === ')' || t === ',' || SYMBOL.has(t)) return null;
  if (t[0] === '"' || t[0] === "'") return { text: unquote(t), end: i + 1 };
  let j = i + 1;
  while (tokens[j] !== undefined && !isConn(tokens[j]) && ![')', '(', ','].includes(tokens[j]) && !SYMBOL.has(tokens[j])) j++;
  return { text: tokens.slice(i, j).join(' '), end: j };
}

/** Removes empty brackets and dangling and / or left after a deletion. */
function cleanUp(tokens: string[]): string[] {
  let t = [...tokens];
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i + 1 < t.length; i++) {
      if (t[i] === '(' && t[i + 1] === ')') { t.splice(i, 2); changed = true; break; }
      if (isConn(t[i]) && (isConn(t[i + 1]) || t[i + 1] === ')')) { t.splice(i, 1); changed = true; break; }
      if (t[i] === '(' && isConn(t[i + 1])) { t.splice(i + 1, 1); changed = true; break; }
    }
    if (t.length && isConn(t[0])) { t = t.slice(1); changed = true; }
    if (t.length && isConn(t[t.length - 1])) { t = t.slice(0, -1); changed = true; }
  }
  return t;
}

/** The condition without the comparison `column == value`; '' when nothing is left; null if that comparison is not found. */
function withoutComparison(condition: string, column: string, value: string): string | null {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return null; }
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (squash(tokens[i]) !== squash(column) || !['==', '=', '!='].includes(tokens[i + 1])) continue;
    const v = valueAt(tokens, i + 2);
    if (!v || v.text.toLowerCase() !== value.toLowerCase()) continue;
    const next = [...tokens];
    // take the comparison and one neighbouring connector out
    if (isConn(next[i - 1])) next.splice(i - 1, v.end - (i - 1));
    else if (isConn(next[v.end])) next.splice(i, v.end + 1 - i);
    else next.splice(i, v.end - i);
    return tidy(cleanUp(next));
  }
  return null;
}

/** The condition with `column` swapped for `other` in the comparison against `value`. */
function withColumnSwapped(condition: string, column: string, value: string, other: string): string | null {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return null; }
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (squash(tokens[i]) !== squash(column) || !['==', '=', '!='].includes(tokens[i + 1])) continue;
    const v = valueAt(tokens, i + 2);
    if (v && v.text.toLowerCase() === value.toLowerCase()) { const next = [...tokens]; next[i] = other; return tidy(next); }
  }
  return null;
}

/** The condition with the value `value` that `column` is compared with replaced by `replacement`. */
function withValueReplaced(condition: string, column: string, value: string, replacement: string): string | null {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return null; }
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (squash(tokens[i]) !== squash(column) || !['==', '=', '!='].includes(tokens[i + 1])) continue;
    const v = valueAt(tokens, i + 2);
    if (v && v.text.toLowerCase() === value.toLowerCase()) {
      const next = [...tokens];
      next.splice(i + 2, v.end - (i + 2), quote(replacement));
      return tidy(next);
    }
  }
  return null;
}

/** The condition with the comparison of `column` against `value` negated: == becomes !=, in (...) becomes not in (...). */
function withComparisonNegated(condition: string, column: string, value: string): string | null {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return null; }
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (squash(tokens[i]) !== squash(column)) continue;
    if (['==', '='].includes(tokens[i + 1])) {
      const v = valueAt(tokens, i + 2);
      if (v && v.text.toLowerCase() === value.toLowerCase()) { const next = [...tokens]; next[i + 1] = '!='; return tidy(next); }
    }
    if (tokens[i + 1].toLowerCase() === 'in' && tokens[i - 1]?.toLowerCase() !== 'not' && tokens[i + 2] === '(') {
      const close = tokens.indexOf(')', i + 2);
      if (close > 0 && tokens.slice(i + 3, close).some(t => unquote(t).toLowerCase() === value.toLowerCase())) {
        const next = [...tokens]; next[i + 1] = 'not in'; return tidy(next);
      }
    }
  }
  return null;
}

/** The opposite: != becomes ==, not in (...) becomes in (...). */
function withComparisonAffirmed(condition: string, column: string, value: string): string | null {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return null; }
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (squash(tokens[i]) !== squash(column)) continue;
    if (tokens[i + 1] === '!=') {
      const v = valueAt(tokens, i + 2);
      if (v && v.text.toLowerCase() === value.toLowerCase()) { const next = [...tokens]; next[i + 1] = '=='; return tidy(next); }
    }
    if (tokens[i + 1].toLowerCase() === 'not' && tokens[i + 2]?.toLowerCase() === 'in' && tokens[i + 3] === '(') {
      const close = tokens.indexOf(')', i + 3);
      if (close > 0 && tokens.slice(i + 4, close).some(t => unquote(t).toLowerCase() === value.toLowerCase())) {
        const next = [...tokens]; next.splice(i + 1, 2, 'in'); return tidy(next);
      }
    }
  }
  return null;
}

/** Splits at the top-level and / or. `x between 1 and 5` keeps its own `and`. */
function splitTerms(tokens: string[]): { terms: string[][]; conns: string[] } {
  const terms: string[][] = [];
  const conns: string[] = [];
  let cur: string[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '(') depth++;
    if (t === ')') depth--;
    if (depth === 0 && t.toLowerCase() === 'between') { cur.push(...tokens.slice(i, i + 4)); i += 3; continue; }
    if (depth === 0 && isConn(t)) { terms.push(cur); conns.push(t.toLowerCase()); cur = []; continue; }
    cur.push(t);
  }
  terms.push(cur);
  return { terms, conns };
}

/** `a == 1 or a == 2 and b > 3` → `(a == 1 or a == 2) and b > 3`: brackets round one run of or-terms on the same column. */
function bracketOrRun(condition: string): string | null {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return null; }
  const { terms, conns } = splitTerms(tokens);
  if (!conns.includes('and') || !conns.includes('or')) return null;
  const runs: [number, number][] = [];
  for (let k = 0; k < terms.length;) {
    let end = k;
    while (end < conns.length && conns[end] === 'or' && terms[end + 1][0] !== '(' && squash(terms[end + 1][0]) === squash(terms[k][0]) && terms[k][0] !== '(') end++;
    if (end > k) runs.push([k, end]);
    k = end + 1;
  }
  if (runs.length !== 1) return null;
  const [from, to] = runs[0];
  if (from === 0 && to === terms.length - 1) return null;
  const out: string[] = [];
  terms.forEach((term, k) => {
    if (k > 0) out.push(conns[k - 1]);
    if (k === from) out.push('(');
    out.push(...term);
    if (k === to) out.push(')');
  });
  return tidy(out);
}

const DESC = /\b(most|highest|top|best|largest|biggest|longest|greatest)\b/i;
const ASC = /\b(least|lowest|worst|cheapest|smallest|shortest)\b/i;

const words = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/** The one column the request names (by its name, underscores read as spaces), if there is exactly one. */
function namedColumn(request: string, columns: string[]): string | null {
  const asked = words(request);
  const hits = columns.filter(c => asked.includes(words(c)));
  return hits.length === 1 ? hits[0] : null;
}

const mkStep = (type: string, config: Record<string, string>, name: string): Step => ({ id: makeId(), type, name, description: '', config });

/** The steps without the emails to each row, ending in the list itself. */
function oneList(steps: Step[], who: string): Repaired {
  const work = steps.filter(s => s.type !== 'EMAIL').map(s => ({ ...s, config: s.type === 'OUTPUT' ? { ...s.config, format: 'table' } : { ...s.config } }));
  if (!work.some(s => s.type === 'OUTPUT')) work.push(mkStep('OUTPUT', { format: 'table' }, 'Output'));
  return { steps: work, notes: [`Took out the step that emails each row, because your request sends one list to ${who}. After you approve it, the Email button opens one email for it.`] };
}

/** Whether the rows have this person: a column is called that ("the lecturer", Lecturer), or a step looks the name up. */
function inTheRows(one: Recipient, steps: Step[], datasets: DatasetOutline[] | undefined): boolean {
  if (one.kind === 'role') return false;
  if (one.kind === 'name') return steps.some(s => s.type !== 'EMAIL' && Object.values(s.config).some(v => words(v).includes(words(one.who))));
  const noun = squash(one.who.split(' ').at(-1)!);
  return !!datasets?.some(d => d.columns.some(c => squash(c).includes(noun)));
}

/** An email to each row, when the request writes to one person ("the purchasing manager") and the addresses are not that person's. */
export function repairRecipient(request: string, steps: Step[], datasets?: DatasetOutline[]): Repaired | null {
  const email = steps.find(s => s.type === 'EMAIL');
  const one = email && oneRecipient(request);
  if (!one || inTheRows(one, steps, datasets)) return null;
  const column = squash(email.config.to ?? '');
  const theirs = one.who.toLowerCase().split(' ').some(w => w.length > 1 && !['the', 'my', 'our', 'of'].includes(w) && column.includes(squash(w)));
  return theirs ? null : oneList(steps, one.who);
}

/**
 * Whether the request or the plan uses a column that only `own` has, so the other table has to come in beside it, not
 * replace it. One word of a column name is enough ("every trainee" for trainee_id): dropping a table that was needed is
 * the worse mistake, because the run still looks clean.
 */
function needsOwnColumn(request: string, steps: Step[], own: string[], other: string[]): boolean {
  const theirs = new Set(other.map(squash));
  const used = words(`${request} ${steps.filter(s => s.type !== 'READ_CSV').flatMap(s => Object.values(s.config)).join(' ')}`);
  return own.some(c => !theirs.has(squash(c)) && words(c).trim().split(' ').some(w => w.length > 2 && used.includes(words(w))));
}

/** Joins `dataset` right after the data is read, so every later step can use `column`. */
function addJoin(work: Step[], notes: string[], dataset: string, on: string, column: string) {
  const op = `join ${dataset} on ${on}`;
  const at = work.findIndex(s => s.type === 'READ_CSV' || s.type === 'READ_FILE' || s.type === 'INPUT') + 1;
  work.splice(at, 0, mkStep('TRANSFORM', { operation: op }, 'Transform data'));
  notes.push(`Added “${op}”, because your request mentions ${column}, which only ${dataset} has.`);
  // A later "select columns ..." that leaves the joined column out would throw it away again.
  for (const s of work.slice(at + 1)) {
    const m = s.type === 'TRANSFORM' ? /^(\s*select(?:\s+columns)?\s+)(.+)$/i.exec(s.config.operation ?? '') : null;
    if (!m || m[2].split(',').some(c => squash(c) === squash(column))) continue;
    s.config.operation = `${m[1]}${m[2].trim()}, ${column}`;
    notes.push(`Kept ${column} in “${s.config.operation.trim()}”.`);
  }
}

const sameTable = (name: string, file: string) => squash(name) === squash(file.replace(/\.[a-z0-9]+$/i, ''));

/**
 * The run stopped on a column the table does not have. When the request names that column and exactly one uploaded table
 * has it, the plan has the wrong table, or none: read that table, or join it if the current one is needed as well.
 * Anything less sure stays with the model, because a wrong table gives a clean run on the wrong rows.
 */
export function repairRunError(request: string, steps: Step[], error: string, datasets: DatasetOutline[] | undefined): Repaired | null {
  const column = /There is no column “([^”]+)”/.exec(error)?.[1];
  // repairRecipient left it because the column looked like that person's own ("manager_email"), but there is no such column.
  const one = column && steps.some(s => s.type === 'EMAIL' && squash(s.config.to ?? '') === squash(column)) ? oneRecipient(request) : null;
  if (one && !inTheRows(one, steps, datasets)) return oneList(steps, one.who);
  const reads = steps.filter(s => s.type === 'READ_CSV');
  if (!column || !datasets?.length || reads.length > 1 || !words(request).includes(words(column))) return null;
  const holders = datasets.filter(d => d.columns.some(c => squash(c) === squash(column)));
  if (holders.length !== 1) return null;
  const [holder] = holders;
  const work = steps.map(s => ({ ...s, config: { ...s.config } }));
  if (!reads.length) {
    work.unshift(mkStep('READ_CSV', { file: holder.name, delimiter: ',' }, 'Read data'));
    return { steps: work, notes: [`Read “${holder.name}” first, because the workflow read no data and that is the uploaded dataset with ${column}.`] };
  }
  const read = work.find(s => s.type === 'READ_CSV')!;
  const current = datasets.find(d => sameTable(d.name, read.config.file ?? ''));
  if (!current || current === holder) return null;
  const notes: string[] = [];
  if (!needsOwnColumn(request, work, current.columns, holder.columns)) {
    read.config.file = holder.name;
    return { steps: work, notes: [`Read “${holder.name}” instead of “${current.name}”, because that is the uploaded dataset with ${column}.`] };
  }
  const shared = current.columns.filter(c => holder.columns.some(h => squash(h) === squash(c)));
  if (shared.length !== 1) return null;
  addJoin(work, notes, holder.name, shared[0], column);
  return { steps: work, notes };
}

const AGG = '(?:count|average|avg|mean|sum|total|min|minimum|max|maximum)';
const AGG_LIST = new RegExp(`^${AGG}\\b[^,]*(?:,\\s*${AGG}\\b[^,]*)*$`, 'i');

/** Plain-meaning rewrites of one operation the engine does not read; null when there is none. */
function rephrase(op: string): string[] | null {
  const text = op.trim().replace(/\s+/g, ' ');
  let m = /^(?:select|keep)\s+(?:columns?\s+)?distinct\s+(.+)$/i.exec(text) ?? /^(?:distinct|unique values? of)\s+(.+)$/i.exec(text);
  if (m) return [`select columns ${m[1].trim()}`, 'remove duplicates'];
  m = /^order\s+by\s+(.+)$/i.exec(text);
  if (m) return [`sort by ${m[1].trim()}`];
  m = /^(top|bottom|first|last)\s+(\d+)\s+by\s+(.+?)(?:\s+(asc|desc|ascending|descending))?$/i.exec(text);
  if (m) {
    const desc = m[4] ? /^desc/i.test(m[4]) : /^(top|first)$/i.test(m[1]);
    return [`sort by ${m[3].trim()}${desc ? ' desc' : ''}`, `limit ${m[2]}`];
  }
  m = /^(?:limit|top|first)\s+(\d+)\s+(?:rows?|records?|items?|results?)$/i.exec(text);
  if (m) return [`limit ${m[1]}`];
  m = new RegExp(`^(${AGG}\\b.*?)\\s+(?:by|per|for each|for every|in each)\\s+([^,:]+)$`, 'i').exec(text);
  if (m && AGG_LIST.test(m[1].trim())) return [`group by ${m[2].trim()}: ${m[1].trim()}`];
  if (AGG_LIST.test(text)) return [`summarise: ${text}`];
  return null;
}

/**
 * Operations written in words the engine does not read, but whose meaning is plain, rewritten into ones it does:
 * "select distinct city" → select columns city + remove duplicates; "sum salary" → summarise: sum salary;
 * "count by city" → group by city: count; "order by price desc" → sort by price desc; "top 5 by stock" → sort + limit.
 */
export function repairPhrasing(given: Step[], datasets: DatasetOutline[] = []): Repaired | null {
  const notes: string[] = [];
  const work: Step[] = [];
  // READ_FILE of an uploaded table reads text, not rows: it is a READ_CSV of that dataset.
  const steps = given.map(s => {
    const table = s.type === 'READ_FILE' ? datasets.find(d => sameTable(d.name, s.config.file ?? '')) : undefined;
    if (!table) return s;
    notes.push(`Read “${table.name}” as a table (Read CSV), because it is one of your uploaded datasets.`);
    return { ...s, type: 'READ_CSV', name: 'Read CSV', config: { file: table.name, delimiter: ',' } };
  });
  const isSource = (s: Step) => s.type === 'READ_CSV' || s.type === 'READ_FILE' || s.type === 'INPUT';
  const firstRead = steps.find(s => s.type === 'READ_CSV');
  const current = firstRead ? datasets.find(d => sameTable(d.name, firstRead.config.file ?? '')) : undefined;
  for (const [k, s] of steps.entries()) {
    // A second data source in the middle of a linear workflow. The same table again adds nothing; another table the
    // request needs beside this one is a join (on the one column both have); anything else is left for the run to show.
    if (k > 0 && isSource(s) && isSource(steps[0])) {
      const file = s.config.file ?? s.config.source ?? '';
      const first = steps[0].config.file ?? steps[0].config.source ?? '';
      if (sameTable(first.replace(/\.[a-z0-9]+$/i, ''), file) || s.type === 'INPUT') {
        notes.push(`Removed the second “${s.type === 'INPUT' ? 'input' : `read ${file}`}” step: the workflow already reads its data in the first step.`);
        continue;
      }
      // A later read replaces the earlier one when it runs, so "read A, read B, join A" already works: leave plans with a join alone.
      const joins = steps.some(t => t.type === 'TRANSFORM' && /^\s*join\b/i.test(t.config.operation ?? ''));
      const other = s.type === 'READ_CSV' && !joins ? datasets.find(d => sameTable(d.name, file)) : undefined;
      const shared = current && other ? current.columns.filter(c => other.columns.some(o => squash(o) === squash(c))) : [];
      // Only when a later step uses a column only the first table has: otherwise the second read simply replaces the first.
      const later = steps.slice(k + 1).flatMap(t => Object.values(t.config)).join(' ');
      const needsFirst = !!current && !!other && current.columns.some(c => !other.columns.some(o => squash(o) === squash(c)) && words(later).includes(words(c)));
      if (other && current && shared.length === 1 && needsFirst) {
        // A lookup table (courses, suppliers) is keyed by its first column; the other table is the one each row belongs
        // to, so it is read and the lookup is joined to it. With no clear lookup, the order is left as the model wrote it.
        const keyed = (d: DatasetOutline) => squash(d.columns[0] ?? '') === squash(shared[0]);
        if (keyed(current) === keyed(other)) { work.push(s); continue; }
        const [base, lookup] = keyed(current) ? [other, current] : [current, other];
        const op = `join ${lookup.name} on ${shared[0]}`;
        const firstAt = work.findIndex(w => w.type === 'READ_CSV');
        if (firstAt >= 0) work[firstAt] = { ...work[firstAt], config: { ...work[firstAt].config, file: base.name } };
        work.push({ ...s, type: 'TRANSFORM', name: 'Transform data', config: { operation: op } });
        notes.push(`Read “${base.name}” and turned the second read step into “${op}”: a workflow reads one table, and brings another in beside it with a join.`);
        continue;
      }
    }
    // `read suppliers, join inventory on supplier`: the lookup table (keyed by the join column, its first column) was read
    // and the table the rows belong to joined to it, so each supplier gets one item. Read the other table, join the lookup.
    const j = s.type === 'TRANSFORM' ? /^\s*join\s+(.+?)\s+on\s+([^=]+?)\s*$/i.exec(s.config.operation ?? '') : null;
    const joinedTable = j ? datasets.find(d => sameTable(d.name, j[1])) : undefined;
    const readAt = work.findIndex(w => w.type === 'READ_CSV');
    if (j && joinedTable && current && readAt >= 0 && steps.filter(t => t.type === 'READ_CSV').length === 1
      && squash(current.columns[0] ?? '') === squash(j[2]) && squash(joinedTable.columns[0] ?? '') !== squash(j[2])
      && joinedTable.columns.some(c => squash(c) === squash(j[2]))) {
      work[readAt] = { ...work[readAt], config: { ...work[readAt].config, file: joinedTable.name } };
      const op = `join ${current.name} on ${j[2].trim()}`;
      work.push({ ...s, config: { ...s.config, operation: op } });
      notes.push(`Read “${joinedTable.name}” and joined “${current.name}” to it: ${current.name} is a lookup table with one row per ${j[2].trim()}.`);
      continue;
    }
    // A column compared with itself (`trainee_id == trainee_id`) keeps every row: it is a join written as a filter.
    if (s.type === 'FILTER' && /^\s*([\w.]+)\s*={1,2}\s*\1\s*$/.test(s.config.condition ?? '')) {
      notes.push(`Removed the filter “${s.config.condition}”: it compares a column with itself, so it keeps every row.`);
      continue;
    }
    // SQL inside a filter: `price >= (SELECT MAX(price) FROM t) LIMIT 3` means the rows with the highest price.
    const sql = s.type === 'FILTER' ? /\(\s*select\s+(max|min)\s*\(\s*([^)\s]+)\s*\)/i.exec(s.config.condition ?? '') : null;
    if (sql) {
      const desc = /^max$/i.test(sql[1]);
      const n = /\blimit\s+(\d+)/i.exec(s.config.condition ?? '')?.[1];
      const parts = [`sort by ${sql[2]}${desc ? ' desc' : ''}`, ...(n ? [`limit ${n}`] : [])];
      work.push({ ...s, type: 'TRANSFORM', name: 'Transform data', config: { operation: parts[0] } });
      for (const p of parts.slice(1)) work.push(mkStep('TRANSFORM', { operation: p }, 'Transform data'));
      notes.push(`Rewrote the SQL filter “${(s.config.condition ?? '').trim()}” as ${parts.map(p => `“${p}”`).join(' then ')}: filters are not SQL, and this asks for the ${desc ? 'highest' : 'lowest'} ${sql[2]}.`);
      continue;
    }
    const op = s.config.operation ?? '';
    const parsed = s.type === 'TRANSFORM' ? parseTransform(op) : null;
    // `select columns asset, distinct` or `select columns region, remove_duplicates`: how a model held to the strict schema
    // (strictSchema.ts) writes "select distinct asset". The extra word is not a column but a request for each value once.
    const once = parsed?.kind === 'select' ? parsed.names.filter(n => /^(distinct|unique|dedupe|deduplicate|remove[ _]duplicates?|no[ _]duplicates)$/i.test(n.trim())) : [];
    if (parsed?.kind === 'select' && once.length && parsed.names.length > once.length) {
      const keep = parsed.names.filter(n => !once.includes(n)).map(n => n.trim());
      const parts = [`select columns ${keep.join(', ')}`, 'remove duplicates'];
      work.push({ ...s, config: { ...s.config, operation: parts[0] } });
      work.push(mkStep('TRANSFORM', { operation: parts[1] }, 'Transform data'));
      notes.push(`Rewrote “${op.trim()}” as “${parts[0]}” then “${parts[1]}”: “${once[0]}” is not a column but asks for each value once.`);
      continue;
    }
    const misread = parsed?.kind === 'unknown' || (parsed?.kind === 'select' && /^distinct\b/i.test(parsed.names[0] ?? ''));
    // Several operations in one step, as in `sort by price asc | limit 3` or `sort by years desc ; limit 4` (which would read
    // as a sort on a column called "price asc | limit 3"): one step each, when every piece is an operation the engine reads.
    const pieces = s.type === 'TRANSFORM' && /[|;]/.test(op) ? op.split(/\s*[|;]\s*/).filter(p => p.trim()) : [];
    const split = pieces.length > 1 ? pieces.flatMap(p => (parseTransform(p).kind === 'unknown' ? rephrase(p) ?? [''] : [p.trim()])) : null;
    const parts = split && split.every(p => p && parseTransform(p).kind !== 'unknown') ? split : misread ? rephrase(op) : null;
    if (!parts) { work.push(s); continue; }
    work.push({ ...s, config: { ...s.config, operation: parts[0] } });
    for (const p of parts.slice(1)) work.push(mkStep('TRANSFORM', { operation: p }, 'Transform data'));
    notes.push(`Rewrote “${op.trim()}” as ${parts.map(p => `“${p}”`).join(' then ')}, which the engine reads.`);
  }
  // The same limit twice in a row (the SQL rewrite above can add one the model had already written).
  const tidy = work.filter((s, k) => !(k > 0 && s.type === 'TRANSFORM' && work[k - 1].type === 'TRANSFORM' && /^\s*limit\s+\d+\s*$/i.test(s.config.operation ?? '')
    && (s.config.operation ?? '').trim().toLowerCase() === (work[k - 1].config.operation ?? '').trim().toLowerCase()));
  return notes.length ? { steps: tidy, notes } : null;
}

/** The one ordering comparison (< <= > >=) with the number `value` gets the sign `op`; null if there is not exactly one. */
function withBoundChanged(condition: string, value: string, op: string): string | null {
  let tokens: string[];
  try { tokens = tokenize(condition); } catch { return null; }
  const at = tokens.flatMap((t, i) => (['<', '<=', '>', '>='].includes(t) && tokens[i + 1] !== undefined && Number(unquote(tokens[i + 1])) === Number(value) ? [i] : []));
  if (at.length !== 1) return null;
  tokens[at[0]] = op;
  return tidy(tokens);
}

export function repairByRules(request: string, steps: Step[], findings: Finding[], input: { columns: string[] } | undefined, datasets: DatasetOutline[] = []): Repaired | null {
  if (!findings.length || !input) return null;
  let work = steps.map(s => ({ ...s, config: { ...s.config } }));
  const notes: string[] = [];

  const editFilter = (stepId: string | undefined, change: (condition: string) => string | null, note: string) => {
    const targets = stepId ? work.filter(s => s.id === stepId) : work.filter(s => s.type === 'FILTER');
    for (const s of targets) {
      const next = change(s.config.condition ?? '');
      if (next === null) continue;
      if (next === '') { work = work.filter(w => w.id !== s.id); notes.push(`${note} The filter had nothing else in it, so the step was removed.`); }
      else { s.config.condition = next; notes.push(note); }
      return;
    }
  };

  // The request is about other data: read the one uploaded dataset that matches it. The filters were written for the wrong
  // table, so the model gets the next turn to rewrite them (the run now shows what the right table looks like).
  for (const f of findings.filter(x => x.kind === 'wrong_dataset' && x.other)) {
    const read = work.find(s => s.type === 'READ_CSV' && (s.config.file ?? '') === (f.dataset ?? ''));
    if (read) { read.config.file = f.other!; notes.push(`Read “${f.other}” instead of “${f.dataset ?? 'the dataset it was reading'}”, because that is the uploaded dataset your request talks about.`); }
  }
  // A column only another dataset has: bring that dataset in, or read it instead if nothing needs the current one.
  const joins = findings.filter(x => x.kind === 'missing_join' && x.dataset && x.other);
  if (joins.length === 1) {
    const [f] = joins;
    const holder = datasets.find(d => d.name === f.dataset);
    const read = work.find(s => s.type === 'READ_CSV');
    if (holder && read && !needsOwnColumn(request, work, input.columns, holder.columns)) {
      notes.push(`Read “${holder.name}” instead of “${read.config.file}”, because your request mentions ${f.column}, which only ${holder.name} has.`);
      read.config.file = holder.name;
    } else addJoin(work, notes, f.dataset!, f.other!, f.column!);
  }
  const negated = new Set<string>();   // one `in (a, b)` list is negated once, though each of its values was reported
  for (const f of findings.filter(x => x.kind === 'lost_not' && x.column && x.value)) {
    if (negated.has(`${f.stepId}|${f.column}`)) continue;
    negated.add(`${f.stepId}|${f.column}`);
    editFilter(f.stepId, c => withComparisonNegated(c, f.column!, f.value!), `Changed the filter to leave out ${f.column} “${f.value}”, because your request says not “${f.value}”.`);
  }
  for (const f of findings.filter(x => x.kind === 'added_not' && x.column && x.value)) {
    editFilter(f.stepId, c => withComparisonAffirmed(c, f.column!, f.value!), `Changed the filter to keep ${f.column} “${f.value}”: your request asks for “${f.value}” and says nothing about leaving it out.`);
  }
  for (const f of findings.filter(x => x.kind === 'wrong_column' && x.column && x.value && x.other)) {
    editFilter(f.stepId, c => withColumnSwapped(c, f.column!, f.value!, f.other!), `Compared “${f.value}” with ${f.other} instead of ${f.column}, because that is the column that holds it.`);
  }
  for (const f of findings.filter(x => x.kind === 'yes_no_value' && x.column && x.value && x.other)) {
    editFilter(f.stepId, c => withValueReplaced(c, f.column!, f.value!, f.other!), `Compared ${f.column} with the word the column uses instead of “${f.value}”: it holds its answers as words.`);
  }
  for (const f of findings.filter(x => x.kind === 'wrong_bound' && x.value && x.other)) {
    editFilter(f.stepId, c => withBoundChanged(c, f.value!, f.other!), `Compared ${f.column} ${f.other} ${f.value}, because that is the limit your request's words give.`);
  }
  for (const f of findings.filter(x => x.kind === 'extra_columns' && x.stepId)) {
    const step = work.find(s => s.id === f.stepId);
    if (!step) continue;
    work = work.filter(s => s.id !== f.stepId);
    notes.push(`Removed “${step.config.operation}”: your request does not ask for particular columns, so all of them are kept.`);
  }
  for (const f of findings.filter(x => x.kind === 'wrong_sort' && x.stepId && x.other)) {
    const step = work.find(s => s.id === f.stepId);
    if (!step) continue;
    const desc = f.desc ?? /\b(desc|descending)\s*$/i.test(step.config.operation ?? '');
    step.config.operation = `sort by ${f.other}${desc ? ' desc' : ''}`;
    notes.push(`Sorted by ${f.other} instead of ${f.column}, because your request ranks by ${f.other}.`);
  }
  for (const f of findings.filter(x => x.kind === 'extra_count' && x.stepId)) {
    const step = work.find(s => s.id === f.stepId);
    const m = step ? /^(\s*(?:group(?:ed)?\s+by\s+[^:]+:|summari[sz]e\s*:?|aggregate\s*:?)\s*)(.+)$/i.exec(step.config.operation ?? '') : null;
    if (!step || !m) continue;
    const rest = m[2].split(',').map(a => a.trim()).filter(a => a && !/^count$/i.test(a));
    const before = step.config.operation ?? '';
    step.config.operation = `${m[1].trimEnd()} ${rest.join(', ')}`;
    notes.push(`Took the count out of “${before}”: your request does not ask how many.`);
    // A later sort by the count it no longer has sorts by what is left.
    const parsed = parseTransform(step.config.operation);
    const first = parsed.kind === 'group' ? parsed.aggregates[0] : undefined;
    const name = first && first.fn !== 'count' ? `${first.fn}_${first.column}` : null;
    for (const s of work.slice(work.indexOf(step) + 1)) {
      const sort = s.type === 'TRANSFORM' ? /^\s*sort(?:\s+by)?\s+count\b(.*)$/i.exec(s.config.operation ?? '') : null;
      if (sort && name) { s.config.operation = `sort by ${name}${sort[1]}`; notes.push(`Sorted by ${name} instead of the count.`); }
    }
  }
  for (const f of findings.filter(x => x.kind === 'wrong_aggregate' && x.stepId && x.columns?.length === 2)) {
    const step = work.find(s => s.id === f.stepId);
    if (!step) continue;
    const [wrong, right] = f.columns!;
    const words = wrong === 'sum' ? '(?:sum|total)' : '(?:average|avg|mean)';
    const before = step.config.operation ?? '';
    step.config.operation = before.replace(new RegExp(`(^|[:,]\\s*)${words}(\\s)`, 'gi'), `$1${right}$2`);
    if (step.config.operation === before) continue;
    notes.push(`Changed “${before}” to “${step.config.operation}”: your request asks for the ${right === 'sum' ? 'total' : 'average'}.`);
    // A later sort by the old name sorts by the new one.
    for (const s of work.slice(work.indexOf(step) + 1)) {
      if (s.type !== 'TRANSFORM') continue;
      const op = s.config.operation ?? '';
      const next = op.replace(new RegExp(`^(\\s*sort(?:\\s+by)?\\s+)${wrong}_`, 'i'), `$1${right}_`);
      if (next !== op) s.config.operation = next;
    }
  }
  for (const f of findings.filter(x => x.kind === 'missing_select' && x.columns?.length)) {
    const op = `select columns ${f.columns!.join(', ')}`;
    const step = f.stepId ? work.find(s => s.id === f.stepId) : undefined;
    if (step) {
      notes.push(`Changed “${step.config.operation}” to “${op}”: those are the columns your request asks for.`);
      step.config.operation = op;
      continue;
    }
    const end = work.findIndex(s => s.type === 'DATABASE' || s.type === 'OUTPUT');
    work.splice(end >= 0 ? end : work.length, 0, mkStep('TRANSFORM', { operation: op }, 'Transform data'));
    notes.push(`Added “${op}”: your request asks for just those columns.`);
  }
  for (const f of findings.filter(x => x.kind === 'missing_drop' && x.columns?.length)) {
    const select = f.stepId ? work.find(s => s.id === f.stepId) : undefined;
    if (select) { work = work.filter(s => s.id !== select.id); notes.push(`Removed “${select.config.operation}”.`); }
    const op = `drop columns ${f.columns!.join(', ')}`;
    const end = work.findIndex(s => s.type === 'DATABASE' || s.type === 'OUTPUT');
    work.splice(end >= 0 ? end : work.length, 0, mkStep('TRANSFORM', { operation: op }, 'Transform data'));
    notes.push(`Added “${op}”: your request asks to leave ${f.columns!.length > 1 ? 'those columns' : 'that column'} out.`);
  }
  for (const f of findings.filter(x => x.kind === 'limit_before_sort' && x.stepId)) {
    const limitAt = work.findIndex(s => s.id === f.stepId);
    const sortAt = work.findIndex((s, k) => k > limitAt && s.type === 'TRANSFORM' && /^\s*sort\b/i.test(s.config.operation ?? ''));
    if (limitAt < 0 || sortAt < 0) continue;
    const [limitStep] = work.splice(limitAt, 1);
    work.splice(sortAt, 0, limitStep);   // the sort moved up one place, so this puts the limit right after it
    notes.push(`Moved “${limitStep.config.operation}” after “${work[sortAt - 1].config.operation}”: the rows are sorted first, so the limit keeps the ones your request ranks first.`);
  }
  for (const f of findings.filter(x => x.kind === 'bare_column' && x.stepId)) {
    const step = work.find(s => s.id === f.stepId);
    if (!step) continue;
    work = work.filter(s => s.id !== f.stepId);
    notes.push(`Removed the filter “${step.config.condition}”: a column name alone does not say which rows to keep.`);
  }
  for (const f of findings.filter(x => x.kind === 'invented_value' && x.column && x.value && !x.inRequest)) {
    editFilter(f.stepId, c => withoutComparison(c, f.column!, f.value!), `Removed ${f.column} compared with “${f.value}”: your request never mentions it.`);
  }

  // Values the request names that no filter uses: one added comparison per column.
  const unused = findings.filter(x => x.kind === 'unused_value' && x.column && x.value);
  const byColumn = new Map<string, Finding[]>();
  for (const f of unused) byColumn.set(f.column!, [...(byColumn.get(f.column!) ?? []), f]);
  const additions: { text: string; note: string }[] = [];
  for (const [column, list] of byColumn) {
    const positive = list.filter(f => !f.negated);
    const negative = list.filter(f => f.negated);
    if (positive.length > 1) additions.push({ text: `${column} in (${positive.map(f => quote(f.value!)).join(', ')})`, note: `Added the filter ${column} in (${positive.map(f => f.value).join(', ')}), because your request names those values.` });
    else if (positive.length === 1) additions.push({ text: `${column} == ${quote(positive[0].value!)}`, note: `Added the filter ${column} == ${positive[0].value}, because your request names “${positive[0].value}”.` });
    for (const f of negative) additions.push({ text: `${column} != ${quote(f.value!)}`, note: `Added the filter ${column} != ${f.value}, because your request says not “${f.value}”.` });
  }
  if (additions.length) {
    const add = additions.map(a => a.text).join(' and ');
    const filter = work.find(s => s.type === 'FILTER');
    if (filter) {
      const existing = filter.config.condition ?? '';
      let tokens: string[] = [];
      try { tokens = tokenize(existing); } catch { /* left as text */ }
      filter.config.condition = existing.trim() ? `${hasOr(tokens) ? `(${existing})` : existing} and ${add}` : add;
    } else {
      const at = work.findIndex(s => s.type === 'READ_CSV' || s.type === 'READ_FILE' || s.type === 'INPUT') + 1;
      work.splice(at, 0, mkStep('FILTER', { condition: add }, 'Filter records'));
    }
    notes.push(...additions.map(a => a.note));
  }

  for (const f of findings.filter(x => x.kind === 'mixed_logic')) {
    editFilter(f.stepId, c => bracketOrRun(c), 'Put brackets round the or-terms on one column, so “and” no longer binds to just the last one.');
  }

  if (findings.some(x => x.kind === 'no_sort')) {
    const column = namedColumn(request, input.columns);
    const desc = DESC.test(request), asc = ASC.test(request);
    if (column && desc !== asc) {
      const op = `sort by ${column}${desc ? ' desc' : ''}`;
      const limitAt = work.findIndex(s => s.type === 'TRANSFORM' && /^\s*(limit|top|first)\b/i.test(s.config.operation ?? ''));
      const at = limitAt >= 0 ? limitAt : work.findIndex(s => s.type === 'OUTPUT');
      work.splice(at >= 0 ? at : work.length, 0, mkStep('TRANSFORM', { operation: op }, 'Transform data'));
      notes.push(`Added “${op}”, because your request asks for the ${desc ? 'highest' : 'lowest'} by ${column}.`);
    }
  }

  return notes.length ? { steps: work, notes } : null;
}
