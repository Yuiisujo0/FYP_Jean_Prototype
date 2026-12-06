import { ArrowRight, Clock3, Paperclip, Plus, Sparkles, Workflow as WorkflowIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FlowPreview } from '../../components/FlowPreview';
import { EmptyState } from '../../components/ui/EmptyState';
import { LiveDemo } from '../../features/demo/LiveDemo';
import { timeAgo } from '../../lib/format';
import { useFileDrop } from '../../state/useFileDrop';
import { useWorkspace } from '../../state/WorkspaceContext';
import './DashboardPage.css';

/**
 * The one thing to do here, first: say what is needed. With words in it, it goes to Generate and starts building at once;
 * empty, it just opens Generate, where the examples are.
 */
function AskBox({ onText, files }: { onText: (text: string) => void; files: ReturnType<typeof useFileDrop> }) {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  useEffect(() => onText(text), [text, onText]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const prompt = text.trim();
    navigate('/generate', { state: prompt ? { prompt, auto: true } : null });
  };
  return (
    <form className="ask" onSubmit={submit}>
      <Sparkles size={20} aria-hidden />
      <input value={text} onChange={e => setText(e.target.value)} aria-label="Describe the list or total you need" placeholder="Describe the list or total you need" autoComplete="off" maxLength={500} />
      <button type="button" className="attach" onClick={files.pick} aria-label="Add a CSV or Excel file" title="Add a CSV or Excel file"><Paperclip size={19} aria-hidden /></button>
      {files.input}
      <button type="submit" className="btn btn--primary">Generate <ArrowRight size={17} aria-hidden /></button>
    </form>
  );
}

export function DashboardPage() {
  const { flows, knowledge, ollama, profile } = useWorkspace();
  // A CSV or Excel file dropped anywhere on the Overview, or chosen with the paperclip, goes to the Data library with what was typed.
  const typed = useRef('');
  const onText = useCallback((text: string) => { typed.current = text; }, []);
  const files = useFileDrop(() => typed.current);

  const recent = flows.slice(0, 3);

  const modelValue = { online: 'Model online', checking: 'Checking model…', offline: 'Model offline', unknown: 'Model unknown' }[ollama.status];
  const name = profile.name.trim();

  return (
    <div className="page dash" {...files.bind}>
      {files.overlay}
      <header className="dash__top">
        {/* Nobody is greeted by name until they give one on the Profile page. */}
        <h1 className="welcome">{name ? <>Welcome back, <em>{name}</em></> : 'Welcome to jwork'}</h1>
        <p className="dash__lead">Spreadsheet answers you can check before you send them on.</p>
        <AskBox onText={onText} files={files} />
        <section className="counts" aria-label="Workspace summary">
          <Link to="/workflows" className="count"><b>{flows.length}</b> <span>saved {flows.length === 1 ? 'workflow' : 'workflows'}</span></Link>
          <Link to="/knowledge" className="count"><b>{knowledge.length}</b> <span>knowledge {knowledge.length === 1 ? 'entry' : 'entries'}</span></Link>
          <Link to="/settings?tab=model" className="count">
            <span className={`count__on is-${ollama.status}`}><i aria-hidden />{modelValue}</span> <small>{ollama.modelName}</small>
          </Link>
        </section>
      </header>

      <section className="recent-sec">
        <div className="head">
          <h2>Pick up where you left off</h2>
          <Link to="/workflows" className="link-arrow">See all workflows <ArrowRight size={15} /></Link>
        </div>

        {recent.length ? (
          <div className="pebbles">
            {recent.map(f => (
              <Link key={f.id} to={`/editor/${f.id}`} className="pebble">
                <div>
                  <FlowPreview flow={f} />
                  <h3>{f.name}</h3>
                  <p>{f.description}</p>
                </div>
                <span className="pebble__meta">
                  <span>{f.nodes.length} steps</span>
                  <span><Clock3 size={13} aria-hidden /> {timeAgo(f.updatedAt)}</span>
                </span>
              </Link>
            ))}
          </div>
        ) : (
          <div className="card">
            <EmptyState
              icon={<WorkflowIcon size={24} />}
              title="No workflows yet"
              description="Describe the list or total you need on the Generate page. There are examples there, with sample data to try them on."
              action={<Link to="/generate" className="btn btn--primary"><Plus size={16} aria-hidden /> Describe a task</Link>}
            />
          </div>
        )}
      </section>

      <LiveDemo />
    </div>
  );
}
