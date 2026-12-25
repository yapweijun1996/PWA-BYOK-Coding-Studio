// Opens a test page in headless Chrome, waits for a settled #result and title, prints both, and fails on
// timeouts, missing pages, uncaught page failures, or non-success titles. No dependencies (Node 22+ WebSocket).
// Usage: node scripts/headless-run.mjs <url> [timeoutMs]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from './chrome-path.mjs';

const url = process.argv[2];
const timeoutMs = Number(process.argv[3] || 60000);
if (!url || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  console.error('Usage: node scripts/headless-run.mjs <url> [timeoutMs]');
  process.exit(2);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'headless-'));
let chrome;
try {
  chrome = chromePath();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  rmSync(profile, { recursive: true, force: true });
  process.exit(2);
}
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const browserError = new Promise((resolve) => {
  proc.once('error', (error) => resolve(error));
  proc.once('exit', (code) => resolve(new Error(`Chrome exited with code ${code ?? 'unknown'}`)));
});
const sleepRace = (ms) => Promise.race([sleep(ms), browserError.then((error) => { throw error; })]);

async function getTarget() {
  for (let i = 0; i < 150; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((target) => target.type === 'page');
      if (page) return page;
    } catch {}
    await sleepRace(200);
  }
  throw new Error('Chrome did not start');
}

let exitCode = 0;
let ws;
try {
  const target = await getTarget();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await Promise.race([
    new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools WebSocket failed')); }),
    browserError.then((error) => { throw error; }),
  ]);
  let id = 0;
  const waiters = new Map();
  const logs = [];
  ws.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.id && waiters.has(data.id)) {
      waiters.get(data.id)(data);
      waiters.delete(data.id);
    }
    if (data.method === 'Runtime.consoleAPICalled') {
      logs.push(data.params.type + ': ' + data.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    }
    if (data.method === 'Runtime.exceptionThrown') {
      logs.push('EXCEPTION: ' + (data.params.exceptionDetails.exception?.description || data.params.exceptionDetails.text));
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

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url });

  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let title = '';
  let text = '';
  let hasResult = false;
  let timedOut = false;
  let settled = false;
  while (Date.now() < deadline) {
    await sleepRace(250);
    const snapshot = await send('Runtime.evaluate', {
      expression: `({ title: document.title, text: document.getElementById('result')?.textContent ?? '', hasResult: Boolean(document.getElementById('result')), href: location.href, ready: document.readyState })`,
      returnByValue: true,
    });
    const value = snapshot.result?.value ?? {};
    title = typeof value.title === 'string' ? value.title : '';
    text = typeof value.text === 'string' ? value.text : '';
    hasResult = Boolean(value.hasResult);
    if (/\b(FAIL|EXCEPTION|ERROR)\b/i.test(title)) {
      settled = true;
      break;
    }
    const waitingTitle = !title || /running|\.\.\./i.test(title) || title === 'S1 ';
    if (hasResult && text.trim() && !waitingTitle) {
      settled = true;
      break;
    }
    // A missing page or Vite fallback with no #result should fail quickly instead of waiting the whole timeout.
    if (!hasResult && value.ready === 'complete' && Date.now() - started > 4000) {
      settled = true;
      break;
    }
  }
  if (!settled) timedOut = true;

  console.log('TITLE:', title);
  console.log(text);
  if (logs.length) console.log('--- console:\n' + logs.slice(0, 20).join('\n'));
  const badTitle = /\b(FAIL|EXCEPTION|ERROR)\b|running|\.\.\./i.test(title) || title === 'S1 ' || !title;
  if (timedOut || badTitle || !hasResult || !text.trim()) exitCode = 1;
  if (timedOut) console.log(`TIMEOUT: no settled result within ${timeoutMs} ms`);
} catch (error) {
  console.error('headless-run failed:', error instanceof Error ? error.message : String(error));
  exitCode = 2;
} finally {
  try { ws?.close(); } catch {}
  proc.kill();
  // Chrome writes to its profile until it is gone, and a failed cleanup must not replace the result above.
  await Promise.race([browserError, sleep(3000)]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.error('Could not remove the temporary browser profile:', error instanceof Error ? error.message : String(error));
  }
  process.exit(exitCode);
}
