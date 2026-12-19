/**
 * Talks to jwork's database connector (backend/app/connector.py), which a company runs on its own network. The connector
 * reads tables read-only and sends the rows to this browser only. The AI never sees them: like an uploaded file, a linked
 * table shows the AI its name and column names only.
 */
import type { DatabaseLink } from '../types';

export interface ConnectionInfo {
  name: string;
  label: string;
  type: string;
  typeLabel: string;
  production: boolean;
  maxRows: number;
  timeoutSeconds: number;
}

export interface TableInfo { name: string; columns: { name: string; type: string }[] }

export interface ReadResult {
  connection: string;
  table: string;
  columns: string[];
  rows: Record<string, string>[];
  /** Rows in the whole table. */
  total: number;
  /** True when the table has more rows than were sent (the connection's row limit). */
  truncated: boolean;
  limit: number;
}

export interface SwitchCheck {
  ready: boolean;
  problems: { table: string; message: string; missing?: string[] }[];
  notes: { table: string; message: string; extra?: string[] }[];
  checked: string[];
}

export const DEFAULT_CONNECTOR = 'http://localhost:8000';

/** The connector address last used on this computer. */
// The same key as KEYS.connector in storage.ts, which is not imported so this file also loads in the Node tests.
const ADDRESS_KEY = 'jwork.connector';
export const savedConnector = (): string => {
  try { return localStorage.getItem(ADDRESS_KEY) || DEFAULT_CONNECTOR; } catch { return DEFAULT_CONNECTOR; }
};
export const saveConnector = (address: string) => {
  try { localStorage.setItem(ADDRESS_KEY, cleanAddress(address)); } catch { /* storage blocked: asked again next time */ }
};

export function cleanAddress(address: string): string {
  const a = address.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(a) ? a : `http://${a}`;
}

async function call<T>(address: string, path: string, init: RequestInit = {}, seconds = 60): Promise<T> {
  const base = cleanAddress(address);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  let res: Response;
  try {
    res = await fetch(`${base}/api/db${path}`, { ...init, signal: controller.signal });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new Error(`The database connector at ${base} did not answer within ${seconds} seconds.`);
    throw new Error(`Could not reach the database connector at ${base}. Check that it is running (in the backend folder: uvicorn app.main:app --port 8000) and that this address is right.`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
    if (res.status === 404 && body?.detail === 'Not Found') throw new Error(`${base} answered, but it is not a jwork connector, or an older one without database support.`);
    throw new Error(typeof body?.detail === 'string' ? body.detail : `The database connector answered with status ${res.status}.`);
  }
  return (await res.json()) as T;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const listConnections = async (address: string) =>
  (await call<{ connections: ConnectionInfo[] }>(address, '/connections', {}, 15)).connections;

export const listTables = async (address: string, connection: string) =>
  (await call<{ tables: TableInfo[] }>(address, `/${encodeURIComponent(connection)}/tables`)).tables;

export const readTable = (address: string, connection: string, table: string, limit?: number) =>
  call<ReadResult>(address, `/${encodeURIComponent(connection)}/read`, post({ table, ...(limit ? { limit } : {}) }), 120);

export const checkSwitch = (address: string, source: string, target: string, tables: { table: string; columns: string[] }[]) =>
  call<SwitchCheck>(address, '/compare', post({ source, target, tables }));

/*
 * Rows read for a run, kept for a few minutes. The preview runs a workflow on every edit and the agent runs it several
 * times while it checks, so without this one change in the editor could read a live table many times a minute.
 * "Read again" in the Data library empties it.
 */
const KEEP_MS = 5 * 60_000;
const cache = new Map<string, { at: number; result: Promise<ReadResult> }>();
const keyOf = (l: DatabaseLink) => `${cleanAddress(l.connector)}|${l.connection}|${l.table}`;

export function readLinked(link: DatabaseLink, now = Date.now()): Promise<ReadResult> {
  const key = keyOf(link);
  const hit = cache.get(key);
  if (hit && now - hit.at < KEEP_MS) return hit.result;
  const result = readTable(link.connector, link.connection, link.table);
  cache.set(key, { at: now, result });
  result.catch(() => cache.delete(key));   // a failed read is tried again next time
  return result;
}

export const forgetReads = () => cache.clear();
