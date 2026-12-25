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

const workerRequests = []; // when sw.js was asked for, to explain a failed check
const site = { dir: '', broken: null, down: false };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = createServer((request, response) => {
  if (request.url.endsWith('/sw.js')) workerRequests.push(`${new Date().toISOString().slice(17, 23)} ${site.down ? 'down' : 'up'}`);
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
const warnings = [];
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
    if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'warning') warnings.push(data.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    if (data.method === 'Runtime.exceptionThrown') exceptions.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text);
  };
}

const profiles = [];
const newProfile = async () => {
  const { browserContextId } = await send('Target.createBrowserContext');
  profiles.push(browserContextId);
  return browserContextId;
};

async function open(context, { width = 1280, height = 720, mobile = false, url = URL_APP } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId: context });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  // Lets the test move the page clock forward instead of waiting out the idle period.
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__skew = 0; const realNow = Date.now.bind(Date); Date.now = () => realNow() + window.__skew;',
  }, sessionId);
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
// Without a key the open workspace asks for one instead of showing Ready.
const ready = (tab) => waitFor('workspace ready', tab, `['ready', 'needs-key'].includes(${q('#status')}?.dataset.state)`);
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
  await waitFor('check to finish', tab, `!${q('#check-updates')}.disabled`, 150_000);
  assert.equal(await text(tab, '#update-status'), expected,
    `sw.js requests: ${workerRequests.slice(-6).join(', ')}; warnings: ${warnings.slice(-2).join(' | ')}`);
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
// Controls under 44 px, and content wider than its pane or dialog (the body hides page overflow, so measure the containers).
const mobileReport = (tab, container) => evaluate(tab, `(() => {
  const shown = (e) => e.getClientRects().length > 0;
  const boxes = [...document.querySelectorAll(${JSON.stringify(container)})].filter(shown);
  return {
    boxes: boxes.length > 0,
    page: document.documentElement.scrollWidth - innerWidth,
    wide: boxes.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.id || e.className),
    outside: [...document.querySelectorAll('.studio-bar *')].filter((e) => shown(e) && !e.classList.contains('sr-only') && e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.id || e.className),
    small: [...document.querySelectorAll('button, select, input:not([type=checkbox]):not([type=radio])')].filter((e) => shown(e) && e.getBoundingClientRect().height < 43.5).map((e) => e.id || e.textContent),
  };
})()`);
const fits = { boxes: true, page: 0, wide: [], outside: [], small: [] };

async function layout(tab, name, mobile) {
  await screenshot(tab, `${name}-header`);
  if (mobile) {
    for (const panel of ['files', 'preview', 'agent', 'editor']) {
      await click(tab, `.panel-links button[data-panel="${panel}"]`);
      await sleep(500);
      assert.deepEqual(await mobileReport(tab, `#${panel}-pane`), fits, `mobile ${panel} panel`);
    }
  }
  await click(tab, '#open-settings');
  if (mobile) assert.deepEqual(await mobileReport(tab, '#settings-dialog, #settings-dialog .dialog-body'), fits, 'mobile settings');
  await evaluate(tab, `${q('#settings-dialog .settings-about')}.scrollIntoView({ block: 'end' })`);
  await screenshot(tab, `${name}-about`);
  await click(tab, '#settings-dialog form button');
}

