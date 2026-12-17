// Opens a page in headless Chrome, waits until document.title no longer ends in "running"/is not "...",
// then prints document.title and the text of #result. Usage:
//   node scripts/headless-run.mjs <url> [timeoutMs]
// Needs Chrome at the default Windows path or CHROME_PATH. No dependencies (Node 22+ WebSocket).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2];
const timeoutMs = Number(process.argv[3] || 60000);
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'headless-'));
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getTarget() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error('Chrome did not start');
}

let exitCode = 0;
try {
  const target = await getTarget();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waiters = new Map(); const logs = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && waiters.has(d.id)) { waiters.get(d.id)(d); waiters.delete(d.id); }
    if (d.method === 'Runtime.consoleAPICalled') logs.push(d.params.type + ': ' + d.params.args.map((a) => a.value ?? a.description).join(' '));
    if (d.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION: ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiters.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  await send('Page.navigate', { url });
  const t0 = Date.now(); let title = '';
  while (Date.now() - t0 < timeoutMs) {
    await sleep(500);
    const r = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    title = r.result?.result?.value ?? '';
    if (title && !/running|^$/i.test(title) && !/^S1 $/.test(title) && !title.includes('...')) { if (!title.endsWith('running')) break; }
  }
  const res = await send('Runtime.evaluate', { expression: "document.getElementById('result')?.textContent ?? ''", returnByValue: true });
  console.log('TITLE:', title);
  console.log(res.result?.result?.value ?? '');
  if (logs.length) console.log('--- console:\n' + logs.slice(0, 15).join('\n'));
  if (/running|EXCEPTION|ERROR|FAIL/.test(title)) exitCode = 1;
  ws.close();
} catch (e) {
  console.error('headless-run failed:', e.message); exitCode = 2;
} finally {
  proc.kill();
  await sleep(300);
  process.exit(exitCode);
}
