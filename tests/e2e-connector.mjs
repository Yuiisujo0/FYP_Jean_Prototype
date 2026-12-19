// Drives the real app in Edge/Chromium against a real connector: "Connect a database", from linking a Test database to
// switching the same workflow to Production. It starts the connector itself (backend, port 8765) on the two invented
// factory databases (backend/scripts/make_factory_demo.py), with a low row limit on a third connection so the review's
// "only the first rows were read" item can be seen. Needs the frontend running (npm run dev) and backend/.venv.
// Usage: node tests/e2e-connector.mjs [frontendUrl]
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const base = (process.argv[2] ?? 'http://localhost:5173/FYP_Jean_Prototype').replace(/\/$/, '');
const PORT = 8765;
const CONNECTOR = `http://localhost:${PORT}`;
const log = (...a) => console.log('[e2e-connector]', ...a);
mkdirSync('tests/shots', { recursive: true });

const python = resolve('backend/.venv/Scripts/python.exe');
const demo = resolve('backend/demo');
if (!existsSync(`${demo}/factory_test.db`)) spawnSync(python, ['scripts/make_factory_demo.py'], { cwd: 'backend', stdio: 'inherit' });
const count = (db, sql) => Number(spawnSync(python, ['-c', `import sqlite3,sys;print(sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchone()[0])`, db, sql]).stdout.toString().trim());
const testFails = count(`${demo}/factory_test.db`, "SELECT COUNT(*) FROM test_results WHERE result = 'FAIL'");
const prodRows = count(`${demo}/factory_production.db`, 'SELECT COUNT(*) FROM test_results');
const prodFails = count(`${demo}/factory_production.db`, "SELECT COUNT(*) FROM test_results WHERE result = 'FAIL'");
log(`test has ${testFails} failed tests; production has ${prodRows} test results, ${prodFails} failed`);

const settings = resolve('tests/shots/e2e-connections.json');
writeFileSync(settings, JSON.stringify({ connections: [
  { name: 'test', label: 'Test', type: 'sqlite', path: `${demo}/factory_test.db` },
  { name: 'production', label: 'Production', type: 'sqlite', path: `${demo}/factory_production.db`, production: true },
  { name: 'small', label: 'Small limit', type: 'sqlite', path: `${demo}/factory_production.db`, max_rows: 1000 },
] }));
const server = spawn(python, ['-m', 'uvicorn', 'app.main:app', '--port', String(PORT)], { cwd: 'backend', env: { ...process.env, JWORK_CONNECTIONS: settings }, stdio: 'ignore' });
for (let i = 0; ; i++) {
  try { if ((await fetch(`${CONNECTOR}/api/health`)).ok) break; } catch { /* starting */ }
  if (i > 60) throw new Error('The connector did not start.');
  await new Promise(r => setTimeout(r, 500));
}

const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch());
const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
const page = await context.newPage();
const shot = name => page.screenshot({ path: `tests/shots/${name}.png`, fullPage: true });
page.on('pageerror', e => log('page error:', e.message));
/** Waits for the review's account of the rows: "Read 190 rows from …: 30 in the result, 160 left out by the steps". */
async function totals(read, kept) {
  const want = `Read ${read} rows from “test_results”: ${kept} in the result, ${read - kept} left out by the steps`;
  await page.getByText(want, { exact: false }).first().waitFor({ timeout: 20000 });
}

