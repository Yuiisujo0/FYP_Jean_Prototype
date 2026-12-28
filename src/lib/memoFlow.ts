/**
 * Turns a memo request into a workflow: Read the list -> Keep the rows asked for -> Fill in the memo -> Output. Without a
 * list it is one memo: Start -> Fill in the memo -> Output.
 *
 * The AI only plans (which rows, which column or which words go in which blank). Everything it returns is checked here: a
 * column must exist, words must be in the request, and the filter is run on the list and corrected before anyone sees it.
 */
import type { KnownTemplate } from '../data/memoTemplates.ts';
import type { AgentRound, Flow, Step } from '../types';
import { buildFlow } from '../pipeline/build.ts';
import type { MemoPlanAnswer, MemoRetry } from '../pipeline/memo.ts';
import { checkByRunning, type AgentDeps } from './agent.ts';
import type { MemoField } from './docxTemplate.ts';
import { draftMemo, findTemplates, isInRequest, type Findable, type Match } from './memo.ts';
import { nameOf, perRow } from './memoStep.ts';
import { meaningOf } from './memoWords.ts';

const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/* ---------------- the template ---------------- */

/**
 * The templates that fit a request, best first. The ones jwork only knows by name are searched too: when one of them fits
 * best it is returned as `elsewhere`, so a second-best template is not used without a word.
 */
export function searchTemplates<T extends Findable & { known?: KnownTemplate }>(request: string, ready: T[], away: KnownTemplate[]): { ready: Match<T>[]; elsewhere?: KnownTemplate } {
  const about = (k?: KnownTemplate) => (k ? `${k.title} ${k.english} ${k.malay}` : '');
  const all: (Findable & { t?: T; k?: KnownTemplate })[] = [
    ...ready.map(t => ({ name: t.name, template: { subject: `${t.template.subject} ${about(t.known)}`, text: t.template.text }, t })),
    ...away.map(k => ({ name: '', template: { subject: about(k), text: '' }, k })),
  ];
  const found = findTemplates(request, all);
  return { ready: found.flatMap(m => (m.item.t ? [{ ...m, item: m.item.t }] : [])), elsewhere: found[0]?.item.k };
}

/* ---------------- the list ---------------- */

/** Other names a column is likely to have for the blanks that differ from row to row. */
const COLUMN_NAMES: Record<string, RegExp> = {
  student: /^(student_?)?(full_?)?name$|^student$|^nama(_pelajar|_penuh)?$/,
  matric: /^matri[ck](_?(no|number|num|id))?$|^no_matri[ck]$|^student_(id|no|number)$/,
  iris_code: /^(kod_)?iris(_project)?(_code)?$/,
  funder_code: /^funders?(_project)?_code$|^grant_code$/,
};
/** Details about the person writing the memo, not about a row: a "faculty" column is the student's, not the sender's. */
const isSender = (f: MemoField) => f.personal && f.id !== 'leader';

/** "Approved amount (RM) (row 1)" is about the approved amount. A list has one row for each memo, so it fills row 1. */
const bare = (s: string) => key(s.replace(/\([^)]*\)/g, ' '));

/** The column that plainly holds this detail, by its name alone. */
export function columnFor(field: MemoField, columns: string[]): string | undefined {
  if (isSender(field) || field.kind === 'tick' || field.id === 'date' || /_[2-9]$/.test(field.id)) return undefined;
  const id = field.id.replace(/_1$/, '');
  return columns.find(c => [id, bare(field.english), bare(field.label)].includes(key(c)) || COLUMN_NAMES[id]?.test(key(c)) || meaningOf(c)?.id === id);
}

/** The blanks worth asking the AI about. With a list, who the memo is about and the spare rows of a table are left out. */
export const blanksToAsk = (fields: MemoField[], columns: string[] | null) => fields
  .filter(f => f.kind !== 'tick' && !(columns && (f.optional || ((f.id === 'student' || f.id === 'matric') && columnFor(f, columns)))))
  .map(({ id, label, english }) => ({ id, label, english }));

