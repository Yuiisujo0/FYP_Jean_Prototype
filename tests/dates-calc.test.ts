// Dates, "is blank" and calculated columns in the engine (src/lib/dates.ts, src/lib/calc.ts, src/lib/engine.ts).
// The rule being tested everywhere: a blank or unreadable cell is reported, never quietly dropped or filled with a guess.
// Run with: node --test tests/dates-calc.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileExpression } from '../src/lib/calc.ts';
import { readDate, readPeriod, readRelative, todayNumber } from '../src/lib/dates.ts';
import { describeCondition, runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import { explainStep } from '../src/lib/explain.ts';
import { parseCsv } from '../src/lib/tables.ts';
import type { Step } from '../src/types.ts';

const TODAY = '2026-12-12';
const day = (iso: string) => readDate(iso)!.day;
const stock = parseCsv(readFileSync(new URL('../src/data/demo/stock_count_dec.csv', import.meta.url), 'utf8'));

function ctxFor(tables: Record<string, Table>): RunContext {
  const names = Object.keys(tables);
  return {
    listDatasets: async () => names.map((name, i) => ({ id: i + 1, name, filename: `${name}.csv` })),
    loadDataset: async id => tables[names[id - 1]],
    fetchJson: async () => [],
    today: TODAY,
  };
}
const st = (id: string, type: string, config: Record<string, string>): Step => ({ id, type, name: id, description: '', config });
const flow = (...middle: Step[]) => [st('read', 'READ_CSV', { file: 'stock' }), ...middle, st('out', 'OUTPUT', { format: 'table' })];
const run = (steps: Step[], tables: Record<string, Table> = { stock }) => runFlow(steps, ctxFor(tables), () => {});

test('dates are read as company sheets write them, day first when both numbers could be the month', () => {
  assert.equal(readDate('2026-11-07')!.day, day('2026-11-07'));
  assert.equal(readDate('7/11/2026')!.day, day('2026-11-07'));
  assert.equal(readDate('7/11/2026')!.dayFirst, true);
  assert.equal(readDate('25/11/2026')!.dayFirst, false);          // only one reading possible
  assert.equal(readDate('11/25/2026')!.day, day('2026-11-25'));    // month first only when day first is impossible
  assert.equal(readDate('7 Nov 2026')!.day, day('2026-11-07'));
  assert.equal(readDate('7-Nov-2026')!.day, day('2026-11-07'));
  assert.equal(readDate('November 7, 2026')!.day, day('2026-11-07'));
  assert.equal(readDate('2026-11-07 14:30')!.day, day('2026-11-07'));
  for (const not of ['', '45', '2026', 'n/a', '31/04/2026', '29/02/2027', 'Kuching HQ']) assert.equal(readDate(not), null, not);
});

test('relative dates and periods are worked out from the run\'s today', () => {
  const t = todayNumber(TODAY);
  assert.equal(readRelative('today', t), t);
  assert.equal(readRelative('today - 30 days', t), day('2026-11-12'));
  assert.equal(readRelative('30 days ago', t), day('2026-11-12'));
  assert.equal(readRelative('today - 1 month', t), day('2026-11-12'));
  assert.equal(readRelative('yesterday', t), day('2026-12-11'));
  assert.deepEqual(readPeriod('last month', t), { from: day('2026-11-01'), to: day('2026-11-30'), label: 'November 2026' });
  assert.deepEqual(readPeriod('this year', t), { from: day('2026-01-01'), to: day('2026-12-31'), label: '2026' });
  assert.equal(readPeriod('Nov 2026', t)!.to, day('2026-11-30'));
  assert.equal(readPeriod('2026-02', t)!.to, day('2026-02-28'));
  assert.equal(readPeriod('soon', t), null);
});

test('is blank finds the items with no count, and is always decided', async () => {
  const r = await run(flow(st('f', 'FILTER', { condition: 'Qty On Hand is blank' })));
  assert.deepEqual(r.rows.map(x => x['Item Code']), ['CT-1009', 'CT-1019']);
  assert.equal(r.register!.flagged, 0);
  const filled = await run(flow(st('f', 'FILTER', { condition: 'Qty On Hand is not blank' })));
  assert.equal(filled.rows.length, 38);
  const both = await run(flow(st('f', 'FILTER', { condition: 'Qty On Hand < 5 or Qty On Hand is blank' })));
  assert.equal(both.rows.length, 9);
  assert.deepEqual(both.exceptions.filter(e => e.severity === 'critical'), []);
});

test('a date filter compares dates, and a blank date is reported, not dropped', async () => {
  const counted = await run(flow(st('f', 'FILTER', { condition: 'Last Counted < 2026-11-03' })));
  assert.ok(counted.rows.length > 0 && counted.rows.every(x => x['Last Counted'] < '2026-11-03'));
  const withBlank: Table = { columns: ['claim', 'date'], rows: [{ claim: 'A', date: '28/11/2026' }, { claim: 'B', date: '3/12/2026' }, { claim: 'C', date: '' }, { claim: 'D', date: 'soon' }] };
  const r = await run([st('read', 'READ_CSV', { file: 'claims' }), st('f', 'FILTER', { condition: 'date >= 1 Dec 2026' }), st('out', 'OUTPUT', {})], { claims: withBlank });
  assert.deepEqual(r.rows.map(x => x.claim), ['B']);                       // 3/12 is after 28/11, read as dates, not text
  assert.equal(r.register!.flagged, 2);
  const flagged = r.exceptions.filter(e => e.kind === 'undecided_rows').map(e => e.message).join(' ');
  assert.match(flagged, /is blank/);
  assert.match(flagged, /not a date/);
});

test('relative dates and during: claims of last month, and counts older than 35 days', async () => {
  const old = await run(flow(st('f', 'FILTER', { condition: 'Last Counted < today - 35 days' })));
  assert.ok(old.rows.length > 0 && old.rows.every(x => day(x['Last Counted']) < day('2026-11-07')));
  assert.equal(old.today, TODAY);
  const nov = await run(flow(st('f', 'FILTER', { condition: 'Last Counted during last month' })));
  assert.equal(nov.rows.length, 40);
  const dec = await run(flow(st('f', 'FILTER', { condition: 'Last Counted during this month' })));
  assert.equal(dec.rows.length, 0);
  const span = await run(flow(st('f', 'FILTER', { condition: 'Last Counted between 2026-11-01 and 2026-11-02' })));
  assert.ok(span.rows.every(x => ['2026-11-01', '2026-11-02'].includes(x['Last Counted'])));
});

test('sorting a date column sorts by date, with unreadable dates last', async () => {
  const t: Table = { columns: ['id', 'due'], rows: [{ id: 'a', due: '3/12/2026' }, { id: 'b', due: '' }, { id: 'c', due: '28/11/2026' }, { id: 'd', due: '1 Jan 2027' }] };
  const steps = (op: string) => [st('read', 'READ_CSV', { file: 't' }), st('s', 'TRANSFORM', { operation: op }), st('out', 'OUTPUT', {})];
  assert.deepEqual((await run(steps('sort by due'), { t })).rows.map(r => r.id), ['c', 'a', 'd', 'b']);
  const desc = await run(steps('sort by due desc'), { t });
  assert.deepEqual(desc.rows.map(r => r.id), ['d', 'a', 'c', 'b']);
  assert.match(desc.exceptions.find(e => e.kind === 'sort_values')!.message, /not by date/);
});

test('a calculated column: stock value, blank where the count is blank, and reported', async () => {
  const r = await run(flow(st('c', 'TRANSFORM', { operation: 'add column Stock Value = Qty On Hand * Unit Price (RM)' })));
  assert.equal(r.columns.at(-1), 'Stock Value');
  assert.equal(r.rows.find(x => x['Item Code'] === 'CT-1003')!['Stock Value'], '289');
  assert.equal(r.rows.find(x => x['Item Code'] === 'CT-1001')!['Stock Value'], '1012.5');
  assert.equal(r.rows.find(x => x['Item Code'] === 'CT-1009')!['Stock Value'], '');
  const note = r.exceptions.find(e => e.kind === 'calc_blank')!;
  assert.equal(note.severity, 'warning');
  assert.deepEqual(note.rows, [9, 19]);
  assert.match(note.message, /2 rows have a blank Qty On Hand, so Stock Value is left blank/);
  // A filter on the new column then flags those two rows instead of losing them.
  const big = await run(flow(st('c', 'TRANSFORM', { operation: 'add column Stock Value = Qty On Hand * Unit Price (RM)' }), st('f', 'FILTER', { condition: 'Stock Value > 5000' })));
  assert.equal(big.register!.flagged, 2);
});

test('calculations: brackets, division, days since, days between', () => {
  const t = todayNumber(TODAY);
  const cols = ['Qty On Hand', 'Reorder Level', 'Unit Price (RM)', 'Opened', 'Closed'];
  const row = { 'Qty On Hand': '4', 'Reorder Level': '10', 'Unit Price (RM)': '2.5', Opened: '2/12/2026', Closed: '2026-12-10' };
  assert.equal(compileExpression('(Reorder Level - Qty On Hand) * Unit Price (RM)', cols, t)(row).value, 15);
  assert.equal(compileExpression('Qty On Hand / Reorder Level * 100', cols, t)(row).value, 40);
  assert.equal(compileExpression('reorder_level - qty_on_hand', cols, t)(row).value, 6);
  assert.equal(compileExpression('days since Opened', cols, t)(row).value, 10);
  assert.equal(compileExpression('days between Opened and Closed', cols, t)(row).value, 8);
  assert.equal(compileExpression('Qty On Hand / 0', cols, t)(row).value, null);
  assert.throws(() => compileExpression('Qty On Hand * Price', cols, t), /no column “Price”/);
  assert.throws(() => compileExpression('Qty On Hand; drop table', cols, t), /Cannot read/);
});

test('a new column cannot take the name of one that exists', async () => {
  await assert.rejects(run(flow(st('c', 'TRANSFORM', { operation: 'add column Category = Qty On Hand * 2' }))), /already exists/);
});

test('date conditions and calculations read in plain words', () => {
  assert.equal(describeCondition('Last Counted < today - 30 days'), 'Last Counted is before today - 30 days');
  assert.equal(describeCondition('Claim Date during last month'), 'Claim Date falls in last month');
  assert.equal(describeCondition('Qty On Hand is blank'), 'Qty On Hand is blank');
  assert.equal(describeCondition('stock < 5'), 'stock is less than 5');
  assert.equal(explainStep(st('c', 'TRANSFORM', { operation: 'add column Stock Value = Qty On Hand * Unit Price (RM)' })),
    'Adds the column Stock Value, worked out as Qty On Hand * Unit Price (RM).');
  assert.equal(explainStep(st('c', 'TRANSFORM', { operation: 'add column Days Open = days since Opened' })),
    'Adds the column Days Open, worked out as the days since Opened.');
});

test('wrong_bound: "fewer than 5" written as <= 5 is found and fixed by rule, without the model', async () => {
  const { groundingFindings } = await import('../src/lib/grounding.ts');
  const { repairByRules } = await import('../src/lib/repair.ts');
  const request = 'Email the purchasing manager the items with fewer than 5 in stock';
  const draft = flow(st('f', 'FILTER', { condition: 'Qty On Hand <= 5' }));
  const r = await run(draft);
  const findings = groundingFindings(request, draft, r.input);
  assert.deepEqual(findings.map(f => f.kind), ['wrong_bound']);
  assert.match(findings[0].text, /“fewer than 5”/);
  const fixed = repairByRules(request, draft, findings, r.input)!;
  assert.equal(fixed.steps[1].config.condition, 'Qty On Hand < 5');
  // Quiet when the filter already agrees, when the request gives the number two kinds of limit, and for "no more than".
  assert.deepEqual(groundingFindings(request, flow(st('f', 'FILTER', { condition: 'Qty On Hand < 5' })), r.input), []);
  assert.deepEqual(groundingFindings('no more than 5 in stock', flow(st('f', 'FILTER', { condition: 'Qty On Hand <= 5' })), r.input), []);
  assert.deepEqual(groundingFindings('under 5 in stock and reorder level at least 5', flow(st('f', 'FILTER', { condition: 'Qty On Hand < 5 and Reorder Level > 5' })), r.input).filter(f => f.kind === 'wrong_bound'), []);
});

test('review: what "today" was and day-first dates are assumptions to confirm, said once each', async () => {
  const { assumptionsFor } = await import('../src/lib/review.ts');
  const t: Table = { columns: ['claim', 'date'], rows: [{ claim: 'A', date: '28/11/2026' }, { claim: 'B', date: '3/12/2026' }] };
  const steps = [st('read', 'READ_CSV', { file: 'claims' }), st('f', 'FILTER', { condition: 'date >= today - 30 days' }), st('s', 'TRANSFORM', { operation: 'sort by date' }), st('out', 'OUTPUT', {})];
  const r = await run(steps, { claims: t });
  const said = assumptionsFor(steps, r).map(a => a.text);
  assert.ok(said.includes('“Today” is 12 December 2026, the day this ran. Run it on another day and the answer can change.'));
  assert.ok(said.includes('Dates in date such as 3/12/2026 are read day first (3 December 2026).'));
  assert.equal(said.filter(x => /day first/.test(x)).length, 1);
  // A plain number filter adds neither.
  const plain = flow(st('f', 'FILTER', { condition: 'Qty On Hand < 5' }));
  assert.ok(!assumptionsFor(plain, await run(plain)).some(a => /Today|day first/.test(a.text)));
});
