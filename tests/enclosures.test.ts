// What a memo says is enclosed with it: read from the template itself, so the person can be told what else to send.
// The templates here are made up, in the three shapes the real ones have.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { readTemplate } from '../src/lib/docxTemplate.ts';
import { enclosuresOf, toAttach } from '../src/lib/enclosures.ts';

const p = (s = '', drawing = '') => `<w:p><w:r>${drawing}<w:t xml:space="preserve">${s}</w:t></w:r></w:p>`;
const table = (...rows: string[][]) => `<w:tbl><w:tblPr/>${rows.map(r => `<w:tr>${r.map(c => `<w:tc><w:tcPr/>${c}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
const memo = (...body: string[]) => readTemplate(zipSync({ 'word/document.xml': strToU8(`<w:document><w:body>${[p('Perkara : Ujian'), ...body, p('Sekian untuk pertimbangan.'), p('Terima kasih.')].join('')}</w:body></w:document>`) }));

const LISTED = memo(p('Adalah dimaklumkan bahawa bersama ini dimajukan permohonan di atas.'), p('Turut disertakan bersama memo ini ialah dokumen-dokumen berikut:'),
  p('Slip Pendaftaran Terkini'), p('Salinan Lejer terkini (disemak dan dijana daripada iRIS)'), p('Gambar terbaru (link)'), p());
const TICKED = memo(p('memerlukan pemindahan Vot atas sebab seperti dilampirkan ( √ ) :'), p(), table([p(), p('Justifikasi Permohonan Pindah Vot')], [p(), p('Salinan Lejer terkini')]), p(), p('berdasarkan jumlah di bawah:'), p('Lain-lain'));
const DRAWN = memo(p('Bersama ini disertakan √   :\t'), table([p('', '<w:pict/>'), p('Surat Pemberi Dana ')], [p('', '<w:pict/>'), p('Bukti penyaluran dana') + p('Kertas kerja')]));

test('the documents listed under "disertakan" are read, up to the end of the list, with their English when jwork knows it', () => {
  assert.deepEqual(enclosuresOf(LISTED).map(e => [e.label, e.english]), [
    ['Slip Pendaftaran Terkini', 'Latest registration slip'],
    ['Salinan Lejer terkini (disemak dan dijana daripada iRIS)', 'Copy of the latest ledger, checked and generated from iRIS'],
    ['Gambar terbaru', ''],
  ]);
});

test('a list with boxes to tick keeps the box of each document', () => {
  const list = enclosuresOf(TICKED);
  assert.deepEqual(list.map(e => e.label), ['Justifikasi Permohonan Pindah Vot', 'Salinan Lejer terkini']);
  assert.ok(list.every(e => TICKED.fields.some(f => f.id === e.tick)));
});

test('two documents in one cell are two documents', () => {
  assert.deepEqual(enclosuresOf(DRAWN).map(e => e.label), ['Surat Pemberi Dana', 'Bukti penyaluran dana', 'Kertas kerja']);
});

test('a memo that lists nothing gives nothing', () => {
  assert.deepEqual(enclosuresOf(memo(p('Surat ini disertakan untuk makluman.'), p('Lain-lain'))), []);
  assert.equal(toAttach(memo(p('Lain-lain')), {}), null);
});

test('what to attach: all of them, the ticked ones, or the ones that apply', () => {
  const all = toAttach(LISTED, {})!;
  assert.deepEqual([all.which, all.list.length], ['all', 3]);
  const second = enclosuresOf(TICKED)[1];
  const some = toAttach(TICKED, { [second.tick!]: 'x' })!;
  assert.deepEqual([some.which, some.list.map(e => e.label)], ['ticked', ['Salinan Lejer terkini']]);
  const none = toAttach(TICKED, {})!;
  assert.deepEqual([none.which, none.list.length], ['untouched', 2], 'nothing is ticked yet: say so, and show them all');
  assert.equal(toAttach(DRAWN, {})!.which, 'by hand');
});
