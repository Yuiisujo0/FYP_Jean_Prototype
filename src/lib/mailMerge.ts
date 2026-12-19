/**
 * The message of an "Email each person" step: a subject and a body with column names in braces, such as
 * "Dear {student_name}, your score for {course} was {score}." Each row fills in its own values, in the browser. The AI
 * writes the wording from the request and the column names only; it never sees a value.
 *
 * {{name}} (as in n8n) is read the same as {name}. A name matches a column with capitals, spaces and underscores ignored,
 * so {Student Name} finds student_name.
 */
const PLACEHOLDER = /\{\{?\s*([^{}\n]{1,80}?)\s*\}?\}/g;

const key = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

const columnFor = (columns: string[], name: string) => columns.find(c => c === name) ?? columns.find(c => key(c) === key(name));

/** The names written in braces, in order, each once. */
export function placeholders(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map(m => m[1].trim()))];
}

/** The names in braces that are not a column of the table. */
export const unknownPlaceholders = (template: string, columns: string[]): string[] =>
  placeholders(template).filter(n => !columnFor(columns, n));

/** The template with each name in braces replaced by this row's value. A blank cell becomes nothing. */
export function fillTemplate(template: string, row: Record<string, string>, columns: string[]): string {
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const col = columnFor(columns, name.trim());
    return col ? (row[col] ?? '').trim() : whole;
  });
}

/** The columns a template uses, as the table spells them. */
export const templateColumns = (template: string, columns: string[]): string[] =>
  placeholders(template).map(n => columnFor(columns, n)).filter((c): c is string => !!c);
