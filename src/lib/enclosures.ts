/**
 * What a memo says is sent with it ("Turut disertakan bersama memo ini ialah dokumen-dokumen berikut: ..."). jwork makes only
 * the memo, so the person is told what else to attach. The list is read from the template, so it is right for one they add too.
 */
import type { Block, Template } from './docxTemplate.ts';
import { documentInEnglish } from './memoWords.ts';

export interface Enclosure {
  /** The words of the template. */
  label: string;
  /** The same in English, for the documents jwork knows. */
  english: string;
  /** Its box to tick on the memo, when it has one. */
  tick?: string;
}

const OPENS = /\b(disertakan|dilampirkan|enclosed|attached)\b.*:\s*$/i;
const CLOSES = /^(sekian|sehubungan|terima kasih|berdasarkan|thank)/i;

const words = (b: Block) => (b.kind === 'line' ? b.parts.map(x => ('text' in x ? x.text : ' ')).join('').replace(/\s+/g, ' ').trim() : '');
const tidy = (s: string) => s.replace(/\s*\(link\)\s*$/i, '');
const named = (label: string, tick?: string): Enclosure => ({ label, english: documentInEnglish(label), ...(tick ? { tick } : {}) });

export function enclosuresOf({ blocks }: Pick<Template, 'blocks'>): Enclosure[] {
  const start = blocks.findIndex(b => OPENS.test(words(b)));
  if (start < 0) return [];
  const list: Enclosure[] = [];
  for (const b of blocks.slice(start + 1)) {
    if (b.kind === 'table') {
      // A box to tick, then the document. A cell can name more than one.
      if (list.length || b.headed || b.rows.some(r => r.length !== 2)) break;
      for (const [box, what] of b.rows) {
        const tick = box.flatMap(x => (x.kind === 'line' ? x.parts : [])).find(x => 'field' in x);
        for (const label of what.map(words).filter(Boolean)) list.push(named(tidy(label), tick && 'field' in tick ? tick.field : undefined));
      }
      break;
    }
    const line = words(b);
    if (!line && !list.length) continue;
    if (!line || CLOSES.test(line)) break;
    list.push(named(tidy(line)));
  }
  return list;
}

/**
 * What to attach to a memo filled in as `config` says.
 * all: the memo says every one is enclosed. ticked: the ones ticked on it. untouched: it has boxes and none is ticked yet, so all are
 * listed. by hand: the boxes are drawings, ticked in Word, so jwork cannot know which.
 */
export interface ToAttach { which: 'all' | 'ticked' | 'untouched' | 'by hand'; list: Enclosure[] }

export function toAttach(template: Pick<Template, 'blocks' | 'ticksByHand'>, config: Record<string, string>): ToAttach | null {
  const list = enclosuresOf(template);
  if (!list.length) return null;
  if (template.ticksByHand) return { which: 'by hand', list };
  if (!list.some(e => e.tick)) return { which: 'all', list };
  const ticked = list.filter(e => e.tick && config[e.tick]?.trim());
  return ticked.length ? { which: 'ticked', list: ticked } : { which: 'untouched', list };
}