const MANY = /\b(each|every|everyone|everybody|all|list|lists|per|both|setiap|semua|senarai|masing)\b/i;
/** Whether a memo request is about the people in a list, so it cannot be built before that list is there. */
export const asksForList = (request: string) => MANY.test(request);
const singular = (s: string) => key(s).split('_').filter(w => w.length > 2).map(w => w.replace(/s$/, ''));

/** Details of the project, which any list of a project may have. They do not show that a list is the one a memo is about. */
const OF_PROJECT = new Set(['leader', 'iris_code', 'funder_code', 'title', 'funder']);

/** The list a request is about, or null when it reads like one memo or no list fits. The person can change it. */
export function pickList<T extends { name: string; columns: string[] }>(request: string, lists: T[], fields: MemoField[]): T | null {
  if (!asksForList(request)) return null;
  const asked = new Set(singular(request));
  const scored = lists.map(list => {
    const named = new Set(singular(list.name).filter(w => asked.has(w))).size;
    const held = fields.filter(f => columnFor(f, list.columns));
    if (!named && held.every(f => OF_PROJECT.has(f.id))) return { list, score: 0 };
    return { list, score: 3 * named + 2 * held.length + new Set(list.columns.flatMap(singular).filter(w => asked.has(w))).size };
  }).sort((a, b) => b.score - a.score);
  return scored[0]?.score >= 3 ? scored[0].list : null;
}

type List = { name: string; columns: string[] };
/**
 * The list for a memo request, or that one is missing. A list the person added comes before the ones that come with jwork.
 * `ready` need not be in the Data library yet, but it is never used by itself once the person has added a list of their own.
 */
export function listFor<T extends List>(request: string, lists: T[], fields: MemoField[], ready: List, samples: string[]): { list: T | List | null; missing: boolean } {
  const own = lists.filter(l => l.name !== ready.name && !samples.includes(l.name));
  const list = pickList(request, own, fields) ?? pickList(request, lists, fields) ?? (own.length ? null : pickList(request, [ready], fields));
  return { list, missing: !list && asksForList(request) };
}

/* ---------------- the blanks ---------------- */

export interface Filled {
  /** Blank -> what the step writes in it: words, {column} or {today}. */
  config: Record<string, string>;
  /** What the AI offered that is not in the request, by blank. Left out. */
  doubts: Record<string, string>;
}

export function fillFrom(fields: MemoField[], request: string, plan: Pick<MemoPlanAnswer, 'columns' | 'words'>, columns: string[], saved: Record<string, string>, today?: string): Filled {
  const draft = draftMemo(fields, request, plan.words, saved, today);
  const config: Record<string, string> = {};
  const doubts = { ...draft.doubts };
  // A column whose name says which blank it is for belongs to that blank, whatever the AI matched it with (a small model once
  // put the project code in the date).
  const plain = new Map(fields.flatMap(f => { const c = columnFor(f, columns); return c ? [[f.id, c] as const] : []; }));
  const taken = new Set(plain.values());
  const use = (id: string, column: string) => { config[id] = `{${column}}`; taken.add(column); delete doubts[id]; };
  for (const f of fields) {
    const entry = draft.entries[f.id], own = plain.get(f.id), offered = plan.columns[f.id];
    const fits = columns.includes(offered) && !taken.has(offered) && !isSender(f) && f.kind !== 'tick' && (f.kind !== 'date' || /date|tarikh/i.test(offered));
    // Who each memo is about comes from the list. For the rest, what the person wrote comes first: "project leader Dr San" is
    // meant for every memo. Then the list, then what was saved.
    if (own && (f.id === 'student' || f.id === 'matric')) use(f.id, own);
    else if (entry?.source === 'yours') config[f.id] = entry.value;
    else if (own) use(f.id, own);
    else if (fits) use(f.id, offered);
    else if (entry) config[f.id] = entry.source === 'today' ? '{today}' : entry.value;
  }
  return { config, doubts };
}

/** Where the words in a blank came from, for the colours on the memo. */
export type Origin = 'list' | 'yours' | 'saved' | 'today' | 'typed';
export function originOf(text: string, field: MemoField, request: string, saved: Record<string, string>): Origin {
  if (/^\{\{?\s*today\s*\}?\}$/i.test(text.trim())) return 'today';
  if (perRow(text)) return 'list';
  if (isInRequest(text, request, field.kind)) return 'yours';
  return saved[field.id]?.trim() === text.trim() ? 'saved' : 'typed';
}

