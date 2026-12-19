import { BadgeCheck, Check, CircleAlert, FileSpreadsheet, ListChecks, Lock, Mail, TriangleAlert, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { Segmented } from '../../components/ui/Segmented';
import { EMAIL_VIA, emailComposeUrl, isEmailAddress, isEmailVia, messageUrl, type EmailVia } from '../../lib/emailDraft';
import { slug } from '../../lib/format';
import { KEYS, readString, writeString } from '../../lib/storage';
import { useCountUp, useFirstShow } from '../../lib/motion';
import { canAccept, MIN_REASON } from '../../lib/review';
import { useWorkspace } from '../../state/WorkspaceContext';
import type { PlannedEmails, RunException, RunRegister } from '../../types';
import type { FlowEditor } from './useFlowEditor';

const MAX_ROWS_SHOWN = 12;
const rowsText = (rows: number[]) =>
  rows.length > MAX_ROWS_SHOWN ? `${rows.slice(0, MAX_ROWS_SHOWN).join(', ')} and ${rows.length - MAX_ROWS_SHOWN} more` : rows.join(', ');
const when = (ts: number) => new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function download(bytes: Uint8Array, filename: string) {
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function AcceptForm({ onAccept }: { onAccept: (note: string) => void }) {
  const [note, setNote] = useState('');
  const ok = note.trim().length >= MIN_REASON;
  return (
    <div className="review__accept">
      <textarea className="input" rows={2} value={note} placeholder="Why is it fine to leave these as they are? (or fix the workflow and run again)" onChange={e => setNote(e.target.value)} aria-label="Reason for accepting" />
      <Button size="sm" disabled={!ok} onClick={() => onAccept(note.trim())}>Accept with this reason</Button>
    </div>
  );
}

function ExceptionItem({ e, editor, onFocusNode }: { e: RunException; editor: FlowEditor; onFocusNode: (id: string) => void }) {
  const note = editor.decisions.accepted[e.id];
  const critical = e.severity === 'critical';
  return (
    <li className={`review__ex is-${e.severity}${critical && note ? ' is-resolved' : ''}`}>
      <div className="review__ex-head">
        <span className="check__level">{critical ? (note ? 'Accepted' : 'Critical') : 'Warning'}</span>
        <button type="button" className="review__step" onClick={() => onFocusNode(e.stepId)}>{e.stepName}</button>
      </div>
      <p>{e.message}</p>
      {e.rows.length > 0 && <p className="review__rows">Source {e.rows.length === 1 ? 'row' : 'rows'}: {rowsText(e.rows)}</p>}
      {critical && !canAccept(e) && <p className="check__error">This cannot be accepted. Fix the workflow and run it again.</p>}
      {critical && canAccept(e) && (note
        ? <p className="review__accepted">Reason: {note} <button type="button" className="review__undo" onClick={() => editor.reopenException(e.id)}><Undo2 size={13} aria-hidden /> Undo</button></p>
        : <AcceptForm onAccept={text => editor.acceptException(e.id, text)} />)}
    </li>
  );
}

function LedgerPart({ tone, value, label, play }: { tone: 'kept' | 'out' | 'flag'; value: number; label: string; play: boolean }) {
  const shown = useCountUp(value, play);
  return (
    <li className={`ledger__part is-${tone} ${value === 0 ? 'is-none' : ''}`}>
      <b>{shown}</b>
      <span><i aria-hidden />{label}</span>
    </li>
  );
}

/**
 * The row ledger: one bar that stands for every row read, split into where each row ended up. The first time a result is
 * shown the bar is swept in from the left and the counts run up, as if the rows were being gone through. The sentence under
 * it says the same in words (and is what a screen reader hears), so the picture itself is hidden from assistive technology.
 */
function RowLedger({ reg, play }: { reg: RunRegister; play: boolean }) {
  const parts = [
    { tone: 'kept' as const, value: reg.kept, label: 'in the result' },
    { tone: 'out' as const, value: reg.excluded, label: 'left out' },
    { tone: 'flag' as const, value: reg.flagged, label: 'flagged' },
  ];
  return (
    <div className="ledger" aria-hidden>
      <div className="ledger__track">
        <div className="ledger__bar">
          {parts.filter(p => p.value > 0).map(p => <i key={p.tone} className={`ledger__seg is-${p.tone}`} style={{ flexGrow: p.value }} />)}
        </div>
      </div>
      <ul className="ledger__key">
        {parts.map(p => <LedgerPart key={p.tone} {...p} play={play} />)}
      </ul>
    </div>
  );
}

/** How many rows were read, kept, left out and flagged, and whether that adds up. */
export function ReviewTotals({ editor }: { editor: FlowEditor }) {
  const reg = editor.result?.register;
  const play = useFirstShow(editor.result);
  if (!editor.result) return null;
  return reg ? (
    <div className={`review__sum ${play ? 'is-playing' : ''}`}>
      {reg.total > 0 && <RowLedger reg={reg} play={play} />}
      <p className={`review__totals ${reg.balanced ? 'is-ok' : 'is-bad'}`}>
        {reg.balanced ? <ListChecks size={16} aria-hidden /> : <TriangleAlert size={16} aria-hidden />}
        <span>
          Read <b>{reg.total}</b> rows from {reg.source}: <b>{reg.kept}</b> in the result, <b>{reg.excluded}</b> left out by the steps,{' '}
          <b>{reg.flagged}</b> flagged. {reg.balanced ? 'Every row is accounted for.' : 'The totals do not add up.'}
        </span>
      </p>
    </div>
  ) : <p className="check__hint">This workflow reads no data, so there are no rows to account for.</p>;
}

/** What a person must look at before relying on the result: exceptions to accept and assumptions to confirm. */
export function NeedsYourEye({ editor, onFocusNode }: { editor: FlowEditor; onFocusNode: (id: string) => void }) {
  const { result, assumptions, decisions, stale } = editor;
  if (!result) return null;
  const critical = result.exceptions.filter(e => e.severity === 'critical');
  const warnings = result.exceptions.filter(e => e.severity === 'warning');
  return (
    <>
      {stale && <p className="review__stale"><TriangleAlert size={15} aria-hidden /> The workflow changed after this run. Run it again to review the new result.</p>}

      {critical.length + warnings.length > 0 ? (
        <ul className="review__list">
          {[...critical, ...warnings].map(e => <ExceptionItem key={e.id} e={e} editor={editor} onFocusNode={onFocusNode} />)}
        </ul>
      ) : <p className="check__hint">No exceptions: nothing was left unchecked or skipped.</p>}

      {assumptions.length > 0 && (
        <div className="review__assume">
          <p className="review__label">Confirm what the workflow assumes</p>
          {assumptions.map(a => (
            <label key={a.id} className="review__check">
              <input type="checkbox" checked={!!decisions.confirmed[a.id]} onChange={e => editor.confirmAssumption(a.id, e.target.checked)} />
              <span>{a.text}</span>
            </label>
          ))}
        </div>
      )}
    </>
  );
}

// Outlook first: most companies use Microsoft 365. The person's own choice is remembered.
const savedVia = (): EmailVia => { const v = readString(KEYS.emailVia, 'outlook'); return isEmailVia(v) ? v : 'outlook'; };
const viaName: Record<EmailVia, string> = { gmail: 'Gmail', outlook: 'Outlook', app: 'your email app' };

/** Only an approved result reaches this box: it downloads the report and opens a draft in the user's own email. */
function EmailBox({ editor, filename, onDownload, via, onVia, alsoPeople }: {
  editor: FlowEditor; filename: string; onDownload: () => void; via: EmailVia; onVia: (v: EmailVia) => void;
  /** The workflow also emails each person: this box is then only about the report, and the choice of email is made above. */
  alsoPeople: boolean;
}) {
  const [to, setTo] = useState('');
  const [opened, setOpened] = useState('');
  const { approval, result } = editor;
  if (!approval || !result) return null;
  const ready = isEmailAddress(to);
  const pick = (v: EmailVia) => { onVia(v); setOpened(''); };
  const web = via !== 'app';
  const label = <><Mail size={15} aria-hidden /> Prepare email</>;
  return (
    <div className="review__gate">
      <p className="review__label">{alsoPeople ? 'Send the report by email' : 'Send by email'}</p>
      {!alsoPeople && <Segmented<EmailVia> label="Where to write the email" value={via} onChange={pick} options={EMAIL_VIA} />}
      <div className="review__approve review__approve--email">
        <input className="input" type="email" value={to} onChange={e => { setTo(e.target.value); setOpened(''); }} placeholder="name@company.com" aria-label="Recipient's email address" />
        {ready ? (
          <a
            className="btn btn--primary btn--sm"
            href={emailComposeUrl({ to, workflow: editor.name, rows: result.register?.kept ?? null, approver: approval.approver, approvedOn: when(approval.approvedAt), filename }, via)}
            {...(web ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
            onClick={() => { onDownload(); setOpened(to.trim()); }}
          >
            {label}
          </a>
        ) : <Button variant="primary" size="sm" disabled>{label}</Button>}
      </div>
      <p className="check__hint" role="status">
        <span>
          {opened
            ? <>The report is in your downloads and a message to {opened} is open in {viaName[via]}. Attach <b>{filename}</b>, check it and press send.</>
            : web
              ? `This downloads the report and opens a message in ${viaName[via]} in a new tab. jwork sends nothing itself.`
              : 'This downloads the report and opens a message in the email app set up on this computer. jwork sends nothing itself.'}
        </span>
      </p>
    </div>
  );
}

const emailsOf = (editor: FlowEditor) => editor.pendingActions.find((a): a is PlannedEmails => a.kind === 'email') ?? null;
const emailCount = (n: number) => `${n} ${n === 1 ? 'email' : 'emails'}`;

/** Before approval: what approving will prepare, with the first email as it will read. */
function EmailPreview({ batch }: { batch: PlannedEmails }) {
  const first = batch.messages[0];
  return (
    <div className="mail__preview">
      <p className="check__hint">
        <Mail size={14} aria-hidden />
        <span>Approving prepares {emailCount(batch.messages.length)}, one per person. Nothing is sent: you open each one and send it yourself.</span>
      </p>
      <details>
        <summary>See the first email</summary>
        <dl className="mail__msg">
          <dt>To</dt><dd className="mono">{first.to}</dd>
          <dt>Subject</dt><dd>{first.subject}</dd>
        </dl>
        <p className="mail__body">{first.body}</p>
      </details>
    </div>
  );
}

/** After approval: one draft per person. Each click opens that person's email, already written, to check and send. */
function PeopleEmails({ batch, via, onVia }: { batch: PlannedEmails; via: EmailVia; onVia: (v: EmailVia) => void }) {
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set());
  const total = batch.messages.length;
  const next = batch.messages.findIndex((_, i) => !opened.has(i));
  const open = (i: number) => setOpened(s => new Set(s).add(i));
  const linkProps = via !== 'app' ? { target: '_blank', rel: 'noopener noreferrer' } : {};
  return (
    <div className="review__gate mail">
      <p className="review__label">Email each person <small className="mail__count">{opened.size} of {total} opened</small></p>
      <Segmented<EmailVia> label="Where to write the emails" value={via} onChange={onVia} options={EMAIL_VIA} />
      {next >= 0 ? (
        <a className="btn btn--primary btn--sm" href={messageUrl(batch.messages[next], via)} {...linkProps} onClick={() => open(next)}>
          <Mail size={15} aria-hidden /> Open the next email ({next + 1} of {total})
        </a>
      ) : (
        <p className="check__hint" role="status"><BadgeCheck size={14} aria-hidden /> All {emailCount(total)} are open. Check that each one was sent.</p>
      )}
      <ol className="mail__list">
        {batch.messages.map((m, i) => (
          <li key={i} className={opened.has(i) ? 'is-opened' : undefined}>
            <span className="mail__who"><b className="mono">{m.to}</b><small>{m.subject}</small></span>
            <a className="btn btn--sm" href={messageUrl(m, via)} {...linkProps} onClick={() => open(i)} aria-label={`Open the email to ${m.to}`}>
              {opened.has(i) ? <><Check size={14} aria-hidden /> Opened</> : 'Open'}
            </a>
          </li>
        ))}
      </ol>
      <p className="check__hint">
        <span>Each email opens in {viaName[via]}{via !== 'app' ? ' in a new tab' : ''}, already written. Check it and press send. jwork sends nothing itself.</span>
      </p>
    </div>
  );
}

/** The approval of the result on screen, the Excel report and the email draft. */
export function ApproveBox({ editor }: { editor: FlowEditor }) {
  const { profile } = useWorkspace();
  const [approver, setApprover] = useState(profile.name);
  const [approving, setApproving] = useState(false);
  const [message, setMessage] = useState('');
  // The approval made on this screen just now gets its moment (a stamp); one read back from storage is simply shown.
  const [stamped, setStamped] = useState(false);
  // One choice of email for everything on this screen, remembered for next time.
  const [via, setVia] = useState<EmailVia>(savedVia);
  const pickVia = (v: EmailVia) => { setVia(v); writeString(KEYS.emailVia, v); };
  const { result, gate, approval, approvalCurrent, approvalForResult } = editor;
  // The last decision was made and approving became possible: the button says so once.
  const canApprove = !!gate?.canApprove;
  const wasBlocked = useRef(!canApprove);
  const [unlocked, setUnlocked] = useState(false);
  useEffect(() => {
    setUnlocked(canApprove && wasBlocked.current);
    wasBlocked.current = !canApprove;
  }, [canApprove]);
  if (!result || !gate) return null;

  const saving = editor.pendingActions.flatMap(a => (a.kind === 'save' ? [`“${a.table}”`] : [])).join(' and ');
  const emails = emailsOf(editor);
  const doApprove = async () => {
    setApproving(true);
    setMessage('');
    try {
      await editor.approveResult(approver);
      setStamped(true);
      setMessage(`Approved. ${saving ? `The result is now saved to ${saving}. ` : ''}${emails ? `The ${emailCount(emails.messages.length)} are ready below. ` : ''}The report now says so, with fingerprints of the workflow, the input and the result.`);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Could not approve.');
    } finally {
      setApproving(false);
    }
  };

  const filename = `${slug(editor.name)}-report.xlsx`;
  const report = () => {
    const bytes = editor.reportBytes();
    if (bytes) download(bytes, filename);
  };

  return (
    <>
      {approval && approvalCurrent !== null && (
        <p className={`review__approval ${approvalCurrent ? 'is-ok' : 'is-old'} ${stamped && approvalForResult ? 'is-stamped' : ''}`}>
          <BadgeCheck size={18} aria-hidden />
          <span>
            Approved by <b>{approval.approver}</b> on {when(approval.approvedAt)}.{' '}
            {!approvalCurrent && editor.sameMethod ? 'This run reads another file, so review it and approve it again. What changed is shown with the answer.'
              : !approvalCurrent ? 'The workflow has changed since, so that approval no longer applies.'
              : approvalForResult ? 'It is the result shown here.' : 'The result shown here is different (the data may have changed), so review and approve it again.'}
          </span>
        </p>
      )}

      {!approvalForResult && (
        <div className="review__gate">
          {gate.blockers.length > 0 && (
            <ul className="review__blockers">
              {gate.blockers.map(b => <li key={b}><Lock size={13} aria-hidden /> {b}</li>)}
            </ul>
          )}
          {saving && <p className="check__hint">Approving also saves the result to {saving} in the Data library. Nothing is saved before that.</p>}
          {emails && <EmailPreview batch={emails} />}
          <div className={`review__approve ${unlocked ? 'is-unlocked' : ''}`}>
            <input className="input" value={approver} onChange={e => setApprover(e.target.value)} placeholder="Your name" aria-label="Approver name" />
            <Button variant="primary" size="sm" disabled={!gate.canApprove || !approver.trim()} loading={approving} icon={<BadgeCheck size={15} />} onClick={doApprove}>
              Approve result
            </Button>
          </div>
        </div>
      )}
      {message && <p className="check__hint" role="status"><CircleAlert size={14} aria-hidden /> {message}</p>}

      <Button size="sm" icon={<FileSpreadsheet size={15} />} onClick={report}>
        Download report (Excel){approvalForResult ? '' : ', draft'}
      </Button>
      {approvalForResult && emails && <PeopleEmails batch={emails} via={via} onVia={pickVia} />}
      {approvalForResult && <EmailBox editor={editor} filename={filename} onDownload={report} via={via} onVia={pickVia} alsoPeople={!!emails} />}
    </>
  );
}

/** The review of a run's result: totals, exceptions, assumptions, approval and the report. */
export function ReviewPanel({ editor, onFocusNode }: { editor: FlowEditor; onFocusNode: (id: string) => void }) {
  if (!editor.result || !editor.gate) return null;
  return (
    <section className="check__block review" aria-label="Review">
      <h4>Review <small>before anyone relies on this result</small></h4>
      <ReviewTotals editor={editor} />
      <NeedsYourEye editor={editor} onFocusNode={onFocusNode} />
      <ApproveBox editor={editor} />
    </section>
  );
}
