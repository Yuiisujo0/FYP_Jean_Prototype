import { AlertCircle, ArrowLeft, ArrowRight, Check, Database, FileText, History, LoaderCircle, MessageCircle, Paperclip, ShieldCheck, Sparkles, Upload, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { EXAMPLES, MEMO_EXAMPLES } from '../../data/examples';
import { checkByRunning } from '../../lib/agent';
import { browserAgentDeps } from '../../lib/agentDeps';
import { secondOpinion } from '../../lib/secondOpinion';
import { generateFlow } from '../../lib/api';
import { chainEdges, defaultPosition, orderSteps } from '../../lib/flowGraph';
import { addHistory, clearHistory, loadHistory, type HistoryItem } from '../../lib/history';
import { jobOf, type Job } from '../../lib/job';
import { reducedMotion } from '../../lib/motion';
import { datasetBriefs } from '../../lib/library';
import { nameFromRequest } from '../../lib/flowName';
import { readProvider } from '../../lib/provider';
import { PROVIDER_LABEL, secondModel } from '../../lib/providerConfig';
import { addSampleData, MEMO_SAMPLE, SAMPLE_NAMES } from '../../lib/samples';
import { smallTalk, type SmallTalk } from '../../lib/smalltalk';
import { templatesIncluded } from '../../lib/templateStore';
import type { AgentRound, Flow } from '../../types';
import { useDatasets } from '../../state/useDatasets';
import { ATTACH_LABEL, useFileDrop } from '../../state/useFileDrop';
import { useWorkspace } from '../../state/WorkspaceContext';
import { ExampleBuilder } from './ExampleBuilder';
import { MemoHint, MemoPickers, useMemoRequest } from './memoRequest';
import './GeneratePage.css';

const MAX_LENGTH = 500;

/** What another page may hand over: the words, whether to build at once, and that it is a memo (with this template). */
interface Start { prompt?: string; auto?: boolean; memo?: boolean; template?: string }
/** A few of each kind, so it is plain that the one box takes both. The memo ones need the templates. */
const SHOWN = templatesIncluded ? [MEMO_EXAMPLES[0], EXAMPLES[3], EXAMPLES[0], EXAMPLES[1], EXAMPLES[4], MEMO_EXAMPLES[1]] : EXAMPLES;

export function GeneratePage() {
  const { flows, addFlow, createFlow, notify, ollama } = useWorkspace();
  const navigate = useNavigate();
  const location = useLocation();
  const [start] = useState<Start>(() => (location.state as Start | null) ?? {});
  // One box for everything. The other way in, from a list already made by hand, has its own address behind a small link.
  const byExample = new URLSearchParams(location.search).get('by') === 'example';

  const [prompt, setPrompt] = useState(start.prompt ?? '');
  // Whether the words ask for a memo or for a list or total. What the person says it is comes first.
  const [chosen, setChosen] = useState<Exclude<Job, 'ask'> | null>(start.memo || start.template ? 'memo' : null);
  const said = useMemo(() => jobOf(prompt), [prompt]);
  const job = chosen ?? said;
  const isMemo = job === 'memo';
  const [busy, setBusy] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState('');
  // 'generate': the model drafts the workflow; 'test': the agent runs it on your data and revises it if needed.
  const [stage, setStage] = useState<'generate' | 'test' | 'opinion'>('generate');
  const [rounds, setRounds] = useState<AgentRound[]>([]);
  const abort = useRef<AbortController | null>(null);
  // A greeting or "what can you do" is answered here, without calling the AI.
  const [chat, setChat] = useState<{ user: string; talk: SmallTalk } | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>(loadHistory);
  // The examples need the sample datasets; offer them until all are in the Data library.
  const { items: datasets, refresh: refreshDatasets } = useDatasets();
  const missingSamples = datasets ? SAMPLE_NAMES.filter(n => !datasets.some(d => d.name === n)).length : 0;
  const memo = useMemoRequest(prompt.trim(), isMemo, datasets, start.template);
  const [adding, setAdding] = useState(false);
  const addSamples = async () => {
    setAdding(true);
    try {
      const added = await addSampleData();
      await refreshDatasets();
      notify(`Added ${added} sample ${added === 1 ? 'dataset' : 'datasets'} to your Data library`);
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Could not add the sample data.', { tone: 'error' });
    } finally {
      setAdding(false);
    }
  };

  useEffect(() => () => abort.current?.abort(), []);

  // A table dropped on this page, or chosen with the paperclip, goes to the Data library with the request typed here. A Word
  // file is a memo template, so it is used for the memo at once.
  const files = useFileDrop(() => prompt, { onTemplate: name => { void memo.load(); memo.setTemplate(name); setChosen('memo'); setNotice(null); card.current?.querySelector('textarea')?.focus(); } });

  // What is still needed before it can build: data, the list the memos are for, or whether it is a memo at all.
  const [notice, setNotice] = useState<'data' | 'list' | 'ask' | null>(null);
  const type = (text: string) => {
    setPrompt(text);
    setNotice(null);
    if (!text.trim()) { setChosen(null); memo.reset(); }
  };

  // Choosing an example, a past request or a suggestion puts it in the box. The box answers: it comes into view, takes the
  // cursor and its edge lights once, so it is plain where the words went and that Build is the next thing to press.
  const card = useRef<HTMLDivElement>(null);
  const use = (text: string) => {
    type(text);
    setChosen(null);
    memo.reset();
    setChat(null);
    setError('');
    const el = card.current;
    if (!el) return;
    el.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    el.querySelector('textarea')?.focus({ preventScroll: true });
    if (reducedMotion()) return;
    el.animate(
      [{ boxShadow: '0 0 0 0 color-mix(in srgb, var(--accent) 55%, transparent)' }, { boxShadow: '0 0 0 14px transparent' }],
      { duration: 700, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
    );
  };

  // Every stage is listed from the start, so it is clear what is still to come and roughly how far along it is.
  const stages = isMemo ? [
    { id: 'generate', title: 'Working out what goes in each blank' },
    ...(memo.list ? [{ id: 'test', title: 'Testing it on your list' }] : []),
  ] : [
    { id: 'generate', title: 'Generating and validating' },
    { id: 'test', title: 'Testing it on your data' },
    ...(stage === 'opinion' || secondModel(readProvider()) ? [{ id: 'opinion', title: 'Getting a second opinion' }] : []),
  ];
  const at = stages.findIndex(st => st.id === stage);

  // Building starts by itself when another page asked for it ("Build it again"), and when the person has just answered what was
  // missing. It waits until the Data library, and for a memo the templates, have loaded.
  const [starting, setStarting] = useState(!!start.auto && !!start.prompt);
  // What was handed over is used once, so a page refresh does not build again.
  useEffect(() => { if (location.state) navigate(location.pathname + location.search, { replace: true, state: null }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!starting || datasets === null || (isMemo && !memo.ready)) return;
    setStarting(false);
    void run();
  }, [starting, datasets, isMemo, memo.ready]); // eslint-disable-line react-hooks/exhaustive-deps
  const buildAs = (as: 'memo' | 'data') => { setNotice(null); setChosen(as); setStarting(true); };

  useEffect(() => {
    if (!busy) return;
    setSeconds(0);
    const timer = setInterval(() => setSeconds(s => s + 1), 1000);
    return () => clearInterval(timer);
  }, [busy]);

  // With an empty Data library there is nothing to work on, so say so before asking the AI (a request that names a web
  // address can still fetch its own data).
  const run = async (anyway = false) => {
    const text = prompt.trim();
    if (!text || busy) return;
    const talk = smallTalk(text);
    if (talk) {
      setChat({ user: text, talk });
      setError('');
      setPrompt('');
      return;
    }
    if (job === 'ask') { setChat(null); setNotice('ask'); return; }
    if (isMemo) return runMemo(text);
    if (!anyway && datasets?.length === 0 && !/https?:\/\//i.test(text)) {
      setChat(null);
      setNotice('data');
      return;
    }
    setNotice(null);
    setChat(null);
    setError('');
    setBusy(true);
    setStage('generate');
    setRounds([]);
    const controller = new AbortController();
    abort.current = controller;
    const started = Date.now();
    try {
      const datasets = await datasetBriefs();
      const result = await generateFlow(text, controller.signal, datasets);
      let flow: Flow = result.flow;
      let status = '';
      if (result.valid) {
        // The agent: run the plan on the user's data (a dry run), look at what happened, revise if something looks wrong.
        setStage('test');
        const tools = browserAgentDeps(text, datasets, controller.signal);
        const checked = await checkByRunning(orderSteps(flow.nodes, flow.edges), {
          ...tools,
          onRound: round => setRounds(rs => [...rs, round]),
        });
        const nodes = checked.steps.map((s, i) => ({ ...s, position: defaultPosition(i) }));
        flow = { ...flow, nodes, edges: chainEdges(nodes), checks: checked.rounds };
        status = checked.status === 'clean' ? ' and tested on your data' : checked.status === 'open' ? '; testing found something to review' : '';

        const checker = secondModel(readProvider());
        if (checker && checked.status !== 'untestable') {
          setStage('opinion');
          flow.secondOpinion = await secondOpinion(checked.steps, {
            draft: async () => {
              const again = await generateFlow(text, controller.signal, datasets, checker);
              return again.valid ? orderSteps(again.flow.nodes, again.flow.edges) : null;
            },
            check: async steps => (await checkByRunning(steps, tools)).steps,
            test: tools.test,
          });
        }
      }
      if (controller.signal.aborted) return;
      // A short name from the request; the user can rename it in the editor's title.
      flow = { ...flow, name: nameFromRequest(text, flows.map(f => f.name)) };
      addFlow(flow);
      setHistory(addHistory(text, flow.id));
      notify(result.valid ? `Workflow generated${status} in ${((Date.now() - started) / 1000).toFixed(1)} s` : 'Workflow generated with issues to review');
      navigate(`/editor/${flow.id}`, { state: { fresh: true } });
    } catch (e) {
      if (controller.signal.aborted) return;
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Generation failed.');
    }
  };

  const runMemo = async (text: string) => {
    if (!memo.ready) { setStarting(true); return; }
    if (!memo.template) return;   // the hint under the box says why
    setChat(null);
    if (memo.needsList) { setNotice('list'); return; }
    setNotice(null);
    setError('');
    setBusy(true);
    setStage('generate');
    const controller = new AbortController();
    abort.current = controller;
    const started = Date.now();
    try {
      const { flow, note, tested } = await memo.build(controller.signal, () => setStage('test'));
      if (controller.signal.aborted) return;
      flow.name = nameFromRequest(text, flows.map(f => f.name));
      addFlow(flow);
      setHistory(addHistory(text, flow.id));
      notify(note || `Workflow generated${tested ? ' and tested on your list' : ''} in ${((Date.now() - started) / 1000).toFixed(1)} s`, note ? { tone: 'error' } : undefined);
      navigate(`/editor/${flow.id}`, { state: { fresh: true } });
    } catch (e) {
      if (controller.signal.aborted) return;
      const why = e instanceof Error ? e.message : 'The workflow could not be built.';
      setBusy(false);
      setError(/not found/i.test(why) ? 'The hosted AI cannot plan memos yet. Choose Ollama or your own key in Settings, AI model.' : why);
    }
  };

  if (byExample) return (
    <div className="page gen">
      <header className="gen__head">
        <h1>Show jwork a list you made</h1>
        <p>Pick the file you started from and the list you made from it by hand. jwork finds the steps that give exactly that list, so next month it is one click.</p>
        <Link className="gen__back" to="/generate"><ArrowLeft size={15} aria-hidden /> Describe it in words instead</Link>
      </header>
      <ExampleBuilder onDescribe={text => { if (text) type(text); navigate('/generate'); }} />
      <p className="gen__foot"><ShieldCheck size={16} aria-hidden />Found by a search in this browser and tested on your data. No AI is used unless you ask it to try.</p>
    </div>
  );

  return (
    <div className="page gen" {...(busy ? {} : files.bind)}>
      {files.overlay}
      <header className="gen__head">
        <h1>What do you need?</h1>
        <p>Ask for a list, a total or a memo in plain words. jwork builds the workflow, tests it on your data, and shows you what to check before you send it on.</p>
      </header>

      <div ref={card} className={`gen__card card ${busy ? 'is-busy' : ''}`}>
        <label htmlFor="prompt" className="sr-only">Describe your automation</label>
        <textarea
          id="prompt"
          className="gen__input"
          autoFocus
          value={prompt}
          maxLength={MAX_LENGTH}
          disabled={busy}
          placeholder={`${SHOWN[0].split('. ')[0]}…`}
          onChange={e => type(e.target.value)}
          onKeyDown={e => (e.metaKey || e.ctrlKey) && e.key === 'Enter' && run()}
        />
        {isMemo && <MemoPickers memo={memo} busy={busy} onNotMemo={() => { setChosen('data'); setNotice(null); }} />}
        {chosen === 'data' && said !== 'data' && !busy && <div className="memo__found"><button type="button" className="memo__switch" onClick={() => { setChosen('memo'); setNotice(null); }}>Making a list from your data. Write a memo instead</button></div>}
        <div className="gen__bar">
          <button type="button" className="attach" onClick={files.pick} disabled={busy} aria-label={ATTACH_LABEL} title={ATTACH_LABEL}><Paperclip size={19} aria-hidden /></button>
          {files.input}
          <span className="gen__count">{prompt.length}/{MAX_LENGTH} · <kbd>Ctrl</kbd> <kbd>Enter</kbd> to build</span>
          <Button variant="primary" size="lg" disabled={!prompt.trim() || (isMemo && !!memo.ready && !memo.template)} loading={busy} icon={<Sparkles size={17} />} onClick={() => run()}>
            {busy ? 'Building…' : 'Build workflow'}
          </Button>
        </div>
      </div>

      {isMemo && !busy && <MemoHint memo={memo} />}

      {busy && (
        <ol className="gen__stages card" aria-live="polite">
          {stages.map((st, i) => (
            <li key={st.id} className={i < at ? 'is-done' : i === at ? 'is-active' : 'is-pending'}>
              <span className="gen__marker">{i < at ? <Check size={14} strokeWidth={3} /> : i === at ? <LoaderCircle size={14} className="spin" /> : i + 1}</span>
              <span className="gen__stage">
                <b>{st.title}{i === at && <span className="gen__time" aria-hidden> · {seconds}s</span>}</b>
                {i === at && st.id === 'generate' && seconds >= 8 && <span className="gen__found">The first request also loads the model, so it can take longer.</span>}
                {i === at && st.id === 'test' && (
                  <>
                    <span className="gen__found">{isMemo ? 'A dry run in your browser: no row goes to the AI.' : 'A dry run in your browser: nothing is saved, and the AI sees only counts and column names.'}</span>
                    {rounds.map(r => <span key={r.round} className="gen__found">Round {r.round}: {r.detail}</span>)}
                  </>
                )}
                {i === at && st.id === 'opinion' && <span className="gen__found">A second plan is written by another model and both are run in your browser. Different answers go on your review list.</span>}
              </span>
            </li>
          ))}
        </ol>
      )}

      <p className="gen__model">
        Using <b>{ollama.modelName}</b> · {PROVIDER_LABEL[ollama.provider.kind]}. <Link to="/settings?tab=model">Change model</Link>
      </p>

      {chat && !busy && (
        <div className="gen__chat" aria-live="polite">
          <p className="gen__you">{chat.user}</p>
          <div className="gen__reply">
            <MessageCircle size={17} aria-hidden />
            <div>
              <p>{chat.talk.reply}</p>
              {chat.talk.suggestions.length > 0 && (
                <div className="gen__list">
                  {chat.talk.suggestions.map(text => (
                    <button type="button" key={text} onClick={() => use(text)}>
                      <span>{text}</span>
                      <ArrowRight size={16} aria-hidden />
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {notice === 'ask' && !busy && (
        <div className="gen__error gen__nodata" role="alert">
          <FileText size={18} aria-hidden />
          <span><b>A memo, or a list?</b>Your request could be either.</span>
          <div className="gen__nodata-actions">
            <Button size="sm" variant="primary" icon={<FileText size={15} />} onClick={() => buildAs('memo')}>Write a memo</Button>
            <Button size="sm" icon={<Database size={15} />} onClick={() => buildAs('data')}>Make a list from my data</Button>
          </div>
        </div>
      )}

      {notice === 'list' && !busy && (
        <div className="gen__error gen__nodata" role="alert">
          <Users size={18} aria-hidden />
          <span>
            <b>Who are the memos for?</b>
            {memo.lists.length ? 'None of your lists looks right for this. Choose one above, or add the list.' : 'You asked for a memo for each person in a list. Add that list as a CSV or Excel file.'} It stays in this browser.
          </span>
          <div className="gen__nodata-actions">
            <Button size="sm" variant="primary" icon={<Upload size={15} />} onClick={files.pick}>Add my list</Button>
            {memo.readyFits && <Button size="sm" icon={<Users size={15} />} onClick={() => { memo.setList(MEMO_SAMPLE.name); setNotice(null); setStarting(true); }}>Use the research assistant list</Button>}
            <Button size="sm" variant="ghost" onClick={() => { memo.oneMemo(); setNotice(null); setStarting(true); }}>Write one memo</Button>
          </div>
        </div>
      )}

      {notice === 'data' && !busy && (
        <div className="gen__error gen__nodata" role="alert">
          <Database size={18} aria-hidden />
          <span>
            <b>You have not added any data yet</b>
            jwork works on tables you add: it reads them here in your browser. Add the sample tables (a staff list, employees, sales orders, inventory, exam results) to try it, or upload your own CSV or Excel file.
          </span>
          <div className="gen__nodata-actions">
            <Button size="sm" variant="primary" loading={adding} icon={<Database size={15} />} onClick={async () => { await addSamples(); setNotice(null); }}>Add sample data</Button>
            <Link className="btn btn--secondary btn--sm" to="/knowledge?tab=data">Upload a file</Link>
            <Button size="sm" variant="ghost" onClick={() => run(true)}>Build anyway</Button>
          </div>
        </div>
      )}

      {error && (
        <div className="gen__error" role="alert">
          <AlertCircle size={18} aria-hidden />
          <span><b>Could not build this workflow</b>{error}</span>
          <Button size="sm" onClick={() => run()}>Try again</Button>
        </div>
      )}

      {!busy && history.length > 0 && (
        <section className="gen__examples gen__history">
          <div className="gen__history-head">
            <h2><History size={14} aria-hidden /> Your recent requests</h2>
            <button type="button" className="gen__clear" onClick={() => setHistory(clearHistory())}>Clear</button>
          </div>
          <div className="gen__list">
            {history.map(h => (
              <div key={h.id} className="gen__hrow">
                <button type="button" onClick={() => use(h.text)} title="Use this request again">
                  <span>{h.text}</span>
                  <small>{new Date(h.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</small>
                </button>
                {flows.some(f => f.id === h.flowId) && <Link to={`/editor/${h.flowId}`} className="gen__open">Open workflow</Link>}
              </div>
            ))}
          </div>
        </section>
      )}

      {!busy && (
        <section className="gen__examples">
          <h2>Or start from an example</h2>
          {missingSamples > 0 && (
            <p className="gen__samples">
              <span>The examples use sample tables (a staff list, employees, sales orders, inventory). They stay in this browser.</span>
              <Button size="sm" loading={adding} icon={<Database size={15} />} onClick={addSamples}>Add sample data</Button>
            </p>
          )}
          <div className="gen__list">
            {SHOWN.map(text => (
              <button type="button" key={text} onClick={() => use(text)}>
                <span>{text}</span>
                <ArrowRight size={16} aria-hidden />
              </button>
            ))}
          </div>
        </section>
      )}

      {!busy && (
        <p className="gen__blank">
          Already made this list by hand? <Link to="?by=example">Show jwork</Link>
          <br />
          Rather add the steps yourself? <button type="button" onClick={() => navigate(`/editor/${createFlow('').id}`)}>Start with an empty canvas</button>
        </p>
      )}

      <p className="gen__foot">
        <ShieldCheck size={16} aria-hidden />
        {isMemo
          ? 'Your request and the names of the blanks and columns go to the AI. The rows, the template and your saved details stay in this browser.'
          : 'Drafted by an AI model, then checked against the supported operations and tested on your data in this browser.'}
      </p>
    </div>
  );
}
