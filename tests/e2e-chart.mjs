// Drives the real app in Edge/Chromium: a grouped answer is drawn as bars; a bar opens the source rows behind it, and a
// group whose only row could not be checked still has a bar that says so.
// Needs only the frontend (npm run dev), no backend or model. Every run starts with a fresh browser profile.
// Usage: node tests/e2e-chart.mjs [frontendUrl]      PHONE=1 for a 390 px wide screen
import { chromium } from 'playwright';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const base = (process.argv[2] ?? 'http://localhost:5173/FYP_Jean_Prototype').replace(/\/$/, '');
const log = (...a) => console.log('[e2e-chart]', ...a);
mkdirSync('tests/shots', { recursive: true });
const phone = process.env.PHONE ? '-phone' : '';

const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch());
const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
const shot = name => page.screenshot({ path: `tests/shots/${name}${phone}.png`, fullPage: true });
page.on('console', m => m.type() === 'error' && !m.text().includes('ERR_CONNECTION_REFUSED') && log('browser console error:', m.text()));
page.on('pageerror', e => log('page error:', e.message));

copyFileSync('src/data/demo/stock_count_dec.csv', 'tests/shots/Stock_Count_Dec.csv');
const flowFile = 'tests/shots/chart-flow.jwork.json';
const step = (id, type, name, config) => ({ id, type, name, description: name, config });
writeFileSync(flowFile, JSON.stringify({
  format: 'jwork.workflow', version: 1, name: 'Low stock per category', description: 'How many items are under 5 in each category',
  nodes: [
    step('a', 'READ_CSV', 'Stock count', { file: 'Stock_Count_Dec', delimiter: ',' }),
    step('b', 'FILTER', 'Under 5', { condition: 'Qty On Hand < 5' }),
    step('c', 'TRANSFORM', 'Count per category', { operation: 'group by Category: count' }),
    step('d', 'OUTPUT', 'Table', { format: 'table' }),
  ],
}));

try {
  await page.goto(`${base}/knowledge?tab=data&intro=0`);
  await page.getByText('No data yet').waitFor();
  await page.locator('input[type=file]').first().setInputFiles('tests/shots/Stock_Count_Dec.csv');
  await page.locator('.kb__row', { hasText: 'Stock_Count_Dec' }).waitFor();
  await page.goto(`${base}/workflows`);
  await page.getByRole('button', { name: 'Import' }).click();
  await page.locator('.dropzone input[type=file]').setInputFiles(flowFile);
  await page.waitForURL(/\/editor\//);

  // 1. The answer is drawn: a bar per category, IT Accessories among them though the table has no row for it.
  const chart = page.locator('figure.chart');
  await chart.waitFor();
  assert.match(await chart.locator('figcaption').innerText(), /count by Category/);
  const names = await chart.locator('.chart__name').allInnerTexts();
  log('bars:', names.join(', '));
  assert.ok(names.includes('IT Accessories'));
  assert.equal(await page.locator('.rv__table tbody tr', { hasText: 'IT Accessories' }).count(), 0);
  assert.match(await chart.locator('.chart__foot').innerText(), /2 rows could not be checked/);
  await page.waitForTimeout(700);
  await shot('chart-01-bars');

  // 2. A bar opens its rows; Cleaning has rows and one it could not check.
  await chart.getByRole('button', { name: /^Cleaning:/ }).click();
  const behind = chart.locator('.chart__behind');
  await behind.waitFor();
  assert.match(await behind.innerText(), /Row 9 · CT-1009 · Hand Sanitiser 500ml/);
  assert.match(await behind.innerText(), /Qty On Hand is blank: not counted in this bar/);
  const rows = await behind.locator('tbody tr').count();
  const value = Number((await chart.getByRole('button', { name: /^Cleaning:/ }).locator('.chart__value').innerText()).trim());
  assert.equal(rows, Math.min(value, 8), 'one source row per item counted');
  await shot('chart-02-cleaning');
  log(`Cleaning: ${value} items, ${rows} source rows shown, 1 not checked`);

  // 3. IT Accessories: nothing counted, one row that could not be checked.
  await chart.getByRole('button', { name: /^IT Accessories:/ }).click();
  assert.match(await behind.innerText(), /IT Accessories\s*no rows in the result/);
  assert.match(await behind.innerText(), /Row 19 · CT-1019 · USB-C Charger 65W/);
  await page.getByRole('button', { name: 'Close' }).click();
  await behind.waitFor({ state: 'detached' });
  log('IT Accessories: a bar at nothing, with the row that could not be checked');
  log('all checks passed');
} catch (e) {
  await shot('chart-failed').catch(() => {});
  throw e;
} finally {
  await browser.close();
}
