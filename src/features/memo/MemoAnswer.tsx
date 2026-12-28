import { zipSync } from 'fflate';
import { AlertCircle, Check, ChevronLeft, ChevronRight, Download, FileDown, FileText, Paperclip, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button, IconButton } from '../../components/ui/Button';
import { fillTemplate, type MemoField, type Template } from '../../lib/docxTemplate';
import { toAttach, type ToAttach } from '../../lib/enclosures';
import { originOf, type Origin } from '../../lib/memoFlow';
import { nameOf, perRow, textFor } from '../../lib/memoStep';
import { KEYS, readJSON, writeJSON } from '../../lib/storage';
import { loadTemplate } from '../../lib/templateStore';
import type { PlannedMemos } from '../../types';
import type { FlowEditor } from '../editor/useFlowEditor';
import { MemoPaper, ORIGIN_WORDS } from './MemoPaper';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const savedDetails = () => readJSON<Record<string, string>>(KEYS.memoDetails, {});

export const memosOf = (editor: FlowEditor) => editor.pendingActions.find((a): a is PlannedMemos => a.kind === 'memo') ?? null;

/** Opens a template by name. `problem` says why it could not be opened. */
export function useTemplate(name: string) {
  const [state, setState] = useState<{ template: Template | null; problem: string }>({ template: null, problem: '' });
  useEffect(() => {
    let live = true;
    setState({ template: null, problem: '' });
    if (name) loadTemplate(name).then(template => { if (live) setState({ template, problem: '' }); }, e => { if (live) setState({ template: null, problem: e instanceof Error ? e.message : 'The template could not be opened.' }); });
    return () => { live = false; };
  }, [name]);
  return state;
}

/** The answer of a memo workflow: each memo as it will read. Typing in a blank changes the step, so it changes every memo. */
export function MemoAnswer({ editor, batch, request, at, onAt, onRun }: { editor: FlowEditor; batch: PlannedMemos; request: string; at: number; onAt: (i: number) => void; onRun: () => void }) {
  const { template, problem } = useTemplate(batch.template);
  const [typing, setTyping] = useState<{ id: string; value: string } | null>(null);
  const [saved] = useState(savedDetails);
  const step = editor.ordered.find(s => s.id === batch.stepId);
  const i = Math.min(at, batch.memos.length - 1);
  const memo = batch.memos[i];

  if (problem) return <p className="memo__note" role="alert"><AlertCircle size={16} aria-hidden />{problem}</p>;
  if (!template || !step || !memo) return null;

  const kept = (f: MemoField): { value: string; origin: Origin } => {
    const text = textFor(step.config, f.id);
    const origin = text ? originOf(text, f, request, saved) : 'typed';
    return { value: origin === 'list' || origin === 'today' ? memo.values[f.id] ?? '' : text, origin };
  };
  const look = (f: MemoField) => (typing?.id === f.id ? { value: typing.value, origin: 'typed' as const } : kept(f));
  const done = (f: MemoField, now = typing?.id === f.id ? typing.value : undefined) => {
    if (now === undefined) return;
    const { [f.id]: _, ...config } = step.config;
    const value = now.trim();
    if (value !== kept(f).value) editor.patchStep(step.id, { config: value ? { ...config, [f.id]: value } : config });
    setTyping(null);
  };
  const seen = new Set(template.fields.filter(f => f.kind !== 'tick').map(look).filter(x => x.value).map(x => x.origin));
  const missing = template.fields.filter(f => !f.optional && !look(f).value);
  const blankIn = (m: PlannedMemos['memos'][number]) => template.fields.some(f => !f.optional && perRow(textFor(step.config, f.id)) && !m.values[f.id]);

  return (
    <section className="memo__sheet" aria-label="The memos">
      <div className="memo__bar">
        <FileText size={17} aria-hidden />
        <b>{batch.subject}</b>
        {batch.memos.length > 1 && (
          <span className="memo__pager">
            <IconButton label="Previous memo" disabled={i === 0} onClick={() => onAt(i - 1)}><ChevronLeft size={17} /></IconButton>
            <select className="select" aria-label="Which memo" value={i} onChange={e => onAt(Number(e.target.value))}>
              {batch.memos.map((m, k) => <option key={k} value={k}>{k + 1} of {batch.memos.length}: {m.title}{blankIn(m) ? ', has a blank' : ''}</option>)}
            </select>
            <IconButton label="Next memo" disabled={i === batch.memos.length - 1} onClick={() => onAt(i + 1)}><ChevronRight size={17} /></IconButton>
          </span>
        )}
      </div>
      <ul className="memo__key" aria-label="What the colours mean">
        {(Object.keys(ORIGIN_WORDS) as Origin[]).filter(o => seen.has(o)).map(o => <li key={o} className={`is-${o}`}>{ORIGIN_WORDS[o]}</li>)}
        {missing.length > 0 && <li className="is-missing">Still blank: {missing.length <= 3 ? missing.map(nameOf).join(', ') : missing.length}</li>}
      </ul>
      <MemoPaper template={template} look={look} onType={(f, value) => setTyping({ id: f.id, value })} onDone={done} />
      {template.ticksByHand && <p className="memo__hand">The boxes to tick in this memo are drawings, so tick them in Word.</p>}
      {toAttach(template, step.config)?.which === 'untouched' && <p className="memo__hand">No box is ticked for the documents you send with this memo. Tick them on the memo above.</p>}
      {editor.stale && (
        <div className="memo__changed" role="status">
          <span>You changed {batch.single ? 'the memo' : 'a detail that is the same on every memo'}.</span>
          <Button variant="primary" size="sm" icon={<RefreshCw size={15} />} onClick={onRun}>{batch.single ? 'Check it again' : `Update ${batch.memos.length === 1 ? 'the memo' : `all ${batch.memos.length} memos`}`}</Button>
        </div>
      )}
    </section>
  );
}

