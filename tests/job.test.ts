// One box for every request: is this a memo, a job on data, or could it be either (then the person is asked)?
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXAMPLES, MEMO_EXAMPLES } from '../src/data/examples.ts';
import { jobOf } from '../src/lib/job.ts';
import { contract } from '../src/pipeline/contract.ts';

const all = (want: string, requests: string[]) => assert.deepEqual(requests.filter(r => jobOf(r) !== want), [], `should all be “${want}”`);

test('a request that asks for a memo is a memo, whatever else it says', () => all('memo', [
  'Prepare an appointment memo for each new research assistant in my list. Project leader Dr San.',
  'From my list, write a virement memo for each urgent change',
  'Find the memo template for a grant extension and fill it in',
  'Sediakan memo lantikan GRA untuk setiap pelajar yang lulus dalam senarai',
  'give me a memo to register my grant',
  ...MEMO_EXAMPLES,
]));

test('an office matter that a template is for is a memo without the word', () => all('memo', [
  'Appoint Ali bin Abu, matric 21030045, as graduate research assistant. Project leader Dr San.',
  'Please appoint every research assistant in the list',
  'Move RM 3,000 from vote 21000 to vote 27000.',
  'Extend my grant for six more months',
  'lantik pembantu penyelidik baru',
]));

test('a job on data stays a job on data', () => all('data', [
  ...EXAMPLES,
  ...contract.patterns.map(p => p.request),
  'List the new research assistants',
  'How many research assistants does each project have?',
  'Show the grants with more than RM 3,000 in vote 21000',
  'Total amount paid to each research assistant',
  'Email each research assistant about the meeting',
  'names starting with the letter A',
  '',
]));

test('a request that could be either is asked about', () => all('ask', [
  'the new research assistants in my list',
  'List the memos sent in March',
  'Count the memos for each department',
]));
