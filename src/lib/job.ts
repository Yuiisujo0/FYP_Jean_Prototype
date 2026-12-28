/**
 * What a request typed in the one box is for: a memo, a job on data, or something that could be either, which the person is
 * asked about. Decided here from the words alone, while the person types: nothing is sent to the AI.
 */
import { KNOWN_TEMPLATES } from '../data/memoTemplates.ts';
import { findTemplates } from './memo.ts';

export type Job = 'memo' | 'data' | 'ask';

const MEMO = /\b(memos?|memorandums?|memoranda|templates?|templat)\b/i;
const WRITING = /\b(write|draft|prepare|craft|create|fill|whip|sediakan|buat|tulis|isi)\b/i;
/** Opens a question about a table, not a request for a document. */
const ABOUT_ROWS = /^(please |can you |could you |tolong |sila )*(list|show|count|how (many|much)|total|sum|average|sort|rank|group|filter|keep|remove|rename|save|export|join|merge|read|combine|compare|calculate|email|flag|senaraikan|kira|tunjukkan|berapa)\b/i;
/** What a person asks the research office to do. With a template about the same thing it is a memo, said or not. */
const OFFICE = /\b(appoint|hire|engage|extend|register|move|transfer|pay|reimburse|apply|request|update|change|lantik|lantikan|lanjutkan|daftar|daftarkan|pindah|pindahkan|bayar|mohon|kemaskini)\b/i;

const LIBRARY = KNOWN_TEMPLATES.map(k => ({ name: '', template: { subject: `${k.title} ${k.english} ${k.malay}`, text: '' } }));

export function jobOf(request: string): Job {
  const text = request.trim();
  if (!text) return 'data';
  const rows = ABOUT_ROWS.test(text);
  if (MEMO.test(text)) return rows && !WRITING.test(text) ? 'ask' : 'memo';
  if (rows) return 'data';
  // How many words of the request (or their Malay) are in a template's name. Data requests share two at the most.
  const shared = findTemplates(text, LIBRARY)[0]?.because.length ?? 0;
  if (shared >= 2 && OFFICE.test(text)) return 'memo';
  return shared >= 3 ? 'ask' : 'data';
}
