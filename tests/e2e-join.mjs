// Drives the real app in Edge: a class list joined with a file of marks. A student with a mark who is not on the class list must
// be named in the review and in the Excel report. The AI is replaced by a fixed answer; nothing it is sent may hold that name.
// Needs only the frontend (npm run dev). Usage: node tests/e2e-join.mjs      PHONE=1 for a 390 px wide screen
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const base = 'http://localhost:5173/FYP_Jean_Prototype', phone = !!process.env.PHONE;
mkdirSync('tests/shots', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
page.setDefaultTimeout(20_000);
const errors = [];
page.on('pageerror', e => errors.push(e.message));
const sent = [];
page.on('request', r => { if (r.method() === 'POST') sent.push(r.postData() ?? ''); });
await page.route('**/api/{generate,refine}', async r => {
  const steps = [['READ_CSV', { file: 'class_list' }], ['TRANSFORM', { operation: 'join marks on matric' }], ['OUTPUT', { format: 'table' }]];
  const nodes = steps.map(([type, config], i) => ({ id: `n${i}`, type, name: type, description: 'x', config }));
  const edges = nodes.slice(1).map((n, i) => ({ id: `e${i}`, source: `n${i}`, target: n.id }));
  const flow = { id: 'join-test', name: 'Marks', description: 'x', prompt: 'Add the marks to the class list', nodes, edges, createdAt: Date.now(), updatedAt: Date.now() };
  await r.fulfill({ json: { flow, nodes, valid: true, issues: [], model: 'test', elapsedMs: 1 }, headers: { 'Access-Control-Allow-Origin': '*' } });
});
const csv = (name, text) => ({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
try {
  await page.goto(`${base}/generate`);
  await page.locator('#prompt').fill('Add the marks to the class list');
  await page.locator('.gen [data-testid="prompt-file"]').setInputFiles([
    csv('class_list.csv', 'matric,name\nA101,Ali\nA102,Siti\nA103,Mei\n'), csv('marks.csv', 'matric,mark\nA101,70\nZ999,55\nA102,61\n')]);
  await page.getByRole('button', { name: 'Build it now' }).click();
  await page.waitForURL(/\/editor\//);
  await page.getByText('1 row of “marks” has no match in “class_list”, so it is not in the result.').first().waitFor();
  await page.getByText('In marks: Z999 (row 2)').first().waitFor();
  await page.screenshot({ path: `tests/shots/join-unused${phone ? '-phone' : ''}.png`, fullPage: true });
  assert.ok(sent.length, 'the AI was asked');
  assert.ok(!sent.some(s => /Z999|Siti/.test(s)), 'no name is sent');
  assert.deepEqual(errors, []);
  console.log('[e2e-join] PASS');
} catch (e) { await page.screenshot({ path: 'tests/shots/join-fail.png', fullPage: true }); console.error(errors); throw e; } finally { await browser.close(); }
