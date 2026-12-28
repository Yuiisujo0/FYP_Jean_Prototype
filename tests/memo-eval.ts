// Memo templates: does a request find the right template, and do the right words reach the right blanks?
// Uses the real templates in docs/test-data/templates (private, not in the repository), so it runs only on this computer.
//   node tests/memo-eval.ts find
//   node tests/memo-eval.ts fill ollama qwen2.5:7b
//   node tests/memo-eval.ts list ollama qwen2.5:7b                      memos from a list: the right rows, and the right column in each blank
//   node tests/memo-eval.ts fill cloudflare @cf/openai/gpt-oss-20b     (uses the free daily allowance)
// All names, codes and amounts below are invented.
import { readdirSync, readFileSync } from 'node:fs';
import { readTemplate, type Template } from '../src/lib/docxTemplate.ts';
import { asWritten, draftMemo, findTemplates, isClose } from '../src/lib/memo.ts';
import type { AiLike } from '../src/pipeline/ai.ts';
import { runFlow } from '../src/lib/engine.ts';
import { KNOWN_TEMPLATES } from '../src/data/memoTemplates.ts';
import { blanksToAsk, buildMemoFlow, pickList, searchTemplates } from '../src/lib/memoFlow.ts';
import { parseCsv } from '../src/lib/tables.ts';
import { planMemoList, readMemoRequest } from '../src/pipeline/memo.ts';
import { openAiCompatible } from '../src/pipeline/openaiAi.ts';

const DIR = 'docs/test-data/templates/';
const library = readdirSync(DIR).filter(f => f.endsWith('.docx')).map(name => ({ name, template: readTemplate(readFileSync(DIR + name)) as Template }));
const RA = 'template_memo_lantikan.docx', MOVE = 'virement_template_v1.docx', ACT = 'memo-permohonan-kemaskini-aktiviti.docx', REG = 'permohonan_daftar_geran_luar.docx';
const TODAY = '2026-12-28';

const [mode, provider, model] = process.argv.slice(2);

const CASES: { file: string; request: string; want: Record<string, string> }[] = [
  { file: RA, request: 'Write a memo to appoint Ali bin Abu, matric 21030045, as graduate research assistant for my project F01/FRGS/2345/2026.', want: { student: 'Ali bin Abu', matric: '21030045', iris_code: 'F01/FRGS/2345/2026' } },
  { file: RA, request: 'Appoint Nurul Izzah binti Hassan as GRA', want: { student: 'Nurul Izzah binti Hassan' } },
  { file: RA, request: 'Sila sediakan memo lantikan pembantu penyelidik untuk pelajar Lim Wei Jie, no matrik 19010233. Ketua projek Dr Farah Nabila, tarikh 5 Januari 2027.', want: { student: 'Lim Wei Jie', matric: '19010233', leader: 'Dr Farah Nabila', date: '5 Januari 2027' } },
  { file: RA, request: 'I need to hire a graduate student as research assistant starting next month', want: {} },
  { file: RA, request: 'RA appointment for student Anak Jugah Entili (matric no. 22020101), iRIS code UNI/F07/1190, funder code FRGS/1/2026/ICT02. Memo date 3 January 2027, extension 3712.', want: { student: 'Anak Jugah Entili', matric: '22020101', iris_code: 'UNI/F07/1190', funder_code: 'FRGS/1/2026/ICT02', date: '3 Januari 2027', extension: '3712' } },
  { file: MOVE, request: 'Move RM 3,000 from vote 21000 to vote 27000. The approved amount for 21000 is RM 10,000. iRIS code F08/1822/2025.', want: { from_vote_1: '21000', to_vote_1: '27000', move_1: '3,000', approved_1: '10,000', iris_code: 'F08/1822/2025' } },
  { file: MOVE, request: 'Virement: 1500 from V29000 to V35000, and 2000 from V21000 to V35000', want: { from_vote_1: '29000', to_vote_1: '35000', move_1: '1,500', from_vote_2: '21000', to_vote_2: '35000', move_2: '2,000' } },
  { file: MOVE, request: 'I want to transfer some of my travel money to equipment', want: {} },
  { file: ACT, request: 'Update the activity under vote 29000 (approved RM 5,000): the original activity was a workshop in Kuching, change it to an online workshop', want: { vote: '29000', approved: '5,000', old_activity: 'workshop in Kuching', new_activity: 'online workshop' } },
  { file: ACT, request: 'Kemaskini aktiviti penyelidikan, kod projek iRIS F09/2210/2026, ketua projek Prof Tan Siew Ling', want: { iris_code: 'F09/2210/2026', leader: 'Prof Tan Siew Ling' } },
  { file: REG, request: 'Register an external grant from Sarawak Energy worth RM 45,000. Project title: Smart Meter Fraud Detection. Leader Dr Hafiz Rahman, members Dr Lau Mei Mei and Cik Rosnah Jalil.', want: { funder: 'Sarawak Energy', amount: 'RM 45,000', title: 'Smart Meter Fraud Detection', leader: 'Dr Hafiz Rahman', members: 'Dr Lau Mei Mei and Cik Rosnah Jalil' } },
  { file: REG, request: 'Please register my new grant from Petronas, starting 1 February 2027 for 24 months', want: { funder: 'Petronas', start_and_length: '1 February 2027 for 24 months' } },
];

