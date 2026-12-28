import { AlertCircle, ExternalLink, FileText, Sheet } from 'lucide-react';
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { browserAgentDeps } from '../../lib/agentDeps';
import { planMemo, readMemo } from '../../lib/api';
import { isClose } from '../../lib/memo';
import { blanksToAsk, buildMemoFlow, listFor, pickList, searchTemplates } from '../../lib/memoFlow';
import { addMemoSample, MEMO_SAMPLE, SAMPLE_NAMES } from '../../lib/samples';
import { KEYS, readJSON } from '../../lib/storage';
import { notReady, readyTemplates, titleOf, type ReadyTemplate } from '../../lib/templateStore';
import type { DatasetInfo, Flow } from '../../types';
import './memoRequest.css';

const NO_LIST = '';
const NOT_CHOSEN = '?';

/**
 * The template and the list for a memo typed in the box on Generate. Both are found while the person types and both can be
 * changed. The templates are read only once a request turns out to be a memo.
 */
export function useMemoRequest(request: string, active: boolean, datasets: DatasetInfo[] | null, startTemplate?: string) {
  const [ready, setReady] = useState<ReadyTemplate[] | null>(null);
  // What the person chose instead of what was found. undefined: use what was found.
  const [ownTemplate, setTemplate] = useState<string | undefined>(startTemplate);
  const [ownList, setList] = useState<string | undefined>();

  const load = useCallback(async () => setReady(await readyTemplates()), []);
  useEffect(() => { if (active) void load(); }, [active, load]);

  const asked = useDeferredValue(request);
  const missing = useMemo(() => (ready ? notReady(ready) : []), [ready]);
  const found = useMemo(() => searchTemplates(active ? asked : '', ready ?? [], missing), [active, asked, ready, missing]);
  // The best fit is one only its page has: say so, and do not pick a second-best template for the person.
  const own = ready?.find(t => t.name === ownTemplate);
  const elsewhere = own ? undefined : found.elsewhere;
  const template = own ?? (elsewhere ? undefined : found.ready[0]?.item);
  const lists = useMemo(() => datasets?.filter(d => d.columns.length) ?? [], [datasets]);
  const fields = template?.template.fields;
  const chosen = useMemo(() => (fields ? listFor(asked, lists, fields, MEMO_SAMPLE, SAMPLE_NAMES) : { list: null, missing: false }), [asked, lists, fields]);
  // The list that comes with jwork can be chosen for the memos it fits, also before it is in the Data library.
  const readyFits = useMemo(() => !!fields && !!pickList(asked, [MEMO_SAMPLE], fields), [asked, fields]);
  const options = readyFits && !lists.some(l => l.name === MEMO_SAMPLE.name) ? [...lists, MEMO_SAMPLE] : lists;
  const list = ownList === undefined ? chosen.list : options.find(l => l.name === ownList) ?? null;

  const build = async (signal: AbortSignal, onTest: () => void): Promise<{ flow: Flow; note: string; tested: boolean }> => {
    const { fields } = template!.template;
    const blanks = blanksToAsk(fields, list?.columns ?? null);
    const source = list && { name: list.name, columns: list.columns };
    let note = '';
    if (list?.name === MEMO_SAMPLE.name) await addMemoSample();
    const flow = await buildMemoFlow(
      { request, template: { name: template!.name, fields }, list: source, saved: readJSON<Record<string, string>>(KEYS.memoDetails, {}) },
      {
        plan: async retry => { const p = await planMemo(request, blanks, source!, retry, signal); onTest(); return p; },
        // One memo still opens when the AI does not answer: the person types the details on it.
        read: async () => {
          try { return (await readMemo(request, blanks, signal)).values; } catch (e) {
            if (signal.aborted) throw e;
            note = 'The AI did not answer, so your details were not filled in. Type them on the memo.';
            return {};
          }
        },
        test: browserAgentDeps(request, source ? [source] : [], signal).test,
      },
    );
    return { flow, note, tested: !!source };
  };

  return {
    ready, template, elsewhere, lists, options, list, readyFits,
    unsure: !own && !elsewhere && isClose(found.ready),
    /** The request is about the people in a list, and no list was found or chosen for it. */
    needsList: ownList === undefined && chosen.missing,
    setTemplate, setList, load, build,
    oneMemo: () => setList(NO_LIST),
    reset: () => { setTemplate(undefined); setList(undefined); },
  };
}

type MemoRequest = ReturnType<typeof useMemoRequest>;

/** The template and the list that were found, inside the box under the words. */
export function MemoPickers({ memo, busy, onNotMemo }: { memo: MemoRequest; busy: boolean; onNotMemo: () => void }) {
  const { ready, template, elsewhere, options, list, needsList } = memo;
  if (!ready) return null;
  return (
    <div className="memo__found">
      <label>
        <FileText size={16} aria-hidden /><span>Template</span>
        <select className="select" value={template?.name ?? ''} disabled={busy} onChange={e => memo.setTemplate(e.target.value)}>
          {!template && <option value="" disabled>{elsewhere ? 'Not here yet' : 'None fits'}{ready.length ? '. Choose another…' : ''}</option>}
          {ready.map(t => <option key={t.name} value={t.name}>{t.known?.english ?? titleOf(t)}</option>)}
        </select>
        {template?.known && <small lang="ms">{titleOf(template)}</small>}
      </label>
      <label>
        <Sheet size={16} aria-hidden /><span>List</span>
        <select className="select" value={list?.name ?? (needsList ? NOT_CHOSEN : NO_LIST)} disabled={busy} onChange={e => memo.setList(e.target.value)}>
          {needsList && <option value={NOT_CHOSEN} disabled>{options.length ? 'Choose your list…' : 'No list added yet'}</option>}
          <option value={NO_LIST}>No list: one memo</option>
          {options.map(l => <option key={l.name} value={l.name}>{l.name} ({l.name === MEMO_SAMPLE.name && l.rowCount === MEMO_SAMPLE.rowCount ? 'sample, ' : ''}{l.rowCount} rows)</option>)}
        </select>
      </label>
      {!busy && <button type="button" className="memo__switch" onClick={onNotMemo}>Not a memo? Make a list from my data</button>}
    </div>
  );
}

/** What to know about the template that was found, or not found. */
export function MemoHint({ memo }: { memo: MemoRequest }) {
  const { ready, template, elsewhere } = memo;
  if (!ready) return null;
  const add = <Link to="/knowledge?tab=templates">Templates</Link>;
  if (elsewhere) return (
    <p className="memo__hint" role="status">
      <AlertCircle size={16} aria-hidden />
      <span>
        <b>{elsewhere.title}</b> is the one you need, but its file is not here yet{elsewhere.staffOnly ? ' and needs staff access' : ''}.{' '}
        <a href={elsewhere.page} target="_blank" rel="noopener noreferrer">Open its page <ExternalLink size={13} aria-hidden /></a>, then add the file with the paperclip or under {add}.
      </span>
    </p>
  );
  if (!template) return (
    <p className="memo__hint" role="status"><AlertCircle size={16} aria-hidden /><span>No template fits these words yet. Say what the memo is for, choose one above, or add yours with the paperclip. See them all under {add}.</span></p>
  );
  return memo.unsure
    ? <p className="memo__hint"><AlertCircle size={16} aria-hidden /><span>Two templates fit about equally well. Check that this is the right one.</span></p>
    : null;
}
