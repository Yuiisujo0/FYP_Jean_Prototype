import { TriangleAlert, X } from 'lucide-react';
import { useMemo, useState, type CSSProperties } from 'react';
import { chartOf, type Bar } from '../../lib/chartData';
import type { RunResult } from '../../types';

const SHOWN_ROWS = 8;
const SHOWN_COLUMNS = 5;

/** The source rows behind one bar, the ones that could not be checked first. */
function BehindBar({ bar, result, onClose }: { bar: Bar; result: RunResult; onClose: () => void }) {
  const input = result.input;
  const columns = (input?.columns ?? []).slice(0, SHOWN_COLUMNS);
  const rowOf = (n: number) => input?.rows[n - 1] ?? {};
  const rows = bar.rows.slice(0, SHOWN_ROWS);
  return (
    <div className="chart__behind" role="region" aria-label={`The rows behind ${bar.name}`}>
      <p className="chart__behind-head">
        <b>{bar.name}</b>
        <span>{bar.rows.length ? `worked out from ${bar.rows.length} source ${bar.rows.length === 1 ? 'row' : 'rows'}` : 'no rows in the result'}</span>
        <button type="button" className="chart__close" onClick={onClose} aria-label="Close"><X size={15} /></button>
      </p>
      {bar.flagged.length > 0 && (
        <ul className="chart__flagged" aria-label="Could not be checked">
          {bar.flagged.map(f => (
            <li key={f.row}>
              <TriangleAlert size={14} aria-hidden />
              <span>Row {f.row}{columns.length > 0 && ` · ${columns.slice(0, 2).map(c => rowOf(f.row)[c]).filter(Boolean).join(' · ')}`}</span>
              <span className="chart__why">{f.reason || 'could not be checked'}: not counted in this bar</span>
            </li>
          ))}
        </ul>
      )}
      {rows.length > 0 && columns.length > 0 && (
        <div className="chart__rows">
          <table className="check__table">
            <thead><tr><th>Row</th>{columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>{rows.map(n => <tr key={n}><td>{n}</td>{columns.map(c => <td key={c}>{rowOf(n)[c]}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
      {bar.rows.length > SHOWN_ROWS && <p className="check__hint">and {bar.rows.length - SHOWN_ROWS} more.</p>}
    </div>
  );
}

/**
 * A grouped answer as bars (src/lib/chartData.ts): one hue, the result's own order, the value at each bar's end. A bar
 * opens the source rows behind it; a group with rows that could not be checked says so on its bar, so the chart never
 * looks cleaner than the data. The table below stays the full view.
 */
export function ResultChart({ result }: { result: RunResult }) {
  const chart = useMemo(() => chartOf(result), [result]);
  const [picked, setPicked] = useState<string | null>(null);
  if (!chart) return null;
  const pick = chart.bars.find(b => b.name === picked) ?? null;
  const unchecked = chart.bars.reduce((n, b) => n + b.flagged.length, 0);
  return (
    <figure className={`chart ${pick ? 'has-pick' : ''}`}>
      <figcaption>
        <span><b>{chart.measure}</b> by {chart.label}</span>
        <small>Pick a bar to see the rows behind it</small>
      </figcaption>
      <ul className="chart__bars">
        {chart.bars.map(b => {
          const share = chart.max > 0 ? b.value / chart.max : 0;
          const from = `from ${b.rows.length} source ${b.rows.length === 1 ? 'row' : 'rows'}${b.flagged.length ? `, ${b.flagged.length} more could not be checked` : ''}`;
          return (
            <li key={b.name}>
              <button
                type="button"
                className={`chart__bar ${pick?.name === b.name ? 'is-picked' : ''}`}
                aria-pressed={pick?.name === b.name}
                aria-label={`${b.name}: ${b.shown}, ${from}`}
                onClick={() => setPicked(p => (p === b.name ? null : b.name))}
              >
                <span className="chart__name" title={b.name}>{b.name}</span>
                <span className="chart__track">
                  {share > 0 && <span className="chart__fill" style={{ '--w': share } as CSSProperties} />}
                  <span className="chart__value">{b.shown}</span>
                  {b.flagged.length > 0 && <span className="chart__flag"><TriangleAlert size={12} aria-hidden /> {b.flagged.length} can’t check</span>}
                </span>
                <span className="chart__tip" aria-hidden><b>{b.shown}</b> {from}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {(chart.more > 0 || unchecked > 0) && (
        <p className="chart__foot">
          {unchecked > 0 && <span>{unchecked} {unchecked === 1 ? 'row' : 'rows'} could not be checked, so no bar counts {unchecked === 1 ? 'it' : 'them'}.</span>}
          {chart.more > 0 && <span>{chart.more} more {chart.more === 1 ? 'group' : 'groups'} in the table.</span>}
        </p>
      )}
      {pick && <BehindBar bar={pick} result={result} onClose={() => setPicked(null)} />}
    </figure>
  );
}
