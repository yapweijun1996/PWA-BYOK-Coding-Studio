// Browser test suite for the VFS and the tool dispatcher. Runs against an in-memory store and real OPFS.
// Results are written to #result as JSON and to document.title (read by scripts/headless-run.mjs).
import { ApprovalStore } from './tools/approvals';
import { ToolDispatcher, type SearchEngine } from './tools/dispatcher';
import { VfsError, type VfsErrorCode } from './vfs/errors';
import { normalizePath } from './vfs/path';
import { MemoryStore, OpfsStore, type Store } from './vfs/store';
import { storageEstimate, Workspace } from './vfs/workspace';

const te = new TextEncoder();
const td = new TextDecoder();
const bytes = (s: string) => te.encode(s);

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error('assertion failed: ' + msg);
}
function eq<T>(a: T, b: T, msg: string) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
async function rejectsWith(code: VfsErrorCode, p: Promise<unknown> | (() => unknown), msg: string) {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    if (e instanceof VfsError && e.code === code) return;
    throw new Error(`${msg}: expected ${code}, got ${e instanceof VfsError ? e.code : String(e)}`);
  }
  throw new Error(`${msg}: expected ${code}, but it succeeded`);
}

// ---------- Rust WASM search engine, through the worker ----------
const worker = new Worker(new URL('./tools.worker.js', import.meta.url), { type: 'module' });
let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
worker.onmessage = (e: MessageEvent) => {
  const d = e.data as { id: number; ok: boolean; result?: unknown; error?: string };
  const p = pending.get(d.id);
  pending.delete(d.id);
  if (p) d.ok ? p.resolve(d.result) : p.reject(new Error(d.error));
};
const rustSearch: SearchEngine = {
  grep: (input) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ id, op: 'grep', payload: input });
    }),
};

// ---------- test plumbing ----------
interface Env {
  kind: 'memory' | 'opfs';
  make(): Promise<{ store: Store; cleanup: () => Promise<void> }>;
}
const envs: Env[] = [
  { kind: 'memory', make: async () => ({ store: new MemoryStore(), cleanup: async () => {} }) },
  {
    kind: 'opfs',
    make: async () => {
      const s = await OpfsStore.open('vfs-test-' + crypto.randomUUID());
      return { store: s, cleanup: () => s.destroy() };
    },
  },
];

class FailingStore implements Store {
  failOnKey: string | null = null;
  constructor(private readonly inner: Store) {}
  get(k: string) { return this.inner.get(k); }
  async put(k: string, b: Uint8Array) {
    if (this.failOnKey && k === this.failOnKey) throw new Error('injected storage failure on ' + k);
    return this.inner.put(k, b);
  }
  delete(k: string) { return this.inner.delete(k); }
  list(p: string) { return this.inner.list(p); }
}

type TestFn = (env: Env, ctx: { store: Store; wsId: string }) => Promise<void>;
const tests: { name: string; fn: TestFn; only?: Env['kind'] }[] = [];
const test = (name: string, fn: TestFn, only?: Env['kind']) => tests.push(only ? { name, fn, only } : { name, fn });
const openWs = (ctx: { store: Store; wsId: string }, limits = {}) => Workspace.open(ctx.store, { workspaceId: ctx.wsId, limits });

// ---------- path tests (no storage) ----------
const pathResults: { name: string; ok: boolean; error?: string }[] = [];
function pathTest(name: string, fn: () => void) {
  try { fn(); pathResults.push({ name, ok: true }); } catch (e) { pathResults.push({ name, ok: false, error: String((e as Error).message) }); }
}
function runPathTests() {
  const good: [string, string][] = [['a/b.txt', 'a/b.txt'], ['a//./b', 'a/b'], ['./x', 'x'], ['dir/', 'dir'], ['e\u0301.txt', '\u00e9.txt']];
  for (const [i, o] of good) pathTest(`accepts ${JSON.stringify(i)}`, () => eq(normalizePath(i), o, 'normalized'));
  const bad = ['', '/etc/passwd', '../x', 'a/../../b', 'a/..', 'C:/x', 'a\\b', 'a\u0000b', 'a\nb', 'x'.repeat(256), ('a/'.repeat(600))];
  for (const b of bad) pathTest(`rejects ${JSON.stringify(b.slice(0, 20))}`, () => { try { normalizePath(b); } catch (e) { if (e instanceof VfsError && e.code === 'INVALID_PATH') return; throw e; } throw new Error('was accepted'); });
  pathTest('root allowed only when asked', () => { eq(normalizePath('', { allowRoot: true }), '', 'root'); eq(normalizePath('.', { allowRoot: true }), '', 'dot'); });
}

