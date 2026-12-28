// "Write a memo" as a workflow: the step that fills a template from a list, the checks on what the AI planned, and the review.
// The template and the people are made up.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import type { MemoField, Template } from '../src/lib/docxTemplate.ts';
import { carryOut, runFlow, type RunContext } from '../src/lib/engine.ts';
import { explainStep } from '../src/lib/explain.ts';
import { aboutTheList, asksForList, blanksToAsk, buildMemoFlow, columnFor, fillFrom, listFor, memoFlow, originOf, pickList } from '../src/lib/memoFlow.ts';
import { assumptionsFor, reviewGate, tableHash } from '../src/lib/review.ts';
import { parseCsv } from '../src/lib/tables.ts';
import { whyNoAnswer } from '../src/lib/whyNoAnswer.ts';
import { validateWorkflow } from '../src/lib/validate.ts';
import { contract } from '../src/pipeline/contract.ts';
import { memoPlanMessages, planMemoList, readMemoPlan } from '../src/pipeline/memo.ts';
import type { PlannedMemos, RunResult, Step } from '../src/types.ts';
import { handle, parseMemoBody, resetRateLimit, type Env } from '../worker/src/index.ts';

const f = (id: string, english: string, more: Partial<MemoField> = {}): MemoField => ({ id, label: english, english, kind: 'text', optional: false, personal: false, ...more });
const FIELDS = [
  f('faculty', 'Faculty', { personal: true }), f('reference', 'Reference number', { optional: true }), f('date', 'Date of the memo', { kind: 'date' }),
  f('student', 'Student name'), f('matric', 'Matric number'), f('leader', 'Project leader', { personal: true }), f('iris_code', 'iRIS project code'),
];
const TEMPLATE = { subject: 'Lantikan Pembantu Penyelidik', fields: FIELDS } as Template;
const LIST = parseCsv(readFileSync('src/data/samples/research_assistants.csv', 'utf-8'));
const DATASETS = [
  { id: 1, name: 'inventory', filename: 'inventory.csv', columns: ['item', 'stock', 'supplier'] },
  { id: 2, name: 'research_assistants', filename: 'research_assistants.csv', columns: LIST.columns },
];
const ctx = (today = '2026-12-28'): RunContext => ({
  listDatasets: async () => DATASETS, loadDataset: async () => LIST, fetchJson: async () => null, today,
  loadTemplate: async name => { if (name !== 'ra.docx') throw new Error('No such template.'); return TEMPLATE; },
});
const REQUEST = 'Prepare an appointment memo for each new research assistant in my list. Project leader Dr San.';
const run = (steps: Step[], dryRun = false, today?: string) => runFlow(steps, ctx(today), () => {}, { dryRun });
const memosOf = (r: RunResult) => r.actions!.find(a => a.kind === 'memo') as PlannedMemos;
const test1 = async (steps: Step[]) => { try { return { result: await run(steps, true) }; } catch (e) { return { error: (e as Error).message }; } };
const PLAN = { condition: 'status == New', columns: { student: 'name', matric: 'matric_no' }, words: { leader: 'Dr San' } };
const build = (plan = PLAN, saved: Record<string, string> = {}, request = REQUEST) =>
  buildMemoFlow({ request, template: { name: 'ra.docx', fields: FIELDS }, list: DATASETS[1], saved }, { read: async () => ({}), plan: async () => plan, test: test1 });

