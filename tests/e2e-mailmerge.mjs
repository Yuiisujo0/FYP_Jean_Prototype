// Drives the real app in Edge/Chromium: "Email each person", from the request to one draft per person.
//   Part 1 (always): a workflow with an email step on the exam_results sample. The review must catch the blank and the
//   wrong address, nothing may be prepared before approval, and after approval each person's email opens already written.
//   Part 2 (with --ai): the same request typed on Generate, planned by Ollama (it must already be running with the model).
// No email app is opened: every click on a draft link is stopped before the browser follows it.
// Usage: node tests/e2e-mailmerge.mjs [frontendUrl] [--ai] [model]
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const withAi = args.includes('--ai');
const [baseArg, modelArg] = args.filter(a => a !== '--ai');
const base = (baseArg ?? 'http://localhost:5173/FYP_Jean_Prototype').replace(/\/$/, '');
const model = modelArg ?? 'qwen2.5:7b';
const log = (...a) => console.log('[e2e-mailmerge]', ...a);
mkdirSync('tests/shots', { recursive: true });

const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch());
const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
const page = await context.newPage();
const shot = name => page.screenshot({ path: `tests/shots/${name}.png`, fullPage: true });
page.on('pageerror', e => log('page error:', e.message));
const REQUEST = 'Email each student who scored below 50 in the exam about the resit';

/** Settles the review: each critical item accepted with a reason, each assumption ticked. */
async function settle() {
  for (let i = 0; i < 6 && await page.locator('.review__accept textarea').count(); i++) {
    await page.locator('.review__accept textarea').first().fill('Will contact this student by phone');
    await page.getByRole('button', { name: 'Accept with this reason' }).first().click();
  }
  for (const box of await page.locator('.review__check input').all()) await box.check();
}

