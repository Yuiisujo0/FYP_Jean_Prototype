/** The memo templates a person has added, kept in this browser (IndexedDB). They are never uploaded anywhere. */
export interface StoredTemplate { id: number; name: string; bytes: Uint8Array; addedAt: number }

const MAX_BYTES = 5 * 1024 * 1024;
let opened: Promise<IDBDatabase> | undefined;

const open = () => (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
  if (typeof indexedDB === 'undefined') { reject(new Error('This browser does not allow storing files for this site.')); return; }
  const req = indexedDB.open('jwork-templates', 1);
  req.onupgradeneeded = () => { req.result.createObjectStore('templates', { keyPath: 'id', autoIncrement: true }); };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(new Error('Your browser would not open its storage for this site (private browsing, or storage is blocked).'));
}).catch(e => { opened = undefined; throw e; }));

const wrap = <T,>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
const store = async (mode: IDBTransactionMode) => (await open()).transaction('templates', mode).objectStore('templates');

export const listTemplates = async (): Promise<StoredTemplate[]> => wrap<StoredTemplate[]>((await store('readonly')).getAll());
export const removeTemplate = async (id: number) => { await wrap((await store('readwrite')).delete(id)); };

/** Keeps a template. One with the same file name is replaced, as when the office publishes a new version. */
export async function saveTemplate(name: string, bytes: Uint8Array): Promise<void> {
  if (bytes.length > MAX_BYTES) throw new Error('This file is larger than 5 MB.');
  const same = (await listTemplates()).find(t => t.name === name);
  await wrap((await store('readwrite')).put({ ...(same ? { id: same.id } : {}), name, bytes, addedAt: Date.now() }));
}
