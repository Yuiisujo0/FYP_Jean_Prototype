// The second round of accuracy checks and rules (2026-11-29): an unasked-for count, the wrong kind of total, the columns
// asked for with "just" / "only", a filter that is only a column name, several operations packed into one step, SQL in a
// filter, a second read step, and the engine reading `not returned` and a bare yes/no column.
// Self-contained (small tables written here), so it also runs in the public test set.
// Run with: node --test tests/accuracy-rules-2.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkByRunning } from '../src/lib/agent.ts';
import { runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import { groundingFindings } from '../src/lib/grounding.ts';
import type { Step } from '../src/types.ts';

const loans: Table = {
  columns: ['loan_id', 'borrower', 'device', 'returned', 'fine_rm'],
  rows: [
    { loan_id: 'L1', borrower: 'Priya Tan', device: 'Scanner', returned: 'no', fine_rm: '6' },
    { loan_id: 'L2', borrower: 'Ivan Lau', device: 'Webcam', returned: 'yes', fine_rm: '0' },
    { loan_id: 'L3', borrower: 'Mei Ng', device: 'Tripod', returned: 'no', fine_rm: '12' },
  ],
};
const employees: Table = {
  columns: ['emp_id', 'name', 'department', 'salary', 'city'],
  rows: [
    { emp_id: 'E1', name: 'Ali', department: 'Sales', salary: '4200', city: 'Miri' },
    { emp_id: 'E2', name: 'Bee', department: 'Finance', salary: '5100', city: 'Sibu' },
    { emp_id: 'E3', name: 'Chong', department: 'Sales', salary: '3900', city: 'Miri' },
  ],
};
const results: Table = {
  columns: ['trainee_id', 'name', 'course', 'score'],
  rows: [{ trainee_id: 'S1', name: 'Ali', course: 'TR1', score: '80' }, { trainee_id: 'S2', name: 'Bee', course: 'TR2', score: '40' }],
};
const courses: Table = { columns: ['course', 'title'], rows: [{ course: 'TR1', title: 'Basics' }, { course: 'TR2', title: 'Safety' }] };
const tables: Record<string, Table> = { loans, employees, training_results: results, courses };
const names = Object.keys(tables);
const ctx: RunContext = {
  listDatasets: async () => names.map((n, id) => ({ id, name: n, filename: `${n}.csv`, origin: 'upload' as const })),
  loadDataset: async id => tables[names[id]],
  fetchJson: async () => { throw new Error('no network'); },
};
const datasets = names.map(n => ({ name: n, columns: tables[n].columns }));

type Spec = [string, Record<string, string>];
const plan = (...list: Spec[]): Step[] => list.map(([type, config], i) => ({ id: `s${i}`, type, name: type, description: '', config }));
const read = (file: string): Spec => ['READ_CSV', { file, delimiter: ',' }];
const t = (operation: string): Spec => ['TRANSFORM', { operation }];
const OUT: Spec = ['OUTPUT', { format: 'table' }];
const kinds = (request: string, s: Step[], table: Table) => groundingFindings(request, s, table, datasets).map(f => f.kind);

async function withRules(request: string, s: Step[]) {
  const r = await checkByRunning(s, {
    test: async st => { try { return { result: await runFlow(st, ctx, () => {}, { dryRun: true }) }; } catch (e) { return { error: String(e) }; } },
    revise: async st => ({ nodes: st, valid: true, unchanged: true, issues: [] }),
    request, datasets,
  });
  return { steps: r.steps, ops: r.steps.map(x => x.config.operation ?? x.config.condition ?? x.config.file ?? x.config.format ?? ''), out: await runFlow(r.steps, ctx, () => {}) };
}

test('the engine reads `not returned` and a bare yes/no column', async () => {
  const no = await runFlow(plan(read('loans'), ['FILTER', { condition: 'not returned' }], OUT), ctx, () => {});
  assert.deepEqual(no.rows.map(r => r.loan_id), ['L1', 'L3']);
  const yes = await runFlow(plan(read('loans'), ['FILTER', { condition: 'returned and fine_rm >= 0' }], OUT), ctx, () => {});
  assert.deepEqual(yes.rows.map(r => r.loan_id), ['L2']);
  const not = await runFlow(plan(read('loans'), ['FILTER', { condition: 'not (device == Scanner or device == Webcam)' }], OUT), ctx, () => {});
  assert.deepEqual(not.rows.map(r => r.loan_id), ['L3']);
});

test('a count nobody asked for is taken out, and a sort by it follows what is left', async () => {
  const s = plan(read('employees'), t('group by department: count, sum salary'), t('sort by count desc'), OUT);
  assert.ok(kinds('Total salary in each department, highest first', s, employees).includes('extra_count'));
  const r = await withRules('Total salary in each department, highest first', s);
  assert.deepEqual(r.ops.slice(1, 3), ['group by department: sum salary', 'sort by sum_salary desc']);
  // Asked for: left alone.
  assert.ok(!kinds('How many staff and what average salary in each city?', plan(read('employees'), t('group by city: count, average salary'), OUT), employees).includes('extra_count'));
});

test('an average asked for but a sum written, and the other way round', async () => {
  const r = await withRules('What is the average salary per department?', plan(read('employees'), t('group by department: sum salary'), OUT));
  assert.equal(r.ops[1], 'group by department: average salary');
  const r2 = await withRules('Total salary per city', plan(read('employees'), t('group by city: average salary'), OUT));
  assert.equal(r2.ops[1], 'group by city: sum salary');
  // Both asked for: no finding.
  assert.ok(!kinds('The total and the average salary', plan(read('employees'), t('summarise: sum salary'), OUT), employees).includes('wrong_aggregate'));
});

test('"with just their name and department" keeps only those columns', async () => {
  const r = await withRules('Everyone outside Sales, with just their name and department', plan(read('employees'), ['FILTER', { condition: 'department != Sales' }], OUT));
  assert.deepEqual(r.out.columns, ['name', 'department']);
  // A select of other columns is corrected.
  const r2 = await withRules('Loans with a fine, only the borrower and the fine', plan(read('loans'), ['FILTER', { condition: 'fine_rm > 0' }], t('select columns loan_id, fine_rm'), OUT));
  assert.deepEqual(r2.out.columns, ['borrower', 'fine_rm']);
  // "only" before words that are not column names is not a column list.
  assert.ok(!kinds('Show only the loans that are not returned', plan(read('loans'), ['FILTER', { condition: 'returned == no' }], OUT), loans).includes('missing_select'));
});

test('a filter that is only a non-yes/no column name is removed', async () => {
  const s = plan(read('employees'), ['FILTER', { condition: 'city' }], t('group by city: count'), OUT);
  assert.ok(kinds('How many staff work in each city?', s, employees).includes('bare_column'));
  const r = await withRules('How many staff work in each city?', s);
  assert.deepEqual(r.out.rows, [{ city: 'Miri', count: '2' }, { city: 'Sibu', count: '1' }]);
});

test('operations packed into one step become one step each', async () => {
  const r = await withRules('The 2 highest paid employees', plan(read('employees'), t('sort by salary desc | limit 2'), OUT));
  assert.deepEqual(r.ops.slice(1, 3), ['sort by salary desc', 'limit 2']);
  assert.deepEqual(r.out.rows.map(x => x.name), ['Bee', 'Ali']);
});

test('SQL inside a filter becomes sort and limit', async () => {
  const r = await withRules('The 2 lowest paid employees', plan(read('employees'), ['FILTER', { condition: 'salary >= (SELECT MIN(salary) FROM employees LIMIT 2)' }], t('limit 2'), OUT));
  assert.deepEqual(r.ops.slice(1), ['sort by salary', 'limit 2', 'table']);
  assert.deepEqual(r.out.rows.map(x => x.name), ['Chong', 'Ali']);
});

test('a second read step: a join when later steps need the first table, left alone otherwise', async () => {
  const r = await withRules('Add the course title to every trainee', plan(read('training_results'), read('courses'), ['FILTER', { condition: 'trainee_id == trainee_id' }], t('select columns trainee_id, name, title'), OUT));
  // The join brings the title in; the select is then dropped by the older rule, as the request names no columns.
  assert.deepEqual(r.out.rows.map(x => [x.trainee_id, x.title]), [['S1', 'Basics'], ['S2', 'Safety']]);
  // Read A, read B, join A: the later read wins when it runs, so the plan already works and is not touched.
  const kept = await withRules('Every trainee with the course title', plan(read('courses'), read('training_results'), t('join courses on course'), OUT));
  assert.deepEqual(kept.ops.slice(0, 3), ['courses', 'training_results', 'join courses on course']);
});

test('a lookup table read and the main table joined to it are swapped', async () => {
  const r = await withRules('Every trainee with the course title', plan(read('courses'), t('join training_results on course'), OUT));
  assert.deepEqual(r.ops.slice(0, 2), ['training_results', 'join courses on course']);
  assert.equal(r.out.rows.length, 2);
});

test('steps packed with a semicolon are split too', async () => {
  const r = await withRules('The 2 longest serving staff', plan(read('employees'), t('sort by salary desc ; limit 2'), OUT));
  assert.deepEqual(r.ops.slice(1, 3), ['sort by salary desc', 'limit 2']);
});

test('a value the request asks for is not left out when the request says nothing about leaving it out', async () => {
  const r = await withRules('Miri employees in Sales', plan(read('employees'), ['FILTER', { condition: 'department == Sales and city != Miri' }], OUT));
  assert.deepEqual(r.out.rows.map(x => x.emp_id), ['E1', 'E3']);
  // "leaving out" is a way of saying not: the filter stays.
  assert.ok(!kinds('Staff, leaving out the Miri ones', plan(read('employees'), ['FILTER', { condition: 'city != Miri' }], OUT), employees).includes('added_not'));
});

test('"without the X and Y columns" drops them', async () => {
  const r = await withRules('Loans without the borrower and fine columns', plan(read('loans'), t('select columns loan_id, device'), OUT));
  assert.deepEqual(r.out.columns, ['loan_id', 'device', 'returned']);
  const r2 = await withRules('Remove the loan id column', plan(read('loans'), OUT));
  assert.deepEqual(r2.out.columns, ['borrower', 'device', 'returned', 'fine_rm']);
});

test('"the 2 highest" with the limit before the sort: the sort goes first', async () => {
  const r = await withRules('The 2 highest salaries', plan(read('employees'), t('limit 2'), t('sort by salary desc'), OUT));
  assert.deepEqual(r.ops.slice(1, 3), ['sort by salary desc', 'limit 2']);
  assert.deepEqual(r.out.rows.map(x => x.salary), ['5100', '4200']);
  // No ranking in the request ("the first 2, sorted by salary"): the order is what was asked.
  assert.ok(!kinds('The first 2 rows, sorted by salary', plan(read('employees'), t('limit 2'), t('sort by salary desc'), OUT), employees).includes('limit_before_sort'));
});

test('"select columns asset, distinct" (how a model held to the strict schema writes select distinct) keeps each value once', async () => {
  for (const op of ['select columns city, distinct', 'select columns city, remove_duplicates']) {
    const r = await withRules('Which cities do staff live in? Each once', plan(read('employees'), t(op), OUT));
    assert.deepEqual(r.out.rows, [{ city: 'Miri' }, { city: 'Sibu' }], op);
  }
});

test('READ_FILE of an uploaded dataset reads it as a table', async () => {
  const r = await withRules('Staff in Sibu', plan(['READ_FILE', { file: 'employees' }], ['FILTER', { condition: 'city == Sibu' }], OUT));
  assert.deepEqual(r.out.rows.map(x => x.emp_id), ['E2']);
});

test('the strict schema holds TRANSFORM to the engine operations and the uploaded names', async () => {
  const { transformPattern, strictSchema } = await import('../src/pipeline/strictSchema.ts');
  const re = new RegExp(transformPattern([{ name: 'stock', columns: ['item', 'Qty On Hand', 'stock'] }]));
  for (const ok of ['sort by stock desc', 'limit 3', 'group by item: count, sum stock', 'select columns item, Qty On Hand', 'sort by sum_stock desc', 'rename stock to on_hand']) assert.ok(re.test(ok), ok);
  for (const bad of ['sort by stock asc | limit 3', 'sort by stock asc limit 3', 'select distinct item', 'top 3 by stock']) assert.ok(!re.test(bad), bad);
  const { contract } = await import('../src/pipeline/contract.ts');
  const s = strictSchema(contract.schema, [{ name: 'stock', columns: ['item'] }]) as { properties: { steps: { items: { anyOf: { properties: Record<string, { pattern?: string; enum?: string[] }> }[] } } } };
  const variants = s.properties.steps.items.anyOf;
  assert.ok(variants.find(v => v.properties.type.enum?.[0] === 'TRANSFORM')!.properties.operation.pattern);
  assert.ok(!variants.find(v => v.properties.type.enum?.[0] === 'FILTER')!.properties.condition.pattern);
  assert.ok(!(contract.schema as { properties: { steps: { items: { anyOf: { properties: Record<string, { pattern?: string }> }[] } } } }).properties.steps.items.anyOf.some(v => Object.values(v.properties).some(p => p.pattern)), 'the shared schema is not changed');
});
