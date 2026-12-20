import { AlertCircle, ArrowRight, Check, LoaderCircle, PenLine, Sparkles, Upload, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { generateFlow } from '../../lib/api';
import { findStepsFromExample, matchExample, type BareStep, type ExampleOutcome } from '../../lib/byExample';
import { runFlow, type Table } from '../../lib/engine';
import { explainStep } from '../../lib/explain';
import { orderSteps } from '../../lib/flowGraph';
import { nameFromRequest } from '../../lib/flowName';
import { DATASETS_CHANGED, datasetBriefs, getDataset, readUploadFile, uploadDataset } from '../../lib/library';
import { runContext } from '../../lib/runContext';
import { stripExt } from '../../lib/tables';
import { buildFlow } from '../../pipeline/build';
import { useDatasets } from '../../state/useDatasets';
import { useWorkspace } from '../../state/WorkspaceContext';
import type { DatasetInfo, Step } from '../../types';

const SHOWN_ROWS = 8;
const asSteps = (bare: BareStep[]): Step[] => bare.map((b, i) => ({ id: `x${i}`, type: b.type, name: b.type, description: '', config: b.config }));

/** What the steps do to the rows, in plain words: the filter, order and limit, without choosing or renaming columns. */
const ruleWords = (steps: BareStep[]) => steps.filter(s => s.type === 'FILTER' || s.type === 'TRANSFORM')
  .filter(s => !/^(select columns|rename) /i.test(s.config.operation ?? '')).map(s => explainStep(asSteps([s])[0])).join(' ') || 'Keeps every row.';

/** What is sent to the AI when the search finds nothing exact: names and counts, never a cell value. */
function requestFor(source: DatasetInfo, example: Table, exampleName: string, found: ExampleOutcome | null): string {
  const lines = [
    `From the dataset "${source.name}" (${source.rowCount} rows), make a table with exactly these columns, in this order: ${example.columns.join(', ')}.`,
    `The finished table has ${example.rows.length} ${example.rows.length === 1 ? 'row' : 'rows'}. It is called "${exampleName}".`,
  ];
  if (found && found.outcome === 'close') lines.push(`Steps that came close gave ${found.matched} of these ${found.total} rows and ${found.extra.length} other ${found.extra.length === 1 ? 'row' : 'rows'}.`);
  return lines.join(' ');
}

/**
 * The "Show an example" way to build: pick the file you start from and a table made from it (last month's list made by
 * hand), and jwork finds steps that give that table exactly (src/lib/byExample.ts), in this browser. The steps then open
 * on the file you choose, where the usual review takes over.
 */
export function ExampleBuilder({ onDescribe }: { onDescribe: (text: string) => void }) {
  const { flows, addFlow, notify } = useWorkspace();
  const navigate = useNavigate();
  const { items, refresh } = useDatasets();
  const datasets = (items ?? []).filter(d => d.origin !== 'database');
  const [sourceId, setSourceId] = useState<number | null>(null);
  const [exampleId, setExampleId] = useState<number | null>(null);
  const [runOnId, setRunOnId] = useState<number | null>(null);
  const [busy, setBusy] = useState<'search' | 'ai' | null>(null);
  const [error, setError] = useState('');
  const [found, setFound] = useState<ExampleOutcome | null>(null);
  const [example, setExample] = useState<Table | null>(null);
  const [chosen, setChosen] = useState(0);
  const [aiNote, setAiNote] = useState('');
  // The answer to "is a row missing from your example?", asked when a simpler rule gives a row or two more.
  const [answer, setAnswer] = useState<'forgot' | 'meant' | null>(null);

  useEffect(() => {
    const onChange = () => void refresh();
    window.addEventListener(DATASETS_CHANGED, onChange);
    return () => window.removeEventListener(DATASETS_CHANGED, onChange);
  }, [refresh]);

  const source = datasets.find(d => d.id === sourceId) ?? null;
  const exampleInfo = datasets.find(d => d.id === exampleId) ?? null;
  const readings = found ? [{ steps: found.steps, notes: found.notes }, ...found.alternatives] : [];
  const doubt = found?.doubt;
  const asking = !!doubt && !answer;
  const forgot = !!doubt && answer === 'forgot';
  const exact = found?.outcome === 'exact' || forgot;
  const reading = forgot ? doubt : readings[chosen] ?? null;

  const clear = () => { setAnswer(null); setFound(null); setExample(null); setChosen(0); setAiNote(''); setError(''); };

  const search = async () => {
    if (!source || !exampleInfo) return;
    clear();
    setBusy('search');
    try {
      const [src, ex] = await Promise.all([getDataset(source.id), getDataset(exampleInfo.id)]);
      if (!src || !ex) throw new Error('One of the two tables could not be read from the Data library.');
      // Other tables in the library may be joined in; the example itself is left out.
      const others = await Promise.all(datasets.filter(d => d.id !== source.id && d.id !== exampleInfo.id && d.origin !== 'result').slice(0, 12)
        .map(async d => { const t = await getDataset(d.id); return t ? { name: d.name, table: { columns: t.columns, rows: t.rows } } : null; }));
      const exTable = { columns: ex.columns, rows: ex.rows };
      const result = await findStepsFromExample({
        sourceName: source.name, source: { columns: src.columns, rows: src.rows }, example: exTable,
        others: others.filter((o): o is NonNullable<typeof o> => !!o),
      });
      setExample(exTable);
      setFound(result);
      setRunOnId(source.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The search failed.');
    } finally {
      setBusy(null);
    }
  };

  // When the search finds nothing exact: the AI drafts steps from names and counts, and they are kept only if they give
  // the example exactly when run here. At most two tries.
  const askAi = async () => {
    if (!source || !exampleInfo || !example) return;
    setBusy('ai');
    setAiNote('');
    try {
      const briefs = await datasetBriefs();
      let text = requestFor(source, example, exampleInfo.name, found);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const draft = await generateFlow(text, undefined, briefs.filter(b => b.name !== exampleInfo.name));
        if (draft.valid) {
          const steps = orderSteps(draft.flow.nodes, draft.flow.edges);
          const run = await runFlow(steps, runContext, () => {}, { dryRun: true }).catch(() => null);
          if (run) {
            const m = matchExample({ columns: run.columns, rows: run.rows }, example);
            if (m.exact) {
              const bare = steps.map(s => ({ type: s.type, config: s.config }));
              setFound({ outcome: 'exact', steps: bare, matched: example.rows.length, total: example.rows.length, missing: [], extra: [], notes: ['Drafted by the AI from column names and counts, then checked here against your example.'], alternatives: [], tried: (found?.tried ?? 0) + attempt, result: { columns: run.columns, rows: run.rows } });
              setChosen(0);
              return;
            }
            text = `${requestFor(source, example, exampleInfo.name, found)} A first try gave ${run.rows.length} rows with the columns ${run.columns.join(', ')}, of which ${m.inSet} match.`;
          }
        }
      }
      setAiNote('The AI tried twice, and neither set of steps gave your example exactly.');
    } catch (e) {
      setAiNote(e instanceof Error ? `The AI could not be asked: ${e.message}` : 'The AI could not be asked.');
    } finally {
      setBusy(null);
    }
  };

  const use = (steps: BareStep[]) => {
    if (!source || !exampleInfo) return;
    const runOn = datasets.find(d => d.id === runOnId) ?? source;
    const bare = steps.map(s => (s.type === 'READ_CSV' && s.config.file === source.name ? { ...s, config: { ...s.config, file: runOn.name } } : s));
    const description = `A list like “${exampleInfo.name}”, made from “${source.name}” (built from your example)`;
    let flow = buildFlow({ steps: bare.map(s => ({ type: s.type, ...s.config })) }, description);
    flow = { ...flow, name: nameFromRequest(`Like ${stripExt(exampleInfo.name)}`, flows.map(f => f.name)) };
    addFlow(flow);
    notify(exact ? 'Workflow built from your example' : 'Workflow opened with the closest steps to edit');
    navigate(`/editor/${flow.id}`, { state: { fresh: true } });
  };

  const words = () => {
    if (!source || !example) { onDescribe(''); return; }
    onDescribe(`From ${source.name}, list ${example.columns.join(', ')} for `);
  };

  return (
    <div className="gx">
      <div className="gx__pick card">
        <TablePicker n={1} label="The file you start from" datasets={datasets} value={sourceId} onChange={id => { setSourceId(id); clear(); }} />
        <TablePicker n={2} label="The table you made from it" hint="For example last month's list made by hand" datasets={datasets.filter(d => d.id !== sourceId)} value={exampleId} onChange={id => { setExampleId(id); clear(); }} />
        <p className="gx__private">jwork looks for the steps in this browser. Your rows are not sent anywhere.</p>
        <Button variant="primary" size="lg" disabled={!source || !exampleInfo || !!busy} loading={busy === 'search'} icon={<Sparkles size={17} />} onClick={search}>
          {busy === 'search' ? 'Looking…' : 'Find the steps'}
        </Button>
      </div>

      {error && (
        <div className="gen__error" role="alert">
          <AlertCircle size={18} aria-hidden />
          <span><b>Could not search</b>{error}</span>
        </div>
      )}

      {found && example && asking && (
        <section className="gx__found card is-asking" aria-live="polite">
          <header className="gx__verdict">
            <AlertCircle size={20} aria-hidden />
            <div>
              <h2>{doubt.rows.length === 1 ? 'Is a row missing from your example?' : `Are ${doubt.rows.length} rows missing from your example?`}</h2>
              <p>A simple rule gives all {found.total} of your rows and {doubt.rows.length === 1 ? 'one more' : `${doubt.rows.length} more`}: <b>{ruleWords(doubt.steps)}</b></p>
            </div>
          </header>
          <Diff title="Not in your example" rows={doubt.rows} columns={example.columns} tone="missing" />
          <div className="gx__use">
            <Button variant="primary" onClick={() => setAnswer('forgot')}>{doubt.rows.length === 1 ? 'Yes, I forgot it' : 'Yes, I forgot them'}</Button>
            <Button onClick={() => setAnswer('meant')}>No, I left {doubt.rows.length === 1 ? 'it' : 'them'} out on purpose</Button>
          </div>
        </section>
      )}

      {found && example && reading && !asking && (
        <section className={`gx__found card is-${exact ? (found.noRule && !forgot ? 'norule' : 'exact') : found.outcome}`} aria-live="polite">
          <header className="gx__verdict">
            {exact && (forgot || !found.noRule) ? <Check size={20} strokeWidth={2.5} aria-hidden /> : <AlertCircle size={20} aria-hidden />}
            <div>
              <h2>{forgot ? `These steps give your ${found.total} rows and the ${doubt.rows.length === 1 ? 'one' : doubt.rows.length} you forgot`
                : exact ? (found.noRule ? 'No rule found, only a list of these rows' : 'These steps give your example exactly') : `The closest steps give ${found.matched} of your ${found.total} rows`}</h2>
              <p>{forgot ? `Added: ${doubt.rows.map(r => r[example.columns[0]]).join(', ')}.`
                : found.noRule ? 'The steps pick your rows by their own names, codes or dates, so they would not find new ones in another file. Describe the rule in words instead, or use a longer example.'
                : exact
                ? `${found.total} of ${found.total} rows match, in the same order, with the same columns. Check that this is the rule you meant.`
                : found.reason ?? 'No combination of the supported steps gives exactly these rows.'}</p>
              {doubt && <button type="button" className="gx__back" onClick={() => setAnswer(null)}>Change my answer</button>}
            </div>
          </header>

          {!forgot && readings.length > 1 && (
            <div className="gx__readings" role="radiogroup" aria-label="Readings of your example">
              <p>Your example fits {readings.length === 2 ? 'two readings' : `${readings.length} readings`}. They give the same rows here but may differ next month. Pick the one you meant.</p>
              {readings.map((r, i) => (
                <button key={i} type="button" role="radio" aria-checked={chosen === i} className={chosen === i ? 'is-on' : ''} onClick={() => setChosen(i)}>
                  <span className="gx__dot" aria-hidden />
                  <span>{ruleWords(r.steps)}</span>
                </button>
              ))}
            </div>
          )}

          <ol className="gx__steps">
            {reading.steps.filter(s => s.type !== 'OUTPUT').map((s, i) => <li key={i}>{explainStep(asSteps([s])[0])}</li>)}
          </ol>

          {reading.notes.length > 0 && (
            <ul className="gx__notes">
              {reading.notes.flatMap(n => n.split(/(?<=\.)\s+(?=[A-Z])/)).filter((n, i, all) => all.indexOf(n) === i).map(n => <li key={n}>{n}</li>)}
            </ul>
          )}

          {exact ? (
            <ExampleRows table={example} mark={() => true} />
          ) : (
            <>
              {found.missing.length > 0 && <Diff title="In your example, but not given by the steps" rows={found.missing} columns={example.columns} tone="missing" />}
              {found.extra.length > 0 && <Diff title="Given by the steps, but not in your example" rows={found.extra} columns={found.result?.columns ?? example.columns} tone="extra" />}
            </>
          )}

          {exact ? (
            <div className="gx__use">
              <label>
                Use these steps on
                <select value={runOnId ?? ''} onChange={e => setRunOnId(Number(e.target.value))}>
                  {datasets.filter(d => d.id !== exampleId && d.columns.join() === (source?.columns ?? []).join()).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </label>
              {found.noRule && !forgot && <Button icon={<PenLine size={16} />} onClick={words}>Describe it in words</Button>}
              <Button variant={found.noRule && !forgot ? 'ghost' : 'primary'} icon={<ArrowRight size={16} />} onClick={() => use(reading.steps)}>Run and review</Button>
            </div>
          ) : (
            <div className="gx__use">
              <Button variant="primary" loading={busy === 'ai'} disabled={!!busy} icon={<Sparkles size={16} />} onClick={askAi}>Ask the AI to try</Button>
              {found.steps.length > 0 && <Button onClick={() => use(found.steps)}>Open the closest steps</Button>}
              <Button variant="ghost" icon={<PenLine size={16} />} onClick={words}>Describe it in words instead</Button>
            </div>
          )}
          {!exact && source && (
            <p className="gx__sent">{busy === 'ai' ? <><LoaderCircle size={14} className="spin" aria-hidden /> Asking the AI…</> : 'The AI would receive only this:'} <q>{requestFor(source, example, exampleInfo?.name ?? '', found)}</q></p>
          )}
          {aiNote && <p className="gx__ainote">{aiNote}</p>}
        </section>
      )}
    </div>
  );
}

function TablePicker({ n, label, hint, datasets, value, onChange }: { n: number; label: string; hint?: string; datasets: DatasetInfo[]; value: number | null; onChange: (id: number | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const { notify } = useWorkspace();
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const parsed = await readUploadFile(file);
      let name = stripExt(file.name);
      const taken = new Set(datasets.map(d => d.name.toLowerCase()));
      for (let k = 2; taken.has(name.toLowerCase()); k++) name = `${stripExt(file.name)} (${k})`;
      const saved = await uploadDataset(parsed, { name, mode: 'new' });
      onChange(saved.id);
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Could not read the file.', { tone: 'error' });
    } finally {
      setUploading(false);
      if (input.current) input.current.value = '';
    }
  };
  const picked = datasets.find(d => d.id === value);
  return (
    <div className="gx__table">
      <span className="gx__n" aria-hidden>{n}</span>
      <label className="gx__label">
        <b>{label}</b>
        {hint && <small>{hint}</small>}
        <select value={value ?? ''} onChange={e => onChange(e.target.value ? Number(e.target.value) : null)}>
          <option value="">Choose a table…</option>
          {datasets.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </label>
      {picked && <span className="gx__rows">{picked.rowCount} rows</span>}
      <button type="button" className="gx__upload" disabled={uploading} onClick={() => input.current?.click()} title="Upload a CSV or Excel file">
        {uploading ? <LoaderCircle size={16} className="spin" aria-hidden /> : <Upload size={16} aria-hidden />}
        <span>Upload</span>
      </button>
      <input ref={input} type="file" hidden accept=".csv,.xlsx,.xlsm" onChange={e => void upload(e.target.files?.[0])} />
    </div>
  );
}

function ExampleRows({ table, mark }: { table: Table; mark: (i: number) => boolean }) {
  const rows = table.rows.slice(0, SHOWN_ROWS);
  return (
    <div className="gx__grid" role="region" aria-label="Your example" tabIndex={0}>
      <table>
        <thead><tr><th scope="col"><span className="sr-only">Match</span></th>{table.columns.map(c => <th key={c} scope="col">{c}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td className="gx__tick">{mark(i) ? <Check size={14} strokeWidth={3} aria-label="matches" /> : <X size={14} aria-label="differs" />}</td>
              {table.columns.map(c => <td key={c} className={(r[c] ?? '').trim() === '' ? 'is-blank' : ''}>{(r[c] ?? '').trim() === '' ? '(blank)' : r[c]}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {table.rows.length > SHOWN_ROWS && <p className="gx__more">and {table.rows.length - SHOWN_ROWS} more {table.rows.length - SHOWN_ROWS === 1 ? 'row' : 'rows'}, all matching</p>}
    </div>
  );
}

function Diff({ title, rows, columns, tone }: { title: string; rows: Record<string, string>[]; columns: string[]; tone: 'missing' | 'extra' }) {
  return (
    <div className={`gx__diff is-${tone}`}>
      <h3>{title} <span>{rows.length}</span></h3>
      <div className="gx__grid" role="region" aria-label={title} tabIndex={0}>
        <table>
          <thead><tr>{columns.map(c => <th key={c} scope="col">{c}</th>)}</tr></thead>
          <tbody>{rows.slice(0, 5).map((r, i) => <tr key={i}>{columns.map(c => <td key={c}>{(r[c] ?? '').trim() === '' ? '(blank)' : r[c]}</td>)}</tr>)}</tbody>
        </table>
      </div>
      {rows.length > 5 && <p className="gx__more">and {rows.length - 5} more</p>}
    </div>
  );
}
