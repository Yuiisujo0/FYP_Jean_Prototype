import { AlertCircle, ArrowRight, Bot, Check, CheckCircle2, Database, Download, FileClock, Info, LoaderCircle, Play, RotateCcw, Send, Workflow } from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { lookAlikes, sourceOf, type ChangeKind, type RowChange } from '../../lib/compareRuns';
import { explainStep } from '../../lib/explain';
import { useFirstShow } from '../../lib/motion';
import { errorCount } from '../../lib/validate';
import { downloadCsv } from './CheckPanel';
import { MemoAnswer, memosOf } from '../memo/MemoAnswer';
import { ResultChart } from './ResultChart';
import { ApproveBox, NeedsYourEye, ReviewTotals } from './ReviewPanel';
import { useDatasets } from '../../state/useDatasets';
import type { FlowEditor } from './useFlowEditor';

const RESULT_ROWS = 50;
const PREVIEW_ROWS = 5;

/** Step types that only read and reshape data in this browser. A workflow made of these is safe to run without asking. */
// An email or a memo step is safe too: a run only fills in the emails, and nothing is sent even after approval (each opens as a draft).
const SAFE_TYPES = new Set(['INPUT', 'READ_CSV', 'FILTER', 'TRANSFORM', 'EMAIL', 'MEMO', 'OUTPUT']);
export const runsWithoutSideEffects = (editor: FlowEditor) => editor.ordered.length > 0 && editor.ordered.every(s => SAFE_TYPES.has(s.type));

/** Where a section stands: `done` shows a tick, `todo` asks for a decision, `ready` can be acted on, `wait` is not open yet. */
type SectionState = 'done' | 'todo' | 'ready' | 'wait';

function Section({ no, title, note, state, lead, children }: { no: number; title: string; note?: string; state?: SectionState; lead?: boolean; children: React.ReactNode }) {
  return (
    <section className={`rv__sec ${lead ? 'rv__sec--lead' : ''}`} data-state={state}>
      <h2>
        <span className="rv__no">{state === 'done' ? <Check size={14} strokeWidth={3} aria-label={`${no}, done`} /> : no}</span>
        {title}{note && <small>{note}</small>}
      </h2>
      {children}
    </section>
  );
}

/** "Not what you meant?": a change in plain words, made by the same AI as Ask. The answer is run again afterwards. */
function ChangeBox({ busy, placeholder, onSubmit }: { busy: boolean; placeholder: string; onSubmit: (text: string) => Promise<{ text: string; ok: boolean }> }) {
  const [text, setText] = useState('');
  const [reply, setReply] = useState<{ text: string; ok: boolean } | null>(null);
  const submit = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setReply(null);
    try {
      const out = await onSubmit(value);
      setReply(out);
      if (out.ok) setText('');
    } catch (e) {
      setReply({ text: e instanceof Error ? e.message : 'The change could not be made.', ok: false });
    }
  };
  return (
    <div className="rv__change">
      <label htmlFor="rv-change">Not what you meant? Say what to change.</label>
      <div className="rv__change-row">
        <input
          id="rv-change"
          className="input"
          value={text}
          placeholder={placeholder}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && void submit()}
        />
        <Button loading={busy} disabled={!text.trim()} icon={<Send size={15} />} onClick={submit}>Change</Button>
      </div>
      {reply && <p className={`rv__reply ${reply.ok ? 'is-ok' : ''}`} role="status">{reply.ok ? <CheckCircle2 size={15} aria-hidden /> : <Info size={15} aria-hidden />} {reply.text}</p>}
    </div>
  );
}

/**
 * A run that stopped: what happened, and the fix a person can use without editing steps by hand. Building again goes
 * through the checking agent; a quick AI edit of the broken plan did not (tried 2026-11-10: it ran, but answered 0 rows
 * with no warning), so it is not offered here.
 */
