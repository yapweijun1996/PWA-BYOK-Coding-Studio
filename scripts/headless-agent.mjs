// Run against a local Vite server with the scripted model server (scripts/mock-llm.mjs) listening on port 1234.
// The app drives OpenRouter with a fake key; its requests are redirected to that server through CDP, outside the page.
// Add --openai to use OPENAI_API_KEY from .env with a trusted loopback Vite server.
// Add --offline to verify service-worker reload against a production build.
// Add --preview to run just the local site preview flow.
// Add --providers to run just the provider selection and first-run flows (fake keys; requests are answered in the page or by
// the interceptor, nothing leaves the machine, and no scripted server is needed).
// Add --features to run just the agent features flow (todo list, questions, plan review; then the compact composer pane; needs the mock's todo, question, plan and slow triggers).
// Add --llm to run just the failure and retry flow (short idle watchdog; the backoff is the product's own; needs the mock's fail* triggers).
// Add --context to run just the context management flow (small advertised model window, needs the mock's summary and overflow triggers).
// Add --tools to run just the tool pipeline flow (parallel reads, ordering around writes, big file reads).
// Add --session to run just the session event log and earlier conversations flows (needs the mock's slow, count and fail401 triggers).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { chromePath } from './chrome-path.mjs';

const args = process.argv.slice(2);
const useOpenAI = args.includes('--openai');
const testOfflineReload = args.includes('--offline');
const previewOnly = args.includes('--preview');
const sessionOnly = args.includes('--session');
const toolsOnly = args.includes('--tools');
const contextOnly = args.includes('--context');
const llmOnly = args.includes('--llm');
const featuresOnly = args.includes('--features');
const providersOnly = args.includes('--providers');
const url = new URL(args.find((arg) => !arg.startsWith('--')) ?? 'http://127.0.0.1:4178/agent-workspace.html');
const SCRIPTED = 'http://127.0.0.1:1234/v1/chat/completions';
const E2E_KEY = 'sk-fake-e2e';
const E2E_MODEL = 'e2e/scripted';
// Every provider the app can call. None of these may reach the network from a test.
const PROVIDER_HOSTS = ['api.openai.com', 'api.anthropic.com', 'openrouter.ai'];
const unexpected = [];
let providerDown = false;
let key;
if (useOpenAI) {
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/agent-workspace.html'
      || url.username || url.password || url.search || url.hash) {
    throw new Error('OpenAI smoke requires the trusted loopback workspace page');
  }
  key = parseEnv(await readFile('.env', 'utf8')).OPENAI_API_KEY?.trim();
  if (!key) throw new Error('OPENAI_API_KEY is missing from the local environment file');
}
let chrome;
try { chrome = chromePath(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(2); }
const tempRoot = resolve(tmpdir());
const profile = await mkdtemp(join(tempRoot, 'byok-agent-test-'));
if (dirname(profile) !== tempRoot) throw new Error('Unexpected Chrome profile location');
const browser = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
  // Tests drive tabs that are not in front; they must keep running.
  '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
  // Backstop behind the interception: only this machine resolves (--openai talks to the real provider on purpose).
  ...(useOpenAI ? [] : ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost']),
  '--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore' });
const exited = new Promise((resolve) => {
  browser.once('exit', resolve);
  browser.once('error', resolve);
});

async function waitFor(description, check) {
  const attempts = useOpenAI ? 450 : 150;
  for (let i = 0; i < attempts; i++) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('Timed out waiting for ' + description);
}

let socket;
let id = 0;
const pending = new Map();

async function send(method, params, sessionId) {
  const messageId = ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(messageId);
      const detail = typeof params?.expression === 'string' ? ` (${params.expression.trim().slice(0, 140).replace(/\s+/g, ' ')})` : '';
      reject(new Error('Chrome did not respond to ' + method + detail));
    }, 10_000);
    pending.set(messageId, (reply) => {
      clearTimeout(timer);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id: messageId, method, params, sessionId }));
  });
}

async function evaluate(tab, expression) {
  const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, tab);
  if (reply.exceptionDetails) {
    throw new Error(`Browser test expression failed: ${reply.exceptionDetails.exception?.description?.split(String.fromCharCode(10))[0] ?? reply.exceptionDetails.text} in ${expression.trim().slice(0, 100)}`);
  }
  return reply.result.value;
}

const NEEDS_KEY = 'Add an API key to start';
// Answers a paused provider request. The page still sees the provider's URL; the scripted server answers it.
async function answerProvider({ requestId, request }, tab) {
  const target = new URL(request.url);
  const cors = { name: 'access-control-allow-origin', value: '*' };
  const fulfill = (responseCode, headers, body = '') => send('Fetch.fulfillRequest',
    { requestId, responseCode, responseHeaders: [cors, ...headers], body: Buffer.from(body).toString('base64') }, tab);
  if (target.host === 'openrouter.ai') {
    if (request.method === 'OPTIONS') {
      return fulfill(204, [{ name: 'access-control-allow-methods', value: 'GET,POST,OPTIONS' },
        { name: 'access-control-allow-headers', value: request.headers['Access-Control-Request-Headers'] ?? '*' }]);
    }
    // Asked on every load of the OpenRouter settings.
    if (request.method === 'GET' && /^\/api\/v1\/models\/.+\/endpoints$/.test(target.pathname)) {
      return fulfill(200, [{ name: 'content-type', value: 'application/json' }], '{"data":{"endpoints":[]}}');
    }
    const authorization = request.headers.Authorization ?? request.headers.authorization;
    if (request.method === 'POST' && target.pathname === '/api/v1/chat/completions' && authorization === `Bearer ${E2E_KEY}`) {
      return providerDown
        ? send('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' }, tab)
        : send('Fetch.continueRequest', { requestId, url: SCRIPTED }, tab);
    }
  }
  unexpected.push(`${request.method} ${request.url}`);
  return send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, tab);
}

