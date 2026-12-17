// Run against a local Vite server with the scripted mock listening on port 1234.
// Add --openai to use OPENAI_API_KEY from .env with a trusted loopback Vite server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEnv } from 'node:util';

const args = process.argv.slice(2);
const useOpenAI = args.includes('--openai');
const url = new URL(args.find((arg) => arg !== '--openai') ?? 'http://127.0.0.1:4178/agent-workspace.html');
let key;
if (useOpenAI) {
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/agent-workspace.html'
      || url.username || url.password || url.search || url.hash) {
    throw new Error('OpenAI smoke requires the trusted loopback workspace page');
  }
  key = parseEnv(await readFile('.env', 'utf8')).OPENAI_API_KEY?.trim();
  if (!key) throw new Error('OPENAI_API_KEY is missing from the local environment file');
}
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const tempRoot = resolve(tmpdir());
const profile = await mkdtemp(join(tempRoot, 'byok-agent-test-'));
if (dirname(profile) !== tempRoot) throw new Error('Unexpected Chrome profile location');
const browser = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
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
      reject(new Error('Chrome did not respond to ' + method));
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
  if (reply.exceptionDetails) throw new Error('Browser test expression failed');
  return reply.result.value;
}

async function open() {
  const { targetId } = await send('Target.createTarget', { url: url.href });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await waitFor('workspace ready', () => evaluate(sessionId, "document.querySelector('#status')?.textContent === 'Ready'"));
  return sessionId;
}

const state = (tab) => evaluate(tab, `({
  ready: !document.querySelector('#run')?.disabled,
  status: document.querySelector('#status')?.textContent,
  revision: Number(document.querySelector('#revision')?.textContent.split(' ').at(-1)),
  result: document.querySelector('#result')?.textContent,
  diff: document.querySelector('#diff')?.textContent,
  fileTitles: [...document.querySelectorAll('#diff h3')].map((title) => title.textContent),
  reviewing: !document.querySelector('#review')?.hidden
})`);
const click = (tab, button) => evaluate(tab, `document.querySelector('${button}').click()`);
const propose = async (tab, task) => {
  await evaluate(tab, `document.querySelector('#task').value = ${JSON.stringify(task)}; document.querySelector('#run').click()`);
};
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
  await evaluate(tab, `{
    const provider = document.querySelector('#provider');
    provider.value = 'openai';
    provider.dispatchEvent(new Event('change'));
  }`);
  await waitFor('OpenAI workspace', () => evaluate(tab,
    "document.querySelector('#provider').value === 'openai' && document.querySelector('#status').textContent === 'Ready'"));
  assert.equal(await evaluate(tab, "document.querySelector('#openai-key').value === ''"), true);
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
  const tab = await open();
  await selectOpenAI(tab);
  await evaluate(tab, "document.querySelector('#openai-key').focus()");
  await send('Input.insertText', { text: key }, tab);
  const original = { revision: 1, answer: 'export const answer = 42;\n', note: null };
  assert.deepEqual(await openAIStorage(tab), original);

  await propose(tab, 'batch');
  const proposal = await reviewed(tab);
  assert.equal(proposal.fileTitles.length, 2);
  assert.deepEqual([...proposal.fileTitles].sort(), ['Create src/note.txt', 'Edit src/a.js']);
  assert.equal(/-export const answer = 42;/.test(proposal.diff), true, 'old fixture is visible in the diff');
  assert.equal(/\+export const answer = 44;?/.test(proposal.diff), true, 'the proposed export is visible');
  assert.equal(/\+Batch answer recorded\./.test(proposal.diff), true, 'the proposed note is visible');
  assert.deepEqual(await openAIStorage(tab), original, 'waiting for approval leaves the manifest untouched');
  await click(tab, '#approve');
  const applied = await finished(tab);
  const codes = [...applied.result.matchAll(/"code":"([A-Z_]+)"/g)].map((match) => match[1]);
  assert.equal(applied.status, 'Changes applied', `OpenAI run ended at revision ${applied.revision}; tool codes: ${codes.join(', ') || 'none'}`);
  assert.equal(applied.revision, 2);
  assert.equal(/"revision":2/.test(applied.result), true, 'the successful tool result is recorded');
  assert.equal(/approvalId|argsHash|workspaceId/.test(applied.result), false);

  const reopened = await open();
  await selectOpenAI(reopened);
  const persisted = await openAIStorage(reopened);
  assert.equal(persisted.revision, 2);
  assert.equal(/^export const answer = 44;?$/.test(persisted.answer?.trim() ?? ''), true);
  assert.equal(persisted.note?.trim() === 'Batch answer recorded.', true);
  assert.equal(await evaluate(tab, `(() => {
    const key = document.querySelector('#openai-key').value;
    return Boolean(key) && [localStorage, sessionStorage].every(store =>
      Object.keys(store).every(name => !name.includes(key) && !store.getItem(name).includes(key)));
  })()`), true, 'key appears in neither web storage area');
  console.log('PASS OpenAI gpt-4.1-mini: grouped review, no write before approval, one revision and both files read back from OPFS after reopening');
}

async function chooseFile(tab, path) {
  await waitFor(`file list contains ${path}`, () => evaluate(tab,
    `(() => {
      const picker = document.querySelector('#file-picker');
      return !picker.disabled && [...picker.options].some(option => option.value === ${JSON.stringify(path)});
    })()`));
  await evaluate(tab, `{
    const picker = document.querySelector('#file-picker');
    picker.value = ${JSON.stringify(path)};
    picker.dispatchEvent(new Event('change'));
  }`);
  return waitFor(`preview for ${path}`, () => evaluate(tab,
    "document.querySelector('#file-preview').hidden ? null : document.querySelector('#file-preview').textContent"));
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
  "[...document.querySelector('#file-picker').options].map(option => option.value).filter(Boolean)");
