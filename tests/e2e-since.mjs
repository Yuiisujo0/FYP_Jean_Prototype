// Drives the real app in Edge/Chromium: a workflow approved on November's stock count runs on December's, picked from
// "Same steps on another file", and the answer says what changed since the approval, row by row.
// Needs only the frontend (npm run dev), no backend or model. Every run starts with a fresh browser profile.
// Usage: node tests/e2e-since.mjs [frontendUrl]      PHONE=1 for a 390 px wide screen
import { chromium } from 'playwright';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const base = (process.argv[2] ?? 'http://localhost:5173/FYP_Jean_Prototype').replace(/\/$/, '');
const log = (...a) => console.log('[e2e-since]', ...a);
mkdirSync('tests/shots', { recursive: true });

const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch());
const page = await browser.newPage({ viewport: process.env.PHONE ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
const shot = name => page.screenshot({ path: `tests/shots/${name}.png`, fullPage: true });
page.on('console', m => m.type() === 'error' && log('browser console error:', m.text()));
page.on('pageerror', e => log('page error:', e.message));

// The two months, under the names a person would upload them with.
copyFileSync('src/data/demo/stock_count_nov.csv', 'tests/shots/Stock_Count_Nov.csv');
copyFileSync('src/data/demo/stock_count_dec.csv', 'tests/shots/Stock_Count_Dec.csv');
const flowFile = 'tests/shots/since-flow.jwork.json';
const step = (id, type, name, config) => ({ id, type, name, description: name, config });
writeFileSync(flowFile, JSON.stringify({
  format: 'jwork.workflow', version: 1, name: 'Low stock at HQ', description: 'Items under 5 in stock at Kuching HQ',
  nodes: [
    step('a', 'READ_CSV', 'Stock count', { file: 'Stock_Count_Nov', delimiter: ',' }),
    step('b', 'FILTER', 'Under 5 at HQ', { condition: 'Qty On Hand < 5 and Location == "Kuching HQ"' }),
    step('c', 'OUTPUT', 'Table', { format: 'table' }),
  ],
}));

/** Accepts each critical exception with a reason, confirms each assumption, and approves. */
const approve = async () => {
  for (let i = 0; i < 10 && await page.locator('.review__accept textarea').count(); i++) {
    await page.locator('.review__accept textarea').first().fill('Counting these again on Monday');
    await page.getByRole('button', { name: 'Accept with this reason' }).first().click();
  }
  for (const box of await page.locator('.review__check input').all()) await box.check();
  await page.locator('.review__approve input').fill('Aina');
  await page.getByRole('button', { name: 'Approve result' }).click();
  await page.getByText(/Approved by Aina/).first().waitFor();
};

try {
  // 1. Both months in the Data library, and the workflow, reading November.
  await page.goto(`${base}/knowledge?tab=data&intro=0`);
  await page.getByText('No data yet').waitFor();
  await page.locator('input[type=file]').first().setInputFiles(['tests/shots/Stock_Count_Nov.csv', 'tests/shots/Stock_Count_Dec.csv']);
  // December looks like November, so the app asks; keep both, as a new dataset (the default).
  await page.getByText('What should happen to this file? (2 of 2)').waitFor();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('.kb__row', { hasText: 'Stock_Count_Dec' }).waitFor();
  await page.goto(`${base}/workflows`);
  await page.getByRole('button', { name: 'Import' }).click();
  await page.locator('.dropzone input[type=file]').setInputFiles(flowFile);
  await page.waitForURL(/\/editor\//);

  // 2. November runs; 4 items, 1 that cannot be checked. Approve it.
  await page.locator('.rv__table').waitFor();
  assert.equal(await page.locator('.rv__table tbody tr').count(), 4);
  assert.equal(await page.locator('.since').count(), 0, 'nothing to compare before an approval');
  await approve();
  log('November approved: 4 rows');

  // 3. The same steps on December's file, picked from the answer's own controls.
  const pick = page.locator('.rv__other select');
  await pick.waitFor();
  assert.deepEqual(await pick.locator('option').allInnerTexts(), ['another file…', 'Stock_Count_Dec']);
  await pick.selectOption('Stock_Count_Dec');
  const since = page.locator('.since');
  await since.waitFor({ timeout: 15000 });
  const text = await since.innerText();
  log(text.replace(/\s+/g, ' '));
  assert.match(text, /Since Aina approved it on/);
  assert.match(text, /Stock_Count_Nov\s*→\s*Stock_Count_Dec/);
  const lines = await since.locator('li').allInnerTexts();
  assert.equal(lines.length, 3);
  assert.match(lines[0], /Can’t check now\s*CT-1009\s*Hand Sanitiser 500ml\s*Qty On Hand is blank/);
  assert.match(lines[1], /Can’t check now\s*CT-1019[\s\S]*Qty On Hand 4 → blank/);
  assert.match(lines[2], /New in the list\s*CT-1022[\s\S]*Qty On Hand blank → 2/);
  assert.match(text, /3 the same/);
  await page.getByText(/This run reads another file, so review it and approve it again/).waitFor();
  // The totals count up and the rows settle in; then the screen shows December: 4 rows, 2 flagged.
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('.rv__table tbody tr').count(), 4);
  await shot(`since-01-december${process.env.PHONE ? '-phone' : ''}`);
  log('December: what changed since the approval is shown, row by row');

  // 4. Approving December ends the comparison: this result is now the approved one.
  await approve();
  await since.waitFor({ state: 'detached' });
  log('December approved: the comparison gives way to the new approval');
  log('all checks passed');
} catch (e) {
  await shot("since-failed").catch(() => {});
  throw e;
} finally {
  await browser.close();
}
