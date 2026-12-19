import { ArrowRight, ArrowUp, Pause, Play, ShieldCheck, Sparkles, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { LogoMark } from '../../components/Logo';
import { NodeIcon } from '../../components/NodeIcon';
import { DEMO_SCENES, type DemoScene } from '../../data/demoScenes';
import { categoryOf } from '../../data/nodeKinds';
import stockCount from '../../data/demo/stock_count_dec.csv?raw';
import inventory from '../../data/samples/inventory.csv?raw';
import salesOrders from '../../data/samples/sales_orders.csv?raw';
import staffList from '../../data/samples/staff_list.csv?raw';
import { checkDemo, runDemo } from '../../lib/demoRun';
import { plural } from '../../lib/format';
import { reducedMotion } from '../../lib/motion';
import type { RunResult, Step } from '../../types';
import './LiveDemo.css';

/*
 * "See it work": a request is typed, jwork answers, the workflow builds step by step and runs, and the real result appears.
 * Then a follow-up changes it, and the workflow and result change with it. Then the next example. The workflows are written
 * out in src/data/demoScenes.ts and run here with the real engine on the bundled sample data, so every count and row is
 * true; nothing calls the AI and nothing is saved. It plays only while it is on screen (not behind the welcome cover, not
 * in a hidden tab), can be paused, and with reduced motion simply shows each example finished.
 */

const CSV: Record<string, string> = { staff_list: staffList, sales_orders: salesOrders, inventory, stock_count: stockCount };
const MAX_COLS = 4;
const MAX_ROWS = 5;

/** `check`: what jwork caught in the AI's first plan and fixed by rule, before anything ran. */
interface Message { from: 'you' | 'jwork' | 'check'; text: string; key: string }
interface View {
  typed: string;
  messages: Message[];
  thinking: boolean;
  steps: Step[];
  shown: number;            // how many steps are on the canvas so far
  result: RunResult | null; // the result whose counts and rows are shown
  ran: number;              // how many of the shown steps have their row counts yet
  fresh: Set<string>;       // steps the follow-up added or changed, lit for a moment
}

const EMPTY: View = { typed: '', messages: [], thinking: false, steps: [], shown: 0, result: null, ran: 0, fresh: new Set() };

const caughtText = (caught: string) => `Caught: ${caught} Fixed it by rule, no AI needed.`;

/** The finished state of a scene: both messages answered and the follow-up's workflow and result showing. */
async function finished(scene: DemoScene): Promise<View> {
  const result = await runDemo(scene.followUp.steps, CSV);
  const check = scene.first.draft ? await checkDemo(scene.first.ask, scene.first.draft, CSV) : null;
  return {
    ...EMPTY,
    messages: [
      { from: 'you', text: scene.first.ask, key: 'a1' },
      ...(check?.caught ? [{ from: 'check' as const, text: caughtText(check.caught), key: 'c1' }] : []),
      { from: 'jwork', text: scene.first.reply, key: 'r1' },
      { from: 'you', text: scene.followUp.ask, key: 'a2' }, { from: 'jwork', text: scene.followUp.reply, key: 'r2' },
    ],
    steps: scene.followUp.steps, shown: scene.followUp.steps.length, result, ran: scene.followUp.steps.length,
  };
}

class Stopped extends Error {}

export function LiveDemo() {
  const navigate = useNavigate();
  const root = useRef<HTMLElement>(null);
  const [scene, setScene] = useState(0);
  const [view, setView] = useState<View>(EMPTY);
  const [visible, setVisible] = useState(false);
  const [paused, setPaused] = useState(false);
  const [run, setRun] = useState(0);   // bumped to start the current scene again from the beginning
  const calm = useMemo(reducedMotion, []);

  // Plays only while it can be seen: on screen, not under the welcome cover, and the tab not hidden.
  useEffect(() => {
    const el = root.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const html = document.documentElement;
    let onScreen = false;
    const check = () => setVisible(onScreen && !html.classList.contains('cover-on') && !document.hidden);
    const io = new IntersectionObserver(([e]) => { onScreen = e.isIntersecting; check(); }, { threshold: 0.3 });
    const cover = new MutationObserver(check);
    io.observe(el);
    cover.observe(html, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', check);
    return () => { io.disconnect(); cover.disconnect(); document.removeEventListener('visibilitychange', check); };
  }, []);

  const playing = visible && !paused && !calm;

  // With reduced motion, or paused before it ever played, each example is simply shown finished.
  useEffect(() => {
    if (playing) return;
    if (!calm && view.messages.length) return;   // paused part-way: leave it as it is
    let alive = true;
    finished(DEMO_SCENES[scene]).then(v => { if (alive) setView(v); });
    return () => { alive = false; };
  }, [playing, calm, scene]);

  useEffect(() => {
    if (!playing) return;
    let alive = true;
    const timers: number[] = [];
    const wait = (ms: number) => new Promise<void>((resolve, reject) => {
      timers.push(window.setTimeout(() => (alive ? resolve() : reject(new Stopped())), ms));
    });
    const set = (change: (v: View) => View) => { if (alive) setView(change); };

    const type = async (text: string) => {
      for (let i = 1; i <= text.length; i++) {
        set(v => ({ ...v, typed: text.slice(0, i) }));
        await wait(text[i - 1] === ' ' ? 45 : 24);
      }
      await wait(380);
    };
    const send = async (text: string, key: string) => {
      set(v => ({ ...v, typed: '', thinking: true, messages: [...v.messages, { from: 'you', text, key }] }));
      await wait(850);
    };
    const answer = (text: string, key: string) =>
      set(v => ({ ...v, thinking: false, messages: [...v.messages, { from: 'jwork', text, key }] }));

    const play = async (index: number) => {
      const s = DEMO_SCENES[index];
      const [first, second, check] = await Promise.all([
        runDemo(s.first.steps, CSV), runDemo(s.followUp.steps, CSV), s.first.draft ? checkDemo(s.first.ask, s.first.draft, CSV) : null,
      ]);
      set(() => EMPTY);
      await wait(500);

      await type(s.first.ask);
      await send(s.first.ask, 'a1');
      if (s.first.draft && check?.caught) {
        // The AI's first plan builds, jwork checks it against the request, and the step it fixes lights up.
        const draft = s.first.draft;
        set(v => ({ ...v, thinking: false, steps: draft, result: null }));
        for (let i = 1; i <= draft.length; i++) { set(v => ({ ...v, shown: i })); await wait(300); }
        set(v => ({ ...v, thinking: true }));
        await wait(1100);
        const before = new Map(draft.map(st => [st.id, JSON.stringify(st.config)]));
        const fixed = new Set(s.first.steps.filter(st => before.get(st.id) !== JSON.stringify(st.config)).map(st => st.id));
        set(v => ({ ...v, thinking: false, messages: [...v.messages, { from: 'check', text: caughtText(check.caught), key: 'c1' }], steps: s.first.steps, shown: s.first.steps.length, fresh: fixed }));
        await wait(1800);
        set(v => ({ ...v, fresh: new Set(), result: first }));
      } else {
        answer(s.first.reply, 'r1');
        set(v => ({ ...v, steps: s.first.steps, result: first }));
        for (let i = 1; i <= s.first.steps.length; i++) { set(v => ({ ...v, shown: i })); await wait(300); }
      }
      await wait(250);
      for (let i = 1; i <= s.first.steps.length; i++) { set(v => ({ ...v, ran: i })); await wait(260); }
      if (s.first.draft && check?.caught) answer(s.first.reply, 'r1');
      await wait(first.register?.flagged ? 4200 : 2600);

      await type(s.followUp.ask);
      await send(s.followUp.ask, 'a2');
      answer(s.followUp.reply, 'r2');
      const before = new Map(s.first.steps.map(st => [st.id, JSON.stringify(st.config)]));
      const fresh = new Set(s.followUp.steps.filter(st => before.get(st.id) !== JSON.stringify(st.config)).map(st => st.id));
      set(v => ({ ...v, steps: s.followUp.steps, shown: s.followUp.steps.length, ran: 0, result: second, fresh }));
      await wait(500);
      for (let i = 1; i <= s.followUp.steps.length; i++) { set(v => ({ ...v, ran: i })); await wait(200); }
      await wait(1400);
      set(v => ({ ...v, fresh: new Set() }));
      await wait(3400);
    };

    (async () => {
      try {
        for (let i = scene; ; i = (i + 1) % DEMO_SCENES.length) {
          if (i !== scene) setScene(i);
          await play(i);
        }
      } catch (e) {
        if (!(e instanceof Stopped)) throw e;
      }
    })();
    return () => { alive = false; timers.forEach(t => window.clearTimeout(t)); };
  }, [playing, run]);

  const choose = useCallback((i: number) => {
    setScene(i);
    setView(EMPTY);
    setRun(r => r + 1);
  }, []);

  const current = DEMO_SCENES[scene];
  const tryIt = () => navigate('/generate', { state: { prompt: current.first.ask } });

  return (
    <section className="demo" aria-label="See it work" ref={root}>
      <div className="demo__head">
        <div>
          <h2>See it work</h2>
          <p>Real examples, run on sample data.</p>
        </div>
        <div className="demo__tabs" role="tablist" aria-label="Examples">
          {DEMO_SCENES.map((s, i) => (
            <button key={s.label} type="button" role="tab" aria-selected={i === scene} className={i === scene ? 'is-on' : ''} onClick={() => choose(i)}>
              {s.label}
            </button>
          ))}
        </div>
      </div>

      <div className="demo__stage">
        <Chat view={view} />
        <div className="demo__canvas">
          <Flow view={view} />
          <Result view={view} />
        </div>
      </div>

      <div className="demo__foot">
        {!calm && (
          <button type="button" className="btn btn--ghost demo__pause" onClick={() => setPaused(p => !p)} aria-pressed={paused}>
            {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />} {paused ? 'Play' : 'Pause'}
          </button>
        )}
        <button type="button" className="btn btn--primary" onClick={tryIt}>
          Try this one yourself <ArrowRight size={16} aria-hidden />
        </button>
      </div>
    </section>
  );
}

function Chat({ view }: { view: View }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view.messages.length, view.thinking]);
  return (
    <div className="demo-chat">
      <div className="demo-chat__head"><Sparkles size={16} aria-hidden /> Ask jwork</div>
      <div className="demo-chat__list" ref={list} aria-live="polite">
        {view.messages.map(m => (
          m.from === 'you' ? <p key={m.key} className="demo-msg demo-msg--you">{m.text}</p>
            : m.from === 'check' ? <p key={m.key} className="demo-msg demo-msg--check"><ShieldCheck size={18} aria-hidden /> <span>{m.text}</span></p>
            : <p key={m.key} className="demo-msg demo-msg--jwork"><LogoMark size={20} /> <span>{m.text}</span></p>
        ))}
        {view.thinking && <p className="demo-msg demo-msg--jwork demo-msg--thinking" aria-label="Working"><LogoMark size={20} /> <span className="demo-dots"><i /><i /><i /></span></p>}
      </div>
      <div className={`demo-chat__input ${view.typed ? 'has-text' : ''}`} aria-hidden>
        <span className="demo-chat__text">{view.typed || <em>Describe the list or total you need</em>}{view.typed && <i className="demo-caret" />}</span>
        <span className="demo-chat__send"><ArrowUp size={16} /></span>
      </div>
    </div>
  );
}