if (mode === 'find') {
  const asked = [
    ...(JSON.parse(readFileSync('docs/test-data/memo-requests.json', 'utf-8')) as { file: string; q: string }[]).map(r => ({ ...r, set: 'written by a model' })),
    ...CASES.map(c => ({ file: c.file, q: c.request, set: 'our own' })),
  ];
  for (const set of ['written by a model', 'our own']) {
    const these = asked.filter(a => a.set === set);
    let first = 0, top = 0, close = 0, none = 0;
    for (const a of these) {
      const found = findTemplates(a.q, library);
      const ok = found[0]?.item.name === a.file;
      if (ok) first++;
      if (found.slice(0, 3).some(f => f.item.name === a.file)) top++;
      if (isClose(found)) close++;
      if (!found.length) none++;
      if (!ok) console.log(`  wrong${isClose(found) ? ' (said close)' : ''}: ${a.q.slice(0, 130)}\n     wanted ${a.file}, got ${found.map(f => `${f.item.name.slice(0, 22)} ${f.score.toFixed(1)}`).join(', ') || 'nothing'}`);
    }
    // The same requests against every template jwork knows by name, as the page does it: ten to choose from instead of four.
    const ready = library.map(l => ({ ...l, known: KNOWN_TEMPLATES.find(k => k.file === l.name) }));
    const away = KNOWN_TEMPLATES.filter(k => !k.file);
    let whole = 0;
    for (const a of these) {
      const r = searchTemplates(a.q, ready, away);
      if (!r.elsewhere && r.ready[0]?.item.name === a.file) whole++;
      else console.log(`  of all ${ready.length + away.length}: ${a.q.slice(0, 110)}\n     wanted ${a.file}, got ${r.elsewhere?.title ?? r.ready[0]?.item.name ?? 'nothing'}`);
    }
    console.log(`${set}: right among all ${ready.length + away.length} known templates ${whole}/${these.length}`);
    console.log(`${set}: right first ${first}/${these.length}, in the list ${top}/${these.length}, said "close" ${close}, found nothing ${none}`);
  }
}

