// Run an approved workflow on next month's file and say what changed: src/lib/compareRuns.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareRuns, keyColumn, lookAlikes, methodKey, snapshotOf, sourceOf } from '../src/lib/compareRuns.ts';
import { runDemo } from '../src/lib/demoRun.ts';
import { approve, emptyDecisions, readApproval } from '../src/lib/review.ts';
import type { Step } from '../src/types.ts';

const csv = {
  stock_count_nov: readFileSync(new URL('../src/data/demo/stock_count_nov.csv', import.meta.url), 'utf8'),
  stock_count_dec: readFileSync(new URL('../src/data/demo/stock_count_dec.csv', import.meta.url), 'utf8'),
};
const steps = (file: string): Step[] => [
  { id: 'read', type: 'READ_CSV', name: 'Stock count', description: '', config: { file, delimiter: ',' } },
  { id: 'keep', type: 'FILTER', name: 'Under 5 at HQ', description: '', config: { condition: 'Qty On Hand < 5 and Location == "Kuching HQ"' } },
  { id: 'out', type: 'OUTPUT', name: 'Table', description: '', config: { format: 'table' } },
];

test('November approved, December run: every change is told, and nothing else', async () => {
  const nov = await runDemo(steps('stock_count_nov'), csv);
  const dec = await runDemo(steps('stock_count_dec'), csv);
  const snap = snapshotOf(nov)!;
  assert.deepEqual(snap.rows.map(r => r['Item Code']), ['CT-1012', 'CT-1019', 'CT-1027', 'CT-1037']);
  assert.deepEqual(snap.flagged.map(f => [f.row['Item Code'], f.reason]), [['CT-1022', 'Qty On Hand is blank']]);

  const out = compareRuns(snap, dec)!;
  assert.equal(out.key, 'Item Code');
  assert.deepEqual(out.changes.map(c => [c.kind, c.key]), [
    ['unchecked', 'CT-1009'], ['unchecked', 'CT-1019'], ['joined', 'CT-1022'],
  ]);
  const [c1009, c1019, c1022] = out.changes;
  assert.equal(c1009.label, 'Hand Sanitiser 500ml');
  assert.equal(c1009.reason, 'Qty On Hand is blank');
  assert.deepEqual(c1009.cells, [], 'it was not in November\'s list, so its old count is not known');
  assert.deepEqual(c1019.cells, [{ column: 'Qty On Hand', before: '4', after: '' }]);
  assert.deepEqual(c1022.cells, [{ column: 'Qty On Hand', before: '', after: '2' }]);
  assert.equal(out.unchanged, 3);
  assert.deepEqual(out.counts, { unchecked: 2, joined: 1, left: 0, changed: 0, checked: 0 });
});

test('the same file again: no changes', async () => {
  const nov = await runDemo(steps('stock_count_nov'), csv);
  const out = compareRuns(snapshotOf(nov)!, nov)!;
  assert.equal(out.changes.length, 0);
  assert.equal(out.unchanged, 4);
});

test('left, changed and checked', () => {
  const before = {
    source: 'a', columns: ['code', 'qty'],
    rows: [{ code: 'A', qty: '1' }, { code: 'B', qty: '2' }],
    flagged: [{ row: { code: 'C', qty: '' }, reason: 'qty is blank' }],
  };
  const after = {
    columns: ['code', 'qty'], rows: [{ code: 'B', qty: '3' }], message: '', lineage: [[2]], trace: [], exceptions: [],
    register: { source: 'b', total: 3, kept: 1, excluded: 2, flagged: 0, balanced: true,
      rows: [{ row: 1, status: 'excluded' as const }, { row: 2, status: 'kept' as const }, { row: 3, status: 'excluded' as const }] },
    input: { name: 'b', columns: ['code', 'qty'], rows: [{ code: 'A', qty: '9' }, { code: 'B', qty: '3' }, { code: 'C', qty: '8' }] },
  };
  const out = compareRuns(before, after)!;
  assert.deepEqual(out.changes.map(c => [c.kind, c.key, c.cells.map(x => `${x.before}→${x.after}`).join()]), [
    ['left', 'A', '1→9'], ['changed', 'B', '2→3'], ['checked', 'C', '→8'],
  ]);
});

test('no column to match rows on: no comparison', () => {
  assert.equal(keyColumn(['status', 'n'], [[{ status: 'a', n: '1' }, { status: 'a', n: '1' }]]), null);
  const snap = { source: null, columns: ['n'], rows: [{ n: '1' }, { n: '1' }], flagged: [] };
  const after = { columns: ['n'], rows: [{ n: '1' }], message: '', lineage: [], trace: [], exceptions: [], register: null };
  assert.equal(compareRuns(snap, after), null);
});

