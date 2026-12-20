// Build from an example: src/lib/byExample.ts. The example table is what the user made by hand; the steps must give it exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findStepsFromExample, sameCell } from '../src/lib/byExample.ts';
import { parseCsv } from '../src/lib/tables.ts';
import type { Table } from '../src/lib/engine.ts';

const nov = parseCsv(readFileSync('src/data/demo/stock_count_nov.csv', 'utf-8'));
const ops = (steps: { type: string; config: Record<string, string> }[]) =>
  steps.filter(s => s.type === 'FILTER' || s.type === 'TRANSFORM').map(s => s.config.condition ?? s.config.operation);
const pick = (t: Table, keep: (r: Record<string, string>) => boolean, cols = t.columns): Table =>
  ({ columns: cols, rows: t.rows.filter(keep).map(r => Object.fromEntries(cols.map(c => [c, r[c]]))) });
const find = (example: Table, source = nov, others: { name: string; table: Table }[] = []) =>
  findStepsFromExample({ sourceName: 'Stock count Nov', source, example, others });

test('the reorder list: items under 5 at Kuching HQ, blank counts left out', async () => {
  const example = pick(nov, r => r['Location'] === 'Kuching HQ' && r['Qty On Hand'] !== '' && Number(r['Qty On Hand']) < 5,
    ['Item Code', 'Item Description', 'Qty On Hand']);
  const found = await find(example);
  assert.equal(found.outcome, 'exact');
  assert.deepEqual(ops(found.steps), ['Location == "Kuching HQ" and Qty On Hand < 5', 'select columns Item Code, Item Description, Qty On Hand']);
  assert.ok(found.notes.some(n => /leaves out the row where Qty On Hand is blank/.test(n)), found.notes.join(' | '));
});

test('the same list with the blank-count item kept: the example settles blanks', async () => {
  const example = pick(nov, r => r['Location'] === 'Kuching HQ' && (r['Qty On Hand'] === '' || Number(r['Qty On Hand']) < 5),
    ['Item Code', 'Item Description', 'Qty On Hand']);
  const found = await find(example);
  assert.equal(found.outcome, 'exact');
  assert.match(ops(found.steps)[0], /\(Qty On Hand < 5 or Qty On Hand is blank\)/);
  assert.ok(found.notes.some(n => /keeps the row where Qty On Hand is blank/.test(n)));
  // No clutter offered as another reading: not the same condition with a condition added that changes nothing here,
  // and not a list of the example's own categories or suppliers.
  const chosen = ops(found.steps)[0];
  for (const alt of found.alternatives) {
    const cond = ops(alt.steps)[0] ?? '';
    assert.ok(!cond.startsWith(`${chosen} and `), `adds a condition only: ${cond}`);
    assert.ok(!/(?<!not )\bin \((?:[^(),]+, ){2,}[^()]+\)/.test(cond), `a list of the example's values: ${cond}`);
  }
});

test('the 3 cheapest items: a ranking by a number becomes sort and limit, and a renamed column is found', async () => {
  const sorted = [...nov.rows].sort((a, b) => Number(a['Unit Price (RM)']) - Number(b['Unit Price (RM)'])).slice(0, 3);
  const example: Table = { columns: ['Item', 'Price'], rows: sorted.map(r => ({ Item: r['Item Description'], Price: r['Unit Price (RM)'] })) };
  const found = await find(example);
  assert.equal(found.outcome, 'exact');
  // In this file the three cheapest also come first in price order, so "below 3.5" fits too: both readings are offered.
  const readings = [found.steps, ...found.alternatives.map(a => a.steps)].map(st => ops(st).join(' | '));
  assert.ok(readings.includes('sort by Unit Price (RM) | limit 3 | rename Item Description to Item | rename Unit Price (RM) to Price | select columns Item, Price'), readings.join(' || '));
  assert.ok(ops(found.steps).slice(-3).join() === 'rename Item Description to Item,rename Unit Price (RM) to Price,select columns Item, Price');
});

test('a count per category is found as a group, with the example\'s own column name', async () => {
  const counts = new Map<string, number>();
  for (const r of nov.rows) counts.set(r['Category'], (counts.get(r['Category']) ?? 0) + 1);
  const example: Table = { columns: ['Category', 'Items'], rows: [...counts].map(([Category, n]) => ({ Category, Items: String(n) })) };
  const found = await find(example);
  assert.equal(found.outcome, 'exact');
  assert.deepEqual(ops(found.steps), ['group by Category: count', 'rename count to Items']);
});

test('a calculated column and a join are found', async () => {
  const value: Table = {
    columns: ['Item Code', 'Stock Value'],
    rows: nov.rows.filter(r => r['Qty On Hand'] !== '').slice(0, 4).map(r => ({ 'Item Code': r['Item Code'], 'Stock Value': String(Number(r['Qty On Hand']) * Number(r['Unit Price (RM)'])) })),
  };
  const v = await find(value);
  assert.equal(v.outcome, 'exact');
  assert.ok(ops(v.steps).includes('add column Stock Value = Qty On Hand * Unit Price (RM)'), ops(v.steps).join(' | '));

  const suppliers: Table = { columns: ['Supplier', 'Phone'], rows: [...new Set(nov.rows.map(r => r['Supplier']))].map((s, i) => ({ Supplier: s, Phone: `082-4${i}000` })) };
  const withPhone: Table = { columns: ['Item Code', 'Phone'], rows: nov.rows.map(r => ({ 'Item Code': r['Item Code'], Phone: suppliers.rows.find(s => s.Supplier === r['Supplier'])!.Phone })) };
  const j = await find(withPhone, nov, [{ name: 'Suppliers', table: suppliers }]);
  assert.equal(j.outcome, 'exact');
  assert.equal(ops(j.steps)[0], 'join Suppliers on Supplier');
});

