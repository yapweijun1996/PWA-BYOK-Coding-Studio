// S4 spike: Rust WASM grep in a Web Worker, compared with a plain JS baseline.
const worker = new Worker(new URL('./tools.worker.js', import.meta.url), { type: 'module' });
worker.onerror = (e) => {
  document.getElementById('result').textContent = 'WORKER ERROR: ' + (e.message || 'failed to load worker') + ' @ ' + e.filename + ':' + e.lineno;
  document.title = 'WASM WORKER ERROR';
};
let nextId = 1;
const pending = new Map();
worker.onmessage = (e) => {
  const { id, ok, result, error } = e.data;
  const p = pending.get(id); pending.delete(id);
  ok ? p.resolve(result) : p.reject(new Error(error));
};
const call = (op, payload) => new Promise((resolve, reject) => {
  const id = nextId++; pending.set(id, { resolve, reject }); worker.postMessage({ id, op, payload });
});

const SPECIAL = '.*+?^${}()|[]' + String.fromCharCode(92);
// JS baseline with the same contract (ASCII fixtures only; JS columns are UTF-16 units).
function jsGrep({ pattern, files, ignore_case = false, literal = false, max_matches = 200 }) {
  const src = literal ? [...pattern].map((c) => (SPECIAL.includes(c) ? String.fromCharCode(92) + c : c)).join('') : pattern;
  const re = new RegExp(src, ignore_case ? 'i' : '');
  const out = { matches: [], files_matched: 0, files_searched: files.length, truncated: false };
  outer: for (const f of files) {
    let hit = false;
    const lines = f.text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]);
      if (!m) continue;
      if (out.matches.length >= max_matches) { out.truncated = true; break outer; }
      hit = true;
      out.matches.push({ path: f.path, line: i + 1, column: m.index + 1, text: lines[i] });
    }
    if (hit) out.files_matched++;
  }
  return out;
}

function bigFixture(nFiles, nLines) {
  const files = [];
  for (let f = 0; f < nFiles; f++) {
    let text = '';
    for (let i = 0; i < nLines; i++) text += i % 97 === 0 ? `export function handler${f}_${i}(req) { return req; }\n` : `const value_${i} = compute(${i}, "text ${f}");\n`;
    files.push({ path: `src/file${f}.js`, text });
  }
  return files;
}

const strip = (r) => ({ matches: r.matches, files_matched: r.files_matched, files_searched: r.files_searched, truncated: r.truncated });
const time = async (fn) => { const t = performance.now(); const v = await fn(); return [v, performance.now() - t]; };

async function main() {
  const checks = {};
  const t0 = performance.now();
  const v = await call('version');
  const coldMs = performance.now() - t0;
  checks.wasm_loaded_in_worker = typeof v === 'string' && v.length > 0;

  const small = { pattern: String.raw`function \w+`, files: [{ path: 'a.js', text: 'x\nexport function foo() {}\nfunction bar() {}\n' }, { path: 'b.js', text: 'nothing here\n' }] };
  const sw = await call('grep', small);
  checks.small_parity = JSON.stringify(strip(sw)) === JSON.stringify(strip(jsGrep(small))) && sw.matches.length === 2;
  const lit = { pattern: 'a.b(', literal: true, files: [{ path: 'f', text: 'a.b(\naxb(\n' }] };
  const lw = await call('grep', lit);
  checks.literal_parity = JSON.stringify(strip(lw)) === JSON.stringify(strip(jsGrep(lit))) && lw.matches.length === 1;
  const ic = { pattern: 'todo', ignore_case: true, files: [{ path: 'f', text: 'TODO x\nnope\ntodo y\n' }] };
  const iw = await call('grep', ic);
  checks.ignore_case_parity = JSON.stringify(strip(iw)) === JSON.stringify(strip(jsGrep(ic))) && iw.matches.length === 2;

  const bad = await call('grep', { pattern: '(', files: [] });
  checks.bad_pattern_is_error_not_crash = typeof bad.error === 'string' && bad.error.includes('invalid pattern');
  const u = await call('grep', { pattern: 'b', files: [{ path: 'u', text: 'ééb' }] });
  checks.unicode_column_counts_chars = u.matches[0]?.column === 3;

  const big = { pattern: String.raw`function handler\d+_\d+`, files: bigFixture(200, 1000), max_matches: 100000 };
  const [w, wasmMs] = await time(() => call('grep', big));
  const [j, jsMs] = await time(async () => jsGrep(big));
  checks.big_parity = JSON.stringify(strip(w)) === JSON.stringify(strip(j)) && w.matches.length === 2200; // 200 files x 11 handlers (every 97th of 1000 lines)
  const mb = big.files.reduce((n, f) => n + f.text.length, 0) / 1048576;

  // Main thread stays responsive while the worker runs (PRD NF-02 idea): count timer ticks during a call.
  let ticks = 0; const iv = setInterval(() => ticks++, 5);
  await call('grep', big); clearInterval(iv);
  checks.ui_thread_not_blocked = ticks >= 3;

  const passed = Object.values(checks).every(Boolean);
  return { passed, checks, engine_version: v, coldStartMs: Math.round(coldMs), bigFixture: { files: 200, lines: 200000, mb: +mb.toFixed(2), matches: w.matches?.length, wasmMs: Math.round(wasmMs), jsMs: Math.round(jsMs) }, ticksDuringCall: ticks };
}

(async () => {
  const out = document.getElementById('result');
  try {
    const r = await main();
    out.textContent = JSON.stringify(r, null, 2);
    document.title = 'WASM ' + (r.passed ? 'PASS' : 'FAIL');
  } catch (e) {
    out.textContent = 'EXCEPTION: ' + (e?.stack || e);
    document.title = 'WASM EXCEPTION';
  }
})();
