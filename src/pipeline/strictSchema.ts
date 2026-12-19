/**
 * A tighter output schema for local models (Ollama): the TRANSFORM step's `operation` must match a pattern that lists the
 * operations the engine reads, with the user's own column and dataset names. The constrained decoder then cannot write
 * `sort by price asc | limit 3`, SQL, or words after a column name, mistakes that the rules otherwise have to undo.
 *
 * A name is one of the uploaded columns or datasets as written (spaces and brackets allowed, so "Qty On Hand" can be
 * used), the name of a calculated column (count, sum_stock, average_salary, ...), or a plain identifier without spaces
 * (for a column a rename creates). Only the TRANSFORM operation is constrained; a FILTER condition stays free text.
 */
import type { AiLike } from './ai.ts';
import type { DatasetBrief } from './types.ts';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

export function transformPattern(datasets: DatasetBrief[]): string {
  const columns = [...new Set(datasets.flatMap(d => d.columns))];
  const calculated = ['count', ...columns.flatMap(c => ['sum', 'average', 'min', 'max'].map(f => `${f}_${c}`))];
  const named = [...new Set([...columns, ...calculated, ...datasets.map(d => d.name)])].filter(n => n.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  const name = `(${[...named.map(escape), '[A-Za-z_][A-Za-z0-9_]*'].join('|')})`;
  const list = `${name}(, ${name})*`;
  const agg = `(count|(sum|average|min|max) ${name})`;
  const ops = [
    `select columns ${list}`, `drop columns ${list}`, `rename ${name} to ${name}`, `sort by ${name}( asc| desc)?`, 'limit [0-9]+',
    `remove duplicates( by ${list})?`, `group by ${list}: ${agg}(, ${agg})*`, `summarise: ${agg}(, ${agg})*`, `join ${name} on ${name}`,
    // A calculated column: a new name, then arithmetic on names and numbers, or days since / until / between dates.
    `add column [A-Za-z_][A-Za-z0-9_ ]{0,40} = (days (since|until) ${name}|days between ${name} and ${name}|[(]?(${name}|[0-9.]+)( ?[-+*/] ?[(]?(${name}|[0-9.]+)[)]?)*[)]?)`,
  ];
  return `^(${ops.join('|')})$`;
}

/** The schema with the TRANSFORM operation constrained. Other variants are unchanged. */
export function strictSchema(schema: unknown, datasets: DatasetBrief[]): unknown {
  const copy = JSON.parse(JSON.stringify(schema)) as { properties: { steps: { items: { anyOf: { properties: Record<string, { type: string; enum?: string[]; pattern?: string }> }[] } } } };
  const pattern = transformPattern(datasets);
  for (const v of copy.properties.steps.items.anyOf) {
    if (v.properties.type?.enum?.[0] === 'TRANSFORM' && v.properties.operation) v.properties.operation.pattern = pattern;
  }
  return copy;
}

/** The same model, asked with the tighter schema: every call that sends a JSON schema sends the constrained one. */
export function withStrictSchema(ai: AiLike, datasets: DatasetBrief[]): AiLike {
  return {
    run(model, inputs) {
      const i = inputs as { response_format?: { type: string; json_schema?: unknown } };
      if (!datasets.length || !i?.response_format?.json_schema) return ai.run(model, inputs);
      return ai.run(model, { ...(inputs as object), response_format: { ...i.response_format, json_schema: strictSchema(i.response_format.json_schema, datasets) } });
    },
  };
}
