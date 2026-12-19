// Dedicated worker hosting the Rust WASM engine (PRD WA-03). Pure compute: no network, no storage, no keys.
import init, { grep, version, diff_lines, session_validate, session_derive, session_repair, session_plan, retry_decision } from './wasm/studio_core.js';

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
    else if (op === 'session_validate') result = JSON.parse(session_validate(JSON.stringify(payload)));
    else if (op === 'session_derive') result = JSON.parse(session_derive(JSON.stringify(payload)));
    else if (op === 'session_repair') result = JSON.parse(session_repair(JSON.stringify(payload.events), payload.now));
    else if (op === 'session_plan') result = JSON.parse(session_plan(JSON.stringify(payload.events), JSON.stringify(payload.params)));
    else if (op === 'retry_decision') result = JSON.parse(retry_decision(JSON.stringify(payload)));
    else throw new Error('unknown op: ' + op);
    // computeMs = time inside the worker only; the caller measures the full round trip.
    self.postMessage({ id, ok: true, result, computeMs: performance.now() - t0 });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
