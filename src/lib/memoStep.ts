/**
 * The "Fill in a memo" step. Its settings are the name of a Word template and, for each blank of that template, what goes in:
 * plain words (the same on every memo), a column in braces ("{matric_no}": each row's own value), or {today}.
 *
 * With a list there is one memo for each row; without one there is a single memo. The values are put together here, in the
 * browser, and a blank that has nothing to put in it is reported, never filled with a guess.
 */
import { malayDate, asWritten } from './memo.ts';
import type { MemoField, Template } from './docxTemplate.ts';
import { fillTemplate, placeholders, templateColumns, unknownPlaceholders } from './mailMerge.ts';
import { todayNumber } from './dates.ts';
import type { PlannedMemo } from '../types';

export type MemoShape = Pick<Template, 'subject' | 'fields'>;
type Row = Record<string, string>;

const TODAY = /\{\{?\s*today\s*\}?\}/gi;
export const nameOf = (f: Pick<MemoField, 'english' | 'label'>) => f.english || f.label;
export const textFor = (config: Record<string, string>, id: string) => (config[id] ?? '').trim();
/** True when the blank takes each row's own value. */
export const perRow = (text: string) => placeholders(text.replace(TODAY, '')).length > 0;

export interface MemoPlan {
  memos: PlannedMemo[];
  /** Blanks with nothing to put in them on any memo. */
  emptyEverywhere: MemoField[];
  /** Blanks that take a column, on the rows where that column is blank. */
  emptyOnRows: { field: MemoField; columns: string[]; rows: number[] }[];
}

/** `list` is null when the workflow reads no data: then there is one memo. Throws when a blank names a column that is not there. */
export function planMemos(template: MemoShape, config: Record<string, string>, list: { columns: string[]; rows: Row[] } | null, ids: number[][], today: string): MemoPlan {
  const columns = list?.columns ?? [];
  const day = malayDate(todayNumber(today));
  const blanks = template.fields.map(field => ({ field, text: textFor(config, field.id).replace(TODAY, day) }));

  const unknown = [...new Set(blanks.flatMap(b => unknownPlaceholders(b.text, columns)))];
  if (unknown.length) {
    const names = unknown.map(n => `{${n}}`).join(', ');
    throw new Error(list
      ? `The memo uses ${names}, but ${unknown.length === 1 ? 'that is not a column' : 'those are not columns'}. Available columns: ${columns.join(', ')}.`
      : `The memo uses ${names}, but this workflow reads no list. Type the words themselves.`);
  }

  const emptyOnRows = new Map<string, MemoPlan['emptyOnRows'][number]>();
  const one = (row: Row, rows: number[], n: number): PlannedMemo => {
    const values: Record<string, string> = {};
    for (const { field, text } of blanks) {
      const used = templateColumns(text, columns);
      if (used.some(c => !(row[c] ?? '').trim())) {
        if (field.optional) continue;
        const e = emptyOnRows.get(field.id) ?? { field, columns: used, rows: [] };
        e.rows.push(...rows);
        emptyOnRows.set(field.id, e);
        continue;
      }
      const value = fillTemplate(text, row, columns);
      if (value) values[field.id] = field.kind === 'tick' ? value : asWritten(value, field, today);
    }
    // Who or what the memo is about: the student, or else the first blank that differs from row to row.
    const own = blanks.find(b => perRow(b.text) && values[b.field.id]);
    const title = values.student || (own && values[own.field.id]) || (list ? `Row ${rows[0] ?? n + 1}` : template.subject);
    return { title, rows, values };
  };
  return {
    memos: list ? list.rows.map((row, i) => one(row, ids[i] ?? [], i)) : [one({}, [], 0)],
    emptyEverywhere: blanks.filter(b => !b.text && !b.field.optional).map(b => b.field),
    emptyOnRows: [...emptyOnRows.values()],
  };
}

/** A single memo as a table, so its details are in the review, the fingerprint and the report like any other result. */
export const memoTable = (template: MemoShape, memo: PlannedMemo) => ({
  columns: ['Blank', 'Filled in with'],
  rows: template.fields.filter(f => f.kind !== 'tick').map(f => ({ Blank: nameOf(f), 'Filled in with': memo.values[f.id] ?? '' })),
});