function RunFailed({ editor, request, onShowSteps }: { editor: FlowEditor; request: string; onShowSteps: () => void }) {
  const missingData = editor.runError.includes('No dataset matches');
  const isMemo = editor.ordered.some(s => s.type === 'MEMO');
  return (
    <div className="rv__problem" role="alert">
      <AlertCircle size={18} aria-hidden />
      <div>
        <b>It could not run, so there is no answer yet</b>
        <p>{editor.runError}</p>
        <div className="rv__actions">
          {missingData && <Link className="btn btn--primary btn--sm" to="/knowledge?tab=data"><Database size={15} aria-hidden /> Open Data library</Link>}
          {request && (
            <Link className={`btn ${missingData ? 'btn--secondary' : 'btn--primary'} btn--sm`} to="/generate" state={{ prompt: request, auto: !isMemo, memo: isMemo }}>
              <RotateCcw size={15} aria-hidden /> Build it again
            </Link>
          )}
          <Button size="sm" variant="ghost" icon={<Workflow size={15} />} onClick={onShowSteps}>See the steps</Button>
        </div>
      </div>
    </div>
  );
}

const KIND: Record<ChangeKind, string> = {
  unchecked: 'Can’t check now', joined: 'New in the list', left: 'Left the list', changed: 'Changed', checked: 'Checked now',
};
const SHOWN_CHANGES = 8;
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const cell = (v: string) => v.trim() || 'blank';

function ChangeLine({ c }: { c: RowChange }) {
  const what = c.kind === 'unchecked' && !c.cells.length ? c.reason
    : c.cells.map(x => `${x.column} ${cell(x.before)} → ${cell(x.after)}`).join(' · ');
  return (
    <li data-kind={c.kind}>
      <span className="since__tag">{KIND[c.kind]}</span>
      <b>{c.key}</b>
      <span className="since__label">{c.label}</span>
      <span className="since__what">{what}</span>
    </li>
  );
}

/** The same steps ran on another file after an approval: what is different from the approved result, row by row. */
function SinceApproved({ editor }: { editor: FlowEditor }) {
  const since = editor.sinceApproval;
  if (!since) return null;
  const { changes, counts, unchanged } = since.changes;
  const order: ChangeKind[] = ['unchecked', 'joined', 'left', 'changed', 'checked'];
  return (
    <div className="since" role="region" aria-label="Since it was approved">
      <p className="since__head">
        <FileClock size={16} aria-hidden />
        <span>
          Since <b>{since.approval.approver}</b> approved it on {day(since.approval.approvedAt)}
          {since.from && since.to && since.from !== since.to && <> · <em>{since.from}</em> → <em>{since.to}</em></>}
        </span>
      </p>
      {changes.length ? (
        <>
          <p className="since__counts">
            {order.filter(k => counts[k]).map(k => <span key={k} data-kind={k}>{counts[k]} {KIND[k].toLowerCase()}</span>)}
            <span>{unchanged} the same</span>
          </p>
          <ul className="since__list">{changes.slice(0, SHOWN_CHANGES).map(c => <ChangeLine key={`${c.kind}-${c.key}`} c={c} />)}</ul>
          {changes.length > SHOWN_CHANGES && <p className="check__hint">and {changes.length - SHOWN_CHANGES} more.</p>}
        </>
      ) : <p className="since__counts"><span>Nothing changed: the same {unchanged} {unchanged === 1 ? 'row' : 'rows'}.</span></p>}
    </div>
  );
}

/** Same steps, another file laid out the same way (next month's export): picked, it runs at once. */
function OtherFile({ editor }: { editor: FlowEditor }) {
  const { items } = useDatasets();
  const current = sourceOf(editor.ordered);
  const others = current && items ? lookAlikes(current, items) : [];
  if (!others.length) return null;
  return (
    <label className="rv__other">
      <span>Same steps on</span>
      <select className="select" value="" onChange={e => e.target.value && editor.runOn(e.target.value, runsWithoutSideEffects(editor))}>
        <option value="">another file…</option>
        {others.map(n => <option key={n} value={n}>{n}</option>)}
      </select>
    </label>
  );
}

