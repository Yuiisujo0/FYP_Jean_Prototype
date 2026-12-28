// The one box on every request written for the evaluation (backend/eval/tasks.json) and on the memo requests written by a model
// (docs/test-data): no data request may be taken for a memo, and no memo request for a job on data. Private data, so laptop only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jobOf } from '../src/lib/job.ts';

test('every evaluation request is a job on data', () => {
  const { tasks } = JSON.parse(readFileSync('backend/eval/tasks.json', 'utf-8')) as { tasks: { request: string }[] };
  assert.ok(tasks.length > 200);
  assert.deepEqual(tasks.map(t => t.request).filter(r => jobOf(r) !== 'data'), []);
});

test('the memo requests are memos, or are asked about', () => {
  const requests = (JSON.parse(readFileSync('docs/test-data/memo-requests.json', 'utf-8')) as { q: string }[]).map(r => r.q);
  assert.deepEqual(requests.filter(r => jobOf(r) === 'data'), []);
});
