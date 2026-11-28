// The checks and rule repairs added for accuracy on 2026-11-28: yes/no values, unrequested columns, sorting by the wrong
// column, plain-meaning rewrites of operations, and the false join on a word that only names the table being read.
// Self-contained (small tables written here), so it also runs in the public test set.
// Run with: node --test tests/accuracy-rules.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkByRunning } from '../src/lib/agent.ts';
import { runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import { groundingFindings } from '../src/lib/grounding.ts';
import { repairByRules, repairPhrasing } from '../src/lib/repair.ts';
import type { Step } from '../src/types.ts';

const loans: Table = {
  columns: ['loan_id', 'borrower', 'device', 'returned', 'fine_rm'],
  rows: [
    { loan_id: 'L1', borrower: 'Priya Tan', device: 'Scanner', returned: 'no', fine_rm: '6' },
    { loan_id: 'L2', borrower: 'Ivan Lau', device: 'Webcam', returned: 'yes', fine_rm: '0' },
    { loan_id: 'L3', borrower: 'Mei Ng', device: 'Tripod', returned: 'no', fine_rm: '12' },
    { loan_id: 'L4', borrower: 'Aisyah Jaban', device: 'Speaker', returned: 'yes', fine_rm: '3' },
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
const claims: Table = {
  columns: ['claim_id', 'employee', 'department', 'amount_rm'],
  rows: [{ claim_id: 'C1', employee: 'Ali', department: 'Sales', amount_rm: '40' }],
};
const tables: Record<string, Table> = { loans, employees, expense_claims: claims };
const names = Object.keys(tables);
const ctx: RunContext = {
  listDatasets: async () => names.map((n, id) => ({ id, name: n, filename: `${n}.csv`, origin: 'upload' as const })),
  loadDataset: async id => tables[names[id]],
  fetchJson: async () => { throw new Error('no network'); },
};
const datasets = names.map(n => ({ name: n, columns: tables[n].columns }));

const steps = (file: string, ...rest: [string, Record<string, string>][]): Step[] =>
  [['READ_CSV', { file, delimiter: ',' }] as [string, Record<string, string>], ...rest, ['OUTPUT', { format: 'table' }] as [string, Record<string, string>]]
    .map(([type, config], i) => ({ id: `s${i}`, type, name: type, description: '', config }));
const kinds = (request: string, s: Step[], table: Table) => groundingFindings(request, s, table, datasets).map(f => f.kind);

/** The agent loop with rules only (the model's turn keeps the plan), then a full run. */
async function withRules(request: string, s: Step[]) {
  const r = await checkByRunning(s, {
    test: async st => { try { return { result: await runFlow(st, ctx, () => {}, { dryRun: true }) }; } catch (e) { return { error: String(e) }; } },
    revise: async st => ({ nodes: st, valid: true, unchanged: true, issues: [] }),
    request, datasets,
  });
  return { steps: r.steps, rounds: r.rounds, out: await runFlow(r.steps, ctx, () => {}) };
}

test('a yes/no column compared with True or False is compared with the word the column uses', async () => {
  for (const condition of ['returned != True', "returned == 'False'", 'returned == 0']) {
    const r = await withRules('Which loans have not been returned yet?', steps('loans', ['FILTER', { condition }]));
    assert.deepEqual(r.out.rows.map(x => x.loan_id), ['L1', 'L3'], condition);
  }
  const f = groundingFindings('loans returned', steps('loans', ['FILTER', { condition: 'returned == True' }]), loans, datasets).find(x => x.kind === 'yes_no_value')!;
  assert.equal(f.other, 'yes');
  assert.ok(!f.text.includes('yes') && !f.text.includes(' no '), 'the message names no value of the column');
});

test('a yes/no column already compared with its own words raises nothing', () => {
  assert.deepEqual(kinds('Which loans have not been returned?', steps('loans', ['FILTER', { condition: 'returned == no' }]), loans), []);
});

test('a column choice nobody asked for is removed; one the request asks for stays', async () => {
  const extra = await withRules('Loans with a fine above 5', steps('loans', ['FILTER', { condition: 'fine_rm > 5' }], ['TRANSFORM', { operation: 'select borrower, fine_rm' }]));
  assert.deepEqual(extra.out.columns, loans.columns);
  for (const [request, operation] of [
    ['Show the borrower and device for loans with a fine', 'select columns borrower, device'],
    ['The 2 largest fines, with just the borrower and the fine', 'select columns borrower, fine_rm'],
    ['Borrower and device of the unreturned loans', 'select columns borrower, device'],
    ['Which borrowers paid a fine, and how much?', 'select columns borrower, fine_rm'],
  ]) {
    assert.ok(!kinds(request, steps('loans', ['TRANSFORM', { operation }]), loans).includes('extra_columns'), request);
  }
});

test('a select that feeds remove duplicates or a group is part of the answer, before or after it', () => {
  for (const ops of [['select columns city', 'remove duplicates'], ['remove duplicates by city', 'select city']]) {
    const s = steps('employees', ...ops.map(operation => ['TRANSFORM', { operation }] as [string, Record<string, string>]));
    assert.ok(!kinds('Which cities do staff live in? Each once', s, employees).includes('extra_columns'), ops.join(' / '));
  }
});

test('"the largest fines" sorted by a text column is sorted by the fine instead', async () => {
  const r = await withRules('The 2 largest fines', steps('loans', ['TRANSFORM', { operation: 'sort by borrower desc' }], ['TRANSFORM', { operation: 'limit 2' }]));
  assert.deepEqual(r.out.rows.map(x => x.fine_rm), ['12', '6']);
  const low = await withRules('The 2 smallest fines', steps('loans', ['TRANSFORM', { operation: 'sort by device' }], ['TRANSFORM', { operation: 'limit 2' }]));
  assert.deepEqual(low.out.rows.map(x => x.fine_rm), ['0', '3']);
});

test('a sort on the number column the request names raises nothing', () => {
  const s = steps('loans', ['TRANSFORM', { operation: 'sort by fine_rm desc' }], ['TRANSFORM', { operation: 'limit 2' }]);
  assert.ok(!kinds('The 2 largest fines', s, loans).includes('wrong_sort'));
});

test('operations in plain words the engine does not read are rewritten into ones it does', async () => {
  const cases: [string, string[]][] = [
    ['select distinct city', ['select columns city', 'remove duplicates']],
    ['sum salary', ['summarise: sum salary']],
    ['count, average salary', ['summarise: count, average salary']],
    ['count by department', ['group by department: count']],
    ['average salary per city', ['group by city: average salary']],
    ['order by salary desc', ['sort by salary desc']],
    ['top 2 by salary', ['sort by salary desc', 'limit 2']],
  ];
  for (const [op, want] of cases) {
    const r = repairPhrasing(steps('employees', ['TRANSFORM', { operation: op }]));
    assert.ok(r, op);
    assert.deepEqual(r.steps.filter(s => s.type === 'TRANSFORM').map(s => s.config.operation), want, op);
  }
  assert.equal(repairPhrasing(steps('employees', ['TRANSFORM', { operation: 'select columns name' }])), null);
  const r = await withRules('Which cities do staff live in? Each once', steps('employees', ['TRANSFORM', { operation: 'select distinct city' }]));
  assert.deepEqual(r.out.rows, [{ city: 'Miri' }, { city: 'Sibu' }]);
  assert.match(r.rounds[0].detail, /^Before running it: Rewrote/);
});

test('"employees" in a request about the employees table does not ask for another table\'s employee column', () => {
  const s = steps('employees', ['FILTER', { condition: 'department == Sales' }]);
  assert.ok(!kinds('Which employees work in Sales?', s, employees).includes('missing_join'));
  // A column only the other table has, named on its own, still asks for the join.
  assert.ok(kinds('Sales staff and their amount_rm', s, employees).includes('missing_join'));
});

test('the rules leave a right plan alone', async () => {
  const s = steps('loans', ['FILTER', { condition: 'returned == no and fine_rm > 5' }]);
  const r = await withRules('Loans not returned with a fine above 5', s);
  assert.equal(r.rounds.length, 1);
  assert.equal(r.rounds[0].outcome, 'clean');
  assert.equal(repairByRules('Loans not returned with a fine above 5', s, [], loans), null);
});