// ---------- store contract ----------
test('store: put/get/overwrite/delete/list', async (_e, { store }) => {
  eq(await store.get('nope'), null, 'missing key is null');
  await store.put('a/b/c', bytes('one'));
  await store.put('a/b/c', bytes('two'));
  eq(td.decode((await store.get('a/b/c'))!), 'two', 'overwrite');
  await store.put('a/z', bytes('z'));
  eq((await store.list('a/')).sort(), ['a/b/c', 'a/z'], 'recursive list');
  eq((await store.list('a/b/')).sort(), ['a/b/c'], 'prefix list');
  await store.delete('a/b/c');
  await store.delete('a/b/c'); // deleting twice is a no-op
  eq(await store.get('a/b/c'), null, 'deleted');
});

// ---------- workspace ----------
test('ws: write, read, stat, list, revision', async (_e, ctx) => {
  const ws = await openWs(ctx);
  eq(ws.revision, 0, 'starts at 0');
  const r = await ws.writeFile('src/a.js', bytes('hello'));
  eq(r.revision, 1, 'revision 1');
  eq(r.changes.length, 1, 'one change');
  eq((await ws.readText('src/a.js')).text, 'hello', 'read back');
  const st = ws.stat('src/a.js');
  assert(st && st.type === 'file' && st.size === 5, 'stat file');
  eq(ws.stat('src')?.type, 'dir', 'stat dir');
  eq(ws.stat('nope'), null, 'stat missing');
  await ws.writeFile('src/b/c.txt', bytes('x'));
  eq(ws.list('src').map((e) => `${e.type}:${e.name}`), ['dir:b', 'file:a.js'], 'list dirs first');
  await rejectsWith('NOT_FOUND', () => ws.list('missing'), 'list missing dir');
  await rejectsWith('INVALID_PATH', () => ws.list('src/a.js'), 'list a file');
});

test('ws: identical content is stored once (content addressed)', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.commit([{ type: 'put', path: 'a.txt', bytes: bytes('same') }, { type: 'put', path: 'b.txt', bytes: bytes('same') }]);
  eq((await ctx.store.list('blob/')).length, 1, 'one blob for two identical files');
});

test('ws: reopen sees committed data', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('keep.txt', bytes('persist me'));
  const again = await openWs(ctx);
  eq(again.revision, 1, 'revision persisted');
  eq((await again.readText('keep.txt')).text, 'persist me', 'content persisted');
});

test('ws: stale baseRevision and stale expectHash are conflicts, state untouched', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('f.txt', bytes('v1'));
  const hash1 = ws.stat('f.txt') as { hash: string };
  await ws.writeFile('f.txt', bytes('v2'));
  await rejectsWith('CONFLICT', ws.writeFile('f.txt', bytes('agent edit'), { baseRevision: 1 }), 'stale base revision');
  await rejectsWith('CONFLICT', ws.writeFile('f.txt', bytes('agent edit'), { expectHash: hash1.hash }), 'stale hash');
  eq((await ws.readText('f.txt')).text, 'v2', 'content unchanged');
  eq(ws.revision, 2, 'revision unchanged');
  await rejectsWith('CONFLICT', ws.writeFile('f.txt', bytes('x'), { expectHash: null }), 'expect-not-exists on existing file');
  await ws.writeFile('new.txt', bytes('x'), { expectHash: null }); // allowed: file really does not exist
});

