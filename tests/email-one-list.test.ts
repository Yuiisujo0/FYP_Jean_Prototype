// "Email the purchasing manager the items ..." is one list for one person. A small model reads the word "email" and writes the
// "Email each person" step instead, which stops the run (no address column) or, worse, writes to the people in the rows.
// Run with: node --test tests/email-one-list.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkByRunning } from '../src/lib/agent.ts';
import { runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import { oneRecipient } from '../src/lib/recipient.ts';
import type { PlannedEmails, Step } from '../src/types.ts';

const stock: Table = { columns: ['Item Code', 'Qty On Hand', 'Supplier'], rows: [
  { 'Item Code': 'A1', 'Qty On Hand': '3', Supplier: 'Maju' }, { 'Item Code': 'A2', 'Qty On Hand': '40', Supplier: 'Maju' }, { 'Item Code': 'A3', 'Qty On Hand': '1', Supplier: 'Print' }] };
const withAddress: Table = { columns: [...stock.columns, 'email'], rows: stock.rows.map(r => ({ ...r, email: `${r.Supplier.toLowerCase()}@example.com` })) };
const suppliers: Table = { columns: ['Supplier', 'email'], rows: [{ Supplier: 'Maju', email: 'maju@example.com' }, { Supplier: 'Print', email: 'print@example.com' }] };
const EMAIL = { to: 'email', subject: 'Items Below Stock Level', body: 'Please see the items.' };
const plan = (to = 'email', output = true): Step[] => ([['READ_CSV', { file: 'stock' }], ['FILTER', { condition: '"Qty On Hand" < 5' }], ['EMAIL', { ...EMAIL, to }], ...(output ? [['OUTPUT', { format: 'none' }]] : [])] as [string, Record<string, string>][])
  .map(([type, config], i) => ({ id: `s${i}`, type, name: type, description: '', config }));

/** Runs the agent on real tables. The model is never any help here, as qwen2.5:7b was not. */
async function check(request: string, tables: Record<string, Table>, steps = plan()) {
  const names = Object.keys(tables); let asked = 0;
  const ctx: RunContext = { listDatasets: async () => names.map((name, id) => ({ id, name, filename: `${name}.csv` })), loadDataset: async id => tables[names[id]], fetchJson: async () => [] };
  const result = await checkByRunning(steps, {
    test: async s => { try { return { result: await runFlow(s, ctx, () => {}, { dryRun: true }) }; } catch (e) { return { error: (e as Error).message }; } },
    revise: async s => { asked++; return { nodes: s, valid: true, unchanged: true, issues: [] }; },
    request, datasets: names.map(name => ({ name, columns: tables[name].columns })),
  });
  return { ...result, types: result.steps.map(s => s.type), asked, run: () => runFlow(result.steps, ctx, () => {}) };
}
const ASK = 'Email the purchasing manager the items with fewer than 5 in stock';

test('the stock example: one list for the manager, not an email for each row', async () => {
  const r = await check(ASK, { stock });
  assert.deepEqual(r.types, ['READ_CSV', 'FILTER', 'OUTPUT']);
  assert.equal(r.steps.at(-1)!.config.format, 'table');
  assert.equal(r.status, 'clean');
  assert.equal(r.asked, 0, 'fixed without asking the AI');
  assert.equal((await r.run()).rows.length, 2);
  assert.match(r.rounds[0].detail, /one list to the purchasing manager.*Email button/);
});

test('another file with addresses is not joined, so the suppliers are never written to', async () => {
  const r = await check(ASK, { stock, suppliers });
  assert.deepEqual(r.types, ['READ_CSV', 'FILTER', 'OUTPUT']);
  const run = await r.run();
  assert.ok(!(run.actions ?? []).some(a => (a as PlannedEmails).kind === 'email'));
});

test('addresses in the table itself do not make it a letter to the people in the rows', async () => {
  assert.deepEqual((await check(ASK, { stock: withAddress })).types, ['READ_CSV', 'FILTER', 'OUTPUT']);
});

test('a plan that ends with the email step still shows its list', async () => {
  assert.deepEqual((await check(ASK, { stock }, plan('email', false))).types, ['READ_CSV', 'FILTER', 'OUTPUT']);
});

test('someone called by name gets the list too, when there is no address column', async () => {
  assert.deepEqual((await check('Email Siti the items with fewer than 5 in stock', { stock })).types, ['READ_CSV', 'FILTER', 'OUTPUT']);
});

test('one email per person is left alone when that is what was asked', async () => {
  for (const q of ['Email each supplier about the items with fewer than 5 in stock', 'Email the suppliers whose items are below 5 in stock']) {
    assert.deepEqual((await check(q, { stock: withAddress })).types, ['READ_CSV', 'FILTER', 'EMAIL', 'OUTPUT'], q);
  }
});

test('asked for each person but there are no addresses: it stops and says so, it does not turn into a list quietly', async () => {
  const r = await check('Email each supplier about the items with fewer than 5 in stock', { stock });
  assert.equal(r.status, 'open');
  assert.ok(r.types.includes('EMAIL'));
});

test('a column with the address of that very person is used', async () => {
  const t: Table = { columns: [...stock.columns, 'manager_email'], rows: stock.rows.map(r => ({ ...r, manager_email: 'm@example.com' })) };
  assert.ok((await check('Email the manager the items with fewer than 5 in stock', { stock: t }, plan('manager_email'))).types.includes('EMAIL'));
});

test('who a request writes to', () => {
  for (const [q, who] of [[ASK, 'the purchasing manager'], ['List the items under 5 and email it to my supervisor', 'my supervisor'], ['Send the head of department the late claims', 'the head of department'],
    ['Send our finance team a list of unpaid invoices', 'our finance team'], ['Email HR the staff on leave', 'HR'], ['Email Siti the pending orders', 'Siti']] as const) {
    assert.equal(oneRecipient(q)?.who ?? null, who, q);
  }
  // Many people, or nobody.
  for (const q of ['Email each student who failed the exam about the resit', 'Send a reminder email to every customer whose invoice is overdue', 'Email the staff in HR about the training', 'Email students the exam results',
    'Email the manager of each department the late claims', 'Show the email of the purchasing manager', 'List the items with fewer than 5 in stock', 'Email the customers whose account manager is Lee',
    'Email the team members their shifts', 'Email the office staff about the leave they have left', 'Email the department heads the late claims']) {
    assert.equal(oneRecipient(q), null, q);
  }
});

test('“email” is what to do, not a column: another file with addresses is not joined to a plain list either', async () => {
  const listOnly = plan().filter(s => s.type !== 'EMAIL');
  assert.deepEqual((await check(ASK, { stock, suppliers }, listOnly)).types, ['READ_CSV', 'FILTER', 'OUTPUT']);
  // Asked for as a column, it still is one.
  assert.deepEqual((await check('Email the purchasing manager the items with fewer than 5 in stock and the email of the supplier', { stock, suppliers }, listOnly)).types, ['READ_CSV', 'TRANSFORM', 'FILTER', 'OUTPUT']);
});

// Wordings outside the list of common roles.
const LIST = ['READ_CSV', 'FILTER', 'OUTPUT'];
test('any one person counts, not only common roles', async () => {
  for (const q of ['Email the storekeeper the items with fewer than 5 in stock', 'Email the items with fewer than 5 in stock to the storekeeper', 'Email me the items with fewer than 5 in stock',
    'Send the items with fewer than 5 in stock to Dr San', 'Email our warehouse keeper every item with fewer than 5 in stock']) {
    for (const table of [stock, withAddress]) assert.deepEqual((await check(q, { stock: table })).types, LIST, q);
  }
});

test('a person called by name is not swapped for the people in the rows', async () => {
  assert.deepEqual((await check('Email Siti the items with fewer than 5 in stock', { stock: withAddress })).types, LIST);
  assert.deepEqual((await check('Email Siti the items with fewer than 5 in stock', { stock, suppliers })).types, LIST);
});

test('a named person the workflow looks up in the rows is still written to there', async () => {
  const steps = plan().map(s => (s.type === 'FILTER' ? { ...s, config: { condition: 'Supplier == "Maju"' } } : s));
  assert.ok((await check('Email Maju the items we order from them', { stock: withAddress }, steps)).types.includes('EMAIL'));
});

test('someone the rows are about is not one person: “the supplier” means the supplier of each row', async () => {
  const q = 'Send the items with fewer than 5 in stock to the supplier';
  assert.ok((await check(q, { stock: withAddress })).types.includes('EMAIL'));
  const r = await check(q, { stock });
  assert.ok(r.types.includes('EMAIL') && r.status === 'open');
  // Known from the column alone, with a word on no list.
  const t: Table = { columns: ['Lecturer', 'Hours', 'email'], rows: [{ Lecturer: 'A', Hours: '3', email: 'a@example.com' }] };
  const steps = plan().map(s => (s.type === 'FILTER' ? { ...s, config: { condition: 'Hours < 5' } } : s));
  assert.ok((await check('Email the lecturer the hours below 5', { stock: t }, steps)).types.includes('EMAIL'));
});

test('who a request writes to, in other words', () => {
  for (const [q, who] of [['Email the storekeeper the items', 'the storekeeper'], ['Email me the items', 'you'], ['Email the late claims to Puan Aminah', 'Puan Aminah'], ['Send the list to my colleague.', 'my colleague']] as const) {
    assert.equal(oneRecipient(q)?.who ?? null, who, q);
  }
  for (const q of ['For each late claim, send a note to the storekeeper', 'Email the lecturers the late claims', 'Send a reminder to the customer', 'Email the late claims to the lecturers', 'Email Staff the new rota',
    'Email the list the storekeeper made', 'Send a note to the storekeeper of each shop', 'Email the people the results', 'Change the status to paid']) {
    assert.equal(oneRecipient(q), null, q);
  }
});
