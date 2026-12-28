import type { Block, MemoField, Part, Template } from '../../lib/docxTemplate';
import type { Origin } from '../../lib/memoFlow';
import { nameOf } from '../../lib/memoStep';
import './memo.css';

export const ORIGIN_WORDS: Record<Origin, string> = { list: 'From your list', yours: 'From your request', saved: 'Saved from your last memo', today: "Today's date", typed: 'Typed by you' };

interface BlankProps { field: MemoField; value: string; origin: Origin; onType: (value: string) => void; /** With a value: it is finished at once (a tick). Without: what was typed. */ onDone: (value?: string) => void }

/** One blank, on the memo itself. The same blank in two places shows the same value. A value from the list is changed in the list. */
function Blank({ field, value, origin, onType, onDone }: BlankProps) {
  if (field.kind === 'tick') {
    return <input type="checkbox" className="memo__tick" aria-label={field.label} checked={!!value} onChange={e => onDone(e.target.checked ? 'x' : '')} />;
  }
  const name = nameOf(field);
  const state = value ? `is-${origin}` : field.optional ? 'is-optional' : 'is-missing';
  if (origin === 'list') return <span className={`memo__blank ${state}`} data-blank={field.id} title={`${field.label}: ${ORIGIN_WORDS.list}`}>{value || `${name} is blank in the list`}</span>;
  return (
    <input className={`memo__blank ${state}`} value={value} placeholder={name} aria-label={name} data-blank={field.id}
      size={Math.max(4, (value || name).length)} title={`${field.label}${value ? `: ${ORIGIN_WORDS[origin]}` : ''}`}
      onChange={e => onType(e.target.value)} onBlur={() => onDone()} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} />
  );
}

/** A line of the letterhead ("Kepada <tab> : <tab> Pengarah") in three columns, so a long line wraps under its own text. */
const HEAD = /^([^\t:]{0,40})\t+\s*(:?)[\t ]*([\s\S]*)$/;
type Draw = (id: string) => React.ReactNode;
function Line({ parts, blank }: { parts: Part[]; blank: Draw }) {
  const [first, ...rest] = parts;
  const show = (part: Part, k: number) => <span key={k}>{'text' in part ? part.text : blank(part.field)}</span>;
  if (!first || (!rest.length && 'text' in first && !first.text.trim())) return <p className="is-empty" />;
  const head = 'text' in first ? HEAD.exec(first.text) : null;
  if (!head) return <p>{parts.map(show)}</p>;
  return <p className="is-head"><span>{head[1]}</span><span>{head[2]}</span><span>{head[3]}{rest.map(show)}</span></p>;
}

function Blocks({ blocks, blank }: { blocks: Block[]; blank: Draw }) {
  return <>{blocks.map((b, i) => b.kind === 'line'
    ? <Line key={i} parts={b.parts} blank={blank} />
    : (
      <table key={i} className={b.headed ? 'is-headed' : ''}>
        <tbody>{b.rows.map((row, r) => (
          <tr key={r}>{row.map((cell, c) => <td key={c} colSpan={row.length === 1 ? 9 : undefined} className={row.length === 1 ? 'is-title' : ''}><Blocks blocks={cell} blank={blank} /></td>)}</tr>
        ))}</tbody>
      </table>
    ))}</>;
}

/** The memo as it will read, with every blank marked by where its value came from. */
export function MemoPaper({ template, look, onType, onDone }: {
  template: Template;
  look: (field: MemoField) => { value: string; origin: Origin };
  onType: (field: MemoField, value: string) => void;
  onDone: (field: MemoField, value?: string) => void;
}) {
  const byId = new Map(template.fields.map(f => [f.id, f]));
  return (
    <div className="memo__paper">
      <Blocks blocks={template.blocks} blank={id => { const f = byId.get(id); return f && <Blank field={f} {...look(f)} onType={v => onType(f, v)} onDone={v => onDone(f, v)} />; }} />
    </div>
  );
}
