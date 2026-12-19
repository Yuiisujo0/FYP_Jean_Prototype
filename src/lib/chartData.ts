/**
 * A grouped answer as bars you can trust: one bar per group, and behind each bar the source rows it was worked out from
 * (the result's lineage) and the rows of that group that could not be checked (flagged), so a bar never hides them.
 *
 * Only a grouped result gets a chart (a count or a total per status, per supplier): there a bar stands for many rows and
 * a person wants to see which. A plain list of rows is better read as the table it already is.
 * A group whose every row was flagged has no row in the result; it still gets a bar, at nothing, with its flagged rows,
 * because that is exactly the group a person would otherwise never know about.
 * Pure functions, tested in tests/chart-data.test.ts.
 */
import type { RunResult } from '../types';

export const MAX_BARS = 12;

export interface Bar {
  /** The group, as the result shows it ("pending"); "(blank)" for a group with no value. */
  name: string;
  value: number;
  /** The value as the result writes it. */
  shown: string;
  /** The source rows (1-based) the bar was worked out from. */
  rows: number[];
  /** Rows of this group that could not be checked, with why. */
  flagged: { row: number; reason: string }[];
}

export interface ChartData {
  /** The column that names the groups. */
  label: string;
  /** The column the bars measure. */
  measure: string;
  bars: Bar[];
  /** Groups not drawn (past MAX_BARS); they are in the table. */
  more: number;
  /** The largest value drawn, for the scale. */
  max: number;
}

const BLANK = '(blank)';
const asNumber = (v: string | undefined) => {
  const t = (v ?? '').trim().replace(/,/g, '');
  return t !== '' && /^-?\d*\.?\d+(e[+-]?\d+)?$/i.test(t) ? Number(t) : null;
};

/** The bars for a grouped result, or null when the result is not a count or total per group. */
export function chartOf(result: RunResult): ChartData | null {
  const { rows, columns, lineage } = result;
  if (rows.length < 1 || !lineage.some(l => l.length > 1)) return null;
  const isNumeric = (c: string) => rows.every(r => asNumber(r[c]) !== null);
  const label = columns.find(c => !isNumeric(c) && new Set(rows.map(r => (r[c] ?? '').trim())).size === rows.length);
  const measure = columns.find(c => c !== label && isNumeric(c));
  if (!label || !measure) return null;

  const bars: Bar[] = rows.map((r, i) => ({
    name: (r[label] ?? '').trim() || BLANK, value: asNumber(r[measure]) ?? 0, shown: r[measure] ?? '', rows: lineage[i] ?? [], flagged: [],
  }));

  // Flagged rows, by the group they would have been in (when the group column is in the data as read).
  const input = result.input;
  if (input?.columns.includes(label)) {
    const byName = new Map(bars.map(b => [b.name, b]));
    for (const rec of result.register?.rows ?? []) {
      if (rec.status !== 'flagged') continue;
      const name = (input.rows[rec.row - 1]?.[label] ?? '').trim() || BLANK;
      let bar = byName.get(name);
      if (!bar) {
        bar = { name, value: 0, shown: '0', rows: [], flagged: [] };
        byName.set(name, bar);
        bars.push(bar);
      }
      bar.flagged.push({ row: rec.row, reason: (rec.reason ?? '').split(/, so /)[0].trim() });
    }
  }

  const drawn = bars.slice(0, MAX_BARS);
  // A group with only flagged rows comes last but is never cut: it is the one that matters.
  for (const b of bars.slice(MAX_BARS)) if (!b.rows.length && b.flagged.length) drawn.push(b);
  // One bar is not a chart: the table says it better.
  if (drawn.length < 2) return null;
  return { label, measure, bars: drawn, more: bars.length - drawn.length, max: Math.max(0, ...drawn.map(b => b.value)) };
}