async function open(address = url.href, expected = 'Ready', browserContextId, acceptLanguage) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  if (!useOpenAI) await send('Fetch.enable', { patterns: PROVIDER_HOSTS.map((host) => ({ urlPattern: `https://${host}/*` })) }, sessionId);
  await send('Page.enable', {}, sessionId);
  if (acceptLanguage) {
    // Changes navigator.languages, which is what the app reads; the override lasts across reloads.
    const { userAgent } = await send('Browser.getVersion', {});
    await send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage }, sessionId);
  }
  if (llmOnly) {
    // Shorten only the app's 60 s idle watchdog, so a stalled stream ends quickly (with room for a loaded machine).
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const real = window.setTimeout.bind(window);
      window.setTimeout = (run, ms, ...rest) => real(run, ms === 60000 ? 3000 : ms, ...rest);
    }` }, sessionId);
  }
  await send('Page.navigate', { url: address }, sessionId);
  await waitFor('workspace ready', () => evaluate(sessionId, `document.querySelector('#status')?.textContent === ${JSON.stringify(expected)}`));
  return sessionId;
}

// Once per profile: choose OpenRouter with a fake key and a model the catalog lacks, through the app's own UI. The model is
// seeded where the app keeps models learned from a provider listing, with the limits the test wants.
async function setUpProvider(browserContextId) {
  const [contextWindow, maxTokens] = contextOnly ? [2000, 300] : [8000, 1000];
  const model = {
    type: 'chat', id: E2E_MODEL, name: E2E_MODEL, api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1', provider: 'openrouter',
    reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens,
  };
  const tab = await open(url.href, NEEDS_KEY, browserContextId);
  await evaluate(tab, `localStorage.setItem('studio-extra-models', ${JSON.stringify(JSON.stringify([model]))})`);
  await reloadReady(tab, NEEDS_KEY);
  await evaluate(tab, `{ const p = document.querySelector('#provider'); p.value = 'openrouter'; p.dispatchEvent(new Event('change')); }`);
  await waitFor('OpenRouter settings', () => evaluate(tab,
    `document.querySelector('#provider-key-label').textContent.startsWith('OpenRouter') && document.querySelector('#status').textContent === ${JSON.stringify(NEEDS_KEY)}`));
  await comboChoose(tab, 'provider-model', E2E_MODEL);
  await setFilter(tab, '#provider-key', E2E_KEY);
  await waitFor('key saved', () => evaluate(tab, "document.querySelector('#credential-status').textContent.includes('saved encrypted')"));
  await sleep(300);
  const { targetInfo } = await send('Target.getTargetInfo', {}, tab);
  await send('Target.closeTarget', { targetId: targetInfo.targetId });
}

const state = (tab) => evaluate(tab, `({
  ready: !document.querySelector('#provider')?.disabled,
  status: document.querySelector('#status')?.textContent,
  revision: Number(document.querySelector('#revision')?.textContent.split(' ').at(-1)),
  result: document.querySelector('#result')?.textContent,
  diff: document.querySelector('#diff')?.textContent,
  fileTitles: [...document.querySelectorAll('#diff h3')].map((title) => title.textContent),
  reviewing: !document.querySelector('#review')?.hidden
})`);
const click = (tab, button) => evaluate(tab, `document.querySelector('${button}').click()`);
const setMode = (tab, mode) => evaluate(tab, `{
  const picker = document.querySelector('#agent-mode');
  picker.value = ${JSON.stringify(mode)};
  picker.dispatchEvent(new Event('change'));
}`);
// The requests the scripted mock answers.
const TASKS = {
  read: 'Read the file src/a.js.',
  list: 'List the files in the root directory.',
  search: 'Search for the text answer.',
  create: 'Create src/note.txt with the text Reviewed.',
  edit: 'Edit src/a.js to change the answer to 43.',
  batch: 'Change the answer and update the note in one patch. Read src/a.js first. Use propose_patch once to set the exported answer in src/a.js to 44 and write src/note.txt with the line Batch answer recorded.',
  delete: 'Delete src/a.js.',
  move: 'Move src/a.js to src/answer.js.',
};
const propose = async (tab, task) => {
  if (!['read', 'list', 'search'].includes(task)) await setMode(tab, 'code');
  await evaluate(tab, `{
    const prompt = document.querySelector('#agent-prompt');
    prompt.value = ${JSON.stringify(TASKS[task])};
    prompt.dispatchEvent(new Event('input'));
    document.querySelector('#run').click();
  }`);
};
const shown = (tab, selector) => evaluate(tab, `document.querySelector(${JSON.stringify(selector)}).getClientRects().length > 0`);
const height = (tab, selector) => evaluate(tab, `Math.round(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().height)`);
const focused = (tab) => evaluate(tab, 'document.activeElement.id');
const menuState = (tab) => evaluate(tab, `({
  open: document.querySelector('#session-menu').matches(':popover-open'),
  expanded: document.querySelector('#session-menu-button').getAttribute('aria-expanded'),
})`);
// History and Export log sit behind the session menu button.
async function chooseSessionAction(tab, selector) {
  await switchPanel(tab, 'agent');
  await click(tab, '#session-menu-button');
  assert.equal(await shown(tab, selector), true, `${selector} is offered by the menu`);
  await click(tab, selector);
  assert.equal((await menuState(tab)).open, false, 'the menu closes after a choice');
}
/** The changed files listed below the answer. */
const changesShown = (tab) => evaluate(tab, "[...document.querySelectorAll('#result > .agent-changes:last-child li')].map((li) => li.textContent)");
/** The requests on screen, oldest first, and whether the latest one is inside the visible part of the panel. */
const requestsShown = (tab) => evaluate(tab, "[...document.querySelectorAll('.output-panel .sent-prompt')].filter((p) => !p.hidden).map((p) => p.textContent)");
const latestInView = (tab) => evaluate(tab, `(() => {
  const [panel, bar, request] = ['.output-panel', '.session-bar', '#sent-prompt'].map((s) => document.querySelector(s).getBoundingClientRect());
  return panel.height > 0 && request.top >= bar.bottom - 1 && request.top < panel.bottom && bar.top >= panel.top - 1;
})()`);
/** Returns the text of the Markdown file that `press` downloads. */
async function downloadedMarkdown(tab, name, press) {
  const folder = await mkdtemp(join(profile, `${name}-`));
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder }, tab);
  await press();
  const [file, text] = await waitFor(`${name} downloaded`, async () => {
    const found = (await readdir(folder)).find((entry) => entry.endsWith('.md'));
    const content = found && await readFile(join(folder, found), 'utf8');
    return content && [found, content]; // Chrome creates the file empty and fills it afterwards
  });
  assert.match(file, new RegExp(`^${name}-\\d{4}-\\d\\d-\\d\\d-\\d{4}\\.md$`));
  return text;
}
const downloadConversation = (tab) => downloadedMarkdown(tab, 'conversation', () => chooseSessionAction(tab, '#download-session'));
const switchPanel = (tab, panel) => click(tab, `.panel-links [data-panel="${panel}"]`);
async function sendPrompt(tab, text, modifier = 'Control') {
  assert.equal(await evaluate(tab, `(() => {
    const composer = document.querySelector('#agent-prompt');
    composer.focus();
    return document.activeElement === composer;
  })()`), true, 'the composer can receive keyboard input');
  await send('Input.insertText', { text }, tab);
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: modifier === 'Meta' ? 4 : modifier === 'Shift' ? 8 : modifier === 'None' ? 0 : 2 };
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, tab);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, tab);
}

function setOffline(tab, offline) {
  return send('Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  }, tab);
}
const reviewed = (tab) => waitFor('review panel', async () => {
  const current = await state(tab);
  if (current.ready) {
    const result = useOpenAI ? (current.result.match(/HTTP \d{3}/)?.[0] ?? '') : current.result;
    throw new Error(`Review never opened: ${current.status} ${result}`);
  }
  return current.reviewing && current;
});
const finished = (tab) => waitFor('agent result', async () => {
  const current = await state(tab);
  return current.ready && current;
});
async function read(tab, expected, revision) {
  await propose(tab, 'read');
  const current = await finished(tab);
  assert.match(current.result, expected);
  assert.equal(current.revision, revision);
  return current;
}

async function selectOpenAI(tab) {
  assert.equal(await evaluate(tab, 'location.href'), url.href, 'trusted loopback page is loaded');
  await click(tab, '#open-settings');
  assert.equal(await evaluate(tab, "document.querySelector('#settings-dialog').open"), true);
  await evaluate(tab, `{
    const provider = document.querySelector('#provider');
    provider.value = 'openai';
    provider.dispatchEvent(new Event('change'));
  }`);
  await waitFor('OpenAI workspace', () => evaluate(tab,
    `document.querySelector('#provider').value === 'openai' && document.querySelector('#status').textContent === ${JSON.stringify(NEEDS_KEY)}`));
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value === ''"), true);
}

async function openAIStorage(tab) {
  return evaluate(tab, `(async () => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('byok-agent-demo-openai');
    const manifest = JSON.parse(await (await (await workspace.getFileHandle('manifest')).getFile()).text());
    const blobs = await workspace.getDirectoryHandle('blob');
    const read = async (path) => {
      const entry = manifest.files[path];
      if (!entry) return null;
      const shard = await blobs.getDirectoryHandle(entry.hash.slice(0, 2));
      return (await (await shard.getFileHandle(entry.hash)).getFile()).text();
    };
    return { revision: manifest.revision, answer: await read('src/a.js'), note: await read('src/note.txt') };
  })()`);
}

async function runOpenAI() {
  const tab = await open(url.href, NEEDS_KEY);
  await selectOpenAI(tab);
  await evaluate(tab, "document.querySelector('#provider-key').focus()");
  await send('Input.insertText', { text: key }, tab);
  await click(tab, '#settings-dialog button');
  const original = { revision: 1, answer: 'export const answer = 42;\n', note: null };
  assert.deepEqual(await openAIStorage(tab), original);

  await switchPanel(tab, 'agent');
  await setMode(tab, 'code');
  await sendPrompt(tab, [
    'Read src/a.js first, then call propose_patch once with the following exact operations.',
    'Use the complete file content strings from this JSON, including punctuation and final newlines.',
    JSON.stringify({ operations: [
      { type: 'put', path: 'src/a.js', content: 'export const answer = 44;\n' },
      { type: 'put', path: 'src/note.txt', content: 'Batch answer recorded.\n' },
    ] }),
  ].join('\n'));
  const proposal = await reviewed(tab);
  assert.equal(proposal.fileTitles.length, 2);
  assert.deepEqual([...proposal.fileTitles].sort(), ['Create src/note.txt', 'Edit src/a.js']);
  assert.equal(/-export const answer = 42;/.test(proposal.diff), true, 'old fixture is visible in the diff');
  assert.equal(/\+export const answer = 44;?/.test(proposal.diff), true, 'the proposed export is visible');
  assert.equal(/\+Batch answer recorded\./.test(proposal.diff), true, 'the proposed note is visible');
  assert.deepEqual(await openAIStorage(tab), original, 'waiting for approval leaves the manifest untouched');
  await click(tab, '#approve');
  const applied = await finished(tab);
  // The page shows short steps; the tool data is in the session log.
  const toolData = (await readLog(tab)).events.filter((event) => event.type === 'tool/result')
    .flatMap((event) => event.data.message.content.map((part) => part.text ?? '')).join('\n');
  const codes = [...toolData.matchAll(/"code":"([A-Z_]+)"/g)].map((match) => match[1]);
  assert.equal(applied.status, 'Changes applied', `OpenAI run ended at revision ${applied.revision}; tool codes: ${codes.join(', ') || 'none'}`);
  assert.equal(applied.revision, 2);
  assert.equal(/"revision":2/.test(toolData), true, 'the successful tool result is recorded');
  assert.equal(/approvalId|argsHash|workspaceId/.test(toolData + applied.result), false);

  const reopened = await open();
  const persisted = await openAIStorage(reopened);
  assert.equal(persisted.revision, 2);
  assert.equal(/^export const answer = 44;?$/.test(persisted.answer?.trim() ?? ''), true);
  assert.equal(persisted.note?.trim() === 'Batch answer recorded.', true);
  assert.equal(await evaluate(tab, `(() => {
    const key = document.querySelector('#provider-key').value;
    return Boolean(key) && [localStorage, sessionStorage].every(store =>
      Object.keys(store).every(name => !name.includes(key) && !store.getItem(name).includes(key)));
  })()`), true, 'key appears in neither web storage area');
  await click(reopened, '#settings-dialog button');
  await openCheckpoints(reopened, 2);
  await click(reopened, '#undo-workspace');
  await confirmCheckpoint(reopened, 3);
  assert.deepEqual(await openAIStorage(reopened), { ...original, revision: 3 });
  console.log('PASS OpenAI Code mode: grouped approval, persisted files, and durable undo of both changes');
}

async function chooseFile(tab, path) {
  await waitFor(`file list contains ${path}`, () => evaluate(tab,
    `(() => {
      const list = document.querySelector('#file-list');
      return !list.inert && [...list.querySelectorAll('.file-entry')].some(button => button.dataset.path === ${JSON.stringify(path)});
    })()`));
  await evaluate(tab, `{
    const button = [...document.querySelectorAll('#file-list .file-entry')].find(entry => entry.dataset.path === ${JSON.stringify(path)});
    const ancestors = [];
    for (let folder = button.closest('details'); folder; folder = folder.parentElement.closest('details')) ancestors.unshift(folder);
    for (const folder of ancestors) {
      if (!folder.open) folder.querySelector(':scope > summary').click();
    }
    button.click();
  }`);
  return waitFor(`preview for ${path}`, () => evaluate(tab,
    "document.querySelector('#file-editor').hidden ? null : document.querySelector('#file-preview').value"));
}

async function setArchive(tab, path) {
  const { root } = await send('DOM.getDocument', {}, tab);
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#archive-file' }, tab);
  await send('DOM.setFileInputFiles', { nodeId, files: [path] }, tab);
}

function setFilter(tab, selector, query) {
  return evaluate(tab, `{
    const input = document.querySelector(${JSON.stringify(selector)});
    input.value = ${JSON.stringify(query)};
    input.dispatchEvent(new Event('input'));
  }`);
}

const fileOptions = (tab) => evaluate(tab,
  "[...document.querySelectorAll('#file-list .file-entry')].map(button => button.dataset.path)");
const zipPaths = (tab) => evaluate(tab,
  "[...document.querySelectorAll('#archive-files td:first-child')].map(cell => cell.textContent)");

async function runWorkspaceFiles(sourceTab) {
  // Add a harmless excluded path to the temporary test profile. It references an existing fixture blob.
  await evaluate(sourceTab, `navigator.locks.request('byok-ws:byok-agent-demo-openai', async () => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('byok-agent-demo-openai');
    const file = await workspace.getFileHandle('manifest');
    const manifest = JSON.parse(await (await file.getFile()).text());
    manifest.files['secrets/examples/preview-fixture.txt'] = manifest.files['src/a.js'];
    manifest.revision++;
    const writer = await file.createWritable();
    await writer.write(JSON.stringify(manifest));
    await writer.close();
  })`);
  const tab = await open();
  const sourceRevision = (await state(tab)).revision;
  const answer = await chooseFile(tab, 'src/a.js');
  assert.equal(await chooseFile(tab, 'secrets/examples/preview-fixture.txt'), answer);
  assert.equal(await evaluate(tab, `[...document.querySelectorAll('#file-list details[data-folder]')]
    .filter(folder => folder.open && folder.dataset.folder.startsWith('secrets')).map(folder => folder.dataset.folder).join(',')`),
  'secrets,secrets/examples');
  const note = await chooseFile(tab, 'src/note.txt');
  assert.equal(answer, 'export const answer = 44;\n');
  assert.equal(note, 'Batch answer recorded.\n');

  const allFiles = await fileOptions(tab);
  await setFilter(tab, '#file-filter', ' NOTE ');
  assert.deepEqual(await fileOptions(tab), ['src/note.txt']);
  assert.equal(await evaluate(tab, "document.querySelector('#file-preview').value"), note);
  await setFilter(tab, '#file-filter', 'src/');
  assert.deepEqual(await fileOptions(tab), []);
  assert.equal(await evaluate(tab, "document.querySelector('#file-editor').hidden && !document.querySelector('#file-list .file-entry')"), true);
  assert.match(await evaluate(tab, "document.querySelector('#file-filter-status').textContent"), /^Showing 0 of 4 files$/);
  await setFilter(tab, '#file-filter', '');
  assert.deepEqual(await fileOptions(tab), allFiles);
  await setFilter(tab, '#file-filter', 'note');

  const downloads = join(profile, 'downloads');
  await mkdir(downloads);
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  await click(tab, '#export-zip');
  const zip = join(downloads, `byok-agent-demo-openai-r${sourceRevision}.zip`);
  const bytes = await waitFor('complete ZIP download', async () => {
    const archive = await readFile(zip).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    return archive && archive.length >= 22 && archive.readUInt32LE(archive.length - 22) === 0x06054b50 && archive;
  });
  assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'download is a ZIP archive');

  const invalid = join(downloads, 'invalid.zip');
  await writeFile(invalid, bytes.subarray(0, bytes.length / 2));
  await click(tab, '#open-archive');
  assert.equal(await evaluate(tab, "document.querySelector('#archive-dialog').open"), true);
  const verifyDownloadedZip = async () => {
    await setArchive(tab, zip);
    await waitFor('ZIP selected', () => evaluate(tab, "!document.querySelector('#verify-zip').disabled"));
    await click(tab, '#verify-zip');
    const verification = await waitFor('ZIP verification result', () => evaluate(tab, `(() => {
      const message = document.querySelector('#archive-status').textContent;
      return /^(Workspace manifest and SHA-256 verified|ZIP verification failed)/.test(message) && message;
    })()`));
    assert.match(verification, /^Workspace manifest and SHA-256 verified/);
  };
  await verifyDownloadedZip();
  assert.deepEqual(await evaluate(tab, `({
    hidden: document.querySelector('#archive-preview').hidden,
    files: [...document.querySelectorAll('#archive-files tr')].map(row => [...row.cells].map(cell => cell.textContent)),
    excluded: [...document.querySelectorAll('#archive-exclusions li')].map(item => item.textContent)
  })`), {
    hidden: false,
    files: [
      ['src/a.js', String(Buffer.byteLength(answer))],
      ['src/answer.js', String(Buffer.byteLength('export const answer = 43;\n'))],
      ['src/note.txt', String(Buffer.byteLength(note))],
    ],
    excluded: ['secrets/examples/preview-fixture.txt'],
  });
  assert.match(await evaluate(tab, "document.querySelector('#archive-status').textContent"), /3 files · 75 bytes uncompressed$/);
  assert.equal(await evaluate(tab, "document.querySelector('#file-workspace').options.length"), 1);

  await click(tab, '#archive-sort-path');
  assert.deepEqual(await zipPaths(tab), ['src/note.txt', 'src/answer.js', 'src/a.js']);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-path-header').getAttribute('aria-sort')"), 'descending');

  await click(tab, '#archive-sort-size');
  assert.deepEqual(await zipPaths(tab), ['src/a.js', 'src/answer.js', 'src/note.txt']);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-size-header').getAttribute('aria-sort')"), 'descending');
  assert.equal(await evaluate(tab, "document.querySelector('#archive-path-header').hasAttribute('aria-sort')"), false);
  await click(tab, '#archive-sort-size');
  assert.deepEqual(await zipPaths(tab), ['src/note.txt', 'src/a.js', 'src/answer.js']);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-size-header').getAttribute('aria-sort')"), 'ascending');

  await setFilter(tab, '#archive-filter', ' SRC/NOTE ');
  assert.deepEqual(await zipPaths(tab), ['src/note.txt']);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-exclusions').hidden"), true);
  assert.match(await evaluate(tab, "document.querySelector('#archive-filter-status').textContent"), /^Showing 1 of 3 files$/);
  await setFilter(tab, '#archive-filter', 'SECRETS/');
  assert.deepEqual(await zipPaths(tab), ['No files match the path filter.']);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-exclusions li').textContent"), 'secrets/examples/preview-fixture.txt');
  await setFilter(tab, '#archive-filter', '');
  assert.deepEqual(await zipPaths(tab), ['src/note.txt', 'src/a.js', 'src/answer.js']);
  await click(tab, '#archive-sort-path');
  assert.deepEqual(await zipPaths(tab), ['src/a.js', 'src/answer.js', 'src/note.txt']);
  await click(tab, '#archive-sort-path');
  await setFilter(tab, '#archive-filter', 'not-in-archive');

  await setArchive(tab, invalid);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-preview').hidden && document.querySelector('#restore-zip').disabled"), true);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-filter').value"), '');
  await click(tab, '#verify-zip');
  await waitFor('verification error', () => evaluate(tab,
    "document.querySelector('#archive-status').textContent.startsWith('ZIP verification failed')"));
  assert.equal(await evaluate(tab, "document.querySelector('#archive-preview').hidden && document.querySelector('#restore-zip').disabled"), true);

  await verifyDownloadedZip();
  assert.deepEqual(await zipPaths(tab), ['src/a.js', 'src/answer.js', 'src/note.txt']);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-path-header').getAttribute('aria-sort')"), 'ascending');
  await setFilter(tab, '#archive-filter', 'src/note');
  assert.deepEqual(await zipPaths(tab), ['src/note.txt']);
  await click(tab, '#restore-zip');
  const restoredId = await waitFor('restore completed', () => evaluate(tab,
    "!document.querySelector('#archive-dialog').open && document.querySelector('#file-workspace').value"));
  assert.match(restoredId, /^byok-agent-restored-/);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-dialog').open"), false);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-preview').hidden"), true);
  assert.equal(await evaluate(tab, "document.querySelector('#file-filter').value"), '');
  assert.equal(await chooseFile(tab, 'src/a.js'), answer);
  assert.equal(await chooseFile(tab, 'src/note.txt'), note);
  assert.match(await evaluate(tab, "document.querySelector('#file-status').textContent"), /revision 1/);
  assert.equal((await state(tab)).revision, 1);

  const reopened = await open();
  await waitFor('restored workspace listed after reopening', () => evaluate(reopened,
    `[...document.querySelector('#file-workspace').options].some(option => option.value === ${JSON.stringify(restoredId)})`));
  await evaluate(reopened, `{
    const picker = document.querySelector('#file-workspace');
    picker.value = ${JSON.stringify(restoredId)};
    picker.dispatchEvent(new Event('change'));
  }`);
  assert.equal(await chooseFile(reopened, 'src/note.txt'), note);
  await click(reopened, '#unlock-file');
  await setFilter(reopened, '#file-preview', 'Edited restored copy.\n');
  await click(reopened, '#save-file');
  await waitFor('restored file save', () => evaluate(reopened,
    "document.querySelector('#file-status').textContent.startsWith('Saved src/note.txt · revision 2')"));
  assert.equal((await state(reopened)).revision, 2);
  const source = await open();
  assert.equal(await chooseFile(source, 'src/note.txt'), note);
  assert.equal((await state(source)).revision, sourceRevision);
  console.log('PASS file-name filtering, archive filtering and sorting, full export and restore, and isolated restore after reopen');
}

async function pressSaveShortcut(tab, modifier) {
  const key = { key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: modifier === 'Meta' ? 4 : 2 };
  await evaluate(tab, "document.querySelector('#file-preview').focus()");
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, tab);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, tab);
}

async function pressKey(tab, key, code, windowsVirtualKeyCode, modifiers = 0, text = key === 'Enter' ? '\r' : undefined) {
  const event = { key, code, windowsVirtualKeyCode, modifiers };
  // Implicit form submission needs a keyDown that carries text.
  await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...event, ...(text ? { text } : {}) }, tab);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event }, tab);
}

async function runManualEditing() {
  const first = await open();
  const second = await open();
  const path = 'src/note.txt';
  const original = await chooseFile(first, path);
  const originalRevision = (await state(first)).revision;
  assert.equal(await evaluate(first, "document.querySelector('#file-preview').readOnly"), true);
  const acceptsBrowserSave = "document.querySelector('#file-preview').dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }))";
  assert.equal(await evaluate(first, acceptsBrowserSave), true);

  await click(first, '#unlock-file');
  assert.equal(await evaluate(first, "document.querySelector('#file-preview').readOnly"), false);
  assert.equal(await evaluate(first, "document.querySelector('#save-file').disabled"), true);
  assert.equal(await evaluate(first, acceptsBrowserSave), false);
  assert.equal((await state(first)).revision, originalRevision);
  await setFilter(first, '#file-preview', Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join('\n'));
  assert.match(await evaluate(first, "document.querySelector('#file-line-numbers').textContent"), /^1\n2\n3\n/);
  const lineForm = () => evaluate(first, `({
    hidden: document.querySelector('#file-line-form').hidden,
    expanded: document.querySelector('#open-line-form').getAttribute('aria-expanded'),
    focus: document.activeElement.id,
  })`);
  const closed = { hidden: true, expanded: 'false', focus: 'file-preview' };
  const opened = { hidden: false, expanded: 'true', focus: 'file-line-input' };
  await evaluate(first, "document.querySelector('#file-preview').focus()");
  assert.deepEqual(await lineForm(), closed, 'the line form starts hidden');
  await pressKey(first, 'g', 'KeyG', 71, 4);
  assert.deepEqual(await lineForm(), closed, 'Cmd+G is left to the browser');
  await pressKey(first, 'g', 'KeyG', 71, 2);
  assert.deepEqual(await lineForm(), opened);
  await pressKey(first, 'Escape', 'Escape', 27);
  assert.deepEqual(await lineForm(), closed);
  await click(first, '#open-line-form');
  assert.deepEqual(await lineForm(), opened);
  await send('Input.insertText', { text: '35' }, first);
  await pressKey(first, 'Enter', 'Enter', 13);
  assert.deepEqual(await lineForm(), closed, 'Enter jumps and hides the form');
  assert.equal(await evaluate(first, `(() => {
    const editor = document.querySelector('#file-preview');
    return document.activeElement === editor && editor.selectionStart === editor.value.indexOf('Line 35')
      && editor.selectionEnd === editor.selectionStart;
  })()`), true);
  assert.match(await evaluate(first, "document.querySelector('#file-line-numbers').textContent"), /^35\n36\n37\n/);
  assert.equal(await evaluate(first, `(() => {
    const line = document.querySelector('#file-line-input');
    line.value = '81';
    return line.validity.rangeOverflow;
  })()`), true);
  await evaluate(first, `{
    const editor = document.querySelector('#file-preview');
    editor.scrollTop = 12 * Number.parseFloat(getComputedStyle(editor).lineHeight);
    editor.dispatchEvent(new Event('scroll'));
  }`);
  assert.match(await evaluate(first, "document.querySelector('#file-line-numbers').textContent"), /^13\n14\n15\n/);

  await setFilter(first, '#file-preview', 'Discard this draft.\n');
  await click(first, '#preview-file-diff');
  await waitFor('draft diff', () => evaluate(first,
    "document.querySelector('#file-diff').textContent.includes('+Discard this draft.')"));
  assert.match(await evaluate(first, "document.querySelector('#file-diff').textContent"), /-Batch answer recorded\./);
  assert.deepEqual(await evaluate(first, `(() => {
    const diff = document.querySelector('#file-diff');
    const added = diff.querySelector('.diff-added');
    const removed = diff.querySelector('.diff-removed');
    return [added.textContent.trimEnd(), removed.textContent.trimEnd(),
      getComputedStyle(added).color !== getComputedStyle(removed).color,
      diff.firstChild.nodeType === Node.TEXT_NODE];
  })()`), ['+Discard this draft.', '-Batch answer recorded.', true, true]);
  assert.equal((await state(first)).revision, originalRevision);
  await setFilter(first, '#file-preview', '++Refreshed draft.\n');
  await waitFor('updated draft diff', () => evaluate(first,
    "document.querySelector('#file-diff').textContent.includes('+Refreshed draft.')"));
  assert.doesNotMatch(await evaluate(first, "document.querySelector('#file-diff').textContent"), /Discard this draft/);
  assert.equal(await evaluate(first, "document.querySelector('#file-diff .diff-added').textContent.trimEnd()"), '+++Refreshed draft.');
  await click(first, '#cancel-file-edit');
  assert.equal(await evaluate(first, "document.querySelector('#file-diff-panel').hidden"), true);
  assert.equal(await chooseFile(first, path), original);
  assert.equal((await state(first)).revision, originalRevision);

  await chooseFile(second, path);
  await click(first, '#unlock-file');
  await click(second, '#unlock-file');
  await setFilter(first, '#file-preview', 'Keep my stale draft.\n');
  const committed = 'Saved from the second tab.\n';
  await setFilter(second, '#file-preview', committed);
  await setOffline(second, true);
  await waitFor('offline status', () => evaluate(second, "document.querySelector('#connection').dataset.state === 'offline'"));
  await pressSaveShortcut(second, 'Control');
  await waitFor('Ctrl+S save', () => evaluate(second,
    "document.querySelector('#file-status').textContent.startsWith('Saved src/note.txt')"));
  assert.equal((await state(second)).revision, originalRevision + 1);
  assert.equal(await evaluate(second, "document.querySelector('#file-preview').readOnly"), true);
  await setOffline(second, false);

  await pressSaveShortcut(first, 'Meta');
  await waitFor('stale Command+S save', () => evaluate(first,
    "document.querySelector('#file-status').textContent.startsWith('Workspace changed.')"));
  assert.equal(await evaluate(first, "document.querySelector('#file-preview').value"), 'Keep my stale draft.\n');
  // The status is shown first, while the conflict is still being read.
  await waitFor('draft editable again', () => evaluate(first, "!document.querySelector('#file-preview').readOnly"));
  assert.equal(await evaluate(first, "document.querySelector('#copy-file-draft').hidden"), false);
  await waitFor('conflict compare dialog', () => evaluate(first, "document.querySelector('#conflict-dialog').open"));
  assert.equal(await evaluate(first, `(() => {
    return document.querySelector('#conflict-base').textContent.includes('Batch answer recorded.')
      && document.querySelector('#conflict-current').textContent === ${JSON.stringify(committed)}
      && document.querySelector('#conflict-draft').textContent === 'Keep my stale draft.\\n'
      && document.querySelector('#conflict-note').textContent.includes('revision ${originalRevision + 1}');
  })()`), true);
  await click(first, '#conflict-close');
  assert.equal(await evaluate(first, "document.querySelector('#conflict-dialog').open"), false);
  await evaluate(first, `{
    Object.defineProperty(navigator.clipboard, 'writeText', { value: () => Promise.reject(new Error('Clipboard unavailable')) });
    document.querySelector('#copy-file-draft').click();
  }`);
  await waitFor('stale draft selected for manual copying', () => evaluate(first, `(() => {
    const draft = document.querySelector('#file-preview');
    return document.activeElement === draft && draft.selectionStart === 0 && draft.selectionEnd === draft.value.length;
  })()`));
  await click(first, '#cancel-file-edit');
  assert.equal(await chooseFile(first, path), committed);
  const reopened = await open();
  assert.equal(await chooseFile(reopened, path), committed);
  assert.equal((await state(reopened)).revision, originalRevision + 1);
  console.log('PASS line navigation, colored draft diff, offline keyboard save, conflict recovery and durable readback');
}

async function runTextFormatEditing() {
  const path = 'src/line-endings.txt';
  const original = '\uFEFFfirst\r\nsecond\nthird\r\n';
  const source = await open();
  // Seed exact bytes that cannot be entered directly through a browser textarea.
  await evaluate(source, `navigator.locks.request('byok-ws:byok-agent-demo-openai', async () => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('byok-agent-demo-openai');
    const file = await workspace.getFileHandle('manifest');
    const manifest = JSON.parse(await (await file.getFile()).text());
    const bytes = new TextEncoder().encode(${JSON.stringify(original)});
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hash = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
    const blobs = await workspace.getDirectoryHandle('blob');
    const shard = await blobs.getDirectoryHandle(hash.slice(0, 2), { create: true });
    const blob = await shard.getFileHandle(hash, { create: true });
    const blobWriter = await blob.createWritable();
    await blobWriter.write(bytes);
    await blobWriter.close();
    manifest.files[${JSON.stringify(path)}] = { hash, size: bytes.length, mtime: Date.now() };
    manifest.revision++;
    const writer = await file.createWritable();
    await writer.write(JSON.stringify(manifest));
    await writer.close();
  })`);
  const tab = await open();
  assert.equal(await chooseFile(tab, path), 'first\nsecond\nthird\n');
  await click(tab, '#unlock-file');
  await setFilter(tab, '#file-preview', 'updated first\nsecond\nthird\n');
  await click(tab, '#save-file');
  await waitFor('mixed line endings save', () => evaluate(tab,
    "document.querySelector('#file-status').textContent.startsWith('Saved src/line-endings.txt')"));
  const saved = await evaluate(tab, `(async () => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('byok-agent-demo-openai');
    const manifest = JSON.parse(await (await (await workspace.getFileHandle('manifest')).getFile()).text());
    const { hash } = manifest.files[${JSON.stringify(path)}];
    const blobs = await workspace.getDirectoryHandle('blob');
    const shard = await blobs.getDirectoryHandle(hash.slice(0, 2));
    const file = await (await shard.getFileHandle(hash)).getFile();
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await file.arrayBuffer());
  })()`);
  assert.equal(saved, '\uFEFFupdated first\r\nsecond\nthird\r\n');
  console.log('PASS manual edit preserves the UTF-8 BOM and unchanged mixed line endings');
}

async function runComposer() {
  const tab = await open();
  const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, tab);
  const visiblePanels = () => evaluate(tab, `[...document.querySelectorAll('.pane')]
    .filter(pane => getComputedStyle(pane).display !== 'none').map(pane => pane.id)`);
  const fits = () => evaluate(tab, `document.documentElement.scrollHeight === innerHeight
    && document.documentElement.scrollWidth === innerWidth`);
  await viewport(1366, 900);
  assert.deepEqual(await visiblePanels(), ['files-pane', 'editor-pane', 'agent-pane']);
  assert.equal(await fits(), true);
  await viewport(1024, 768);
  assert.deepEqual(await visiblePanels(), ['editor-pane']);
  await viewport(390, 844);
  await switchPanel(tab, 'files');
  assert.deepEqual(await visiblePanels(), ['files-pane']);
  assert.equal(await chooseFile(tab, 'src/a.js'), 'export const answer = 42;\n');
  assert.deepEqual(await visiblePanels(), ['editor-pane']);
  await switchPanel(tab, 'agent');
  assert.deepEqual(await visiblePanels(), ['agent-pane']);
  assert.equal(await fits(), true);
  assert.equal(await evaluate(tab, `(() => {
    const dialog = document.querySelector('#settings-dialog');
    return !dialog.open && dialog.contains(document.querySelector('#provider-key'));
  })()`), true);

  await setFilter(tab, '#agent-prompt', '   ');
  assert.equal(await evaluate(tab, "document.querySelector('#run').disabled"), true);
  await setFilter(tab, '#agent-prompt', '');
  await evaluate(tab, `{
    const response = document.querySelector('#result');
    new MutationObserver(() => {
      const status = document.querySelector('#status').textContent;
      if (response.textContent && status === 'Reading workspace…') response.dataset.streamed = 'true';
    }).observe(response, { childList: true });
  }`);
  const request = 'List the files in this workspace.\nSummarize the root entries.';
  await sendPrompt(tab, request, 'Meta');
  assert.match((await finished(tab)).result, /"name":"src"/);
  assert.equal(await evaluate(tab, "document.querySelector('#sent-prompt').textContent"), request);
  assert.equal(await evaluate(tab, "document.querySelector('#result').dataset.streamed"), 'true');

  // Shift+Enter is a new line, not a send; plain Enter sends.
  await sendPrompt(tab, 'A draft that stays', 'Shift');
  await sleep(400);
  assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').value"), 'A draft that stays', 'Shift+Enter keeps the draft');
  assert.equal(await evaluate(tab, "document.querySelector('#sent-prompt').textContent"), request, 'and sends nothing');
  await evaluate(tab, "document.querySelector('#agent-prompt').value = ''");
  await sendPrompt(tab, 'List the files.', 'None');
  assert.match((await finished(tab)).result, /"name":"src"/);
  assert.equal(await evaluate(tab, "document.querySelector('#sent-prompt').textContent"), 'List the files.', 'plain Enter sends');
  providerDown = true;
  await sendPrompt(tab, request);
  assert.equal((await finished(tab)).status, 'Agent failed');
  assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').value"), request);
  assert.equal(await evaluate(tab, "document.querySelector('#run').textContent"), 'Retry');
  providerDown = false;
  await click(tab, '#run');
  assert.match((await finished(tab)).result, /"name":"src"/);

  for (const mode of ['ask', 'plan']) {
    await setMode(tab, mode);
    await sendPrompt(tab, 'Edit src/a.js and change the answer to 43.');
    const blocked = await finished(tab);
    assert.equal(blocked.revision, 1);
    assert.equal(blocked.reviewing, false);
    assert.match(blocked.result, /not found|only read|not available|unknown tool/i);
  }
  console.log('PASS Ask and Plan reject a model-requested write before review or a revision change');
  await propose(tab, 'edit');
  assert.match((await reviewed(tab)).diff, /\+export const answer = 43;/);
  assert.deepEqual(await visiblePanels(), ['editor-pane']);
  await click(tab, '#reject');
  assert.equal((await finished(tab)).revision, 1);
  await switchPanel(tab, 'agent');
  await selectOpenAI(tab);
  await click(tab, '#settings-dialog button');
  await setOffline(tab, true);
  await waitFor('offline composer', () => evaluate(tab, "document.querySelector('#connection').dataset.state === 'offline'"));
  await sendPrompt(tab, request);
  assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').value"), request);
  assert.equal(await evaluate(tab, "document.querySelector('#run').disabled"), true);
  await setOffline(tab, false);
  await waitFor('online composer', () => evaluate(tab, "!document.querySelector('#run').disabled"));
  console.log('PASS fullscreen and compact panels, composer shortcuts and streaming, provider retry, mobile review, and offline gating');
}

async function openCheckpoints(tab, revision) {
  await switchPanel(tab, 'files');
  await click(tab, '#open-checkpoints');
  await waitFor('checkpoint dialog loaded', () => evaluate(tab,
    `document.querySelector('#checkpoints-dialog').open
      && !document.querySelector('#close-checkpoints').disabled
      && document.querySelector('#checkpoints-current').textContent.endsWith('Revision ${revision}')`));
}

async function confirmCheckpoint(tab, revision) {
  await click(tab, '#apply-checkpoint');
  await waitFor('restore confirmation applied', () => evaluate(tab,
    `document.querySelector('#checkpoints-status').textContent.endsWith('as revision ${revision}.')`));
  await waitFor('checkpoint dialog idle', () => evaluate(tab, "!document.querySelector('#close-checkpoints').disabled"));
  await click(tab, '#close-checkpoints');
  assert.equal((await state(tab)).revision, revision);
}

async function runCheckpointsAndSyntax() {
  const first = await open();
  const path = 'src/a.js';
  const original = await chooseFile(first, path);
  const base = (await state(first)).revision;
  await waitFor('JavaScript tokens', () => evaluate(first,
    "document.querySelector('#code-highlight .hljs-keyword')?.textContent === 'export'"));
  await openCheckpoints(first, base);
  await setFilter(first, '#checkpoint-label', 'Before edit');
  await click(first, '#save-checkpoint');
  await waitFor('named checkpoint saved', () => evaluate(first,
    `document.querySelector('#checkpoint-revision').selectedOptions[0]?.textContent === 'r${base} · Before edit'`));
  assert.equal((await state(first)).revision, base);
  await waitFor('checkpoint dialog idle', () => evaluate(first, "!document.querySelector('#close-checkpoints').disabled"));
  await click(first, '#close-checkpoints');
  await switchPanel(first, 'editor');
  await click(first, '#unlock-file');
  const firstEdit = 'export const label = "highlight";\n// <script data-test>Example</script>\n';
  await setFilter(first, '#file-preview', firstEdit);
  await waitFor('highlighted draft and escaped code', () => evaluate(first, `(() => {
    const layer = document.querySelector('#code-highlight');
    return !layer.hidden && layer.querySelector('.hljs-string')?.textContent === '"highlight"'
      && !layer.querySelector('script') && layer.textContent.includes('<script data-test>');
  })()`));
  await switchPanel(first, 'agent');
  await setMode(first, 'code');
  await setFilter(first, '#agent-prompt', 'Edit src/a.js.');
  assert.equal(await evaluate(first, "document.querySelector('#run').disabled"), true);
  await switchPanel(first, 'editor');
  await pressSaveShortcut(first, 'Control');
  await waitFor('edit saved with undo point', () => evaluate(first,
    "document.querySelector('#file-status').textContent.startsWith('Saved src/a.js')"));
  await openCheckpoints(first, base + 1);
  await click(first, '#undo-workspace');
  assert.equal(await evaluate(first, "document.querySelector('#confirm-checkpoint').hidden"), false);
  await click(first, '#cancel-checkpoint');
  assert.equal((await state(first)).revision, base + 1);
  await click(first, '#undo-workspace');

  const second = await open();
  assert.equal(await chooseFile(second, path), firstEdit);
  await click(second, '#unlock-file');
  const secondEdit = 'export const label = "another tab";\n';
  await setFilter(second, '#file-preview', secondEdit);
  await pressSaveShortcut(second, 'Control');
  await waitFor('second tab save', async () => (await state(second)).revision === base + 2);
  await click(first, '#apply-checkpoint');
  await waitFor('stale undo refused and checkpoint history reloaded', () => evaluate(first,
    `document.querySelector('#checkpoints-status').textContent.startsWith('Workspace changed')
      && document.querySelector('#checkpoints-current').textContent.endsWith('Revision ${base + 2}')`));

  await click(first, '#undo-workspace');
  await confirmCheckpoint(first, base + 3);
  assert.equal(await chooseFile(first, path), firstEdit);
  await openCheckpoints(first, base + 3);
  await evaluate(first, `{
    const picker = document.querySelector('#checkpoint-revision');
    picker.value = '${base}';
    picker.dispatchEvent(new Event('change'));
  }`);
  await click(first, '#restore-checkpoint');
  await confirmCheckpoint(first, base + 4);
  const reopened = await open();
  assert.equal(await chooseFile(reopened, path), original);
  assert.equal((await state(reopened)).revision, base + 4);
  console.log('PASS syntax viewing and live editing, dirty draft protection, saved checkpoint, stale undo, and restart readback');
}

async function runOfflineReload() {
  const tab = await open();
  await waitFor('workspace controlled by service worker', () => evaluate(tab, 'Boolean(navigator.serviceWorker.controller)'));
  await send('Page.enable', {}, tab);
  const appManifest = await send('Page.getAppManifest', {}, tab);
  assert.equal(appManifest.url.endsWith('/manifest.webmanifest'), true, 'app manifest linked');
  assert.deepEqual(appManifest.errors, [], 'app manifest parses cleanly');
  const installability = await send('Page.getInstallabilityErrors', {}, tab);
  assert.deepEqual(installability.installabilityErrors, [], `Chrome installability errors: ${JSON.stringify(installability.installabilityErrors)}`);
  const manifest = await evaluate(tab, `(async () => {
    const link = document.querySelector('link[rel=manifest]');
    const manifest = await fetch(link.href).then(response => response.json());
    return { start: new URL(manifest.start_url, link.href).href, display: manifest.display };
  })()`);
  assert.deepEqual(manifest, { start: url.href, display: 'standalone' });
  const before = await state(tab);
  await setOffline(tab, true);
  await waitFor('workspace connection lost', () => evaluate(tab, '!navigator.onLine'));
  await evaluate(tab, 'window.beforeOfflineReload = true');
  await send('Page.enable', {}, tab);
  await send('Page.reload', {}, tab);
  await waitFor('offline workspace reloaded', () => evaluate(tab, `location.href === ${JSON.stringify(url.href)}
    && !window.beforeOfflineReload && navigator.serviceWorker.controller
    && document.querySelector('#status')?.textContent === 'Ready'
    && document.querySelector('#connection')?.dataset.state === 'offline'`));
  assert.equal((await state(tab)).revision, before.revision);
  assert.equal(await evaluate(tab, "document.querySelector('#file-preview').value"), 'export const answer = 42;\n');
  await waitFor('syntax highlighting loaded offline', () => evaluate(tab,
    "document.querySelector('#code-highlight .hljs-keyword')?.textContent === 'export'"));
  await setOffline(tab, false);
  const mobile = await open();
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, mobile);
  await send('Page.reload', {}, mobile);
  await waitFor('mobile standalone launch ready', () => evaluate(mobile,
    "document.querySelector('#status')?.textContent === 'Ready' && matchMedia('(max-width: 60rem)').matches"));
  assert.equal(await evaluate(mobile, `(async () => {
    const link = document.querySelector('link[rel=manifest]');
    const manifest = await fetch(link.href).then(response => response.json());
    return manifest.display === 'standalone' && new URL(manifest.start_url, link.href).href === ${JSON.stringify(url.href)};
  })()`), true);
  console.log('PASS standalone manifest targets the studio and the OPFS workspace reopens after an offline reload; mobile viewport launches');
}

const previewSessions = new Map();
async function inspectPreview(tab, expression) {
  let frameId;
  try {
    const { root } = await send('DOM.getDocument', {}, tab);
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#preview-stage iframe' }, tab);
    if (!nodeId) return false;
    ({ node: { frameId } } = await send('DOM.describeNode', { nodeId }, tab));
  } catch (error) {
    // The frame was replaced between the two protocol calls.
    if (/Could not find node with given id|Cannot find context/i.test(error.message)) return false;
    throw error;
  }
  if (!frameId) return false;
  try {
    let inspection = previewSessions.get(tab);
    if (inspection?.frameId !== frameId) {
      // Chrome can place the opaque sandbox in its own target.
      const { targetInfos } = await send('Target.getTargets', {});
      const remote = targetInfos.find((target) => target.type === 'iframe' && target.targetId === frameId);
      if (remote && remote.url !== 'about:srcdoc') return false;
      if (!remote) {
        const { frameTree } = await send('Page.getFrameTree', {}, tab);
        if (!frameTree.childFrames?.some(({ frame }) => frame.id === frameId && frame.url === 'about:srcdoc')) return false;
      }
      const { sessionId } = remote ? await send('Target.attachToTarget', { targetId: frameId, flatten: true }) : { sessionId: tab };
      const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: 'preview-observer' }, sessionId);
      inspection = { frameId, sessionId, executionContextId };
      previewSessions.set(tab, inspection);
    }
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, contextId: inspection.executionContextId, returnByValue: true,
    }, inspection.sessionId);
    if (exceptionDetails) throw new Error('Preview inspection failed');
    return result.value;
  } catch (error) {
    if (!/Cannot find context|Frame with the given id is not found|No target with given id|Session with given id not found/i.test(error.message)) throw error;
    previewSessions.delete(tab);
    return false;
  }
}

function previewRevision(tab, revision) {
  return waitFor(`preview at saved revision ${revision}`, async () => {
    const current = await evaluate(tab, `({
      summary: document.querySelector('#preview-summary').textContent.split(' · ')[0],
      status: document.querySelector('#preview-status').textContent,
      frame: Boolean(document.querySelector('#preview-stage iframe')),
    })`);
    if (!current.frame && current.status && current.status !== 'Reading saved page…') throw new Error(current.status);
    return current.frame && current.summary === `Saved r${revision}`;
  });
}

async function seedPreviewFiles(tab, files) {
  await evaluate(tab, `navigator.locks.request('byok-ws:byok-agent-preview-sample', async () => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('byok-agent-preview-sample');
    const file = await workspace.getFileHandle('manifest');
    const manifest = JSON.parse(await (await file.getFile()).text());
    const blobs = await workspace.getDirectoryHandle('blob');
    for (const [path, base64] of Object.entries(${JSON.stringify(files)})) {
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      const directory = await blobs.getDirectoryHandle(hash.slice(0, 2), { create: true });
      const blob = await directory.getFileHandle(hash, { create: true });
      const writer = await blob.createWritable();
      await writer.write(bytes);
      await writer.close();
      manifest.files[path] = { hash, size: bytes.length, mtime: Date.now() };
    }
    manifest.revision++;
    const writer = await file.createWritable();
    await writer.write(JSON.stringify(manifest));
    await writer.close();
  })`);
}

// ---- Session event log (Phase A) ----
const readLog = (tab) => evaluate(tab, `new Promise((resolve, reject) => {
  const open = indexedDB.open('studio-sessions');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const sessions = db.transaction('sessions').objectStore('sessions').getAll();
    sessions.onsuccess = () => {
      const latest = sessions.result.sort((a, b) => b.createdAt - a.createdAt)[0];
      const events = db.transaction('events').objectStore('events').getAll();
      events.onsuccess = () => {
        db.close();
        resolve({ sessionId: latest.id, sessions: sessions.result.length,
          events: events.result.filter((e) => e.sessionId === latest.id).sort((a, b) => a.seq - b.seq) });
      };
    };
  };
})`);
const sessionText = (tab) => evaluate(tab, "document.querySelector('#session-info').textContent");
async function reloadReady(tab, expected = 'Ready') {
  await send('Page.enable', {}, tab);
  // The old document can still answer after the reload request and may already show the expected status.
  await evaluate(tab, 'window.__beforeReload = true');
  await send('Page.reload', {}, tab);
  await waitFor('reloaded workspace and session', () => evaluate(tab,
    `!window.__beforeReload && [${JSON.stringify(expected)}, 'Session unavailable'].includes(document.querySelector('#status')?.textContent)
      && !/Opening/.test(document.querySelector('#session-info')?.textContent ?? 'Opening')`));
}
async function sendText(tab, text, mode = 'ask') {
  await setMode(tab, mode);
  await evaluate(tab, `{
    const prompt = document.querySelector('#agent-prompt');
    prompt.value = ${JSON.stringify(text)};
    prompt.dispatchEvent(new Event('input'));
    document.querySelector('#run').click();
  }`);
}

// Searchable list boxes (src/ui/combobox.ts), driven like a user: open, type to filter, press an option.
const comboOptions = (tab, id) => evaluate(tab, `(() => {
  const input = document.getElementById(${JSON.stringify(id)});
  input.focus(); input.dispatchEvent(new Event('click'));
  return [...document.getElementById(input.getAttribute('aria-controls')).querySelectorAll('[role=option]')].map((li) => li.dataset.value);
})()`);
const comboChoose = (tab, id, value) => evaluate(tab, `(() => {
  const input = document.getElementById(${JSON.stringify(id)});
  input.focus(); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input'));
  const li = [...document.getElementById(input.getAttribute('aria-controls')).querySelectorAll('[role=option]')].find((o) => o.dataset.value === ${JSON.stringify(value)});
  if (!li) throw new Error('no option ' + ${JSON.stringify(value)});
  li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  document.activeElement?.blur();
})()`);
const comboChips = (tab, id) => evaluate(tab, `[...document.getElementById(${JSON.stringify(id)}).closest('.combo').querySelectorAll('.combo-chip button')].map((b) => b.dataset.remove)`);
const comboRemoveChip = (tab, id, value) => evaluate(tab, `document.getElementById(${JSON.stringify(id)}).closest('.combo').querySelector('button[data-remove=${JSON.stringify(value)}]').click()`);

async function runProviders() {
  const tab = await open(url.href, NEEDS_KEY);
  const pick = async (value) => {
    await evaluate(tab, `{ const p = document.querySelector('#provider'); p.value = ${JSON.stringify(value)}; p.dispatchEvent(new Event('change')); }`);
    // A real provider without a key is never shown as Ready.
    await waitFor('workspace ready', () => evaluate(tab, `(() => {
      const needsKey = !document.querySelector('#provider-key').value.trim();
      return document.querySelector('#status').textContent === (needsKey ? ${JSON.stringify(NEEDS_KEY)} : 'Ready');
    })()`));
  };
  const fill = (selector, text) => evaluate(tab, `{ const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input')); }`);
  const visible = (selector) => evaluate(tab, `!document.querySelector(${JSON.stringify(selector)}).closest('[hidden]') && !document.querySelector(${JSON.stringify(selector)}).hidden`);
  // The page answers every provider request itself with a 401, and records where the request was going.
  const installStub = () => evaluate(tab, `{
    window.__calls = [];
    const real = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin === location.origin || request.url.startsWith('http://127.0.0.1')) return real(input, init);
      const headers = {};
      request.headers.forEach((value, name) => { headers[name.toLowerCase()] = name === 'authorization' || name === 'x-api-key' ? 'present' : value; });
      if (request.method === 'GET' && request.url.includes('/models/') && request.url.endsWith('/endpoints')) {
        return new Response(JSON.stringify({ data: { endpoints: [
          { provider_name: 'DeepInfra', tag: 'deepinfra/fp8', pricing: { prompt: '0.00000002', completion: '0.0000001' }, supported_parameters: ['tools'] },
          { provider_name: 'Together', tag: 'together', supported_parameters: ['tools'] },
          { provider_name: 'Relace', tag: 'relace', supported_parameters: ['tools'] } ] } }), { status: 200 });
      }
      if (request.method !== 'POST') return new Response('{}', { status: 404 });
      window.__calls.push({ url: request.url, headers, body: await request.clone().text() });
      return new Response(JSON.stringify({ error: { message: 'bad key', type: 'authentication_error' } }), { status: 401, headers: { 'content-type': 'application/json' } });
    };
  }`);
  await installStub();
  await click(tab, '#open-settings');

  const cases = [
    { value: 'openai', label: 'OpenAI', host: 'api.openai.com', model: 'gpt-4.1-mini' },
    { value: 'anthropic', label: 'Anthropic', host: 'api.anthropic.com', model: 'claude-sonnet-5-5' },
    { value: 'openrouter', label: 'OpenRouter', host: 'openrouter.ai', model: 'anthropic/claude-sonnet-5.5' },
  ];
  for (const c of cases) {
    await pick(c.value);
    assert.equal(await evaluate(tab, "document.querySelector('#provider-key-label').textContent"), `${c.label} API key`);
    assert.equal(await evaluate(tab, "!document.querySelector('#provider-fields').hidden"), true);
    assert.equal(await evaluate(tab, "!document.querySelector('#provider-model-field').hidden"), true, `${c.value} has a model field`);
    assert.ok((await comboOptions(tab, 'provider-model')).length > 3, 'the model list is filled from the catalog');
    assert.equal(await evaluate(tab, "document.querySelector('#provider-model').value"), c.model, 'the default model is selected');
    assert.equal(await evaluate(tab, "!document.querySelector('#provider-routing-field').hidden"), c.value === 'openrouter', 'only OpenRouter offers provider routing');
    assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), '', 'a provider with no key starts empty');
    // Without a key the line above the prompt says so, names the model, and Send explains itself.
    assert.equal(await evaluate(tab, "document.querySelector('#agent-hint').dataset.state"), 'needs-key');
    assert.match(await evaluate(tab, "document.querySelector('#agent-hint .hint-note').textContent"), new RegExp(`Add your ${c.label} API key`));
    assert.match(await evaluate(tab, "document.querySelector('#model-chip').textContent"), new RegExp(`^${c.label} · ${c.model.replace(/[.]/g, '\\.')}`));
    assert.match(await evaluate(tab, "document.querySelector('#run').title"), /API key in Settings first/);
    assert.equal(await evaluate(tab, "document.querySelector('#status').dataset.state"), 'needs-key');
    assert.equal(await evaluate(tab, "!document.querySelector('#add-key').hidden && document.querySelector('#run').hidden"), true, 'Add API key takes the place of Send');
    await fill('#provider-key', 'sk-fake-' + c.value);
    assert.equal(await evaluate(tab, "document.querySelector('#agent-hint').dataset.state"), '', 'typing the key clears the warning');
    assert.equal(await evaluate(tab, "document.querySelector('#agent-hint .hint-note').textContent"), '');
    assert.match(await evaluate(tab, "document.querySelector('#run').title"), /^Send \(Enter; Shift\+Enter/);
    assert.equal(await evaluate(tab, "document.querySelector('#status').textContent"), 'Ready');
    assert.equal(await evaluate(tab, "document.querySelector('#add-key').hidden && !document.querySelector('#run').hidden"), true);
    await switchPanel(tab, 'agent').catch(() => undefined);
    await evaluate(tab, 'window.__calls.length = 0');
    await sendText(tab, 'List the files.', 'ask');
    const done = await finished(tab);
    assert.equal(done.status, 'Agent failed');
    // The failure shows right above the prompt, in red, and is announced politely to screen readers.
    assert.equal(await evaluate(tab, "document.querySelector('#run-form #status').dataset.state"), 'error');
    assert.equal(await evaluate(tab, "document.querySelector('#status').getAttribute('aria-live')"), 'polite');
    assert.match(done.result, new RegExp(`${c.label} request failed \\(HTTP 401\\)`));
    const calls = await evaluate(tab, 'window.__calls');
    assert.ok(calls.length >= 1, 'the request went out');
    assert.equal(new URL(calls[0].url).host, c.host);
    assert.ok(calls[0].headers['x-api-key'] === 'present' || calls[0].headers.authorization === 'present', 'the key is sent as an auth header');
    if (c.value === 'anthropic') assert.equal(calls[0].headers['anthropic-dangerous-direct-browser-access'], 'true');
    const log = JSON.stringify((await readLog(tab)).events);
    assert.ok(!log.includes('sk-fake-'), 'the key is never written to the session log');
    assert.equal(calls.length, 1, 'a 401 is not retried');
    console.log(`PASS ${c.label}: fields, request target and auth, key kept out of the log`);
  }

  // Keys of several providers are held at once: switching away and back restores them, and none is stored on disk.
  await pick('openai');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), 'sk-fake-openai');
  assert.match(await evaluate(tab, "document.querySelector('#provider-saved').textContent"), /Anthropic.*OpenRouter|OpenRouter.*Anthropic/);
  assert.deepEqual(await evaluate(tab, "[...document.querySelector('#provider').options].map((o) => o.value)"), ['openai', 'anthropic', 'openrouter'], 'there is no mock option');
  await pick('anthropic');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), 'sk-fake-anthropic');
  const stored = await evaluate(tab, `(async () => {
    // Reads every record of every IndexedDB database, plus local and session storage and the OPFS manifest names.
    let dump = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise((resolve, reject) => { const r = indexedDB.open(name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      for (const store of db.objectStoreNames) {
        const rows = await new Promise((resolve, reject) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        dump += JSON.stringify(rows);
      }
      db.close();
    }
    const keyDb = await new Promise((resolve, reject) => { const r = indexedDB.open('studio-keys'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const keyRows = await new Promise((resolve) => { const r = keyDb.transaction('keys').objectStore('keys').count(); r.onsuccess = () => resolve(r.result); });
    keyDb.close();
    return { size: dump.length, leaked: dump.includes('sk-fake-'), keyRows };
  })()`);
  assert.ok(stored.size > 1000, 'the scan really read the stored session data');
  assert.equal(stored.leaked, false, 'no key is stored as plain text anywhere');
  assert.equal(stored.keyRows, 3, 'all three keys are saved, as ciphertext');
  await sendText(tab, 'Echo sk-fake-openai please', 'ask');
  assert.equal((await finished(tab)).status, 'Remove the API key from your request', 'another provider key typed into a request is blocked too');
  console.log('PASS keys of several providers are kept, switch with the provider and are saved only encrypted');

  // A reload keeps the keys; Remove saved keys forgets them for good.
  await sleep(500);
  await reloadReady(tab);
  await installStub();
  await click(tab, '#open-settings');
  await pick('anthropic');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), 'sk-fake-anthropic', 'the key is back after a reload');
  await pick('openrouter');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), 'sk-fake-openrouter');
  await sendText(tab, 'Echo sk-fake-openai please', 'ask');
  assert.equal((await finished(tab)).status, 'Remove the API key from your request', 'restored keys are still guarded');
  await evaluate(tab, `{
    const clear = IDBObjectStore.prototype.clear;
    IDBObjectStore.prototype.clear = function () {
      if (this.name !== 'keys') return clear.call(this);
      IDBObjectStore.prototype.clear = clear;
      this.transaction.abort();
      throw new Error('Injected transaction failure');
    };
  }`);
  await click(tab, '#forget-keys');
  await waitFor('failed deletion is visible', () => evaluate(tab, "document.querySelector('#credential-status').textContent.includes('Could not remove') && !document.querySelector('#forget-keys').disabled"));
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), 'sk-fake-openrouter');
  await click(tab, '#forget-keys');
  await waitFor('device deletion confirmed', () => evaluate(tab, "document.querySelector('#credential-status').textContent.includes('removed from this device')"));
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), '');
  assert.equal(await evaluate(tab, "!document.querySelector('#add-key').hidden && document.querySelector('#run').hidden"), true, 'removing the saved keys brings Add API key back at once');
  await reloadReady(tab, NEEDS_KEY);
  await installStub();
  await click(tab, '#open-settings');
  await pick('anthropic');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-key').value"), '', 'nothing comes back after Remove saved keys');
  assert.equal(await evaluate(tab, "document.querySelector('#forget-keys').hidden"), true);
  for (const [value, text] of [['openai', 'sk-fake-openai'], ['anthropic', 'sk-fake-anthropic'], ['openrouter', 'sk-fake-openrouter']]) { await pick(value); await fill('#provider-key', text); }
  console.log('PASS keys survive a reload and Remove saved keys forgets them');

  // Load models: the provider's list is intersected with the catalog.
  await pick('anthropic');
  await evaluate(tab, `{
    const real = window.fetch;
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('https://api.anthropic.com/v1/models')) {
        window.__listed = { url, key: init.headers['x-api-key'] };
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-5-5' }, { id: 'claude-made-up' }] }), { status: 200 });
      }
      return real(input, init);
    };
  }`);
  await click(tab, '#load-models');
  await waitFor('models loaded', () => evaluate(tab, "/models for this key/.test(document.querySelector('#models-status').textContent)"));
  assert.deepEqual(await comboOptions(tab, 'provider-model'), ['claude-haiku-5-5', 'claude-sonnet-5-5']);
  assert.match(await evaluate(tab, "document.querySelector('#models-status').textContent"), /2 models for this key · 1 more cannot be used here/);
  assert.equal((await evaluate(tab, 'window.__listed')).key, 'sk-fake-anthropic');
  await comboChoose(tab, 'provider-model', 'claude-haiku-5-5');
  assert.match(await evaluate(tab, "document.querySelector('#agent-hint').textContent"), /Anthropic · claude-haiku-5-5/);
  console.log('PASS Load models lists what the key can use and the picked model shows in the composer');

  // A model OpenRouter offers but the catalog lacks becomes selectable after Load models, and the request carries it.
  await pick('openrouter');
  await evaluate(tab, `{
    const prior = window.fetch;
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('https://openrouter.ai/api/v1/models/user')) {
        return new Response(JSON.stringify({ data: [
          { id: 'deepseek/deepseek-v4.1-flash-1214', name: 'DeepSeek: DeepSeek V4.1 Flash 1214', context_length: 1050000,
            pricing: { prompt: '0.00000002', completion: '0.0000001' }, top_provider: { max_completion_tokens: 65536 },
            supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
          { id: 'deepseek/deepseek-chat' } ] }), { status: 200 });
      }
      return prior(input, init);
    };
  }`);
  await click(tab, '#load-models');
  await waitFor('openrouter models loaded', () => evaluate(tab, "/models for this key/.test(document.querySelector('#models-status').textContent)"));
  assert.deepEqual((await comboOptions(tab, 'provider-model')).filter((id) => id.startsWith('deepseek/')), ['deepseek/deepseek-chat', 'deepseek/deepseek-v4.1-flash-1214']);
  await comboChoose(tab, 'provider-model', 'deepseek/deepseek-v4.1-flash-1214');
  assert.match(await evaluate(tab, "document.querySelector('#agent-hint').textContent"), /deepseek-v4\.1-flash-1214/);
  await evaluate(tab, 'window.__calls.length = 0');
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  assert.equal(JSON.parse((await evaluate(tab, 'window.__calls'))[0].body).model, 'deepseek/deepseek-v4.1-flash-1214');
  assert.match(await evaluate(tab, "document.querySelector('#context-info').textContent"), /\/ (1\.05|1)M/, 'the context indicator uses the listed window');
  console.log('PASS a model missing from the catalog is selectable after Load models and reaches the request');

  // The write that closes a turn in the log fails once. The tab must go on from what storage holds, not from the session as it was before that turn.
  const userMessages = async () => (await readLog(tab)).events.filter((event) => event.type === 'user/message').length;
  const loggedBefore = await userMessages();
  await evaluate(tab, `(() => {
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (row, ...rest) {
      const request = add.call(this, row, ...rest);
      if (row?.type === 'turn/end') {
        IDBObjectStore.prototype.add = add;
        queueMicrotask(() => { try { this.transaction.abort(); } catch { /* already aborted */ } });
      }
      return request;
    };
  })()`);
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  assert.match(await sessionText(tab), /^Session log failed: /, 'the failed write is reported');
  await evaluate(tab, 'window.__calls.length = 0');
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  // Every provider request in this suite is answered with a 401, so a turn that ran is one whose request was sent.
  assert.equal((await evaluate(tab, 'window.__calls')).length, 1, 'the next turn reaches the provider');
  assert.match(await sessionText(tab), /^Session · \d+ turns$/, 'and its log write succeeds');
  assert.equal(await userMessages(), loggedBefore + 2, 'both requests are in the log');
  assert.equal((await readLog(tab)).events.at(-1).type, 'turn/end', 'the log ends with a closed turn');
  console.log('PASS a failed log write at the end of a turn does not break the next turn');

  // Storage is full from the end of a turn on, so the session cannot be loaded again either. The tab keeps it and tries again with each request.
  await evaluate(tab, `(() => {
    const add = IDBObjectStore.prototype.add;
    let full = false;
    window.__freeStorage = () => { IDBObjectStore.prototype.add = add; };
    IDBObjectStore.prototype.add = function (row, ...rest) {
      const request = add.call(this, row, ...rest);
      full ||= row?.type === 'turn/end';
      if (full) queueMicrotask(() => { try { this.transaction.abort(); } catch { /* already aborted */ } });
      return request;
    };
  })()`);
  const own = await evaluate(tab, "sessionStorage.getItem('studio-session')");
  const owned = () => evaluate(tab, `navigator.locks.query().then(({ held }) => held.some(({ name }) => name === 'studio-session:${own}'))`);
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  assert.match(await sessionText(tab), /^Session log failed: /);
  assert.equal(await owned(), true, 'the tab still owns its session');
  await evaluate(tab, 'window.__calls.length = 0');
  await sendText(tab, 'Read the file src/a.js.', 'ask');
  await waitFor('refused while storage is full', async () => (await state(tab)).status.startsWith('Session storage unavailable: '));
  assert.deepEqual(await evaluate(tab, "[document.querySelector('#agent-prompt').value, document.querySelector('#run').disabled, window.__calls.length]"),
    ['Read the file src/a.js.', false, 0], 'nothing is sent, and the request can be sent again');
  await evaluate(tab, "window.__freeStorage(); document.querySelector('#run').click()");
  await waitFor('sent after storage was freed', async () => (await evaluate(tab, 'window.__calls')).length === 1);
  await finished(tab);
  assert.match(await sessionText(tab), /^Session · \d+ turns$/);
  assert.equal(await userMessages(), loggedBefore + 4, 'both requests are in the log');
  assert.equal((await readLog(tab)).events.at(-1).type, 'turn/end');
  assert.equal(await evaluate(tab, "sessionStorage.getItem('studio-session')"), own, 'it is still the same conversation');
  console.log('PASS after storage was full at the end of a turn the next request is sent as soon as there is space');

  // OpenRouter: pick the model first, then restrict it to some of the companies that serve it.
  const body = async () => JSON.parse((await evaluate(tab, 'window.__calls'))[0].body);
  const routingReady = () => waitFor('provider list', () => evaluate(tab, "/providers serve this model/.test(document.querySelector('#routing-status').textContent)"));
  await pick('openrouter');
  await fill('#provider-key', 'sk-fake-openrouter');
  await comboChoose(tab, 'provider-model', 'openai/gpt-4.1-mini');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-routing-field').hidden"), false);
  await routingReady();
  assert.deepEqual(await comboOptions(tab, 'provider-routing'), ['deepinfra', 'relace', 'together']);
  assert.match(await evaluate(tab, "document.querySelector('#provider-routing-list, [role=listbox]:not([hidden])')?.textContent ?? ''"), /DeepInfra · \$0\.02\/0\.1/, 'provider labels carry the price');
  await comboChoose(tab, 'provider-routing', 'deepinfra');
  await comboChoose(tab, 'provider-routing', 'together');
  assert.deepEqual((await comboChips(tab, 'provider-routing')).sort(), ['deepinfra', 'together']);
  assert.match(await evaluate(tab, "document.querySelector('#model-chip').textContent"), /OpenRouter · openai\/gpt-4\.1-mini · only deepinfra, together/, 'the line above the prompt shows the provider restriction');
  await evaluate(tab, 'window.__calls.length = 0');
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  let sent = await body();
  assert.equal(sent.model, 'openai/gpt-4.1-mini');
  assert.deepEqual(sent.provider.only, ['deepinfra', 'together'], 'the request is limited to the chosen providers');
  await comboRemoveChip(tab, 'provider-routing', 'deepinfra');
  await comboRemoveChip(tab, 'provider-routing', 'together');
  await evaluate(tab, 'window.__calls.length = 0');
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  sent = await body();
  assert.equal(sent.provider, undefined, 'no providers chosen leaves routing to OpenRouter');
  // The choice follows the model: a new model clears providers it does not have, and a reload keeps the rest.
  await comboChoose(tab, 'provider-routing', 'relace');
  await comboChoose(tab, 'provider-model', 'deepseek/deepseek-chat');
  await routingReady();
  assert.deepEqual(await comboChips(tab, 'provider-routing'), ['relace'], 'a provider that still serves the new model stays chosen');
  await sleep(500);
  await reloadReady(tab);
  await installStub();
  await click(tab, '#open-settings');
  await pick('openrouter');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-model').value"), 'deepseek/deepseek-chat', 'the model is back after a reload');
  await routingReady();
  assert.deepEqual(await comboChips(tab, 'provider-routing'), ['relace'], 'and so is the provider choice');
  console.log('PASS OpenRouter: model first, then only the chosen providers, kept across a reload');

  // A model name typed by the user, which no list knows, is kept, used, and saved.
  const typeModel = (name) => evaluate(tab, `(() => {
    const input = document.getElementById('provider-model');
    input.focus(); input.value = ${JSON.stringify(name)}; input.dispatchEvent(new Event('input'));
    input.blur();
  })()`);
  await typeModel('acme/brand-new-model');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-model').value"), 'acme/brand-new-model', 'leaving the box keeps the typed name');
  assert.match(await evaluate(tab, "document.querySelector('#models-status').textContent"), /Custom model.*128k context/);
  assert.match(await evaluate(tab, "document.querySelector('#model-chip').textContent"), /OpenRouter · acme\/brand-new-model · (only relace · )?custom model/, 'and flags a custom model');
  // The model line opens Settings at the right field; the composer controls are big enough to tap.
  await evaluate(tab, "document.querySelector('#settings-dialog').close()");
  await evaluate(tab, "document.querySelector('#model-chip').click()");
  assert.equal(await evaluate(tab, "document.querySelector('#settings-dialog').open"), true, 'the model line opens Settings');
  assert.equal(await evaluate(tab, "document.activeElement.id"), 'provider-model', 'focused on the model, since the key is there');
  await evaluate(tab, "document.querySelector('#settings-dialog').close()");
  await switchPanel(tab, 'agent').catch(() => undefined);
  // Stop is only shown during a run (measured in runComposerPane), as are Add API key and the examples in their own states.
  const sizes = await evaluate(tab, `Object.fromEntries(['#run', '#agent-mode', '#model-chip'].map((s) => [s, Math.round(document.querySelector(s).getBoundingClientRect().height)]))`);
  assert.equal(await shown(tab, '#stop'), false, 'no Stop while idle');
  assert.equal(await evaluate(tab, "document.querySelector('label[for=agent-mode]').offsetParent !== null && document.querySelector('label[for=agent-mode]').textContent"), 'Mode', 'the mode has a visible label');
  assert.match(await evaluate(tab, "document.querySelector('#send-shortcut').textContent"), /^Enter to send/);
  assert.equal(await evaluate(tab, "document.querySelector('#status').getBoundingClientRect().bottom <= document.querySelector('#agent-prompt').getBoundingClientRect().top"), true, 'the status sits directly above the prompt');
  // A long model name is shortened; it never squeezes the status into a second line or out of the pane.
  for (const width of [1280, 375]) {
    await viewportOf(tab, width, 800);
    for (const [text, oneLine] of [['Ready', true], ['就绪', true], ['Waiting for your answer', true], ['Ask AI requires the active agent workspace. Samples and restored copies are local only.', false]]) {
      const line = await evaluate(tab, `(() => {
        const status = document.querySelector('#status'); const chip = document.querySelector('#model-chip');
        const before = [status.textContent, chip.textContent];
        status.textContent = ${JSON.stringify(text)}; chip.textContent = 'OpenRouter · nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
        const box = (element) => element.getBoundingClientRect();
        const found = { lines: Math.round(box(status).height / parseFloat(getComputedStyle(status).lineHeight)), gap: box(chip).left - box(status).right,
          inside: box(chip).right <= box(document.querySelector('#run-form')).right, chip: box(chip).width };
        [status.textContent, chip.textContent] = before;
        return found;
      })()`);
      if (oneLine) assert.equal(line.lines, 1, `"${text}" stays on one line at ${width}px`);
      assert.ok(line.gap >= 0 && line.inside && line.chip >= 100, `status and model fit at ${width}px: ${JSON.stringify(line)}`);
    }
  }
  await viewportOf(tab, 1280, 800);
  for (const [selector, height] of Object.entries(sizes)) assert.ok(height >= 44, `${selector} is ${height}px tall, under 44px`);
  await click(tab, '#open-settings');
  await evaluate(tab, 'window.__calls.length = 0');
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  assert.equal((await body()).model, 'acme/brand-new-model', 'the typed name is what is requested');
  await sleep(500);
  await reloadReady(tab);
  await installStub();
  await click(tab, '#open-settings');
  await pick('openrouter');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-model').value"), 'acme/brand-new-model', 'the typed name is saved');
  await pick('anthropic');
  await typeModel('claude-next-9');
  assert.equal(await evaluate(tab, "document.querySelector('#provider-model').value"), 'claude-next-9', 'any provider takes a typed name');
  await evaluate(tab, 'window.__calls.length = 0');
  await sendText(tab, 'List the files.', 'ask');
  await finished(tab);
  assert.equal((await body()).model, 'claude-next-9');
  console.log('PASS a typed model name that no list knows is kept, requested and saved');
  await runFirstRun();
  await runLanguage();
}