const zipPaths = (tab) => evaluate(tab,
  "[...document.querySelectorAll('#archive-files td:first-child')].map(cell => cell.textContent)");

async function runWorkspaceFiles(sourceTab) {
  // Add a harmless excluded path to the temporary test profile. It references an existing fixture blob.
  await evaluate(sourceTab, `navigator.locks.request('byok-ws:byok-agent-demo', async () => {
    const root = await navigator.storage.getDirectory();
    const workspace = await root.getDirectoryHandle('byok-agent-demo');
    const file = await workspace.getFileHandle('manifest');
    const manifest = JSON.parse(await (await file.getFile()).text());
    manifest.files['secrets/preview-fixture.txt'] = manifest.files['src/a.js'];
    manifest.revision++;
    const writer = await file.createWritable();
    await writer.write(JSON.stringify(manifest));
    await writer.close();
  })`);
  const tab = await open();
  const sourceRevision = (await state(tab)).revision;
  const answer = await chooseFile(tab, 'src/a.js');
  const note = await chooseFile(tab, 'src/note.txt');
  assert.equal(answer, 'export const answer = 44;\n');
  assert.equal(note, 'Batch answer recorded.\n');

  const allFiles = await fileOptions(tab);
  await setFilter(tab, '#file-filter', ' NOTE ');
  assert.deepEqual(await fileOptions(tab), ['src/note.txt']);
  assert.equal(await evaluate(tab, "document.querySelector('#file-preview').textContent"), note);
  await setFilter(tab, '#file-filter', 'src/');
  assert.deepEqual(await fileOptions(tab), []);
  assert.equal(await evaluate(tab, "document.querySelector('#file-preview').hidden && document.querySelector('#file-picker').disabled"), true);
  assert.match(await evaluate(tab, "document.querySelector('#file-filter-status').textContent"), /^Showing 0 of 4 files$/);
  await setFilter(tab, '#file-filter', '');
  assert.deepEqual(await fileOptions(tab), allFiles);
  await setFilter(tab, '#file-filter', 'note');

  const downloads = join(profile, 'downloads');
  await mkdir(downloads);
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  await click(tab, '#export-zip');
  const zip = join(downloads, `byok-agent-demo-r${sourceRevision}.zip`);
  const bytes = await waitFor('ZIP download', () => readFile(zip).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }));
  assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'download is a ZIP archive');

  const invalid = join(downloads, 'invalid.zip');
  await writeFile(invalid, bytes.subarray(0, bytes.length / 2));
  const verifyDownloadedZip = async () => {
    await setArchive(tab, zip);
    await click(tab, '#verify-zip');
    await waitFor('SHA-256 verification', () => evaluate(tab,
      "document.querySelector('#archive-status').textContent.startsWith('Workspace manifest and SHA-256 verified')"));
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
    excluded: ['secrets/preview-fixture.txt'],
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
  assert.equal(await evaluate(tab, "document.querySelector('#archive-exclusions li').textContent"), 'secrets/preview-fixture.txt');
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
  const restoredId = await waitFor('restored workspace selected', () => evaluate(tab,
    "document.querySelector('#file-workspace').value"));
  assert.match(restoredId, /^byok-agent-restored-/);
  assert.equal(await evaluate(tab, "document.querySelector('#archive-preview').hidden"), true);
  assert.equal(await evaluate(tab, "document.querySelector('#file-filter').value"), '');
  assert.equal(await chooseFile(tab, 'src/a.js'), answer);
  assert.equal(await chooseFile(tab, 'src/note.txt'), note);
  assert.match(await evaluate(tab, "document.querySelector('#file-status').textContent"), /revision 1/);
  assert.equal((await state(tab)).revision, sourceRevision);

  const reopened = await open();
  await waitFor('restored workspace listed after reopening', () => evaluate(reopened,
    `[...document.querySelector('#file-workspace').options].some(option => option.value === ${JSON.stringify(restoredId)})`));
  await evaluate(reopened, `{
    const picker = document.querySelector('#file-workspace');
    picker.value = ${JSON.stringify(restoredId)};
    picker.dispatchEvent(new Event('change'));
  }`);
  assert.equal(await chooseFile(reopened, 'src/note.txt'), note);
  console.log('PASS file-name filtering, archive filtering and sorting, full export and restore, and isolated restore after reopen');
}

async function runMock() {
  const first = await open();
  const second = await open();
  assert.match((await read(first, /answer = 42/, 1)).result, /TOOL_RESULT_SEEN/);
  await propose(first, 'list');
  assert.match((await finished(first)).result, /"name":"src"/);
  await propose(first, 'search');
  assert.match((await finished(first)).result, /"line":1/);
  console.log('PASS read, list and WASM search through the mock');

  await propose(first, 'edit');
  const change = await reviewed(first);
  assert.match(change.diff, /-export const answer = 42;/);
  assert.match(change.diff, /\+export const answer = 43;/);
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
    const resolve = pending.get(reply.id);
    if (resolve) {
      pending.delete(reply.id);
      resolve(reply);
    }
  });
  if (useOpenAI) await runOpenAI();
  else await runMock();
} finally {
  socket?.close();
  browser.kill();
  await exited;
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
