/**
 * Sample datasets bundled with the site, so a first-time visitor can try the example requests without uploading a file.
 * employees, sales_orders and inventory are the small made-up tables used in the evaluation (backend/eval/datasets).
 * staff_list is laid out like a company HR export (column names with spaces and brackets, "Sales & Marketing" as a unit);
 * it was made by hand for trying jwork (docs/test-data/HR_export_Q3.xlsx) and is not in the evaluation. exam_results is for
 * trying the "Email each person" step: two of its failing students have a blank or a wrong address, so the review has
 * something to catch. Its addresses are at example.com, which cannot receive mail. No real person is in any of them.
 */
import employees from '../data/samples/employees.csv?raw';
import examResults from '../data/samples/exam_results.csv?raw';
import inventory from '../data/samples/inventory.csv?raw';
import researchAssistants from '../data/samples/research_assistants.csv?raw';
import salesOrders from '../data/samples/sales_orders.csv?raw';
import staffList from '../data/samples/staff_list.csv?raw';
import { listDatasets, saveTable } from './library';
import { parseCsv } from './tables';

const SAMPLES: [string, string][] = [
  ['staff_list', staffList],
  ['employees', employees],
  ['sales_orders', salesOrders],
  ['inventory', inventory],
  ['exam_results', examResults],
];

export const SAMPLE_NAMES = SAMPLES.map(([name]) => name);

/** Adds the sample datasets that are not in the Data library yet. Returns how many were added. */
export async function addSampleData(): Promise<number> {
  const have = new Set((await listDatasets()).map(d => d.name));
  let added = 0;
  for (const [name, text] of SAMPLES) {
    if (have.has(name)) continue;
    await saveTable(name, parseCsv(text));
    added++;
  }
  return added;
}

/**
 * The list that comes with jwork for memos, ready like the templates are; it is put in the Data library when it is first used.
 * The people in it are not real. One new assistant has no matric number, and one is already appointed.
 */
const memoTable = parseCsv(researchAssistants);
export const MEMO_SAMPLE = { name: 'research_assistants', columns: memoTable.columns, rowCount: memoTable.rows.length };
export async function addMemoSample(): Promise<boolean> {
  if ((await listDatasets()).some(d => d.name === MEMO_SAMPLE.name)) return false;
  await saveTable(MEMO_SAMPLE.name, memoTable);
  return true;
}
