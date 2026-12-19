// "Connect a database": tables linked from a company database (read through the connector, never stored, never
// written), the move from Test to Production, the row limit in the review, and backups. The connector itself is tested
// in backend/tests/test_connector.py and in the browser by tests/e2e-database.mjs.
// Run with: node --test tests/database-link.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBackup, parseBackup } from '../src/lib/backup.ts';
import { forgetReads, readLinked } from '../src/lib/connector.ts';
import { runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import { createLibrary, memoryStore } from '../src/lib/library.ts';
import { parseUpload } from '../src/lib/upload.ts';
import { assumptionsFor, reviewGate } from '../src/lib/review.ts';
import type { Step } from '../src/types.ts';

const fresh = () => { let t = 1000; return createLibrary(memoryStore(), () => ++t); };
const TEST = { connector: 'http://localhost:8000', connection: 'test', label: 'Test', production: false };
const step = (id: string, type: string, config: Record<string, string>): Step => ({ id, type, name: type, description: '', config });
const quiet = () => {};

test('linking keeps no rows, and a table linked again keeps its dataset', async () => {
  const lib = fresh();
  const [a] = await lib.linkTables(TEST, [{ table: 'test_results', columns: ['test_id', 'result'] }]);
  assert.equal(a.origin, 'database');
  assert.deepEqual(a.link, { ...TEST, table: 'test_results' });
  assert.equal((await lib.get(a.id))!.rows.length, 0);
  const [again] = await lib.linkTables(TEST, [{ table: 'TEST_RESULTS', columns: ['test_id', 'result', 'station'] }]);
  assert.equal(again.id, a.id);
  assert.equal(again.name, 'test_results');
  assert.deepEqual(again.columns, ['test_id', 'result', 'station']);
});

test('a linked table never takes the name of an uploaded file', async () => {
  const lib = fresh();
  await lib.upload({ ...parseUpload('units.csv', { text: 'serial_no\nA1\n' }), filename: 'units.csv' }, { name: 'units' });
  const [linked] = await lib.linkTables(TEST, [{ table: 'units', columns: ['serial_no'] }]);
  assert.equal(linked.name, 'units (database)');
});

test('jwork never writes to a linked table: not by a Database step, an upload or a saved result', async () => {
  const lib = fresh();
  await lib.linkTables(TEST, [{ table: 'stock', columns: ['part_no'] }]);
  await assert.rejects(lib.saveResult('stock', { columns: ['part_no'], rows: [{ part_no: 'X' }] }, 'append'), /never writes/);
  await assert.rejects(lib.saveResult('Stock', { columns: ['part_no'], rows: [] }, 'replace'), /never writes/);
  await assert.rejects(lib.saveTable('stock', { columns: ['part_no'], rows: [] }), /never writes/);
  const file = { ...parseUpload('stock.csv', { text: 'part_no\nX\n' }), filename: 'stock.csv' };
  assert.deepEqual((await lib.inspect(file)).matches, []);   // a file is never offered as an update to it
  await assert.rejects(lib.upload(file, { name: 'stock', mode: 'replace' }), /never writes/);

  // The engine refuses before anything is planned.
  const ctx: RunContext = {
    listDatasets: async () => [{ id: 9, name: 'stock', filename: 'stock', origin: 'database', link: { label: 'Test', production: false, table: 'stock' } }, { id: 1, name: 'parts', filename: 'parts.csv' }],
    loadDataset: async () => ({ columns: ['part_no'], rows: [{ part_no: 'X' }] }),
    fetchJson: async () => [],
  };
  await assert.rejects(
    runFlow([step('r', 'READ_CSV', { file: 'parts' }), step('d', 'DATABASE', { table: 'stock', mode: 'append' })], ctx, quiet, { dryRun: true }),
    /company database, and jwork never writes/,
  );
});

test('switching moves every table of one connection, and workflows keep their dataset names', async () => {
  const lib = fresh();
  await lib.linkTables(TEST, [{ table: 'units', columns: ['serial_no'] }, { table: 'test_results', columns: ['result'] }]);
  await lib.linkTables({ ...TEST, connection: 'other', label: 'Other' }, [{ table: 'stock', columns: ['part_no'] }]);
  const moved = await lib.switchConnection({ connector: TEST.connector, connection: 'test' }, { connection: 'production', label: 'Production', production: true });
  assert.equal(moved, 2);
  const all = await lib.list();
  assert.deepEqual(all.filter(d => d.link?.connection === 'production').map(d => d.name).sort(), ['test_results', 'units']);
  assert.equal(all.find(d => d.name === 'stock')!.link!.connection, 'other');
  assert.ok(all.filter(d => d.link?.connection === 'production').every(d => d.link!.production && d.link!.label === 'Production'));
});

test('a read cut short by the row limit is a critical item in the review, and the source says which database', async () => {
  const table: Table = { columns: ['serial_no', 'result'], rows: [{ serial_no: 'A', result: 'FAIL' }, { serial_no: 'B', result: 'PASS' }], partial: { total: 5283 } };
  const ctx: RunContext = {
    listDatasets: async () => [{ id: 3, name: 'test_results', filename: 'test_results', origin: 'database', link: { label: 'Production', production: true, table: 'test_results' } }],
    loadDataset: async () => table,
    fetchJson: async () => [],
    today: '2026-12-13',
  };
  const steps = [step('r', 'READ_CSV', { file: 'test_results' }), step('f', 'FILTER', { condition: 'result = FAIL' }), step('o', 'OUTPUT', { format: 'table' })];
  const result = await runFlow(steps, ctx, quiet);
  const cut = result.exceptions!.find(e => e.kind === 'partial_read')!;
  assert.equal(cut.severity, 'critical');
  assert.match(cut.message, /Only the first 2 rows of “test_results” were read: the table has 5283 rows, more than the Production database allows/);
  assert.equal(result.input!.from, 'the Production database');
  assert.match(result.trace!.find(t => t.stepId === 'r')!.message, /Read 2 rows from test_results in the Production database \(the table has 5283 rows\)/);
  const assumptions = assumptionsFor(steps, result);
  assert.match(assumptions.find(a => a.id === 'r:source')!.text, /table “test_results” in the Production database \(2 rows\), as it was when this ran/);
  const confirmed = Object.fromEntries(assumptions.map(a => [a.id, true]));
  assert.equal(reviewGate(result, assumptions, { accepted: {}, confirmed }).canApprove, false);   // the cut read must be accepted with a reason
  assert.equal(reviewGate(result, assumptions, { accepted: { [cut.id]: 'Only this week matters, IT is making a view' }, confirmed }).canApprove, true);

  const whole = await runFlow(steps, { ...ctx, loadDataset: async () => ({ columns: table.columns, rows: table.rows }) }, quiet);
  assert.equal(whole.exceptions!.some(e => e.kind === 'partial_read'), false);
});

test('backups keep a link (no rows, no password) and restore it', async () => {
  const lib = fresh();
  await lib.linkTables(TEST, [{ table: 'units', columns: ['serial_no', 'line'] }]);
  const file = JSON.parse(JSON.stringify(buildBackup({ profile: {}, flows: [], knowledge: [], datasets: await lib.exportAll() })));
  assert.deepEqual(file.datasets[0].link, { ...TEST, table: 'units' });
  assert.deepEqual(file.datasets[0].rows, []);
  const parsed = parseBackup(file);
  const other = fresh();
  await other.importAll(parsed.datasets!);
  const [back] = await other.list();
  assert.equal(back.origin, 'database');
  assert.deepEqual(back.link, { ...TEST, table: 'units' });
  // A damaged link is left out instead of becoming an empty upload.
  file.datasets[0].link = { table: 'units' };
  assert.equal(parseBackup(file).skippedDatasets, 1);
});

test('reads are kept for five minutes, so editing a workflow does not query the database again and again', async () => {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push(`${url} ${init?.body}`);
    return new Response(JSON.stringify({ connection: 'test', table: 'units', columns: ['serial_no'], rows: [{ serial_no: 'A' }], total: 1, truncated: false, limit: 50000 }), { status: 200 });
  }) as typeof fetch;
  try {
    forgetReads();
    const link = { ...TEST, table: 'units' };
    await readLinked(link, 0);
    await readLinked(link, 60_000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0], 'http://localhost:8000/api/db/test/read {"table":"units"}');
    await readLinked(link, 6 * 60_000);
    assert.equal(calls.length, 2);
    forgetReads();
    await readLinked(link, 6 * 60_000 + 1);
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = realFetch;
    forgetReads();
  }
});
