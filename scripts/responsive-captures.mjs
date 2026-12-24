// Opt-in local viewport captures for M7. Opens a disposable headless Chrome profile, renders the preview sample at
// 390/768/1440 CSS px, writes PNGs plus a manifest recording renderer, viewport, entry, revision and pixel hash.
// Usage: node scripts/responsive-captures.mjs [agent-workspace-url] [output-dir]
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromePath } from './chrome-path.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:4178/agent-workspace.html';
const outDir = resolve(process.argv[3] ?? 'responsive-captures');
let chrome;
try {
  chrome = chromePath();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const port = 9300 + Math.floor(Math.random() * 500);
const profile = await mkdtemp(join(tmpdir(), 'byok-captures-'));
await mkdir(outDir, { recursive: true });
const browser = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const pending = new Map();
  ws.onmessage = (message) => {
    const reply = JSON.parse(message.data);
    const waiter = pending.get(reply.id);
    if (!waiter) return;
    pending.delete(reply.id);
    if (reply.error) waiter.reject(new Error(reply.error.message));
    else waiter.resolve(reply.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => {
      pending.delete(current);
      reject(new Error(`Chrome did not respond to ${method}`));
    }, 10_000);
    pending.set(current, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    ws.send(JSON.stringify({ id: current, method, params }));
  });
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result?.value;
  };
  async function waitFor(description, check, attempts = 200) {
    for (let i = 0; i < attempts; i++) {
      const value = await check();
      if (value) return value;
      await sleep(100);
    }
    throw new Error(`Timed out waiting for ${description}`);
  }
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1100, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await waitFor('workspace ready', () => evaluate("['Ready', 'Add an API key to start'].includes(document.querySelector('#status')?.textContent)"));
  await evaluate("document.querySelector('#open-preview').click()");
  await evaluate("document.querySelector('#open-preview-sample').click()");
  await waitFor('sample preview rendered', () => evaluate("document.querySelector('#preview-summary')?.textContent.startsWith('Saved r1') && Boolean(document.querySelector('#preview-stage iframe'))"));
  let previous = {};
  try {
    previous = JSON.parse(await readFile(join(outDir, 'captures.json'), 'utf8')).captures ?? {};
  } catch {}
  const captures = {};
  const widths = [390, 768, 1440];
  for (const viewport of widths) {
    await evaluate(`(() => { const el = document.querySelector('#preview-width'); el.value = '${viewport}'; el.dispatchEvent(new Event('change')); })()`);
    await waitFor(`${viewport}px preview width`, () => evaluate(`document.querySelector('#preview-summary')?.textContent.includes('${viewport} px')`));
    const meta = await evaluate(`(() => {
      const frame = document.querySelector('#preview-stage iframe');
      const rect = frame.getBoundingClientRect();
      return {
        x: rect.left + scrollX, y: rect.top + scrollY, width: rect.width, height: rect.height,
        entry: document.querySelector('#preview-entry').value,
        revision: Number(document.querySelector('#preview-summary').textContent.match(/Saved r(\\d+)/)?.[1] ?? 0),
        renderer: document.querySelector('#preview-mode-text').textContent,
        scripts: document.querySelector('#preview-scripts').checked,
      };
    })()`);
    if (meta.width < 1 || meta.height < 1) throw new Error(`Preview frame has no size at ${viewport}px`);
    const shot = await send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true,
      clip: { x: meta.x, y: meta.y, width: meta.width, height: meta.height, scale: 1 },
    });
    const png = Buffer.from(shot.data, 'base64');
    const file = `sample-${meta.entry.replace(/[^a-z0-9.-]+/gi, '-')}-r${meta.revision}-${viewport}.png`;
    await writeFile(join(outDir, file), png);
    const hash = createHash('sha256').update(png).digest('hex');
    const key = `${meta.entry}:${meta.renderer}:${viewport}`;
    captures[key] = {
      entry: meta.entry, revision: meta.revision, renderer: meta.renderer, scripts: meta.scripts, viewport,
      file, sha256: hash, changed: Boolean(previous[key]?.sha256 && previous[key].sha256 !== hash),
    };
    console.log(`captured ${file} (${png.length} bytes)`);
  }
  const record = {
    recordedAt: new Date().toISOString(),
    browser: (await send('Browser.getVersion')).product,
    url,
    note: 'Viewport checks at local widths; real-device verification is separate. Captures contain only the local sample.',
    captures,
  };
  await writeFile(join(outDir, 'captures.json'), JSON.stringify(record, null, 2));
  console.log(`wrote ${join(outDir, 'captures.json')}`);
} catch (error) {
  console.error('responsive-captures failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch {}
  browser.kill();
  await sleep(300);
  await rm(profile, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
