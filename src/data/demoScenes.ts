/**
 * The scenes of the live demo on the Overview (src/features/demo/LiveDemo.tsx). Each is a request someone in a company
 * might type, the workflow jwork would build for it, then a follow-up message and the workflow after it. The workflows are
 * written out here, not generated, so the demo costs nothing and cannot fail; but they are real: the demo runs them with the
 * engine on the bundled sample data (src/data/samples), so every number and row it shows is the true result.
 * Words are kept short on purpose: a step is named in two or three words, a reply in one short line.
 * tests/demo-scenes.test.ts runs every scene and checks the results.
 */
import type { Step } from '../types';

export interface DemoTurn {
  /** What the person types. */
  ask: string;
  /**
   * The AI's first plan, when the scene shows jwork catching a mistake in it. The demo runs it, checks it against the
   * request with the real checks and repairs it with the real rules (src/lib/demoRun.ts `checkDemo`); `steps` must be
   * what that repair gives (tests/demo-scenes.test.ts holds it to that).
   */
  draft?: Step[];
  /** jwork's one-line answer. */
  reply: string;
  steps: Step[];
}

export interface DemoScene {
  /** Short label for the scene's tab. */
  label: string;
  /** The sample dataset the workflow reads. */
  dataset: string;
  first: DemoTurn;
  followUp: DemoTurn;
}

const step = (id: string, type: string, name: string, config: Record<string, string>): Step =>
  ({ id, type, name, description: '', config });

const read = (dataset: string, name: string) => step('read', 'READ_CSV', name, { file: dataset, delimiter: ',' });
const output = step('out', 'OUTPUT', 'Table', { format: 'table' });

const staff = read('staff_list', 'Staff list');
const overSix = step('keep', 'FILTER', 'Over 6,000', { condition: 'Unit == "Sales & Marketing" and Monthly Salary (RM) > 6000' });
const byPay = step('sort', 'TRANSFORM', 'Highest first', { operation: 'sort by Monthly Salary (RM) desc' });
const staffCols = step('cols', 'TRANSFORM', 'Pick columns', { operation: 'select columns Full Name, Position, Monthly Salary (RM)' });

const orders = read('sales_orders', 'Sales orders');
const byQty = step('sort', 'TRANSFORM', 'Biggest first', { operation: 'sort by quantity desc' });
const byCount = step('sort', 'TRANSFORM', 'Most first', { operation: 'sort by count desc' });

const stock = read('inventory', 'Inventory');
const count = read('stock_count', 'Stock count');
const kuching = step('keep', 'FILTER', 'Under 5', { condition: 'Qty On Hand < 5' });
const underFive = step('keep', 'FILTER', 'Under 5', { condition: 'stock < 5' });
const stockCols = step('cols', 'TRANSFORM', 'Pick columns', { operation: 'select columns item, stock, supplier' });

export const DEMO_SCENES: DemoScene[] = [
  {
    // The AI drops "Kuching HQ"; a rule puts it back. Two items have no count: they are shown, not lost.
    label: 'Catches mistakes',
    dataset: 'stock_count',
    first: {
      ask: 'Items under 5 in stock at Kuching HQ',
      draft: [count, kuching, output],
      reply: '4 items. 2 more have no count: check them.',
      steps: [count, step('keep', 'FILTER', 'Under 5 at HQ', { condition: 'Qty On Hand < 5 and Location == "Kuching HQ"' }), output],
    },
    followUp: {
      ask: 'Add the ones with no count',
      reply: 'Added the 2 blank counts.',
      steps: [count, step('keep', 'FILTER', 'Under 5 or blank', { condition: '(Qty On Hand < 5 or Qty On Hand is blank) and Location == "Kuching HQ"' }), output],
    },
  },
  {
    label: 'Top earners',
    dataset: 'staff_list',
    first: {
      ask: 'Sales & Marketing staff earning over 6000, highest first',
      reply: 'Done, in 5 steps.',
      steps: [staff, overSix, byPay, staffCols, output],
    },
    followUp: {
      ask: 'Only the top 3',
      reply: 'Added a “Top 3” step.',
      steps: [staff, overSix, byPay, step('top', 'TRANSFORM', 'Top 3', { operation: 'limit 3' }), staffCols, output],
    },
  },
  {
    label: 'Pending orders',
    dataset: 'sales_orders',
    first: {
      ask: 'Pending sales orders, biggest quantity first',
      reply: 'Done, in 4 steps.',
      steps: [orders, step('keep', 'FILTER', 'Pending', { condition: 'status == pending' }), byQty, output],
    },
    followUp: {
      ask: 'Just the South region',
      reply: 'Changed the filter.',
      steps: [orders, step('keep', 'FILTER', 'Pending, South', { condition: 'status == pending and region == South' }), byQty, output],
    },
  },
  {
    label: 'Orders by status',
    dataset: 'sales_orders',
    first: {
      ask: 'Count the sales orders for each status',
      reply: 'Done, in 4 steps.',
      steps: [orders, step('group', 'TRANSFORM', 'Count by status', { operation: 'group by status: count' }), byCount, output],
    },
    followUp: {
      ask: 'Add the total quantity too',
      reply: 'Added a total column.',
      steps: [orders, step('group', 'TRANSFORM', 'Count + total', { operation: 'group by status: count, sum quantity' }), byCount, output],
    },
  },
  {
    label: 'Low stock',
    dataset: 'inventory',
    first: {
      ask: 'Inventory items under 5 in stock, with their supplier',
      reply: 'Done, in 4 steps.',
      steps: [stock, underFive, stockCols, output],
    },
    followUp: {
      ask: 'Lowest stock first',
      reply: 'Added a sort.',
      steps: [stock, underFive, step('sort', 'TRANSFORM', 'Lowest first', { operation: 'sort by stock' }), stockCols, output],
    },
  },
];