/* ---------------- the workflow ---------------- */

/** The request without the words that only go on the memo, so the check of the filter does not look for them in the list. */
export function aboutTheList(request: string, words: Record<string, string>): string {
  let text = request;
  for (const w of Object.values(words).sort((a, b) => b.length - a.length)) {
    const at = w.length > 1 ? text.toLowerCase().indexOf(w.toLowerCase()) : -1;
    if (at >= 0) text = `${text.slice(0, at)} ${text.slice(at + w.length)}`;
  }
  return text.replace(/\s+/g, ' ').trim();
}

const listDraft = (list: string, condition: string): Record<string, string>[] => [
  { type: 'READ_CSV', file: list },
  ...(condition ? [{ type: 'FILTER', condition }] : []),
  { type: 'OUTPUT', format: 'table' },
];

export function memoFlow(request: string, template: string, config: Record<string, string>, listSteps: Step[] | null): Flow {
  const before = listSteps ? listSteps.filter(s => s.type !== 'OUTPUT').map(s => ({ type: s.type, ...s.config })) : [{ type: 'INPUT', source: 'request' }];
  const flow = buildFlow({ steps: [...before, { type: 'MEMO', ...config, template }, { type: 'OUTPUT', format: 'memos in Word' }] }, request);
  for (const s of flow.nodes) {
    if (s.type === 'MEMO') { s.name = 'Fill in the memo'; s.description = listSteps ? 'One memo for each row that is left.' : 'Fill in the Word template.'; }
    if (s.type === 'OUTPUT') { s.name = 'Memos to review'; s.description = 'Read them, then approve.'; }
  }
  return flow;
}

export interface MemoTask {
  request: string;
  template: { name: string; fields: MemoField[] };
  list: { name: string; columns: string[] } | null;
  saved: Record<string, string>;
}
export interface MemoTools {
  /** The words of a request for one memo. */
  read: () => Promise<Record<string, string>>;
  /** The plan for memos from a list. */
  plan: (retry?: MemoRetry) => Promise<MemoPlanAnswer>;
  test: AgentDeps['test'];
  onRound?: AgentDeps['onRound'];
}

/** Plans, checks and builds the workflow. */
export async function buildMemoFlow({ request, template, list, saved }: MemoTask, tools: MemoTools): Promise<Flow> {
  const { fields } = template;
  let steps: Step[] | null = null;
  let rounds: AgentRound[] = [];
  let filled: Filled;
  if (list) {
    const plan = await tools.plan();
    filled = fillFrom(fields, request, plan, list.columns, saved);
    const checked = await checkByRunning(buildFlow({ steps: listDraft(list.name, plan.condition) }, request).nodes, {
      test: tools.test,
      onRound: tools.onRound,
      request: aboutTheList(request, plan.words),
      datasets: [list],
      revise: async (now, observation) => {
        const condition = now.find(s => s.type === 'FILTER')?.config.condition ?? '';
        const again = (await tools.plan({ condition, observation: observation.slice(0, 2000) })).condition;
        return { nodes: buildFlow({ steps: listDraft(list.name, again) }, request).nodes, valid: true, unchanged: again === condition, issues: [] };
      },
    });
    ({ steps, rounds } = checked);
  } else {
    filled = fillFrom(fields, request, { columns: {}, words: await tools.read() }, [], saved);
  }
  const flow = memoFlow(request, template.name, filled.config, steps);
  // The whole workflow is run too, so a mistake in the memo step is found here and not by the person.
  const whole = await tools.test(flow.nodes);
  if ('error' in whole) throw new Error(whole.error);
  const left = Object.entries(filled.doubts).map(([id, v]) => `“${v}” for ${nameOf(fields.find(f => f.id === id)!)}`);
  if (left.length) {
    rounds = [...rounds, { round: rounds.length + 1, signals: [], sent: '', outcome: 'clean', detail: `The AI suggested ${left.join(' and ')}. You did not write that, so it was left out.` }];
  }
  return { ...flow, checks: rounds };
}