test('ws: a batch is all-or-nothing', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('keep.txt', bytes('k'));
  await rejectsWith('INVALID_PATH', ws.commit([{ type: 'put', path: 'ok.txt', bytes: bytes('1') }, { type: 'put', path: '../evil', bytes: bytes('2') }]), 'bad path in batch');
  eq(ws.stat('ok.txt'), null, 'first op not applied');
  eq(ws.revision, 1, 'revision unchanged');
  eq((await ctx.store.list('blob/')).length, 1, 'no blob written for a rejected batch');
});

test('ws: limits are enforced (file size, count, total)', async (_e, ctx) => {
  const ws = await openWs(ctx, { maxFileBytes: 10, maxFiles: 2, maxWorkspaceBytes: 15 });
  await rejectsWith('LIMIT_EXCEEDED', ws.writeFile('big.txt', bytes('12345678901')), 'file too big');
  await ws.writeFile('a.txt', bytes('1234567890'));
  await rejectsWith('LIMIT_EXCEEDED', ws.writeFile('b.txt', bytes('123456')), 'workspace bytes');
  await ws.writeFile('b.txt', bytes('12345'));
  await rejectsWith('LIMIT_EXCEEDED', ws.writeFile('c.txt', bytes('1')), 'file count');
  eq(ws.usage(), { files: 2, bytes: 15 }, 'usage');
});

test('ws: case collisions and file/dir shape conflicts are rejected', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('Readme.md', bytes('x'));
  await rejectsWith('CASE_COLLISION', ws.writeFile('README.md', bytes('y')), 'case collision');
  await ws.writeFile('src/a.js', bytes('x'));
  await rejectsWith('INVALID_PATH', ws.writeFile('src/a.js/inner', bytes('x')), 'file used as directory');
  await rejectsWith('INVALID_PATH', ws.writeFile('src', bytes('x')), 'directory used as file');
  await ws.writeFile('Readme.md', bytes('same name, same case is a normal overwrite'));
});

test('ws: delete and move', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('a.txt', bytes('A'));
  await ws.commit([{ type: 'move', from: 'a.txt', to: 'dir/b.txt' }]);
  eq(ws.stat('a.txt'), null, 'source gone');
  eq((await ws.readText('dir/b.txt')).text, 'A', 'moved content');
  await rejectsWith('NOT_FOUND', ws.commit([{ type: 'delete', path: 'missing' }]), 'delete missing');
  await ws.writeFile('c.txt', bytes('C'));
  await rejectsWith('CONFLICT', ws.commit([{ type: 'move', from: 'c.txt', to: 'dir/b.txt' }]), 'move onto existing');
  await ws.commit([{ type: 'delete', path: 'c.txt' }]);
  eq(ws.stat('c.txt'), null, 'deleted');
});

test('ws: binary bytes round-trip exactly; non-UTF-8 is refused as text', async (_e, ctx) => {
  const ws = await openWs(ctx);
  const bin = new Uint8Array([0, 255, 254, 128, 0, 1, 2, 0xc3, 0x28]);
  await ws.writeFile('data.bin', bin);
  const back = await ws.readBytes('data.bin');
  eq(Array.from(back.bytes), Array.from(bin), 'exact bytes');
  await rejectsWith('NOT_TEXT', ws.readText('data.bin'), 'invalid UTF-8 as text');
});

test('ws: snapshot and restore keep history, nothing is lost', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('a.txt', bytes('one'));
  const snap = await ws.snapshot('before agent');
  await ws.commit([{ type: 'put', path: 'a.txt', bytes: bytes('two') }, { type: 'put', path: 'b.txt', bytes: bytes('new') }]);
  const r = await ws.restore(snap);
  eq(r.revision, 3, 'restore creates a new revision');
  eq((await ws.readText('a.txt')).text, 'one', 'content restored');
  eq(ws.stat('b.txt'), null, 'later file removed by restore');
  eq((await ws.listSnapshots()).map((s) => s.label), ['before agent'], 'snapshot kept');
  await ws.gc();
  const reopened = await openWs(ctx);
  eq(reopened.missingBlobs.length, 0, 'gc kept every blob a snapshot or manifest needs');
  await rejectsWith('NOT_FOUND', ws.restore(999), 'restore unknown snapshot');
});

