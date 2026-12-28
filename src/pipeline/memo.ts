/**
 * Asks the model which words of a request belong in which blank of a memo template. It gets the request and the names of the
 * blanks, never the template file or anything saved. It is told to copy, and src/lib/memo.ts checks that it did.
 */
import { callModel, GenerationFailed, looksLikeQuota, ModelOutputError, ProviderUnavailable, type AiLike } from './ai.ts';
import type { ChatMessage } from './types.ts';

export interface MemoBlank { id: string; label: string; english: string }
export interface MemoReading { values: Record<string, string>; model: string; elapsedMs: number; neurons: number }

export const MAX_BLANKS = 60;

export const memoSchema = (blanks: MemoBlank[]) => ({
  type: 'object',
  properties: {
    values: {
      type: 'array',
      items: {
        type: 'object',
        properties: { blank: { type: 'string', enum: blanks.map(b => b.id) }, words: { type: 'string' } },
        required: ['blank', 'words'],
        additionalProperties: false,
      },
    },
  },
  required: ['values'],
  additionalProperties: false,
});

export function memoMessages(request: string, blanks: MemoBlank[]): ChatMessage[] {
  return [
    {
      role: 'system',
      content: [
        'You copy details from a request into the blanks of a university memo.',
        'For each blank that the request gives a detail for, return the blank and the exact words copied from the request.',
        'Copy only the detail itself, not the words around it. Do not translate, shorten, complete or correct it.',
        'Leave out every blank the request says nothing about. Never invent, guess or give an example value.',
        'For a table with rows, use row 1 for the first item in the request, row 2 for the second.',
        '',
        'Example. Blanks: student = Student name; matric = Matric number; faculty = Faculty; iris_code = iRIS project code',
        'Request: "Please hire Siti Aminah binti Yusof (matric 71234) as research assistant."',
        'Answer: {"values":[{"blank":"student","words":"Siti Aminah binti Yusof"},{"blank":"matric","words":"71234"}]}',
      ].join('\n'),
    },
    { role: 'user', content: `Blanks:\n${blanks.map(b => `${b.id} = ${b.english ? `${b.english} (${b.label})` : b.label}`).join('\n')}\n\nRequest: "${request}"` },
  ];
}

/** The model's answer as blank -> words, or null if it is not the expected shape. The first answer for a blank counts. */
export function readMemoAnswer(content: string, blanks: MemoBlank[]): Record<string, string> | null {
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return null; }
  const list = (parsed as { values?: unknown })?.values;
  if (!Array.isArray(list)) return null;
  const known = new Set(blanks.map(b => b.id));
  const values: Record<string, string> = {};
  for (const v of list) {
    const { blank, words } = (v ?? {}) as { blank?: unknown; words?: unknown };
    if (typeof blank !== 'string' || typeof words !== 'string' || !known.has(blank) || !words.trim()) continue;
    values[blank] ??= words.trim().slice(0, 500);
  }
  return values;
}