const setPrompt = (tab, value) => evaluate(tab, `(() => { const p = ${q('#agent-prompt')}; p.value = ${JSON.stringify(value)}; p.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const pressKey = async (tab) => {
  const key = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 };
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, tab.sessionId);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, tab.sessionId);
};
const passTime = (tab) => evaluate(tab, 'window.__skew += 61_000');
const waitForVersion = (tab, info) => waitFor(`version ${info.version}`, tab, `${q('#app-version')}?.textContent === 'Version ${label(info)}'`);
/** Publishes a build and checks for it from the page without counting as user input. */
async function publish(tab, dir) {
  site.dir = dir;
  await click(tab, '#check-updates');
  await waitFor('update offered', tab, `!${q('#update-app')}.hidden`, 150_000);
}
/** The update must not happen for a few seconds (several idle ticks). */
async function stays(tab, info, why) {
  const count = navigations.get(tab.sessionId);
  await sleep(4000);
  assert.equal(navigations.get(tab.sessionId), count, `no reload: ${why}`);
  assert.deepEqual(await activeInfo(tab), info, `not activated: ${why}`);
}

async function idleFlow(v1, v2) {
  site.dir = v1;
  const context = await newProfile();
  const tab = await install(context, V1);
  await evaluate(tab, "sessionStorage.setItem('byok-update-resume', '{')");
  await reload(tab);
  await ready(tab); // a corrupt saved place must not stop the app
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
  // Registering can take seconds after a load; a check clicked meanwhile waits for it.
  const early = await open(context, { url: 'about:blank' });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `{ const { register } = ServiceWorkerContainer.prototype;
      ServiceWorkerContainer.prototype.register = async function (...args) { await new Promise((r) => setTimeout(r, 5000)); return register.apply(this, args); }; }`,
  }, early.sessionId);
  await go(early, URL_APP);
  await ready(early);
  await checkFor(early, 'You have the latest version.');
  await close(early);
  console.log('PASS first install, offline reload, offline page, and check results: offline, failed, up to date');

  // A place to return to: another provider and mode, the preview panel.
  await evaluate(tab, `(() => { const s = ${q('#provider')}; s.value = 'anthropic'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await ready(tab);
  await evaluate(tab, `(() => { const s = ${q('#agent-mode')}; s.value = 'plan'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // Not the default workspace, and a file inside a folder that starts collapsed.
  await click(tab, '#open-preview-sample');
  await waitFor('sample workspace', tab, `${q('#file-workspace')}.value !== '' && Boolean(${q('.file-entry[data-path="styles/site.css"]')})`);
  const workspace = await evaluate(tab, `${q('#file-workspace')}.value`);
  await click(tab, '.file-entry[data-path="styles/site.css"]');
  await waitFor('file open', tab, `${q('#editor-file-name')}.textContent === 'styles/site.css' && !${q('#file-editor')}.hidden`);
  await click(tab, '.panel-links button[data-panel="agent"]');
  const oldScript = await ownScript(tab);
  const count = navigations.get(tab.sessionId);
  site.dir = v2;
  await click(tab, '#check-updates');
  await waitForVersion(tab, V2);
  await ready(tab);
  await waitFor('announcement', tab, `${q('#update-note')}.textContent === 'Updated to version ${label(V2)}'`);
  await waitFor('place restored', tab, `${q('#provider')}.value === 'anthropic' && ${q('#agent-mode')}.value === 'plan' && document.body.dataset.panel === 'agent' && ${q('#file-workspace')}.value === ${JSON.stringify(workspace)} && ${q('#editor-file-name')}.textContent === 'styles/site.css' && !${q('#file-editor')}.hidden`);
  assert.equal(await evaluate(tab, `${q('[data-folder="styles"]')}.open`), true, 'folder of the restored file is open');
  assert.equal(await evaluate(tab, 'document.activeElement === document.body'), true, 'no focus outline left behind');
  await screenshot(tab, 'desktop-updated');
  await sleep(3000);
  assert.equal(navigations.get(tab.sessionId), count + 1, 'reloaded exactly once');
  assert.equal(await visible(tab, '#update-app'), false);
  assert.equal((await studioCaches(tab)).length, 2, 'previous version kept');
  assert.equal(await fetchStatus(tab, oldScript), 200, 'old files stay available');
  console.log('PASS an idle tab updates itself with no click, returns to the same place, and announces it');
  return { tab };
}

async function busyFlow(v1, v2) {
  site.dir = v1;
  const context = await newProfile();
  const tab = await install(context, V1);
  await click(tab, '#unlock-file');
  await publish(tab, v2);
  await stays(tab, V1, 'a file is being edited');
  assert.equal(await text(tab, '#update-app'), 'Update now');
  assert.equal(await text(tab, '#update-versions'), `Current version: ${label(V1)}. New version: ${label(V2)}.`);
  await layout(tab, 'desktop', false);
  await click(tab, '#update-app');
  await waitFor('draft explanation', tab, `${q('#update-note')}.textContent.startsWith('Save or cancel your file draft')`);
  await screenshot(tab, 'desktop-blocked');
  await stays(tab, V1, 'Update now with a draft');

  await setPrompt(tab, 'not sent yet');
  await click(tab, '#cancel-file-edit');
  await stays(tab, V1, 'unsent prompt');
  await click(tab, '#update-app');
  await waitFor('prompt explanation', tab, `${q('#update-note')}.textContent.startsWith('Send or clear your typed request')`);

  await click(tab, '#open-settings');
  await setPrompt(tab, '');
  await stays(tab, V1, 'open dialog');

  await evaluate(tab, `navigator.locks.request('byok-ws:test', () => new Promise((done) => { window.finishWrite = done; })), undefined`);
  await click(tab, '#settings-dialog form button');
  await stays(tab, V1, 'workspace operation running');

  await pressKey(tab);
  await evaluate(tab, 'window.finishWrite()');
  await stays(tab, V1, 'recent input');
  // Typing inside a sandboxed frame is invisible to the page, so a focused frame counts as use.
  await evaluate(tab, `(() => { const f = document.createElement('iframe'); f.id = 'probe'; f.sandbox = 'allow-scripts'; document.body.append(f); f.focus(); })()`);
  assert.equal(await evaluate(tab, 'document.activeElement.id'), 'probe');
  await passTime(tab);
  await stays(tab, V1, 'focus inside a preview frame');
  await evaluate(tab, `${q('#probe')}.remove()`);
  await waitForVersion(tab, V2);
  console.log('PASS preview focus, draft, unsent prompt, open dialog, workspace operation and recent input each delay the update; it applies afterwards');

  // A fresh load without interaction applies a waiting version at once, even after the user's own reload.
  site.dir = v1;
  const fresh = await newProfile();
  const other = await install(fresh, V1);
  await setPrompt(other, 'typed');
  await publish(other, v2);
  await reload(other);
  await waitForVersion(other, V2);
  console.log('PASS a waiting version is applied on a fresh page load');
}

async function tabsFlow(v1, v2, manual) {
  site.dir = v1;
  const context = await newProfile();
  const first = await install(context, V1);
  const second = await install(context, V1);
  await click(second, '#unlock-file');
  await evaluate(second, 'window.marker = true');
  const oldScript = await ownScript(second);
  await publish(first, v2);
  await stays(first, V1, 'another tab is busy');
  assert.equal(await evaluate(second, 'window.marker === true'), true);
  if (!manual) {
    const counts = [first, second].map((tab) => navigations.get(tab.sessionId));
    await click(second, '#cancel-file-edit');
    await passTime(second);
    await waitForVersion(first, V2);
    await waitForVersion(second, V2);
    await sleep(3000);
    assert.deepEqual([first, second].map((tab) => navigations.get(tab.sessionId)), counts.map((count) => count + 1), 'each reloaded once');
    console.log('PASS two tabs, one busy: applied only when both are idle, each reloads once');
    return;
  }
  await click(first, '#update-app');
  await waitForVersion(first, V2);
  await waitFor('busy tab notice', second, `${q('#update-note')}.textContent.startsWith('The update is applied')`);
  await sleep(3000);
  assert.equal(await evaluate(second, 'window.marker === true'), true, 'busy tab not reloaded');
  assert.equal(await text(second, '#update-app'), 'Reload now');
  assert.equal(await pageVersion(second), `Version ${label(V1)}`);
  assert.equal(await fetchStatus(second, oldScript), 200, 'busy tab can still load old files');
  await screenshot(second, 'desktop-other-tab');
  await click(second, '#cancel-file-edit');
  await passTime(second);
  await waitForVersion(second, V2);
  console.log('PASS Update now in an idle tab leaves the busy tab alone; it reloads when it becomes idle');
}

async function brokenFlow(v1, v2) {
  site.dir = v1;
  const context = await newProfile();
  const tab = await install(context, V1);
  const caches = await studioCaches(tab);
  const count = navigations.get(tab.sessionId);
  site.dir = v2;
  site.broken = 'studio_core_bg';
  await checkFor(tab, 'Could not check for updates. Try again later.');
  assert.equal(await visible(tab, '#update-app'), false);
  assert.deepEqual(await studioCaches(tab), caches, 'no half-filled cache');
  assert.equal(navigations.get(tab.sessionId), count);
  // Count the app's own checks: the browser may also re-read sw.js on its own schedule.
  await evaluate(tab, `(() => {
    const update = ServiceWorkerRegistration.prototype.update;
    window.checks = 0;
    ServiceWorkerRegistration.prototype.update = function () { window.checks++; return update.call(this); };
  })()`);
  for (let i = 0; i < 3; i++) await evaluate(tab, "document.dispatchEvent(new Event('visibilitychange'))");
  await sleep(3000);
  assert.equal(await evaluate(tab, 'window.checks'), 0, 'a failed check is not repeated on every focus');
  site.down = true;
  await reload(tab);
  await ready(tab);
  assert.equal(await pageVersion(tab), `Version ${label(V1)}`);
  site.down = false;
  site.broken = null;
  console.log('PASS a failed precache file fails the install and the old version keeps working offline');

  // Swallow the activation request so it times out.
  await evaluate(tab, `(() => {
    const post = ServiceWorker.prototype.postMessage;
    window.attempts = 0;
    window.restore = () => { ServiceWorker.prototype.postMessage = post; };
    ServiceWorker.prototype.postMessage = function (message, ...rest) {
      if (message.type === 'activate') window.attempts++;
      else post.call(this, message, ...rest);
    };
  })()`);
  await publish(tab, v2);
  await waitFor('failure message', tab, `${q('#update-note')}.textContent.startsWith('The update did not finish')`);
  assert.equal(await text(tab, '#update-app'), 'Retry update');
  await stays(tab, V1, 'after a failed activation');
  assert.equal(await evaluate(tab, 'window.attempts'), 1, 'one automatic attempt');
  await reload(tab);
  await ready(tab);
  await stays(tab, V1, 'no second automatic attempt for this build after a reload');
  assert.equal(await text(tab, '#update-app'), 'Retry update');
  await click(tab, '#update-app');
  await waitForVersion(tab, V2);
  console.log('PASS a failed activation keeps the old version without looping; Retry update applies it');
}

async function supersededFlow(v1, v2, v3) {
  site.dir = v1;
  const context = await newProfile();
  const tab = await install(context, V1, { width: 390, height: 844, mobile: true });
  const oldScript = await ownScript(tab);
  await evaluate(tab, `(() => { const s = ${q('#provider')}; s.value = 'anthropic'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await ready(tab);
  await setPrompt(tab, 'not sent yet');
  await publish(tab, v2);
  site.dir = v3;
  // The update can be offered before the first check has ended, and the button does nothing until then.
  await waitFor('first check to finish', tab, `!${q('#check-updates')}.disabled`, 150_000);
  await click(tab, '#check-updates');
  await waitFor('newest version waiting', tab, `${q('#update-versions')}.textContent.includes(${JSON.stringify(label(V3))})`, 150_000);
  await layout(tab, 'mobile', true);
  await click(tab, '.panel-links button[data-panel="agent"]');
  await click(tab, '#update-app');
  await waitFor('blocked explanation', tab, `!${q('#update-note')}.classList.contains('sr-only')`);
  await screenshot(tab, 'mobile-blocked');
  await setPrompt(tab, '');
  await passTime(tab);
  await waitForVersion(tab, V3);
  await ready(tab);
  assert.equal((await studioCaches(tab)).length, 2, 'only the running and the previously activated cache');
  assert.equal(await fetchStatus(tab, oldScript), 200, 'files of the last activated version are kept, not the skipped one');
  console.log('PASS a superseded waiting version: newest applied, last activated cache kept, mobile layout');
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
  const flows = {
    idle: () => idleFlow(v1, v2),
    busy: () => busyFlow(v1, v2),
    tabs: () => tabsFlow(v1, v2, false),
    manual: () => tabsFlow(v1, v2, true),
    broken: () => brokenFlow(v1, v2),
    superseded: () => supersededFlow(v1, v2, v3),
    migration: () => migration(legacySite(v1), v2),
  };
  const only = process.argv.slice(2);
  for (const [name, flow] of Object.entries(flows)) {
    if (only.length && !only.includes(name)) continue;
    await flow();
    // Tabs left open would keep checking the server during the next flow.
    for (const browserContextId of profiles.splice(0)) await send('Target.disposeBrowserContext', { browserContextId });
  }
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