const clean = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 90);

function give(bytes: Uint8Array, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const plural = (n: number) => (n === 1 ? 'this document' : `these ${n} documents`);
/** What the memo says is enclosed with it. jwork makes only the memo, so these are for the person to add. */
function Enclosed({ attach, memos }: { attach: ToAttach; memos: number }) {
  const { which, list } = attach;
  const each = memos > 1 ? `, for each of the ${memos} memos` : '';
  return (
    <section className="memo__encl" aria-label="Documents to attach">
      <p>
        <Paperclip size={15} aria-hidden />
        <b>{which === 'untouched' ? 'No box is ticked for these documents' : which === 'by hand' ? `Attach the ones that apply${each}` : `Also attach ${plural(list.length)}${each}`}</b>
      </p>
      <ul>
        {list.map(e => <li key={e.label}>{e.english || <span lang="ms">{e.label}</span>}{e.english && <small lang="ms">{e.label}</small>}</li>)}
      </ul>
      <p className="check__hint"><span>{which === 'untouched' ? 'Tick on the memo the ones you send, then approve it again.'
        : which === 'by hand' ? 'The memo lists them. Tick the ones you send in Word.'
        : which === 'ticked' ? `You ticked ${list.length === 1 ? 'it' : 'them'} on the memo. jwork makes only the memo.`
        : 'The memo says they are enclosed. jwork makes only the memo.'}</span></p>
    </section>
  );
}

/** After approval: the Word files, made here from the template and the approved values. `email` is shown beside the download, for the same file. */
export function MemoFiles({ batch, config, email }: { batch: PlannedMemos; config: Record<string, string>; email: (filename: string, download: () => void, more: boolean) => ReactNode }) {
  const { template, problem } = useTemplate(batch.template);
  const [got, setGot] = useState<ReadonlySet<number>>(new Set());
  const names = useMemo(() => {
    const used = new Map<string, number>();
    return batch.memos.map(m => {
      const base = clean(batch.single ? batch.subject : `${batch.subject} - ${m.title}`) || 'Memo';
      const n = (used.get(base.toLowerCase()) ?? 0) + 1;
      used.set(base.toLowerCase(), n);
      return `${base}${n > 1 ? ` (${n})` : ''}.docx`;
    });
  }, [batch]);
  if (problem) return <p className="memo__note" role="alert"><AlertCircle size={16} aria-hidden />{problem}</p>;
  if (!template) return null;

  const total = batch.memos.length;
  const zipName = `${clean(batch.subject) || 'Memos'}.zip`;
  const take = (which: number[]) => {
    const files = which.map(k => fillTemplate(template, batch.memos[k].values));
    if (which.length === 1) give(files[0], names[which[0]], DOCX);
    else give(zipSync(Object.fromEntries(which.map((k, n) => [names[k], files[n]]))), zipName, 'application/zip');
    setGot(s => new Set([...s, ...which]));
    // Who is writing is the same next time.
    const mine = template.fields.filter(f => f.personal && config[f.id]?.trim() && !perRow(config[f.id]));
    writeJSON(KEYS.memoDetails, { ...savedDetails(), ...Object.fromEntries(mine.map(f => [f.id, config[f.id].trim()])) });
  };
  const attach = toAttach(template, config);
  const all = () => take(batch.memos.map((_, k) => k));
  return (
    <div className="review__gate mail">
      <p className="review__label">{total === 1 ? 'Your memo' : 'Your memos'} <small className="mail__count">{got.size} of {total} downloaded</small></p>
      <div className="mail__row">
        <Button variant="primary" size="sm" icon={<Download size={15} />} onClick={all}>{total === 1 ? 'Download the memo (Word)' : `Download all ${total} memos (Word, zip)`}</Button>
        {email(total === 1 ? names[0] : zipName, all, !!attach)}
      </div>
      {attach && <Enclosed attach={attach} memos={total} />}
      {total > 1 && (
        <details className="mail__one"><summary>Download one at a time</summary>
        <ol className="mail__list">
          {batch.memos.map((m, k) => (
            <li key={k} className={got.has(k) ? 'is-opened' : undefined}>
              <span className="mail__who"><b>{m.title}</b></span>
              <Button size="sm" icon={got.has(k) ? <Check size={14} /> : <FileDown size={14} />} aria-label={`Download the memo for ${m.title}`} onClick={() => take([k])}>Word</Button>
            </li>
          ))}
        </ol>
        </details>
      )}
    </div>
  );
}