// A browser that asks for Chinese starts in Chinese; a choice made in Settings wins from then on.
async function runLanguage() {
  const { browserContextId } = await send('Target.createBrowserContext', {});
  const needsKeyInChinese = '添加 API key 即可开始';
  const tab = await open(url.href, needsKeyInChinese, browserContextId, 'zh-CN');
  const page = () => evaluate(tab, `({
    lang: document.documentElement.lang, title: document.title, status: document.querySelector('#status')?.textContent,
    picker: document.querySelector('#language')?.value, note: document.querySelector('#language-note')?.textContent,
    sameDocument: Boolean(window.beforeLanguageChange),
  })`);
  const choose = (value) => evaluate(tab, `{ window.beforeLanguageChange = true; const p = document.querySelector('#language'); p.value = ${JSON.stringify(value)}; p.dispatchEvent(new Event('change')); }`);
  const loaded = (lang, status) => waitFor(`the app in ${lang}`, async () => {
    const now = await page().catch(() => undefined); // The page is between documents while it reloads.
    return now && !now.sameDocument && now.lang === lang && now.status === status;
  });

  assert.equal(await evaluate(tab, 'navigator.languages[0]'), 'zh-CN');
  assert.deepEqual(await page(), { lang: 'zh-CN', title: 'Coding Studio · 工作区', status: needsKeyInChinese, picker: 'system', note: '', sameDocument: false });

  // Not reloadReady: the old document already shows the expected status.
  const reload = async (lang, status) => {
    await evaluate(tab, 'window.beforeLanguageChange = true');
    await send('Page.reload', {}, tab);
    await loaded(lang, status);
  };
  await choose('en');
  await loaded('en', NEEDS_KEY);
  await reload('en', NEEDS_KEY);
  assert.deepEqual(await page(), { lang: 'en', title: 'Coding Studio · Workspace', status: NEEDS_KEY, picker: 'en', note: '', sameDocument: false });

  await setFilter(tab, '#agent-prompt', 'Not sent yet');
  await choose('zh-CN');
  await sleep(500);
  const kept = await page();
  assert.equal(kept.sameDocument, true, 'unsent text is not thrown away by a reload');
  assert.equal(kept.lang, 'en');
  assert.match(kept.note, /unsent text.*next time/);
  assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').value"), 'Not sent yet');
  await reload('zh-CN', needsKeyInChinese); // The choice applies on the next load.
  console.log('PASS the language follows the browser, the choice persists, and a reload never drops unsent text');
}

