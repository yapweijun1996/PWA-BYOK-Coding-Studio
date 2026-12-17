// Dedicated worker hosting the Rust WASM engine (PRD WA-03). Pure compute: no network, no storage, no keys.
import init, { grep, version } from './wasm/studio_core.js';

let ready = null;
const ensure = () => (ready ??= init());

self.onmessage = async (e) => {
  const { id, op, payload } = e.data;
  try {
    await ensure();
    let result;
    if (op === 'version') result = version();
    else if (op === 'grep') result = JSON.parse(grep(JSON.stringify(payload)));
    else throw new Error('unknown op: ' + op);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
