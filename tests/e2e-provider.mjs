// Settings > AI model in a real browser: switch to Ollama, test the connection, then generate through it (no backend running needed).
// Needs: the frontend (npm run dev) and Ollama with the model below. Usage: node tests/e2e-provider.mjs [frontendUrl] [model]
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const base = (process.argv[2] ?? 'http://localhost:5173/FYP_Jean_Prototype').replace(/\/$/, '');
const model = process.argv[3] ?? 'qwen2.5:7b';
mkdirSync('tests/shots', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch());
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const sent = [];
page.on('request', r => { if (r.method() === 'POST') sent.push(r.url()); });
page.on('pageerror', e => console.log('page error:', e.message));

await page.goto(`${base}/settings?tab=model`, { waitUntil: "domcontentloaded" });
await page.getByRole('button', { name: 'Ollama', exact: true }).click();
await page.getByLabel('Ollama model').fill(model);
await page.getByRole('button', { name: 'Test' }).click();
await page.getByText('Connected', { exact: true }).waitFor({ timeout: 10000 });
await page.screenshot({ path: 'tests/shots/provider-ollama.png' });

// a model that is not installed is reported with the fix
await page.getByLabel('Ollama model').fill('not-a-real-model');
await page.getByRole('button', { name: 'Test' }).click();
await page.getByText('ollama pull not-a-real-model').first().waitFor({ timeout: 10000 });
await page.getByLabel('Ollama model').fill(model);

// the choice survives a reload, and the API-key form asks for what it needs
await page.reload();
assert.equal(await page.getByRole('button', { name: 'Ollama', exact: true }).getAttribute('aria-pressed'), 'true');
await page.getByRole('button', { name: 'API key', exact: true }).click();
assert.equal(await page.getByLabel('API key').getAttribute('type'), 'password');
await page.getByRole('button', { name: 'Test' }).click();
await page.getByText(/Enter your API key/).waitFor({ timeout: 5000 });   // the address and model come filled in; the key is what is missing
await page.screenshot({ path: 'tests/shots/provider-key.png' });

// generate through Ollama: the page must call Ollama directly and never the jwork service
await page.getByRole('button', { name: 'Ollama', exact: true }).click();
await page.goto(`${base}/generate`, { waitUntil: "domcontentloaded" });
// Generate stops before calling the AI when there is no data, so the sample data goes in first.
const primes = () => sent.filter(u => u.endsWith(':11434/api/chat')).length;
const loaded = primes();
for (let i = 0; i < 120 && primes() < loaded + 2; i++) await page.waitForTimeout(500);   // this page load's own two primes
const primesBefore = primes();
await page.getByRole('button', { name: 'Add sample data' }).first().click();
await page.getByText(/Added \d+ sample datasets?/).waitFor({ timeout: 15000 });
// New data changes the dataset list every prompt carries, so the prompt cache is primed again with it (useOllama.ts).
for (let i = 0; i < 60 && primes() === primesBefore; i++) await page.waitForTimeout(500);
assert.ok(primes() > primesBefore, 'primed the prompt cache again after the data changed');
await page.locator('#prompt').fill('From inventory, list the items with fewer than 5 in stock and their supplier');
await page.getByRole('button', { name: /build workflow/i }).click();
await page.waitForURL(/\/editor\//, { timeout: 240000 });
console.log('POSTs:', [...new Set(sent)]);
assert.ok(sent.some(u => u.includes('11434/v1/chat/completions')), 'called Ollama directly');
assert.ok(!sent.some(u => !u.includes(':11434/')), 'called nothing but Ollama (not the jwork service)');   // Ollama's own /api/generate is its warm-up
console.log('PASS');
await browser.close();