test('a request for memos from a list becomes read, filter, fill in, output', async () => {
  const flow = await build();
  assert.deepEqual(flow.nodes.map(n => n.type), ['READ_CSV', 'FILTER', 'MEMO', 'OUTPUT']);
  const { config } = flow.nodes[2];
  assert.equal(config.student, '{name}');
  assert.equal(config.iris_code, '{iris_code}', 'a column that is plainly the blank is used although the AI left it out');
  assert.equal(config.leader, 'Dr San');
  assert.equal(config.date, '{today}');
  assert.ok(!('faculty' in config));
  assert.deepEqual(validateWorkflow(flow.nodes, flow.edges).filter(i => i.level === 'ERROR'), []);
  assert.match(explainStep(flow.nodes[2]), /one memo for each row \(.*student from \{name\}/);
});

test('one memo for each row left, and a blank matric number stops the approval', async () => {
  const flow = await build(PLAN, { faculty: 'Sains Komputer' });
  const r = await run(flow.nodes);
  const { memos, single } = memosOf(r);
  assert.equal(single, false);
  assert.deepEqual(memos.map(m => m.title), ['Nurul Izzati binti Hamdan', 'Jason Lau Kah Seng', 'Dayang Nor Amira binti Awang', 'Hafiz bin Rosli']);
  assert.ok(!memos.some(m => /Melissa/.test(m.title)), 'someone already appointed gets no memo');
  assert.deepEqual(memos[0].values, { faculty: 'Sains Komputer', date: '28 Disember 2026', student: 'Nurul Izzati binti Hamdan', matric: '25030112', leader: 'Dr San', iris_code: 'F08/2231/2026' });
  assert.ok(!('matric' in memos[2].values), 'nothing is made up for the blank cell');
  const blanks = r.exceptions.filter(e => e.kind === 'memo_blank');
  assert.equal(blanks.length, 1);
  assert.deepEqual(blanks[0].rows, [4]);
  assert.equal(blanks[0].severity, 'critical');
  const assumptions = assumptionsFor(flow.nodes, r);
  assert.match(assumptions.find(a => /4 memos/.test(a.text))!.text, /Project leader “Dr San”/);
  assert.equal(reviewGate(r, assumptions, { accepted: {}, confirmed: Object.fromEntries(assumptions.map(a => [a.id, true])) }).canApprove, false);
  assert.ok(r.register!.balanced);
});

test('blanks nothing answers are one question, and optional ones are not asked about', async () => {
  const r = await run((await build()).nodes);
  const e = r.exceptions.find(x => x.kind === 'memo_blank' && !x.rows.length)!;
  assert.match(e.message, /1 blank still has nothing in it on every memo: Faculty/);
  assert.doesNotMatch(e.message, /Reference/);
});

test('the preview makes nothing, and approval only says the files are ready', async () => {
  const { nodes } = await build();
  assert.equal((await run(nodes, true)).actions, undefined);
  const r = await run(nodes);
  const done = await carryOut(r.actions!, { saveTable: async () => { throw new Error('nothing is saved'); } });
  assert.match(done[0].message, /4 memos ready to download/);
});

test('one memo without a list', async () => {
  const flow = await buildMemoFlow({ request: 'Appoint Ali bin Abu, matric 21030045', template: { name: 'ra.docx', fields: FIELDS }, list: null, saved: {} },
    { read: async () => ({ student: 'Ali bin Abu', matric: '21030045', iris_code: 'F01/9999/2026' }), plan: async () => PLAN, test: test1 });
  assert.deepEqual(flow.nodes.map(n => n.type), ['INPUT', 'MEMO', 'OUTPUT']);
  assert.ok(!('iris_code' in flow.nodes[1].config), 'a code the person never wrote is left out');
  assert.match(flow.checks!.at(-1)!.detail, /F01\/9999\/2026.*did not write/);
  const r = await run(flow.nodes);
  assert.equal(memosOf(r).memos.length, 1);
  assert.equal(whyNoAnswer(flow.nodes, DATASETS), null, 'it needs no table, so it is not reported as having no answer');
  assert.ok(memosOf(r).single);
  assert.equal(r.register, null);
  assert.equal(r.rows.find(x => x.Blank === 'Matric number')!['Filled in with'], '21030045');
  assert.equal(r.lineage.length, r.rows.length);
});

test('a filter that finds nobody is corrected before the workflow is shown', async () => {
  let calls = 0;
  const flow = await buildMemoFlow({ request: REQUEST, template: { name: 'ra.docx', fields: FIELDS }, list: DATASETS[1], saved: {} }, {
    read: async () => ({}), test: test1,
    plan: async () => { calls++; return { ...PLAN, condition: calls === 1 ? 'programme == Pending' : 'status == New' }; },
  });
  assert.equal((await run(flow.nodes)).register!.kept, 4);
});

test('a wrong column or a missing template stops with the reason', async () => {
  const bad = memoFlow('x', 'ra.docx', { student: '{nama_penuh}' }, (await build()).nodes.slice(0, 2));
  await assert.rejects(run(bad.nodes), /\{nama_penuh\}, but that is not a column/);
  await assert.rejects(run(memoFlow('x', 'gone.docx', {}, null).nodes), /No such template/);
  await assert.rejects(run(memoFlow('x', 'ra.docx', { student: '{name}' }, null).nodes), /reads no list/);
});

test("an approval of today's memos does not count for tomorrow's", async () => {
  const { nodes } = await build();
  const [a, same, b] = await Promise.all([run(nodes), run(nodes), run(nodes, false, '2026-12-29')]);
  assert.equal(await tableHash(a), await tableHash(same));
  assert.notEqual(await tableHash(a), await tableHash(b));
  assert.equal(await tableHash({ columns: a.columns, rows: a.rows }), await tableHash({ ...a, actions: [] }), 'other results keep the fingerprint they had');
});

test("the sender's faculty is never taken from the list, and the person's words come before a column", () => {
  const columns = ['name', 'matric_no', 'faculty', 'leader'];
  const { config } = fillFrom(FIELDS, REQUEST, { columns: { faculty: 'faculty', leader: 'leader' }, words: { leader: 'Dr San', student: 'research assistant' } }, columns, {});
  assert.ok(!('faculty' in config));
  assert.equal(config.leader, 'Dr San');
  assert.equal(config.student, '{name}');
  assert.equal(columnFor(FIELDS[4], ['No Matrik']), 'No Matrik');
  assert.equal(columnFor(FIELDS[3], ['item', 'stock']), undefined);
});

test('a column that plainly belongs to one blank is not used for another, and a date only comes from a date', () => {
  const plan = { columns: { date: 'iris_code', leader: 'status' }, words: {} };
  const { config } = fillFrom(FIELDS, 'x', plan, LIST.columns, {});
  assert.equal(config.date, '{today}');
  assert.equal(config.iris_code, '{iris_code}');
  assert.equal(fillFrom(FIELDS, 'x', { columns: { date: 'programme' }, words: {} }, LIST.columns, {}).config.date, '{today}');
  assert.equal(fillFrom(FIELDS, 'x', { columns: { date: 'memo_date' }, words: {} }, ['name', 'memo_date'], {}).config.date, '{memo_date}');
});

test('a table with spare rows takes each column once, and the AI is asked only what the column names do not say', () => {
  const vote = [f('from_vote_1', 'From vote (row 1)'), f('approved_1', 'Approved amount (RM) (row 1)', { kind: 'money' }), f('from_vote_2', 'From vote (row 2)', { optional: true })];
  const { config } = fillFrom(vote, 'x', { columns: { from_vote_1: 'from_vote', from_vote_2: 'from_vote' }, words: {} }, ['from_vote', 'approved_amount'], {});
  assert.deepEqual(config, { from_vote_1: '{from_vote}', approved_1: '{approved_amount}' });
  assert.deepEqual(blanksToAsk(FIELDS, LIST.columns).map(b => b.id), ['faculty', 'date', 'leader', 'iris_code']);
  assert.equal(blanksToAsk(FIELDS, null).length, FIELDS.length);
});

test('the list is found from the request, and one memo is not mistaken for a list', () => {
  assert.equal(pickList(REQUEST, DATASETS, FIELDS)?.name, 'research_assistants');
  assert.equal(pickList('Sediakan memo lantikan untuk setiap pembantu penyelidik baharu', DATASETS, FIELDS)?.name, 'research_assistants');
  assert.equal(pickList('Appoint Ali bin Abu as research assistant', DATASETS, FIELDS), null);
  assert.equal(pickList('Write a memo for each visitor', [DATASETS[0]], FIELDS), null);
});

test('where a value came from, for the colours', () => {
  const [faculty, , date, student, , leader] = FIELDS;
  assert.equal(originOf('{today}', date, REQUEST, {}), 'today');
  assert.equal(originOf('{name}', student, REQUEST, {}), 'list');
  assert.equal(originOf('Dr San', leader, REQUEST, {}), 'yours');
  assert.equal(originOf('Sains', faculty, REQUEST, { faculty: 'Sains' }), 'saved');
  assert.equal(originOf('Sains', faculty, REQUEST, {}), 'typed');
  assert.equal(aboutTheList('For each new one. Leader Dr San.', { leader: 'dr san' }), 'For each new one. Leader .');
});

test('the prompt used for every other workflow does not know this step', () => {
  assert.equal(contract.kinds.length, 10);
  assert.ok(!contract.kinds.some(k => k.type === 'MEMO'));
});

/* ---------------- the service ---------------- */

const BLANKS = FIELDS.map(({ id, label, english }) => ({ id, label, english }));
const list = { name: 'research_assistants', columns: LIST.columns };
beforeEach(() => resetRateLimit());

test('the plan is read strictly, and the prompt has the columns but no row', () => {
  const answer = { condition: ' status == New ', from_columns: [{ blank: 'student', column: 'name' }, { blank: 'matric', column: 'no_such' }, { blank: 'nope', column: 'name' }], from_request: [{ blank: 'leader', words: 'Dr San' }] };
  assert.deepEqual(readMemoPlan(JSON.stringify(answer), BLANKS, list), { condition: 'status == New', columns: { student: 'name' }, words: { leader: 'Dr San' } });
  assert.equal(readMemoPlan('{}', BLANKS, list), null);
  assert.equal(readMemoPlan('sorry', BLANKS, list), null);
  const prompt = JSON.stringify(memoPlanMessages(REQUEST, BLANKS, list));
  assert.match(prompt, /matric_no/);
  assert.doesNotMatch(prompt, /Nurul|25030112/);
});

test('the service plans from a list, and refuses a list that is not one', async () => {
  const reply = { condition: 'status == New', from_columns: [{ blank: 'student', column: 'name' }], from_request: [] };
  const env = { AI: { run: async () => ({ response: JSON.stringify(reply) }) } } as unknown as Env;
  const post = (body: unknown) => handle(new Request('https://x.test/api/memo', { method: 'POST', body: JSON.stringify(body) }), env);
  const ok = await post({ request: REQUEST, blanks: BLANKS, list });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { condition: string }).condition, 'status == New');
  assert.equal((await post({ request: REQUEST, blanks: BLANKS, list: { name: 'x', columns: [] } })).status, 400);
  assert.ok('error' in parseMemoBody(JSON.stringify({ request: REQUEST, blanks: BLANKS, list, retry: { condition: 1 } })));
  assert.ok(!('error' in parseMemoBody(JSON.stringify({ request: REQUEST, blanks: BLANKS, list, retry: { condition: 'a', observation: 'b' } }))));
});

