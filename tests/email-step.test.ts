// The "Email each person" step: one email per row, filled in from that row, planned by the run and never sent by jwork.
// The review catches rows that cannot get an email. Run with: node --test tests/email-step.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { carryOut, runFlow, type RunContext } from '../src/lib/engine.ts';
import { explainStep } from '../src/lib/explain.ts';
import { fillTemplate, placeholders, unknownPlaceholders } from '../src/lib/mailMerge.ts';
import { assumptionsFor, reviewGate } from '../src/lib/review.ts';
import { parseCsv } from '../src/lib/tables.ts';
import { reportSheets } from '../src/lib/xlsx.ts';
import type { PlannedEmails, Step } from '../src/types.ts';

const exam = parseCsv(readFileSync(new URL('../src/data/samples/exam_results.csv', import.meta.url), 'utf8'));
const ctx: RunContext = {
  listDatasets: async () => [{ id: 1, name: 'exam_results', filename: 'exam_results.csv' }],
  loadDataset: async () => exam,
  fetchJson: async () => [],
  today: '2026-12-13',
};
const step = (id: string, type: string, config: Record<string, string>): Step => ({ id, type, name: type, description: '', config });
const quiet = () => {};
const flow = (email: Record<string, string>) => [
  step('r', 'READ_CSV', { file: 'exam_results' }),
  step('f', 'FILTER', { condition: 'score < 50' }),
  step('e', 'EMAIL', email),
  step('o', 'OUTPUT', { format: 'table' }),
];
const RESIT = { to: 'email', subject: 'Resit for {course}', body: 'Dear {student_name},\n\nYour score for {course} was {score}.' };
const emailsOf = (actions: unknown[] | undefined) => (actions ?? []).find(a => (a as PlannedEmails).kind === 'email') as PlannedEmails | undefined;

test('templates: names in braces, {{name}} too, matched with capitals and spaces ignored', () => {
  const cols = ['student_name', 'score'];
  assert.deepEqual(placeholders('Hi {Student Name}, {{score}} and {score} again'), ['Student Name', 'score']);
  assert.equal(fillTemplate('Hi {Student Name}, you got {{ score }}.', { student_name: 'Aina', score: '38' }, cols), 'Hi Aina, you got 38.');
  assert.deepEqual(unknownPlaceholders('{scor} {score}', cols), ['scor']);
  // A blank cell becomes nothing; text without braces is left as it is.
  assert.equal(fillTemplate('Score: {score}. Thanks', { student_name: 'A', score: '' }, cols), 'Score: . Thanks');
});

test('one email per failing student, filled in from their own row, and nothing is sent', async () => {
  const result = await runFlow(flow(RESIT), ctx, quiet);
  assert.equal(result.rows.length, 7);                    // every row below 50 stays in the result
  const batch = emailsOf(result.actions)!;
  assert.equal(batch.column, 'email');
  assert.equal(batch.messages.length, 5);                 // one blank address and one that is not an address get none
  const aina = batch.messages[0];
  assert.equal(aina.to, 'aina.rahman@example.com');
  assert.equal(aina.subject, 'Resit for Database Systems');
  assert.equal(aina.body, 'Dear Aina Rahman,\n\nYour score for Database Systems was 38.');
  assert.deepEqual(aina.rows, [1]);                       // the source row it comes from
  assert.match(result.trace.find(t => t.stepId === 'e')!.message, /Will prepare 5 emails, one per person, when you approve/);

  // Approving sends nothing: the emails stay for the person to open.
  const done = await carryOut(result.actions!, { saveTable: async () => { throw new Error('nothing may be saved'); } });
  assert.match(done[0].message, /5 emails ready to open, one per person/);
});

test('the review flags a blank and a wrong address as critical, and asks to confirm the emails', async () => {
  const result = await runFlow(flow(RESIT), ctx, quiet);
  const blank = result.exceptions.find(e => e.kind === 'no_email')!;
  const bad = result.exceptions.find(e => e.kind === 'bad_email')!;
  assert.equal(blank.severity, 'critical');
  assert.deepEqual(blank.rows, [8]);                      // Hafiz Osman
  assert.match(blank.message, /1 row has no address in “email”, so no email will be prepared for it/);
  assert.deepEqual(bad.rows, [6]);                        // Farid Ismail
  assert.match(bad.message, /“farid\.ismail\.example\.com”/);

  const steps = flow(RESIT);
  const assumptions = assumptionsFor(steps, result);
  const said = assumptions.find(a => a.id === 'e:email')!;
  assert.match(said.text, /5 emails, one for each person in the result, to the address in “email”/);
  const gate = reviewGate(result, assumptions, { accepted: {}, confirmed: {} });
  assert.equal(gate.canApprove, false);
  assert.equal(gate.openCritical.length, 2);
  const ok = reviewGate(result, assumptions, {
    accepted: { [blank.id]: 'Will phone Hafiz', [bad.id]: 'Will ask Farid for his address' },
    confirmed: Object.fromEntries(assumptions.map(a => [a.id, true])),
  });
  assert.equal(ok.canApprove, true);
});

test('a preview fills nothing in, and a message naming a column that does not exist stops the run', async () => {
  const preview = await runFlow(flow(RESIT), ctx, quiet, { dryRun: true });
  assert.equal(preview.actions, undefined);
  assert.match(preview.trace.find(t => t.stepId === 'e')!.message, /Would prepare 5 emails, one per person \(nothing is sent in a preview\)/);

  await assert.rejects(runFlow(flow({ ...RESIT, body: 'Dear {name}, your mark was {marks}.' }), ctx, quiet),
    /uses \{name\}, \{marks\}, but those are not columns\. Available columns: student_id, student_name, email, course, score/);
  await assert.rejects(runFlow(flow({ ...RESIT, to: 'mail' }), ctx, quiet), /There is no column “mail”/);
});

test('the same address on two rows is a warning: that person gets two emails', async () => {
  const twice = { columns: ['name', 'email'], rows: [{ name: 'A', email: 'a@example.com' }, { name: 'B', email: 'A@example.com ' }, { name: 'C', email: 'c@example.com' }] };
  const result = await runFlow([step('r', 'READ_CSV', { file: 't' }), step('e', 'EMAIL', { to: 'email', subject: 'Hi {name}', body: 'Hello' }), step('o', 'OUTPUT', { format: 'table' })],
    { ...ctx, listDatasets: async () => [{ id: 1, name: 't', filename: 't.csv' }], loadDataset: async () => twice }, quiet);
  const same = result.exceptions.find(e => e.kind === 'same_email')!;
  assert.equal(same.severity, 'warning');
  assert.deepEqual(same.rows, [1, 2]);
  assert.equal(emailsOf(result.actions)!.messages.length, 3);
});

test('the report lists who gets which email, and the method explains that nothing is sent', async () => {
  const steps = flow(RESIT);
  const result = await runFlow(steps, ctx, quiet);
  const sheets = reportSheets({
    flowName: 'Resit emails', request: '', steps, result, assumptions: assumptionsFor(steps, result),
    decisions: { accepted: {}, confirmed: {} }, approval: null, checks: [], madeAt: new Date(0),
  });
  const emails = sheets.find(s => s.name === 'Emails')!;
  assert.deepEqual(emails.rows[3], ['Source row', 'To', 'Subject', 'Message']);
  assert.deepEqual(emails.rows[4].slice(0, 3), [1, 'aina.rahman@example.com', 'Resit for Database Systems']);
  assert.equal(emails.rows.length, 4 + 5);
  assert.match(explainStep(steps[2]), /Nothing is sent: after approval each opens as a draft that you send yourself/);
});
