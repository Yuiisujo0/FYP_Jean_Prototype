/**
 * Running an approved workflow again on a newer file, and saying what changed since the approval.
 *
 * An approval keeps a small snapshot of the result it approved: its rows, and the source rows that could not be checked
 * (flagged) with the reason. When the same steps later run on another file (next month's stock count, say), the new
 * result is compared with that snapshot row by row, matched on a key column (an item code, a name: a column whose values
 * are all filled in and all different, in both results). Each key ends up in one of a few plain stories:
 *
 * - joined:    not in the approved list, in this one ("now under 5")
 * - left:      in the approved list, not in this one
 * - changed:   in both lists, with different values
 * - unchecked: newly flagged: it could be checked before (or was not there), now it cannot
 * - checked:   was flagged, now checked and not in the list
 *
 * Values are compared in the columns both rows have. Nothing here is sent anywhere; the snapshot stays with the workflow
 * in this browser, like the rest of it. Pure functions, tested in tests/compare-runs.test.ts.
 */
import type { ChangeKind, RowChange, RunResult, RunSnapshot, SinceRecord, Step } from '../types';
import { norm } from './tables.ts';

type Row = Record<string, string>;

/** Larger results are approved without a snapshot (it is kept in the browser's small storage); they cannot be compared. */
export const SNAPSHOT_MAX_ROWS = 2000;

/** The source rows a run flagged, as they were read, with the reason. */
export function flaggedRows(result: RunResult): { row: Row; reason: string }[] {
  const input = result.input?.rows ?? [];
  return (result.register?.rows ?? [])
    .filter(r => r.status === 'flagged' && input[r.row - 1])
    .map(r => ({ row: input[r.row - 1], reason: shortReason(r.reason ?? '') }));
}

/** "Qty On Hand is blank, so the row could not be checked against …" → "Qty On Hand is blank". */
const shortReason = (reason: string) => reason.split(/, so /)[0].trim();

/** What an approval keeps of the result, or null when the result is too big to keep. `source`: the file the steps read. */
export function snapshotOf(result: RunResult, source: string | null = null): RunSnapshot | null {
  const flagged = flaggedRows(result);
  if (result.rows.length + flagged.length > SNAPSHOT_MAX_ROWS) return null;
  return {
    source: source ?? result.input?.name ?? null,
    columns: result.columns,
    rows: result.rows,
    flagged,
  };
}

/** Reads a snapshot saved with an approval, or null if it is missing or damaged. */
export function readSnapshot(raw: unknown): RunSnapshot | null {
  const s = raw as Partial<RunSnapshot> | null;
  if (!s || typeof s !== 'object' || !Array.isArray(s.columns) || !Array.isArray(s.rows) || !Array.isArray(s.flagged)) return null;
  return { source: typeof s.source === 'string' ? s.source : null, columns: s.columns, rows: s.rows, flagged: s.flagged };
}

/* ---------------- the same method on another file ---------------- */

/** The steps without the file they read: the same method run on another file has the same key. */
export const methodKey = (steps: Pick<Step, 'type' | 'config'>[]) =>
  JSON.stringify(steps.map(s => [
    s.type,
    Object.entries(s.config ?? {}).filter(([k]) => !(s.type === 'READ_CSV' && k === 'file')).sort(([a], [b]) => (a < b ? -1 : 1)),
  ]));

/** The one file a workflow reads, or null when it reads none or more than one. */
export function sourceOf(steps: Pick<Step, 'type' | 'config'>[]): string | null {
  const files = steps.filter(s => s.type === 'READ_CSV').map(s => s.config?.file ?? '');
  return files.length === 1 && files[0] ? files[0] : null;
}

/** Other datasets laid out like the one a workflow reads: the same columns, in any order. */
export function lookAlikes(current: string, datasets: { name: string; columns: string[] }[]): string[] {
  const shape = (cols: string[]) => cols.map(norm).sort().join('|');
  const mine = datasets.find(d => d.name === current);
  if (!mine) return [];
  return datasets.filter(d => d.name !== current && shape(d.columns) === shape(mine.columns)).map(d => d.name);
}

/* ---------------- comparing ---------------- */

export type { ChangeKind, RowChange };

export interface RunChanges {
  /** The column rows are matched on. */
  key: string;
  changes: RowChange[];
  /** How many of each kind. */
  counts: Record<ChangeKind, number>;
  /** Rows in both lists with the same values. */
  unchanged: number;
}

const ID_LIKE = /(^|_)(id|code|no|num|number|ref|sku)$/;
const filled = (v: string | undefined) => (v ?? '').trim() !== '';

/** A column whose values are all filled in and all different, in every table given; one named like an id first. */
export function keyColumn(columns: string[], tables: Row[][]): string | null {
  const works = (c: string) => tables.every(rows => {
    const seen = new Set<string>();
    for (const r of rows) {
      const v = (r[c] ?? '').trim();
      if (!v || seen.has(v)) return false;
      seen.add(v);
    }
    return true;
  });
  const ok = columns.filter(works);
  return ok.find(c => ID_LIKE.test(norm(c))) ?? ok[0] ?? null;
}

