// End-to-end test of installed-app updates: real production builds that differ in version, served like GitHub Pages
// (sub-path, 10 minute HTTP cache) and driven in headless Chrome. No dependencies (Node 22+ WebSocket).
// Usage: node scripts/pwa-update-test.mjs
// PWA_SHOTS=<dir> also saves screenshots. PWA_LEGACY_DIR=<dist> uses a real old build for the migration case.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromePath } from './chrome-path.mjs';

const PORT = 4185;
const BASE = '/PWA-BYOK-Coding-Studio/';
const URL_APP = `http://127.0.0.1:${PORT}${BASE}agent-workspace.html`;
const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'pwa-update-'));
const shots = process.env.PWA_SHOTS;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const V1 = { version: '1.0.0', build: 'aaaaaaa' };
const V2 = { version: '1.0.1', build: 'bbbbbbb' };
const V3 = { version: '1.0.2', build: 'ccccccc' };
const label = (info) => `${info.version} (${info.build})`;

function buildApp(info) {
  const dir = join(scratch, info.version);
  const done = spawnSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', dir, '--emptyOutDir'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PWA_TEST_VERSION: info.version, GITHUB_SHA: info.build },
  });
  if (done.status !== 0) throw new Error(`build ${info.version} failed:\n${done.stdout}\n${done.stderr}`);
  return dir;
}

// The site as the first service worker published it: network-first pages and skipWaiting.
function legacySite(from) {
  if (process.env.PWA_LEGACY_DIR) return process.env.PWA_LEGACY_DIR;
  const dir = join(scratch, 'legacy');
  cpSync(from, dir, { recursive: true });
  rmSync(join(dir, 'sw.js'));
  writeFileSync(join(dir, 'agent-workspace.html'), '<!doctype html><title>old</title><p id="status">Ready</p>'
    + "<script>navigator.serviceWorker.register('./sw.js')</script>");
  const walk = (d) => readdirSync(d).flatMap((f) => statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]);
  const files = walk(dir).map((p) => './' + relative(dir, p).replaceAll(sep, '/')).filter((f) => !/esbuild-.*\.wasm$/.test(f));
  writeFileSync(join(dir, 'sw.js'), readFileSync(join(root, 'scripts/fixtures/sw-legacy.js'), 'utf8')
    .replace('__VERSION__', 'legacy0000').replace('__PRECACHE__', JSON.stringify(['./', ...files])));
  return dir;
}

const site = { dir: '', broken: null, down: false };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = createServer((request, response) => {
  if (site.down) return request.socket.destroy();
  const path = new URL(request.url, 'http://x').pathname;
  let name = path.startsWith(BASE) ? decodeURIComponent(path.slice(BASE.length)) || 'index.html' : null;
  const file = name && join(site.dir, name);
  if (!file || name.includes('..') || (site.broken && name.includes(site.broken)) || !existsSync(file)) {
    response.writeHead(404).end('not found');
    return;
  }
  response.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'max-age=600' });
  response.end(readFileSync(file));
});

let chrome;
let ws;
let nextId = 0;
const waiters = new Map();
const navigations = new Map(); // session -> top frame navigation count
const exceptions = [];
function send(method, params = {}, sessionId) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`Chrome did not respond to ${method}`)); }, 60_000);
    waiters.set(id, (reply) => {
      clearTimeout(timer);
      if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
      else resolve(reply.result);
    });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

