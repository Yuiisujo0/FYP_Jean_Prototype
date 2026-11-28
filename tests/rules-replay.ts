// What do the rules alone do to drafts a model already wrote? Replays every saved first draft (after the validator's
// repair) from agent-eval run files through the agent loop with the rules on and the model never consulted (its turn
// answers "unchanged"), then scores the result like agent-eval does. No model calls, so it runs in seconds.
//
// Use it to compare two versions of the rules on the same drafts: run it before and after a change. It measures only
// what rules can do; a live run also lets the model fix what is left.
//
// Usage:
//   node tests/rules-replay.ts                         every run file (all splits)
//   node tests/rules-replay.ts --files final-          only run files whose name starts with this
//   node tests/rules-replay.ts --out runs/replay.json  also write every case (task, model file, before/after)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { checkByRunning } from '../src/lib/agent.ts';
import { runFlow, type RunContext, type Table } from '../src/lib/engine.ts';
import type { Step } from '../src/types.ts';

const arg = (name: string, fallback = '') => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const prefix = arg('files', '');
const outFile = arg('out', '');

interface Task { id: string; split: string; request: string; verified: boolean; expected?: { columns: string[]; rows: Record<string, string>[] } }
const data = JSON.parse(readFileSync('backend/eval/tasks.json', 'utf-8')) as { datasets: Record<string, Table>; tasks: Task[] };
const names = Object.keys(data.datasets);
const ctx: RunContext = {
  listDatasets: async () => names.map((n, id) => ({ id, name: n, filename: `${n}.csv`, origin: 'upload' as const })),
  loadDataset: async id => data.datasets[names[id]],
  fetchJson: async () => { throw new Error('no network in the replay'); },
};
const datasets = names.map(n => ({ name: n, columns: data.datasets[n].columns }));
const tasks = new Map(data.tasks.filter(t => t.verified && t.expected).map(t => [t.id, t]));

const toSteps = (steps: { type: string; config: Record<string, string> }[]): Step[] =>
  steps.map((s, i) => ({ id: `s${i}`, type: s.type, name: s.type, description: '', config: { ...s.config } }));

async function score(steps: Step[], task: Task): Promise<{ correct: boolean; rowsRight: boolean }> {
  try {
    const out = await runFlow(steps, ctx, () => {});
    const exp = task.expected!;
    const correct = JSON.stringify(out.columns) === JSON.stringify(exp.columns) && JSON.stringify(out.rows) === JSON.stringify(exp.rows);
    const subset = out.columns.length > 0 && out.columns.every(c => exp.columns.includes(c));
    const rowsRight = correct || (subset && JSON.stringify(exp.rows.map(r => Object.fromEntries(out.columns.map(c => [c, r[c]])))) === JSON.stringify(out.rows));
    return { correct, rowsRight };
  } catch { return { correct: false, rowsRight: false }; }
}

const dryRun = async (steps: Step[]) => {
  try { return { result: await runFlow(steps, ctx, () => {}, { dryRun: true }) }; }
  catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
};

interface RunRow { task: string; split: string; request: string; steps?: { repair?: { type: string; config: Record<string, string> }[] } }
const files = readdirSync('backend/eval/runs').filter(f => f.endsWith('.json') && !/summary|scored|analysis|baseline|retrieval|replay/.test(f) && f.startsWith(prefix)).sort();

const total = { drafts: 0, before: 0, after: 0, fixed: 0, broken: 0, rowsBefore: 0, rowsAfter: 0 };
const bySplit = new Map<string, { drafts: number; before: number; after: number }>();
const cases: unknown[] = [];
for (const f of files) {
  let run: { rows?: RunRow[] };
  try { run = JSON.parse(readFileSync(`backend/eval/runs/${f}`, 'utf-8')); } catch { continue; }
  if (!Array.isArray(run.rows)) continue;
  for (const row of run.rows) {
    const task = tasks.get(row.task);
    const draft = row.steps?.repair;
    if (!task || !draft?.length) continue;
    const start = toSteps(draft);
    const before = await score(start, task);
    const r = await checkByRunning(start, {
      test: dryRun,
      revise: async steps => ({ nodes: steps, valid: true, unchanged: true, issues: [] }),
      request: task.request, datasets,
    });
    const after = await score(r.steps, task);
    total.drafts++;
    total.before += +before.correct; total.after += +after.correct;
    total.rowsBefore += +before.rowsRight; total.rowsAfter += +after.rowsRight;
    if (!before.correct && after.correct) total.fixed++;
    if (before.correct && !after.correct) total.broken++;
    const s = bySplit.get(task.split) ?? { drafts: 0, before: 0, after: 0 };
    s.drafts++; s.before += +before.correct; s.after += +after.correct;
    bySplit.set(task.split, s);
    if (outFile) cases.push({ file: f, task: task.id, split: task.split, before: before.correct, after: after.correct, rounds: r.rounds.map(x => x.detail), steps: r.steps.map(s => ({ type: s.type, config: s.config })) });
  }
}

const pct = (n: number) => `${((100 * n) / Math.max(total.drafts, 1)).toFixed(1)}%`;
console.log(`${files.length} run files, ${total.drafts} drafts`);
console.log(`exact correct: draft ${total.before} (${pct(total.before)}) -> rules ${total.after} (${pct(total.after)}); fixed ${total.fixed}, broken ${total.broken}`);
console.log(`right rows:    draft ${total.rowsBefore} (${pct(total.rowsBefore)}) -> rules ${total.rowsAfter} (${pct(total.rowsAfter)})`);
for (const [split, s] of [...bySplit].sort()) console.log(`  ${split.padEnd(9)} ${String(s.drafts).padStart(5)} drafts: ${s.before} -> ${s.after}`);
if (outFile) writeFileSync(`backend/eval/${outFile}`, JSON.stringify(cases, null, 1));
