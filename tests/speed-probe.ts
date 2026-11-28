// Where does a local model's time go? Sends the same requests, one after another, the way the app does (one warm-up
// call first, then each request), and records per call how many prompt tokens Ollama had to read (the rest came from its
// cache), how long reading took, how many tokens it wrote and how long that took.
//
// Compare two versions of the prompt by pointing --root at another checkout (its src/pipeline is imported).
// Run it only when nothing else is using the GPU, or the numbers mean nothing.
//
// Usage:
//   node tests/speed-probe.ts --model qwen2.5:7b --n 10
//   node tests/speed-probe.ts --model qwen2.5:7b --n 10 --root ../baseline-checkout --name old
//   add --api v1 to call Ollama's OpenAI-compatible address, as the browser does (no read/write split is reported then)
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (name: string, fallback = '') => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const model = arg('model', 'qwen2.5:7b');
const n = Number(arg('n', '10'));
const root = resolve(arg('root', '.'));
const api = arg('api', 'native');
const name = arg('name', 'current');
const url = (process.env.OLLAMA_URL ?? 'http://localhost:11434').replace(/\/$/, '');

const load = (p: string) => import(pathToFileURL(resolve(root, p)).href);
const { buildMessages } = await load('src/pipeline/prompt.ts');
const { retrievePatterns } = await load('src/pipeline/retrieval.ts');
const { contract } = await load('src/pipeline/contract.ts');

const data = JSON.parse(readFileSync('backend/eval/tasks.json', 'utf-8')) as { datasets: Record<string, { columns: string[] }>; tasks: { split: string; request: string }[] };
const datasets = Object.keys(data.datasets).map(k => ({ name: k, columns: data.datasets[k].columns }));
const requests = data.tasks.filter(t => t.split === 'fresh').slice(0, n).map(t => t.request);

interface Call { request: string; wallMs: number; promptRead: number; promptMs: number; written: number; writeMs: number; loadMs: number }
async function call(request: string): Promise<Call> {
  const messages = buildMessages(request, retrievePatterns(request, contract.patterns), datasets);
  const t0 = Date.now();
  if (api === 'v1') {
    const res = await fetch(`${url}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, messages, stream: false, temperature: 0.1, max_tokens: 1200, response_format: { type: 'json_schema', json_schema: { name: 'workflow', schema: contract.schema } } }) });
    const j = await res.json() as { usage?: { prompt_tokens?: number; completion_tokens?: number } };
    return { request, wallMs: Date.now() - t0, promptRead: j.usage?.prompt_tokens ?? 0, promptMs: 0, written: j.usage?.completion_tokens ?? 0, writeMs: 0, loadMs: 0 };
  }
  // The same request agent-eval sends (see its ollama()).
  const res = await fetch(`${url}/api/chat`, { method: 'POST', body: JSON.stringify({ model, messages, stream: false, format: contract.schema, keep_alive: '10m', think: false, options: { temperature: 0.1, num_ctx: 2048 } }) });
  const j = await res.json() as { prompt_eval_count?: number; prompt_eval_duration?: number; eval_count?: number; eval_duration?: number; load_duration?: number };
  const ms = (ns?: number) => Math.round((ns ?? 0) / 1e6);
  return { request, wallMs: Date.now() - t0, promptRead: j.prompt_eval_count ?? 0, promptMs: ms(j.prompt_eval_duration), written: j.eval_count ?? 0, writeMs: ms(j.eval_duration), loadMs: ms(j.load_duration) };
}

const warm = await call('Show the data');
console.log(`warm-up: ${warm.wallMs} ms (load ${warm.loadMs} ms)`);
const calls: Call[] = [];
for (const r of requests) {
  const c = await call(r);
  calls.push(c);
  console.log(`${String(c.wallMs).padStart(6)} ms | read ${String(c.promptRead).padStart(4)} tok ${String(c.promptMs).padStart(6)} ms | wrote ${String(c.written).padStart(3)} tok ${String(c.writeMs).padStart(6)} ms | load ${c.loadMs} | ${r}`);
}
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
const summary = { name, model, api, root, n: calls.length, medianWallMs: med(calls.map(c => c.wallMs)), medianPromptRead: med(calls.map(c => c.promptRead)), medianPromptMs: med(calls.map(c => c.promptMs)), medianWritten: med(calls.map(c => c.written)), medianWriteMs: med(calls.map(c => c.writeMs)) };
console.log(JSON.stringify(summary));
writeFileSync(`backend/eval/runs/speed-${name}-${model.replace(/[^a-z0-9]+/gi, '-')}-${api}.json`, JSON.stringify({ summary, calls }, null, 1));