const connect = (): AiLike => {
  let ai: AiLike;
  if (provider === 'cloudflare') {
    const env = Object.fromEntries(readFileSync('backend/.env', 'utf-8').split(/\r?\n/).flatMap(l => { const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l); return m ? [[m[1], m[2].replace(/^["']|["']$/g, '')]] : []; }));
    ai = { async run(m, inputs) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/run/${m}`, { method: 'POST', headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(inputs) });
      const body = await res.json() as { success?: boolean; errors?: { message?: string }[]; result?: unknown };
      if (!res.ok || !body.success) throw new Error(`${res.status} ${(body.errors ?? []).map(e => e.message).join('; ')}`);
      return body.result;
    } };
  } else ai = openAiCompatible({ baseUrl: 'http://localhost:11434/v1' });
  return ai;
};

if (mode === 'list') {
  const ai = connect();
  const RAS = parseCsv(readFileSync('src/data/samples/research_assistants.csv', 'utf-8'));
  const lists = [
    { name: 'research_assistants', table: RAS },
    { name: 'senarai_gra', table: parseCsv('Nama Pelajar,No Matrik,Penyelia,Kod iRIS,Kelulusan\nAli bin Abu,25010001,Dr Farah Nabila,F01/1111/2026,Lulus\nTan Mei Ling,25010002,Dr Farah Nabila,F01/1111/2026,Gagal\nJohn anak Rentap,25010003,Prof Lau Kiew,F02/2222/2026,Lulus\n') },
    { name: 'grant_changes', table: parseCsv('project_leader,iris_code,from_vote,to_vote,amount_to_move,approved_amount,urgent\nDr Siti Hawa,F05/1010/2025,21000,29000,1500,8000,yes\nDr Kong Ah Seng,F06/2020/2025,29000,35000,4000,12000,no\nDr Rina Paul,F07/3030/2025,27000,21000,900,5000,yes\n') },
    { name: 'inventory', table: parseCsv('item,stock,supplier\nPaper,3,ABC\n') },
  ];
  // rows: the source rows that should get a memo. want: the setting of each blank that must be right.
  const RA_COLS = { student: '{name}', matric: '{matric_no}', iris_code: '{iris_code}', funder_code: '{funder_code}' };
  const GRA_COLS = { student: '{Nama Pelajar}', matric: '{No Matrik}', iris_code: '{Kod iRIS}' };
  const MOVE_COLS = { from_vote_1: '{from_vote}', to_vote_1: '{to_vote}', move_1: '{amount_to_move}', approved_1: '{approved_amount}', iris_code: '{iris_code}' };
  const LISTS: { file: string; request: string; list: string; rows: number[]; want: Record<string, string> }[] = [
    { file: RA, request: 'Prepare an appointment memo for each new research assistant in my list. Project leader Dr San.', list: 'research_assistants', rows: [1, 2, 4, 5], want: { ...RA_COLS, leader: 'Dr San' } },
    { file: RA, request: 'I need appointment memos for all the research assistants who are not appointed yet', list: 'research_assistants', rows: [1, 2, 4, 5], want: RA_COLS },
    { file: RA, request: 'Appoint every research assistant in the list who is doing MSc Computer Science', list: 'research_assistants', rows: [1, 4], want: RA_COLS },
    { file: RA, request: 'Write an appointment memo for every research assistant in my list, leader Dr San, extension 3712', list: 'research_assistants', rows: [1, 2, 3, 4, 5], want: { ...RA_COLS, leader: 'Dr San', extension: '3712' } },
    { file: RA, request: 'Sediakan memo lantikan GRA untuk setiap pelajar yang lulus dalam senarai', list: 'senarai_gra', rows: [1, 3], want: GRA_COLS },
    { file: RA, request: 'Sila buat memo lantikan pembantu penyelidik untuk semua pelajar di bawah Dr Farah Nabila', list: 'senarai_gra', rows: [1, 2], want: GRA_COLS },
    { file: MOVE, request: 'Write a virement memo for each urgent grant change in my list', list: 'grant_changes', rows: [1, 3], want: { ...MOVE_COLS, leader: '{project_leader}' } },
    { file: MOVE, request: 'Prepare virement memos for all grant changes that move more than RM 1000', list: 'grant_changes', rows: [1, 2], want: { ...MOVE_COLS, leader: '{project_leader}' } },
  ];
  const ctx = {
    listDatasets: async () => lists.map((l, i) => ({ id: i, name: l.name, filename: `${l.name}.csv` })), loadDataset: async (id: number) => lists[id].table,
    fetchJson: async () => null, today: TODAY, loadTemplate: async (n: string) => library.find(l => l.name === n)!.template,
  };
  const one = async (c: (typeof LISTS)[number]) => {
    const { fields } = library.find(l => l.name === c.file)!.template;
    const picked = pickList(c.request, lists.map(l => ({ name: l.name, columns: l.table.columns })), fields);
    const list = { name: c.list, columns: lists.find(l => l.name === c.list)!.table.columns };
    const blanks = blanksToAsk(fields, list.columns);
    const started = Date.now();
    let asked = 0, neurons = 0;
    const flow = await buildMemoFlow({ request: c.request, template: { name: c.file, fields }, list, saved: {} }, {
      read: async () => ({}),
      plan: async retry => { asked++; const p = await planMemoList(c.request, blanks, list, { ai, models: [model], retry }); neurons += p.neurons; return p; },
      test: async steps => { try { return { result: await runFlow(steps, ctx, () => {}, { dryRun: true }) }; } catch (e) { return { error: (e as Error).message }; } },
    });
    const r = await runFlow(flow.nodes, ctx, () => {}, { dryRun: true });
    return { c, flow, rows: r.lineage.flat(), picked: picked?.name, asked, neurons, ms: Date.now() - started };
  };
  const done = [];
  if (provider === 'cloudflare') done.push(...await Promise.all(LISTS.map(one)));
  else for (const c of LISTS) done.push(await one(c));
  let rowsRight = 0, right = 0, wanted = 0, extra = 0, neurons = 0, lists_ = 0;
  for (const { c, flow, rows, picked, asked, neurons: n, ms } of done) {
    const { template: _t, ...config } = flow.nodes.find(x => x.type === 'MEMO')!.config;
    const okRows = JSON.stringify(rows) === JSON.stringify(c.rows);
    rowsRight += +okRows; neurons += n; lists_ += +(picked === c.list);
    const notes: string[] = [];
    for (const [id, v] of Object.entries(c.want)) { wanted++; if (config[id] === v) right++; else notes.push(`${id}: ${config[id] ?? 'empty'}, wanted ${v}`); }
    for (const id of Object.keys(config)) if (!(id in c.want) && !(id === 'date' && config[id] === '{today}')) { extra++; notes.push(`${id}: ${config[id]}, not expected`); }
    console.log(`${okRows && !notes.length ? 'ok' : '- '} ${c.request.slice(0, 95)}\n     filter: ${flow.nodes.find(x => x.type === 'FILTER')?.config.condition ?? 'none'} -> rows ${rows}${okRows ? '' : `, WANTED ${c.rows}`}; list ${picked ?? 'none'}; asked ${asked}x, ${(ms / 1000).toFixed(1)} s${notes.map(x => `\n     ${x}`).join('')}`);
  }
  console.log(`\n${model}: right rows ${rowsRight}/${done.length}, blanks right ${right}/${wanted}, not expected ${extra}, list found ${lists_}/${done.length}${neurons ? `; ${Math.round(neurons)} neurons` : ''}`);
}

if (mode === 'fill') {
  const ai = connect();

  let right = 0, wanted = 0, wrong = 0, missed = 0, invented = 0, doubted = 0, clean = 0, neurons = 0;
  const times: number[] = [];
  const same = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const one = async (c: (typeof CASES)[number]) => {
    const { fields } = library.find(l => l.name === c.file)!.template;
    const reading = await readMemoRequest(c.request, fields.filter(f => f.kind !== 'tick').map(({ id, label, english }) => ({ id, label, english })), { ai, models: [model] });
    return { c, fields, reading, draft: draftMemo(fields, c.request, reading.values, {}, TODAY) };
  };
  const results = provider === 'cloudflare' ? await Promise.all(CASES.map(one)) : [];
  if (!results.length) for (const c of CASES) results.push(await one(c));
  for (const { c, fields, reading, draft } of results) {
    times.push(reading.elapsedMs); neurons += reading.neurons;
    const notes: string[] = [];
    for (const f of fields) {
      const want = c.want[f.id], got = draft.entries[f.id]?.source === 'yours' ? draft.entries[f.id].value : undefined;
      if (want) wanted++;
      if (want && got && same(got, asWritten(want, f, TODAY))) right++;
      else if (want && got) { wrong++; notes.push(`${f.id}: wrote "${got}", wanted "${want}"`); }
      else if (want) { missed++; notes.push(`${f.id}: missed "${want}"${draft.doubts[f.id] ? ` (asked about "${draft.doubts[f.id]}")` : ''}`); }
      else if (got) { invented++; notes.push(`${f.id}: put "${got}" in a blank that was not asked for`); }
      if (draft.doubts[f.id]) { doubted++; notes.push(`${f.id}: held back "${draft.doubts[f.id]}"`); }
    }
    if (!notes.length) clean++;
    console.log(`${notes.length ? '-' : 'ok'} ${c.request.slice(0, 90)}${notes.map(n => `\n     ${n}`).join('')}`);
  }
  times.sort((a, b) => a - b);
  console.log(`\n${model}: right ${right}/${wanted}, wrong value ${wrong}, missed ${missed}, own words in a wrong blank ${invented}, not in the request and held back ${doubted}; memos with nothing to fix ${clean}/${CASES.length}; median ${(times[Math.floor(times.length / 2)] / 1000).toFixed(1)} s${neurons ? `; ${Math.round(neurons)} neurons` : ''}`);
}
