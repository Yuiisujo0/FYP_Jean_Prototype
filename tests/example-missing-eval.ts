/**
 * "Show an example" when the example has a row missing, measured. A row (or two) is taken out of each task's reference
 * answer at random; the search must not call the result exact without asking about it. The same tasks with nothing taken
 * out show how often it asks for no reason.
 *
 *   node tests/example-missing-eval.ts tune      half of the development tasks, used to set the limits
 *   node tests/example-missing-eval.ts report    the other half
 *   add --show to print every list that was not handled
 */
import { readFileSync } from 'node:fs';
import { findStepsFromExample } from '../src/lib/byExample.ts';
import type { Table } from '../src/lib/engine.ts';

interface Task { id: string; dataset: string; verified: boolean; expected?: Table; steps: { type: string; config: Record<string, string> }[] }
const data = JSON.parse(readFileSync('backend/eval/tasks.json', 'utf-8')) as { datasets: Record<string, Table>; tasks: Task[] };
const split = JSON.parse(readFileSync('backend/eval/example_split.json', 'utf-8')) as { dev: string[] };
const part = process.argv[2] === 'report' ? 'report' : 'tune';
const show = process.argv.includes('--show');
const op = (s: { config: Record<string, string> }) => s.config.condition ?? s.config.operation ?? '';
// Lists made of source rows: a total or a count has no row to forget.
const tasks = data.tasks.filter(t => split.dev.includes(t.id) && t.verified && t.expected && !t.steps.some(s => /^(group|summarise|remove)/.test(op(s))))
  .filter((_, i) => (i % 2 === 0) === (part === 'tune'));
const rng = (seed: number) => { let x = seed >>> 0; return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32); };
const hash = (s: string) => [...s].reduce((a, c) => (Math.imul(a, 31) + c.charCodeAt(0)) >>> 0, 7);
const keyOf = (r: Record<string, string>, columns: string[]) => columns.map(c => (r[c] ?? '').trim()).join('\u0001');

const tally: Record<string, Record<string, number>> = {};
const times: number[] = [];
for (const t of tasks) {
  const full = t.expected!;
  if (full.rows.length < 4) continue;
  const others = Object.entries(data.datasets).filter(([n]) => n !== t.dataset).map(([name, table]) => ({ name, table }));
  for (const kind of ['complete', '1 missing', '2 missing']) for (let s = 0; s < (kind === 'complete' ? 1 : 5); s++) {
    const r = rng(hash(t.id + kind + s)); r(); r();
    const rows = [...full.rows];
    const gone = Array.from({ length: kind === 'complete' ? 0 : Number(kind[0]) }, () => rows.splice(Math.floor(r() * rows.length), 1)[0]);
    if (rows.length < 3) continue;
    const started = performance.now();
    const found = await findStepsFromExample({ sourceName: t.dataset, source: data.datasets[t.dataset], example: { columns: full.columns, rows }, others });
    times.push(performance.now() - started);
    const asked = found.doubt?.rows.map(x => keyOf(x, full.columns)).sort().join('\u0002');
    const truth = gone.map(x => keyOf(x, full.columns)).sort().join('\u0002');
    const out = !gone.length ? (asked === undefined ? (found.outcome === 'exact' ? 'exact' : 'not exact') : 'asked for no reason')
      : asked === truth ? 'asked, right rows' : asked !== undefined ? 'asked, other rows' : found.outcome === 'exact' ? 'called exact' : 'not exact, no question';
    (tally[kind] ??= {})[out] = (tally[kind][out] ?? 0) + 1;
    if (show && out !== 'exact' && out !== 'asked, right rows') console.log(`${t.id} ${kind} ${rows.length} rows: ${out} | meant ${t.steps.map(op).filter(Boolean).join(' | ')} | steps ${found.steps.map(op).filter(x => x && x !== 'table').join(' | ')}${found.doubt ? ` | asked ${found.doubt.steps.map(op).filter(Boolean).join(' | ')}` : ''}`);
  }
}
console.log(`\n${part} half of the development tasks`);
for (const [kind, c] of Object.entries(tally)) {
  const n = Object.values(c).reduce((a, b) => a + b, 0);
  console.log(`  ${kind.padEnd(10)} ${n} lists: ${Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v} (${Math.round((100 * v) / n)}%)`).join(', ')}`);
}
times.sort((a, b) => a - b);
console.log(`  time: median ${times[times.length >> 1].toFixed(0)} ms, slowest ${times[times.length - 1].toFixed(0)} ms`);