test('a key named like an id comes first', () => {
  const rows = [{ name: 'x', 'Item Code': '1' }, { name: 'y', 'Item Code': '2' }];
  assert.equal(keyColumn(['name', 'Item Code'], [rows]), 'Item Code');
});

test('the method ignores the file read; look-alike files have the same columns', () => {
  assert.equal(methodKey(steps('stock_count_nov')), methodKey(steps('stock_count_dec')));
  assert.notEqual(methodKey(steps('stock_count_nov')), methodKey([...steps('stock_count_nov').slice(0, 1), steps('x')[2]]));
  assert.equal(sourceOf(steps('stock_count_nov')), 'stock_count_nov');
  const sets = [
    { name: 'nov', columns: ['A', 'B'] }, { name: 'dec', columns: ['b', 'a'] }, { name: 'other', columns: ['A', 'C'] },
  ];
  assert.deepEqual(lookAlikes('nov', sets), ['dec']);
  assert.deepEqual(lookAlikes('missing', sets), []);
});

test('an approval keeps the snapshot and the method, and reads them back', async () => {
  const nov = await runDemo(steps('stock_count_nov'), csv);
  const decisions = emptyDecisions();
  for (const e of nov.exceptions.filter(x => x.severity === 'critical')) decisions.accepted[e.id] = 'Counting it again';
  const record = await approve(steps('stock_count_nov'), nov, [], decisions, 'Aina', 1);
  assert.equal(record.snapshot?.rows.length, 4);
  const back = readApproval(JSON.parse(JSON.stringify(record)))!;
  assert.equal(back.methodHash, record.methodHash);
  assert.equal(back.snapshot?.flagged.length, 1);
  const dec = await runDemo(steps('stock_count_dec'), csv);
  const accepted = Object.fromEntries(dec.exceptions.filter(x => x.severity === 'critical').map(e => [e.id, 'Counting them again']));
  const again = await approve(steps('stock_count_dec'), dec, [], { ...decisions, accepted }, 'Aina', 2);
  assert.equal(again.methodHash, record.methodHash, 'the same method on another file');
  assert.notEqual(again.workflowHash, record.workflowHash);
});

test('approving December keeps what had changed since November, and the report has a Changes sheet', async () => {
  const { reportSheets } = await import('../src/lib/xlsx.ts');
  const { sinceRecord } = await import('../src/lib/compareRuns.ts');
  const nov = await runDemo(steps('stock_count_nov'), csv);
  const dec = await runDemo(steps('stock_count_dec'), csv);
  const accept = (r: typeof nov) => ({ ...emptyDecisions(), accepted: Object.fromEntries(r.exceptions.filter(x => x.severity === 'critical').map(e => [e.id, 'Counting them again'])) });
  const first = await approve(steps('stock_count_nov'), nov, [], accept(nov), 'Aina', Date.UTC(2026, 10, 30));
  const since = sinceRecord(first, compareRuns(first.snapshot!, dec)!);
  const second = readApproval(JSON.parse(JSON.stringify(await approve(steps('stock_count_dec'), dec, [], accept(dec), 'Aina', Date.UTC(2026, 11, 31), since))))!;
  assert.equal(second.since?.from, 'stock_count_nov');
  assert.equal(second.since?.changes.length, 3);

  const sheets = reportSheets({
    flowName: 'Low stock', request: 'Items under 5 in stock at Kuching HQ', steps: steps('stock_count_dec'), result: dec, assumptions: [],
    decisions: accept(dec), approval: second, checks: [], madeAt: new Date(0), since: second.since,
  });
  const changes = sheets.find(s => s.name === 'Changes')!;
  assert.deepEqual(changes.rows[0], ['Compared with', 'The result Aina approved on 2026-11-30T00:00:00.000Z (stock_count_nov)']);
  assert.deepEqual(changes.rows.slice(5).map(r => r.join(' | ')), [
    'Cannot be checked now | CT-1009 | Hand Sanitiser 500ml | Qty On Hand is blank',
    'Cannot be checked now | CT-1019 | USB-C Charger 65W | Qty On Hand: 4 → blank',
    'New in the list | CT-1022 | Extension Socket 4-way | Qty On Hand: blank → 2',
  ]);
  const plain = reportSheets({ flowName: 'x', request: '', steps: steps('stock_count_nov'), result: nov, assumptions: [], decisions: accept(nov), approval: first, checks: [], madeAt: new Date(0) });
  assert.equal(plain.some(s => s.name === 'Changes'), false, 'no comparison, no Changes sheet');
});
