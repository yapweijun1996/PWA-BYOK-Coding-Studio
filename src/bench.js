// WASM vs JS benchmark: line diff. (Hash was measured earlier: crypto.subtle beat WASM SHA-256 by 5-10x, so hashing stays in JS.)
import { diffLines } from 'diff';

const worker = new Worker(new URL('./tools.worker.js', import.meta.url), { type: 'module' });
worker.onerror = (e) => { show('WORKER ERROR: ' + e.message, 'BENCH WORKER ERROR'); };
let nextId = 1; const pending = new Map();
worker.onmessage = (e) => { const d = e.data; const p = pending.get(d.id); pending.delete(d.id); d.ok ? p.resolve(d) : p.reject(new Error(d.error)); };
const call = (op, payload, transfer = []) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); worker.postMessage({ id, op, payload }, transfer); });
const show = (text, title) => { document.getElementById('result').textContent = text; if (title) document.title = title; };

// Deterministic PRNG so every run uses identical data.
function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
async function timed(fn, runs = 3) { const t = []; let last; for (let i = 0; i < runs; i++) { const s = performance.now(); last = await fn(); t.push(performance.now() - s); } return { ms: median(t), last }; }
const r1 = (n) => Math.round(n * 10) / 10;

function makeBytes(n, seed) { const b = new Uint8Array(n); const r = rng(seed); for (let i = 0; i < n; i++) b[i] = (r() * 256) | 0; return b; }
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');

function makeLines(n, seed) { const r = rng(seed); return Array.from({ length: n }, (_, i) => `row ${i} value=${(r() * 1e6) | 0} token=${(r() * 1e9).toString(36)}\n`); }
function mutate(lines, rate, seed) {
  const r = rng(seed); const out = [];
  for (const l of lines) { const x = r(); if (x < rate / 3) continue; else if (x < (2 * rate) / 3) out.push('CHANGED ' + l); else if (x < rate) { out.push(l); out.push('INSERTED ' + l); } else out.push(l); }
  return out;
}
function jsCounts(parts) { let added = 0, removed = 0; for (const p of parts) { if (p.added) added += p.count; else if (p.removed) removed += p.count; } return { added, removed }; }

async function benchDiff(n, rate) {
  const a = makeLines(n, 7); const b = mutate(a, rate, 9);
  const oldT = a.join(''), newT = b.join('');
  const js = await timed(async () => jsCounts(diffLines(oldT, newT)), 3);
  const computeMs = [];
  const wasm = await timed(async () => {
    const d = await call('diff', { old: oldT, new: newT, context: 3 });
    computeMs.push(d.computeMs);
    return d.result;
  }, 3);
  const parity = js.last.added === wasm.last.added && js.last.removed === wasm.last.removed && wasm.last.added + wasm.last.removed > 0;
  return { case: `${n} lines, ${rate * 100}% edited (${(oldT.length / 1048576).toFixed(2)} MB)`, parity, changes: wasm.last.added + wasm.last.removed, jsdiffMs: r1(js.ms), wasmRoundTripMs: r1(wasm.ms), wasmComputeOnlyMs: r1(median(computeMs)), winner: js.ms <= wasm.ms ? 'jsdiff' : 'wasm' };
}

(async () => {
  try {
    await call('version'); // warm up wasm init so it is not billed to the first case
    const diff = [await benchDiff(1000, 0.01), await benchDiff(20000, 0.01), await benchDiff(100000, 0.01)];
    const all = diff;
    const report = { allParity: all.every((x) => x.parity), diff, note: 'times are medians of 3 runs, headless Chrome, one machine; not a general benchmark' };
    show(JSON.stringify(report, null, 2), report.allParity ? 'BENCH PASS' : 'BENCH PARITY FAIL');
  } catch (e) { show('EXCEPTION: ' + (e?.stack || e), 'BENCH EXCEPTION'); }
})();
