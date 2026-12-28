/**
 * The template library: the Word templates that are ready to use, and the ones jwork only knows the name and page of.
 *
 * Ready ones come from two places. Files in the folder unimas-templates/ are there from the start, so nobody has to add them
 * one by one; the folder is git-ignored, so a build made from the repository has none. Files a person adds are kept in this
 * browser, and replace one of the same name.
 */
import { KNOWN_TEMPLATES, type KnownTemplate } from '../data/memoTemplates.ts';
import { NotATemplate, readTemplate, type Template } from './docxTemplate.ts';
import { listTemplates } from './memoLibrary.ts';

const FILES = import.meta.glob<string>('/unimas-templates/*.docx', { query: '?url', import: 'default', eager: true });
const urls = new Map(Object.entries(FILES).map(([path, url]) => [path.split('/').pop()!, url]));

/** Whether this build came with template files. The public site has none. */
export const templatesIncluded = urls.size > 0;

export interface ReadyTemplate {
  name: string;
  template: Template;
  /** Set for one the person added, so it can be removed. */
  ownId?: number;
  /** What it is, when it is one jwork knows. */
  known?: KnownTemplate;
}

const knownBy = (name: string) => KNOWN_TEMPLATES.find(k => k.file?.toLowerCase() === name.toLowerCase());
export const titleOf = (t: Pick<ReadyTemplate, 'name' | 'template'>) => t.template.subject || t.name.replace(/\.docx$/i, '');

const read = new Map<string, Promise<Template>>();
const bundled = (name: string) => {
  let t = read.get(name);
  if (!t) {
    t = fetch(urls.get(name)!).then(async r => { if (!r.ok) throw new Error(`The template “${name}” could not be opened.`); return readTemplate(new Uint8Array(await r.arrayBuffer())); });
    t.catch(() => read.delete(name));
    read.set(name, t);
  }
  return t;
};

const own = async () => { try { return await listTemplates(); } catch { return []; } };   // private browsing: the folder still works

/** Every template that can be filled in now. A file that cannot be read is left out. */
export async function readyTemplates(): Promise<ReadyTemplate[]> {
  const mine = (await own()).flatMap(t => { try { return [{ name: t.name, template: readTemplate(t.bytes), ownId: t.id, known: knownBy(t.name) }]; } catch { return []; } });
  const rest = await Promise.all([...urls.keys()].filter(n => !mine.some(m => m.name === n)).map(async name => {
    try { return [{ name, template: await bundled(name), known: knownBy(name) }]; } catch { return []; }
  }));
  return [...rest.flat(), ...mine];
}

/** One template by its file name, for running a workflow. */
export async function loadTemplate(name: string): Promise<Template> {
  const mine = (await own()).find(t => t.name === name);
  if (mine) return readTemplate(mine.bytes);
  if (urls.has(name)) return bundled(name);
  throw new Error(`The template “${name}” is not in this browser. Add it under Knowledge base, Templates.`);
}

/** The ones that still have to be fetched from the UNIMAS page by someone who may open them. */
export const notReady = (ready: ReadyTemplate[]) => KNOWN_TEMPLATES.filter(k => !ready.some(r => r.known === k));

/** Checks a file a person adds. Throws with the reason when it cannot be used. */
export function checkTemplate(bytes: Uint8Array): Template {
  const t = readTemplate(bytes);
  if (!t.fields.length) throw new NotATemplate('no blanks were found in it.');
  return t;
}