test('a bad answer is asked for once more', async () => {
  let n = 0;
  const ai = { run: async () => ({ response: ++n === 1 ? 'no' : '{"condition":"","from_columns":[],"from_request":[]}' }) };
  assert.equal((await planMemoList(REQUEST, BLANKS, list, { ai, models: ['m'] })).condition, '');
  assert.equal(n, 2);
});

test('a memo for everyone in a list needs that list; a memo for one person does not', () => {
  assert.ok(asksForList('Prepare an appointment memo for each new research assistant in my list. Project leader Dr San.'));
  assert.ok(asksForList('Sediakan memo lantikan untuk setiap pelajar'));
  assert.ok(!asksForList('Appoint Ali bin Abu, matric 21030045, as graduate research assistant.'));
});

test('a list that shares only the project details with a memo is not taken for its list', () => {
  const move = [f('leader', 'Project leader', { personal: true }), f('iris_code', 'iRIS project code'), f('funder_code', "Funder's project code"), f('from_vote_1', 'From vote (row 1)'), f('move_1', 'Amount to move (RM) (row 1)'), f('to_vote_1', 'To vote (row 1)')];
  const request = 'Write a virement memo for each urgent grant change in my list';
  assert.equal(pickList(request, DATASETS, move), null);
  const changes = { name: 'changes', columns: ['iris_code', 'from_vote', 'to_vote', 'amount_to_move'] };
  assert.equal(pickList(request, [...DATASETS, changes], move), changes);
});