const pickProvider = async (tab, id, status) => {
  await evaluate(tab, `{ const p = document.querySelector('#provider'); p.value = ${JSON.stringify(id)}; p.dispatchEvent(new Event('change')); }`);
  await waitFor(`${id} selected`, async () => { const now = await state(tab); return now.ready && now.status === status; });
};
const viewportOf = (tab, width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, tab);
// Mode and Send share one row, and an empty session still has room to read.
async function assertCompactPane(tab, primary) {
  const layout = await evaluate(tab, `(() => {
    const box = (s) => document.querySelector(s).getBoundingClientRect().toJSON();
    return {
      mode: box('#agent-mode'), action: box(${JSON.stringify(primary)}), row: box('.run-actions'), pane: box('#agent-pane'),
      output: document.querySelector('.output-panel').clientHeight,
      meta: box('.composer-meta').height,
      sessionTops: ['#new-session', '#session-menu-button'].map((s) => Math.round(box(s).top)),
      overflow: document.querySelector('#agent-pane').scrollWidth - document.querySelector('#agent-pane').clientWidth,
      rows: document.querySelector('#agent-prompt').rows,
    };
  })()`);
  assert.ok(Math.abs(layout.mode.top - layout.action.top) < 2, `Mode and ${primary} share a row`);
  assert.ok(layout.row.height <= 48, `the actions row is ${layout.row.height}px tall`);
  assert.ok(layout.meta <= 48, `status and model share one row (${layout.meta}px)`);
  assert.ok(layout.action.right <= layout.pane.right, 'nothing is pushed out of the pane');
  assert.equal(layout.sessionTops[0], layout.sessionTops[1]);
  assert.equal(layout.overflow, 0);
  assert.equal(layout.rows, 2);
  assert.ok(layout.output >= 200, `conversation area is ${layout.output}px at 1280x720`);
}

async function runComposerPane() {
  const { browserContextId } = await send('Target.createBrowserContext', {});
  await setUpProvider(browserContextId);
  const tab = await open(url.href, 'Ready', browserContextId);
  await viewportOf(tab, 1280, 720);
  assert.equal(await shown(tab, '#output-empty'), true);
  await assertCompactPane(tab, '#run');

  // An example fills the prompt and waits for the user.
  const labels = await evaluate(tab, "[...document.querySelectorAll('#examples button')].map((b) => b.textContent)");
  assert.ok(labels.length >= 3);
  assert.ok(!labels.some((label) => /delete|move/i.test(label)), 'no destructive starter');
  assert.ok(await height(tab, '#examples button') >= 44);
  await click(tab, '#examples li:nth-child(3) button');
  assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').value"), 'Change the exported answer in src/a.js to 43.');
  assert.equal(await evaluate(tab, "document.querySelector('#agent-mode').value"), 'code', 'an editing example selects Code');
  assert.equal(await focused(tab), 'agent-prompt');
  await sleep(300);
  assert.equal(await evaluate(tab, "document.querySelector('#sent-prompt').hidden"), true, 'choosing an example sends nothing');
  assert.equal((await readLog(tab)).events.filter((event) => event.type === 'turn/start').length, 0);
  console.log('PASS an example request fills the prompt without sending it');

  // Stop takes the place of Send during a run, and focus follows.
  await setMode(tab, 'ask');
  await setFilter(tab, '#agent-prompt', 'Give a slow reply.');
  await evaluate(tab, "document.querySelector('#run').focus()");
  await pressKey(tab, 'Enter', 'Enter', 13);
  await waitFor('partial reply streaming', async () => /partial/.test((await state(tab)).result));
  assert.equal(await shown(tab, '#run'), false, 'Send is hidden during a run');
  assert.equal(await shown(tab, '#stop'), true);
  assert.ok(await height(tab, '#stop') >= 44);
  assert.equal(await focused(tab), 'stop', 'focus moves from Send to Stop');
  assert.equal(await shown(tab, '#output-empty'), false);
  await assertCompactPane(tab, '#stop');
  await pressKey(tab, 'Enter', 'Enter', 13);
  assert.equal((await finished(tab)).status, 'Stopped');
  assert.equal(await shown(tab, '#run'), true);
  assert.equal(await shown(tab, '#stop'), false);
  assert.equal(await focused(tab), 'agent-prompt', 'focus returns to the prompt');
  assert.equal(await shown(tab, '#output-empty'), false, 'a conversation replaces the empty state');
  await reloadReady(tab);
  assert.equal(await shown(tab, '#output-empty'), false, 'also when it is restored');
  await click(tab, '#new-session');
  await waitFor('empty state is back', () => shown(tab, '#output-empty'));
  console.log('PASS Stop replaces Send during a run and the empty state follows the conversation');

  // The session menu: keyboard open, Escape, outside click.
  assert.equal(await shown(tab, '#open-session-history'), false);
  await evaluate(tab, "document.querySelector('#session-menu-button').focus()");
  await pressKey(tab, 'Enter', 'Enter', 13);
  await waitFor('menu open', async () => (await menuState(tab)).expanded === 'true');
  assert.equal(await focused(tab), 'open-conversations');
  assert.equal(await shown(tab, '#export-session-log'), true);
  await pressKey(tab, 'Escape', 'Escape', 27);
  await waitFor('menu closed', async () => (await menuState(tab)).expanded === 'false');
  assert.equal(await focused(tab), 'session-menu-button', 'Escape returns focus');
  await click(tab, '#session-menu-button');
  await waitFor('menu open again', async () => (await menuState(tab)).open);
  const point = await evaluate(tab, "(() => { const r = document.querySelector('#agent-heading').getBoundingClientRect(); return { x: r.x + 4, y: r.y + 4 }; })()");
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, tab);
  await waitFor('outside click closes', async () => !(await menuState(tab)).open);
  await chooseSessionAction(tab, '#open-session-history');
  await waitFor('history dialog', () => evaluate(tab, "document.querySelector('#session-dialog').open"));
  await click(tab, '#close-session-dialog');
  await waitFor('focus back on the menu button', async () => (await focused(tab)) === 'session-menu-button');
  console.log('PASS the session menu opens, closes with Escape or an outside click, and returns focus');
}

// A first visit: no key anywhere.
async function runFirstRun() {
  const { browserContextId } = await send('Target.createBrowserContext', {});
  const tab = await open(url.href, NEEDS_KEY, browserContextId);
  await switchPanel(tab, 'agent');
  await viewportOf(tab, 1280, 720);
  const providerValue = () => evaluate(tab, "document.querySelector('#provider').value");
  const status = () => evaluate(tab, "({ text: document.querySelector('#status').textContent, state: document.querySelector('#status').dataset.state })");
  assert.equal(await evaluate(tab, "[...document.querySelector('#provider').options].some((o) => o.value === 'mock')"), false, 'no mock option');
  assert.equal(await providerValue(), 'openai');
  assert.deepEqual(await status(), { text: NEEDS_KEY, state: 'needs-key' });
  assert.equal(await evaluate(tab, "document.querySelector('#agent-hint').dataset.state"), 'needs-key');
  assert.equal(await shown(tab, '#run'), false);
  assert.equal(await shown(tab, '#add-key'), true);
  assert.equal(await evaluate(tab, "document.querySelector('#add-key').classList.contains('primary')"), true);
  assert.ok(await height(tab, '#add-key') >= 44);
  await assertCompactPane(tab, '#add-key');
  const prompts = [];
  for (let i = 0; i < await evaluate(tab, "document.querySelectorAll('#examples button').length"); i++) {
    await evaluate(tab, `document.querySelectorAll('#examples button')[${i}].click()`);
    prompts.push(await evaluate(tab, "document.querySelector('#agent-prompt').value"));
  }
  assert.ok(prompts.length >= 3 && prompts.every((text) => text.includes('src/a.js') && !/delete|move/i.test(text)), prompts.join(' | '));
  assert.equal(await evaluate(tab, "document.querySelector('#sent-prompt').hidden"), true);

  await click(tab, '#add-key');
  assert.equal(await evaluate(tab, "document.querySelector('#settings-dialog').open"), true);
  assert.equal(await focused(tab), 'provider-key');
  await send('Input.insertText', { text: 'sk-fake-first' }, tab);
  assert.deepEqual(await status(), { text: 'Ready', state: 'ready' });
  await setFilter(tab, '#provider-key', '');
  assert.deepEqual(await status(), { text: NEEDS_KEY, state: 'needs-key' });
  await setFilter(tab, '#provider-key', 'sk-fake-first');
  await click(tab, '#settings-dialog button');
  await waitFor('focus on the prompt', async () => (await focused(tab)) === 'agent-prompt');
  assert.equal(await shown(tab, '#add-key'), false);
  assert.equal(await shown(tab, '#run'), true);

  // The provider that has a saved key is chosen on the next visit.
  await setFilter(tab, '#provider-key', '');
  await evaluate(tab, `{ const p = document.querySelector('#provider'); p.value = 'anthropic'; p.dispatchEvent(new Event('change')); }`);
  await waitFor('Anthropic workspace', async () => (await status()).text === NEEDS_KEY);
  await setFilter(tab, '#provider-key', 'sk-fake-first-anthropic');
  await waitFor('key saved', () => evaluate(tab, "document.querySelector('#credential-status').textContent.includes('saved encrypted')"));
  await send('Page.enable', {}, tab);
  await send('Page.reload', {}, tab);
  await waitFor('Anthropic selected after reload', () => evaluate(tab,
    "document.querySelector('#provider')?.value === 'anthropic' && document.querySelector('#status').textContent === 'Ready'"));
  console.log('PASS a first visit offers no mock, asks for a key instead of showing Ready, and prefers a provider with a saved key');
}