try {
  // ---------- Part 1: the step itself ----------
  await page.goto(`${base}/generate`);
  await page.getByRole('button', { name: 'Add sample data' }).first().click();
  await page.getByText(/Added \d+ sample datasets?/).waitFor({ timeout: 15000 });

  const flowFile = 'tests/shots/mailmerge-flow.jwork.json';
  const step = (id, type, name, config) => ({ id, type, name, description: name, config });
  writeFileSync(flowFile, JSON.stringify({
    format: 'jwork.workflow', version: 1, name: 'Resit emails', description: REQUEST,
    nodes: [
      step('a', 'READ_CSV', 'Read exam results', { file: 'exam_results' }),
      step('b', 'FILTER', 'Below 50', { condition: 'score < 50' }),
      step('c', 'EMAIL', 'Email each person', { to: 'email', subject: 'Resit for {course}', body: 'Dear {student_name},\n\nYour score for {course} was {score}. Please register for the resit.' }),
      step('d', 'OUTPUT', 'Show', { format: 'table' }),
    ],
  }));
  await page.goto(`${base}/workflows`);
  await page.getByRole('button', { name: 'Import' }).click();
  await page.locator('.dropzone input[type=file]').setInputFiles(flowFile);
  await page.waitForURL(/\/editor\//);
  // Only reading, filtering and filling in emails: it runs by itself and opens on the result.
  await page.locator('.review__totals').waitFor({ timeout: 20000 });

  // Before approval: two rows flagged, the first email shown, no draft link anywhere.
  await page.getByText(/1 row has no address in “email”/).first().waitFor();
  await page.getByText(/“farid\.ismail\.example\.com”/).first().waitFor();
  await page.getByText('Approving prepares 5 emails, one per person.').waitFor();
  await page.getByText('See the first email').click();
  await page.getByText('Dear Aina Rahman,', { exact: false }).first().waitFor();
  assert.equal(await page.locator('a[href*="outlook.office.com"], a[href*="mail.google.com"], a[href^="mailto:"]').count(), 0, 'no draft before approval');
  await shot('mailmerge-1-review');
  log('review catches the blank and the wrong address; the first email is shown; nothing is prepared yet');

  await settle();
  await page.locator('.review__approve input').first().fill('Jean (test)');
  await page.getByRole('button', { name: 'Approve result' }).click();
  await page.getByText(/The 5 emails are ready below/).waitFor();

  // After approval: one draft per person, Outlook first, each filled in from that person's row.
  const list = page.locator('.mail__list li');
  assert.equal(await list.count(), 5);
  assert.equal(await page.getByRole('button', { name: 'Outlook', exact: true }).first().getAttribute('aria-pressed'), 'true', 'Outlook is the default');
  const first = new URL(await list.first().getByRole('link').getAttribute('href'));
  assert.equal(first.host, 'outlook.office.com');
  assert.equal(first.searchParams.get('to'), 'aina.rahman@example.com');
  assert.equal(first.searchParams.get('subject'), 'Resit for Database Systems');
  assert.equal(first.searchParams.get('body'), 'Dear Aina Rahman,\n\nYour score for Database Systems was 38. Please register for the resit.');
  const recipients = await page.locator('.mail__who b').allTextContents();
  assert.ok(!recipients.some(r => /farid|^$/.test(r)), 'no email for the wrong or blank address');

  // Clicking opens the next person's email and ticks them off. The browser is stopped from following the link.
  for (const a of await page.locator('.mail a').all()) await a.evaluate(el => el.addEventListener('click', e => e.preventDefault()));
  const next = page.getByRole('link', { name: /Open the next email \(1 of 5\)/ });
  assert.equal(await next.getAttribute('target'), '_blank');
  await next.click();
  await page.getByText('1 of 5 opened').waitFor();
  await page.getByRole('link', { name: /Open the next email \(2 of 5\)/ }).waitFor();
  await page.getByRole('button', { name: 'Gmail', exact: true }).first().click();
  const gmail = new URL(await list.nth(1).getByRole('link').getAttribute('href'));
  assert.equal(gmail.host, 'mail.google.com');
  assert.equal(gmail.searchParams.get('to'), 'nurul.huda@example.com');
  await shot('mailmerge-2-approved');
  log('after approval: 5 drafts, Outlook by default, each written from its own row; ticks count up');

  await page.setViewportSize({ width: 420, height: 900 });
  await shot('mailmerge-3-phone');
  await page.setViewportSize({ width: 1500, height: 950 });

  // ---------- Part 2: the AI plans the step from the request ----------
  if (withAi) {
    await page.goto(`${base}/settings?tab=model`);
    await page.getByRole('button', { name: 'Ollama', exact: true }).click();
    await page.getByLabel('Ollama model').fill(model);
    await page.goto(`${base}/generate`);
    await page.locator('#prompt').fill(REQUEST);
    await page.getByRole('button', { name: /build workflow/i }).click();
    await page.waitForURL(/\/editor\//, { timeout: 300000 });
    await page.locator('.review__totals, .noanswer').first().waitFor({ timeout: 120000 });
    await page.getByRole('button', { name: 'How it was done', exact: true }).click();
    await page.waitForTimeout(800);
    const id = page.url().split('/editor/')[1].split(/[?#]/)[0];
    const steps = await page.evaluate(id => {
      const flows = JSON.parse(localStorage.getItem('jwork.flows.v1') ?? '[]');
      return (flows.find(f => f.id === id)?.nodes ?? []).map(n => ({ type: n.type, config: n.config }));
    }, id);
    log('the AI planned:', JSON.stringify(steps));
    await shot('mailmerge-4-ai');
    const email = steps.find(s => s.type === 'EMAIL');
    assert.ok(email, 'the AI added an email step');
    assert.equal(email.config.to, 'email');
    log('PASS (with the AI)');
  } else {
    log('PASS');
  }
} catch (e) {
  await shot('mailmerge-fail').catch(() => {});
  throw e;
} finally {
  await browser.close();
}
