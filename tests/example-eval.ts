/**
 * Build from an example, measured. Each task's reference answer is the example table: the search must find steps that
 * give it exactly from the task's dataset. Steps that only copy the example would fail on new data, so every exact
 * answer is also run on a second file (the same columns, rows shuffled and numbers changed) and compared with what the
 * reference steps give there.
 *
 *   node tests/example-eval.ts                  development tasks (backend/eval/example_split.json "dev")
 *   node tests/example-eval.ts --final          the frozen test set, once, on a frozen configuration
 *   node tests/example-eval.ts --show S1,S4     print the steps found for these tasks
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { findStepsFromExample } from '../src/lib/byExample.ts';
import { runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import type { Step } from '../src/types.ts';

interface Task {
  id: string; split: string; dataset: string; request: string; verified: boolean;
  steps: { type: string; config: Record<string, string> }[];
  expected?: Table;
}
const data = JSON.parse(readFileSync('backend/eval/tasks.json', 'utf-8')) as { datasets: Record<string, Table>; tasks: Task[] };
const split = JSON.parse(readFileSync('backend/eval/example_split.json', 'utf-8')) as { test: string[]; dev: string[] };
const final = process.argv.includes('--final');
const showArg = process.argv.indexOf('--show');
const show = new Set(showArg > 0 ? process.argv[showArg + 1].split(',') : []);
const ids = new Set(final ? split.test : split.dev);
const tasks = data.tasks.filter(t => ids.has(t.id) && t.verified && t.expected);

/* A second file: same columns, rows shuffled, about a third of the numbers moved a little. Seeded, so runs repeat. */
function rng(seed: number) {
  let x = seed >>> 0;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
function variant(t: Table, seed: number): Table {
  const r = rng(seed);
  const rows = t.rows.map(row => {
    const out = { ...row };
    for (const c of t.columns) {
      const v = (row[c] ?? '').trim();
      if (v === '' || !Number.isFinite(Number(v)) || r() > 0.35) continue;
      const n = Number(v);
      const step = Number.isInteger(n) ? Math.max(1, Math.round(Math.abs(n) * 0.2)) : Math.abs(n) * 0.2;
      const moved = n + (r() < 0.5 ? -1 : 1) * Math.ceil(r() * step);
      out[c] = Number.isInteger(n) ? String(Math.max(0, Math.round(moved))) : String(Math.round(Math.max(0, moved) * 100) / 100);
    }
    return out;
  });
  for (let i = rows.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [rows[i], rows[j]] = [rows[j], rows[i]]; }
  return { columns: t.columns, rows };
}

const contextWith = (datasets: Record<string, Table>): RunContext => {
  const names = Object.keys(datasets);
  return {
    listDatasets: async () => names.map((n, id) => ({ id, name: n, filename: `${n}.csv`, origin: 'upload' as const })),
    loadDataset: async id => datasets[names[id]],
    fetchJson: async () => { throw new Error('no network'); },
  };
};
const asSteps = (bare: { type: string; config: Record<string, string> }[]): Step[] => bare.map((b, i) => ({ id: `s${i}`, type: b.type, name: b.type, description: '', config: b.config }));
const same = (a: Table, b: Table) => JSON.stringify([a.columns, a.rows.map(r => a.columns.map(c => (r[c] ?? '').trim()))])
  === JSON.stringify([b.columns, b.rows.map(r => b.columns.map(c => (r[c] ?? '').trim()))]);

interface Line { id: string; dataset: string; outcome: string; matched: number; total: number; secondFile: 'same' | 'different' | 'n/a'; offered: boolean; alternatives: number; ms: number; tried: number; steps: string[]; reason?: string }
const lines: Line[] = [];
for (const t of tasks) {
  const source = data.datasets[t.dataset];
  const started = performance.now();
  const others = Object.entries(data.datasets).filter(([n]) => n !== t.dataset).map(([name, table]) => ({ name, table }));
  const found = await findStepsFromExample({ sourceName: t.dataset, source, example: t.expected!, others });
  const ms = Math.round(performance.now() - started);
  let secondFile: Line['secondFile'] = 'n/a';
  let offered = false;
  if (found.outcome === 'exact') {
    const other = { ...data.datasets, [t.dataset]: variant(source, t.id.split('').reduce((a, ch) => a * 31 + ch.charCodeAt(0), 7)) };
    const ctx = contextWith(other);
    try {
      const ref = await runFlow(asSteps(t.steps), ctx, () => {}, { dryRun: true });
      const got = await runFlow(asSteps(found.steps), ctx, () => {}, { dryRun: true });
      secondFile = same({ columns: ref.columns, rows: ref.rows }, { columns: got.columns, rows: got.rows }) ? 'same' : 'different';
      // The screen also offers the other readings: is the meant one among them?
      for (const alt of found.alternatives) {
        const r = await runFlow(asSteps(alt.steps), ctx, () => {}, { dryRun: true }).catch(() => null);
        if (r && same({ columns: ref.columns, rows: ref.rows }, { columns: r.columns, rows: r.rows })) offered = true;
      }
      if (secondFile === 'same') offered = true;
    } catch {
      secondFile = 'different';
    }
  }
  const steps = found.steps.filter(s => s.type === 'FILTER' || s.type === 'TRANSFORM').map(s => s.config.condition ?? s.config.operation);
  lines.push({ id: t.id, dataset: t.dataset, outcome: found.outcome, matched: found.matched, total: found.total, secondFile, offered, alternatives: found.alternatives.length, ms, tried: found.tried, steps, reason: found.reason });
  if (show.has(t.id)) {
    console.log(`\n${t.id} ${t.request}\n  reference: ${t.steps.filter(s => s.type === 'FILTER' || s.type === 'TRANSFORM').map(s => s.config.condition ?? s.config.operation).join(' | ')}`);
    console.log(`  found (${found.outcome}, ${found.matched}/${found.total}, second file ${secondFile}): ${steps.join(' | ')}`);
    for (const n of found.notes) console.log(`  note: ${n}`);
    for (const a of found.alternatives) console.log(`  or: ${a.steps.filter(s => s.type === 'FILTER' || s.type === 'TRANSFORM').map(s => s.config.condition ?? s.config.operation).join(' | ')}`);
  }
}

const n = lines.length;
const exact = lines.filter(l => l.outcome === 'exact');
const general = exact.filter(l => l.secondFile === 'same');
const close = lines.filter(l => l.outcome === 'close');
const times = lines.map(l => l.ms).sort((a, b) => a - b);
const pct = (k: number) => `${k}/${n} (${Math.round((100 * k) / Math.max(1, n))}%)`;
console.log(`\n${final ? 'FINAL test set' : 'Development set'}: ${n} tasks`);
console.log(`  exact example:            ${pct(exact.length)}`);
console.log(`  exact and same on 2nd file: ${pct(general.length)}`);
console.log(`  meant reading offered (chosen or alternative): ${pct(lines.filter(l => l.offered).length)}`);
console.log(`  close (rows that differ shown): ${pct(close.length)}`);
console.log(`  nothing found:            ${pct(n - exact.length - close.length)}`);
console.log(`  time per task: median ${times[Math.floor(n / 2)]} ms, 90th pct ${times[Math.floor(n * 0.9)]} ms`);
const misses = lines.filter(l => l.outcome !== 'exact' || l.secondFile !== 'same');
if (!final) for (const l of misses) console.log(`  ${l.id.padEnd(4)} ${l.outcome.padEnd(5)} ${l.matched}/${l.total} 2nd:${l.secondFile.padEnd(9)} offered:${l.offered ? 'yes' : 'no '} ${l.steps.join(' | ').slice(0, 100)}`);
mkdirSync('backend/eval/runs', { recursive: true });
const file = `backend/eval/runs/example-${final ? 'final' : 'dev'}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.json`;
writeFileSync(file, JSON.stringify({ final, lines }, null, 1));
console.log(`  written ${file}`);
