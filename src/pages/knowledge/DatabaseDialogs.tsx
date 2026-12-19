import { ArrowRightLeft, CircleAlert, CircleCheck, Plug } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Modal } from '../../components/ui/Modal';
import { checkSwitch, cleanAddress, forgetReads, listConnections, listTables, saveConnector, savedConnector, type ConnectionInfo, type SwitchCheck, type TableInfo } from '../../lib/connector';
import { linkDatabaseTables, switchDatabaseConnection } from '../../lib/library';
import { plural } from '../../lib/format';
import type { DatasetInfo } from '../../types';

const connectionText = (c: ConnectionInfo) => `${c.typeLabel} · up to ${c.maxRows.toLocaleString()} rows a read, ${c.timeoutSeconds} s`;

/** Picks a connection on the company's connector and links some of its tables to the Data library. */
export function ConnectDialog({ linked, onClose, onLinked }: { linked: DatasetInfo[]; onClose: () => void; onLinked: (first: DatasetInfo | undefined, count: number) => void }) {
  const [address, setAddress] = useState(savedConnector);
  const [connections, setConnections] = useState<ConnectionInfo[] | null>(null);
  const [connection, setConnection] = useState<ConnectionInfo | null>(null);
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const already = new Set(linked.map(d => d.link?.table.toLowerCase()));

  const find = async () => {
    setBusy(true); setError(''); setConnections(null); setConnection(null); setTables(null);
    try {
      const list = await listConnections(address);
      saveConnector(address);
      setConnections(list);
      // A company starts on Test; choose it for them when there is one.
      const first = list.find(c => !c.production) ?? list[0];
      if (first) await choose(first);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reach the connector.');
    } finally {
      setBusy(false);
    }
  };

  const choose = async (c: ConnectionInfo) => {
    setConnection(c); setTables(null); setError('');
    try {
      const t = await listTables(address, c.name);
      setTables(t);
      setPicked(new Set(t.filter(x => !already.has(x.name.toLowerCase())).map(x => x.name)));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not list the tables.');
    }
  };

  const link = async () => {
    if (!connection || !tables) return;
    setBusy(true); setError('');
    try {
      const chosen = tables.filter(t => picked.has(t.name)).map(t => ({ table: t.name, columns: t.columns.map(c => c.name) }));
      const saved = await linkDatabaseTables({ connector: cleanAddress(address), connection: connection.name, label: connection.label, production: connection.production }, chosen);
      forgetReads();
      onLinked(saved[0], saved.length);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not link the tables.');
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Connect a database"
      icon={<Plug size={20} />}
      onClose={onClose}
      description="Read tables straight from your company's database. jwork only reads: it never changes the database. The rows come to this browser only; the AI sees table and column names, as with a file."
      actions={<>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={busy || !tables || picked.size === 0} onClick={link}>
          {picked.size ? `Link ${plural(picked.size, 'table')}` : 'Link tables'}
        </Button>
      </>}
    >
      <div className="dbdlg">
        <label className="dbdlg__field">
          <span>Connector address</span>
          <span className="dbdlg__row">
            <input className="input" value={address} onChange={e => setAddress(e.target.value)} onKeyDown={e => e.key === 'Enter' && void find()} aria-label="Connector address" spellCheck={false} />
            <Button onClick={find} disabled={busy || !address.trim()}>{connections ? 'Look again' : 'Find connections'}</Button>
          </span>
          <small>Your IT team runs the connector on your network and tells you this address. On your own computer it is usually http://localhost:8000.</small>
        </label>

        {error && <p className="dbdlg__error" role="alert"><CircleAlert size={16} aria-hidden /> {error}</p>}

        {connections && connections.length === 0 && (
          <p className="dbdlg__note">The connector is running but has no connections yet. In its backend folder, copy <code>connections.example.json</code> to <code>connections.json</code>, fill in your database, and restart it.</p>
        )}

        {connections && connections.length > 0 && (
          <div className="dbdlg__group" role="radiogroup" aria-label="Connection">
            {connections.map(c => (
              <label key={c.name} className={`updlg__opt ${connection?.name === c.name ? 'is-checked' : ''}`}>
                <input type="radio" name="db-connection" checked={connection?.name === c.name} onChange={() => void choose(c)} />
                <span>
                  <b>{c.label} {c.production && <Badge tone="danger">Live data</Badge>}</b>
                  <small>{connectionText(c)}</small>
                </span>
              </label>
            ))}
          </div>
        )}

        {connection?.production && (
          <p className="dbdlg__note">This is a live database. Companies usually link the Test connection first and switch to Production once their workflows give the right answers.</p>
        )}

        {connection && !tables && !error && <p className="hint" role="status">Reading the tables of {connection.label}…</p>}

        {tables && (
          <fieldset className="dbdlg__tables">
            <legend>Tables to link ({picked.size} of {tables.length})</legend>
            {tables.length === 0 && <p className="hint">This connection allows no tables. Ask IT to add some to its "tables" list.</p>}
            {tables.map(t => (
              <label key={t.name} className="dbdlg__table">
                <input
                  type="checkbox"
                  checked={picked.has(t.name)}
                  onChange={e => setPicked(p => { const n = new Set(p); if (e.target.checked) n.add(t.name); else n.delete(t.name); return n; })}
                />
                <span><b>{t.name}</b> <small>{plural(t.columns.length, 'column')}: {t.columns.slice(0, 5).map(c => c.name).join(', ')}{t.columns.length > 5 ? ', …' : ''}{already.has(t.name.toLowerCase()) ? ' · linked already' : ''}</small></span>
              </label>
            ))}
          </fieldset>
        )}
      </div>
    </Modal>
  );
}

/**
 * Moves every table linked through one connection to another (Test to Production), after checking that the other one
 * has each table and column. Workflows keep their dataset names, so they need no change.
 */
export function SwitchDialog({ from, linked, onClose, onSwitched }: { from: DatasetInfo; linked: DatasetInfo[]; onClose: () => void; onSwitched: (label: string, count: number) => void }) {
  const link = from.link!;
  const group = linked.filter(d => d.link?.connection === link.connection && d.link?.connector === link.connector);
  const [connections, setConnections] = useState<ConnectionInfo[] | null>(null);
  const [target, setTarget] = useState<ConnectionInfo | null>(null);
  const [check, setCheck] = useState<SwitchCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    listConnections(link.connector)
      .then(list => {
        if (!live) return;
        const others = list.filter(c => c.name !== link.connection);
        setConnections(others);
        const first = others.find(c => c.production) ?? others[0];
        if (first) void choose(first);
      })
      .catch(e => live && setError(e instanceof Error ? e.message : 'Could not reach the connector.'));
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = async (c: ConnectionInfo) => {
    setTarget(c); setCheck(null); setError(''); setBusy(true);
    try {
      setCheck(await checkSwitch(link.connector, link.connection, c.name, group.map(d => ({ table: d.link!.table, columns: d.columns }))));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The check could not run.');
    } finally {
      setBusy(false);
    }
  };

  const go = async () => {
    if (!target || !check?.ready) return;
    setBusy(true);
    try {
      const n = await switchDatabaseConnection({ connector: link.connector, connection: link.connection }, { connection: target.name, label: target.label, production: target.production });
      forgetReads();
      onSwitched(target.label, n);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not switch.');
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Switch from ${link.label}`}
      icon={<ArrowRightLeft size={20} />}
      onClose={onClose}
      description={`${plural(group.length, 'linked table')} read from ${link.label} now. After the switch the same workflows read the other connection: nothing in them changes. jwork first checks that it has every table and column they use.`}
      actions={<>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant={target?.production ? 'danger' : 'primary'} disabled={busy || !check?.ready} onClick={go}>
          {target ? `Switch ${plural(group.length, 'table')} to ${target.label}` : 'Switch'}
        </Button>
      </>}
    >
      <div className="dbdlg">
        {error && <p className="dbdlg__error" role="alert"><CircleAlert size={16} aria-hidden /> {error}</p>}
        {connections && connections.length === 0 && <p className="dbdlg__note">The connector has no other connection. Ask IT to add one (for example Production) to its connections.json.</p>}
        {connections && connections.length > 0 && (
          <div className="dbdlg__group" role="radiogroup" aria-label="Switch to">
            {connections.map(c => (
              <label key={c.name} className={`updlg__opt ${target?.name === c.name ? 'is-checked' : ''}`}>
                <input type="radio" name="db-target" checked={target?.name === c.name} onChange={() => void choose(c)} />
                <span>
                  <b>{c.label} {c.production && <Badge tone="danger">Live data</Badge>}</b>
                  <small>{connectionText(c)}</small>
                </span>
              </label>
            ))}
          </div>
        )}
        {busy && !check && target && <p className="hint" role="status">Checking {target.label}…</p>}
        {check && target && (
          <div className={`dbdlg__check ${check.ready ? 'is-ready' : 'is-blocked'}`} role="status">
            <p className="dbdlg__verdict">
              {check.ready ? <CircleCheck size={18} aria-hidden /> : <CircleAlert size={18} aria-hidden />}
              {check.ready
                ? `${target.label} has all ${plural(check.checked.length, 'table')} and every column your linked tables use.`
                : `Not ready: ${plural(check.problems.length, 'problem')} in ${target.label}. Switching now would break the workflows that read ${check.problems.length === 1 ? 'this table' : 'these tables'}.`}
            </p>
            {check.problems.length > 0 && <ul>{check.problems.map(p => <li key={p.table + p.message}>{p.message}</li>)}</ul>}
            {check.notes.length > 0 && <ul className="dbdlg__notes">{check.notes.map(n => <li key={n.table + n.message}>{n.message}</li>)}</ul>}
            {target.production && check.ready && <p className="hint">Results will come from live data. Check the first runs with the review as you would a new workflow.</p>}
          </div>
        )}
      </div>
    </Modal>
  );
}
