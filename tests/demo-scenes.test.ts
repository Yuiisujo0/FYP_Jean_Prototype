// The live demo on the Overview runs its workflows on the bundled sample data. Each must run cleanly and give the answer
// its request asks for, or the demo would be showing people a wrong result.
// Run with: node --test tests/demo-scenes.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEMO_SCENES } from '../src/data/demoScenes.ts';
import { checkDemo, runDemo } from '../src/lib/demoRun.ts';

const csv = {
  ...Object.fromEntries(['staff_list', 'employees', 'sales_orders', 'inventory']
    .map(n => [n, readFileSync(new URL(`../src/data/samples/${n}.csv`, import.meta.url), 'utf8')])),
  stock_count: readFileSync(new URL('../src/data/demo/stock_count_dec.csv', import.meta.url), 'utf8'),
};
const scene = (label: string) => DEMO_SCENES.find(s => s.label === label)!;
const num = (s: string | undefined) => Number(s);
const descending = (xs: number[]) => xs.every((x, i) => i === 0 || xs[i - 1] >= x);

test('every turn of every scene runs cleanly, with rows, every step doing its job', async () => {
  for (const s of DEMO_SCENES) {
    for (const turn of [s.first, s.followUp]) {
      const r = await runDemo(turn.steps, csv);
      assert.ok(r.rows.length > 0, `${s.label}: “${turn.ask}” has rows`);
      assert.ok(r.trace.every(t => !t.skipped), `${s.label}: “${turn.ask}” skips no step`);
      // Only the scene that shows a catch may leave rows for a person to decide on, and only ones it could not check.
      const critical = r.exceptions.filter(e => e.severity === 'critical');
      assert.ok(critical.every(e => s.first.draft && turn === s.first && e.kind === 'undecided_rows'), `${s.label}: no other critical exception`);
    }
  }
});

test('top earners: Sales & Marketing over 6000, highest first, then the top 3', async () => {
  const s = scene('Top earners');
  const all = await runDemo(s.first.steps, csv);
  assert.deepEqual(all.columns, ['Full Name', 'Position', 'Monthly Salary (RM)']);
  const pay = all.rows.map(r => num(r['Monthly Salary (RM)']));
  assert.ok(pay.every(p => p > 6000) && descending(pay));
  const top = await runDemo(s.followUp.steps, csv);
  assert.deepEqual(top.rows, all.rows.slice(0, 3));
});

test('pending orders, then the South ones only, largest quantity first', async () => {
  const s = scene('Pending orders');
  const all = await runDemo(s.first.steps, csv);
  assert.ok(all.rows.every(r => r.status === 'pending') && descending(all.rows.map(r => num(r.quantity))));
  const south = await runDemo(s.followUp.steps, csv);
  assert.ok(south.rows.length < all.rows.length && south.rows.every(r => r.status === 'pending' && r.region === 'South'));
});

test('orders by status: a count per status that adds up to every order, then the total quantity too', async () => {
  const s = scene('Orders by status');
  const counted = await runDemo(s.first.steps, csv);
  assert.deepEqual(counted.columns, ['status', 'count']);
  assert.equal(counted.rows.reduce((n, r) => n + num(r.count), 0), counted.trace[0].rowsOut);
  const both = await runDemo(s.followUp.steps, csv);
  assert.deepEqual(both.columns, ['status', 'count', 'sum_quantity']);
});

test('low stock: under 5 with the supplier, then lowest first', async () => {
  const s = scene('Low stock');
  const low = await runDemo(s.first.steps, csv);
  assert.deepEqual(low.columns, ['item', 'stock', 'supplier']);
  assert.ok(low.rows.every(r => num(r.stock) < 5));
  const sorted = await runDemo(s.followUp.steps, csv);
  const stock = sorted.rows.map(r => num(r.stock));
  assert.ok(stock.every((x, i) => i === 0 || stock[i - 1] <= x));
});

test('catches mistakes: the real checks and rules make exactly the fix the scene shows, and the blank counts are named', async () => {
  const s = scene('Catches mistakes');
  const check = await checkDemo(s.first.ask, s.first.draft!, csv);
  assert.equal(check.caught, '“Kuching HQ” was left out of the plan.');
  assert.deepEqual(check.steps.map(x => x.config), s.first.steps.map(x => x.config));
  const first = await runDemo(s.first.steps, csv);
  assert.deepEqual(first.rows.map(r => r['Item Code']), ['CT-1012', 'CT-1022', 'CT-1027', 'CT-1037']);
  assert.ok(first.rows.every(r => r.Location === 'Kuching HQ' && Number(r['Qty On Hand']) < 5));
  assert.equal(first.register!.flagged, 2);
  assert.match(s.first.reply, /^4 items\. 2 more have no count/);
  const both = await runDemo(s.followUp.steps, csv);
  assert.deepEqual(both.rows.map(r => r['Item Code']).sort(), ['CT-1009', 'CT-1012', 'CT-1019', 'CT-1022', 'CT-1027', 'CT-1037']);
  assert.equal(both.register!.flagged, 0);
});