test('an example with a row typed by hand is a close match that names the row', async () => {
  const example = pick(nov, r => r['Category'] === 'Stationery', ['Item Code', 'Category']);
  example.rows.push({ 'Item Code': 'CT-9999', Category: 'Stationery' });
  const found = await find(example);
  assert.equal(found.outcome, 'close');
  assert.equal(found.matched, example.rows.length - 1);
  assert.deepEqual(found.missing, [{ 'Item Code': 'CT-9999', Category: 'Stationery' }]);
});

test('an example that fits more than one reading offers the others', async () => {
  // The two dearest items: the ranking by price must be among the readings offered.
  const top = [...nov.rows].sort((a, b) => Number(b['Unit Price (RM)']) - Number(a['Unit Price (RM)'])).slice(0, 2);
  const example: Table = { columns: ['Item Code', 'Unit Price (RM)'], rows: top.map(r => ({ 'Item Code': r['Item Code'], 'Unit Price (RM)': r['Unit Price (RM)'] })) };
  const found = await find(example);
  assert.equal(found.outcome, 'exact');
  assert.ok(found.alternatives.length >= 1);
  const readings = [ops(found.steps).join(' | '), ...found.alternatives.map(a => ops(a.steps).join(' | '))];
  assert.ok(readings.includes('sort by Unit Price (RM) desc | limit 2 | select columns Item Code, Unit Price (RM)'), readings.join(' || '));
});

test('cells are the same when the text or the number is', () => {
  assert.ok(sameCell('4.50', '4.5'));
  assert.ok(sameCell(' Kuching HQ ', 'Kuching HQ'));
  assert.ok(!sameCell('kuching hq', 'Kuching HQ'));
  assert.ok(!sameCell('', '0'));
});

/* ---- a row left out of the example by mistake ---- */

const REORDER = ['Item Code', 'Item Description', 'Qty On Hand'];
const without = (t: Table, code: string): Table => ({ columns: t.columns, rows: t.rows.filter(r => r['Item Code'] !== code) });

test('a forgotten row: the simpler rule is asked about, and the row is named', async () => {
  // Every item of one category, with one forgotten in the middle of the list.
  const full = pick(nov, r => r['Category'] === 'Stationery', REORDER);
  const gone = full.rows[Math.floor(full.rows.length / 2)]['Item Code'];
  const found = await find(without(full, gone));
  assert.ok(found.doubt, `nothing asked; the steps were ${ops(found.steps).join(' | ')}`);
  assert.deepEqual(found.doubt.rows.map(r => r['Item Code']), [gone]);
  assert.equal(ops(found.doubt.steps)[0], 'Category == "Stationery"');
});

test('a forgotten row in a list of every row is asked about', async () => {
  const full = pick(nov, () => true, ['Item Code', 'Item Description']);
  const gone = full.rows[10]['Item Code'];
  const found = await find(without(full, gone));
  assert.deepEqual(found.doubt?.rows.map(r => r['Item Code']), [gone]);
  assert.deepEqual(ops(found.doubt!.steps), ['select columns Item Code, Item Description']);
});

test('four of the five dearest items: the missing one is named', async () => {
  const top = [...nov.rows].sort((a, b) => Number(b['Unit Price (RM)']) - Number(a['Unit Price (RM)'])).slice(0, 5);
  const list = top.filter((_, i) => i !== 2).map(r => ({ 'Item Code': r['Item Code'], 'Unit Price (RM)': r['Unit Price (RM)'] }));
  const found = await find({ columns: ['Item Code', 'Unit Price (RM)'], rows: list });
  assert.deepEqual(found.doubt?.rows.map(r => r['Item Code']), [top[2]['Item Code']]);
});

test('a complete list is not doubted', async () => {
  const lists = [
    pick(nov, r => r['Category'] === 'Stationery', REORDER),
    pick(nov, r => r['Location'] === 'Kuching HQ' && r['Qty On Hand'] !== '' && Number(r['Qty On Hand']) < 5, REORDER),
    pick(nov, () => true, ['Item Code', 'Item Description']),
  ];
  for (const list of lists) {
    const found = await find(list);
    assert.equal(found.outcome, 'exact');
    assert.equal(found.doubt, undefined, `doubted: ${found.doubt && ops(found.doubt.steps).join(' | ')}`);
  }
});

test('a list that only its own row names explain is not called a rule', async () => {
  // Four items with nothing in common.
  const codes = [1, 8, 18, 33].map(i => nov.rows[i]['Item Code']);
  const found = await find(pick(nov, r => codes.includes(r['Item Code']), ['Item Code', 'Item Description']));
  if (found.outcome === 'exact') assert.equal(found.noRule, true, ops(found.steps).join(' | '));
  const rule = await find(pick(nov, r => r['Category'] === 'Stationery', REORDER));
  assert.equal(rule.noRule, undefined);
});