async function runFeatures() {
  const tab = await open();
  const events = async () => (await readLog(tab)).events;
  const panelOpen = () => waitFor('ask panel', () => evaluate(tab, "!document.querySelector('#ask-panel').hidden"));
  const panelClosed = () => evaluate(tab, "document.querySelector('#ask-panel').hidden");
  const panelText = () => evaluate(tab, "document.querySelector('#ask-panel').textContent");
  const press = (label) => evaluate(tab, `[...document.querySelectorAll('#ask-panel button')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
  const typeAnswer = (text) => evaluate(tab, `{ const box = document.querySelector('#ask-panel textarea'); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input')); }`);
  const toolResults = (all) => all.filter((event) => event.type === 'tool/result').map((event) => event.data.message);
  const lastResultText = async () => JSON.stringify(toolResults(await events()).at(-1).content);

  // 1. The task list is one tool call, shown in the panel, kept in the log and restored after a reload.
  await sendText(tab, 'Please make a todo list now.', 'code');
  await finished(tab);
  const items = () => evaluate(tab, "[...document.querySelectorAll('#todo-list li')].map((li) => li.dataset.status + ':' + li.textContent)");
  const expectedTodos = ['completed:Read src/a.js', 'in_progress:Write the note', 'pending:Run the checks'];
  assert.deepEqual(await items(), expectedTodos);
  const written = (await events()).filter((event) => event.type === 'todo/write');
  assert.equal(written.length, 1);
  assert.equal(written[0].ignorable, true);
  await reloadReady(tab);
  assert.deepEqual(await items(), expectedTodos, 'the list survives a reload');
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  assert.equal(await evaluate(tab, "document.querySelector('#todo-list').hidden"), true, 'a new session starts with no list');
  console.log('PASS the task list is shown, logged and restored after a reload');

  // 2. A blocking question: options, typed answers, skip, Stop, and a reload while waiting.
  await sendText(tab, 'Please ask me a question.');
  await panelOpen();
  assert.match(await panelText(), /Which file should I change\?/);
  assert.equal(await evaluate(tab, "document.querySelectorAll('#ask-panel [data-option]').length"), 2);
  assert.match((await state(tab)).status, /Waiting for your answer/);
  await press('src/note.txt');
  await finished(tab);
  assert.match(await lastResultText(), /src\/note\.txt/);
  assert.equal(await panelClosed(), true);
  await sendText(tab, 'Please ask me a question.');
  await panelOpen();
  await typeAnswer('both files');
  await press('Send answer');
  await finished(tab);
  assert.match(await lastResultText(), /both files/);
  await sendText(tab, 'Please ask me a question.');
  await panelOpen();
  await press('Skip');
  await finished(tab);
  assert.match(await lastResultText(), /skipped/);
  await sendText(tab, 'Please ask me a question.');
  await panelOpen();
  await click(tab, '#stop');
  assert.equal((await finished(tab)).status, 'Stopped');
  assert.equal(await panelClosed(), true, 'Stop closes the question');
  await sendText(tab, 'Please ask me a question.');
  await panelOpen();
  await reloadReady(tab);
  assert.equal(await panelClosed(), true, 'a reload does not revive the question');
  const copyable = await evaluate(tab, "[...document.querySelectorAll('.earlier-turn')].map((turn) => [Boolean(turn.querySelector('.turn-result > .agent-text')), turn.querySelectorAll('.answer-actions button').length])");
  assert.ok(copyable.every(([answer, buttons]) => buttons === (answer ? 2 : 0)), 'an earlier turn has a copy and a download button when it has an answer: ' + JSON.stringify(copyable));
  assert.equal(new Set(copyable.map(([answer]) => answer)).size, 2, 'both kinds are there');
  assert.ok(toolResults(await events()).some((message) => message.details?.code === 'TOOL_OUTCOME_UNKNOWN'), 'the unanswered call is marked unknown');
  console.log('PASS ask_user_question blocks for options, typed answers and skip, and Stop or a reload ends it cleanly');

  // The conversation shows the question, the answer and short steps; tool data stays in the log, also after a reload.
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  await sendText(tab, 'Please offer me many options.');
  await panelOpen();
  assert.equal(await evaluate(tab, "document.querySelectorAll('#ask-panel [data-option]').length"), 8, 'nine options are refused, eight are offered');
  const copyState = () => evaluate(tab, "({ hidden: document.querySelector('#answer-actions').hidden, disabled: ['#copy-answer', '#download-answer'].map((id) => document.querySelector(id).disabled) })");
  assert.equal(JSON.stringify((await copyState()).disabled), '[true,true]', 'an unfinished answer cannot be taken');
  // Eight long options on a small phone: the panel scrolls, and Stop and Skip stay usable.
  await viewportOf(tab, 375, 600);
  await switchPanel(tab, 'agent');
  const small = await evaluate(tab, `(() => {
    const options = [...document.querySelectorAll('#ask-panel [data-option]')];
    const before = options.map((option) => option.textContent);
    for (const option of options) option.textContent = 'a rather long option '.repeat(6).trim();
    const panel = document.querySelector('#ask-panel').getBoundingClientRect();
    const skip = [...document.querySelectorAll('#ask-panel button')].at(-1);
    skip.scrollIntoView({ block: 'nearest' });
    const last = skip.getBoundingClientRect();
    const stop = document.querySelector('#stop').getBoundingClientRect();
    options.forEach((option, index) => { option.textContent = before[index]; });
    return { stop: stop.bottom <= innerHeight && stop.top >= panel.bottom, skip: last.top >= panel.top && last.bottom <= panel.bottom + 1, overflow: document.documentElement.scrollWidth - innerWidth, panel: panel.height };
  })()`);
  assert.ok(small.stop && small.skip && small.overflow <= 0 && small.panel >= 100, 'a long question fits a small screen: ' + JSON.stringify(small));
  await viewportOf(tab, 1280, 720);
  await press('geography');
  await finished(tab);
  const conversation = () => evaluate(tab, "[...document.querySelectorAll('#result p')].map((p) => (p.dataset.state ? p.dataset.state + ': ' : '') + p.textContent)");
  const expectedConversation = [
    'failed: Ask a question · Tool failed',
    'Which topic should the report cover?', 'Your answer: geography',
    'failed: Read src/missing.js · File not found', 'done: List /',
    'Here is the report.',
  ];
  assert.deepEqual(await conversation(), expectedConversation);
  assert.deepEqual(await copyState(), { hidden: false, disabled: [false, false] });
  await evaluate(tab, "window.__copied = []; Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => { window.__copied.push(text); } })");
  await click(tab, '#copy-answer');
  assert.deepEqual(await waitFor('answer copied', () => evaluate(tab, 'window.__copied.length && window.__copied')), ['Here is the report.'], 'steps and questions are not part of the answer');
  const logged = JSON.stringify(toolResults(await events()));
  assert.match(logged, /Validation failed/, 'the log keeps the full error');
  assert.match(logged, /entries/, 'the log keeps the tool data');
  await reloadReady(tab);
  assert.deepEqual(await conversation(), expectedConversation, 'a reload shows the same conversation');
  console.log('PASS the conversation shows answers, questions and short steps instead of tool data, also after a reload');

  // An answer is laid out from Markdown; nothing in it can run, load or leave the page by itself.
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  assert.equal((await copyState()).hidden, true, 'without an answer there is nothing to copy');
  assert.equal(await evaluate(tab, "document.querySelector('#download-session').disabled"), true, 'an empty session has nothing to download');
  await sendText(tab, 'Please format your answer.');
  await finished(tab);
  const layout = () => evaluate(tab, `(() => {
    const root = document.querySelector('#result .agent-text');
    const count = (selector) => root.querySelectorAll(selector).length;
    return {
      headings: [...root.querySelectorAll('h1, h2, h3, h4')].map((h) => h.tagName + ' ' + h.textContent),
      nested: count('ol > li > ul > li > ul > li'), tasks: [...root.querySelectorAll('li.task')].map((li) => li.textContent),
      cells: count('table td'), breaks: count('td br'), code: root.querySelector('pre code').textContent.split('\\n').length,
      links: [...root.querySelectorAll('a')].map((a) => a.textContent + ' ' + a.href + ' ' + a.target + ' ' + a.rel),
      unsafe: count('img, script, iframe, style, b, [onerror]'), pwned: window.__pwned ?? null,
      literal: root.textContent.includes('<script>window.__pwned = 1</script>'),
      overflow: document.querySelector('.output-panel').scrollWidth - document.querySelector('.output-panel').clientWidth,
    };
  })()`);
  const expectedLayout = {
    headings: ['H3 Singapore', 'H4 Topics'], nested: 1, tasks: ['☑ Collect facts', '☐ Write the report'], cells: 6, breaks: 1, code: 2,
    links: ['the source https://example.com/sg?a=1&b=2 _blank noopener noreferrer', 'a chart https://tracker.example/chart.png _blank noopener noreferrer'],
    unsafe: 0, pwned: null, literal: true, overflow: 0,
  };
  for (const width of [1280, 375]) {
    await viewportOf(tab, width, 800);
    await switchPanel(tab, 'agent');
    assert.deepEqual(await layout(), expectedLayout, `layout at ${width}px`);
  }
  await viewportOf(tab, 1280, 720);
  await reloadReady(tab);
  assert.deepEqual(await layout(), expectedLayout, 'a reload shows the same layout');
  assert.equal(await evaluate(tab, "getComputedStyle(document.querySelector('#result a'), '::after').content"), 'none', 'an answer keeps its links short');
  // Code has colours, and Copy takes exactly the code; without clipboard access the code is selected instead.
  await waitFor('coloured code', () => evaluate(tab, "document.querySelector('.agent-code .hljs-keyword')?.textContent === 'const'"));
  const colours = await evaluate(tab, "['.hljs-keyword', '.hljs-comment'].map((s) => getComputedStyle(document.querySelector('.agent-code ' + s)).color)");
  assert.equal(new Set([...colours, await evaluate(tab, "getComputedStyle(document.querySelector('.agent-code code')).color")]).size, 3, 'each kind has its own colour');
  await evaluate(tab, "window.__copied = []; Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => { window.__copied.push(text); } })");
  const copyLabel = () => evaluate(tab, "document.querySelector('.agent-code button').textContent");
  assert.equal(await copyLabel(), 'Copy');
  await click(tab, '.agent-code button');
  await waitFor('copied', async () => (await copyLabel()) === 'Copied');
  const [copied] = await evaluate(tab, 'window.__copied');
  assert.match(copied, /^const answer = 42;.*\nif \(answer < 43 && answer > 41\) console\.log\("<b>kept as text<\/b>"\);$/);
  await waitFor('the label returns', async () => (await copyLabel()) === 'Copy');
  await evaluate(tab, "Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: () => Promise.reject(new Error('Clipboard unavailable')) })");
  await click(tab, '.agent-code button');
  await waitFor('selected', async () => /Selected/.test(await copyLabel()));
  assert.equal(await evaluate(tab, 'getSelection().toString()'), copied, 'the code is selected');
  // Copy answer takes the Markdown the model wrote.
  await evaluate(tab, "window.__copied = []; Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => { window.__copied.push(text); } })");
  await click(tab, '#copy-answer');
  await waitFor('answer copied', () => evaluate(tab, "document.querySelector('#copy-answer').textContent === 'Copied'"));
  const [answer, ...more] = await evaluate(tab, 'window.__copied');
  assert.equal(more.length, 0);
  assert.match(answer, /^# Singapore\n[^]*\*\*city-state\*\*[^]*\n```js\nconst answer = 42;[^]*\n```\n[^]*<script>window\.__pwned = 1<\/script>/, 'the answer is copied as Markdown');
  // Download saves the same text as a file.
  assert.equal(await downloadedMarkdown(tab, 'answer', () => click(tab, '#download-answer')), answer + '\n', 'the file has the copied text');
  await waitFor('the answer label returns', () => evaluate(tab, "document.querySelector('#copy-answer').textContent === 'Copy answer'"));
  console.log('PASS an answer is laid out from Markdown with coloured, copyable code, can be copied or downloaded whole, stays inert and fits the pane, also after a reload');

  // 3. Plan review: revision, dismissal and approval. Approval selects Code mode for the user; it never grants a write.
  await sendText(tab, 'Please submit the plan.', 'plan');
  await panelOpen();
  assert.deepEqual(await evaluate(tab, "[...document.querySelectorAll('#ask-panel .agent-text :is(h3, li)')].map((e) => e.tagName + ' ' + e.textContent)"), ['H3 Plan', 'LI Edit src/a.js', 'LI Verify']);
  await typeAnswer('add tests');
  await press('Ask for changes');
  await finished(tab);
  assert.match(await lastResultText(), /add tests/);
  assert.equal(await evaluate(tab, "document.querySelector('#agent-mode').value"), 'plan', 'a revision keeps Plan mode');
  await sendText(tab, 'Please submit the plan.', 'plan');
  await panelOpen();
  await press('Dismiss');
  await finished(tab);
  assert.match(await lastResultText(), /dismissed/);
  assert.equal(await evaluate(tab, "document.querySelector('#agent-mode').value"), 'plan');
  await sendText(tab, 'Please submit the plan.', 'plan');
  await panelOpen();
  await press('Approve');
  const approved = await finished(tab);
  assert.match(await lastResultText(), /approved/);
  assert.equal(await evaluate(tab, "document.querySelector('#agent-mode').value"), 'code', 'approval selects Code mode');
  assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').value"), 'Implement the approved plan.');
  assert.match(approved.status, /Plan approved/);
  const conversationFile = await downloadConversation(tab);
  const [title, ...exchanges] = conversationFile.split('\n\n---\n\n**You**\n\n');
  assert.match(title, /^# Coding Studio conversation\n\n.*20\d\d/);
  assert.equal(exchanges.length, 4, 'one part per request');
  assert.match(exchanges[0], /^> Please format your answer\.\n\n\*\*AI Agent\*\*\n\n# Singapore\n/);
  const planText = '# Plan\n1. Edit src/a.js\n2. Verify';
  assert.ok(exchanges[1].startsWith(`> Please submit the plan.\n\n**AI Agent**\n\n${planText}\n\n> You asked for changes: add tests`), exchanges[1]);
  assert.ok(exchanges[2].includes(`${planText}\n\n> You dismissed the plan`) && exchanges[3].includes(`${planText}\n\n> You approved the plan`), 'each plan has its decision');
  console.log('PASS plan review supports revision, dismissal and approval that selects Code mode');

  // A long plan is laid out like an answer, scrolls inside the panel and leaves every button in reach.
  for (const [width, height] of [[1280, 720], [375, 667]]) {
    await viewportOf(tab, width, height);
    await sendText(tab, 'Please submit a detailed plan.', 'plan');
    await panelOpen();
    await switchPanel(tab, 'agent');
    const plan = await evaluate(tab, `(() => {
      const panel = document.querySelector('#ask-panel'); const body = panel.querySelector('.agent-text');
      const box = (element) => element.getBoundingClientRect();
      const buttons = [...panel.querySelectorAll('.actions button')];
      return {
        addresses: [...body.querySelectorAll('a')].map((a) => a.textContent + getComputedStyle(a, '::after').content),
        layout: ['h4', 'table td', '.agent-code button', 'li.task'].map((s) => body.querySelectorAll(s).length),
        unsafe: body.querySelectorAll('img, script, iframe, [onerror]').length, pwned: window.__pwned ?? null,
        written: ['(src/a.js)', '(javascript:window.__pwned=1)', '<script>window.__pwned = 1</script>'].every((text) => body.textContent.includes(text)),
        scrolls: panel.scrollTop === 0 && panel.scrollHeight > panel.clientHeight, wide: body.scrollWidth - body.clientWidth,
        buttons: buttons.every((b) => box(b).top >= box(panel).top && box(b).bottom <= box(panel).bottom + 1), readable: box(buttons[0]).top - box(body).top >= 80,
        stop: box(document.querySelector('#stop')).bottom <= innerHeight, page: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    assert.deepEqual(plan, { addresses: ['the source" (https://example.com/sg?a=1&b=2)"', 'a chart" (https://tracker.example/chart.png)"'], layout: [1, 6, 1, 2], unsafe: 0, pwned: null, written: true, scrolls: true, wide: 0, buttons: true, readable: true, stop: true, page: 0 }, `plan at ${width}x${height}`);
    await press('Ask for changes');
    assert.equal(await panelClosed(), false, 'asking for changes without saying which keeps the plan open');
    assert.equal(await evaluate(tab, `(() => {
      const box = document.querySelector('#ask-panel textarea').getBoundingClientRect();
      return document.activeElement.matches('#ask-panel textarea') && box.top >= document.querySelector('#ask-panel').getBoundingClientRect().top && box.bottom <= document.querySelector('#ask-panel .actions').getBoundingClientRect().top + 1;
    })()`), true, `the feedback field is focused and in view at ${width}x${height}`);
    await press('Dismiss');
    await finished(tab);
  }
  await viewportOf(tab, 1280, 720);
  console.log('PASS a long plan is laid out from Markdown, hides nothing, stays inert and keeps its buttons in reach');

  // 4. Plan mode still rejects a write the model asks for right after an approved plan.
  const before = await state(tab);
  await sendText(tab, 'Please submit plan then write.', 'plan');
  await panelOpen();
  await press('Approve');
  await finished(tab);
  const after = await state(tab);
  assert.equal(after.revision, before.revision, 'no revision was committed');
  const run = (await events());
  const lastTurn = run.slice(run.map((event) => event.type).lastIndexOf('turn/start'));
  assert.equal(lastTurn.filter((event) => event.type === 'approval/asked').length, 0, 'no write was proposed for review');
  const results = toolResults(lastTurn);
  assert.equal(results.length, 2);
  assert.equal(results[1].isError, true, 'the write was refused');
  assert.equal(after.reviewing, false);
  console.log('PASS an approved plan does not let Plan mode write');
  // Needs the scripted server, so it lives here and not in --providers (which `npm run test:ui` runs without one).
  await runComposerPane();
}

async function runLlm() {
  const tab = await open();
  const tag = Date.now();
  const sessionLog = async () => (await readLog(tab)).events;
  /** Runs one prompt and returns the events it added. */
  const run = async (text) => {
    const before = (await sessionLog()).length;
    await sendText(tab, `${text} ${tag}`);
    const done = await finished(tab);
    return { done, events: (await sessionLog()).slice(before) };
  };
  const of = (events, type) => events.filter((event) => event.type === type);
  const retries = (events) => of(events, 'llm/retry').map((event) => [event.data.code, event.data.delayMs, event.data.status]);

  // 1. Rate limit with retry-after: the provider's wait is used, twice, then the answer arrives.
  let r = await run('fail429 twice');
  assert.match(r.done.result, /pong/);
  assert.deepEqual(retries(r.events), [['RATE_LIMITED', 1000, 429], ['RATE_LIMITED', 1000, 429]]);
  assert.equal(of(r.events, 'assistant/attempt').length, 2, 'each failed attempt is logged');
  assert.equal(of(r.events, 'assistant/message').length, 1);
  assert.ok(r.events.every((event) => event.type !== 'llm/retry' || event.ignorable === true), 'retry events are ignorable');
  console.log('PASS 429 with retry-after retries after the provider wait and logs each attempt');

  // 2. A server error backs off from the base delay.
  r = await run('fail500 once');
  assert.match(r.done.result, /pong/);
  assert.deepEqual(retries(r.events), [['SERVER_ERROR', 1000, 500]]);
  console.log('PASS a 500 retries once after the base delay');

  // 3. A stalled stream ends as TIMEOUT through the idle watchdog and is retried.
  r = await run('stall once');
  assert.match(r.done.result, /pong/);
  assert.deepEqual(retries(r.events).map(([code]) => code), ['TIMEOUT']);
  console.log('PASS a stalled stream is cut by the idle watchdog and retried');

  // 4. An empty answer is an attempt, never history, and is retried once.
  r = await run('empty once');
  assert.match(r.done.result, /pong/);
  assert.deepEqual(retries(r.events).map(([code]) => code), ['EMPTY_RESPONSE']);
  assert.equal(of(r.events, 'assistant/attempt').length, 1);
  assert.equal(of(r.events, 'assistant/message').length, 1, 'only the real answer is history');
  console.log('PASS an empty answer is logged as an attempt and retried once');

  // 5. A permanent failure is not retried.
  r = await run('fail401 now');
  assert.equal(r.done.status, 'Agent failed');
  assert.deepEqual(retries(r.events), []);
  assert.equal(of(r.events, 'assistant/attempt').length, 1);
  console.log('PASS an authentication failure is not retried');

  // 6. A persistent server failure stops after the cap: three retries, four attempts.
  r = await run('fail503 always');
  assert.equal(r.done.status, 'Agent failed');
  assert.deepEqual(retries(r.events), [['SERVER_ERROR', 1000, 503], ['SERVER_ERROR', 2000, 503], ['SERVER_ERROR', 4000, 503]]);
  assert.equal(of(r.events, 'assistant/attempt').length, 4);
  console.log('PASS retries stop at the cap with exponential backoff');

  // 7. Stop cancels a pending retry at once.
  const before = (await sessionLog()).length;
  await sendText(tab, `fail503 slow ${tag}`);
  await waitFor('retry wait', async () => /^Retrying in 20 s/.test((await state(tab)).status));
  const stoppedAt = Date.now();
  await click(tab, '#stop');
  const stopped = await finished(tab);
  assert.ok(Date.now() - stoppedAt < 3000, 'Stop did not wait for the 20 s delay');
  assert.equal(stopped.status, 'Stopped');
  await sleep(1500);
  const tail = (await sessionLog()).slice(before);
  assert.equal(of(tail, 'assistant/attempt').length, 1, 'no further request was made');
  assert.equal(of(tail, 'llm/retry').length, 1);
  assert.equal(of(tail, 'turn/end').length, 1, 'the failed turn is closed and no new turn started');
  console.log('PASS Stop cancels a pending retry immediately');
}

async function runContext() {
  const tab = await open();
  const sessionLog = async () => (await readLog(tab)).events;
  const kinds = (events, type) => events.filter((event) => event.type === type);
  const contextText = () => evaluate(tab, "document.querySelector('#context-info').textContent");

  // 1. Pressure: the third request is preceded by a compaction, so it carries fewer messages, and the log keeps everything.
  await sendText(tab, 'Give a long answer.');
  await finished(tab);
  await sendText(tab, 'Give a long answer please.');
  await finished(tab);
  assert.match(await contextText(), /^Context ≈ /);
  await sendText(tab, 'Please count messages.');
  const counted = await finished(tab);
  let events = await sessionLog();
  assert.equal(kinds(events, 'compaction/start').length, 1, 'one compaction started');
  const ended = kinds(events, 'compaction/end');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].data.outcome, 'applied');
  assert.match(ended[0].data.summary, /^SUMMARY:/);
  assert.equal(Number(counted.result.match(/MESSAGE_COUNT:(\d+)/)?.[1]), 5, 'system, summary, one earlier exchange and the new question');
  assert.equal(kinds(events, 'user/message').length, 3, 'the full transcript is still in the log');
  assert.equal(kinds(events, 'assistant/message').length, 3);
  assert.match(await contextText(), /compacted 1×/);
  const whole = await downloadConversation(tab);
  assert.deepEqual(whole.match(/^> .*$/gm), ['> Give a long answer.', '> Give a long answer please.', '> Please count messages.'], 'the download has the compacted turns');
  assert.doesNotMatch(whole, /SUMMARY:/);
  const asked = ['Give a long answer.', 'Give a long answer please.', 'Please count messages.'];
  assert.deepEqual(await requestsShown(tab), asked, 'the compacted turns stay on screen');
  await reloadReady(tab);
  assert.deepEqual(await requestsShown(tab), asked, 'also after a reload');
  assert.doesNotMatch(await evaluate(tab, "document.querySelector('.output-panel').textContent"), /SUMMARY:/);
  await switchPanel(tab, 'agent');
  await waitFor('the latest request in view', () => latestInView(tab));
  console.log('PASS pressure compacts before the request that would overflow and the log and the downloaded conversation keep the full transcript');

  // 2. Overflow: the provider refuses once, the host compacts once and retries once.
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  for (const text of ['Give a short answer.', 'Give a short answer again.']) {
    await sendText(tab, text);
    await finished(tab);
  }
  await sendText(tab, 'Please overflow please.');
  const recovered = await finished(tab);
  assert.match(recovered.result, /Context was compacted and the request retried\./);
  assert.match(recovered.result, /pong/);
  events = await sessionLog();
  const types = events.map((event) => event.type);
  assert.equal(kinds(events, 'compaction/start')[0].data.reason, 'overflow');
  assert.ok(types.lastIndexOf('compaction/end') > types.lastIndexOf('assistant/attempt'), 'recovery follows the failed attempt');
  assert.equal(events.at(-1).type, 'turn/end');
  assert.equal(events.at(-1).data.reason, 'completed');
  console.log('PASS an overflow error triggers one compaction and a successful retry');

  // A write before the compaction stays in the list of changed files, also after a reload.
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  for (const text of ['Give a short answer.', 'Give a short answer again.']) {
    await sendText(tab, text);
    await finished(tab);
  }
  await sendText(tab, 'Please write and overflow.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  assert.match((await finished(tab)).result, /Context was compacted and the request retried\./);
  assert.deepEqual(await changesShown(tab), ['Created src/kept.txt']);
  await reloadReady(tab);
  assert.deepEqual(await changesShown(tab), ['Created src/kept.txt'], 'after a reload');
  console.log('PASS compaction during a run keeps the list of changed files complete');

  // 3. A second refusal is final: no second recovery.
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  for (const text of ['Give a short answer.', 'Give a short answer again.']) {
    await sendText(tab, text);
    await finished(tab);
  }
  await sendText(tab, 'Please overflow always.');
  const refused = await finished(tab);
  assert.match(refused.result, /Context was compacted and the request retried\./);
  events = await sessionLog();
  assert.equal(kinds(events, 'compaction/start').length, 1, 'exactly one recovery');
  assert.equal(kinds(events, 'assistant/attempt').length, 2, 'the original attempt and the one retry');
  console.log('PASS a second overflow stops after one recovery and one retry');

  // 4. A reload between compaction/start and compaction/end reopens cleanly and changes nothing.
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  await sendText(tab, 'Give a long answer, hang summary.');
  await finished(tab);
  await sendText(tab, 'Give a long answer once more.');
  await finished(tab);
  await sendText(tab, 'Please count messages.');
  await waitFor('compaction started', async () => kinds(await sessionLog(), 'compaction/start').length === 1);
  await reloadReady(tab);
  events = await sessionLog();
  assert.equal(events.at(-1).type, 'compaction/end');
  assert.equal(events.at(-1).data.outcome, 'cancelled');
  assert.match(await sessionText(tab), /^Session · /);
  assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').disabled"), false, 'the session is usable again');
  console.log('PASS a reload during compaction reopens cleanly with a cancelled bracket');
}

async function runTools() {
  const tab = await open();
  // 1. Three reads in one step all finish and each call gets its own result, in call order.
  await sendText(tab, 'Do parallel reads now.');
  assert.match((await finished(tab)).result, /TOOL_RESULT_SEEN/);
  let log = await readLog(tab);
  let results = log.events.filter((event) => event.type === 'tool/result').map((event) => event.data.message.toolCallId);
  assert.deepEqual(results, ['call_1', 'call_2', 'call_3']);
  assert.ok(log.events.filter((event) => event.type === 'tool/result').every((event) => !event.data.message.isError));
  console.log('PASS three reads in one step each return a result');

  // 2. A write between two reads keeps source order: the second read sees the file the write created.
  await sendText(tab, 'Do reads around a write now.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  assert.match((await finished(tab)).result, /TOOL_RESULT_SEEN/);
  log = await readLog(tab);
  const turnStart = log.events.map((event) => event.type).lastIndexOf('turn/start');
  const turn = log.events.slice(turnStart).filter((event) => event.type === 'tool/result');
  assert.deepEqual(turn.map((event) => event.data.message.toolCallId), ['call_1', 'call_2', 'call_3']);
  assert.ok(turn.every((event) => !event.data.message.isError), 'no result failed: ' + JSON.stringify(turn.map((event) => event.data.message.content)));
  assert.match(JSON.stringify(turn[2].data.message.content), /ordered/);
  console.log('PASS a write between two reads keeps source order');

  // 3. A big file comes back as head, tail and a continuation offset; a window reads the middle exactly.
  await sendText(tab, 'Please create big file now.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  await finished(tab);
  await sendText(tab, 'Please read big file now.');
  await finished(tab);
  log = await readLog(tab);
  const lastResult = (type) => log.events.filter((event) => event.type === type).at(-1);
  const preview = JSON.parse(lastResult('tool/result').data.message.content[0].text);
  assert.equal(preview.truncated, true);
  assert.equal(preview.totalChars, 80000);
  assert.ok(preview.content.length + preview.tail.length <= 32000);
  assert.equal(preview.nextOffset, preview.content.length);
  await sendText(tab, 'Please read big file window now.');
  const windowRun = await finished(tab);
  assert.match(windowRun.result, /TOOL_RESULT_SEEN/, 'the window read ran: ' + windowRun.status + ' ' + windowRun.result.slice(0, 200));
  log = await readLog(tab);
  const windowed = JSON.parse(lastResult('tool/result').data.message.content[0].text);
  assert.equal(windowed.offset, 70000);
  assert.equal(windowed.content.length, 10000, 'window stops at the end of the file');
  assert.equal(windowed.nextOffset, undefined);
  assert.equal(windowed.content, 'abcdefghij'.repeat(1000));
  console.log('PASS a big file returns head, tail and an offset, and a window reads the rest');

  // 4. The downloaded conversation lists the files each turn really changed; a rejected write is not one of them.
  await sendText(tab, 'Edit src/a.js please.', 'code');
  await reviewed(tab);
  await click(tab, '#reject');
  await finished(tab);
  assert.deepEqual(await changesShown(tab), [], 'a rejected write changed nothing');
  await sendText(tab, 'Change the answer and update the note.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  await finished(tab);
  assert.deepEqual(await changesShown(tab), ['Edited src/a.js', 'Created src/note.txt']);
  await sendText(tab, 'Move src/a.js please.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  await finished(tab);
  assert.deepEqual(await changesShown(tab), ['Moved src/a.js to src/answer.js']);
  await reloadReady(tab);
  assert.deepEqual(await changesShown(tab), ['Moved src/a.js to src/answer.js'], 'a reload shows the same list');
  const changedFiles = (await downloadConversation(tab)).split('\n\n---\n\n**You**\n\n').slice(1).map((turn) => turn.split('**Changed files**\n\n')[1]?.trim());
  assert.deepEqual(changedFiles, [undefined, '- Created `src/order.txt`', '- Created `src/big.txt`', undefined, undefined, undefined,
    '- Edited `src/a.js`\n- Created `src/note.txt`', '- Moved `src/a.js` to `src/answer.js`']);
  console.log('PASS the answer and the downloaded conversation list the files each turn changed');

  // 5. A listed file opens in the editor: on a phone, from another workspace and while the answer is still being written.
  const openListed = (path) => evaluate(tab, `[...document.querySelectorAll('#result .agent-changes button')].find((button) => button.textContent === ${JSON.stringify(path)}).click()`);
  const editorShows = (path, text) => waitFor(`editor shows ${path}`, () => evaluate(tab, `!document.querySelector('#file-editor').hidden
    && document.querySelector('#file-list [aria-current]')?.dataset.path === ${JSON.stringify(path)} && document.querySelector('#file-preview').value === ${JSON.stringify(text)}`));
  const statusSays = (text) => waitFor(`status "${text}"`, async () => (await state(tab)).status === text);
  const answer = 'export const answer = 44;\n';
  await viewportOf(tab, 375, 812);
  await switchPanel(tab, 'agent');
  await openListed('src/answer.js');
  await waitFor('a phone moves to the editor', () => evaluate(tab, "document.body.dataset.panel === 'editor'"));
  await editorShows('src/answer.js', answer);
  await viewportOf(tab, 1280, 800);
  await click(tab, '#open-preview-sample');
  await waitFor('sample workspace on screen', () => evaluate(tab, "document.querySelector('#file-workspace').value === 'byok-agent-preview-sample' && Boolean(document.querySelector('#file-list .file-entry'))"));
  await openListed('src/answer.js');
  await editorShows('src/answer.js', answer);
  assert.equal(await evaluate(tab, "document.querySelector('#file-workspace').value"), '', "the agent's workspace is on screen again");

  await sendText(tab, 'Edit src/a.js please.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  await finished(tab);
  await chooseFile(tab, 'src/note.txt');
  await click(tab, '#unlock-file');
  await setFilter(tab, '#file-preview', 'My draft.\n');
  await openListed('src/a.js');
  await statusSays('Finish or cancel the current edit before opening another location.');
  assert.equal(await evaluate(tab, "document.querySelector('#file-preview').value"), 'My draft.\n', 'the draft stays');
  await click(tab, '#cancel-file-edit');
  await openListed('src/a.js');
  await editorShows('src/a.js', 'export const answer = 43;\n');

  const second = await open();
  await sendText(second, 'Please delete it.', 'code');
  await reviewed(second);
  await click(second, '#approve');
  await finished(second);
  assert.deepEqual(await changesShown(second), ['Deleted src/a.js']);
  await openListed('src/a.js');
  await statusSays('That file is no longer available. Refresh the list.');

  await sendText(tab, 'Please write and keep talking.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  const reviewsNext = "!document.querySelector('#review').hidden && document.querySelector('#proposal').textContent.includes('src/next.txt')";
  await waitFor('second change under review', () => evaluate(tab, reviewsNext));
  assert.deepEqual(await changesShown(tab), ['Created src/live.txt'], 'the first change is listed already');
  await openListed('src/live.txt');
  await editorShows('src/live.txt', 'live\n');
  assert.equal(await evaluate(tab, reviewsNext), true, 'the second change still waits for approval');
  await click(tab, '#approve');
  await waitFor('answer is being written', async () => /partial/.test((await state(tab)).result));
  assert.deepEqual(await changesShown(tab), ['Created src/live.txt', 'Created src/next.txt']);
  await openListed('src/next.txt');
  await editorShows('src/next.txt', 'next\n');
  assert.equal((await state(tab)).ready, false, 'the run goes on');
  await click(tab, '#stop');
  await finished(tab);
  await editorShows('src/next.txt', 'next\n');
  console.log('PASS a changed file opens in the editor and an open draft or a missing file is explained');

  // 6. An edited file opens at the changed line, and Undo marks the change until it is applied again.
  for (const text of ['Please create long file now.', 'Please change line 60 now.']) {
    await sendText(tab, text, 'code');
    await reviewed(tab);
    await click(tab, '#approve');
    await finished(tab);
  }
  const atLine = (line) => waitFor(`editor at line ${line}`, () => evaluate(tab, `(() => {
    const editor = document.querySelector('#file-preview');
    const top = (${line} - 1) * parseFloat(getComputedStyle(editor).lineHeight);
    return !document.querySelector('#file-editor').hidden && editor.value.slice(0, editor.selectionStart).split('\\n').length === ${line}
      && editor.scrollTop > 0 && editor.scrollTop <= top + 1 && editor.scrollTop + editor.clientHeight > top;
  })()`));
  const edited = 'Edited src/long.js';
  assert.deepEqual(await changesShown(tab), [edited]);
  await openListed('src/long.js');
  await atLine(60);
  await reloadReady(tab);
  await openListed('src/long.js');
  await atLine(60);
  const marked = (text) => waitFor(text, async () => (await changesShown(tab))[0] === text);
  const { revision } = await state(tab);
  await openCheckpoints(tab, revision);
  await click(tab, '#undo-workspace');
  await confirmCheckpoint(tab, revision + 1);
  await marked(`${edited} · Undone`);
  await reloadReady(tab);
  await marked(`${edited} · Undone`);
  await openCheckpoints(tab, revision + 1);
  await click(tab, '#undo-workspace');
  await confirmCheckpoint(tab, revision + 2);
  await marked(edited);
  console.log('PASS an edited file opens at the changed line and an undone change is marked');

  // 7. The approved diffs of the turn are below the opened file, but never beside a change that waits for approval.
  const diffShown = () => evaluate(tab, `(() => {
    const panel = document.querySelector('#file-diff-panel');
    return panel.checkVisibility() ? [document.querySelector('#file-diff-status').textContent, ...[...panel.querySelectorAll('.diff-added, .diff-removed')].map((line) => line.textContent.trim())] : null;
  })()`);
  const diffBecomes = (expected) => waitFor(`diff ${JSON.stringify(expected)}`, async () => JSON.stringify(await diffShown()) === JSON.stringify(expected));
  await openListed('src/long.js');
  await diffBecomes(['What the agent changed · +1 −1', '-// line 60', '+// line 60 changed']);
  await click(tab, '#preview-file-diff');
  await diffBecomes(null);
  assert.equal(await evaluate(tab, "document.querySelector('#preview-file-diff').hidden"), true, 'nothing left to hide');
  await openListed('src/long.js');
  await diffBecomes(['What the agent changed · +1 −1', '-// line 60', '+// line 60 changed']);
  await atLine(60);
  await click(tab, '#unlock-file');
  await diffBecomes(null);
  assert.equal(await evaluate(tab, "document.querySelector('#preview-file-diff').textContent"), 'Preview Diff', 'editing has its own diff');
  await click(tab, '#cancel-file-edit');

  await sendText(tab, 'Please change two lines now.', 'code');
  await reviewed(tab);
  await click(tab, '#approve');
  await waitFor('first edit listed and the second under review', async () => (await changesShown(tab)).length === 1 && await evaluate(tab, "!document.querySelector('#review').hidden"));
  await openListed('src/long.js');
  await atLine(20);
  assert.equal(await diffShown(), null, 'the review has the room');
  await click(tab, '#approve');
  await finished(tab);
  await waitFor('the new content', () => evaluate(tab, "document.querySelector('#file-preview').value.includes('line 70 changed')"));
  await diffBecomes(null); // it was the diff of older content
  await openListed('src/long.js');
  await atLine(70);
  await diffBecomes(['What the agent changed in 2 edits, oldest first · +2 −2', '-// line 20', '+// line 20 changed', '-// line 70', '+// line 70 changed']);
  await reloadReady(tab);
  await openListed('src/long.js');
  await diffBecomes(['What the agent changed in 2 edits, oldest first · +2 −2', '-// line 20', '+// line 20 changed', '-// line 70', '+// line 70 changed']);
  // The other tab deleted a file that an earlier turn created: nobody undid that turn.
  const earlierMarks = await evaluate(tab, "[...document.querySelectorAll('#earlier-turns .agent-changes li')].map((li) => li.textContent).filter((text) => text.includes(' · '))");
  assert.deepEqual(earlierMarks, ['Created src/a.js · no longer there']);
  // A file listed by an earlier turn opens with the diff of that turn.
  await evaluate(tab, "[...document.querySelectorAll('#earlier-turns .agent-changes button')].filter((button) => button.textContent === 'src/long.js').at(-1).click()");
  await diffBecomes(['What the agent changed · +1 −1 · These changes cannot be undone here: the file was changed later, or the saved copy is not exact. A checkpoint from before can bring the old content back.', '-// line 60', '+// line 60 changed']);
  assert.equal(await evaluate(tab, "document.querySelector('#restore-file').hidden"), true, 'a later turn changed the file, so this one cannot be taken back');
  await chooseFile(tab, 'src/note.txt');
  await diffBecomes(null);
  console.log('PASS the diff of a change opens with its file');

  // One click takes back all edits of the turn, unless the file was changed later.
  const restoreButton = () => evaluate(tab, "(({ hidden, disabled, textContent }) => ({ hidden, disabled, textContent }))(document.querySelector('#restore-file'))");
  const revert = { hidden: false, disabled: false, textContent: 'Undo these changes' };
  const longFile = (...changed) => Array.from({ length: 80 }, (_, i) => `// line ${i + 1}${changed.includes(i + 1) ? ' changed' : ''}\n`).join('');
  const twoEdits = ['What the agent changed in 2 edits, oldest first · +2 −2', '-// line 20', '+// line 20 changed', '-// line 70', '+// line 70 changed'];
  await openListed('src/long.js');
  await diffBecomes(twoEdits);
  assert.deepEqual(await restoreButton(), revert);
  const { revision: beforeRevert } = await state(tab);
  await click(tab, '#restore-file');
  await editorShows('src/long.js', longFile(60));
  await waitFor('reverted status', () => evaluate(tab, `document.querySelector('#file-status').textContent === 'Restored src/long.js · revision ${beforeRevert + 1}' && document.activeElement.id === 'unlock-file'`));
  assert.equal(await diffShown(), null);
  await marked(`${edited} · Undone`);
  await openListed('src/long.js');
  await diffBecomes(twoEdits);
  assert.equal((await restoreButton()).hidden, true, 'nothing left to undo');
  await openCheckpoints(tab, beforeRevert + 1);
  await click(tab, '#undo-workspace');
  await confirmCheckpoint(tab, beforeRevert + 2);
  await marked(edited);
  await editorShows('src/long.js', longFile(20, 60, 70));

  await openListed('src/long.js');
  await diffBecomes(twoEdits);
  await click(second, '#refresh-files');
  await chooseFile(second, 'src/long.js');
  await click(second, '#unlock-file');
  await setFilter(second, '#file-preview', 'mine\n');
  await click(second, '#save-file');
  await waitFor('saved in the other tab', () => evaluate(second, "document.querySelector('#file-status').textContent.startsWith('Saved')"));
  assert.deepEqual(await restoreButton(), revert, 'this tab still shows the older content');
  await click(tab, '#restore-file');
  await waitFor('the revert is refused', () => evaluate(tab, "document.querySelector('#file-status').textContent.startsWith('Could not restore the file.')"));
  await waitFor('the file can be edited again', () => evaluate(tab, "!document.querySelector('#unlock-file').disabled"));
  await openListed('src/long.js');
  await editorShows('src/long.js', 'mine\n');
  await diffBecomes([`${twoEdits[0]} · These changes cannot be undone here: the file was changed later, or the saved copy is not exact. A checkpoint from before can bring the old content back.`, ...twoEdits.slice(1)]);
  assert.equal((await restoreButton()).hidden, true, 'the later change is safe');
  console.log('PASS the edits of a turn can be undone in one click, but never over a later change');

  // 8. A change that is too long for the log says so, and the file still opens.
  const turnOf = async (text) => {
    await sendText(tab, text, 'code');
    await reviewed(tab);
    await click(tab, '#approve');
  };
  await turnOf('Please rewrite the big file.');
  await finished(tab);
  const noDiff = ['Edited src/big.txtNo diff was kept here, for example because it was too long. To get the old content back, use a checkpoint from before, or Undo if nothing changed since.'];
  assert.deepEqual(await changesShown(tab), noDiff);
  await reloadReady(tab);
  assert.deepEqual(await changesShown(tab), noDiff, 'a reload says the same');
  await openListed('src/big.txt');
  await editorShows('src/big.txt', `${'abcdefghij'.repeat(8000)}!`);
  assert.equal(await diffShown(), null);
  console.log('PASS an edited file without a diff says why');

  // 9. A deleted file opens to the content it had, until it is back.
  const content = ['What the agent changed · +0 −1', '-export const answer = 43;'];
  const deletedShown = async () => {
    await openListed('src/a.js');
    const view = JSON.stringify(['src/a.js', 'Deleted src/a.js', 'The agent deleted this file.', false, null, true, '']);
    await waitFor('the deleted file', async () => JSON.stringify(await evaluate(tab, `[document.querySelector('#editor-file-name').textContent,
      document.querySelector('#file-status').textContent, document.querySelector('#file-empty p').textContent, document.querySelector('#file-empty').hidden,
      document.querySelector('#file-list [aria-current]'), document.querySelector('#unlock-file').disabled, document.querySelector('#file-workspace').value]`)) === view);
    await diffBecomes(content);
  };
  await turnOf('Edit src/a.js please.');
  await finished(tab);
  await turnOf('Please delete it and write a note.');
  await waitFor('the deletion listed and the note under review', async () => (await changesShown(tab))[0] === 'Deleted src/a.js' && await evaluate(tab, "!document.querySelector('#review').hidden"));
  await deletedShown();
  assert.equal(await evaluate(tab, "document.querySelector('#review').checkVisibility()"), true, 'the note still waits for approval');
  const restore = { hidden: false, disabled: false, textContent: 'Restore this file' };
  assert.deepEqual(await restoreButton(), { ...restore, disabled: true }, 'a restore now would invalidate the note');
  await click(tab, '#approve');
  await finished(tab);
  await deletedShown();
  await reloadReady(tab);
  await deletedShown();
  await click(tab, '#preview-file-diff');
  await diffBecomes(null);
  await deletedShown();
  await chooseFile(tab, 'src/note.txt');
  await diffBecomes(null);
  await deletedShown();
  await click(tab, '#open-preview-sample');
  await waitFor('a file of the sample workspace', () => evaluate(tab, "document.querySelector('#file-workspace').value === 'byok-agent-preview-sample' && !document.querySelector('#file-editor').hidden"));
  await diffBecomes(null);
  await deletedShown();

  // Undo would only take back the note.
  assert.deepEqual(await restoreButton(), restore);
  const { revision: beforeRestore } = await state(tab);
  await click(tab, '#restore-file');
  await editorShows('src/a.js', 'export const answer = 43;\n');
  await waitFor('restored status', () => evaluate(tab, `document.querySelector('#file-status').textContent === 'Restored src/a.js · revision ${beforeRestore + 1}' && document.activeElement.id === 'unlock-file'`));
  await marked('Deleted src/a.js · Undone');
  assert.equal(await diffShown(), null);
  assert.equal((await restoreButton()).hidden, true);
  assert.equal(await evaluate(tab, "Boolean(document.querySelector('#file-list [data-path=\"src/gone.txt\"]'))"), true, 'the later change stays');

  await turnOf('Please delete it.');
  await finished(tab);
  await deletedShown();
  const deletion = (await state(tab)).revision;
  await openCheckpoints(tab, deletion);
  await click(tab, '#undo-workspace');
  await confirmCheckpoint(tab, deletion + 1);
  await marked('Deleted src/a.js · Undone');
  await editorShows('src/a.js', 'export const answer = 43;\n');
  await diffBecomes(null);
  await chooseFile(tab, 'src/note.txt');
  await openListed('src/a.js');
  await editorShows('src/a.js', 'export const answer = 43;\n');
  assert.equal(await diffShown(), null, 'the file is there again');

  await turnOf('Please delete it.');
  await finished(tab);
  await deletedShown();
  await sendText(second, 'Change the answer and update the note.', 'code');
  await reviewed(second);
  await click(second, '#approve');
  await finished(second);
  await click(tab, '#restore-file');
  await waitFor('the restore is refused', () => evaluate(tab, "document.querySelector('#file-status').textContent.startsWith('Could not restore the file.')"));
  await openListed('src/a.js');
  await editorShows('src/a.js', answer);
  console.log('PASS a deleted file opens to the content it had and can be restored');
}

async function runSession() {
  const tab = await open();
  // 1. A finished turn survives a reload and its context reaches the next request.
  await sendText(tab, 'Read the file src/a.js.');
  assert.match((await finished(tab)).result, /TOOL_RESULT_SEEN/);
  assert.equal(await sessionText(tab), 'Session · 1 turn');
  await reloadReady(tab);
  assert.equal(await sessionText(tab), 'Session · 1 earlier turn');
  assert.equal(await evaluate(tab, "document.querySelector('#sent-prompt').textContent"), 'Read the file src/a.js.');
  assert.match(await evaluate(tab, "document.querySelector('#result').textContent"), /TOOL_RESULT_SEEN/);
  await sendText(tab, 'Please count messages.');
  const counted = await finished(tab);
  const count = Number(counted.result.match(/MESSAGE_COUNT:(\d+)/)?.[1]);
  assert.ok(count >= 6, `the second request carried the first turn (saw ${count} messages)`);
  const log = await readLog(tab);
  assert.deepEqual(log.events.map((event) => event.seq), log.events.map((_, index) => index + 1), 'contiguous seq');
  assert.equal(log.events.filter((event) => event.type === 'turn/end' && event.data.reason === 'completed').length, 2);
  console.log('PASS a finished turn survives reload and the next request carries its history');

  // 2. A reload in the middle of a streamed reply closes that turn as interrupted and the session continues.
  await sendText(tab, 'Give a slow reply.');
  await waitFor('partial reply streaming', async () => /partial/.test((await state(tab)).result));
  await reloadReady(tab);
  assert.match(await evaluate(tab, "document.querySelector('#result').textContent"), /interrupted/);
  const interrupted = await readLog(tab);
  assert.equal(interrupted.events.filter((event) => event.type === 'turn/end').at(-1).data.reason, 'interrupted');
  await sendText(tab, 'Please count messages.');
  assert.match((await finished(tab)).result, /MESSAGE_COUNT:\d+/);
  console.log('PASS reload mid-stream closes the turn as interrupted and a new message continues');

  // 3. A reload while a change waits for approval: no approval survives, the outcome is marked unknown, the workspace is unchanged.
  const before = await state(tab);
  await propose(tab, 'edit');
  await reviewed(tab);
  await reloadReady(tab);
  const crashed = await readLog(tab);
  const unknown = crashed.events.filter((event) => event.type === 'tool/result' && event.data.message.details?.code === 'TOOL_OUTCOME_UNKNOWN');
  assert.equal(unknown.length, 1, 'the unfinished tool call got an unknown-outcome result: ' + JSON.stringify(crashed.events.slice(-9).map((event) => [event.seq, event.type, event.data.reason ?? event.data.outcome ?? event.data.message?.role ?? ''])));
  assert.ok(crashed.events.some((event) => event.type === 'approval/decided' && event.data.outcome === 'cancelled'));
  assert.equal(crashed.events.at(-1).type, 'turn/end');
  assert.equal(crashed.events.at(-1).data.reason, 'interrupted');
  const after = await state(tab);
  assert.equal(after.revision, before.revision, 'the workspace revision did not change');
  assert.equal(after.reviewing, false, 'no approval is pending after reload');
  await sendText(tab, 'Please count messages.', 'ask');
  assert.match((await finished(tab)).result, /MESSAGE_COUNT:\d+/);
  console.log('PASS reload during approval reports TOOL_OUTCOME_UNKNOWN, leaves the revision alone and shows no pending approval');

  // 4. A log with an unknown required event type is refused; New session recovers.
  const sessionId = (await readLog(tab)).sessionId;
  await evaluate(tab, `new Promise((resolve, reject) => {
    const open = indexedDB.open('studio-sessions');
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('events', 'readwrite');
      tx.objectStore('events').getAll().onsuccess = (e) => {
        const seq = Math.max(...e.target.result.filter((x) => x.sessionId === ${JSON.stringify(sessionId)}).map((x) => x.seq)) + 1;
        tx.objectStore('events').add({ sessionId: ${JSON.stringify(sessionId)}, seq, type: 'future/unknown', time: 1, data: {} });
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  })`);
  const before4 = (await readLog(tab)).events.length;
  await reloadReady(tab);
  assert.match(await sessionText(tab), /cannot be opened \(UNKNOWN_EVENT\)/);
  assert.equal(await evaluate(tab, "document.querySelector('#run').disabled"), true);
  assert.equal((await readLog(tab)).events.length, before4, 'a refused session is not modified');
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  await sendText(tab, 'Read the file src/a.js.');
  assert.match((await finished(tab)).result, /TOOL_RESULT_SEEN/);
  console.log('PASS an unknown required event refuses the session untouched and New session recovers');

  // 5. The session journal and log export expose the stored events without modifying them.
  const sessionDownloads = join(profile, 'session-history-downloads');
  await mkdir(sessionDownloads, { recursive: true });
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: sessionDownloads }, tab);
  await chooseSessionAction(tab, '#export-session-log');
  const exported = await waitFor('session log export downloaded', async () => {
    const files = (await readdir(sessionDownloads)).filter((name) => name.endsWith('.json'));
    if (!files.length) return false;
    const text = await readFile(join(sessionDownloads, files[0]), 'utf8');
    return text && JSON.parse(text); // Chrome creates the file empty and fills it afterwards
  });
  assert.equal(exported.recording, 1);
  assert.equal(exported.workspaceId, 'byok-agent-demo-openai');
  assert.equal(exported.events[0].type, 'session/start');
  assert.equal(exported.events.at(-1).type, 'turn/end');
  await chooseSessionAction(tab, '#open-session-history');
  await waitFor('session history journal', () => evaluate(tab, `(() => {
    return document.querySelector('#session-dialog').open
      && document.querySelector('#session-history-note').textContent.includes('API keys are redacted before writing')
      && document.querySelector('#session-history li .event-type')?.textContent === '#1 session/start';
  })()`));
  await click(tab, '#close-session-dialog');
  console.log('PASS session history lists the stored journal and Export log downloads the same events');

  // 6. Two tabs never share a log.
  const other = await open();
  assert.equal(await sessionText(other), 'New session', 'the second tab starts its own session');
  const logs = await readLog(other);
  assert.ok(logs.sessions >= 3);
  console.log('PASS a second tab owns its own session');

  // 7. The older tab keeps its conversation while a newer session belongs to the other tab.
  const turnsBefore = Number((await sessionText(tab)).match(/(\d+) turn/)[1]);
  const countMessages = async () => {
    await sendText(tab, 'Please count messages.');
    return Number((await finished(tab)).result.match(/MESSAGE_COUNT:(\d+)/)?.[1]);
  };
  const messagesBefore = await countMessages();
  assert.equal(await sessionText(tab), `Session · ${turnsBefore + 1} turns`);
  assert.equal(await countMessages(), messagesBefore + 2, 'the next request carries the whole conversation');
  await pickProvider(tab, 'openai', NEEDS_KEY);
  await pickProvider(tab, 'openrouter', 'Ready');
  assert.equal(await sessionText(tab), `Session · ${turnsBefore + 2} earlier turns`, 'also after another provider was picked');
  assert.equal(await countMessages(), messagesBefore + 4);
  await reloadReady(tab);
  assert.equal(await sessionText(tab), `Session · ${turnsBefore + 3} earlier turns`, 'and after a reload');
  assert.match(await evaluate(tab, "document.querySelector('#result').textContent"), /MESSAGE_COUNT/);
  assert.equal(await countMessages(), messagesBefore + 6);
  await sendText(tab, 'Please submit the plan.', 'plan');
  await waitFor('plan review', () => evaluate(tab, "!document.querySelector('#ask-panel').hidden"));
  await evaluate(tab, "[...document.querySelectorAll('#ask-panel button')].find((button) => button.textContent === 'Approve').click()");
  await finished(tab);
  assert.equal(await sessionText(tab), `Session · ${turnsBefore + 5} turns`, 'an approved plan stays in the conversation that Code mode goes on with');
  assert.equal((await readLog(other)).sessions, logs.sessions, 'no session was started on the way');
  assert.equal(await sessionText(other), 'New session', 'the other tab is untouched');
  await sendText(other, 'Please count messages.');
  assert.ok(Number((await finished(other)).result.match(/MESSAGE_COUNT:(\d+)/)?.[1]) < messagesBefore, 'and has its own conversation');
  console.log('PASS a tab keeps its conversation while another tab has a newer one');

  // 8. Earlier conversations: the list opens one again, except one that another tab has open.
  const listed = async () => {
    await chooseSessionAction(tab, '#open-conversations');
    return waitFor('conversations listed', () => evaluate(tab, `(() => {
      const rows = [...document.querySelectorAll('#conversation-list .conversation-open')];
      return document.querySelector('#conversations-dialog').open && rows.length > 0 && rows.map((row) => ({
        title: row.querySelector('span').textContent, detail: row.querySelector('small').textContent, disabled: row.disabled, deletable: Boolean(row.parentElement.querySelector('.conversation-delete')),
      }));
    })()`));
  };
  const pick = (index) => evaluate(tab, `document.querySelectorAll('#conversation-list .conversation-open')[${index}].click()`);
  const ownId = () => evaluate(tab, "sessionStorage.getItem('studio-session')");
  const own = await ownId();
  let rows = await listed();
  assert.deepEqual(rows.map((row) => row.title), ['Please count messages.', 'Read the file src/a.js.', 'Read the file src/a.js.'], 'last used first, by the first request');
  assert.deepEqual(rows.map((row) => row.disabled), [true, true, false]);
  assert.deepEqual(rows.map((row) => row.deletable), [false, true, true], 'one that another tab runs cannot be deleted');
  assert.match(rows[0].detail, / · open in another tab$/);
  assert.match(rows[1].detail, / · open now$/);
  assert.match(rows[2].detail, /^\w+ \d+, 20\d\d, \d+:\d\d [AP]M$/);
  // Another tab can open one after the list was drawn.
  await evaluate(tab, "document.querySelector('#conversation-list .conversation-open').disabled = false");
  await pick(0);
  await waitFor('taken by the other tab', () => evaluate(tab, "document.querySelector('#conversations-note').textContent.includes('is open in another tab')"));
  assert.equal(await ownId(), own, 'the conversation of this tab stays');
  await click(tab, '#close-conversations');
  await click(tab, '#new-session');
  await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  const sessionsBefore = (await readLog(tab)).sessions;
  rows = await listed();
  assert.deepEqual(rows.map((row) => row.disabled), [true, false, false], 'an empty session is not listed');
  await pick(2);
  await waitFor('refused session', async () => /cannot be opened \(UNKNOWN_EVENT\)/.test(await sessionText(tab)));
  assert.match((await listed())[2].detail, / · open now$/, 'the list stays within reach');
  await pick(1);
  await waitFor('conversation open again', async () => (await sessionText(tab)) === `Session · ${turnsBefore + 5} earlier turns`);
  await waitFor('focus back on the menu button', async () => (await focused(tab)) === 'session-menu-button');
  assert.equal(await ownId(), own);
  assert.equal((await state(tab)).status, 'Ready');
  const conversation = await requestsShown(tab);
  assert.deepEqual(conversation, (await downloadConversation(tab)).match(/^> .*$/gm).map((line) => line.slice(2)).filter((line) => line !== 'You approved the plan'), 'every turn is shown once and in order');
  assert.equal(conversation.length, turnsBefore + 5);
  assert.equal(await evaluate(tab, "document.querySelectorAll('#earlier-turns .turn-result').length"), conversation.length - 1);
  assert.match(await evaluate(tab, "document.querySelector('#earlier-turns .turn-result').textContent"), /TOOL_RESULT_SEEN/);
  // Each earlier answer has its own copy and download buttons.
  await evaluate(tab, "window.__copied = []; Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => { window.__copied.push(text); } })");
  const copyLabels = () => evaluate(tab, "[...document.querySelectorAll('#earlier-turns .answer-actions button:first-child')].map((button) => button.textContent)");
  assert.deepEqual(await copyLabels(), Array(conversation.length - 1).fill('Copy answer'));
  await evaluate(tab, "document.querySelectorAll('#earlier-turns .answer-actions button:first-child')[1].click()");
  await waitFor('the second answer copied', async () => (await copyLabels())[1] === 'Copied');
  assert.equal((await copyLabels()).filter((label) => label === 'Copied').length, 1, 'only that button answers');
  const secondAnswer = await evaluate(tab, "document.querySelectorAll('#earlier-turns .turn-result')[1].querySelector('.agent-text').textContent");
  assert.deepEqual(await evaluate(tab, 'window.__copied'), [secondAnswer], 'the answer of that turn');
  assert.equal(await downloadedMarkdown(tab, 'answer', () => evaluate(tab, "document.querySelectorAll('#earlier-turns .answer-actions button:last-child')[1].click()")), secondAnswer + '\n', 'and its file');
  assert.equal(await latestInView(tab), true, 'the panel is at the latest request');
  assert.equal((await readLog(tab)).sessions, sessionsBefore, 'opening one creates none');
  assert.ok(await countMessages() > messagesBefore + 6, 'and the model gets its history');
  assert.deepEqual(await requestsShown(tab), [...conversation, 'Please count messages.'], 'the turn that was the latest stays above the new one');
  assert.equal(await latestInView(tab), true);
  await reloadReady(tab);
  assert.equal(await sessionText(tab), `Session · ${turnsBefore + 6} earlier turns`, 'also after a reload');
  assert.deepEqual(await requestsShown(tab), [...conversation, 'Please count messages.']);
  // A phone that opens on another panel: the hidden conversation cannot scroll until it is shown.
  await viewportOf(tab, 390, 700);
  await send('Page.bringToFront', {}, tab); // a tab in the background is not laid out until it is shown
  await switchPanel(tab, 'files');
  await reloadReady(tab);
  assert.equal(await evaluate(tab, "document.querySelector('.output-panel').clientHeight"), 0, 'the agent panel starts hidden');
  await switchPanel(tab, 'agent');
  await waitFor('the latest request in view', () => latestInView(tab));
  assert.ok(await evaluate(tab, "document.querySelector('.output-panel').scrollTop > 0"), 'the conversation is longer than the panel');
  await chooseSessionAction(tab, '#open-conversations');
  await click(tab, '#close-conversations');
  await send('Target.closeTarget', { targetId: (await send('Target.getTargetInfo', {}, tab)).targetInfo.targetId });
  const again = await open();
  assert.equal(await sessionText(again), `Session · ${turnsBefore + 6} earlier turns`, 'a new tab goes on with the last used conversation');
  assert.equal(await evaluate(again, "sessionStorage.getItem('studio-session')"), own);
  console.log('PASS an earlier conversation can be opened again from the list');

  // 9. Deleting a conversation. `again` runs one, `other` has a list that was drawn before.
  const listIn = async (page) => {
    await chooseSessionAction(page, '#open-conversations');
    await waitFor('list drawn', () => evaluate(page, "document.querySelectorAll('#conversation-list li').length > 0"));
  };
  const note = (page) => evaluate(page, "document.querySelector('#conversations-note').textContent");
  const rowCount = (page) => evaluate(page, "document.querySelectorAll('#conversation-list li').length");
  const stored = (page, id) => evaluate(page, `(async () => {
    const db = await new Promise((resolve, reject) => { const open = indexedDB.open('studio-sessions'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    const tx = db.transaction(['sessions', 'events']);
    const read = (request) => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const id = ${JSON.stringify(id ?? null)};
    const sessions = await read(tx.objectStore('sessions').getAllKeys());
    const events = await read(tx.objectStore('events').getAllKeys());
    db.close();
    return id === null ? { sessions, events: events.length } : { session: sessions.includes(id), events: events.filter(([owner]) => owner === id).length };
  })()`);
  /** Makes deletions fail in the page until `window.__restoreDelete()`. */
  const breakDelete = () => evaluate(again, `(() => {
    const original = IDBObjectStore.prototype.delete;
    window.__restoreDelete = () => { IDBObjectStore.prototype.delete = original; };
    IDBObjectStore.prototype.delete = function (key) {
      const request = original.call(this, key);
      queueMicrotask(() => { try { this.transaction.abort(); } catch { /* already aborted */ } });
      return request;
    };
  })()`);
  await send('Page.bringToFront', {}, again);
  await viewportOf(again, 390, 700);
  await switchPanel(again, 'agent');
  await listIn(again);
  await listIn(other);
  assert.equal(await rowCount(again), 3);
  assert.equal(await evaluate(again, "document.querySelectorAll('.conversation-delete').length"), 2);
  assert.equal(await evaluate(again, "document.querySelector('.conversation-delete').getAttribute('aria-label')"), 'Delete the conversation “Read the file src/a.js.”');
  const fits = await evaluate(again, `(() => {
    const button = document.querySelector('.conversation-delete').getBoundingClientRect();
    const dialog = document.querySelector('#conversations-dialog').getBoundingClientRect();
    return { inside: button.right <= dialog.right && dialog.right <= innerWidth, height: button.height, overflow: document.querySelector('#conversations-dialog').scrollWidth - document.querySelector('#conversations-dialog').clientWidth };
  })()`);
  assert.ok(fits.inside && fits.height >= 44 && fits.overflow <= 0, 'the button fits a phone: ' + JSON.stringify(fits));
  const allBefore = await stored(again);
  await click(again, '#conversation-list li:last-child .conversation-delete');
  assert.match(await evaluate(again, "document.querySelector('#delete-conversation-text').textContent"), /^Delete “Read the file src\/a\.js\.”\? This cannot be undone\./);
  await click(again, '#cancel-delete-conversation');
  assert.equal(await shown(again, '#confirm-delete-conversation'), false);
  assert.equal(await evaluate(again, "document.activeElement.className"), 'conversation-delete', 'Cancel returns to the button');
  assert.deepEqual(await stored(again), allBefore, 'Cancel deletes nothing');
  // Another tab can take it after the list was drawn.
  await evaluate(other, `navigator.locks.request('studio-session:${sessionId}', () => new Promise((release) => { window.__release = release; })) && true`);
  await waitFor('lock taken', () => evaluate(other, 'Boolean(window.__release)'));
  await click(again, '#conversation-list li:last-child .conversation-delete');
  await click(again, '#delete-conversation');
  await waitFor('not deleted while in use', async () => (await note(again)).includes('is open in another tab'));
  assert.deepEqual(await stored(again), allBefore);
  assert.equal(await evaluate(again, "Boolean(document.querySelector('#conversation-list li:last-child .conversation-delete'))"), false, 'the list shows that it is taken');
  await evaluate(other, 'window.__release()');
  await click(again, '#close-conversations');
  await listIn(again);
  // The one that cannot be opened can be deleted, with all its events.
  assert.ok((await stored(again, sessionId)).events > 0);
  await click(again, '#conversation-list li:last-child .conversation-delete');
  await click(again, '#delete-conversation');
  await waitFor('deleted', async () => (await note(again)) === 'Deleted “Read the file src/a.js.”.');
  assert.equal(await rowCount(again), 2);
  assert.deepEqual(await stored(again, sessionId), { session: false, events: 0 });
  const allAfter = await stored(again);
  assert.deepEqual(allAfter.sessions, allBefore.sessions.filter((id) => id !== sessionId), 'the others stay');
  assert.equal(await evaluate(again, "document.querySelector('#conversations-dialog').contains(document.activeElement)"), true, 'the focus stays in the dialog');
  // The other tab still lists it: picking it opens nothing else.
  const kept = await evaluate(other, "sessionStorage.getItem('studio-session')");
  await evaluate(other, "[...document.querySelectorAll('#conversation-list .conversation-open')].find((row) => !row.disabled).click()");
  await waitFor('gone', async () => (await note(other)) === 'That conversation was deleted in another tab.');
  assert.equal(await rowCount(other), 2);
  assert.equal(await evaluate(other, "sessionStorage.getItem('studio-session')"), kept);
  assert.deepEqual(await stored(other), allAfter, 'nothing was created');
  await click(again, '#close-conversations');
  await reloadReady(again);
  await listIn(again);
  assert.equal(await rowCount(again), 2, 'also after a reload');
  assert.equal(await evaluate(again, "sessionStorage.getItem('studio-session')"), own);
  // Deleting the one that is open starts a new one.
  await click(again, '#conversation-list li:has([aria-current]) .conversation-delete');
  assert.match(await evaluate(again, "document.querySelector('#delete-conversation-text').textContent"), /, the conversation that is open now\? .* A new one starts/);
  assert.ok((await stored(again, own)).events > 0);
  // When that fails, the tab keeps the conversation and its lock.
  const storedBefore = await stored(again);
  await breakDelete();
  await click(again, '#delete-conversation');
  await waitFor('deletion failed', async () => (await note(again)).startsWith('Could not delete'));
  await evaluate(again, 'window.__restoreDelete()');
  assert.deepEqual(await stored(again), storedBefore, 'nothing was deleted');
  assert.equal(await evaluate(again, "sessionStorage.getItem('studio-session')"), own);
  assert.equal(await evaluate(again, `navigator.locks.query().then(({ held }) => held.some(({ name }) => name === 'studio-session:${own}'))`), true, 'the tab still owns it');
  await click(again, '#conversation-list li:has([aria-current]) .conversation-delete');
  await click(again, '#delete-conversation');
  await waitFor('open one deleted', async () => (await note(again)) === 'Deleted “Read the file src/a.js.”.');
  assert.deepEqual(await stored(again, own), { session: false, events: 0 });
  assert.equal(await rowCount(again), 1, 'the other tab keeps its own');
  assert.equal(await shown(again, '#delete-all-conversations'), false, 'nothing to delete at once');
  assert.equal(await sessionText(again), 'New session');
  assert.deepEqual(await requestsShown(again), []);
  const fresh = await evaluate(again, "sessionStorage.getItem('studio-session')");
  assert.notEqual(fresh, own);
  assert.equal((await stored(again, fresh)).session, true);
  await click(again, '#close-conversations');
  await sendText(again, 'Please count messages.');
  assert.match((await finished(again)).result, /MESSAGE_COUNT:\d+/);
  await reloadReady(again);
  assert.equal(await sessionText(again), 'Session · 1 earlier turn', 'the new one goes on after a reload');
  assert.deepEqual(await stored(again, own), { session: false, events: 0 }, 'and the deleted one stays away');
  console.log('PASS a conversation can be deleted from the list, except one that another tab runs');

  // 10. Searching them, then deleting all of them at once: one that another tab runs, also when it was opened after the list was drawn, stays.
  for (const request of ['Please count messages about the Lighthouse.', 'Please count messages.', 'Please count messages.']) {
    await click(again, '#new-session');
    await waitFor('new session', async () => (await sessionText(again)) === 'New session');
    await sendText(again, request);
    await finished(again);
  }
  await listIn(again);
  assert.equal(await rowCount(again), 5);
  // Searching the list by title, date and content. "Delete all" is away meanwhile, because it would delete the hidden ones too.
  const search = async (text) => {
    await setFilter(again, '#conversation-filter', text);
    await waitFor('searched', async () => (await note(again)) !== 'Loading…');
    return evaluate(again, `({
      matches: [...document.querySelectorAll('#conversation-list li:not([hidden]) .conversation-match')].map((match) => match.textContent),
      titles: [...document.querySelectorAll('#conversation-list li:not([hidden]) span')].map((span) => span.textContent),
      note: document.querySelector('#conversations-note').textContent,
      deleteAll: !document.querySelector('#delete-all-conversations').hidden,
      asking: !document.querySelector('#confirm-delete-conversation').hidden,
    })`);
  };
  const everything = await search('');
  assert.equal(everything.titles.length, 5);
  assert.equal(everything.deleteAll, true);
  await click(again, '#delete-all-conversations');
  assert.deepEqual(await search(' lightHOUSE  count '), { matches: [''], titles: ['Please count messages about the Lighthouse.'], note: '1 conversation found.', deleteAll: false, asking: false });
  assert.deepEqual(await search('not-in-any-conversation'), { matches: [], titles: [], note: '0 conversations found.', deleteAll: false, asking: false });
  assert.equal((await search(String(new Date().getFullYear()))).titles.length, 5, 'the date counts too');
  // An answer is found too, and the row shows the place.
  const said = await search('lighthouse message_count:');
  assert.deepEqual(said.titles, ['Please count messages about the Lighthouse.']);
  assert.match(said.matches[0], /MESSAGE_COUNT:\d/);
  assert.deepEqual(await search(''), everything, 'clearing it shows all of them again');
  // Deleting a found one keeps the search and the others.
  const others = (await stored(again)).sessions.length - 1;
  await search('lighthouse');
  await click(again, '#conversation-list li:not([hidden]) .conversation-delete');
  await click(again, '#delete-conversation');
  await waitFor('the found one deleted', async () => (await note(again)) === 'Deleted “Please count messages about the Lighthouse.”.');
  assert.equal(await evaluate(again, "document.querySelectorAll('#conversation-list li:not([hidden])').length"), 0);
  assert.equal(await focused(again), 'close-conversations', 'the focus stays in the dialog');
  assert.equal((await stored(again)).sessions.length, others);
  await click(again, '#close-conversations');
  await listIn(again);
  assert.equal(await evaluate(again, "document.querySelector('#conversation-filter').value"), '', 'the search starts empty');
  assert.equal(await evaluate(again, "document.querySelectorAll('#conversation-list li:not([hidden])').length"), 4);
  console.log('PASS the conversations can be searched by title, date and content, and one that was found can be deleted');
  const ids = (await stored(again)).sessions;
  const [running, taken] = [await evaluate(other, "sessionStorage.getItem('studio-session')"), fresh];
  const lastOwn = await evaluate(again, "sessionStorage.getItem('studio-session')");
  await click(again, '#delete-all-conversations');
  assert.match(await evaluate(again, "document.querySelector('#delete-conversation-text').textContent"), /^Delete 3 conversations, including the one that is open now\?/);
  await click(again, '#cancel-delete-conversation');
  assert.equal(await focused(again), 'delete-all-conversations');
  assert.deepEqual((await stored(again)).sessions, ids, 'Cancel deletes nothing');
  const allStored = await stored(again);
  await breakDelete();
  await click(again, '#delete-all-conversations');
  await click(again, '#delete-conversation');
  await waitFor('deleting all failed', async () => (await note(again)).startsWith('Could not delete'));
  await evaluate(again, 'window.__restoreDelete()');
  assert.deepEqual(await stored(again), allStored, 'all or none');
  assert.equal(await evaluate(again, "sessionStorage.getItem('studio-session')"), lastOwn);
  assert.equal(await evaluate(again, `navigator.locks.query().then(({ held }) => held.some(({ name }) => name === 'studio-session:${lastOwn}'))`), true, 'the tab still owns its conversation');
  assert.equal(await evaluate(again, "document.querySelectorAll('.conversation-delete').length"), 3, 'and the others are not shown as open in another tab');
  await evaluate(other, `(() => { window.__release = null; void navigator.locks.request('studio-session:${taken}', () => new Promise((release) => { window.__release = release; })); })()`);
  await waitFor('lock taken', () => evaluate(other, 'Boolean(window.__release)'));
  await click(again, '#delete-all-conversations');
  await click(again, '#delete-conversation');
  await waitFor('all deleted', async () => (await note(again)) === 'Deleted 2 conversations.');
  assert.equal(await rowCount(again), 2);
  assert.equal(await shown(again, '#delete-all-conversations'), false);
  for (const id of [running, taken]) assert.ok((await stored(again, id)).events > 0, 'one that another tab runs stays');
  assert.deepEqual(await stored(again, lastOwn), { session: false, events: 0 });
  assert.equal(await sessionText(again), 'New session');
  assert.deepEqual((await stored(again)).sessions.filter((id) => ids.includes(id)).length, ids.length - 2, 'only those two are gone');
  await evaluate(other, 'window.__release()');
  await click(again, '#close-conversations');
  await reloadReady(again);
  assert.equal(await sessionText(again), 'New session');
  await listIn(again);
  assert.equal(await rowCount(again), 2, 'also after a reload');
  await click(again, '#close-conversations');
  console.log('PASS all conversations can be deleted at once, except those that another tab runs');
}

/** Going back to an earlier conversation: what stays behind, what the tab keeps, and what changed in the meantime. */
async function runReopened() {
  const { browserContextId } = await send('Target.createBrowserContext', {});
  await setUpProvider(browserContextId);
  const openHere = () => open(url.href, 'Ready', browserContextId);
  const close = async (page) => send('Target.closeTarget', { targetId: (await send('Target.getTargetInfo', {}, page)).targetInfo.targetId });
  let tab = await openHere();
  const ask = async (text, mode) => { await sendText(tab, text, mode); return finished(tab); };
  const startNew = async () => {
    await click(tab, '#new-session');
    await waitFor('new session', async () => (await sessionText(tab)) === 'New session');
  };
  /** Picks the conversation with this first request from the list. */
  const reopen = async (title) => {
    await chooseSessionAction(tab, '#open-conversations');
    await waitFor(`${title} listed`, () => evaluate(tab, `(() => {
      const row = [...document.querySelectorAll('#conversation-list .conversation-open')].find((button) => button.querySelector('span').textContent === ${JSON.stringify(title)});
      row?.click();
      return Boolean(row);
    })()`));
    await waitFor(`${title} loaded`, () => evaluate(tab, "!document.querySelector('#conversations-dialog').open && !document.querySelector('#session-menu-button').disabled"));
  };
  const ownId = () => evaluate(tab, "sessionStorage.getItem('studio-session')");
  /** The sessions that a tab of this profile has open. */
  const inUse = () => evaluate(tab, "navigator.locks.query().then(({ held }) => held.flatMap(({ name }) => name.startsWith('studio-session:') ? [name.slice(15)] : []))");
  const composer = () => evaluate(tab, "[document.querySelector('#agent-prompt').value, document.querySelector('#run').textContent]");
  /** Sets the size of the page and waits until the page knows it: a resize closes the session menu. */
  const resize = async (width, height) => {
    await evaluate(tab, "void (window.__resized = new Promise((done) => addEventListener('resize', () => done(), { once: true })))");
    await viewportOf(tab, width, height);
    await evaluate(tab, 'window.__resized');
  };

  // 1. A failed request stays in its conversation. What the user is writing comes along.
  const COUNT = 'Please count messages.';
  const FAILS = 'Edit src/a.js but fail401 now';
  await ask(COUNT);
  const counted = await ownId();
  await startNew();
  await ask(FAILS, 'code');
  const failed = await ownId();
  assert.deepEqual(await composer(), [FAILS, 'Retry']);
  await reopen(COUNT);
  assert.deepEqual([await ownId(), ...await composer()], [counted, '', 'Send']);
  await setFilter(tab, '#agent-prompt', 'My own draft');
  await reopen(FAILS);
  assert.deepEqual([await ownId(), ...await composer()], [failed, 'My own draft', 'Send']);
  assert.deepEqual(await requestsShown(tab), [FAILS], 'the request is still in its conversation');
  await setFilter(tab, '#agent-prompt', '');
  console.log('PASS a failed request does not follow the user into another conversation, and a draft does');

  // 2. A conversation that cannot be read: the tab goes on with the one it has, and still owns it.
  await evaluate(tab, `{
    const { getAll } = IDBObjectStore.prototype;
    window.__repair = () => { IDBObjectStore.prototype.getAll = getAll; };
    IDBObjectStore.prototype.getAll = function (range, ...rest) {
      if (range instanceof IDBKeyRange && range.lower[0] === ${JSON.stringify(counted)}) throw new Error('damaged record');
      return getAll.call(this, range, ...rest);
    };
  }`);
  await reopen(COUNT);
  assert.match((await state(tab)).status, /damaged record/);
  assert.deepEqual([await ownId(), await sessionText(tab), await requestsShown(tab)], [failed, 'Session · 1 earlier turn', [FAILS]]);
  assert.deepEqual(await inUse(), [failed]);
  await ask('Give me a short answer.');
  assert.equal(await sessionText(tab), 'Session · 2 turns');
  // The search still finds what was said in the others and says that one is missing. That one is found by its title.
  await chooseSessionAction(tab, '#open-conversations');
  await waitFor('conversations listed', () => evaluate(tab, "document.querySelectorAll('#conversation-list li').length === 2"));
  const search = async (text) => {
    await setFilter(tab, '#conversation-filter', text);
    await waitFor('searched', () => evaluate(tab, "document.querySelector('#conversations-note').textContent !== 'Loading…'"));
    return evaluate(tab, "[document.querySelector('#conversations-note').textContent, ...[...document.querySelectorAll('#conversation-list li:not([hidden]) span')].map((title) => title.textContent)]");
  };
  const missing = 'The content of 1 conversation could not be read.';
  assert.deepEqual(await search('short answer'), [`1 conversation found. ${missing}`, FAILS]);
  assert.deepEqual(await search('count messages'), [`1 conversation found. ${missing}`, COUNT]);
  await click(tab, '#close-conversations');
  console.log('PASS a conversation that cannot be read does not stop the search in the others');
  await evaluate(tab, 'window.__repair()');
  // The size of the context comes last. Without it the conversation is open, so no other tab may take it.
  await evaluate(tab, `{
    const { postMessage } = Worker.prototype;
    const { setTimeout: later } = window;
    let timeLimit; // of the latest engine call
    window.setTimeout = (run, ms, ...rest) => {
      if (ms === 15000) timeLimit = run;
      return later(run, ms, ...rest);
    };
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.op !== 'session_plan') return postMessage.call(this, message, ...rest);
      window.__dropped = true;
      later(timeLimit); // the engine never gets this call, and its time is up at once
    };
  }`);
  await reopen(COUNT);
  assert.equal(await evaluate(tab, 'window.__dropped'), true);
  assert.deepEqual([await ownId(), await inUse()], [counted, [counted]]);
  await reloadReady(tab);
  console.log('PASS when a conversation cannot be opened the tab keeps the one it has, and an open one stays its own');

  // 3. Someone who goes on elsewhere while a conversation loads is not interrupted.
  await resize(1400, 900);
  await evaluate(tab, `{
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function (...message) { setTimeout(() => postMessage.apply(this, message), 100); };
    const menu = document.querySelector('#session-menu-button');
    new MutationObserver((_, observer) => {
      if (!menu.disabled) return;
      observer.disconnect();
      document.querySelector('#file-filter').focus();
    }).observe(menu, { attributes: true });
  }`);
  await reopen(FAILS);
  assert.equal(await focused(tab), 'file-filter');
  await reloadReady(tab);
  console.log('PASS opening a conversation leaves the focus where the user has put it');

  // 4. Files that changed since: the list compares with the files as they are, and the model is told once.
  const elsewhere = await openHere();
  await propose(elsewhere, 'batch');
  await reviewed(elsewhere);
  await click(elsewhere, '#approve');
  await finished(elsewhere);
  await close(elsewhere);
  await reopen(TASKS.batch);
  assert.deepEqual(await changesShown(tab), ['Edited src/a.js', 'Created src/note.txt']);
  assert.ok((await fileOptions(tab)).includes('src/note.txt'), 'the Explorer has the new file');
  await startNew();
  await propose(tab, 'edit');
  await reviewed(tab);
  await click(tab, '#approve');
  const { revision } = await finished(tab);
  await evaluate(tab, `{
    const { fetch } = window;
    window.__sent = [];
    window.fetch = (input, init) => { if (typeof init?.body === 'string') window.__sent.push(init.body); return fetch(input, init); };
  }`);
  const sentBodies = () => evaluate(tab, 'window.__sent.splice(0)');
  const news = (body) => JSON.parse(body).messages.filter(({ role, content }) => role !== 'user' && JSON.stringify(content).includes('files changed outside this conversation'));
  await reopen(TASKS.batch);
  await ask(COUNT);
  await ask(COUNT);
  const bodies = await sentBodies();
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.equal(news(body).length, 1);
    assert.match(JSON.stringify(news(body)), new RegExp(`now at revision ${revision}`));
  }
  // Stop is not missed while the app looks for changed files, when there is no request yet to abort.
  await evaluate(tab, `{
    const { getFile } = FileSystemFileHandle.prototype;
    FileSystemFileHandle.prototype.getFile = function () {
      const stop = document.querySelector('#stop');
      if (!stop.disabled) {
        FileSystemFileHandle.prototype.getFile = getFile;
        stop.click();
      }
      return getFile.call(this);
    };
  }`);
  const { status } = await ask(COUNT);
  assert.deepEqual([status, (await sentBodies()).length, ...await composer()], ['Stopped', 0, COUNT, 'Retry']);
  await startNew();
  await ask(COUNT);
  assert.deepEqual((await sentBodies()).flatMap(news), [], 'a new conversation has seen no files');
  console.log('PASS a conversation that is opened again shows and tells the model that files changed');

  // 5. A key that was typed into a request before it was saved in Settings.
  const LATE_KEY = 'sk-made-up-late-key-0123456789';
  await ask(`${COUNT} My key is ${LATE_KEY}`);
  assert.ok((await sentBodies()).some((body) => body.includes(LATE_KEY)), 'nobody could know it yet');
  await pickProvider(tab, 'openai', NEEDS_KEY);
  await setFilter(tab, '#provider-key', LATE_KEY);
  await waitFor('key saved', () => evaluate(tab, "document.querySelector('#credential-status').textContent.includes('saved encrypted')"));
  await pickProvider(tab, 'openrouter', 'Ready');
  await ask(COUNT);
  const [afterwards] = await sentBodies();
  assert.ok(!afterwards.includes(LATE_KEY) && afterwards.includes('My key is [redacted]'));
  await chooseSessionAction(tab, '#open-session-history');
  await waitFor('history', () => evaluate(tab, "document.querySelectorAll('#session-history li').length > 0"));
  assert.equal(await evaluate(tab, `document.body.textContent.includes(${JSON.stringify(LATE_KEY)})`), false);
  await click(tab, '#close-session-dialog');
  console.log('PASS a key that was saved later is removed from the history that is sent and shown');

  // 6. The whole menu is within reach on a short screen, and the next start shows the conversation and not the empty session.
  await resize(844, 390);
  await switchPanel(tab, 'agent');
  await click(tab, '#session-menu-button');
  const reachable = await evaluate(tab, `[...document.querySelectorAll('#session-menu button')].map((button) => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return document.elementFromPoint(left + width / 2, top + height / 2) === button && top >= 0 && top + height <= innerHeight;
  })`);
  assert.deepEqual(reachable, [true, true, true, true]);
  await click(tab, '#session-menu-button');
  const last = await requestsShown(tab);
  await startNew();
  await close(tab);
  tab = await openHere();
  assert.deepEqual(await requestsShown(tab), last);
  console.log('PASS the session menu fits a short screen and the app starts with the last conversation');
}

async function runStaticPreview() {
  const tab = await open();
  await send('Page.enable', {}, tab);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, tab);
  await switchPanel(tab, 'preview');
  await click(tab, '#open-preview-sample');
  await previewRevision(tab, 1);
  assert.equal(await waitFor('sample page painted', () => inspectPreview(tab, "document.querySelector('h1')?.textContent")), 'Make room for curiosity.');
  await click(tab, '#compare-preview');
  await waitFor('responsive comparison dialog', () => evaluate(tab, `(() => {
    if (!document.querySelector('#compare-dialog').open) return false;
    const frames = [...document.querySelectorAll('#compare-frames iframe')];
    return frames.length === 3
      && frames.map((frame) => frame.style.width).join(',') === '390px,768px,1440px'
      && document.querySelector('#compare-note').textContent.includes('saved revision r1')
      && document.querySelector('#compare-note').textContent.includes('Inert static');
  })()`));
  const layoutDownloads = join(profile, 'layout-downloads');
  await mkdir(layoutDownloads, { recursive: true });
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: layoutDownloads }, tab);
  await click(tab, '#save-layout-record');
  const layoutFile = await waitFor('layout record downloaded', async () => (await readdir(layoutDownloads)).find((name) => name.endsWith('.json')));
  assert.match(layoutFile, /^layout-.+-r1\.json$/);
  assert.deepEqual(JSON.parse(await readFile(join(layoutDownloads, layoutFile), 'utf8')).viewports, [390, 768, 1440]);
  await click(tab, '#compare-close');
  await waitFor('comparison frames released', () => evaluate(tab, "!document.querySelector('#compare-dialog').open && !document.querySelector('#compare-frames iframe')"));
  await click(tab, '#compare-preview');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, tab);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, tab);
  await waitFor('Escape releases comparison frames', () => evaluate(tab, "!document.querySelector('#compare-dialog').open && !document.querySelector('#compare-frames iframe')"));
  assert.equal(await evaluate(tab, `(() => {
    const iframe = document.querySelector('#preview-stage iframe');
    return iframe.getAttribute('sandbox') === '' && iframe.contentDocument === null
      && getComputedStyle(document.querySelector('#editor-pane')).display !== 'none';
  })()`), true, 'opaque preview appears alongside the desktop editor');
  const file = await chooseFile(tab, 'index.html');
  const draft = file.replace('Make room for curiosity.', 'Changes from a saved revision.');
  await click(tab, '#unlock-file');
  await setFilter(tab, '#file-preview', draft);
  assert.equal(await inspectPreview(tab, "document.querySelector('h1').textContent"), 'Make room for curiosity.');
  await click(tab, '#cancel-file-edit');
  await chooseFile(tab, 'index.html');
  await previewRevision(tab, 1);
  await click(tab, '#unlock-file');
  await setFilter(tab, '#file-preview', draft);
  await click(tab, '#save-file');
  await previewRevision(tab, 2);
  await waitFor('saved text painted', () => inspectPreview(tab, "document.querySelector('h1')?.textContent === 'Changes from a saved revision.'"));

  const hits = [];
  const observation = createServer((request, response) => {
    hits.push(request.url);
    response.writeHead(204).end();
  });
  observation.listen(0, '127.0.0.1');
  await once(observation, 'listening');
  try {
    const endpoint = `http://127.0.0.1:${observation.address().port}`;
    const html = `<!doctype html><html><head>
      <meta http-equiv="refresh" content="0; url=${endpoint}/refresh">
      <link rel="stylesheet" href="../styles/nested.css">
      <link rel="stylesheet" href="${endpoint}/stylesheet">
      <script>document.documentElement.dataset.ran = 'yes'; fetch('${endpoint}/script')</script>
      </head><body onload="document.documentElement.dataset.ran='yes'">
      <main><h1 class="entry">Nested page</h1>
      <img id="local" src="../images/Pom%C3%A9lo.png" srcset="${endpoint}/srcset 2x" alt="Local icon">
      <img id="missing" src="../images/missing.png" alt="Missing image">
      <img id="protected" src="../secrets/protected.png" alt="Protected image">
      <img src="../../../outside.png"><img src="${endpoint}/image">
      <a href="${endpoint}/navigation" target="_blank">External link</a>
      <iframe src="${endpoint}/frame"></iframe><form action="${endpoint}/form"><button>Send</button></form>
      </main></body></html>`;
    const css = `@import url("${endpoint}/import");
      main { background-image: url("../images/Pom%C3%A9lo.png"); }
      .entry { color: rgb(78, 90, 123); }
      @media (max-width: 500px) { .entry { color: rgb(12, 34, 56); } }
      body { background-image: image-set("${endpoint}/image-set" 1x); cursor: url("${endpoint}/cursor"), auto; }`;
    const icon = (await readFile('public/icons/icon-192.png')).toString('base64');
    await seedPreviewFiles(tab, {
      'pages/about.html': Buffer.from(html).toString('base64'),
      'styles/nested.css': Buffer.from(css).toString('base64'),
      'images/Pomélo.png': icon,
      'secrets/protected.png': icon,
      'app/counter.html': Buffer.from(`<!doctype html><html><head><title>Counter</title></head><body>
        <main><h1>Counter</h1><button id="inc" type="button">Add</button> <span id="count">0</span></main>
        <script src="counter.js"></script>
        <script>
          try { void parent.document.body; } catch (error) { document.documentElement.dataset.parent = error.name; }
          try { void localStorage.length; } catch (error) { document.documentElement.dataset.storage = error.name; }
          fetch('${endpoint}/script').catch(() => { document.documentElement.dataset.fetch = 'blocked'; });
        </script></body></html>`).toString('base64'),
      'app/counter.js': Buffer.from(`document.getElementById('inc').addEventListener('click', () => {
          const count = document.getElementById('count');
          count.textContent = String(Number(count.textContent) + 1);
          console.log('count ' + count.textContent);
        });`).toString('base64'),
      'app/react.html': Buffer.from('<!doctype html><html><body><div id="root"></div><script type="module" src="react-main.tsx"></script></body></html>').toString('base64'),
      'app/react-main.tsx': Buffer.from(`import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { label } from './util';
function App({ title }: { title: string }) {
  const [n, setN] = useState<number>(0);
  return <main><h1>{title}</h1><button id="inc" type="button" onClick={() => setN(n + 1)}>Add</button> <span id="count">{n}</span></main>;
}
createRoot(document.getElementById('root')!).render(<App title={label('React')} />);`).toString('base64'),
      'app/util.ts': Buffer.from("export const label = (name: string): string => name + ' project';").toString('base64'),
      'app/vue.html': Buffer.from('<!doctype html><html><head><script type="module" src="vue-main.ts"></script></head><body><div id="root"></div></body></html>').toString('base64'),
      'app/vue-main.ts': Buffer.from(`import { createApp } from 'vue';
import Counter from './Counter.vue';
createApp(Counter).mount('#root');`).toString('base64'),
      'app/Counter.vue': Buffer.from(`<script setup lang="ts">
import { ref } from 'vue';
const count = ref<number>(0);
</script>
<template><main><h1>Vue project</h1><button id="inc" type="button" @click="count++">Add</button> <span id="count">{{ count }}</span></main></template>`).toString('base64'),
      'app/ts.html': Buffer.from('<!doctype html><html><body><button id="inc" type="button">Add</button> <span id="count">0</span><script src="ts-main.ts"></script></body></html>').toString('base64'),
      'app/ts-main.ts': Buffer.from(`enum Step { One = 1 }
let total: number = 0;
document.getElementById('inc')!.addEventListener('click', () => { total += Step.One; document.getElementById('count')!.textContent = String(total); });`).toString('base64'),
      'site/cta.html': Buffer.from(['<!doctype html>', '<html><head><style>.cta { color: #123; }</style></head><body>', '<main>', '<h1 id="hero">Hero</h1>', '<button class="cta primary" id="buy">Buy</button>', '<button class="cta primary">Other</button>', '</main>', '</body></html>', ''].join(String.fromCharCode(10))).toString('base64'),
      'app/bad.html': Buffer.from('<!doctype html><html><body><p id="ok">Loaded</p><script type="module" src="bad.ts"></script></body></html>').toString('base64'),
      'app/bad.ts': Buffer.from(`import _ from 'lodash';
console.log(_);`).toString('base64'),
      'app/broken.html': Buffer.from('<!doctype html><html><body><p id="ok">Loaded</p><script>throw new Error("boom")</script><script>console.log("after")</script></body></html>').toString('base64'),
    });
    await click(tab, '#refresh-files');
    await waitFor('nested entry listed', () => evaluate(tab,
      "[...document.querySelector('#preview-entry').options].some(option => option.value === 'pages/about.html')"));
    await evaluate(tab, `{
      const entry = document.querySelector('#preview-entry');
      entry.value = 'pages/about.html';
      entry.dispatchEvent(new Event('change'));
      const width = document.querySelector('#preview-width');
      width.value = '390';
      width.dispatchEvent(new Event('change'));
    }`);
    await previewRevision(tab, 3);
    await waitFor('nested page CSS and local image painted', () => inspectPreview(tab, `(() => {
      const heading = document.querySelector('.entry');
      return heading?.textContent === 'Nested page' && innerWidth === 390
        && getComputedStyle(heading).color === 'rgb(12, 34, 56)'
        && getComputedStyle(document.querySelector('main')).backgroundImage.startsWith('url("data:image/png')
        && document.querySelector('#local').naturalWidth === 192;
    })()`));
    assert.equal(await inspectPreview(tab, `(() => {
      let parentDenied = false;
      try { void parent.document.body; } catch (error) { parentDenied = error.name === 'SecurityError'; }
      return parentDenied && !document.documentElement.dataset.ran
        && !document.querySelector('script, iframe, form, a[href], [onload], [srcset], #protected[src]');
    })()`), true);
    assert.match(await evaluate(tab, "document.querySelector('#preview-issues').textContent"), /blocked or unsupported resource/);
    assert.match(await evaluate(tab, "document.querySelector('#preview-issues').textContent"), /Missing file: images\/missing\.png/);
    await evaluate(tab, `{
      const width = document.querySelector('#preview-width');
      width.value = '768';
      width.dispatchEvent(new Event('change'));
    }`);
    await waitFor('tablet preview media query', () => inspectPreview(tab,
      "innerWidth === 768 && getComputedStyle(document.querySelector('.entry')).color === 'rgb(78, 90, 123)'"));
    assert.deepEqual(hits, [], 'external requests never reached the independent observation server');

    // M2: opt-in sandboxed scripts. Off by default; every claim is observed from inside the frame or from the Studio.
    const chooseEntry = (path) => evaluate(tab, `{
      const entry = document.querySelector('#preview-entry');
      entry.value = ${JSON.stringify(path)};
      entry.dispatchEvent(new Event('change'));
    }`);
    await waitFor('app pages listed', () => evaluate(tab,
      "[...document.querySelector('#preview-entry').options].some(option => option.value === 'app/counter.html')"));
    await chooseEntry('app/counter.html');
    await previewRevision(tab, 3);
    assert.equal(await evaluate(tab, "document.querySelector('#preview-scripts').checked"), false, 'scripts are off by default');
    // The revision text already matches the page shown before, so wait for the counter page itself.
    await waitFor('counter page rendered', () => inspectPreview(tab, "document.querySelector('#count')?.textContent === '0'"));
    assert.equal(await inspectPreview(tab, "document.querySelector('#inc').click(), document.querySelector('#count').textContent"), '0', 'inert page ignores clicks');
    await evaluate(tab, "{ const box = document.querySelector('#preview-scripts'); box.checked = true; box.dispatchEvent(new Event('change')); }");
    await waitFor('script gate decided', () => evaluate(tab,
      "document.querySelector('#preview-mode-text').textContent.startsWith('Sandboxed scripts on') || document.querySelector('#preview-script-state').textContent.startsWith('Scripts blocked')"));
    assert.equal(await evaluate(tab, "document.querySelector('#preview-scripts').checked"), true, await evaluate(tab, "document.querySelector('#preview-script-state').textContent"));
    await previewRevision(tab, 3);
    await waitFor('script page ready', () => inspectPreview(tab, "document.documentElement.dataset.parent === 'SecurityError'"));
    assert.equal(await evaluate(tab, `(() => {
      const frame = document.querySelector('#preview-stage iframe');
      return frame.getAttribute('sandbox') === 'allow-scripts' && frame.contentDocument === null;
    })()`), true, 'scripts run only in an opaque sandbox');
    assert.equal(await inspectPreview(tab, "document.querySelector('#inc').click(), document.querySelector('#inc').click(), document.querySelector('#count').textContent"), '2', 'local script updates the counter');
    assert.equal(await inspectPreview(tab, "document.documentElement.dataset.storage"), 'SecurityError');
    await waitFor('fetch blocked inside the frame', () => inspectPreview(tab, "document.documentElement.dataset.fetch === 'blocked'"));
    await waitFor('console shows ready and counter output at the saved revision', () => evaluate(tab, `(() => {
      const lines = [...document.querySelectorAll('#preview-console li')].map(item => item.textContent);
      return lines.includes('r3 · ready') && lines.includes('r3 · log: count 2');
    })()`));
    await chooseEntry('app/broken.html');
    await previewRevision(tab, 3);
    await waitFor('failing script reported with the Studio revision', () => evaluate(tab, `(() => {
      const lines = [...document.querySelectorAll('#preview-console li')].map(item => item.textContent);
      return lines.some(line => line.startsWith('r3 · error: Uncaught Error: boom')) && lines.includes('r3 · log: after');
    })()`));
    assert.equal(await evaluate(tab, "document.querySelector('#preview-summary').textContent.startsWith('Saved r3')"), true);
    await evaluate(tab, "document.querySelector('#stop-preview').click()");
    assert.equal(await evaluate(tab, "document.querySelector('#preview-stage').childElementCount + document.querySelectorAll('#preview-console li').length"), 0, 'Stop removes the frame and its console');
    await evaluate(tab, "{ const box = document.querySelector('#preview-scripts'); box.checked = false; box.dispatchEvent(new Event('change')); }");
    await chooseEntry('app/counter.html');
    await previewRevision(tab, 3);
    assert.equal(await evaluate(tab, "document.querySelector('#preview-stage iframe').getAttribute('sandbox')"), '', 'turning scripts off restores the inert frame');
    await chooseEntry('pages/about.html');
    await previewRevision(tab, 3);
    assert.deepEqual(hits, [], 'sandboxed scripts never reached the independent observation server');

    // M3: TypeScript, React and Vue sources compile in the browser and run in the same sandbox.
    await evaluate(tab, "{ const box = document.querySelector('#preview-scripts'); box.checked = true; box.dispatchEvent(new Event('change')); }");
    for (const [page, heading] of [['app/ts.html', null], ['app/react.html', 'React project'], ['app/vue.html', 'Vue project']]) {
      await chooseEntry(page);
      await previewRevision(tab, 3);
      await waitFor(`${page} compiled and painted`, () => inspectPreview(tab, "Boolean(document.querySelector('#inc'))"));
      await inspectPreview(tab, "document.querySelector('#inc').click(), document.querySelector('#inc').click(), true");
      try {
        await waitFor(`${page} updates its counter`, () => inspectPreview(tab, "document.querySelector('#inc').click(), Number(document.querySelector('#count').textContent) >= 2"));
      } catch (error) {
        console.log(page, 'console:', await evaluate(tab, "[...document.querySelectorAll('#preview-console li')].map(item => item.textContent).join(' | ')"),
          'issues:', await evaluate(tab, "document.querySelector('#preview-issues').textContent"), 'count:', await inspectPreview(tab, "document.querySelector('#count')?.textContent"));
        throw error;
      }
      if (heading) assert.equal(await inspectPreview(tab, "document.querySelector('h1').textContent"), heading);
    }
    await chooseEntry('app/bad.html');
    await previewRevision(tab, 3);
    await waitFor('missing package reported', () => evaluate(tab, "document.querySelector('#preview-issues').textContent.includes('Missing import: lodash')"));
    assert.equal(await inspectPreview(tab, "document.querySelector('#ok')?.textContent"), 'Loaded', 'a failed compile still shows the rest of the page');
    await evaluate(tab, "{ const box = document.querySelector('#preview-scripts'); box.checked = false; box.dispatchEvent(new Event('change')); }");
    await chooseEntry('pages/about.html');
    await previewRevision(tab, 3);
    assert.deepEqual(hits, [], 'compiled projects never reached the independent observation server');
    console.log('PASS TypeScript, React and Vue project files compile in the browser and run in the sandbox; a missing package is reported');

    // M4 slice: pick an element, see its saved source line and whether the style is shared, and open that line.
    await waitFor('site page listed', () => evaluate(tab,
      "[...document.querySelector('#preview-entry').options].some(option => option.value === 'site/cta.html')"));
    await chooseEntry('site/cta.html');
    await previewRevision(tab, 3);
    // inspectPreview answers false while the sandbox frame is still being attached, so wait for a real count.
    await waitFor('source markers exist only in pick mode', async () => (await inspectPreview(tab, "document.querySelectorAll('[data-studio-src]').length")) === 0);
    await evaluate(tab, "{ const box = document.querySelector('#preview-pick'); box.checked = true; box.dispatchEvent(new Event('change')); }");
    await waitFor('pick mode ready', () => evaluate(tab, "document.querySelector('#preview-mode-text').textContent.startsWith('Pick mode')"));
    await previewRevision(tab, 3);
    await waitFor('source markers painted', () => inspectPreview(tab, "document.querySelectorAll('[data-studio-src]').length > 0"));
    assert.equal(await evaluate(tab, "document.querySelector('#preview-scripts').checked"), false);
    await inspectPreview(tab, "document.querySelector('#hero').click(), true");
    await waitFor('heading pick reported', () => evaluate(tab, `(() => {
      const text = document.querySelector('#preview-selection').textContent;
      return text.includes('<h1> at site/cta.html:4 column 1') && text.includes('saved r3') && !text.includes('Shared');
    })()`));
    await inspectPreview(tab, "document.querySelector('#buy').click(), true");
    await waitFor('button pick reports shared styling', () => evaluate(tab, `(() => {
      const text = document.querySelector('#preview-selection').textContent;
      return text.includes('<button class="cta primary"> at site/cta.html:5') && text.includes('Shared by 2 elements')
        && text.includes('CSS rule .cta matches 2 elements');
    })()`));
    const priorDraft = await evaluate(tab, "document.querySelector('#agent-prompt').value");
    await click(tab, '#ask-selected');
    await waitFor('sample cannot target agent workspace', () => evaluate(tab, "document.querySelector('#status').textContent.includes('active agent workspace')"));
    assert.equal(await evaluate(tab, "document.querySelector('#agent-prompt').value"), priorDraft);
    await click(tab, '#open-source');
    await waitFor('editor opens the picked line', () => evaluate(tab, `(() => {
      const editor = document.querySelector('#file-preview');
      return document.querySelector('#editor-file-name').textContent === 'site/cta.html' && !document.querySelector('#file-editor').hidden
        && editor.value.slice(0, editor.selectionStart).split(String.fromCharCode(10)).length === 5;
    })()`));
    await evaluate(tab, "{ const box = document.querySelector('#preview-pick'); box.checked = false; box.dispatchEvent(new Event('change')); }");
    await chooseEntry('pages/about.html');
    await previewRevision(tab, 3);
    assert.deepEqual(hits, [], 'pick mode never reached the independent observation server');
    console.log('PASS pick mode maps a clicked element to its saved line, flags shared styling, opens the editor there, and runs no project scripts');

    // M4: React and Vue components map their rendered DOM back to the source file that declared the element.
    await evaluate(tab, "{ const scripts = document.querySelector('#preview-scripts'); scripts.checked = true; scripts.dispatchEvent(new Event('change')); }");
    await waitFor('script gate ready for mapped picks', () => evaluate(tab, "document.querySelector('#preview-scripts').checked"));
    await evaluate(tab, "{ const pick = document.querySelector('#preview-pick'); pick.checked = true; pick.dispatchEvent(new Event('change')); }");
    await waitFor('mapped pick ready', () => evaluate(tab, "document.querySelector('#preview-pick').checked"));
    for (const [page, file, selector] of [['app/react.html', 'app/react-main.tsx', '#inc'], ['app/vue.html', 'app/Counter.vue', '#inc']]) {
      await chooseEntry(page);
      await previewRevision(tab, 3);
      await waitFor(`${page} mapped DOM ready`, () => inspectPreview(tab, `Boolean(document.querySelector('${selector}[data-studio-src]'))`));
      await inspectPreview(tab, `document.querySelector('${selector}').click(), true`);
      await waitFor(`${page} pick names its source file`, () => evaluate(tab, `document.querySelector('#preview-selection').textContent.includes('${file}:')`));
      await click(tab, '#open-source');
      await waitFor(`${page} source opened`, () => evaluate(tab, `document.querySelector('#editor-file-name').textContent === '${file}' && !document.querySelector('#file-editor').hidden`));
    }
    await evaluate(tab, "{ const pick = document.querySelector('#preview-pick'); pick.checked = false; pick.dispatchEvent(new Event('change')); const scripts = document.querySelector('#preview-scripts'); scripts.checked = false; scripts.dispatchEvent(new Event('change')); }");
    await chooseEntry('pages/about.html');
    await previewRevision(tab, 3);
    assert.deepEqual(hits, [], 'compiled pick mode never reached the independent observation server');
    console.log('PASS React and Vue picks map rendered elements back to their component source files');
    console.log('PASS opt-in sandboxed scripts: counter updates, parent and storage denied, fetch blocked, errors carry the saved revision, Stop and off restore the inert frame');

    await evaluate(tab, "document.querySelector('#reload-preview').click(); document.querySelector('#stop-preview').click()");
    await sleep(150);
    assert.equal(await evaluate(tab, "document.querySelector('#preview-stage').childElementCount"), 0);
    await click(tab, '#reload-preview');
    await previewRevision(tab, 3);

    const downloads = join(profile, 'preview-downloads');
    await mkdir(downloads);
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await click(tab, '#export-zip');
    const download = join(downloads, 'byok-agent-preview-sample-r3.zip');
    await waitFor('preview workspace ZIP downloaded', async () => {
      const zip = await readFile(download).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      return zip && zip.length >= 22 && zip.readUInt32LE(zip.length - 22) === 0x06054b50;
    });
    await click(tab, '#open-archive');
    await setArchive(tab, download);
    await waitFor('preview ZIP selected', () => evaluate(tab, "!document.querySelector('#verify-zip').disabled"));
    await click(tab, '#verify-zip');
    await waitFor('preview ZIP verified', () => evaluate(tab,
      "document.querySelector('#archive-status').textContent.startsWith('Workspace manifest and SHA-256 verified')"));
    await click(tab, '#restore-zip');
    await waitFor('preview ZIP restored and selected', () => evaluate(tab, `!document.querySelector('#archive-dialog').open
      && document.querySelector('#file-workspace').value.startsWith('byok-agent-restored-')`));
    await previewRevision(tab, 1);
    await evaluate(tab, `{
      const entry = document.querySelector('#preview-entry');
      entry.value = 'pages/about.html';
      entry.dispatchEvent(new Event('change'));
    }`);
    await waitFor('restored nested page rendered', () => inspectPreview(tab,
      "document.querySelector('.entry')?.textContent === 'Nested page' && document.querySelector('#local')?.naturalWidth === 192"));
    assert.deepEqual(hits, [], 'restored workspace preview also denies external requests');

    await evaluate(tab, `{
      const picker = document.querySelector('#file-workspace');
      picker.value = '';
      picker.dispatchEvent(new Event('change'));
    }`);
    assert.equal(await evaluate(tab, "document.querySelector('#preview-stage').childElementCount"), 0);
    console.log('PASS preview renders saved and ZIP-restored HTML, relative CSS and images at both widths, blocks external traffic, and discards stopped or switched frames');

    if (testOfflineReload) {
      await setOffline(tab, true);
      await waitFor('preview test offline', () => evaluate(tab, '!navigator.onLine && Boolean(navigator.serviceWorker.controller)'));
      await evaluate(tab, 'window.beforePreviewReload = true');
      await send('Page.reload', {}, tab);
      await waitFor('studio reopened offline', () => evaluate(tab,
        "!window.beforePreviewReload && !navigator.onLine && document.querySelector('#status')?.textContent === 'Ready'"));
      await waitFor('saved sample available offline', () => evaluate(tab,
        "[...document.querySelector('#file-workspace').options].some(option => option.value === 'byok-agent-preview-sample')"));
      await evaluate(tab, `{
        const workspace = document.querySelector('#file-workspace');
        workspace.value = 'byok-agent-preview-sample';
        workspace.dispatchEvent(new Event('change'));
      }`);
      await switchPanel(tab, 'preview');
      await waitFor('nested HTML available offline', () => evaluate(tab, "[...document.querySelector('#preview-entry').options].some(option => option.value === 'pages/about.html')"));
      await evaluate(tab, `{
        const entry = document.querySelector('#preview-entry');
        entry.value = 'pages/about.html';
        entry.dispatchEvent(new Event('change'));
      }`);
      await previewRevision(tab, 3);
      await waitFor('local image decoded offline', () => inspectPreview(tab,
        "document.querySelector('.entry')?.textContent === 'Nested page' && document.querySelector('#local')?.naturalWidth === 192"));
      await setOffline(tab, false);
      console.log('PASS saved preview HTML, CSS parser and raster images reopen from OPFS offline');
    }
  } finally {
    await new Promise((resolve) => observation.close(resolve));
  }
}