test('ws: crash before the manifest commit leaves the old state; orphans are cleaned on reopen', async (_e, ctx) => {
  const failing = new FailingStore(ctx.store);
  const ws = await Workspace.open(failing, { workspaceId: ctx.wsId });
  await ws.writeFile('stable.txt', bytes('safe'));
  failing.failOnKey = 'manifest';
  let failed = false;
  try { await ws.writeFile('stable.txt', bytes('half written')); } catch { failed = true; }
  assert(failed, 'commit must fail when the manifest write fails');
  eq((await ws.readText('stable.txt')).text, 'safe', 'in-memory state unchanged');
  assert((await ctx.store.list('blob/')).length === 2, 'an orphan blob was staged before the failure');
  failing.failOnKey = null;
  const recovered = await Workspace.open(ctx.store, { workspaceId: ctx.wsId });
  eq(recovered.revision, 1, 'old revision survives');
  eq((await recovered.readText('stable.txt')).text, 'safe', 'old content survives');
  eq(recovered.recoveredOrphans, 1, 'orphan blob removed');
  eq(recovered.missingBlobs.length, 0, 'no missing blobs');
});

test('ws: tampered blob is detected on read', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('t.txt', bytes('genuine'));
  const key = (await ctx.store.list('blob/'))[0]!;
  await ctx.store.put(key, bytes('tampered'));
  await rejectsWith('IO', ws.readText('t.txt'), 'hash mismatch');
});

test('ws: corrupt manifest is never overwritten', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('a.txt', bytes('a'));
  await ctx.store.put('manifest', bytes('{not json'));
  await rejectsWith('IO', Workspace.open(ctx.store, { workspaceId: ctx.wsId }), 'corrupt manifest on open');
  eq(td.decode((await ctx.store.get('manifest'))!), '{not json', 'manifest left for repair, not replaced');
});

test('ws: 20 concurrent writers serialize with no lost update', async (_e, ctx) => {
  const ws = await openWs(ctx);
  const second = await openWs(ctx); // a second handle on the same store, like a second tab
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? ws : second).writeFile(`f${i}.txt`, bytes('v' + i))));
  await ws.refresh();
  eq(ws.revision, 20, 'every commit got its own revision');
  eq(ws.allPaths().length, 20, 'all files present');
});

test('ws: storage estimate is reported', async () => {
  const e = await storageEstimate();
  assert(e === null || typeof e.quota === 'number', 'estimate shape');
}, 'opfs');

// ---------- dispatcher ----------
async function setupDispatcher(ctx: { store: Store; wsId: string }, clock = { t: 1_000_000 }) {
  const ws = await openWs(ctx);
  await ws.commit([
    { type: 'put', path: 'src/a.js', bytes: bytes('export function secretFunctionName() {}\n') },
    { type: 'put', path: 'notes.md', bytes: bytes('todo: refactor\nTODO: tests\n') },
    { type: 'put', path: 'img.bin', bytes: new Uint8Array([0xff, 0xfe, 0x00]) },
  ]);
  const approvals = new ApprovalStore(() => clock.t);
  return { ws, approvals, d: new ToolDispatcher(ws, approvals, rustSearch), clock };
}

test('tools: read-only tools work and output is bounded', async (_e, ctx) => {
  const { d } = await setupDispatcher(ctx);
  const dir = await d.dispatch({ name: 'read_dir', args: {} });
  assert(dir.status === 'ok', 'read_dir ok');
  const file = await d.dispatch({ name: 'read_file', args: { path: 'src/a.js', max_chars: 6 } });
  assert(file.status === 'ok', 'read_file ok');
  const out = (file as { output: { content: string; truncated: boolean } }).output;
  eq([out.content, out.truncated], ['export', true], 'truncation flag');
  const bin = await d.dispatch({ name: 'read_file', args: { path: 'img.bin' } });
  assert(bin.status === 'error' && bin.code === 'NOT_TEXT', 'binary refused');
  const s = await d.dispatch({ name: 'search_text', args: { pattern: 'todo', ignore_case: true } });
  assert(s.status === 'ok', 'search ok');
  const so = (s as { output: { matches: { path: string }[]; filesSkipped: number } }).output;
  eq(so.matches.length, 2, 'Rust search found both TODO lines');
  eq(so.filesSkipped, 1, 'binary file skipped, not crashed');
  const bad = await d.dispatch({ name: 'search_text', args: { pattern: '(' } });
  assert(bad.status === 'error' && bad.code === 'SEARCH_FAILED', 'bad regex is a clean error');
});