async function startChrome() {
  const port = 9300 + Math.floor(Math.random() * 500);
  chrome = spawn(chromePath(), ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${join(scratch, 'profile')}`, 'about:blank'], { stdio: 'ignore' });
  let version;
  for (let i = 0; i < 300 && !version; i++) {
    await sleep(200);
    version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => undefined);
  }
  if (!version) throw new Error('Chrome did not start');
  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools WebSocket failed')); });
  ws.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.id) { waiters.get(data.id)?.(data); waiters.delete(data.id); }
    if (data.method === 'Page.frameNavigated' && !data.params.frame.parentId) navigations.set(data.sessionId, (navigations.get(data.sessionId) ?? 0) + 1);
    if (data.method === 'Runtime.exceptionThrown') exceptions.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text);
  };
}

const newProfile = async () => (await send('Target.createBrowserContext')).browserContextId;

async function open(context, { width = 1280, height = 720, mobile = false, url = URL_APP } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId: context });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, sessionId);
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true }, sessionId);
  const tab = { targetId, sessionId };
  await go(tab, url);
  return tab;
}
const close = (tab) => send('Target.closeTarget', { targetId: tab.targetId });
const go = (tab, url) => send('Page.navigate', { url }, tab.sessionId);

async function evaluate(tab, expression) {
  const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, tab.sessionId);
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  return reply.result.value;
}
async function waitFor(name, tab, expression, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { if (await evaluate(tab, expression)) return; } catch (error) { last = error; }
    await sleep(200);
  }
  const page = await evaluate(tab, "document.body?.innerText.slice(0, 600)").catch(() => '');
  throw new Error(`Timed out waiting for ${name}${last ? `: ${last.message}` : ''}\n${page}`);
}

const q = (selector) => `document.querySelector('${selector}')`;
const click = (tab, selector) => evaluate(tab, `${q(selector)}.click()`);
const text = (tab, selector) => evaluate(tab, `${q(selector)}?.textContent ?? ''`);
const visible = (tab, selector) => evaluate(tab, `Boolean(${q(selector)} && !${q(selector)}.hidden)`);
const ready = (tab) => waitFor('workspace ready', tab, `${q('#status')}?.textContent === 'Ready'`);
const pageVersion = (tab) => text(tab, '#app-version');
const studioCaches = (tab) => evaluate(tab, "caches.keys().then((keys) => keys.filter((k) => k.startsWith('byok-studio-')))");
const controlled = (tab) => waitFor('service worker control', tab, 'Boolean(navigator.serviceWorker.controller)');
const activeInfo = (tab) => evaluate(tab, `navigator.serviceWorker.getRegistration().then((r) => new Promise((resolve) => {
  const channel = new MessageChannel();
  channel.port1.onmessage = (e) => resolve(e.data);
  setTimeout(() => resolve(null), 3000);
  r.active.postMessage({ type: 'info' }, [channel.port2]);
}))`);
const ownScript = (tab) => evaluate(tab, `document.querySelector('script[type=module][src]').src`);
const fetchStatus = (tab, url) => evaluate(tab, `fetch(${JSON.stringify(url)}).then((r) => r.status, () => 0)`);

async function install(context, info, options) {
  const tab = await open(context, options);
  await ready(tab);
  await controlled(tab);
  assert.equal(await pageVersion(tab), `Version ${label(info)}`);
  return tab;
}
async function checkFor(tab, expected) {
  await click(tab, '#check-updates');
  try {
    await waitFor(`check result "${expected}"`, tab, `${q('#update-status')}.textContent === ${JSON.stringify(expected)}`, 150_000);
  } catch (error) {
    throw new Error(`${error.message}\nshown: ${await text(tab, '#update-status')}`);
  }
}
async function reload(tab) {
  await evaluate(tab, 'window.beforeReload = true');
  await send('Page.reload', {}, tab.sessionId);
  await waitFor('reloaded', tab, "!window.beforeReload && document.readyState === 'complete'");
}
async function screenshot(tab, name) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  const { data } = await send('Page.captureScreenshot', { format: 'png' }, tab.sessionId);
  writeFileSync(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
}
async function layout(tab, name, mobile) {
  await screenshot(tab, `${name}-header`);
  if (mobile) {
    const report = await evaluate(tab, `(() => {
      const shown = (e) => e.getClientRects().length > 0;
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        outside: [...document.querySelectorAll('.studio-bar *')].filter((e) => shown(e) && !e.classList.contains('sr-only') && e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.id || e.className),
        small: [...document.querySelectorAll('button, select, input:not([type=checkbox]):not([type=radio])')].filter((e) => shown(e) && e.getBoundingClientRect().height < 43.5).map((e) => e.id || e.textContent),
      };
    })()`);
    assert.deepEqual(report, { overflow: 0, outside: [], small: [] }, 'mobile layout');
  }
  await click(tab, '#open-settings');
  await evaluate(tab, `${q('#settings-dialog .settings-about')}.scrollIntoView({ block: 'end' })`);
  await screenshot(tab, `${name}-about`);
  await evaluate(tab, `${q('#settings-dialog')}.close()`);
}

async function updateFlow(v1, v2) {
  site.dir = v1;
  const context = await newProfile();
  const tab = await install(context, V1);
  site.down = true;
  await reload(tab);
  await ready(tab);
  const stray = await open(context, { url: `http://127.0.0.1:${PORT}${BASE}missing.html` });
  await waitFor('offline page', stray, "document.body.innerText.includes('You are offline')");
  await close(stray);
  await send('Network.enable', {}, tab.sessionId);
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, tab.sessionId);
  await checkFor(tab, 'You are offline. Connect to check for updates.');
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, tab.sessionId);
  await checkFor(tab, 'Could not check for updates. Try again later.'); // server still down
  site.down = false;
  await checkFor(tab, 'You have the latest version.');
  assert.equal(await visible(tab, '#update-app'), false);
  console.log('PASS first install, offline reload, offline page, and check results: offline, failed, up to date');

  const oldScript = await ownScript(tab);
  site.dir = v2;
  await checkFor(tab, 'A new version is ready.');
  assert.equal(await visible(tab, '#update-app'), true);
  assert.equal(await pageVersion(tab), `Version ${label(V1)}`);
  assert.equal(await text(tab, '#update-versions'), `Current version: ${label(V1)}. New version: ${label(V2)}.`);
  assert.deepEqual(await activeInfo(tab), V1);
  await reload(tab);
  await ready(tab);
  await waitFor('update still offered', tab, `!${q('#update-app')}.hidden`);
  assert.equal(await pageVersion(tab), `Version ${label(V1)}`);
  console.log('PASS new version detected and not applied; a plain reload stays on the old version');

  await click(tab, '#unlock-file');
  const count = navigations.get(tab.sessionId);
  await click(tab, '#update-app');
  await waitFor('draft explanation', tab, `${q('#update-note')}.textContent.startsWith('Save or cancel your file draft')`);
  await screenshot(tab, 'desktop-blocked');
  await sleep(1000);
  assert.equal(navigations.get(tab.sessionId), count);
  assert.deepEqual(await activeInfo(tab), V1);
  await click(tab, '#cancel-file-edit');
  console.log('PASS an unsaved draft blocks the update with an explanation');

  const second = await open(context);
  await ready(second);
  await waitFor('second tab offers the update', second, `!${q('#update-app')}.hidden`);
  await evaluate(second, 'window.marker = true');
  await layout(tab, 'desktop', false);
  const before = navigations.get(tab.sessionId);
  await click(tab, '#update-app');
  await waitFor('updated page', tab, `${q('#app-version')}?.textContent === 'Version ${label(V2)}'`);
  await ready(tab);
  await sleep(3000);
  assert.equal(navigations.get(tab.sessionId), before + 1, 'reloaded exactly once');
  assert.equal(await visible(tab, '#update-app'), false);
  assert.equal((await studioCaches(tab)).length, 2, 'previous version kept');
  await waitFor('second tab notice', second, `${q('#update-note')}.textContent.startsWith('The update is applied')`);
  assert.equal(await evaluate(second, 'window.marker === true'), true, 'second tab not reloaded');
  assert.equal(await text(second, '#update-app'), 'Reload');
  assert.equal(await pageVersion(second), `Version ${label(V1)}`);
  assert.notEqual(await ownScript(tab), oldScript);
  assert.equal(await fetchStatus(second, oldScript), 200, 'old tab can still load old files');
  await screenshot(second, 'desktop-other-tab');
  await click(second, '#update-app');
  await waitFor('second tab reloaded on request', second, `${q('#app-version')}?.textContent === 'Version ${label(V2)}'`);
  console.log('PASS Update reloads once; the other tab is not reloaded, keeps its old files and offers a reload');
  return { context, tab };
}

