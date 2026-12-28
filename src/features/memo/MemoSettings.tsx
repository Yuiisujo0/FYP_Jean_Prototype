import { useEffect, useState } from 'react';
import { nameOf } from '../../lib/memoStep';
import { readyTemplates, titleOf, type ReadyTemplate } from '../../lib/templateStore';
import type { Step } from '../../types';

/** The settings of a "Fill in a memo" step: the template, and what goes in each of its blanks. */
export function MemoSettings({ step, onConfig }: { step: Step; onConfig: (config: Record<string, string>) => void }) {
  const [ready, setReady] = useState<ReadyTemplate[] | null>(null);
  useEffect(() => { void readyTemplates().then(setReady); }, []);
  const chosen = ready?.find(t => t.name === step.config.template);
  const set = (id: string, value: string) => {
    const { [id]: _, ...rest } = step.config;
    onConfig(value ? { ...rest, [id]: value } : rest);
  };
  // Another template keeps the details both have.
  const change = (name: string) => {
    const ids = new Set(ready?.find(t => t.name === name)?.template.fields.map(f => f.id));
    onConfig({ ...Object.fromEntries(Object.entries(step.config).filter(([id]) => ids.has(id))), template: name });
  };
  return (
    <>
      <div className="field">
        <label className="field__label insp__key" htmlFor="cfg-template">template<em>required</em></label>
        <select id="cfg-template" className="input" value={chosen?.name ?? ''} onChange={e => change(e.target.value)}>
          <option value="" disabled>{ready && !ready.length ? 'No templates yet' : 'Choose a template…'}</option>
          {ready?.map(t => <option key={t.name} value={t.name}>{t.known?.english ?? titleOf(t)}</option>)}
        </select>
        <small className="insp__hint">{chosen || !ready ? 'Write a column name in braces, such as {name}, to put each row’s own value in a blank. {today} is the date it runs.' : 'Add Word templates under Knowledge base, Templates.'}</small>
      </div>
      {chosen?.template.fields.filter(f => f.kind !== 'tick').map(f => (
        <div className="field" key={f.id}>
          <label className="field__label" htmlFor={`cfg-${f.id}`}>{nameOf(f)}{f.optional && <small> (optional)</small>}</label>
          <input id={`cfg-${f.id}`} className="input mono" value={step.config[f.id] ?? ''} title={f.label} onChange={e => set(f.id, e.target.value)} />
        </div>
      ))}
    </>
  );
}