/** Asks the models in turn, once more if the answer is not usable. */
async function ask<T>(messages: ChatMessage[], schema: object, read: (content: string) => T | null, options: { ai: AiLike; models: string[] }, maxTokens?: number): Promise<{ answer: T; model: string; elapsedMs: number; neurons: number }> {
  const started = Date.now();
  let neurons = 0;
  for (const temperature of [0.1, 0.5]) {
    const failures: string[] = [];
    let badOutput = false;
    for (const model of options.models) {
      try {
        const reply = await callModel(options.ai, model, messages, schema, temperature, maxTokens);
        neurons += reply.neurons;
        const answer = read(reply.content);
        if (answer) return { answer, model, elapsedMs: Date.now() - started, neurons };
        badOutput = true;
        break;                                     // it answered badly: ask again, do not switch
      } catch (e) {
        if (e instanceof ModelOutputError) { badOutput = true; break; }
        failures.push(`${model}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!badOutput) {
      const detail = failures.join(' | ');
      throw new ProviderUnavailable(`No model could answer. ${detail}`.slice(0, 500), looksLikeQuota(detail));
    }
  }
  throw new GenerationFailed('The AI did not give a usable answer. Fill in the blanks yourself, or try again.');
}

export async function readMemoRequest(request: string, blanks: MemoBlank[], options: { ai: AiLike; models: string[] }): Promise<MemoReading> {
  const { answer, ...rest } = await ask(memoMessages(request, blanks), memoSchema(blanks), c => readMemoAnswer(c, blanks), options);
  return { values: answer, ...rest };
}

/* ---------------- one memo for each row of a list ---------------- */

/** The list the memos are made from: its name and columns, never a row. */
export interface MemoList { name: string; columns: string[] }
export interface MemoPlanAnswer {
  /** Which rows get a memo, as a filter; '' for every row. */
  condition: string;
  /** Blank -> the column that holds each row's own value. */
  columns: Record<string, string>;
  /** Blank -> words copied from the request, the same on every memo. */
  words: Record<string, string>;
}
export interface MemoPlanReading extends MemoPlanAnswer { model: string; elapsedMs: number; neurons: number }
/** What was wrong with the filter when it was tried on the list (counts and column names only). */
export interface MemoRetry { condition: string; observation: string }

/** Matching blanks with columns takes a thinking model longer: at 1200 it sometimes used all of it and answered nothing. */
const PLAN_TOKENS = 2500;

export const memoPlanSchema = (blanks: MemoBlank[], list: MemoList) => ({
  type: 'object',
  properties: {
    condition: { type: 'string' },
    from_columns: {
      type: 'array',
      items: {
        type: 'object',
        properties: { blank: { type: 'string', enum: blanks.map(b => b.id) }, column: { type: 'string', enum: list.columns } },
        required: ['blank', 'column'],
        additionalProperties: false,
      },
    },
    from_request: memoSchema(blanks).properties.values,
  },
  required: ['condition', 'from_columns', 'from_request'],
  additionalProperties: false,
});

export function memoPlanMessages(request: string, blanks: MemoBlank[], list: MemoList, retry?: MemoRetry): ChatMessage[] {
  return [
    {
      role: 'system',
      content: [
        'You plan university memos that are made from a list: one memo for each row that the request asks for.',
        'condition: which rows get a memo, as a filter on the columns of the list. Use < <= > >= == != contains in, joined by and / or. Examples: status == pending ; start_date >= 2027-01-01 ; status == active and hours > 10. Leave it empty when the request asks for every row. Use only what the request says.',
        'from_columns: the blanks that a column of the list answers, because the value is different for each row. A column answers a blank only if it holds that same detail.',
        'from_request: the blanks that the request itself answers, with the exact words copied from the request. Copy only the detail itself. These are the same on every memo.',
        'Leave out every blank that neither a column nor the request answers. Never invent, guess or give an example value.',
        '',
        'Example. Columns: full_name, staff_no, unit, result. Blanks: person = Name; number = Staff number; head = Head of unit; phone = Phone',
        'Request: "Write a memo for everyone who passed in my list. The head of unit is Puan Salmah."',
        'Answer: {"condition":"result == passed","from_columns":[{"blank":"person","column":"full_name"},{"blank":"number","column":"staff_no"}],"from_request":[{"blank":"head","words":"Puan Salmah"}]}',
      ].join('\n'),
    },
    { role: 'user', content: `List: ${list.name}\nColumns: ${list.columns.join(', ')}\n\nBlanks:\n${blanks.map(b => `${b.id} = ${b.english ? `${b.english} (${b.label})` : b.label}`).join('\n')}\n\nRequest: "${request}"` },
    ...(retry ? [{ role: 'user' as const, content: `You answered with the condition "${retry.condition}". It was tried on the list, and this was seen:\n${retry.observation}\n\nGive the whole answer again with the condition corrected. If the condition was right, give the same one.` }] : []),
  ];
}

export function readMemoPlan(content: string, blanks: MemoBlank[], list: MemoList): MemoPlanAnswer | null {
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return null; }
  const { condition, from_columns, from_request } = (parsed ?? {}) as Record<string, unknown>;
  if (typeof condition !== 'string' || !Array.isArray(from_columns)) return null;
  const words = readMemoAnswer(JSON.stringify({ values: from_request }), blanks);
  if (!words) return null;
  const known = new Set(blanks.map(b => b.id));
  const columns: Record<string, string> = {};
  for (const item of from_columns) {
    const { blank, column } = (item ?? {}) as { blank?: unknown; column?: unknown };
    if (typeof blank === 'string' && known.has(blank) && typeof column === 'string' && list.columns.includes(column)) columns[blank] ??= column;
  }
  return { condition: condition.trim().slice(0, 500), columns, words };
}

export async function planMemoList(request: string, blanks: MemoBlank[], list: MemoList, options: { ai: AiLike; models: string[]; retry?: MemoRetry }): Promise<MemoPlanReading> {
  const { answer, ...rest } = await ask(memoPlanMessages(request, blanks, list, options.retry), memoPlanSchema(blanks, list), c => readMemoPlan(c, blanks, list), options, PLAN_TOKENS);
  return { ...answer, ...rest };
}
