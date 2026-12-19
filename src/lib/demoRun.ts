/**
 * Runs a demo workflow (src/data/demoScenes.ts) with the real engine on CSV text held in memory: a dry run, so nothing is
 * saved and nothing is fetched, and the user's Data library is not touched. The caller passes the CSV text by dataset name
 * (the Overview passes the bundled samples; the test reads the same files from disk).
 *
 * `checkDemo` does what the agent does with a first plan, with no AI: run it, check it against the request, and repair it
 * with the rules. The demo shows what that finds, so it can only ever show a catch jwork really makes.
 */
import type { RunResult, Step } from '../types';
import { runFlow, type RunContext } from './engine.ts';
import { groundingFindings } from './grounding.ts';
import { repairByRules } from './repair.ts';
import { parseCsv } from './tables.ts';

/** The demo's "today", so a scene with dates shows the same answer on every day. */
export const DEMO_TODAY = '2026-12-12';

function contextFor(csv: Record<string, string>): RunContext {
  const names = Object.keys(csv);
  return {
    listDatasets: async () => names.map((name, i) => ({ id: i + 1, name, filename: `${name}.csv` })),
    loadDataset: async id => parseCsv(csv[names[id - 1]]),
    fetchJson: async () => { throw new Error('The demo does not fetch anything.'); },
    today: DEMO_TODAY,
  };
}

export async function runDemo(steps: Step[], csv: Record<string, string>): Promise<RunResult> {
  return runFlow(steps, contextFor(csv), () => {}, { dryRun: true });
}

export interface DemoCheck {
  /** The plan after the rules' repair (the draft itself if nothing was found). */
  steps: Step[];
  /** What was caught, in a few words, e.g. “Kuching HQ” was left out. Empty when nothing was. */
  caught: string;
}

/** Runs the AI's first plan, checks it against the request and repairs it with the rules, as the agent does, with no AI. */
export async function checkDemo(request: string, draft: Step[], csv: Record<string, string>): Promise<DemoCheck> {
  const result = await runDemo(draft, csv);
  const datasets = Object.keys(csv).map(name => ({ name, columns: name === result.input?.name.replace(/[“”]/g, '') ? result.input.columns : [] }));
  const findings = groundingFindings(request, draft, result.input, datasets, result.rows.length);
  const fixed = repairByRules(request, draft, findings, result.input, datasets);
  if (!fixed) return { steps: draft, caught: '' };
  const f = findings[0];
  const caught = f.kind === 'unused_value' ? `“${f.value}” was left out of the plan.`
    : f.kind === 'wrong_bound' ? `the limit was off by one (${f.value}).`
    : f.kind === 'wrong_column' ? `“${f.value}” was looked for in the wrong column.`
    : 'a step did not match your words.';
  return { steps: fixed.steps, caught };
}
