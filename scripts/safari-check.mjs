// Runs the browser test pages in real macOS Safari through safaridriver.
// Usage: node scripts/safari-check.mjs [base-url] [page ...]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const base = (process.argv[2] ?? 'http://127.0.0.1:4186').replace(/\/$/, '');
const pages = process.argv.slice(3).length ? process.argv.slice(3) : ['tools-test.html', 'session-test.html', 'vfs-test.html', 'replay-test.html'];
const port = 4460 + Math.floor(Math.random() * 200);
const driver = spawn('safaridriver', ['-p', String(port)], { stdio: 'ignore' });
const origin = `http://127.0.0.1:${port}`;
let sessionId;
let capabilities;
let code = 0;

async function request(method, path, body) {
  const response = await fetch(origin + path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok || json.value?.error) throw new Error(`${method} ${path}: ${json.value?.message ?? JSON.stringify(json)}`);
  return json.value;
}

try {
  for (let i = 0; i < 40 && !sessionId; i++) {
    try {
      const value = await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'safari' } } });
      sessionId = value.sessionId;
      capabilities = value.capabilities;
    } catch (error) {
      if (i === 39) throw error;
      await sleep(250);
    }
  }
  const id = encodeURIComponent(sessionId);
  console.log(`Safari ${capabilities.browserVersion ?? capabilities['safari:productVersion'] ?? 'unknown'} on ${capabilities.platformName ?? capabilities['safari:platformVersion'] ?? 'macOS'}`);
  await request('POST', `/session/${id}/url`, { url: `${base}/agent-workspace.html` });
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    await sleep(250);
    ready = await request('POST', `/session/${id}/execute/sync`, {
      script: "return ['Ready', 'Add an API key to start'].includes(document.querySelector('#status')?.textContent);", args: [],
    }).catch(() => false);
  }
  assert.equal(ready, true, 'real Safari loads agent-workspace.html and reaches Ready');
  const capability = await request('POST', `/session/${id}/execute/sync`, {
    script: "return { secure: isSecureContext, opfs: Boolean(navigator.storage?.getDirectory), locks: Boolean(navigator.locks), sw: Boolean(navigator.serviceWorker) };", args: [],
  });
  console.log('Safari capabilities:', JSON.stringify(capability));
  await request('POST', `/session/${id}/execute/sync`, {
    script: "document.querySelector('#open-preview').click(); document.querySelector('#open-preview-sample').click(); return true;", args: [],
  });
  let previewReady = false;
  for (let i = 0; i < 120 && !previewReady; i++) {
    await sleep(250);
    previewReady = await request('POST', `/session/${id}/execute/sync`, {
      script: "const summary = document.querySelector('#preview-summary')?.textContent ?? ''; return /^Saved r\\d+/.test(summary) && Boolean(document.querySelector('#preview-stage iframe'));", args: [],
    }).catch(() => false);
  }
  assert.equal(previewReady, true, 'real Safari renders the preview sample');
  console.log('Safari preview sample ready');

  for (const page of pages) {
    await request('POST', `/session/${id}/url`, { url: `${base}/${page}` });
    let title = '';
    for (let i = 0; i < 240; i++) {
      await sleep(250);
      title = await request('GET', `/session/${id}/title`).catch(() => '');
      if (/^(TOOLS|SESSION|VFS|REPLAY) (PASS|FAIL|EXCEPTION)/.test(title)) break;
    }
    assert.match(title, / (PASS|FAIL|EXCEPTION)/, `${page} finished in real Safari (got title "${title}")`);
    if (!/ PASS/.test(title)) code = 1;
    console.log(`${title} :: ${page}`);
  }
} catch (error) {
  console.error('safari-check failed:', error instanceof Error ? error.message : String(error));
  code = 2;
} finally {
  if (sessionId) await fetch(`${origin}/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }).catch(() => {});
  driver.kill();
  await sleep(300);
  process.exit(code);
}
