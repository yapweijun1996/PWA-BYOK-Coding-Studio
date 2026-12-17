// Verifies that m3-eval.html compiles and renders with the network off, served only by the service worker.
// Usage: node scripts/m3-offline.mjs http://127.0.0.1:4179   (production build served by `vite preview`)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.argv[2] ?? 'http://127.0.0.1:4179';
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'm3-offline-'));
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let code = 0;
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {}
    await sleep(200);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waiters = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiters.has(d.id)) { waiters.get(d.id)(d); waiters.delete(d.id); } };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiters.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
  await send('Network.enable');
  await send('Page.navigate', { url: `${base}/agent-workspace.html` });
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    await sleep(500);
    ready = await evaluate("Boolean(navigator.serviceWorker?.controller)").catch(() => false);
  }
  console.log('service worker controls the workspace page:', ready);
  const cached = await evaluate("caches.keys().then(async (keys) => { const c = await caches.open(keys.find(k => k.startsWith('byok-studio-'))); return (await c.keys()).filter(r => r.url.includes('esbuild') && r.url.endsWith('.wasm')).length; })");
  console.log('esbuild wasm in the precache:', cached);
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await send('Page.navigate', { url: `${base}/m3-eval.html` });
  let title = '';
  for (let i = 0; i < 160; i++) {
    await sleep(500);
    title = (await evaluate('document.title')) ?? '';
    if (title.startsWith('M3 ') && title !== 'M3 running') break;
  }
  console.log('OFFLINE TITLE:', title, '| navigator.onLine =', await evaluate('navigator.onLine'));
  console.log(await evaluate("document.getElementById('result')?.textContent ?? ''"));
  if (!/^M3 DONE/.test(title)) code = 1;
  ws.close();
} catch (error) {
  console.error('m3-offline failed:', error.message);
  code = 2;
} finally {
  proc.kill();
  await sleep(300);
  process.exit(code);
}