const isNumber = (v: string) => /^-?[\d,]*\.?\d+$/.test(v.trim());

function labelColumn(columns: string[], key: string, rows: Row[]): string | null {
  return columns.find(c => c !== key && rows.some(r => filled(r[c])) && rows.every(r => !filled(r[c]) || !isNumber(r[c]))) ?? null;
}

function diff(before: Row | undefined, after: Row | undefined, key: string) {
  if (!before || !after) return [];
  return Object.keys(after)
    .filter(c => c !== key && c in before && (before[c] ?? '').trim() !== (after[c] ?? '').trim())
    .slice(0, 3)
    .map(c => ({ column: c, before: before[c] ?? '', after: after[c] ?? '' }));
}

/**
 * What changed between the approved result and this one, or null when they cannot be matched row by row (no column
 * both results have is filled in and different in every row).
 */
export function compareRuns(before: RunSnapshot, after: RunResult): RunChanges | null {
  const nowFlagged = flaggedRows(after);
  const common = after.columns.filter(c => before.columns.includes(c));
  const flaggedTables = [before.flagged.map(f => f.row), nowFlagged.map(f => f.row)];
  const key = keyColumn(common, [before.rows, after.rows, ...flaggedTables.filter(t => t.length)]);
  if (!key) return null;

  const index = (rows: Row[]) => new Map(rows.map(r => [(r[key] ?? '').trim(), r]));
  const was = index(before.rows);
  const is = index(after.rows);
  const wasFlagged = new Map(before.flagged.map(f => [(f.row[key] ?? '').trim(), f]));
  const isFlagged = new Map(nowFlagged.map(f => [(f.row[key] ?? '').trim(), f]));
  // The new file as read, to show what became of a row that left the list.
  const source = index((after.input?.rows ?? []).filter(r => filled(r[key])));

  const label = labelColumn(after.input?.columns ?? after.columns, key, after.input?.rows ?? after.rows);
  const labelOf = (k: string) => (label ? (is.get(k) ?? source.get(k) ?? was.get(k) ?? wasFlagged.get(k)?.row)?.[label] ?? '' : '').trim();

  const changes: RowChange[] = [];
  let unchanged = 0;
  const keys = new Set([...was.keys(), ...is.keys(), ...wasFlagged.keys(), ...isFlagged.keys()]);
  for (const k of keys) {
    const old = was.get(k) ?? wasFlagged.get(k)?.row;
    const now = is.get(k) ?? isFlagged.get(k)?.row ?? source.get(k);
    const entry = (kind: ChangeKind, reason?: string): RowChange =>
      ({ kind, key: k, label: labelOf(k), cells: diff(old, now, key), ...(reason ? { reason } : {}) });

    if (is.has(k)) {
      if (!was.has(k)) changes.push(entry('joined'));
      else if (diff(old, now, key).length) changes.push(entry('changed'));
      else unchanged++;
    } else if (isFlagged.has(k)) {
      if (!wasFlagged.has(k)) changes.push(entry('unchecked', isFlagged.get(k)!.reason));
    } else if (was.has(k)) {
      changes.push(entry('left'));
    } else if (wasFlagged.has(k)) {
      changes.push(entry('checked'));
    }
  }

  const order: ChangeKind[] = ['unchecked', 'joined', 'left', 'changed', 'checked'];
  changes.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.key.localeCompare(b.key, undefined, { numeric: true }));
  const counts = Object.fromEntries(order.map(k => [k, changes.filter(c => c.kind === k).length])) as Record<ChangeKind, number>;
  return { key, changes, counts, unchanged };
}

/** What an approval records of the comparison its approver saw. */
export const sinceRecord = (before: { approver: string; approvedAt: number; snapshot?: RunSnapshot }, changes: RunChanges): SinceRecord => ({
  approver: before.approver, approvedAt: before.approvedAt, from: before.snapshot?.source ?? null,
  key: changes.key, changes: changes.changes, unchanged: changes.unchanged,
});

/** Reads a comparison saved with an approval, or null if it is missing or damaged. */
export function readSince(raw: unknown): SinceRecord | null {
  const s = raw as Partial<SinceRecord> | null;
  if (!s || typeof s !== 'object' || typeof s.approvedAt !== 'number' || typeof s.key !== 'string' || !Array.isArray(s.changes)) return null;
  return {
    approver: typeof s.approver === 'string' ? s.approver : '', approvedAt: s.approvedAt, from: typeof s.from === 'string' ? s.from : null,
    key: s.key, changes: s.changes, unchanged: typeof s.unchanged === 'number' ? s.unchanged : 0,
  };
}