// Drag, keyboard and persistence of the pane separators, in its own tab so the preview flow above is unaffected.
async function runPaneResize() {
  // Close earlier tabs first: a hidden one still reading would keep the workspace lock the new tab needs.
  for (const target of (await send('Target.getTargets')).targetInfos) {
    if (target.type === 'page' && target.url.startsWith(url.origin)) await send('Target.closeTarget', { targetId: target.targetId });
  }
  const tab = await open();
  const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, tab);
  const widths = () => evaluate(tab, `['#files-pane', '#agent-pane'].map((pane) => Math.round(document.querySelector(pane).getBoundingClientRect().width))`);
  const becomes = (description, expected) => waitFor(`${description}: ${expected.join(' / ')}`, async () => (await widths()).join() === expected.join());
  const stored = () => evaluate(tab, "JSON.parse(localStorage.getItem('studio-pane-widths') ?? '{}')");
  const separator = (side) => `.pane-resizer[data-side="${side}"]`;
  const centre = (side) => evaluate(tab, `(() => {
    const box = document.querySelector('${separator(side)}').getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  const mouse = (type, x, y, extra) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra }, tab);
  const drag = async (side, delta) => {
    const { x, y } = await centre(side);
    await mouse('mousePressed', x, y, { buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 8; step++) await mouse('mouseMoved', x + delta * step / 8, y, { buttons: 1 });
    await mouse('mouseReleased', x + delta, y, { buttons: 0, clickCount: 1 });
  };
  const doubleClick = async (side) => {
    const { x, y } = await centre(side);
    for (const clickCount of [1, 2]) {
      await mouse('mousePressed', x, y, { buttons: 1, clickCount });
      await mouse('mouseReleased', x, y, { buttons: 0, clickCount });
    }
  };
  const press = async (side, key, code, shift = false) => {
    await evaluate(tab, `document.querySelector('${separator(side)}').focus()`);
    const event = { key, code: key, windowsVirtualKeyCode: code, modifiers: shift ? 8 : 0 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event }, tab);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event }, tab);
  };

  await viewport(1919, 935);
  await evaluate(tab, "localStorage.removeItem('studio-pane-widths')");
  await reloadReady(tab);
  await becomes('default widths', [260, 420]);

  await drag('files', 100);
  await becomes('Explorer dragged wider', [360, 420]);
  await reloadReady(tab);
  await becomes('Explorer width after reload', [360, 420]);
  await doubleClick('files');
  await becomes('double-click default', [260, 420]);
  assert.deepEqual(await stored(), {});

  await press('files', 'ArrowRight', 39);
  await becomes('ArrowRight', [276, 420]);
  await press('agent', 'ArrowLeft', 37, true);
  await becomes('Shift+ArrowLeft', [276, 484]);
  await press('files', 'End', 35);
  await becomes('End', [480, 484]);
  await press('files', 'Home', 36);
  await becomes('Home', [220, 484]);
  await press('files', 'Enter', 13);
  await becomes('Enter default', [260, 484]);
  assert.equal(await evaluate(tab, `document.querySelector('${separator('agent')}').getAttribute('aria-valuenow')`), '484');
  await press('agent', 'Enter', 13);
  await becomes('agent default', [260, 420]);

  await switchPanel(tab, 'preview');
  await click(tab, '#open-preview-sample');
  await waitFor('preview frame', () => evaluate(tab, "Boolean(document.querySelector('#preview-stage iframe'))"));
  // Leftwards from the separator, so the pointer travels across the sandboxed preview frame.
  await drag('agent', -200);
  await becomes('dragged over the preview frame', [260, 620]);
  assert.equal(await evaluate(tab, "document.querySelector('.workbench').dataset.resizing ?? ''"), '');
  await press('agent', 'End', 35);
  await viewport(1440, 900);
  const middle = () => evaluate(tab, `['#editor-pane', '#preview-pane'].reduce((sum, pane) => sum + document.querySelector(pane).getBoundingClientRect().width, 0)`);
  await waitFor('split preview keeps 720px after a window resize', async () => (await middle()) >= 719);
  const preferred = (await stored()).agent;
  await press('agent', 'ArrowLeft', 37);
  assert.equal((await stored()).agent, preferred, 'a keypress against the limit keeps the wider preference');
  await click(tab, '#close-preview');
  await waitFor('closing split re-clamps to the preferred width', async () => (await widths())[1] === Math.min(preferred, 1440 - 44 - 3 - 360 - 259));

  await viewport(375, 800);
  await waitFor('separators hidden when stacked', () => evaluate(tab, `[...document.querySelectorAll('.pane-resizer')].length === 2
    && [...document.querySelectorAll('.pane-resizer')].every((element) => {
      element.focus();
      return getComputedStyle(element).display === 'none' && document.activeElement !== element;
    })`));
  await switchPanel(tab, 'agent');
  assert.equal((await widths())[1], 375, 'the stored width does not affect the stacked layout');
  await evaluate(tab, "localStorage.removeItem('studio-pane-widths')");
  console.log('PASS pane separators drag, persist, reset, follow the keyboard, keep limits and hide when stacked');
}

// Appearance: System follows the OS, an explicit choice wins and is set before the app runs, and the chrome colour follows.
async function runTheme() {
  const { browserContextId } = await send('Target.createBrowserContext', {});
  const emulate = (tab, scheme) => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] }, tab);
  const look = (tab) => evaluate(tab, `(() => {
    const header = getComputedStyle(document.querySelector('.studio-bar')).backgroundColor.match(/\\d+/g).map(Number);
    return {
      theme: document.documentElement.dataset.theme,
      choice: document.querySelector('#theme').value,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      matches: document.querySelector('meta[name="theme-color"]').content === '#' + header.map((v) => v.toString(16).padStart(2, '0')).join(''),
    };
  })()`);
  const becomes = async (tab, theme, choice) => {
    await waitFor(`${choice} showing ${theme}`, async () => (await look(tab)).theme === theme && (await look(tab)).choice === choice);
    assert.deepEqual(await look(tab), { theme, choice, scheme: theme, matches: true });
  };
  const choose = (tab, value) => evaluate(tab, `{ const t = document.querySelector('#theme'); t.value = ${JSON.stringify(value)}; t.dispatchEvent(new Event('change')); }`);
  const tab = await open(url.href, NEEDS_KEY, browserContextId);
  await emulate(tab, 'dark');
  await becomes(tab, 'dark', 'system');
  await emulate(tab, 'light');
  await becomes(tab, 'light', 'system');

  const other = await open(url.href, NEEDS_KEY, browserContextId);
  await emulate(other, 'light');
  await choose(tab, 'dark');
  await becomes(tab, 'dark', 'dark');
  await becomes(other, 'dark', 'dark');
  await emulate(tab, 'dark');
  await emulate(tab, 'light');
  await becomes(tab, 'dark', 'dark');

  // Recorded as <body> appears, before any module has run. The choice is the opposite of the emulated system.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((_, observer) => {
    if (!document.body) return;
    window.__firstPaint = [document.documentElement.dataset.theme, document.querySelector('meta[name="theme-color"]').content,
      document.querySelector('#root')?.childElementCount ?? 0];
    observer.disconnect();
  }).observe(document, { childList: true, subtree: true });` }, tab);
  await reloadReady(tab, NEEDS_KEY);
  assert.deepEqual(await evaluate(tab, 'window.__firstPaint'), ['dark', '#191c25', 0], 'the saved theme is set before the app renders');
  await becomes(tab, 'dark', 'dark');
  await choose(tab, 'light');
  await emulate(tab, 'dark');
  await reloadReady(tab, NEEDS_KEY);
  assert.deepEqual((await evaluate(tab, 'window.__firstPaint')).slice(0, 2), ['light', '#f4f5f9']);
  await becomes(tab, 'light', 'light');
  await choose(tab, 'system');
  await becomes(tab, 'dark', 'system');
  await send('Target.disposeBrowserContext', { browserContextId });
  console.log('PASS theme follows the system or the saved choice across tabs and reloads, with no flash and a matching theme-color');
}

