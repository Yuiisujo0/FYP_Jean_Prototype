// Memo templates: finding the blanks, filling them, finding the template, and never writing in what the person did not say.
// The template here is made up; the real ones are checked by tests/memo-eval.ts.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { fillTemplate, readTemplate } from '../src/lib/docxTemplate.ts';
import { asWritten, draftMemo, findTemplates, isInRequest } from '../src/lib/memo.ts';
import { readMemoAnswer, readMemoRequest } from '../src/pipeline/memo.ts';
import { handle, parseMemoBody, resetRateLimit, type Env } from '../worker/src/index.ts';

const t = (s: string, look = '') => `<w:r>${look ? `<w:rPr>${look}</w:rPr>` : ''}<w:t xml:space="preserve">${s}</w:t></w:r>`;
const tab = '<w:r><w:tab/></w:r>';
const p = (...runs: string[]) => `<w:p w:rsidR="00A1"><w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs><w:rPr><w:b/></w:rPr></w:pPr>${runs.join('')}</w:p>`;
const table = (...rows: string[][]) => `<w:tbl><w:tblPr/>${rows.map(r => `<w:tr>${r.map(c => `<w:tc><w:tcPr/>${c}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
const MARK = '<w:highlight w:val="yellow"/>';
const docx = (body: string) => zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': strToU8(`<w:document><w:body>${body}</w:body></w:document>`), 'word/media/logo.png': new Uint8Array([1, 2, 3]) });
const xmlOf = (bytes: Uint8Array) => strFromU8(unzipSync(bytes)['word/document.xml']);
const plainOf = (bytes: Uint8Array) => readTemplate(bytes).text;

const MEMO = docx([
  table([p(t('Fakulti '), t('XX', MARK), t('X', MARK)) + p(t('R&amp;D Tel: Samb.XXX')), p(t('UNIVERSITI'))]),
  p(t('Rujukan'), tab, t(': ')),
  p(t('Melalui'), tab, t(':'), tab, t('Dekan')),
  p(tab, tab, t('Fakulti XXX')),
  p(t('Tarikh'), tab, t(':  '), t('XXX')),
  p(t('Perkara'), tab, t(':'), tab, t('Permohonan Lantikan Pembantu Penyelidik')),
  p(t('Nama Pelajar: XXXX dan No Matrik: XXX')),
  p(t('Turut disertakan dokumen berikut:')),
  table(['<w:p/>', p(t('Salinan lejer'))], [p(), p(t('Slip pendaftaran'))]),
  table([p(t('Daripada Vot (asal)')), p(t('Jumlah permohonan Virement (RM)')), p(t('Kepada Vot baru'))], [p(t('V XXXXX')), p(t('RM XXX')), p(t('V XXXXX'))], [p(t('V XXXXX')), p(t('RM XXX')), p(t('V XXXXX'))]),
  table([p(t('Tandatangan')), p(), p()], [p(t('Kod Projek iRIS')), p(t(':')), p()]),
].join(''));

test('finds every kind of blank, names it, and gives one blank to a name used twice', () => {
  const m = readTemplate(MEMO);
  assert.equal(m.subject, 'Permohonan Lantikan Pembantu Penyelidik');
  const ids = m.fields.map(f => f.id);
  for (const id of ['faculty', 'reference', 'date', 'student', 'matric', 'from_vote_1', 'move_1', 'to_vote_2', 'iris_code']) assert.ok(ids.includes(id), id);
  assert.equal(m.source.places.filter(x => x.field === 'faculty').length, 2);
  assert.equal(m.fields.filter(f => f.kind === 'tick').length, 2);
  assert.ok(!ids.some(i => /tandatangan|turut|melalui/.test(i)), 'a signature, a sentence and a filled line are not blanks');
});

test('fills the blanks across split runs, drops the yellow marking, and leaves everything else as it was', () => {
  const m = readTemplate(MEMO);
  assert.equal(xmlOf(fillTemplate(m, {})), m.source.xml, 'no values, no change');
  const tick = m.fields.find(f => f.kind === 'tick')!.id;
  const out = fillTemplate(m, { faculty: 'Sains & <Teknologi>', student: 'Ali', matric: '123', reference: 'UNIMAS/1', iris_code: 'F01', [tick]: 'x' });
  const text = plainOf(out);
  assert.equal(text.match(/Fakulti Sains & <Teknologi>/g)?.length, 2);
  assert.match(text, /Nama Pelajar: Ali dan No Matrik: 123/);
  assert.match(text, /\u2713 Salinan lejer/);
  assert.doesNotMatch(xmlOf(out), /highlight/);
  assert.match(xmlOf(out), /<w:rPr><w:b\/><\/w:rPr><w:tab\/><w:t xml:space="preserve">UNIMAS\/1/);
  assert.ok(readTemplate(out).fields.some(f => f.id === 'date'), 'a blank without a value stays a blank');
  assert.deepEqual([...unzipSync(out)['word/media/logo.png']], [1, 2, 3]);
});

test('an entity before a blank does not move the edit', () => {
  const m = readTemplate(MEMO);
  const field = m.fields.find(f => /Tel: Samb/.test(f.label))!;
  assert.match(xmlOf(fillTemplate(m, { [field.id]: '3712' })), /R&amp;D Tel: Samb\.3712</);
});

test('drawn boxes are left to be ticked in Word', () => {
  const m = readTemplate(docx(table([p('<w:r><w:pict><v:rect/></w:pict></w:r>'), p(t('Surat'))]) + p(t('Tarikh: XXX'))));
  assert.equal(m.ticksByHand, true);
  assert.deepEqual(m.fields.map(f => f.id), ['date']);
});

test('a file that is not .docx is refused with the reason', () => {
  assert.throws(() => readTemplate(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])), /save it as \.docx/);
});

test('a detail is accepted only if the person wrote it', () => {
  const request = 'Appoint Ali bin Abu (matric 21030045), RM3000 a month';
  assert.ok(isInRequest('ali bin abu', request, 'text'));
  assert.ok(isInRequest('RM 3,000.00', request, 'money'));
  assert.ok(!isInRequest('Ali bin Abu Bakar', request, 'text'));
  assert.ok(!isInRequest('2103', request, 'text'), 'part of a number is not the number');
  assert.ok(!isInRequest('300', request, 'money'));
  const { fields } = readTemplate(MEMO);
  const d = draftMemo(fields, request, { student: 'Ali bin Abu', matric: '99999', iris_code: 'F01/2345' }, { faculty: 'Sains Komputer', student: 'Old Name' }, '2026-12-28');
  assert.deepEqual(d.entries.student, { value: 'Ali bin Abu', source: 'yours' });
  assert.deepEqual(d.entries.faculty, { value: 'Sains Komputer', source: 'saved' });
  assert.deepEqual(d.entries.date, { value: '28 Disember 2026', source: 'today' });
  assert.equal(d.entries.matric, undefined);
  assert.deepEqual(d.doubts, { matric: '99999', iris_code: 'F01/2345' });
  assert.equal(draftMemo(fields, 'Student name Ali', { student: 'Student name Ali' }, {}).entries.student.value, 'Ali');
  const optional = fields.filter(f => f.optional && f.kind !== 'tick').map(f => f.id);
  assert.ok(optional.includes('reference') && optional.includes('from_vote_2'), 'a reference and a second row are optional');
  assert.ok(!optional.includes('matric') && !optional.includes('from_vote_1'));
});

test('dates in Malay, amounts with commas, and no word the template already has', () => {
  assert.equal(asWritten('1 March 2027', { kind: 'date', label: 'Tarikh' }), '1 Mac 2027');
  assert.equal(asWritten('1 March', { kind: 'date', label: 'Tarikh' }), '1 Mac');
  assert.equal(asWritten('RM45000', { kind: 'money', label: 'Jumlah (RM)' }), '45,000');
  assert.equal(asWritten('45000', { kind: 'money', label: 'Jumlah Peruntukan' }), 'RM 45,000');
  assert.equal(asWritten('vote 21000', { kind: 'text', label: 'Kepada Vot baru' }), '21000');
  assert.equal(asWritten('Fakulti Sains', { kind: 'text', label: 'Fakulti' }), 'Sains');
});

test('an English request finds the Malay template, and what it says it is not about does not count', () => {
  const lib = [
    { name: 'lantikan.docx', template: { subject: 'Permohonan Lantikan Pembantu Penyelidik', text: 'lantikan pembantu penyelidik pelajar' } },
    { name: 'virement.docx', template: { subject: 'Permohonan Pindah Vot Peruntukan', text: 'pindah vot peruntukan aktiviti' } },
    { name: 'aktiviti.docx', template: { subject: 'Permohonan Mengemaskini Aktiviti Penyelidikan', text: 'aktiviti penyelidikan vot' } },
  ];
  const first = (q: string) => findTemplates(q, lib)[0]?.item.name;
  assert.equal(first('hire a research assistant'), 'lantikan.docx');
  assert.equal(first('transfer some of my budget'), 'virement.docx');
  assert.equal(first('update our planned activities, no budget transfer'), 'aktiviti.docx');
  assert.equal(first('book a room'), undefined);
});

const BLANKS = [{ id: 'student', label: 'Nama Pelajar', english: 'Student name' }];
const says = (words: string) => ({ response: JSON.stringify({ values: [{ blank: 'student', words }, { blank: 'made_up', words: 'x' }] }) });

test('the answer of the model is read safely, and a bad one is asked again once', async () => {
  assert.equal(readMemoAnswer('no json', BLANKS), null);
  assert.deepEqual(readMemoAnswer(says('Ali').response, BLANKS), { student: 'Ali' });
  let n = 0;
  const r = await readMemoRequest('Appoint Ali', BLANKS, { ai: { run: async () => (n++ ? says('Ali') : { response: 'oops' }) }, models: ['m'] });
  assert.deepEqual([r.values, n], [{ student: 'Ali' }, 2]);
});

beforeEach(() => resetRateLimit());
test('the Worker answers /api/memo and refuses a bad body', async () => {
  const env: Env = { AI: { run: async () => says('Ali') }, ALLOWED_ORIGINS: '*' };
  const post = (body: unknown) => handle(new Request('https://w.test/api/memo', { method: 'POST', body: JSON.stringify(body) }), env);
  const res = await post({ request: 'Appoint Ali', blanks: BLANKS });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as { values: unknown }).values, { student: 'Ali' });
  assert.equal((await post({ request: 'Appoint Ali', blanks: [] })).status, 400);
  assert.ok('error' in parseMemoBody(JSON.stringify({ request: 'Appoint Ali', blanks: [{ id: 'A b', label: 'x', english: '' }] })));
});

test('what the memo is about is not the title of the project, unless the person says it is', () => {
  const { fields } = readTemplate(docx(table([p(t('Tajuk Projek')), p(t(':')), p()], [p(t('Ketua Projek')), p(t(':')), p()])));
  const title = (request: string, offered: string) => draftMemo(fields, request, { title: offered }, {}).entries.title?.value ?? null;
  assert.equal(title('Prepare a memo to register an external grant for Dr San', 'External grant for Dr San'), null);
  assert.equal(title('Prepare a memo to register an external grant', 'external grant'), null);
  assert.equal(title('Sediakan memo pendaftaran geran luar untuk Dr San', 'pendaftaran geran luar'), null);
  assert.equal(title('Appoint a graduate research assistant for my project', 'my project'), null);
  // Real titles, also ones that use such words or that are announced as the title.
  assert.equal(title('Register my external grant Smart Flood Warning for Sarawak Rivers', 'Smart Flood Warning for Sarawak Rivers'), 'Smart Flood Warning for Sarawak Rivers');
  assert.equal(title('Register my external grant. The project is Research Grant for Rivers', 'Research Grant for Rivers'), 'Research Grant for Rivers');
  assert.equal(title('Register my external grant, project title: External Grant for Rivers', 'External Grant for Rivers'), 'External Grant for Rivers');
  assert.equal(title('Daftar geran luar. Tajuk projek Geran Luar untuk Sungai', 'Geran Luar untuk Sungai'), 'Geran Luar untuk Sungai');
  assert.equal(title('Register “Research Project” as an external grant', 'Research Project'), 'Research Project');
  // Left blank, and not called something the person never wrote.
  assert.deepEqual(draftMemo(fields, 'Register an external grant for Dr San', { title: 'external grant for Dr San' }, {}).doubts, {});
});

test('the empty line after the last table takes no room, so a longer memo does not end with an empty page', () => {
  const EMPTY = '<w:p w:rsidR="0050"><w:pPr><w:spacing w:after="200" w:line="276" w:lineRule="auto"/><w:rPr><w:sz w:val="22"/></w:rPr></w:pPr></w:p>', SECT = '<w:sectPr w:rsidR="0050"><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>';
  const blank = table([p(t('Tajuk Projek')), p(t(':')), p()]);
  const small = readTemplate(docx(blank + EMPTY + SECT));
  const out = xmlOf(fillTemplate(small, { title: 'Flood' }));
  assert.match(out, /<\/w:tbl><w:p w:rsidR="0050"><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"\/><w:rPr><w:sz w:val="2"\/><\/w:rPr><\/w:pPr><\/w:p><w:sectPr/);
  // A last line with words, or an empty line after words, stays as the template has it.
  for (const end of [p(t('Terima kasih')), p(t('Terima kasih')) + EMPTY]) assert.ok(xmlOf(fillTemplate(readTemplate(docx(blank + end + SECT)), { title: 'Flood' })).endsWith(`${end}${SECT}</w:body></w:document>`));
});