const MAX_FLAGGED = 3;

/** The rows the run could not check (a blank count): named, with why, instead of quietly left out. */
function Unchecked({ result }: { result: RunResult }) {
  const flagged = result.register?.rows.filter(x => x.status === 'flagged') ?? [];
  const input = result.input;
  if (!flagged.length || !input) return null;
  const [a, b] = input.columns;
  return (
    <div className="demo-flag" role="note">
      <b><TriangleAlert size={15} aria-hidden /> {plural(flagged.length, 'row')} could not be checked</b>
      <ul>
        {flagged.slice(0, MAX_FLAGGED).map(f => {
          const row = input.rows[f.row - 1] ?? {};
          return <li key={f.row}><span>{[row[a], row[b]].filter(Boolean).join(' · ')}</span><em>{(f.reason ?? '').split(', so')[0]}</em></li>;
        })}
      </ul>
    </div>
  );
}

const rowsLabel = (inn: number, out: number) => (inn === 0 || inn === out ? plural(out, 'row') : `${inn} → ${out}`);

function Flow({ view }: { view: View }) {
  const traceOf = new Map(view.result?.trace.map(t => [t.stepId, t]));
  return (
    <ol className="demo-flow" aria-label="The workflow">
      {view.steps.slice(0, view.shown).map((s, i) => {
        const t = i < view.ran ? traceOf.get(s.id) : undefined;
        const cat = categoryOf(s.type);
        return (
          <li key={s.id} className={`demo-node ${view.fresh.has(s.id) ? 'is-fresh' : ''} ${t ? 'is-ran' : ''}`} style={{ '--c': `var(--c-${cat})` } as CSSProperties}>
            {i > 0 && <span className="demo-node__link" aria-hidden />}
            <span className="demo-node__box"><NodeIcon type={s.type} size={24} /></span>
            <span className="demo-node__name">{s.name}</span>
            <span className="demo-node__rows">{t ? rowsLabel(t.rowsIn, t.rowsOut) : ' '}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Result({ view }: { view: View }) {
  const r = view.result;
  const done = r && view.steps.length > 0 && view.ran >= view.steps.length;
  if (!r || !done) return <div className="demo-result is-waiting" aria-hidden />;
  const cols = r.columns.slice(0, MAX_COLS);
  const rows = r.rows.slice(0, MAX_ROWS);
  const numeric = new Set(cols.filter(c => r.rows.every(x => x[c] === '' || Number.isFinite(Number(x[c])))));
  return (
    <div className="demo-result" key={`${r.rows.length}:${r.columns.join()}`}>
      <div className="demo-result__head">
        <b>Result</b>
        <span>{plural(r.rows.length, 'row')}{r.columns.length > MAX_COLS ? ` · ${r.columns.length} columns` : ''}</span>
      </div>
      <table>
        <thead><tr>{cols.map(c => <th key={c} className={numeric.has(c) ? 'num' : ''}>{c}</th>)}</tr></thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} style={{ '--i': i } as CSSProperties}>{cols.map(c => <td key={c} className={numeric.has(c) ? 'num' : ''}>{row[c]}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {r.rows.length > MAX_ROWS && <p className="demo-result__more">and {r.rows.length - MAX_ROWS} more</p>}
      <Unchecked result={r} />
    </div>
  );
}
