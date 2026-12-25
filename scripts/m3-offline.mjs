// Verifies that m3-eval.html compiles and renders with the network off, served only by the service worker.
// Usage: npm run build:test && npm run preview (port 4179), then:
//   node scripts/m3-offline.mjs http://127.0.0.1:4179
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from './chrome-path.mjs';

const base = (process.argv[2] ?? 'http://127.0.0.1:4179').replace(/\/$/, '');
let chrome;
try {
  chrome = chromePath();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'm3-offline-'));
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let code = 0;
let ws;
try {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    try {
      target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((item) => item.type === 'page');
    } catch {}
    await sleep(200);
  }
  if (!target) throw new Error('Chrome did not start');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools WebSocket failed')); });
  let id = 0;
  const waiters = new Map();
  ws.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.id && waiters.has(data.id)) {
      waiters.get(data.id)(data);
      waiters.delete(data.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => {
      waiters.delete(current);
      reject(new Error(`Chrome did not respond to ${method}`));
    }, 10_000);
    waiters.set(current, (reply) => {
      clearTimeout(timer);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    ws.send(JSON.stringify({ id: current, method, params }));
  });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
  await send('Network.enable');
  await send('Page.navigate', { url: `${base}/agent-workspace.html` });
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    await sleep(300);
    ready = await evaluate("Boolean(navigator.serviceWorker?.controller)").catch(() => false);
  }
  console.log('service worker controls the workspace page:', ready);
  if (!ready) throw new Error('Service worker did not control the workspace page');
  const cached = await evaluate("caches.keys().then(async (keys) => { const c = await caches.open(keys.find(k => k.startsWith('byok-studio-'))); return (await c.keys()).filter(r => r.url.includes('esbuild') && r.url.endsWith('.wasm')).length; })");
  console.log('esbuild wasm in the precache:', cached);
  if (cached !== 0) throw new Error('esbuild wasm should not be precached');
  const waitM3 = async () => {
    for (let i = 0; i < 200; i++) {
      await sleep(250);
      const snapshot = await evaluate("({ title: document.title, text: document.getElementById('result')?.textContent ?? '' })");
      if (/^M3 (DONE|FAIL)/.test(snapshot?.title ?? '')) return snapshot;
    }
    return { title: '', text: '' };
  };
  // First use online compiles once and fetches the lazy wasm through the service worker.
  await send('Page.navigate', { url: `${base}/m3-eval.html` });
  const online = await waitM3();
  if (!/^M3 DONE/.test(online.title)) throw new Error(`online M3 compile failed: ${online.title}`);
  const cachedOnUse = await evaluate("caches.keys().then(async (keys) => { const c = await caches.open(keys.find(k => k.startsWith('byok-studio-'))); return (await c.keys()).filter(r => r.url.includes('esbuild') && r.url.endsWith('.wasm')).length; })");
  console.log('esbuild wasm cached on first use:', cachedOnUse);
  if (!cachedOnUse) throw new Error('esbuild wasm was not cached on first use');
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await send('Page.navigate', { url: `${base}/m3-eval.html` });
  const offline = await waitM3();
  const title = offline.title;
  const text = offline.text;
  const settled = /^M3 (DONE|FAIL)/.test(title);
  console.log('OFFLINE TITLE:', title, '| navigator.onLine =', await evaluate('navigator.onLine'));
  console.log(text);
  if (!settled || !/^M3 DONE/.test(title) || !text.trim()) code = 1;
} catch (error) {
  console.error('m3-offline failed:', error instanceof Error ? error.message : String(error));
  code = 2;
} finally {
  try { ws?.close(); } catch {}
  proc.kill();
  await sleep(300);
  // Chrome may still be writing to its profile, and a failed cleanup must not replace the result above.
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.error('Could not remove the temporary browser profile:', error instanceof Error ? error.message : String(error));
  }
  process.exit(code);
}
