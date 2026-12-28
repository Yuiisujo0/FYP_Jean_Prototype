// Joining two lists must account for the rows of both. A student with a mark who is not on the class list may not vanish.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import { observeRun } from '../src/lib/observe.ts';
import type { Step } from '../src/types.ts';

const table = (columns: string[], ...rows: string[][]): Table => ({ columns, rows: rows.map(r => Object.fromEntries(columns.map((c, i) => [c, r[i]]))) });
const CLASS = table(['Matric', 'Group'], ['A101', 'G1'], ['A102', 'G1'], ['A103', 'G2']);
const step = (type: string, config: Record<string, string>, i: number): Step => ({ id: `s${i}`, type, name: type, description: '', config });
const run = (marks: Table, ...ops: Step[]) => {
  const tables = [CLASS, marks];
  const ctx: RunContext = {
    listDatasets: async () => [{ id: 0, name: 'class_list', filename: 'c.csv' }, { id: 1, name: 'marks', filename: 'm.csv' }],
    loadDataset: async id => tables[id], fetchJson: async () => [],
  };
  const steps = [step('READ_CSV', { file: 'class_list' }, 0), ...ops, step('OUTPUT', { format: 'table' }, 9)];
  return runFlow(steps, ctx, () => {}).then(result => ({ result, steps }));
};
const JOIN = step('TRANSFORM', { operation: 'join marks on matric' }, 5);
const unused = (r: Awaited<ReturnType<typeof run>>) => r.result.exceptions.filter(e => e.kind === 'join_unused');

test('rows found only in the second list are reported, with where they are and what they hold', async () => {
  const r = await run(table(['Matric', 'Mark'], ['a101', '70'], ['Z999', '55'], ['A102', '61'], ['A103', '40'], ['', '88']), JOIN);
  assert.equal(r.result.rows.length, 3);
  const [e, ...more] = unused(r);
  assert.equal(more.length, 0);
  assert.equal(e.severity, 'warning');
  assert.deepEqual(e.rows, [], 'they are not rows of the first list');
  assert.deepEqual(e.other, { dataset: 'marks', rows: [2, 5], values: ['Z999', ''] });
  assert.match(e.message, /^2 rows of “marks” have no match in “class_list”, so they are not in the result\.$/);
  assert.equal(r.result.register!.balanced, true);
});

test('what they hold is never in the words sent to the AI', async () => {
  const r = await run(table(['Matric', 'Mark'], ['A101', '70'], ['Z999', '55']), JOIN);
  assert.equal(unused(r).length, 1);
  assert.doesNotMatch(observeRun(r.steps, { result: r.result }, 'Add the marks to the class list').text, /Z999|55/);
});

test('nothing is said when every row of the second list is used', async () => {
  assert.deepEqual(unused(await run(table(['Matric', 'Mark'], ['A101', '70'], ['A102', '61']), JOIN)), []);
});

test('a row whose match was left out by an earlier step is not called missing', async () => {
  const marks = table(['Matric', 'Mark'], ['A101', '70'], ['A103', '40'], ['Z999', '55']);
  const [e] = unused(await run(marks, step('FILTER', { condition: 'Group == G1' }, 1), JOIN));
  assert.deepEqual(e.other!.values, ['Z999']);
});
