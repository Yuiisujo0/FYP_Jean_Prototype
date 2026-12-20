// Drives the real app in Edge/Chromium: build a workflow from an example. Aina uploads November's stock count and the
// reorder list she made from it by hand (items under 5 at Kuching HQ, with the item whose count is blank), presses Find
// the steps, sees that the steps give her list exactly and that blanks are kept, and runs them on December's file.
// Then an example with a row typed by hand: a close match that names the row. Then a list with one item forgotten: jwork asks
// about that item before it offers any steps, and each answer leads to its own steps.
// Needs only the frontend (npm run dev), no backend or model. Every run starts with a fresh browser profile.
// Usage: node tests/e2e-example.mjs [frontendUrl]      PHONE=1 for a 390 px wide screen
import { chromium } from 'playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const base = (process.argv[2] ?? 'http://localhost:5173/FYP_Jean_Prototype').replace(/\/$/, '');
const log = (...a) => console.log('[e2e-example]', ...a);
mkdirSync('tests/shots', { recursive: true });
const phone = !!process.env.PHONE;

const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch());
const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
const shot = name => page.screenshot({ path: `tests/shots/${name}${phone ? '-phone' : ''}.png`, fullPage: true });
const errors = [];
page.on('console', m => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', e => errors.push(e.message));

// The files as a person would have them: the two monthly counts, and the list made by hand from November's.
const csv = t => [t.columns.join(','), ...t.rows.map(r => t.columns.map(c => (/[",]/.test(r[c] ?? '') ? `"${r[c].replace(/"/g, '""')}"` : r[c] ?? '')).join(','))].join('\n');
const parse = text => {
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const columns = head.split(',');
  return { columns, rows: lines.map(l => { const cells = []; let cur = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { cells.push(cur); cur = ''; } else cur += ch; } cells.push(cur); return Object.fromEntries(columns.map((c, i) => [c, cells[i] ?? ''])); }) };
};
const nov = parse(readFileSync('src/data/demo/stock_count_nov.csv', 'utf-8'));
writeFileSync('tests/shots/Stock Count Nov.csv', readFileSync('src/data/demo/stock_count_nov.csv'));
writeFileSync('tests/shots/Stock Count Dec.csv', readFileSync('src/data/demo/stock_count_dec.csv'));
const cols = ['Item Code', 'Item Description', 'Qty On Hand'];
const reorder = nov.rows.filter(r => r['Location'] === 'Kuching HQ' && (r['Qty On Hand'] === '' || Number(r['Qty On Hand']) < 5));
writeFileSync('tests/shots/Reorder list Nov.csv', csv({ columns: cols, rows: reorder.map(r => Object.fromEntries(cols.map(c => [c, r[c]]))) }));
const typed = [...nov.rows.filter(r => r['Category'] === 'Stationery').map(r => ({ 'Item Code': r['Item Code'], Category: r['Category'] })), { 'Item Code': 'CT-9999', Category: 'Stationery' }];
writeFileSync('tests/shots/Stationery typed.csv', csv({ columns: ['Item Code', 'Category'], rows: typed }));
const stationery = nov.rows.filter(r => r['Category'] === 'Stationery');
const gone = stationery[Math.floor(stationery.length / 2)];
writeFileSync('tests/shots/Stationery short.csv', csv({ columns: cols, rows: stationery.filter(r => r !== gone).map(r => Object.fromEntries(cols.map(c => [c, r[c]]))) }));
log(`the hand-made list has ${reorder.length} rows, ${reorder.filter(r => r['Qty On Hand'] === '').length} with a blank count`);

const pickers = () => page.locator('.gx__table');
const upload = async (n, file) => {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), pickers().nth(n).getByRole('button', { name: /Upload/ }).click()]);
  await chooser.setFiles(file);
  await page.waitForFunction(i => document.querySelectorAll('.gx__table select')[i]?.value !== '', n);
};

try {
  await page.goto(`${base}/generate`);
  await page.getByRole('button', { name: 'Show an example' }).click();
  await page.locator('.gx__pick').waitFor();
  await upload(0, 'tests/shots/Stock Count Nov.csv');
  await upload(1, 'tests/shots/Reorder list Nov.csv');
  // December goes into the library too, so the steps can run on it.
  await upload(0, 'tests/shots/Stock Count Dec.csv');
  await pickers().nth(0).locator('select').selectOption({ label: 'Stock Count Nov' });
  await pickers().nth(1).locator('select').selectOption({ label: 'Reorder list Nov' });
  await page.getByRole('button', { name: 'Find the steps' }).click();
  await page.locator('.gx__found').waitFor();
  const verdict = await page.locator('.gx__verdict h2').innerText();
  log('verdict:', verdict, '|', await page.locator('.gx__verdict p').innerText());
  assert.equal(verdict, 'These steps give your example exactly');
  const steps = await page.locator('.gx__steps li').allInnerTexts();
  log('steps:', steps.join(' / '));
  assert.ok(steps.some(s => /Qty On Hand is blank/.test(s) && /Kuching HQ/.test(s)), 'the filter keeps blank counts at Kuching HQ');
  const notes = await page.locator('.gx__notes li').allInnerTexts();
  log('notes:', notes.join(' / '));
  assert.ok(notes.some(n => /keeps the row where Qty On Hand is blank/.test(n)));
  assert.equal(await page.locator('.gx__grid tbody tr').count(), reorder.length);
  await shot('example-found');

  // Run the same steps on December's file and land on the result, ready for review.
  await page.locator('.gx__use select').selectOption({ label: 'Stock Count Dec' });
  await page.getByRole('button', { name: 'Run and review' }).click();
  await page.waitForURL(/\/editor\//);
  await page.getByText(/What needs your eye/i).first().waitFor({ timeout: 15000 });
  // December has 40 rows; 6 are Kuching HQ items under 5 or with a blank count (worked out from the file by hand).
  await page.getByText(/Read 40 rows from “Stock Count Dec”: 6 in the result, 34 left out/).first().waitFor({ timeout: 15000 });
  const body = await page.locator('main').innerText();
  for (const code of ['CT-1009', 'CT-1012', 'CT-1019', 'CT-1022', 'CT-1027', 'CT-1037']) assert.ok(body.includes(code), `December result lacks ${code}`);
  log('ran on December: 40 rows read, the 6 expected items kept, review shown');
  await shot('example-december');

  // A row typed by hand: the closest steps, and the odd row named.
  await page.goto(`${base}/generate?by=example`);
  await page.locator('.gx__pick').waitFor();
  await upload(1, 'tests/shots/Stationery typed.csv');
  await pickers().nth(0).locator('select').selectOption({ label: 'Stock Count Nov' });
  await pickers().nth(1).locator('select').selectOption({ label: 'Stationery typed' });
  await page.getByRole('button', { name: 'Find the steps' }).click();
  await page.locator('.gx__found').waitFor();
  const close = await page.locator('.gx__verdict h2').innerText();
  log('typed row:', close);
  assert.match(close, new RegExp(`The closest steps give ${typed.length - 1} of your ${typed.length} rows`));
  assert.match(await page.locator('.gx__diff.is-missing').innerText(), /CT-9999/);
  assert.match(await page.locator('.gx__sent').innerText(), /The AI would receive only this/);
  assert.doesNotMatch(await page.locator('.gx__sent').innerText(), /CT-9999|Stationery"/, 'no cell value in what the AI would receive');
  await shot('example-close');

  // One item forgotten: asked about, by name, with no way to run steps until it is answered.
  await upload(1, 'tests/shots/Stationery short.csv');
  await pickers().nth(1).locator('select').selectOption({ label: 'Stationery short' });
  await page.getByRole('button', { name: 'Find the steps' }).click();
  await page.locator('.gx__found.is-asking').waitFor();
  const question = await page.locator('.gx__verdict').innerText();
  log('forgotten row:', question.replace(/\n/g, ' | '));
  assert.match(question, /Is a row missing from your example\?/);
  assert.match(question, /Category is Stationery|Stationery/);
  assert.equal(await page.locator('.gx__diff tbody tr').count(), 1);
  assert.match(await page.locator('.gx__diff').innerText(), new RegExp(gone['Item Code']));
  assert.equal(await page.getByRole('button', { name: 'Run and review' }).count(), 0, 'no steps can run before the answer');
  await shot('example-forgotten');
  await page.getByRole('button', { name: /left it out on purpose/ }).click();
  log('on purpose:', await page.locator('.gx__verdict h2').innerText(), '|', (await page.locator('.gx__steps li').allInnerTexts()).join(' / '));
  await page.getByRole('button', { name: 'Change my answer' }).click();
  await page.getByRole('button', { name: 'Yes, I forgot it' }).click();
  assert.match(await page.locator('.gx__verdict').innerText(), new RegExp(`the one you forgot[\\s\\S]*Added: ${gone['Item Code']}`));
  await shot('example-forgotten-yes');
  await page.getByRole('button', { name: 'Run and review' }).click();
  await page.waitForURL(/\/editor\//);
  await page.getByText(new RegExp(`Read 40 rows from “Stock Count Nov”: ${stationery.length} in the result`)).first().waitFor({ timeout: 15000 });
  assert.ok((await page.locator('main').innerText()).includes(gone['Item Code']), 'the forgotten item is in the result');
  log(`ran with the forgotten item: ${stationery.length} in the result`);

  assert.deepEqual(errors.filter(e => !/favicon|Failed to load resource/.test(e)), [], 'no errors in the browser console');
  log('PASS');
} catch (e) {
  await shot('example-failure').catch(() => {});
  log('FAIL', e.message);
  if (errors.length) log('console:', errors.join(' | '));
  process.exitCode = 1;
} finally {
  await browser.close();
}
