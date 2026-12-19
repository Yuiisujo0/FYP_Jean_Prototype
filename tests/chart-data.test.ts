// Bars for a grouped answer, with the rows behind each bar and the rows that could not be checked: src/lib/chartData.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chartOf, MAX_BARS } from '../src/lib/chartData.ts';
import { runDemo } from '../src/lib/demoRun.ts';
import type { Step } from '../src/types.ts';

const csv = {
  sales_orders: readFileSync(new URL('../src/data/samples/sales_orders.csv', import.meta.url), 'utf8'),
  stock_count: readFileSync(new URL('../src/data/demo/stock_count_dec.csv', import.meta.url), 'utf8'),
};
const step = (id: string, type: string, config: Record<string, string>): Step => ({ id, type, name: id, description: '', config });
const read = (file: string) => step('read', 'READ_CSV', { file, delimiter: ',' });
const out = step('out', 'OUTPUT', { format: 'table' });

test('orders by status: a bar per status, each with its own orders', async () => {
  const result = await runDemo([read('sales_orders'), step('group', 'TRANSFORM', { operation: 'group by status: count, sum quantity' }), out], csv);
  const chart = chartOf(result)!;
  assert.equal(chart.label, 'status');
  assert.equal(chart.measure, 'count', 'the first number column');
  assert.equal(chart.bars.reduce((n, b) => n + b.value, 0), 32);
  assert.equal(chart.bars.reduce((n, b) => n + b.rows.length, 0), 32, 'every order is behind exactly one bar');
  const source = csv.sales_orders.trim().split('\n').slice(1).map(l => l.split(','));
  for (const b of chart.bars) assert.ok(b.rows.every(r => source[r - 1][6] === b.name), `${b.name}: its rows have its status`);
  assert.equal(chart.max, Math.max(...chart.bars.map(b => b.value)));
});

test('a group whose rows could not be checked keeps a bar, with them', async () => {
  // Items under 5, counted per category. CT-1009 (Cleaning) and CT-1019 (IT Accessories) have no count.
  const result = await runDemo([read('stock_count'), step('keep', 'FILTER', { condition: 'Qty On Hand < 5' }), step('group', 'TRANSFORM', { operation: 'group by Category: count' }), out], csv);
  const chart = chartOf(result)!;
  const cleaning = chart.bars.find(b => b.name === 'Cleaning')!;
  assert.deepEqual(cleaning.flagged, [{ row: 9, reason: 'Qty On Hand is blank' }]);
  const it = chart.bars.find(b => b.name === 'IT Accessories')!;
  assert.equal(it.value, 0);
  assert.deepEqual(it.rows, []);
  assert.deepEqual(it.flagged, [{ row: 19, reason: 'Qty On Hand is blank' }]);
  assert.equal(result.rows.some(r => r.Category === 'IT Accessories'), false, 'the table alone does not show it');
});

test('a plain list of rows gets no chart; neither does a result with no number', async () => {
  const list = await runDemo([read('sales_orders'), step('keep', 'FILTER', { condition: 'quantity > 10' }), out], csv);
  assert.equal(chartOf(list), null);
  const names = await runDemo([read('sales_orders'), step('d', 'TRANSFORM', { operation: 'distinct region' }), out], csv);
  assert.equal(chartOf(names), null);
});

test('past the bar limit the rest are counted, not drawn', () => {
  const n = MAX_BARS + 3;
  const result = {
    columns: ['g', 'count'], rows: Array.from({ length: n }, (_, i) => ({ g: `g${i}`, count: String(n - i) })),
    lineage: Array.from({ length: n }, (_, i) => [i * 2 + 1, i * 2 + 2]), message: '', trace: [], exceptions: [], register: null,
  };
  const chart = chartOf(result)!;
  assert.equal(chart.bars.length, MAX_BARS);
  assert.equal(chart.more, 3);
});
