/** Connects the execution engine to the data library (stored in this browser) and the network. */
import { DATASETS_CHANGED, getDataset, listDatasets, noteDatabaseRead, saveResult } from './library';
import { readLinked } from './connector';
import { loadTemplate } from './templateStore';
import type { ActContext, RunContext, Table } from './engine';

/** Where approved actions are made: a saved table goes into the Data library. */
export const actContext: ActContext = { saveTable: (name, table, mode) => saveResult(name, table, mode) };

/*
 * The rows of the last few datasets a run read. The preview runs the workflow on every edit and the agent runs it several
 * times per check; reading 50,000 rows back from the browser's storage took about 85 ms of a 130 ms run, the run itself
 * about 25 ms (measured 2026-12-06). An entry is used only while the stored record still has the same update time, row
 * count and columns, so a change made in another tab is read afresh. The engine never changes the rows it is given
 * (it builds new rows and arrays), so sharing them between runs is safe.
 */
const KEEP = 4;
const cache = new Map<number, { stamp: string; table: Table }>();
const stampOf = (d: { updatedAt: number; rowCount: number; columns: string[] }) => `${d.updatedAt}|${d.rowCount}|${d.columns.join('\u0000')}`;
if (typeof window !== 'undefined') window.addEventListener(DATASETS_CHANGED, () => cache.clear());

async function loadDataset(id: number): Promise<Table> {
  const info = (await listDatasets()).find(d => d.id === id);   // the small records only, not the rows
  if (info?.origin === 'database' && info.link) {
    // A table in the company database: read through the connector (kept a few minutes, see connector.ts), never stored here.
    const r = await readLinked(info.link);
    void noteDatabaseRead(id, r.columns, r.total).catch(() => {});
    return { columns: r.columns, rows: r.rows, ...(r.truncated ? { partial: { total: r.total } } : {}) };
  }
  const hit = cache.get(id);
  if (info && hit && hit.stamp === stampOf(info)) {
    cache.delete(id);
    cache.set(id, hit);   // most recently used last
    return hit.table;
  }
  const d = await getDataset(id);
  if (!d) throw new Error('That dataset no longer exists in your data library.');
  const table = { columns: d.columns, rows: d.rows };
  cache.delete(id);
  cache.set(id, { stamp: stampOf(d), table });
  while (cache.size > KEEP) cache.delete(cache.keys().next().value!);
  return table;
}

export const runContext: RunContext = {
  listDatasets,
  loadDataset,
  loadTemplate,
  fetchJson: async url => {
    let res: Response;
    try {
      res = await fetch(url);
    } catch {
      throw new Error('The request failed. The address may be wrong, or the server does not allow requests from the browser (CORS).');
    }
    if (!res.ok) throw new Error(`The server answered with status ${res.status}.`);
    return res.json();
  },
};
