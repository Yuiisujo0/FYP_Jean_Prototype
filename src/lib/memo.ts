/**
 * Writing a memo from a request: choose the template, then decide what goes in each blank and say where it came from.
 *
 * The rule that matters: a detail goes into the memo by itself only if the person wrote it (or saved it earlier). The AI may
 * only point at words in the request. Anything else it returns is held back and shown as a question.
 */
import { isMonthName, localToday, todayNumber, valueDay } from './dates.ts';
import type { MemoField, Template } from './docxTemplate.ts';
import { topicWords } from './memoWords.ts';

/* ---------------- finding the template ---------------- */

export interface Findable { name: string; template: Pick<Template, 'subject' | 'text'> }
export interface Match<T> { item: T; score: number; /** The words of the subject or the name that the request is about. */ because: string[] }

/** What the request says it is NOT about ("no budget changes", "without moving money") must not pick the template. */
const withoutDenied = (s: string) => s.replace(/\b(no|not|without|never|tanpa|tidak|bukan)\b[^.,;:!?]*/gi, m => (/^no\.?\s*(matri|vot|\d)/i.test(m) ? m : ' '));

/** The templates that fit a request, best first. Words that every template has count for little; the subject counts most. */
export function findTemplates<T extends Findable>(request: string, library: T[]): Match<T>[] {
  const asked = topicWords(withoutDenied(request), true);
  const read = library.map(item => ({
    item,
    title: new Set(topicWords(`${item.template.subject} ${item.name.replace(/\.docx$/i, '')}`, false)),
    body: new Set(topicWords(item.template.text, false)),
  }));
  const rarity = (w: string) => {
    const having = read.filter(r => r.title.has(w) || r.body.has(w)).length;
    return Math.log(1 + (read.length + 1) / (having + 0.5));
  };
  return read.map(r => {
    const because = asked.filter(w => r.title.has(w));
    const score = asked.reduce((sum, w) => sum + (r.title.has(w) ? 3 : r.body.has(w) ? 1 : 0) * rarity(w), 0);
    return { item: r.item, score, because };
  }).filter(m => m.because.length > 0).sort((a, b) => b.score - a.score);
}

/** True when the first match is not clearly better than the second, so the person should look at both. */
export const isClose = (matches: { score: number }[]) => matches.length > 1 && matches[1].score > matches[0].score * 0.8;

/* ---------------- filling the blanks ---------------- */

/** yours: written in the request. saved: from the last memo. today: today's date. typed: entered in the form. */
export type Source = 'yours' | 'saved' | 'today' | 'typed';
export interface Entry { value: string; source: Source }
export interface MemoDraft {
  entries: Record<string, Entry>;
  /** What the AI offered that is not in the request. Never written in by itself. */
  doubts: Record<string, string>;
}