test('tools: paths and arguments are validated strictly', async (_e, ctx) => {
  const { d } = await setupDispatcher(ctx);
  for (const p of ['../secret', '/etc/passwd', 'a\\b', 'C:/x']) {
    const r = await d.dispatch({ name: 'read_file', args: { path: p } });
    assert(r.status === 'error' && r.code === 'INVALID_PATH', `rejects ${p}`);
  }
  const extra = await d.dispatch({ name: 'write_file', args: { path: 'x.txt', content: 'x', approvalId: 'forged' } });
  assert(extra.status === 'error' && extra.code === 'INVALID_ARGS', 'unknown argument (smuggled approvalId) rejected');
  const wrong = await d.dispatch({ name: 'read_file', args: { path: 42 } });
  assert(wrong.status === 'error' && wrong.code === 'INVALID_ARGS', 'wrong type rejected');
  const unk = await d.dispatch({ name: 'run_shell', args: { cmd: 'rm -rf /' } });
  assert(unk.status === 'denied' && unk.code === 'UNKNOWN_TOOL', 'unknown tool denied');
});

test('tools: a write needs approval and changes nothing until granted', async (_e, ctx) => {
  const { d, ws, approvals } = await setupDispatcher(ctx);
  const rev = ws.revision;
  const r = await d.dispatch({ name: 'write_file', args: { path: 'src/new.js', content: 'x' } });
  assert(r.status === 'approval_required', 'approval required');
  eq(ws.stat('src/new.js'), null, 'nothing written');
  eq(ws.revision, rev, 'revision unchanged');
  const notGranted = await d.dispatch({ name: 'write_file', args: { path: 'src/new.js', content: 'x' } }, { approvalId: r.request.id });
  assert(notGranted.status === 'denied' && notGranted.code === 'NOT_GRANTED', 'pending approval cannot be used');
  assert(approvals.grant(r.request.id), 'host grants');
  const done = await d.dispatch({ name: 'write_file', args: { path: 'src/new.js', content: 'x' } }, { approvalId: r.request.id });
  assert(done.status === 'ok', 'write succeeds after grant');
  eq((await ws.readText('src/new.js')).text, 'x', 'content written');
});

test('tools: approval is one-time, argument-bound, revision-bound, expiring', async (_e, ctx) => {
  const { d, ws, approvals, clock } = await setupDispatcher(ctx);
  const call = { name: 'write_file', args: { path: 'one.txt', content: 'first' } };
  // one-time
  const r1 = await d.dispatch(call);
  assert(r1.status === 'approval_required', 'r1'); approvals.grant(r1.request.id);
  assert((await d.dispatch(call, { approvalId: r1.request.id })).status === 'ok', 'first use ok');
  const replay = await d.dispatch(call, { approvalId: r1.request.id });
  assert(replay.status === 'denied' && replay.code === 'USED', 'replay denied');
  // argument-bound: approved content A, model sends content B
  const r2 = await d.dispatch({ name: 'write_file', args: { path: 'two.txt', content: 'A' } });
  assert(r2.status === 'approval_required', 'r2'); approvals.grant(r2.request.id);
  const swapped = await d.dispatch({ name: 'write_file', args: { path: 'two.txt', content: 'B (not what was approved)' } }, { approvalId: r2.request.id });
  assert(swapped.status === 'denied' && swapped.code === 'ARGS_CHANGED', 'changed args denied');
  eq(ws.stat('two.txt'), null, 'nothing written for swapped args');
  // a different path spelling of the same file is the same arguments (normalized before hashing)
  const same = await d.dispatch({ name: 'write_file', args: { path: './two.txt', content: 'A' } }, { approvalId: r2.request.id });
  assert(same.status === 'ok', 'normalized-equal arguments accepted');
  // revision-bound: workspace changed after the proposal
  const r3 = await d.dispatch({ name: 'delete_file', args: { path: 'notes.md' } });
  assert(r3.status === 'approval_required', 'r3'); approvals.grant(r3.request.id);
  await ws.writeFile('unrelated.txt', bytes('user edit in between'));
  const stale = await d.dispatch({ name: 'delete_file', args: { path: 'notes.md' } }, { approvalId: r3.request.id });
  assert(stale.status === 'denied' && stale.code === 'STALE_REVISION', 'stale revision denied');
  assert(ws.stat('notes.md') !== null, 'file survived the stale approval');
  // expiry
  const r4 = await d.dispatch({ name: 'delete_file', args: { path: 'notes.md' } });
  assert(r4.status === 'approval_required', 'r4'); approvals.grant(r4.request.id, 5_000);
  clock.t += 5_001;
  const late = await d.dispatch({ name: 'delete_file', args: { path: 'notes.md' } }, { approvalId: r4.request.id });
  assert(late.status === 'denied' && late.code === 'EXPIRED', 'expired approval denied');
  // denied by the human
  const r5 = await d.dispatch({ name: 'delete_file', args: { path: 'notes.md' } });
  assert(r5.status === 'approval_required', 'r5'); approvals.deny(r5.request.id);
  const denied = await d.dispatch({ name: 'delete_file', args: { path: 'notes.md' } }, { approvalId: r5.request.id });
  assert(denied.status === 'denied' && denied.code === 'NOT_GRANTED', 'human denial respected');
  // unknown / forged id
  const forged = await d.dispatch(call, { approvalId: 'made-up' });
  assert(forged.status === 'denied' && forged.code === 'UNKNOWN', 'forged approval id denied');
});

