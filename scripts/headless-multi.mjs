// Opens several pages at once in ONE headless Chrome (same profile, so they share OPFS and Web Locks like real tabs),
// waits for each page title to settle, prints title + #result for each, and fails on timeouts or missing pages.
// Usage: node scripts/headless-multi.mjs <timeoutMs> <urlA> <urlB> ... [--then <url> <url> ...]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from './chrome-path.mjs';

const args = process.argv.slice(2);
const timeoutMs = Number(args.shift());
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || args.length === 0) {
  console.error('Usage: node scripts/headless-multi.mjs <timeoutMs> <urlA> <urlB> ... [--then <url> ...]');
  process.exit(2);
}
const thenAt = args.indexOf('--then');
const concurrent = thenAt === -1 ? args : args.slice(0, thenAt);
const sequential = thenAt === -1 ? [] : args.slice(thenAt + 1);
let chrome;
try {
  chrome = chromePath();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'multi-'));
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ws;
let id = 0;
const waiters = new Map();
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      ws = new WebSocket(version.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools WebSocket failed')); });
      ws.onmessage = (message) => {
        const data = JSON.parse(message.data);
        if (data.id && waiters.has(data.id)) {
          waiters.get(data.id)(data);
          waiters.delete(data.id);
        }
      };
      return;
    } catch {
      await sleep(200);
    }
  }
  throw new Error('Chrome did not start');
}
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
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
  ws.send(JSON.stringify({ id: current, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const evalIn = async (sessionId, expression) => (await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result?.value;

async function open(url) {
  const created = await send('Target.createTarget', { url });
  const attached = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
  return { url, sessionId: attached.sessionId, targetId: created.targetId };
}
async function settle(tab) {
  const started = Date.now();
  let title = '';
  let text = '';
  let hasResult = false;
  let settled = false;
  while (Date.now() - started < timeoutMs) {
    await sleep(250);
    const snapshot = await evalIn(tab.sessionId, `({ title: document.title, text: document.getElementById('result')?.textContent ?? '', hasResult: Boolean(document.getElementById('result')), ready: document.readyState })`);
    title = snapshot?.title ?? '';
    text = snapshot?.text ?? '';
    hasResult = Boolean(snapshot?.hasResult);
    if (/\b(FAIL|EXCEPTION|ERROR)\b/i.test(title)) { settled = true; break; }
    const waitingTitle = !title || /running|\.\.\./i.test(title) || title === 'S1 ';
    if (hasResult && text.trim() && !waitingTitle) { settled = true; break; }
    if (!hasResult && snapshot?.ready === 'complete' && Date.now() - started > 4000) { settled = true; break; }
  }
  return { url: tab.url, title, text, settled, hasResult };
}

let code = 0;
try {
  await connect();
  const tabs = await Promise.all(concurrent.map(open));
  const results = await Promise.all(tabs.map(settle));
  for (const url of sequential) {
    const tab = await open(url);
    results.push(await settle(tab));
  }
  for (const result of results) {
    console.log(`=== ${result.url}\nTITLE: ${result.title}\n${result.text}`);
    if (!result.settled || !result.hasResult || !result.text.trim()
      || /\b(FAIL|EXCEPTION|ERROR)\b|running|\.\.\./i.test(result.title)) code = 1;
  }
} catch (error) {
  console.error('headless-multi failed:', error instanceof Error ? error.message : String(error));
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
