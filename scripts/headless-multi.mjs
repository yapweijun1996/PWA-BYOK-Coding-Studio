// Opens several pages at once in ONE headless Chrome (same profile, so they share OPFS and Web Locks like real tabs),
// waits for each page title to stop containing "running", prints title + #result for each.
// Usage: node scripts/headless-multi.mjs <timeoutMs> <urlA> <urlB> ... [--then <url> <url> ...]
// URLs after --then run one at a time, after the concurrent group finished.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const timeoutMs = Number(args.shift());
const thenAt = args.indexOf('--then');
const concurrent = thenAt === -1 ? args : args.slice(0, thenAt);
const sequential = thenAt === -1 ? [] : args.slice(thenAt + 1);
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'multi-'))}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws, id = 0;
const waiters = new Map();
async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      ws = new WebSocket(v.webSocketDebuggerUrl);
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
      ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiters.has(d.id)) { waiters.get(d.id)(d); waiters.delete(d.id); } };
      return;
    } catch { await sleep(200); }
  }
  throw new Error('Chrome did not start');
}
const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; waiters.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
const evalIn = async (sessionId, expression) => (await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result?.result?.value;

async function open(url) {
  const { result } = await send('Target.createTarget', { url });
  const { result: att } = await send('Target.attachToTarget', { targetId: result.targetId, flatten: true });
  return { url, sessionId: att.sessionId, targetId: result.targetId };
}
async function settle(tab) {
  const t0 = Date.now(); let title = '';
  while (Date.now() - t0 < timeoutMs) {
    await sleep(300);
    title = (await evalIn(tab.sessionId, 'document.title')) ?? '';
    if (title && !/running/i.test(title)) break;
  }
  const text = (await evalIn(tab.sessionId, "document.getElementById('result')?.textContent ?? ''")) ?? '';
  return { url: tab.url, title, text };
}

let code = 0;
try {
  await connect();
  const tabs = await Promise.all(concurrent.map(open));
  const results = await Promise.all(tabs.map(settle));
  for (const t of sequential) { const tab = await open(t); results.push(await settle(tab)); }
  for (const r of results) {
    console.log(`=== ${r.url}\nTITLE: ${r.title}\n${r.text}`);
    if (/running|EXCEPTION|FAIL/i.test(r.title)) code = 1;
  }
} catch (e) { console.error('headless-multi failed:', e.message); code = 2; }
finally { proc.kill(); await sleep(300); process.exit(code); }