test('tools: move and delete go through approval too', async (_e, ctx) => {
  const { d, ws, approvals } = await setupDispatcher(ctx);
  const m = await d.dispatch({ name: 'move_file', args: { from: 'notes.md', to: 'docs/notes.md' } });
  assert(m.status === 'approval_required', 'move needs approval');
  approvals.grant(m.request.id);
  assert((await d.dispatch({ name: 'move_file', args: { from: 'notes.md', to: 'docs/notes.md' } }, { approvalId: m.request.id })).status === 'ok', 'move ok');
  assert(ws.stat('docs/notes.md') !== null && ws.stat('notes.md') === null, 'moved');
  const x = await d.dispatch({ name: 'delete_file', args: { path: '../outside' } });
  assert(x.status === 'error' && x.code === 'INVALID_PATH', 'traversal rejected before any approval is created');
  eq(approvals.pending().length, 0, 'no approval request was created for the invalid call');
});

// ---------- runner ----------
async function main() {
  runPathTests();
  const results: { env: string; name: string; ok: boolean; error?: string; ms: number }[] = [];
  for (const env of envs) {
    for (const t of tests) {
      if (t.only && t.only !== env.kind) continue;
      const { store, cleanup } = await env.make();
      const t0 = performance.now();
      try {
        await t.fn(env, { store, wsId: 'ws-' + crypto.randomUUID() });
        results.push({ env: env.kind, name: t.name, ok: true, ms: Math.round(performance.now() - t0) });
      } catch (e) {
        results.push({ env: env.kind, name: t.name, ok: false, error: String((e as Error).message), ms: Math.round(performance.now() - t0) });
      } finally {
        await cleanup().catch(() => {});
      }
    }
  }
  const failed = [...pathResults.filter((r) => !r.ok), ...results.filter((r) => !r.ok)];
  const total = pathResults.length + results.length;
  return { passed: failed.length === 0, total, failedCount: failed.length, failed, pathTests: pathResults.length, byEnv: Object.fromEntries(envs.map((e) => [e.kind, results.filter((r) => r.env === e.kind).length])), results };
}

main().then(
  (r) => {
    document.getElementById('result')!.textContent = JSON.stringify(r, null, 2);
    document.title = r.passed ? `VFS PASS ${r.total}` : `VFS FAIL ${r.failedCount}/${r.total}`;
  },
  (e) => {
    document.getElementById('result')!.textContent = 'EXCEPTION: ' + ((e as Error)?.stack ?? e);
    document.title = 'VFS EXCEPTION';
  },
);
