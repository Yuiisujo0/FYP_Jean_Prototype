/**
 * Runs a demo workflow (src/data/demoScenes.ts) with the real engine on CSV text held in memory: a dry run, so nothing is
 * saved and nothing is fetched, and the user's Data library is not touched. The caller passes the CSV text by dataset name
 * (the Overview passes the bundled samples; the test reads the same files from disk).
 */
import type { RunResult, Step } from '../types';
import { runFlow, type RunContext } from './engine.ts';
import { parseCsv } from './tables.ts';

export async function runDemo(steps: Step[], csv: Record<string, string>): Promise<RunResult> {
  const names = Object.keys(csv);
  const ctx: RunContext = {
    listDatasets: async () => names.map((name, i) => ({ id: i + 1, name, filename: `${name}.csv` })),
    loadDataset: async id => parseCsv(csv[names[id - 1]]),
    fetchJson: async () => { throw new Error('The demo does not fetch anything.'); },
  };
  return runFlow(steps, ctx, () => {}, { dryRun: true });
}