async function runFull() {
  if (testOfflineReload) await runOfflineReload();
  await runComposer();
  const first = await open();
  const second = await open();
  await waitFor('initial editor opens the first file', () => evaluate(first,
    "document.querySelector('#file-list [aria-current=true]')?.dataset.path === 'src/a.js' && !document.querySelector('#file-editor').hidden"));
  await evaluate(first, `(async () => {
    const folder = document.querySelector('#file-list [data-folder="src"]');
    const toggled = new Promise(resolve => folder.addEventListener('toggle', resolve, { once: true }));
    folder.querySelector('summary').click();
    await toggled;
  })()`);
  assert.equal(await evaluate(first, `(() => {
    const folder = document.querySelector('#file-list [data-folder="src"]');
    const file = folder.querySelector('.file-entry');
    file.focus();
    return !folder.open && document.activeElement !== file
      && document.querySelector('#editor-file-name').textContent === 'src/a.js';
  })()`), true);
  await setFilter(first, '#file-filter', 'A.JS');
  assert.equal(await evaluate(first, `document.querySelector('#file-list [data-folder="src"]').open`), true);
  await setFilter(first, '#file-filter', '');
  assert.equal(await evaluate(first, `document.querySelector('#file-list [data-folder="src"]').open`), false);
  await evaluate(first, `{
    document.querySelector('#file-list [data-folder="src"]').dataset.oldTree = 'true';
    document.querySelector('#refresh-files').click();
  }`);
  await waitFor('refreshed tree keeps folder closed', () => evaluate(first, `(() => {
    const folder = document.querySelector('#file-list [data-folder="src"]');
    return Boolean(folder && !folder.dataset.oldTree && !folder.open);
  })()`));
  assert.equal(await chooseFile(first, 'src/a.js'), 'export const answer = 42;\n');
  console.log('PASS native folder disclosure, temporary filter expansion, and retained collapse after refresh');
  assert.match((await read(first, /answer = 42/, 1)).result, /TOOL_RESULT_SEEN/);
  await propose(first, 'list');
  assert.match((await finished(first)).result, /"name":"src"/);
  await propose(first, 'search');
  assert.match((await finished(first)).result, /"line":1/);
  console.log('PASS read, list and WASM search through the scripted model');

  await propose(first, 'edit');
  const change = await reviewed(first);
  assert.match(change.diff, /-export const answer = 42;/);
  assert.match(change.diff, /\+export const answer = 43;/);
  assert.equal(await evaluate(first, `Boolean(document.querySelector('#diff .diff-added') && document.querySelector('#diff .diff-removed'))`), true);
  await read(second, /answer = 42/, 1);
  await click(first, '#reject');
  assert.equal((await finished(first)).status, 'Change rejected');
  await read(first, /answer = 42/, 1);

  await propose(first, 'edit');
  await reviewed(first);
  await click(first, '#stop');
  assert.equal((await finished(first)).status, 'Stopped');
  await read(second, /answer = 42/, 1);
  console.log('PASS full diff before write, reject and stop leave the file unchanged');

  await propose(first, 'edit');
  await reviewed(first);
  await propose(second, 'create');
  assert.match((await reviewed(second)).diff, /\+Reviewed\./);
  await click(second, '#approve');
  assert.equal((await finished(second)).revision, 2);
  await click(first, '#approve');
  const stale = await finished(first);
  assert.match(stale.result, /STALE_REVISION/);
  await read(first, /answer = 42/, 2);
  console.log('PASS actual second-tab commit invalidates an earlier approval');

  await propose(first, 'edit');
  await reviewed(first);
  await evaluate(first, "const button = document.querySelector('#approve'); button.click(); button.click()");
  const applied = await finished(first);
  assert.equal(applied.revision, 3);
  assert.match(applied.result, /TOOL_RESULT_SEEN.*"revision":3/);
  assert.doesNotMatch(applied.result, /approvalId|argsHash|workspaceId/);
  const reopened = await open();
  await read(reopened, /answer = 43/, 3);
  console.log('PASS approved bytes survive reopen and duplicate clicks yield one commit');

  await propose(reopened, 'delete');
  assert.match((await reviewed(reopened)).diff, /-export const answer = 43;/);
  await click(reopened, '#approve');
  assert.equal((await finished(reopened)).revision, 4);
  await read(first, /NOT_FOUND/, 4);

  await propose(first, 'edit');
  await reviewed(first);
  await click(first, '#approve');
  assert.equal((await finished(first)).revision, 5);
  await propose(first, 'move');
  const move = await reviewed(first);
  assert.match(move.status, /Waiting for approval/);
  await click(first, '#approve');
  const moved = await finished(first);
  assert.equal(moved.revision, 6);
  assert.match(moved.result, /src\/answer\.js/);
  await read(reopened, /NOT_FOUND/, 6);
  console.log('PASS deletion, recreation and move are individually reviewed and committed');

  await propose(first, 'batch');
  const batch = await reviewed(first);
  assert.deepEqual(batch.fileTitles, ['Create src/a.js', 'Edit src/note.txt']);
  assert.match(batch.diff, /\+export const answer = 44;/);
  assert.match(batch.diff, /-Reviewed\./);
  assert.match(batch.diff, /\+Batch answer recorded\./);
  await read(second, /NOT_FOUND/, 6);
  await click(first, '#reject');
  assert.equal((await finished(first)).status, 'Change rejected');
  await read(second, /NOT_FOUND/, 6);

  await propose(first, 'batch');
  await reviewed(first);
  await click(first, '#stop');
  assert.equal((await finished(first)).status, 'Stopped');
  await read(second, /NOT_FOUND/, 6);

  await propose(first, 'batch');
  await reviewed(first);
  await propose(second, 'edit');
  await reviewed(second);
  await click(second, '#approve');
  assert.equal((await finished(second)).revision, 7);
  await click(first, '#approve');
  assert.match((await finished(first)).result, /STALE_REVISION/);
  await read(first, /answer = 43/, 7);
  console.log('PASS grouped diff is visible before approval and reject, stop and stale approval make no batch commit');

  await propose(first, 'batch');
  assert.deepEqual((await reviewed(first)).fileTitles, ['Edit src/a.js', 'Edit src/note.txt']);
  await evaluate(first, "{ const button = document.querySelector('#approve'); button.click(); button.click(); }");
  const committed = await finished(first);
  assert.equal(committed.revision, 8);
  assert.match(committed.result, /TOOL_RESULT_SEEN.*"revision":8/);
  assert.doesNotMatch(committed.result, /approvalId|argsHash|workspaceId/);
  const afterPatch = await open();
  await read(afterPatch, /answer = 44/, 8);
  await propose(afterPatch, 'search');
  const search = await finished(afterPatch);
  assert.equal(search.revision, 8);
  assert.match(search.result, /"path":"src\/note\.txt".*"text":"Batch answer recorded\."/);
  console.log('PASS all reviewed files persist together after one approval and one new revision');
  await runWorkspaceFiles(first);
  await runManualEditing();
  await runTextFormatEditing();
  await runCheckpointsAndSyntax();
  await runStaticPreview();
}

