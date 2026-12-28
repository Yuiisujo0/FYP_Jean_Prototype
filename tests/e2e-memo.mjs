// Drives the real app in Edge: a memo typed in the one box on Generate, with nothing added yet. It asks for the list, builds a
// workflow from it, shows each memo, lets a detail be typed on it, and gives the Word files after approval. Then one memo without
// a list, a request that could be either, a Word template from the paperclip, and the Templates tab. The UNIMAS templates are in a
// private folder (unimas-templates), so this runs only on this computer. The hosted AI is replaced by a fixed answer, unless
// --ollama is given (a real local model).
// Usage: node tests/e2e-memo.mjs [--ollama]      PHONE=1 for a 390 px wide screen
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { readTemplate } from '../src/lib/docxTemplate.ts';

const base = 'http://localhost:5173/FYP_Jean_Prototype';
const phone = !!process.env.PHONE, ollama = process.argv.includes('--ollama');
const log = (...a) => console.log(`[e2e-memo${phone ? ' phone' : ''}]`, ...a);
mkdirSync('tests/shots', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, acceptDownloads: true });
page.setDefaultTimeout(20_000);
const shot = name => page.screenshot({ path: `tests/shots/${name}${phone ? '-phone' : ''}${ollama ? '-ollama' : ''}.png`, fullPage: true });
const errors = [];
page.on('console', m => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', e => errors.push(e.message));
let sent = '';
await page.route('**/api/memo', async r => {
  sent = r.request().postData();
  const one = { values: { student: 'Ali bin Abu', matric: '21030045', leader: 'Dr San', iris_code: 'F01/9999/2026' } };   // the code was never written
  const list = { condition: 'status == New', columns: { student: 'name', matric: 'matric_no', iris_code: 'iris_code' }, words: { leader: 'Dr San' } };
  await r.fulfill({ json: { ...(JSON.parse(sent).list ? list : one), model: 'test', elapsedMs: 1, neurons: 0 }, headers: { 'Access-Control-Allow-Origin': '*' } });
});
let changed = '';
await page.route('**/api/refine', async r => {
  changed = r.request().postData();
  const steps = [['READ_CSV', { file: 'research_assistants' }], ['FILTER', { condition: 'status == New and programme == "MSc Computer Science"' }], ['OUTPUT', { format: 'table' }]];
  await r.fulfill({ json: { nodes: steps.map(([type, config], i) => ({ id: `n${i}`, type, name: type, description: 'x', config })), valid: true, issues: [], unchanged: false, elapsedMs: 1, model: 'test' }, headers: { 'Access-Control-Allow-Origin': '*' } });
});
if (ollama) await page.addInitScript(() => localStorage.setItem('jwork.provider', JSON.stringify({ kind: 'ollama', ollamaUrl: 'http://localhost:11434', ollamaModel: 'qwen2.5:7b' })));
const blank = id => page.locator(`[data-blank="${id}"]`).first();
const memos = page.getByRole('region', { name: 'The memos' });
const wide = async where => { const px = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth); assert.ok(px <= 0, `${where} is ${px}px too wide`); };
const accept = async reason => {
  while (await page.getByLabel('Reason for accepting').count()) {
    await page.getByLabel('Reason for accepting').first().fill(reason);
    await page.getByRole('button', { name: 'Accept with this reason' }).first().click();
  }
};
const box = page.locator('#prompt'), pick = page.locator('.memo__found select');
const build = page.getByRole('button', { name: 'Build workflow' });
const approve = page.getByRole('button', { name: 'Approve result' });
const confirmAll = async () => { for (const box of await page.locator('.rv__side input[type=checkbox]').all()) if (!(await box.isChecked())) await box.check(); };