const words = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** 3,000.00 and RM3000 are the same amount. */
const amounts = (s: string) => [...s.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map(m => Number(m[0].replace(/,/g, '')));

/** True if the person really wrote this: the same words in a row, or for money the same amount. */
export function isInRequest(value: string, request: string, kind: MemoField['kind']): boolean {
  const v = words(value);
  if (!v) return false;
  if (` ${words(request)} `.includes(` ${v} `)) return true;
  if (kind !== 'money') return false;
  const mine = amounts(value);
  return mine.length === 1 && amounts(request).includes(mine[0]) && !/\p{L}/u.test(value.replace(/RM(?=\s*\d)/gi, ''));
}

/** Words that say what kind of memo it is, in English and Malay. */
const KIND_OF_MEMO = new Set(('a an the my our new external research grant grants project memo memorandum letter form registration extension application appointment graduate assistant virement vote activity '
  + 'geran luar projek penyelidikan surat borang pendaftaran perlanjutan permohonan lantikan pembantu penyelidik siswazah aktiviti vot baru saya kami').split(' '));
const TITLE_BEFORE = /\b(?:title|titled|called|named|tajuk|tajuk projek|bertajuk|(?:title|project|tajuk|projek) (?:is|ialah|adalah))$/;

/**
 * "Register an external grant for Dr San" says what the memo is for, but a small model once gave "external grant for Dr San"
 * as the title of the project. Such words are the title only when the person says so ("project title: ...") or quotes them.
 */
function isTheTask(value: string, request: string): boolean {
  const v = words(value), text = ` ${words(request)} `;
  const kind = v.split(/ ?\b(?:for|untuk|bagi)\b/)[0];
  if (!kind || !kind.split(' ').every(w => KIND_OF_MEMO.has(w))) return false;
  if (["\"", '“', "'", '‘'].some(q => request.toLowerCase().includes(q + value.toLowerCase()))) return false;
  return !text.split(` ${v} `).slice(0, -1).some(before => TITLE_BEFORE.test(before));
}

const MALAY_MONTHS = ['Januari', 'Februari', 'Mac', 'April', 'Mei', 'Jun', 'Julai', 'Ogos', 'September', 'Oktober', 'November', 'Disember'];
export function malayDate(day: number): string {
  const d = new Date(day * 86_400_000);
  return `${d.getUTCDate()} ${MALAY_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "Project leader Dr Farah" for the project leader is "Dr Farah": the name of the blank is not part of the detail. */
function withoutName(value: string, field: Pick<MemoField, 'label' | 'english'>): string {
  for (const name of [field.english, field.label]) {
    if (!name || value.length <= name.length || value.slice(0, name.length).toLowerCase() !== name.toLowerCase()) continue;
    const rest = value.slice(name.length);
    if (/^[\s:=]/.test(rest)) return rest.replace(/^[\s:=]*(is\s+|ialah\s+)?/i, '') || value;
  }
  return value;
}

/** The value as the memo writes it: dates in Malay, amounts with commas, and with RM only if the template does not have it. */
export function asWritten(value: string, field: Pick<MemoField, 'kind' | 'label'>, today = localToday()): string {
  const v = value.trim();
  if (field.kind === 'date') {
    const day = valueDay(v, todayNumber(today));
    if (day !== null) return malayDate(day);
    // "1 March" without a year: only the month is put in Malay, the year is not guessed.
    const m = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)$/i.exec(v);
    if (m && isMonthName(m[2])) return malayDate(valueDay(`${m[1]} ${m[2]} 2000`, 0) ?? 0).replace(/ \d{4}$/, '');
  }
  if (field.kind === 'money') {
    const n = amounts(v);
    if (n.length === 1 && !/\p{L}/u.test(v.replace(/RM(?=\s*\d)/gi, ''))) {
      const amount = n[0].toLocaleString('en-MY', { minimumFractionDigits: Number.isInteger(n[0]) ? 0 : 2, maximumFractionDigits: 2 });
      return /\bRM\b/.test(field.label) ? amount : `RM ${amount}`;
    }
  }
  // The template writes "Fakulti", "V" or "Samb." in front of the blank, so the value does not repeat it.
  if (/^fakulti$/i.test(field.label)) return v.replace(/^fakulti\s+/i, '');
  if (/\bvot\b/i.test(field.label) && !/RM/.test(field.label)) return v.replace(/^(vote?|v)\s*(?=\d)/i, '');
  return v;
}

/**
 * Puts together the first draft: the request first, then what was saved from the last memo, then today's date.
 * `offered` is what the AI returned; each value is checked against the request here, whatever the AI says about it.
 */
export function draftMemo(fields: MemoField[], request: string, offered: Record<string, string>, saved: Record<string, string>, today = localToday()): MemoDraft {
  const entries: MemoDraft['entries'] = {};
  const doubts: MemoDraft['doubts'] = {};
  for (const f of fields) {
    if (f.kind === 'tick') continue;
    const given = withoutName((offered[f.id] ?? '').trim(), f);
    const value = f.id === 'title' && isTheTask(given, request) ? '' : given;
    if (value && isInRequest(value, request, f.kind)) entries[f.id] = { value: asWritten(value, f, today), source: 'yours' };
    else {
      if (value) doubts[f.id] = asWritten(value, f, today);
      if (f.personal && saved[f.id]?.trim()) entries[f.id] = { value: saved[f.id].trim(), source: 'saved' };
      else if (f.id === 'date') entries[f.id] = { value: malayDate(todayNumber(today)), source: 'today' };
      if (entries[f.id]?.value === doubts[f.id]) delete doubts[f.id];
    }
  }
  return { entries, doubts };
}
