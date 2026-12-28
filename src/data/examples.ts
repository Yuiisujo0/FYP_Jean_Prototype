/**
 * Example requests shown on the landing cover, on Generate and in small-talk replies. Each is a job someone working in a
 * company might be asked to do, and each runs on the bundled sample data (src/data/samples), so a first-time visitor
 * can try one without uploading anything.
 */
export const EXAMPLES = [
  'List the staff in the Sales & Marketing unit earning over 6000, highest salary first',
  'From sales orders, list the pending orders, largest quantity first',
  'From sales orders, count the orders for each status',
  'From inventory, list the items with fewer than 5 in stock and their supplier',
  'Email each student who scored below 50 in the exam about the resit',
];

/** Shorter labels for the landing cover's chips; each fills the prompt box with the full example. */
export const EXAMPLE_LABELS = ['Sales staff over 6,000', 'Pending orders', 'Orders by status', 'Low stock', 'Email who failed'];

/** Requests that end in a memo, shown first on Generate when the templates are there. The first one works on the list that comes with jwork. */
export const MEMO_EXAMPLES = [
  'Prepare an appointment memo for each new research assistant in my list. Project leader Dr San.',
  'Appoint Ali bin Abu, matric 21030045, as graduate research assistant. Project leader Dr San.',
];