function TheAnswer({ editor, request, onRun, onShowSteps, at, onAt }: { editor: FlowEditor; request: string; onRun: () => void; onShowSteps: () => void; at: number; onAt: (i: number) => void }) {
  const { result, running, runError, issues, preview, stale } = editor;
  const errors = errorCount(issues);
  // The first time this result is on screen its rows settle in after the totals; later visits just show them.
  const play = useFirstShow(result);

  if (running) return <p className="check__hint"><LoaderCircle size={15} className="spin" aria-hidden /> Running it on your data…</p>;
  if (editor.refining) return <p className="check__hint"><LoaderCircle size={15} className="spin" aria-hidden /> Asking the AI to change the steps…</p>;

  if (runError) return <RunFailed editor={editor} request={request} onShowSteps={onShowSteps} />;

  if (result) {
    const memos = memosOf(editor);
    const table = (
      <>
        {result.columns.length > 0 && result.rows.length > 0 ? (
          <div className={`rv__table ${play ? 'is-playing' : ''}`}>
            <table className="check__table">
              <thead><tr><th title="Row number in the source data">Row</th>{result.columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
              <tbody>
                {result.rows.slice(0, RESULT_ROWS).map((r, i) => (
                  <tr key={i} style={{ '--i': Math.min(i, 10) } as CSSProperties}><td>{result.lineage[i]?.join(', ') ?? i + 1}</td>{result.columns.map(c => <td key={c}>{r[c]}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="check__hint">No rows in the result. If you expected some, check the steps below.</p>}
        {result.rows.length > RESULT_ROWS && <p className="check__hint">Showing the first {RESULT_ROWS} of {result.rows.length} rows. Download for all of them.</p>}
      </>
    );
    return (
      <>
        <SinceApproved editor={editor} />
        {!memos?.single && <ReviewTotals editor={editor} />}
        {memos ? <MemoAnswer editor={editor} batch={memos} request={request} at={at} onAt={onAt} onRun={onRun} /> : <ResultChart result={result} />}
        {!memos ? table : !memos.single && <details className="memo__rows"><summary>The rows these memos come from</summary>{table}</details>}
        <div className="rv__actions">
          {result.columns.length > 0 && !memos && <Button size="sm" icon={<Download size={15} />} onClick={() => downloadCsv(result, editor.name)}>Download CSV</Button>}
          <Button size="sm" variant={stale && !memos ? 'primary' : undefined} icon={<Play size={14} />} onClick={onRun}>Run again</Button>
          <OtherFile editor={editor} />
        </div>
      </>
    );
  }

  if (errors) {
    return (
      <div className="rv__problem" role="alert">
        <AlertCircle size={18} aria-hidden />
        <div>
          <b>The steps have {errors === 1 ? 'an error' : 'errors'} to fix first</b>
          <p>{issues.find(i => i.level === 'ERROR')?.message}</p>
          <div className="rv__actions"><Button size="sm" icon={<Workflow size={15} />} onClick={onShowSteps}>Fix the steps</Button></div>
        </div>
      </div>
    );
  }

  // Not run yet: it saves a table or calls a web address, so it waits for the user. Show the dry-run preview meanwhile.
  return (
    <>
      <p className="check__hint">
        {editor.ordered.some(s => s.type === 'DATABASE') ? 'This workflow saves a table in your Data library'
          : editor.ordered.some(s => s.type === 'HTTP_REQUEST') ? 'This workflow calls a web address'
          : 'Some steps of this workflow do more than read and reshape data'}, so it runs only when you say so.
      </p>
      {preview.status === 'ready' && preview.result.columns.length > 0 && (
        <div className="rv__table">
          <table className="check__table">
            <thead><tr>{preview.result.columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>{preview.result.rows.slice(0, PREVIEW_ROWS).map((r, i) => <tr key={i}>{preview.result.columns.map(c => <td key={c}>{r[c]}</td>)}</tr>)}</tbody>
          </table>
          <p className="check__hint">A preview of the first {Math.min(PREVIEW_ROWS, preview.result.rows.length)} of {preview.result.rows.length} rows. Nothing was saved.</p>
        </div>
      )}
      <div className="rv__actions"><Button variant="primary" icon={<Play size={14} />} onClick={onRun}>Run it</Button></div>
    </>
  );
}

interface Props {
  editor: FlowEditor;
  request: string;
  onRun: () => void;
  onShowSteps: () => void;
  onFocusNode: (id: string) => void;
  onRefine: (text: string) => Promise<{ text: string; ok: boolean }>;
  /** Why there is no answer, if there is a reason; shown first. */
  notice?: React.ReactNode;
  /** The workflow cannot give an answer at all, so the notice replaces the answer instead of standing above it. */
  blocked?: boolean;
}

/**
 * The purpose-first screen: the answer, what the AI understood, what needs a person's eye, then approve and download.
 * The canvas ("How it was done") is one click away for anyone who wants the steps.
 */
export function ResultView({ editor, request, onRun, onShowSteps, onFocusNode, onRefine, notice, blocked }: Props) {
  const { result, gate, ordered, checks } = editor;
  // Which memo is open. Kept here so it stays open while the memos are updated.
  const [memoAt, setMemoAt] = useState(0);
  const toReview = result ? result.exceptions.length + editor.assumptions.length : 0;
  // What is still waiting for a decision. The sections' markers follow it, so what is left to do can be seen at a glance.
  const open = gate ? gate.openCritical.length + gate.unconfirmed.length : 0;
  const signOff = !!(result && gate && !blocked);
  const answered = !!result && !editor.runError && !blocked;

  return (
    <div className="rv">
      <div className={`rv__inner ${signOff ? 'has-side' : ''}`}>
        {request && (
          <p className="rv__request"><span>You asked</span>“{request}”</p>
        )}

        <div className="rv__main">
        <Section no={1} title="The answer" lead state={answered ? 'done' : undefined}>
          {notice}
          {!blocked && <TheAnswer editor={editor} request={request} onRun={onRun} onShowSteps={onShowSteps} at={memoAt} onAt={setMemoAt} />}
        </Section>

        <Section no={2} title="What the AI understood" note="the steps, in plain words">
          <ol className="check__explain rv__explain">
            {ordered.map(s => <li key={s.id}>{explainStep(s)}</li>)}
          </ol>
          {checks.length > 0 && (
            <details className="rv__checks">
              <summary><Bot size={14} aria-hidden /> Tested on your data {checks.length === 1 ? 'once' : `${checks.length} times`} after it was written</summary>
              <ol>{checks.map(c => <li key={c.round}>{c.detail}</li>)}</ol>
            </details>
          )}
          {editor.secondOpinion && editor.secondOpinion.outcome !== 'different' && (
            <p className="check__hint"><span>{editor.secondOpinion.detail}</span></p>
          )}
          {/* A single memo has no steps to change in words: its details are changed on the memo. */}
          {!(ordered.some(s => s.type === 'MEMO') && !ordered.some(s => s.type === 'READ_CSV')) && (
            <ChangeBox busy={editor.refining} onSubmit={onRefine} placeholder={ordered.some(s => s.type === 'MEMO') ? 'Only the ones doing an MSc…' : 'Only keep the name and fine columns…'} />
          )}
          <button type="button" className="rv__link" onClick={onShowSteps}>See how it was done, step by step <ArrowRight size={14} aria-hidden /></button>
        </Section>
        </div>

        {result && gate && signOff && (
          <aside className="rv__side" aria-label="Review and approve">
            <Section no={3} title="What needs your eye" state={open ? 'todo' : 'done'} note={!toReview ? 'nothing to decide' : open ? `${open} to decide` : 'all decided'}>
              <NeedsYourEye editor={editor} onFocusNode={onFocusNode} />
            </Section>
            <Section no={4} title={ordered.some(s => s.type === 'MEMO') ? 'Approve and download' : 'Approve and send'} state={editor.approvalForResult ? 'done' : gate.canApprove ? 'ready' : 'wait'}>
              <ApproveBox editor={editor} />
            </Section>
          </aside>
        )}
      </div>
    </div>
  );
}
