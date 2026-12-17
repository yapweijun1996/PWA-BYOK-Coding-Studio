// Dedicated worker hosting the Rust WASM engine (PRD WA-03). Pure compute: no network, no storage, no keys.
import init, { grep, version, diff_lines } from './wasm/studio_core.js';

let ready = null;
const ensure = () => (ready ??= init());

self.onmessage = async (e) => {
  const { id, op, payload } = e.data;
  try {
    await ensure();
    const t0 = performance.now();
    let result;
    if (op === 'version') result = version();
    else if (op === 'grep') result = JSON.parse(grep(JSON.stringify(payload)));
    else if (op === 'diff') result = JSON.parse(diff_lines(payload.old, payload.new, payload.context ?? 3));
    else throw new Error('unknown op: ' + op);
    // computeMs = time inside the worker only; the caller measures the full round trip.
    self.postMessage({ id, ok: true, result, computeMs: performance.now() - t0 });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