test('the research assistant list is ready from the start, and a list the person adds comes first', () => {
  const ready = { name: 'research_assistants', columns: LIST.columns };
  const samples = ['inventory'];
  const request = 'Prepare an appointment memo for each new research assistant in my list.';
  const inventory = DATASETS[0];
  assert.equal(listFor(request, [], FIELDS, ready, samples).list, ready, 'nothing added yet');
  assert.equal(listFor(request, [inventory], FIELDS, ready, samples).list, ready, 'only sample tables added');
  const mine = { name: 'my_students', columns: ['name', 'matric_no'] };
  assert.equal(listFor(request, [ready, mine], FIELDS, ready, samples).list, mine);
  // The person added a list, but it does not fit: ask, do not write memos to other people.
  const other = { name: 'budget', columns: ['vote', 'amount'] };
  assert.deepEqual(listFor(request, [other], FIELDS, ready, samples), { list: null, missing: true });
  // One memo needs no list, and another kind of memo does not get this one.
  assert.deepEqual(listFor('Appoint Ali bin Abu, matric 21030045', [], FIELDS, ready, samples), { list: null, missing: false });
  assert.deepEqual(listFor('Write a virement memo for each urgent change', [], [f('from_vote_1', 'From vote')], ready, samples), { list: null, missing: true });
});