try {
  // ---------- link the Test database ----------
  await page.goto(`${base}/knowledge?tab=data`);
  await page.getByRole('button', { name: 'Connect a database' }).first().click();
  await page.getByLabel('Connector address').fill(CONNECTOR);
  await page.getByRole('button', { name: 'Find connections' }).click();
  await page.getByText('Tables to link (6 of 6)').waitFor({ timeout: 15000 });
  assert.equal(await page.getByRole('radio', { name: /^Test/ }).isChecked(), true, 'Test is chosen first');
  const dialog = await page.locator('.modal').innerText();
  assert.ok(!dialog.includes('factory_test.db') && !dialog.includes(demo), 'the browser never sees where the database is');
  await shot('connector-1-connect');
  await page.getByRole('button', { name: 'Link 6 tables' }).click();
  await page.getByText(/Linked 6 tables/).waitFor();
  await page.locator('.kb__row', { hasText: 'test_results' }).click();
  await page.getByText('Table test_results in the Test database').waitFor();
  await page.locator('.data__table tbody tr').nth(7).waitFor();   // the first 8 rows, read for the preview
  await shot('connector-2-linked');
  log('6 tables linked from Test; the preview reads 8 rows');

  // ---------- a workflow reads the linked table ----------
  const step = (id, type, name, config) => ({ id, type, name, description: name, config });
  const flowFile = 'tests/shots/connector-flow.jwork.json';
  writeFileSync(flowFile, JSON.stringify({
    format: 'jwork.workflow', version: 1, name: 'Failed tests', description: 'List the failed tests',
    nodes: [
      step('a', 'READ_CSV', 'Read test results', { file: 'test_results' }),
      step('b', 'FILTER', 'Failed only', { condition: 'result = FAIL' }),
      step('c', 'OUTPUT', 'Show', { format: 'table' }),
    ],
  }));
  await page.goto(`${base}/workflows`);
  await page.getByRole('button', { name: 'Import' }).click();
  await page.locator('.dropzone input[type=file]').setInputFiles(flowFile);
  await page.waitForURL(/\/editor\//);
  const editorUrl = page.url();
  await page.locator('.review__totals').waitFor({ timeout: 20000 });
  await page.getByText(`The data is the table “test_results” in the Test database`, { exact: false }).first().waitFor();
  await totals(190, testFails);
  await shot('connector-3-run-test');
  log(`the workflow read Test: ${testFails} failed tests`);

  // ---------- switch to Production ----------
  await page.goto(`${base}/knowledge?tab=data`);
  await page.locator('.kb__row', { hasText: 'test_results' }).click();
  await page.getByRole('button', { name: 'Switch from Test…' }).click();
  await page.getByText(/Production has all 6 tables and every column/).waitFor({ timeout: 15000 });
  await page.getByText(/also has “shift”, which workflows do not use yet/).waitFor();
  await shot('connector-4-switch-check');
  await page.getByRole('button', { name: 'Switch 6 tables to Production' }).click();
  await page.getByText('6 tables now read from Production.').waitFor();
  await page.getByText('Table test_results in the Production database').waitFor();
  log('the check passed (Production has every table and column, plus “shift”) and 6 tables moved');

  await page.goto(editorUrl);
  await page.getByRole('button', { name: 'Run again' }).first().click().catch(() => {});
  await page.getByText(`The data is the table “test_results” in the Production database`, { exact: false }).first().waitFor({ timeout: 20000 });
  await totals(prodRows, prodFails);
  await shot('connector-5-run-production');
  log(`the same workflow, unchanged, now reads Production: ${prodFails} of ${prodRows} rows`);

  // ---------- a connection whose row limit is lower than the table ----------
  await page.goto(`${base}/knowledge?tab=data`);
  await page.locator('.kb__row', { hasText: 'test_results' }).click();
  await page.getByRole('button', { name: 'Switch from Production…' }).click();
  await page.getByRole('radio', { name: /^Small limit/ }).check();
  await page.getByText(/Small limit has all 6 tables/).waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Switch 6 tables to Small limit' }).click();
  await page.getByText('6 tables now read from Small limit.').waitFor();
  await page.goto(editorUrl);
  await page.getByRole('button', { name: 'Run again' }).first().click().catch(() => {});
  await page.getByText(new RegExp(`Only the first 1000 rows of “test_results” were read: the table has ${prodRows} rows`)).first().waitFor({ timeout: 20000 });
  await shot('connector-6-row-limit');
  log('a read cut by the row limit is a critical item in the review');

  // ---------- the connector is down ----------
  server.kill();
  await new Promise(r => setTimeout(r, 800));
  await page.goto(`${base}/knowledge?tab=data`);
  await page.locator('.kb__row', { hasText: 'units' }).click();
  await page.getByText(/Could not reach the database connector at http:\/\/localhost:8765/).waitFor({ timeout: 15000 });
  await shot('connector-7-down');
  log('with the connector stopped, the Data library says so in plain words');

  // ---------- phone width ----------
  await page.setViewportSize({ width: 420, height: 900 });
  await page.getByRole('button', { name: 'Link more tables' }).click();
  await page.locator('.modal').waitFor();
  await page.waitForTimeout(500);   // let the dialog finish opening
  await page.screenshot({ path: 'tests/shots/connector-8-phone.png' });
  log('PASS');
} catch (e) {
  await shot('connector-failure').catch(() => {});
  console.error(e);
  process.exitCode = 1;
} finally {
  server.kill();
  await browser.close();
}
