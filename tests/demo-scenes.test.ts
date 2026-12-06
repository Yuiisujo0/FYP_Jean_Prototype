// The live demo on the Overview runs its workflows on the bundled sample data. Each must run cleanly and give the answer
// its request asks for, or the demo would be showing people a wrong result.
// Run with: node --test tests/demo-scenes.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEMO_SCENES } from '../src/data/demoScenes.ts';
import { runDemo } from '../src/lib/demoRun.ts';

const csv = Object.fromEntries(['staff_list', 'employees', 'sales_orders', 'inventory']
  .map(n => [n, readFileSync(new URL(`../src/data/samples/${n}.csv`, import.meta.url), 'utf8')]));
const scene = (label: string) => DEMO_SCENES.find(s => s.label === label)!;
const num = (s: string | undefined) => Number(s);
const descending = (xs: number[]) => xs.every((x, i) => i === 0 || xs[i - 1] >= x);

test('every turn of every scene runs cleanly, with rows, every step doing its job', async () => {
  for (const s of DEMO_SCENES) {
    for (const turn of [s.first, s.followUp]) {
      const r = await runDemo(turn.steps, csv);
      assert.ok(r.rows.length > 0, `${s.label}: “${turn.ask}” has rows`);
      assert.ok(r.trace.every(t => !t.skipped), `${s.label}: “${turn.ask}” skips no step`);
      assert.deepEqual(r.exceptions.filter(e => e.severity === 'critical'), [], `${s.label}: no critical exception`);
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