async function brokenUpdate({ tab }, v3) {
  const caches = await studioCaches(tab);
  site.dir = v3;
  site.broken = 'studio_core_bg';
  await checkFor(tab, 'Could not check for updates. Try again later.');
  assert.equal(await visible(tab, '#update-app'), false);
  assert.deepEqual(await studioCaches(tab), caches, 'no half-filled cache');
  site.down = true;
  await reload(tab);
  await ready(tab);
  assert.equal(await pageVersion(tab), `Version ${label(V2)}`);
  site.down = false;
  site.broken = null;
  console.log('PASS a failed precache file fails the install and the old version keeps working offline');
}

async function supersededFlow(v1, v2, v3) {
  site.dir = v1;
  const context = await newProfile();
  const tab = await install(context, V1, { width: 390, height: 844, mobile: true });
  const oldScript = await ownScript(tab);
  site.dir = v2;
  await checkFor(tab, 'A new version is ready.');
  site.dir = v3;
  await click(tab, '#check-updates');
  await waitFor('newest version waiting', tab, `${q('#update-versions')}.textContent.includes(${JSON.stringify(label(V3))})`, 150_000);
  await layout(tab, 'mobile', true);
  await click(tab, '#unlock-file').catch(() => {});
  await evaluate(tab, `document.querySelector('[data-panel=agent]').click()`);
  await evaluate(tab, `(() => { const p = ${q('#agent-prompt')}; p.value = 'not sent yet'; p.dispatchEvent(new Event('input')); })()`);
  await click(tab, '#update-app');
  await waitFor('blocked explanation', tab, `!${q('#update-note')}.classList.contains('sr-only')`);
  await screenshot(tab, 'mobile-blocked');
  await evaluate(tab, `(() => { ${q('#cancel-file-edit')}.click(); const p = ${q('#agent-prompt')}; p.value = ''; p.dispatchEvent(new Event('input')); })()`);
  await click(tab, '#update-app');
  await waitFor('updated to newest', tab, `${q('#app-version')}?.textContent === 'Version ${label(V3)}'`);
  await ready(tab);
  assert.equal((await studioCaches(tab)).length, 2, 'only the running and the previously activated cache');
  assert.equal(await fetchStatus(tab, oldScript), 200, 'files of the last activated version are kept, not the skipped one');
  console.log('PASS a superseded waiting version: newest applied, last activated cache kept, mobile layout');

  // With no tab left the browser activates a waiting worker by itself; the reopened app must still be consistent.
  site.dir = v2;
  await checkFor(tab, 'A new version is ready.');
  await close(tab);
  await sleep(3000);
  const again = await open(context);
  await ready(again);
  await sleep(2000);
  const page = await pageVersion(again);
  const worker = await activeInfo(again);
  console.log(`INFO after closing every tab the app reopens with page "${page}" and worker ${label(worker)}`);
}