try {
  const endpoint = await waitFor('Chrome debugging endpoint', async () => {
    try {
      const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      return path && `ws://127.0.0.1:${port}${path}`;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  });
  socket = new WebSocket(endpoint);
  await once(socket, 'open');
  socket.addEventListener('message', (event) => {
    const reply = JSON.parse(event.data);
    if (reply.method === 'Fetch.requestPaused') {
      // A tab that reloads or closes drops its paused requests; anything else is a broken redirect and must be seen.
      void answerProvider(reply.params, reply.sessionId).catch((error) => {
        if (!/Invalid InterceptionId|Session with given id not found/.test(error.message)) unexpected.push(error.message);
      });
      return;
    }
    const resolve = pending.get(reply.id);
    if (resolve) {
      pending.delete(reply.id);
      resolve(reply);
    }
  });
  // Every flow but these starts from a profile that already has a provider and a key.
  if (!useOpenAI && !providersOnly && !args.includes('--profile')) await setUpProvider();
  if (args.includes('--profile')) {
    const { runtimeProfile } = await import('./runtime-profile.mjs');
    await runtimeProfile({ send, evaluate, waitFor, url });
  } else if (useOpenAI) await runOpenAI();
  else if (previewOnly) {
    await runStaticPreview();
    await runPaneResize();
  }
  else if (sessionOnly) {
    await runSession();
    await runReopened();
  }
  else if (toolsOnly) await runTools();
  else if (contextOnly) await runContext();
  else if (llmOnly) await runLlm();
  else if (featuresOnly) await runFeatures();
  else if (providersOnly) {
    await runProviders();
    await runTheme();
  }
  else await runFull();
  assert.deepEqual(unexpected, [], 'no unexpected provider request');
} finally {
  socket?.close();
  browser.kill();
  await exited;
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
