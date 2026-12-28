import test from 'node:test';
import assert from 'node:assert/strict';
import { isEmailAddress, isEmailVia, memoMessage, messageUrl, reportMessage, type EmailVia, type ReportDraft } from '../src/lib/emailDraft.ts';

const emailComposeUrl = (d: ReportDraft, via: EmailVia) => messageUrl(reportMessage(d), via);
const emailDraftUrl = (d: ReportDraft) => emailComposeUrl(d, 'app');
const draft = { workflow: 'Low stock review', rows: 12, approver: 'Aina', approvedOn: '1 Nov 2026', filename: 'low-stock-review-report.xlsx' };
const read = (url: string) => {
  const parsed = new URL(url);
  return { protocol: parsed.protocol, to: decodeURIComponent(parsed.pathname), subject: parsed.searchParams.get('subject'), body: parsed.searchParams.get('body'), keys: [...parsed.searchParams.keys()] };
};

test('an email address needs one @ and a domain', () => {
  for (const good of ['buyer@example.com', ' a.b+c@mail.example.my ']) assert.equal(isEmailAddress(good), true, good);
  for (const bad of ['', 'buyer', 'buyer@', '@example.com', 'buyer@example', 'a b@example.com', 'a@b.com,c@d.com', 'a@b.com;c@d.com']) assert.equal(isEmailAddress(bad), false, bad);
});

test('an address cannot smuggle in other recipients or fields', () => {
  for (const bad of ['a@b.com?bcc=c@d.com', 'a@b.com&body=x', 'a@b.com\nbcc:c@d.com', '<a@b.com>']) assert.equal(isEmailAddress(bad), false, bad);
});

test('the draft names the report, the rows and the approval', () => {
  const m = read(emailDraftUrl(draft));
  assert.equal(m.protocol, 'mailto:');
  assert.equal(m.to, '');
  assert.deepEqual(m.keys, ['subject', 'body']);
  assert.equal(m.subject, 'Approved report: Low stock review');
  assert.match(m.body!, /low-stock-review-report\.xlsx/);
  assert.match(m.body!, /It has 12 rows\./);
  assert.match(m.body!, /Approved by Aina on 1 Nov 2026\./);
});

test('one row is not "1 rows", and a workflow without a row count leaves the sentence out', () => {
  assert.match(read(emailDraftUrl({ ...draft, rows: 1 })).body!, /It has 1 row\./);
  assert.doesNotMatch(read(emailDraftUrl({ ...draft, rows: null })).body!, /It has/);
});

test('line breaks in a name cannot add email fields', () => {
  const m = read(emailDraftUrl({ ...draft, workflow: 'Report\r\nBcc: c@d.com', approver: 'Aina\nBcc: c@d.com' }));
  assert.equal(m.subject, 'Approved report: Report Bcc: c@d.com');
  assert.match(m.body!, /Approved by Aina Bcc: c@d\.com on/);
  assert.deepEqual(m.keys, ['subject', 'body']);
});

test('characters with a meaning in a web address survive the round trip', () => {
  const m = read(emailDraftUrl({ ...draft, workflow: 'Q&A = 100% #1?' }));
  assert.equal(m.subject, 'Approved report: Q&A = 100% #1?');
});

test('Gmail and Outlook on the web get the same message in their own compose windows', () => {
  const g = new URL(emailComposeUrl(draft, 'gmail'));
  assert.equal(g.origin + g.pathname, 'https://mail.google.com/mail/');
  assert.equal(g.searchParams.get('view'), 'cm');
  assert.equal(g.searchParams.has('to'), false, 'the person writes the address in the email');
  assert.equal(g.searchParams.get('su'), 'Approved report: Low stock review');
  assert.match(g.searchParams.get('body')!, /Approved by Aina on 1 Nov 2026\./);
  const o = new URL(emailComposeUrl(draft, 'outlook'));
  assert.equal(o.origin + o.pathname, 'https://outlook.office.com/mail/deeplink/compose');
  assert.equal(o.searchParams.has('to'), false);
  assert.equal(o.searchParams.get('subject'), 'Approved report: Low stock review');
  assert.match(o.searchParams.get('body')!, /low-stock-review-report\.xlsx/);
  assert.equal(emailComposeUrl(draft, 'app'), emailDraftUrl(draft));
});

test('the web drafts keep spaces, line breaks and special characters', () => {
  const g = new URL(emailComposeUrl({ ...draft, workflow: 'Q&A = 100% #1?' }, 'gmail'));
  assert.equal(g.searchParams.get('su'), 'Approved report: Q&A = 100% #1?');
  assert.doesNotMatch(emailComposeUrl(draft, 'outlook'), /\+/);
  assert.equal(g.searchParams.get('body')!.split('\n')[0], 'Hello,');
});

test('a web draft cannot gain extra fields from a name', () => {
  const g = new URL(emailComposeUrl({ ...draft, workflow: 'x&cc=c@d.com', approver: 'Aina\nBcc: c@d.com' }, 'gmail'));
  assert.deepEqual([...g.searchParams.keys()], ['view', 'fs', 'su', 'body']);
  assert.equal(g.searchParams.get('su'), 'Approved report: x&cc=c@d.com');
});

test('only the three known places are accepted from storage', () => {
  for (const v of ['gmail', 'outlook', 'app']) assert.equal(isEmailVia(v), true);
  for (const v of ['', 'yahoo', 'GMAIL']) assert.equal(isEmailVia(v), false);
});

test('the memos go out under their own subject, and nothing says they were approved', () => {
  const subject = 'Permohonan Lantikan Pembantu Penyelidik Siswazah (GRA)';
  const m = memoMessage({ subject, count: 4, filename: 'memos.zip' });
  assert.deepEqual([m.to, m.subject], ['', subject]);
  assert.match(m.body, /attached 4 memos \(memos\.zip\)\./);
  assert.doesNotMatch(m.body, /approved/i);
  assert.match(memoMessage({ subject, count: 1, filename: 'memo.docx' }).body, /attached the memo \(memo\.docx\)\./);
});
