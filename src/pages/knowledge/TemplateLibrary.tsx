import { ChevronRight, ExternalLink, FileText, Search, Sparkles, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { useNavigate } from 'react-router-dom';
import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import type { KnownTemplate } from '../../data/memoTemplates';
import { plural } from '../../lib/format';
import { removeTemplate, saveTemplate } from '../../lib/memoLibrary';
import { nameOf } from '../../lib/memoStep';
import { checkTemplate, notReady, readyTemplates, titleOf, type ReadyTemplate } from '../../lib/templateStore';
import { useWorkspace } from '../../state/WorkspaceContext';

interface Item { id: string; title: string; english: string; malay: string; ready?: ReadyTemplate; known?: KnownTemplate }

/** The memo templates: the ones ready to fill in, and the ones that must still be fetched from their UNIMAS page. */
export function TemplateLibrary({ uploadRef }: { uploadRef: RefObject<HTMLInputElement | null> }) {
  const { notify } = useWorkspace();
  const navigate = useNavigate();
  const [ready, setReady] = useState<ReadyTemplate[] | null>(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  const load = useCallback(async () => setReady(await readyTemplates()), []);
  useEffect(() => { void load(); }, [load]);

  const items = useMemo<Item[]>(() => (ready ? [
    ...ready.map(t => ({ id: `ready:${t.name}`, title: titleOf(t), english: t.known?.english ?? '', malay: t.known?.malay ?? '', ready: t, known: t.known })),
    ...notReady(ready).map(k => ({ id: `page:${k.title}`, title: k.title, english: k.english, malay: k.malay, known: k })),
  ] : []), [ready]);
  const q = query.trim().toLowerCase();
  const visible = items.filter(i => !q || `${i.title} ${i.english} ${i.malay} ${i.ready?.name ?? ''}`.toLowerCase().includes(q));
  const selected = visible.find(i => i.id === selectedId) ?? visible[0];

  const add = async (files: File[]) => {
    const bad: string[] = [];
    let good = 0;
    for (const file of files) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        checkTemplate(bytes);
        await saveTemplate(file.name, bytes);
        good++;
      } catch (e) { bad.push(`${file.name}: ${e instanceof Error ? e.message : 'could not be read.'}`); }
    }
    if (good) await load();
    if (bad.length) notify(bad.join(' '), { tone: 'error' });
    else if (good) notify(`Added ${plural(good, 'template')}. They stay in this browser.`);
  };

  if (!ready) return null;
  const blanks = selected?.ready?.template.fields.filter(f => f.kind !== 'tick') ?? [];

  return (
    <div className={over ? 'is-over' : undefined} onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={e => { e.preventDefault(); setOver(false); void add([...e.dataTransfer.files]); }}>
      <input ref={uploadRef} type="file" accept=".docx" multiple hidden onChange={e => { void add([...(e.target.files ?? [])]); e.target.value = ''; }} />
      <div className="kb-tools">
        <label className="search kb-tools__search">
          <Search size={16} aria-hidden />
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search in English or Malay…" aria-label="Search templates" />
        </label>
      </div>
      {!visible.length ? <p className="card kb__none">No template matches “{query}”.</p> : (
        <div className="kb">
          <ul className="kb__list card">
            {visible.map(i => (
              <li key={i.id}>
                <button type="button" className={`kb__row ${i.ready ? '' : 'is-away'}`} aria-current={selected?.id === i.id} onClick={() => setSelectedId(i.id)}>
                  <span className="kb__icon"><FileText size={17} /></span>
                  <span className="kb__text">
                    <small>{i.ready ? 'Ready to use' : i.known?.staffOnly ? 'Needs staff access' : 'On the UNIMAS page'}</small>
                    <b>{i.title}</b>
                    <span>{i.english || i.ready?.name}</span>
                  </span>
                  <ChevronRight size={16} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
          {selected && (
            <article className="kb__detail card" key={selected.id}>
              <div className="kb__tags">
                {selected.ready ? <Badge tone="ok">Ready to use</Badge> : <Badge tone="warn">{selected.known?.staffOnly ? 'Needs staff access' : 'Not added yet'}</Badge>}
                {selected.ready?.ownId !== undefined && <Badge>Added by you</Badge>}
              </div>
              <h2>{selected.title}</h2>
              {selected.english && <p className="kb__summary">{selected.english}<br /><span lang="ms">{selected.malay}</span></p>}
              {selected.ready ? (
                <>
                  <h3>{plural(blanks.length, 'blank')} to fill in</h3>
                  <ul className="kb__blanks">{blanks.map(f => <li key={f.id}><b>{nameOf(f)}</b>{f.english && <span lang="ms">{f.label}</span>}</li>)}</ul>
                  {selected.known && <p className="hint">Check that this is the newest version on <a href={selected.known.page} target="_blank" rel="noopener noreferrer">the UNIMAS page</a>.</p>}
                  <div className="data__actions">
                    <Button size="sm" variant="primary" icon={<Sparkles size={15} />} onClick={() => navigate('/generate', { state: { template: selected.ready!.name, prompt: selected.english ? `${selected.english}. ` : '' } })}>Write this memo</Button>
                    {selected.ready.ownId !== undefined && <Button size="sm" variant="ghost" icon={<Trash2 size={15} />} onClick={async () => { await removeTemplate(selected.ready!.ownId!); await load(); }}>Remove</Button>}
                  </div>
                </>
              ) : (
                <>
                  <h3>How to add it</h3>
                  <p>{selected.known?.staffOnly ? 'The file opened only with a staff account when it was tried. ' : ''}Download the Word file from its page, then add it here.</p>
                  <div className="data__actions">
                    <a className="btn btn--primary btn--sm" href={selected.known!.page} target="_blank" rel="noopener noreferrer"><ExternalLink size={15} aria-hidden /> Open the UNIMAS page</a>
                    <Button size="sm" onClick={() => uploadRef.current?.click()}>Add the file</Button>
                  </div>
                </>
              )}
            </article>
          )}
        </div>
      )}
      <p className="hint">{ready.length} ready, {items.length - ready.length} known by name and page only. Templates are filled in on this computer and are never sent to the AI.</p>
    </div>
  );
}
