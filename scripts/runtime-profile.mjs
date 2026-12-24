import { readdirSync } from 'node:fs';
import { arch, platform } from 'node:os';

// Executed inside an isolated browser context, without application instrumentation in production.
function observeStartup() {
  const observer = new MutationObserver(() => {
    // A fresh profile has no key, so idle is the needs-key text.
    if (!['Ready', 'Add an API key to start'].includes(document.querySelector('#status')?.textContent) || document.querySelector('#provider')?.disabled) return;
    window.studioReadyMs = performance.now();
    observer.disconnect();
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
}

async function benchmarkWorker(path) {
  const start = performance.now();
  const worker = new Worker(path, { type: 'module' });
  let id = 0;
  const call = (op, payload) => new Promise((resolve, reject) => {
    worker.onerror = event => reject(new Error(event.message));
    worker.onmessage = ({ data }) => data.ok ? resolve(data) : reject(new Error(data.error));
    worker.postMessage({ id: ++id, op, payload });
  });
  try {
    await call('version');
    const result = { workerStartMs: performance.now() - start };
    for (const n of [1000, 20000, 100000]) {
      const lines = Array.from({ length: n }, (_, i) => `row ${i} value=${i * 3}\n`);
      const old = lines.join('');
      const edited = lines.map((line, i) => i % 100 ? line : `EDIT ${line}`).join('');
      const t = performance.now();
      const diff = await call('diff', { old, new: edited, context: 3 });
      result[`diff${n}Ms`] = performance.now() - t;
      result[`worker${n}Ms`] = diff.computeMs;
      if (diff.result.added !== n / 100 || diff.result.removed !== n / 100) throw new Error(`Incorrect diff: ${n}`);
      const s = performance.now();
      const grep = await call('grep', { pattern: '^EDIT ', files: [{ path: 'sample.txt', text: edited }], max_matches: 2000 });
      result[`grep${n}Ms`] = performance.now() - s;
      if (grep.result.matches.length !== n / 100) throw new Error(`Incorrect grep: ${n}`);
    }
    return result;
  } finally {
    worker.terminate();
  }
}

export async function runtimeProfile({ send, evaluate, waitFor, url }) {
  const worker = readdirSync('dist/assets').find(name => /^tools\.worker-.*\.js$/.test(name));
  if (!worker) throw new Error('Build production assets first');
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const { browserContextId } = await send('Target.createBrowserContext', {});
    try {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId: tab } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, tab);
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, tab);
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${observeStartup})()` }, tab);
      const heap = async () => {
        await send('HeapProfiler.collectGarbage', {}, tab);
        return (await send('Runtime.getHeapUsage', {}, tab)).usedSize / 1048576;
      };
      const row = {};
      for (const mode of ['cold', 'warm']) {
        const href = `${url.href}?profile=${mode}`;
        await send('Page.navigate', { url: href }, tab);
        await waitFor(`${mode} ready`, () => evaluate(tab, `location.href === ${JSON.stringify(href)} && window.studioReadyMs && performance.getEntriesByName('first-contentful-paint').length`));
        row[mode + 'ReadyMs'] = await evaluate(tab, 'window.studioReadyMs');
        row[mode + 'FcpMs'] = await evaluate(tab, "performance.getEntriesByName('first-contentful-paint')[0].startTime");
        if (mode === 'warm' && !await evaluate(tab, '!!navigator.serviceWorker.controller')) throw new Error('Warm load not controlled');
        await evaluate(tab, 'navigator.serviceWorker.ready.then(() => true)');
        row[mode + 'HeapMiB'] = await heap();
      }
      row.sampleFrameMs = await evaluate(tab, `new Promise(resolve => {
        const start = performance.now();
        const observer = new MutationObserver(() => {
          const frame = document.querySelector('#preview-stage iframe');
          if (!frame) return;
          observer.disconnect();
          frame.addEventListener('load', () => resolve(performance.now() - start), { once: true });
        });
        observer.observe(document.querySelector('#preview-stage'), { childList: true });
        document.querySelector('#open-preview').click();
        document.querySelector('#open-preview-sample').click();
      })`);
      row.previewHeapMiB = await heap();
      for (let cycle = 0; cycle < 5; cycle++) {
        await evaluate(tab, `document.querySelector('#compare-preview').click(); document.querySelector('#compare-close').click()`);
        await waitFor('frames disposed', () => evaluate(tab, "!document.querySelector('#compare-frames iframe')"));
      }
      row.afterCompareHeapMiB = await heap();
      Object.assign(row, await evaluate(tab, `(${benchmarkWorker})(${JSON.stringify('./assets/' + worker)})`));
      samples.push(row);
    } finally {
      await send('Target.disposeBrowserContext', { browserContextId });
    }
  }
  const summary = {};
  for (const key of Object.keys(samples[0])) {
    const sorted = samples.map(row => row[key]).sort((a, b) => a - b);
    if (!sorted.every(Number.isFinite)) throw new Error(`Missing metric: ${key}`);
    summary[key] = [sorted[0], sorted[2], sorted[4]].map(value => +value.toFixed(2));
  }
  console.log(JSON.stringify({ browser: (await send('Browser.getVersion')).product, platform: platform(), arch: arch(), runs: samples.length, columns: ['min', 'median', 'max'], summary }, null, 2));
}