async function migration(legacy, v2) {
  site.dir = legacy;
  const context = await newProfile();
  const tab = await open(context);
  await waitFor('old app ready', tab, `${q('#status')}?.textContent === 'Ready'`);
  await controlled(tab);
  assert.equal(await activeInfo(tab), null, 'the old worker does not answer');
  site.dir = v2;
  await reload(tab);
  await ready(tab);
  assert.equal(await pageVersion(tab), `Version ${label(V2)}`, 'old worker serves new pages from the network');
  const count = navigations.get(tab.sessionId);
  await waitFor('new worker active', tab, `navigator.serviceWorker.getRegistration().then((r) => !r.waiting && !r.installing && r.active.state === 'activated')
    && caches.keys().then((keys) => keys.includes('byok-meta'))`);
  await sleep(2000);
  assert.deepEqual(await activeInfo(tab), V2);
  assert.equal(navigations.get(tab.sessionId), count, 'no reload');
  assert.equal(await visible(tab, '#update-app'), false, 'no prompt');
  site.down = true;
  await reload(tab);
  await ready(tab);
  assert.equal(await pageVersion(tab), `Version ${label(V2)}`);
  site.down = false;
  console.log(`PASS migration from the old worker (${process.env.PWA_LEGACY_DIR ? 'real old build' : 'fixture'}): new build reached, activated silently, works offline`);
}

let failed = false;
try {
  console.log('building three versions…');
  const [v1, v2, v3] = [V1, V2, V3].map(buildApp);
  await new Promise((resolve, reject) => server.once('error', reject).listen(PORT, '127.0.0.1', resolve));
  await startChrome();
  const only = process.argv[2];
  if (!only || only === 'update') await brokenUpdate(await updateFlow(v1, v2), v3);
  if (!only || only === 'superseded') await supersededFlow(v1, v2, v3);
  if (!only || only === 'migration') await migration(legacySite(v1), v2);
  assert.deepEqual(exceptions, [], 'no uncaught page exceptions');
  console.log('PWA update test passed');
} catch (error) {
  failed = true;
  console.error(error);
  if (exceptions.length) console.error(exceptions.slice(0, 5));
} finally {
  try { ws?.close(); } catch {}
  if (chrome) {
    const gone = new Promise((resolve) => chrome.once('exit', resolve));
    chrome.kill();
    await Promise.race([gone, sleep(5000)]);
  }
  server.closeAllConnections();
  server.close();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