try {
  /* ---- memos from a list ---- */
  await page.goto(`${base}/generate`);
  await box.waitFor();
  await page.getByRole('link', { name: 'Show jwork' }).waitFor();
  assert.equal(await page.getByRole('main').locator('.segmented').count(), 0, 'one box, no tabs');
  await shot('memo-0-box'); await wide('the empty box');
  await box.fill('From inventory, list the items with fewer than 5 in stock');
  await page.waitForTimeout(300);
  assert.equal(await pick.count(), 0, 'a job on data shows nothing about memos');
  // Typed with an empty Data library, word for word as it was first tried.
  await box.fill('Prepare an appointment memo for each new research assistant in my list. Project leader Dr San.');
  await pick.first().waitFor();
  assert.equal(await pick.first().inputValue(), 'template_memo_lantikan.docx');
  assert.equal(await pick.nth(1).inputValue(), 'research_assistants', 'the list that comes with jwork is ready');
  assert.doesNotMatch(await page.getByRole('main').innerText(), /made[- ]up/i);
  await shot('memo-1-request'); await wide('the request');
  await build.click();
  await memos.waitFor({ timeout: 120_000 });
  if (!ollama) {
    assert.match(sent, /matric_no/);
    assert.ok(!/Nurul|25030112|Dekan|Kota Samarahan/.test(sent), 'no row and no words of the template are sent');
    log('sent to the AI:', sent.length, 'characters, no row and no template text');
  }
  assert.equal(await page.getByLabel('Which memo').locator('option').count(), 4, 'one memo for each new assistant');
  assert.match(await blank('student').innerText(), /Nurul Izzati/);
  assert.equal(await blank('leader').inputValue(), 'Dr San');
  assert.equal(await blank('faculty').inputValue(), '');
  await shot('memo-2-answer'); await wide('the memos');
  assert.ok(await approve.isDisabled(), 'cannot approve while details are missing');

  // Three details that are the same on every memo, typed once.
  for (const [id, v] of [['faculty', 'Sains Komputer dan Teknologi Maklumat'], ['extension', '3712'], ['fax', '583764']]) await blank(id).fill(v);
  await blank('student').click();
  await page.getByText('You changed a detail').waitFor();
  assert.ok(await approve.isDisabled(), 'a changed memo cannot be approved before it is checked again');
  await page.getByRole('button', { name: 'Update all 4 memos' }).click();
  await page.getByText('You changed a detail').waitFor({ state: 'detached' });
  await memos.waitFor();
  await page.getByLabel('Which memo').selectOption('2');
  assert.match(await blank('student').innerText(), /Dayang/);
  assert.match(await blank('matric').innerText(), /blank in the list/);
  assert.equal(await blank('faculty').inputValue(), 'Sains Komputer dan Teknologi Maklumat');
  await shot('memo-3-missing');
  assert.equal(await page.getByLabel('Reason for accepting').count(), 1, 'only the blank matric number is left to decide');
  await accept('Her number is not issued yet');
  await page.getByRole('heading', { name: 'Approve and download' }).waitFor();
  await page.getByText(/Tick the 3 boxes above to approve\./).waitFor();
  await shot('memo-3b-locked');
  await confirmAll();
  await page.getByLabel('Approver name').fill('Dr San');
  await approve.click();
  const all = page.getByRole('button', { name: /Download all 4 memos/ });
  await all.waitFor();
  await shot('memo-4-approved'); await wide('the approved memos');
  const [zip] = await Promise.all([page.waitForEvent('download'), all.click()]);
  const files = unzipSync(readFileSync(await zip.path()));
  log('downloaded', zip.suggestedFilename(), Object.keys(files));
  assert.equal(Object.keys(files).length, 4);
  const texts = Object.entries(files).map(([name, bytes]) => [name, readTemplate(bytes)]);
  const of = who => texts.find(([n]) => n.includes(who))[1];
  assert.match(of('Jason').text, /Nama Pelajar: Jason Lau Kah Seng dan No Matrik: 25030147/);
  assert.match(of('Jason').text, /Kod Projek iRIS : F08\/2231\/2026/);
  assert.equal(of('Jason').text.match(/Fakulti Sains Komputer dan Teknologi Maklumat/g).length, 2);
  assert.ok(of('Dayang').fields.some(f => /No Matrik$/.test(f.label)), 'the blank matric number stays a blank in Word');
  assert.ok(!texts.some(([n]) => /Melissa/.test(n)), 'the one already appointed gets no memo');

  // One Email button, for the same zip and not for the Excel report. The link is stopped, so no website opens.
  await page.getByRole('button', { name: 'Email', exact: true }).click();
  const outlook = page.getByRole('group', { name: 'Where to write the email' }).getByRole('link', { name: 'Outlook' });
  const mail = new URL(await outlook.getAttribute('href')).searchParams;
  assert.equal(mail.get('subject'), 'Permohonan Lantikan Pembantu Penyelidik Siswazah (GRA)');
  assert.match(mail.get('body'), /attached 4 memos \(Permohonan Lantikan.*\.zip\)/);
  assert.doesNotMatch(mail.get('body'), /approved|Nurul|Jason|Dayang|Hafiz/i);
  await outlook.evaluate(a => a.addEventListener('click', e => e.preventDefault()));
  const [mailed] = await Promise.all([page.waitForEvent('download'), outlook.click()]);
  assert.equal(mailed.suggestedFilename(), zip.suggestedFilename());
  await page.getByText(/a draft is open in Outlook/).waitFor();
  await page.getByRole('button', { name: 'Email', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `tests/shots/memo-4b-email${phone ? '-phone' : ''}.png` }); await wide('the email choices');
  // What else to send: the documents the memo says are enclosed, read from the template.
  const encl = page.getByRole('region', { name: 'Documents to attach' });
  assert.match(await encl.innerText(), /Also attach these 5 documents, for each of the 4 memos/);
  assert.equal(await encl.getByRole('listitem').count(), 5);
  assert.match(await encl.innerText(), /Latest registration slip\s+Slip Pendaftaran Terkini/);
  await page.getByText('Attach the file and the documents listed below').waitFor();
  await encl.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `tests/shots/memo-4c-attach${phone ? '-phone' : ''}.png` }); await wide('the documents to attach');
  const [alone] = await (async () => { await page.getByText('Download one at a time').click(); return Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Download the memo for Jason/ }).click()]); })();
  assert.match(alone.suggestedFilename(), /Jason.*\.docx$/);

  // The steps, and the approval after a reload.
  await page.reload();
  await page.getByRole('button', { name: /See how it was done/ }).click();
  await page.getByText('Fill in the memo').first().waitFor();
  if (!phone) {
    await page.locator('.react-flow__node').filter({ hasText: 'Fill in the memo' }).click();
    await page.locator('#cfg-student').waitFor();
    assert.equal(await page.locator('#cfg-student').inputValue(), '{name}');
    await shot('memo-5-steps');
  }

  /* ---- a change in words keeps the memo step ---- */
  if (!ollama) {
    await page.getByRole('button', { name: 'Result', exact: true }).or(page.getByRole('radio', { name: 'Result' })).first().click();
    await page.locator('#rv-change').fill('Only the ones doing an MSc in Computer Science');
    await page.getByRole('button', { name: 'Change', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Which memo"]')?.options.length === 2);
    assert.ok(!/MEMO|Sains Komputer/.test(changed), 'the memo step and its details are not sent');
    log('changed in words: 2 memos left');

  /* ---- one memo, no list ---- */
    await page.goto(`${base}/generate`);
    await page.locator('.gen__examples:not(.gen__history) button', { hasText: 'Appoint Ali bin Abu' }).click();
    await pick.first().waitFor();
    assert.equal(await pick.nth(1).inputValue(), '');
    await build.click();
    await memos.waitFor();
    assert.equal(await blank('student').inputValue(), 'Ali bin Abu');
    assert.equal(await blank('iris_code').inputValue(), '', 'a made-up code is left out');
    assert.equal(await blank('faculty').inputValue(), 'Sains Komputer dan Teknologi Maklumat', 'the sender is remembered');
    await blank('iris_code').fill('F08/2231/2026');
    await blank('iris_code').press('Enter');
    await page.getByRole('button', { name: 'Check it again' }).click();
    await memos.waitFor();
    await accept('The funder has no code');
    await confirmAll();
    await shot('memo-6-single'); await wide('one memo');
    await page.getByLabel('Approver name').fill('Dr San');
    await approve.click();
    const [doc] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download the memo (Word)' }).click()]);
    const made = readTemplate(readFileSync(await doc.path()));
    assert.match(made.text, /Nama Pelajar: Ali bin Abu dan No Matrik: 21030045/);
    assert.deepEqual(made.fields.map(f => f.id).sort(), ['funder_code', 'reference']);

    /* ---- a memo with boxes to tick for what is enclosed ---- */
    await page.goto(`${base}/generate`);
    await box.fill('Move RM 3,000 from vote 21000 to vote 27000. Project leader Dr San.');
    await pick.first().waitFor();
    await build.click();
    await memos.waitFor();
    await page.getByText('No box is ticked for the documents you send with this memo').waitFor();
    await page.getByRole('checkbox', { name: /Salinan Lejer/ }).check();
    await page.getByText('No box is ticked').waitFor({ state: 'detached' });
    const again = page.getByRole('button', { name: 'Check it again' });
    if (await again.count()) await again.click();
    await again.waitFor({ state: 'detached' });
    await accept('Details to follow by hand');
    await confirmAll();
    await page.getByLabel('Approver name').fill('Dr San');
    await approve.click();
    assert.match(await encl.innerText(), /Also attach this document/);
    assert.match(await encl.innerText(), /Copy of the latest ledger[\s\S]*You ticked it on the memo/);
    await encl.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `tests/shots/memo-6b-ticked${phone ? '-phone' : ''}.png` });
    const [moved] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download the memo (Word)' }).click()]);
    const inWord = readTemplate(readFileSync(await moved.path())).text;
    assert.match(inWord, /\u2713 Salinan Lejer terkini/, 'the tick is in the Word file');
    assert.equal(inWord.match(/\u2713/g).length, 1);

    /* ---- the library ---- */
    await page.goto(`${base}/knowledge?tab=templates`);
    await page.getByText('Ready to use').first().waitFor();
    assert.equal(await page.locator('.kb__row').count(), 10);
    await shot('memo-7-library'); await wide('the template library');
    await page.getByRole('button', { name: 'Write this memo' }).click();
    await pick.first().waitFor();
    assert.ok(await build.isEnabled(), 'a template chosen in the library is ready in the box');

    /* ---- the one box: no file, either kind, a list that is missing ---- */
    await page.goto(`${base}/generate`);
    await box.fill('Extend my grant for six more months');
    await page.getByText('but its file is not here yet and needs staff access').waitFor();
    assert.ok(await build.isDisabled(), 'no second-best template is used without a word');
    await shot('memo-8-elsewhere');
    await box.fill('the new research assistants in my list');
    await page.waitForTimeout(300);
    assert.equal(await pick.count(), 0);
    await build.click();
    await page.getByText('A memo, or a list?').waitFor();
    await shot('memo-9-ask'); await wide('the question');
    const before = page.url();
    await page.getByRole('button', { name: 'Write a memo' }).click();
    await memos.waitFor();
    assert.notEqual(page.url(), before, 'one click builds it as a memo');

    await page.goto(`${base}/generate`);
    await box.fill('Write a virement memo for each urgent grant change in my list');
    await pick.first().waitFor();
    await build.click();
    await page.getByText('None of your lists looks right for this').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Use the research assistant list' }).count(), 0, 'the ready list is not offered for another kind of memo');
    await page.getByRole('button', { name: 'Not a memo? Make a list from my data' }).click();
    assert.equal(await pick.count(), 0);
    await page.getByRole('button', { name: /Write a memo instead/ }).click();
    await pick.first().waitFor();

    // A list of their own that does not fit: jwork asks, and does not write memos to the people of its own list unless told to.
    const appoint = 'Prepare an appointment memo for each new research assistant in my list. Project leader Dr San.';
    await page.evaluate(() => new Promise(done => { const r = indexedDB.databases(); r.then(async all => { for (const d of all) if (/data/i.test(d.name)) await new Promise(ok => { const q = indexedDB.deleteDatabase(d.name); q.onsuccess = q.onerror = q.onblocked = ok; }); done(); }); }));
    await page.goto(`${base}/generate`);
    await box.fill(appoint);
    await page.locator('.gen [data-testid="prompt-file"]').setInputFiles({ name: 'budget.csv', mimeType: 'text/csv', buffer: Buffer.from('vote,amount\n21000,500\n27000,900\n') });
    await page.getByRole('button', { name: 'Build it now' }).click();
    await page.getByText('None of your lists looks right for this').waitFor();
    await shot('memo-10-own-list');
    await page.getByRole('button', { name: 'Use the research assistant list' }).click();
    await memos.waitFor();
    assert.equal(await page.getByLabel('Which memo').locator('option').count(), 4);

    /* ---- a Word template from the paperclip, here and on the Overview ---- */
    const word = { name: 'my_own_memo.docx', mimeType: 'application/octet-stream', buffer: readFileSync('unimas-templates/template_memo_lantikan.docx') };
    await page.goto(`${base}/generate`);
    await page.locator('.gen [data-testid="prompt-file"]').setInputFiles(word);
    await page.waitForFunction(() => document.querySelector('.memo__found select')?.value === 'my_own_memo.docx');
    await page.goto(`${base}/generate`);
    await page.locator('.gen [data-testid="prompt-file"]').setInputFiles({ ...word, name: 'broken.docx', buffer: Buffer.from('not a word file') });
    await page.getByText(/broken\.docx/).waitFor();
    assert.equal(await pick.count(), 0);
  }
  assert.deepEqual(errors, []);
  log('PASS', ollama ? 'with qwen2.5:7b' : 'with a fixed answer');
} catch (e) { await shot('memo-fail'); console.error(errors); throw e; } finally { await browser.close(); }
