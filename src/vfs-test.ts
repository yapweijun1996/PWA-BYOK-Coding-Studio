// Browser test suite for the VFS and the tool dispatcher. Runs against an in-memory store and real OPFS.
// Results are written to #result as JSON and to document.title (read by scripts/headless-run.mjs).
import { ApprovalStore } from './tools/approvals';
import { workspaceTools } from './tools/agent-adapter';
import { PATCH_LIMITS, ToolDispatcher, type FileOperation } from './tools/dispatcher';
import { WasmTools } from './tools/worker-client';
import { VfsError, type VfsErrorCode } from './vfs/errors';
import { normalizePath } from './vfs/path';
import { IdbStore, MemoryStore, OpfsStore, openBestStore, openWorkspaceStore, opfsWritesSupported, type Store } from './vfs/store';
import { formatStorageSize, storageSummary } from './tools/storage-summary';
import { Workspace } from './vfs/workspace';
import { quotaState, requestPersistence, storageEstimate } from './vfs/capabilities';
import { DEFAULT_IMPORT_LIMITS, MANIFEST_NAME, deflateRaw, exportZip, importZip, planImport, readZip, supportsDeflateRaw, writeZip } from './vfs/zip';
import { buildRawZip, type RawEntry } from './vfs/zip-test-util';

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
const rustSearch = new WasmTools();

// ---------- test plumbing ----------
interface Env {
  kind: 'memory' | 'opfs' | 'idb';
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
  {
    kind: 'idb',
    make: async () => {
      const s = await IdbStore.open('test-' + crypto.randomUUID());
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

test('ws: the ZIP manifest name is reserved case-insensitively', async (_e, ctx) => {
  const ws = await openWs(ctx);
  for (const path of ['.byok-manifest.json', '.BYOK-MANIFEST.JSON', '.Byok-Manifest.Json']) {
    await rejectsWith('INVALID_PATH', ws.writeFile(path, bytes('{}')), `reserved path ${path}`);
  }
  await ws.writeFile('ok.txt', bytes('ok'));
  await rejectsWith('INVALID_PATH', ws.commit([{ type: 'move', from: 'ok.txt', to: '.byok-manifest.json' }]), 'reserved move target');
  eq(ws.allPaths(), ['ok.txt'], 'workspace unchanged');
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

test('ws: undo survives reopening and a failed write, with revision-checked restoration', async (_e, ctx) => {
  const failing = new FailingStore(ctx.store);
  const ws = await Workspace.open(failing, { workspaceId: ctx.wsId });
  await ws.writeFile('a.txt', bytes('original'));
  await ws.commit([
    { type: 'delete', path: 'a.txt' },
    { type: 'put', path: 'b.txt', bytes: bytes('later') },
  ], { baseRevision: 1, trackUndo: true });
  eq(ws.undoRevision, 1, 'the complete batch has one undo point');
  failing.failOnKey = 'manifest';
  let failed = false;
  try { await ws.writeFile('b.txt', bytes('failed version'), { trackUndo: true }); } catch { failed = true; }
  assert(failed, 'the failed manifest write surfaced');
  const reopened = await openWs(ctx);
  eq(reopened.undoRevision, 1, 'undo and current files survived recovery together');
  eq((await reopened.readText('b.txt')).text, 'later', 'failed content never became current');
  await rejectsWith('CONFLICT', reopened.snapshot('stale', 1), 'checkpoint observes the displayed revision');
  await rejectsWith('CONFLICT', reopened.undo(1), 'undo refuses a stale confirmation');
  eq((await reopened.undo(2)).revision, 3, 'undo creates a new revision');
  eq((await reopened.readText('a.txt')).text, 'original', 'deleted source bytes can be recovered');
  eq(reopened.stat('b.txt'), null, 'undo removes the newly created file');
  eq((await reopened.undo(3)).revision, 4, 'undo can restore the state before the undo');
  eq((await reopened.readText('b.txt')).text, 'later', 'previous current state is recoverable');
});

test('ws: malformed snapshots and undo records reject with VfsError and never wipe files', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('keep.txt', bytes('keep'));
  await ctx.store.put('snap/0000000001', bytes('{}'));
  await rejectsWith('IO', ws.restore(1), 'empty snapshot object rejected');
  await rejectsWith('IO', ws.listSnapshots(), 'malformed snapshot rejected when listed');
  eq((await ws.readText('keep.txt')).text, 'keep', 'files intact after rejected restore');
  await ctx.store.delete('snap/0000000001');
  const manifest = JSON.parse(td.decode((await ctx.store.get('manifest'))!)) as { revision: number; files: Record<string, unknown> };
  const corrupt = { ...manifest, revision: manifest.revision + 1, undo: { revision: manifest.revision, files: { 'keep.txt': { hash: 'not-a-hash' } } } };
  await ctx.store.put('manifest', bytes(JSON.stringify(corrupt)));
  await rejectsWith('IO', openWs(ctx), 'malformed undo record rejected on open');
  eq(JSON.parse(td.decode((await ctx.store.get('manifest'))!)).undo.files['keep.txt'].hash, 'not-a-hash', 'corrupt manifest left untouched for repair');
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

test('ws: stale blob cache cannot skip writing content collected by reopen', async (_e, ctx) => {
  const ws = await openWs(ctx);
  const content = bytes('same content again');
  await ws.writeFile('a.txt', content);
  const hash = (ws.stat('a.txt') as { hash: string }).hash;
  await ws.commit([{ type: 'delete', path: 'a.txt' }]);
  const other = await openWs(ctx);
  eq(other.recoveredOrphans, 1, 'unreferenced blob removed on reopen');
  await other.gc();
  await ws.writeFile('a.txt', content);
  eq((await ws.readText('a.txt')).text, 'same content again', 'content readable after re-add');
  eq((ws.stat('a.txt') as { hash: string }).hash, hash, 'content addressed hash preserved');
});

test('ws: gc ignores a stale local blob cache and finds other handles\' orphans', async (_e, ctx) => {
  const first = await openWs(ctx);
  const second = await openWs(ctx);
  await second.writeFile('temp.txt', bytes('temp'));
  await second.commit([{ type: 'delete', path: 'temp.txt' }]);
  eq(await first.gc(), 1, 'gc removes an unreferenced blob absent from its cache');
  eq(await ctx.store.list('blob/'), [], 'no orphan left');
});

test('ws: refresh refuses to move the manifest backwards', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('a.txt', bytes('v1'));
  const older = (await ctx.store.get('manifest'))!;
  await ws.writeFile('b.txt', bytes('v2'));
  await ctx.store.put('manifest', older);
  await ws.refresh();
  eq(ws.revision, 2, 'revision stayed at the newer value');
  eq(ws.allPaths(), ['a.txt', 'b.txt'], 'newer file list kept');
});

test('ws: readBytes reports the revision of the manifest entry it used', async (_e, ctx) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slow: Store = {
    get: async (key) => { if (key.startsWith('blob/')) await gate; return ctx.store.get(key); },
    put: (key, val) => ctx.store.put(key, val),
    delete: (key) => ctx.store.delete(key),
    list: (prefix) => ctx.store.list(prefix),
  };
  const ws = await openWs({ store: slow, wsId: ctx.wsId });
  await ws.writeFile('a.txt', bytes('v1'));
  const reading = ws.readBytes('a.txt');
  await ws.writeFile('b.txt', bytes('v2'));
  release();
  eq((await reading).revision, 1, 'read carries the revision it actually read');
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
  assert(e === undefined || (typeof e.usage === 'number' && typeof e.quota === 'number'), 'estimate shape');
}, 'opfs');

// ---------- dispatcher ----------
test('tools: workspace scope applies to list, read, search and both move paths', async (_env, ctx) => {
  const ws = await openWs(ctx);
  await ws.commit([
    { type: 'put', path: 'src/main.txt', bytes: bytes('scope marker') },
    { type: 'put', path: 'private/sample.txt', bytes: bytes('scope marker') },
  ]);
  const approvals = new ApprovalStore();
  const dispatcher = new ToolDispatcher(ws, approvals, rustSearch, (path) => !/^private(?:\/|$)/.test(path));
  const list = await dispatcher.dispatch({ name: 'read_dir', args: {} });
  assert(list.status === 'ok', 'list succeeded');
  assert(!JSON.stringify(list.output).includes('private'), 'denied entries are omitted');
  const read = await dispatcher.dispatch({ name: 'read_file', args: { path: 'private/sample.txt' } });
  assert(read.status === 'error' && read.code === 'ACCESS_DENIED', 'direct read is denied');
  const search = await dispatcher.dispatch({ name: 'search_text', args: { pattern: 'scope marker' } });
  assert(search.status === 'ok' && !JSON.stringify(search.output).includes('private'), 'search omits denied files');
  for (const args of [
    { from: 'src/main.txt', to: 'private/main.txt' },
    { from: 'private/sample.txt', to: 'src/sample.txt' },
  ]) {
    const move = await dispatcher.dispatch({ name: 'move_file', args });
    assert(move.status === 'error' && move.code === 'ACCESS_DENIED', 'each move path is checked');
  }
  eq(approvals.pending().length, 0, 'denied paths never create an approval');
});

test('ws: aborted commit never publishes a revision', async (_env, ctx) => {
  const ws = await openWs(ctx);
  const original = ws.revision;
  const controller = new AbortController();
  const pending = ws.commit([{ type: 'put', path: 'sample.txt', bytes: bytes('cancelled') }], { signal: controller.signal });
  controller.abort();
  const rejected = await pending.then(() => false, (error) => error === controller.signal.reason);
  assert(rejected, 'commit reported cancellation');
  await ws.refresh();
  eq(ws.revision, original, 'cancelled revision was not stored');
  eq(ws.stat('sample.txt'), null, 'cancelled file was not stored');
});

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

test('tools: read-only mode omits mutators and denies even a valid approval', async (_e, ctx) => {
  const { d, ws, approvals } = await setupDispatcher(ctx);
  const readOnly = new ToolDispatcher(ws, approvals, rustSearch, () => true, { allowWrites: false });
  const tools = workspaceTools(readOnly, ws, rustSearch, async () => false);
  eq(tools.map((tool) => tool.name), ['read_dir', 'read_file', 'read_spill', 'search_text'], 'only readers reach the model');
  const call = { name: 'write_file', args: { path: 'never.txt', content: 'blocked' } };
  const proposal = await d.dispatch(call);
  assert(proposal.status === 'approval_required', 'a writable agent requested approval');
  assert(approvals.grant(proposal.request.id), 'grant is valid for the writable agent');
  const denied = await readOnly.dispatch(call, { approvalId: proposal.request.id });
  assert(denied.status === 'denied' && denied.code === 'READ_ONLY', 'read-only dispatcher rejects the approved write');
  eq(ws.stat('never.txt'), null, 'no file was created');
  assert((await readOnly.dispatch({ name: 'read_dir', args: {} })).status === 'ok', 'reading still works');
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

test('tools: patch approval binds the complete ordered edit, move and deletion', async (_e, ctx) => {
  const { d, ws, approvals } = await setupDispatcher(ctx);
  const before = stateOf(ws);
  const baseRevision = ws.revision;
  const content = 'export const answer = 44;\n';
  const operations: FileOperation[] = [
    { type: 'put', path: './src/a.js', content },
    { type: 'move', from: 'notes.md', to: 'docs/notes.md' },
    { type: 'delete', path: 'img.bin' },
  ];
  const call = { name: 'propose_patch', args: { operations } };
  assert(d.isMutating(call.name), 'patch goes through the host mutation policy');
  const proposal = await d.dispatch(call);
  assert(proposal.status === 'approval_required', 'patch requires approval');
  eq(proposal.operations[0], { type: 'put', path: 'src/a.js', content }, 'review uses normalized paths');
  eq(approvals.pending().length, 1, 'one approval represents the entire patch');
  eq(stateOf(ws), before, 'proposal does not write');
  const host = { approvalId: proposal.request.id };
  const pending = await d.dispatch(call, host);
  assert(pending.status === 'denied' && pending.code === 'NOT_GRANTED', 'pending patch cannot write');
  assert(approvals.grant(host.approvalId), 'the host grants the exact patch');

  for (const altered of [operations.slice(0, 2), [...operations].reverse(), [
    { type: 'put', path: 'src/a.js', content: 'different' }, ...operations.slice(1),
  ]]) {
    const result = await d.dispatch({ name: call.name, args: { operations: altered } }, host);
    assert(result.status === 'denied' && result.code === 'ARGS_CHANGED', 'a different patch cannot use the grant');
    eq(stateOf(ws), before, 'changed patch does not write');
  }
  assert((await d.dispatch(call, host)).status === 'ok', 'the approved patch commits');
  const reopened = await openWs(ctx);
  eq(reopened.revision, baseRevision + 1, 'one revision for the complete patch');
  eq((await reopened.readText('src/a.js')).text, content, 'edited file persisted');
  eq((await reopened.readText('docs/notes.md')).text, 'todo: refactor\nTODO: tests\n', 'moved bytes persisted');
  eq(reopened.stat('notes.md'), null, 'original moved path removed');
  eq(reopened.stat('img.bin'), null, 'deleted file removed');
  const replay = await d.dispatch(call, host);
  assert(replay.status === 'denied' && replay.code === 'USED', 'a patch grant is single-use');
});

test('tools: batch preflight rejects invalid, overlapping and out-of-scope operations', async (_e, ctx) => {
  const { ws, approvals } = await setupDispatcher(ctx);
  const d = new ToolDispatcher(ws, approvals, rustSearch, (path) => !path.startsWith('private/'));
  const before = stateOf(ws);
  const edit = { type: 'put', path: 'src/a.js', content: 'replacement' };
  const cases: [unknown[], string][] = [
    [[], 'INVALID_ARGS'],
    [[edit, { type: 'delete', path: './SRC//a.js' }], 'INVALID_ARGS'],
    [[edit, { type: 'put', path: 'src/a.js/child', content: '' }], 'INVALID_ARGS'],
    [[{ type: 'move', from: 'src/a.js', to: 'notes.md' }, { type: 'delete', path: 'notes.md' }], 'INVALID_ARGS'],
    [[edit, { type: 'put', path: 'new.txt', content: '', approvalId: 'forged' }], 'INVALID_ARGS'],
    [[edit, { type: 'delete', path: '../outside' }], 'INVALID_PATH'],
    [[edit, { type: 'move', from: 'notes.md', to: 'private/notes.md' }], 'ACCESS_DENIED'],
    [[{ ...edit, content: 'é'.repeat(PATCH_LIMITS.fileBytes / 2 + 1) }], 'LIMIT_EXCEEDED'],
    [Array.from({ length: 5 }, (_, i) => ({ ...edit, path: `large-${i}`, content: 'x'.repeat(PATCH_LIMITS.fileBytes) })), 'LIMIT_EXCEEDED'],
    [Array.from({ length: PATCH_LIMITS.operations + 1 }, (_, i) => ({ ...edit, path: `file-${i}` })), 'INVALID_ARGS'],
  ];
  for (const [operations, code] of cases) {
    const result = await d.dispatch({ name: 'propose_patch', args: { operations } });
    assert(result.status === 'error' && result.code === code, `patch rejected with ${code}`);
  }
  eq(approvals.pending().length, 0, 'invalid patch does not create an approval');
  eq(stateOf(ws), before, 'invalid patch does not write');
});

test('tools: approved patch failure leaves every file at the old revision', async (_e, ctx) => {
  const ws = await openWs(ctx, { maxFiles: 2 });
  await ws.writeFile('existing.txt', bytes('original'));
  const approvals = new ApprovalStore();
  const d = new ToolDispatcher(ws, approvals, rustSearch);
  const before = stateOf(ws);
  const call = {
    name: 'propose_patch',
    args: { operations: [
      { type: 'put', path: 'existing.txt', content: 'changed' },
      { type: 'put', path: 'new.txt', content: 'new' },
      { type: 'put', path: 'over-limit.txt', content: 'exceeds the total file count' },
    ] },
  };
  const proposal = await d.dispatch(call);
  assert(proposal.status === 'approval_required', 'patch is proposed');
  const host = { approvalId: proposal.request.id };
  approvals.grant(host.approvalId);
  const result = await d.dispatch(call, host);
  assert(result.status === 'error' && result.code === 'LIMIT_EXCEEDED', 'workspace cap rejects the whole patch');
  const reopened = await openWs(ctx);
  eq(stateOf(reopened), before, 'no partial manifest or revision can be reopened');
  eq((await reopened.readText('existing.txt')).text, 'original', 'earlier operation did not replace bytes');
  const replay = await d.dispatch(call, host);
  assert(replay.status === 'denied' && replay.code === 'USED', 'failed commit spends the grant');
});

test('tools: an approved edit logs its line and diff beside the answer to the model', async (_e, ctx) => {
  const { ws, approvals } = await setupDispatcher(ctx);
  const d = new ToolDispatcher(ws, approvals, rustSearch);
  const patch = workspaceTools(d, ws, rustSearch, async () => true).find((tool) => tool.name === 'propose_patch')!;
  const wide = `${'x'.repeat(60_000)}\n`;
  await ws.commit(['one.txt', 'two.txt', 'empty.txt'].map((path) => ({ type: 'put' as const, path, bytes: bytes(path === 'empty.txt' ? '' : wide) })));
  const result = await patch.execute('1', { operations: [
    { type: 'put', path: 'one.txt', content: `${wide}small\n` }, { type: 'put', path: 'two.txt', content: `first\n${wide}` },
    { type: 'put', path: 'notes.md', content: 'todo: refactor\nTODO: more tests\n' }, { type: 'put', path: 'new.txt', content: 'new\n' }, { type: 'delete', path: 'src/a.js' },
    { type: 'delete', path: 'empty.txt' },
  ] });
  const { lines } = result.details as { lines: { path: string; line: number; diff?: string }[] };
  eq(lines.map(({ path, line, diff }) => [path, line, diff !== undefined]), [['one.txt', 2, true], ['two.txt', 1, false], ['notes.md', 2, true], ['src/a.js', 1, true]], 'edits and deletions with text, and no diff beyond the limit');
  eq(lines[2]!.diff, '@@ -1,2 +1,2 @@\n todo: refactor\n-TODO: tests\n+TODO: more tests\n', 'the hunks without a header');
  eq(lines[3]!.diff, '@@ -1 +0,0 @@\n-export function secretFunctionName() {}\n', 'the content of a deleted file');
  assert(!/more tests|secretFunctionName/.test(JSON.stringify(result.content)), 'the model does not read the diff');
});

// ---------- compatibility fallbacks ----------
test('compat: capability probes report this browser honestly', async () => {
  eq(typeof opfsWritesSupported(), 'boolean', 'opfs probe is boolean');
  eq(await supportsDeflateRaw(), true, 'Chrome supports deflate-raw');
}, 'memory');

test('store: keep the existing backend and refuse two manifests without altering either', async () => {
  const id = 'sticky-' + crypto.randomUUID();
  const db = await IdbStore.open(id);
  let opfs: OpfsStore | undefined;
  try {
    const original = await Workspace.open(db, { workspaceId: id });
    await original.writeFile('old.txt', bytes('original'));
    const opened = await openWorkspaceStore(id);
    eq(opened.kind, 'idb', 'upgrade keeps IndexedDB');
    if (opened.store instanceof IdbStore) opened.store.close();
    await rejectsWith('IO', Workspace.open(db, { workspaceId: 'other' }), 'wrong identity');
    if (!opfsWritesSupported()) return;
    opfs = await OpfsStore.open(id);
    const second = await Workspace.open(opfs, { workspaceId: id });
    await second.writeFile('new.txt', bytes('second'));
    await rejectsWith('CONFLICT', openWorkspaceStore(id), 'no silent choice');
    eq((await original.readText('old.txt')).text, 'original', 'original preserved');
    eq((await second.readText('new.txt')).text, 'second', 'second preserved');
  } finally {
    await db.destroy();
    await opfs?.destroy();
  }
}, 'memory');

test('compat: openBestStore uses OPFS here, and IndexedDB when forced (the Safari < 26 path)', async () => {
  const name = 'best-' + crypto.randomUUID();
  const best = await openBestStore(name);
  eq(best.kind, opfsWritesSupported() ? 'opfs' : 'idb', 'auto choice follows the probe');
  await best.store.destroy();
  const forced = await openBestStore(name, { forceIdb: true });
  eq(forced.kind, 'idb', 'forced fallback');
  assert(typeof forced.reason === 'string' && forced.reason.length > 0, 'reason reported, not silent');
  const ws = await Workspace.open(forced.store, { workspaceId: 'w' });
  await ws.writeFile('a.txt', bytes('through IndexedDB'));
  const again = await Workspace.open(forced.store, { workspaceId: 'w' });
  eq((await again.readText('a.txt')).text, 'through IndexedDB', 'persisted through the fallback');
  await forced.store.destroy();
}, 'memory');

test('status bar: storage sizes are readable and never round up to 1000 of a unit', async () => {
  const cases: [number, string][] = [
    [0, '0 B'], [1, '1 B'], [999, '999 B'], [1000, '1 KB'], [1536, '1.54 KB'],
    [999_499, '999 KB'], [999_500, '1 MB'], [803_249_956, '803 MB'], [11_540_668_196, '11.5 GB'],
    [999_999_999_999, '1 TB'], [5e15, '5000 TB'], [-1, '0 B'], [Number.NaN, '0 B'],
  ];
  for (const [bytes, text] of cases) eq(formatStorageSize(bytes), text, `${bytes} bytes`);
  const open = storageSummary(803_249_956, 11_540_668_196, false);
  eq(open.text, '803 MB of 11.5 GB used · Browser may clear storage', 'unprotected text');
  assert(open.title.includes('803,249,956 of 11,540,668,196 bytes used (7%). Not persisted'), 'exact figures and meaning');
  const kept = storageSummary(0, 0, true);
  eq(kept.text, '0 B of 0 B used · Storage protected', 'protected text');
  assert(kept.percent === 0 && kept.title.includes('Persisted:'), 'empty quota');
});

test('compat: persistence request and quota levels', async () => {
  const p = await requestPersistence();
  assert(p === true || p === false || p === undefined, 'persist result is granted, not granted, or cannot be asked');
  eq(quotaState(10, 100), 'ok', 'ok');
  eq(quotaState(80, 100), 'warning', 'warning at 80%');
  eq(quotaState(91, 100), 'warning', 'still warning below 92%');
  eq(quotaState(92, 100), 'critical', 'critical at 92%');
  eq(quotaState(5, 0), 'ok', 'no quota reported');
  eq(quotaState(Number.NaN, 100), 'ok', 'unreadable usage');
}, 'memory');

test('store: OPFS put aborts or closes the writable when write or close fails', async () => {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
  const storage = navigator.storage;
  const original = storage.getDirectory;
  const hadOwn = Object.prototype.hasOwnProperty.call(storage, 'getDirectory');
  type Scenario = 'write-abort' | 'close-abort' | 'write-close';
  let scenario: Scenario = 'write-abort';
  const events: string[] = [];
  const fakeFile = {
    createWritable: async () => {
      if (scenario === 'write-abort') {
        return { write: async () => { throw new Error('disk full'); }, close: async () => { events.push('close'); }, abort: async () => { events.push('abort'); } };
      }
      if (scenario === 'close-abort') {
        return { write: async () => {}, close: async () => { throw new Error('close failed'); }, abort: async () => { events.push('abort'); } };
      }
      return { write: async () => { throw new Error('no abort support'); }, close: async () => { events.push('close'); } };
    },
  } as unknown as FileSystemFileHandle;
  const fakeDir = {
    getDirectoryHandle: async () => fakeDir,
    getFileHandle: async () => fakeFile,
  } as unknown as FileSystemDirectoryHandle;
  const fakeParent = { getDirectoryHandle: async () => fakeDir } as unknown as FileSystemDirectoryHandle;
  const expectFailure = async (p: Promise<unknown>, label: string) => {
    try { await p; } catch { return; }
    throw new Error(`${label}: expected put to reject`);
  };
  Object.defineProperty(storage, 'getDirectory', { value: async () => fakeParent, configurable: true, writable: true });
  try {
    const store = await OpfsStore.open('fake-opfs');
    await expectFailure(store.put('dir/file', bytes('x')), 'write failure surfaces');
    assert(events.includes('abort') && !events.includes('close'), 'abort called on write failure');
    events.length = 0;
    scenario = 'close-abort';
    await expectFailure(store.put('dir/file', bytes('x')), 'close failure surfaces');
    assert(events.includes('abort') && !events.includes('close'), 'abort called on close failure');
    events.length = 0;
    scenario = 'write-close';
    await expectFailure(store.put('dir/file', bytes('x')), 'no-abort failure surfaces');
    assert(!events.includes('abort') && events.filter((event) => event === 'close').length === 1, 'close fallback used when abort is unavailable');
  } finally {
    if (hadOwn) Object.defineProperty(storage, 'getDirectory', { value: original, configurable: true, writable: true });
    else delete (storage as unknown as { getDirectory?: unknown }).getDirectory;
  }
}, 'memory');

test('store: IdbStore.destroy reports blocked deletion instead of pretending success', async () => {
  if (typeof indexedDB === 'undefined') return;
  const name = 'blocked-' + crypto.randomUUID();
  const dbName = 'byok-vfs-' + name;
  const hold = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const store = await IdbStore.open(name);
  try {
    await rejectsWith('IO', store.destroy(), 'blocked delete rejects with IO');
  } finally {
    hold.close();
  }
  await store.destroy();
}, 'memory');

test('store: openBestStore falls back to IndexedDB when OPFS open throws', async () => {
  if (typeof navigator === 'undefined' || !navigator.storage || !opfsWritesSupported()) return;
  const storage = navigator.storage;
  const original = storage.getDirectory;
  const hadOwn = Object.prototype.hasOwnProperty.call(storage, 'getDirectory');
  Object.defineProperty(storage, 'getDirectory', { value: async () => { throw new Error('opfs unavailable'); }, configurable: true, writable: true });
  try {
    const name = 'fallback-' + crypto.randomUUID();
    const opened = await openBestStore(name);
    eq(opened.kind, 'idb', 'chose IndexedDB after OPFS open failure');
    assert(typeof opened.reason === 'string' && opened.reason.includes('OPFS'), 'reason names the OPFS failure');
    await opened.store.destroy();
  } finally {
    if (hadOwn) Object.defineProperty(storage, 'getDirectory', { value: original, configurable: true, writable: true });
    else delete (storage as unknown as { getDirectory?: unknown }).getDirectory;
  }
}, 'memory');

// ---------- zip import / export ----------
const stateOf = (ws: Workspace) => JSON.stringify({ rev: ws.revision, files: ws.allPaths().map((p) => [p, (ws.stat(p) as { hash: string }).hash]) });

async function seededWorkspace(ctx: { store: Store; wsId: string }, limits = {}) {
  const ws = await openWs(ctx, limits);
  await ws.writeFile('keep.txt', bytes('existing project file'));
  return ws;
}

async function sampleProject(ctx: { store: Store; wsId: string }) {
  const ws = await openWs(ctx);
  const bin = new Uint8Array(5000);
  for (let i = 0; i < bin.length; i++) bin[i] = (i * 37 + 11) & 255;
  await ws.commit([
    { type: 'put', path: 'src/a.js', bytes: bytes('export const a = 1;\n') },
    { type: 'put', path: 'unicode/\u65e5\u672c\u8a9e \u30d5\u30a1\u30a4\u30eb.txt', bytes: bytes('unicode name') },
    { type: 'put', path: 'bin/data.bin', bytes: bin },
    { type: 'put', path: 'empty.txt', bytes: new Uint8Array(0) },
    { type: 'put', path: 'big.txt', bytes: bytes('compressible line\n'.repeat(12000)) },
    { type: 'put', path: 'secrets/key.txt', bytes: bytes('do not export') },
    { type: 'put', path: '.env', bytes: bytes('TOKEN=abc') },
  ]);
  return ws;
}

test('zip: export then import reproduces every file and hash, and the manifest verifies', async (env, ctx) => {
  const src = await sampleProject(ctx);
  const zip = await exportZip(src);
  const other = await env.make();
  try {
    const dst = await Workspace.open(other.store, { workspaceId: 'ws-' + crypto.randomUUID() });
    const r = await importZip(dst, zip);
    eq(r.verified, true, 'manifest verified');
    eq(r.imported, src.allPaths().length, 'file count');
    eq(dst.allPaths(), src.allPaths(), 'same paths');
    for (const p of src.allPaths()) eq((dst.stat(p) as { hash: string }).hash, (src.stat(p) as { hash: string }).hash, `hash parity for ${p}`);
    eq(Array.from((await dst.readBytes('bin/data.bin')).bytes), Array.from((await src.readBytes('bin/data.bin')).bytes), 'binary round trip');
  } finally {
    await other.cleanup();
  }
});

test('zip: export exclusions are honoured and recorded', async (env, ctx) => {
  const src = await sampleProject(ctx);
  const zip = await exportZip(src, { exclude: ['secrets/', '.env'] });
  const names = (await readZip(zip)).map((e) => e.path);
  assert(!names.includes('secrets/key.txt') && !names.includes('.env'), 'excluded files are absent');
  assert(names.includes(MANIFEST_NAME) && names.includes('src/a.js'), 'manifest and normal files present');
  const manifest = JSON.parse(td.decode((await readZip(zip)).find((e) => e.path === MANIFEST_NAME)!.bytes)) as { excluded: string[] };
  eq(manifest.excluded.sort(), ['.env', 'secrets/key.txt'], 'exclusions recorded');
  const plan = await planImport(zip);
  eq(plan.excluded, ['.env', 'secrets/key.txt'], 'declared exclusions are available before restore');
  eq(plan.files.map((f) => f.path).sort(), names.filter((name) => name !== MANIFEST_NAME).sort(), 'preview paths come from archive entries');
  const other = await env.make();
  try {
    const dst = await Workspace.open(other.store, { workspaceId: 'ws-' + crypto.randomUUID() });
    await importZip(dst, zip);
    eq(dst.stat('.env'), null, 'excluded file not imported');
  } finally {
    await other.cleanup();
  }
});

test('zip: replace removes files missing from the archive, merge keeps them', async (_e, ctx) => {
  const ws = await seededWorkspace(ctx);
  const zip = await writeZip([{ path: 'new.txt', bytes: bytes('n') }]);
  const merged = await importZip(ws, zip);
  eq(merged.verified, false, 'no manifest means not verified');
  assert(ws.stat('keep.txt') !== null && ws.stat('new.txt') !== null, 'merge keeps old files');
  await importZip(ws, zip, { replace: true });
  eq(ws.allPaths(), ['new.txt'], 'replace leaves only the archive contents');
});

test('zip: replace handles case-only paths and targets deleted by another tab', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('keep.txt', bytes('old keep'));
  await ws.writeFile('Readme.md', bytes('old readme'));
  const other = await openWs(ctx);
  await other.commit([{ type: 'delete', path: 'keep.txt' }]);
  const zip = await writeZip([
    { path: 'README.md', bytes: bytes('new readme') },
    { path: 'added.txt', bytes: bytes('added') },
  ]);
  const r = await importZip(ws, zip, { replace: true });
  eq(r.imported, 2, 'both archive files imported');
  eq(ws.allPaths(), ['README.md', 'added.txt'], 'replace applied atomically');
  eq((await ws.readText('README.md')).text, 'new readme', 'case-only content replaced');
});

test('zip: archives cannot import a case variant of the reserved manifest', async (_e, ctx) => {
  const ws = await seededWorkspace(ctx);
  const before = stateOf(ws);
  const zip = await writeZip([{ path: '.BYOK-MANIFEST.JSON', bytes: bytes('{"schema":1}') }]);
  await rejectsWith('INVALID_ARCHIVE', planImport(zip), 'plan rejects reserved case variant');
  await rejectsWith('INVALID_ARCHIVE', importZip(ws, zip), 'import rejects reserved case variant');
  eq(stateOf(ws), before, 'workspace untouched');
});

test('zip: hostile and broken archives are all rejected and leave the workspace untouched', async (_e, ctx) => {
  const ws = await seededWorkspace(ctx);
  const before = stateOf(ws);
  const small = { ...DEFAULT_IMPORT_LIMITS };
  const zeros20mb = new Uint8Array(20 * 1024 * 1024);
  const good = await writeZip([{ path: 'ok.txt', bytes: bytes('fine') }]);
  const E = (name: string, extra: Partial<RawEntry> = {}): RawEntry => ({ name, data: bytes('payload'), ...extra });
  const cases: { name: string; want: VfsErrorCode; zip: () => Promise<Uint8Array>; limits?: typeof small }[] = [
    { name: 'zip-slip ../', want: 'INVALID_PATH', zip: () => buildRawZip([E('../evil.txt')]) },
    { name: 'absolute path', want: 'INVALID_PATH', zip: () => buildRawZip([E('/abs.txt')]) },
    { name: 'nested traversal', want: 'INVALID_PATH', zip: () => buildRawZip([E('a/../../b.txt')]) },
    { name: 'backslash', want: 'INVALID_PATH', zip: () => buildRawZip([E('a\\b.txt')]) },
    { name: 'drive letter', want: 'INVALID_PATH', zip: () => buildRawZip([E('C:/x.txt')]) },
    { name: 'control char', want: 'INVALID_PATH', zip: () => buildRawZip([E('ctl\u0001.txt')]) },
    { name: 'symlink', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('link', { externalAttr: (0o120777 << 16) >>> 0 })]) },
    { name: 'fifo', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('pipe', { externalAttr: (0o010644 << 16) >>> 0 })]) },
    { name: 'encrypted', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('secret.txt', { flags: 0x0801 })]) },
    { name: 'crc mismatch', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('a.txt', { crc: 12345 })]) },
    { name: 'duplicate name', want: 'CONFLICT', zip: () => buildRawZip([E('a.txt'), E('a.txt')]) },
    { name: 'case-only duplicate', want: 'CASE_COLLISION', zip: () => buildRawZip([E('A.txt'), E('a.txt')]) },
    { name: 'local/central name mismatch', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('safe.txt', { localName: 'other.txt' })]) },
    { name: 'unsupported method', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('a.txt', { method: 12 as unknown as 0 })]) },
    { name: 'zip64 marker', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('a.txt')], { totalEntriesField: 0xffff }) },
    { name: 'random garbage', want: 'INVALID_ARCHIVE', zip: async () => crypto.getRandomValues(new Uint8Array(500)) },
    { name: 'too short', want: 'INVALID_ARCHIVE', zip: async () => new Uint8Array(10) },
    { name: 'truncated archive', want: 'INVALID_ARCHIVE', zip: async () => good.slice(0, good.length - 10) },
    { name: 'directory entry with data', want: 'INVALID_ARCHIVE', zip: () => buildRawZip([E('dir/', { declaredUncompressed: 5 })]) },
    { name: 'zip bomb by ratio', want: 'INVALID_ARCHIVE', limits: { ...small, maxFileBytes: 64 * 1024 * 1024 }, zip: () => buildRawZip([{ name: 'zeros.bin', data: zeros20mb }]) },
    { name: 'lying header (inflates past declared size)', want: 'INVALID_ARCHIVE', zip: async () => buildRawZip([{ name: 'lie.bin', precompressed: await deflateRaw(new Uint8Array(5 * 1024 * 1024)), declaredUncompressed: 1000, crc: 0 }]) },
    { name: 'too many entries', want: 'LIMIT_EXCEEDED', limits: { ...small, maxEntries: 2 }, zip: () => buildRawZip([E('1'), E('2'), E('3')]) },
    { name: 'file over per-file limit', want: 'LIMIT_EXCEEDED', limits: { ...small, maxFileBytes: 5 }, zip: () => buildRawZip([E('big.txt')]) },
    { name: 'total over limit', want: 'LIMIT_EXCEEDED', limits: { ...small, maxTotalBytes: 10 }, zip: () => buildRawZip([E('a'), E('b')]) },
    { name: 'archive over size limit', want: 'LIMIT_EXCEEDED', limits: { ...small, maxArchiveBytes: 20 }, zip: () => buildRawZip([E('a.txt')]) },
  ];
  const problems: string[] = [];
  for (const c of cases) {
    try {
      await importZip(ws, await c.zip(), c.limits ? { limits: c.limits } : {});
      problems.push(`${c.name}: was ACCEPTED`);
    } catch (e) {
      const got = e instanceof VfsError ? e.code : String(e);
      if (got !== c.want) problems.push(`${c.name}: wanted ${c.want}, got ${got}`);
    }
    if (stateOf(ws) !== before) problems.push(`${c.name}: workspace was modified`);
  }
  eq(problems, [], `hostile archive handling (${cases.length} cases)`);
  eq((await ws.readText('keep.txt')).text, 'existing project file', 'existing data intact');
});

test('zip: valid edge cases are accepted (stored entry, directory entries, unicode name)', async (_e, ctx) => {
  const ws = await openWs(ctx);
  const zip = await buildRawZip([
    { name: 'docs/', data: new Uint8Array(0), method: 0 },
    { name: 'docs/readme.md', data: bytes('stored, not deflated'), method: 0 },
    { name: 'caf\u00e9/menu.txt', data: bytes('deflated entry '.repeat(50)) },
  ]);
  const r = await importZip(ws, zip);
  eq(r.imported, 2, 'two files, directory entry skipped');
  eq((await ws.readText('docs/readme.md')).text, 'stored, not deflated', 'stored entry');
  eq((await ws.readText('caf\u00e9/menu.txt')).text.length, 'deflated entry '.length * 50, 'deflated entry');
});

test('zip: false EOCD signatures in comments and trailing bytes are not trusted', async (_e, ctx) => {
  const good = await writeZip([{ path: 'ok.txt', bytes: bytes('payload') }]);
  const ws = await openWs(ctx);
  const trailing = new Uint8Array(good.byteLength + 4);
  trailing.set(good);
  trailing.set(bytes('tail'), good.byteLength);
  await rejectsWith('INVALID_ARCHIVE', importZip(ws, trailing), 'trailing bytes rejected');

  const appended = new Uint8Array(good.byteLength + 22);
  appended.set(good);
  new DataView(appended.buffer).setUint32(good.byteLength, 0x06054b50, true);
  await rejectsWith('INVALID_ARCHIVE', importZip(ws, appended), 'appended false EOCD rejected');

  const prefix = bytes('note ');
  const tail = bytes('tail');
  const fake = new Uint8Array(22);
  const fakeView = new DataView(fake.buffer);
  fakeView.setUint32(0, 0x06054b50, true);
  fakeView.setUint16(20, tail.byteLength, true);
  const comment = new Uint8Array(prefix.byteLength + fake.byteLength + tail.byteLength);
  comment.set(prefix, 0);
  comment.set(fake, prefix.byteLength);
  comment.set(tail, prefix.byteLength + fake.byteLength);
  const commented = new Uint8Array(good.byteLength + comment.byteLength);
  commented.set(good);
  commented.set(comment, good.byteLength);
  new DataView(commented.buffer).setUint16(good.byteLength - 22 + 20, comment.byteLength, true);
  const files = await readZip(commented);
  eq(files.map((f) => f.path), ['ok.txt'], 'real EOCD found after false signature inside comment');
  eq(td.decode(files[0]!.bytes), 'payload', 'contents intact');

  const plainComment = new Uint8Array(good.byteLength + 7);
  plainComment.set(good);
  plainComment.set(bytes('comment'), good.byteLength);
  new DataView(plainComment.buffer).setUint16(good.byteLength - 22 + 20, 7, true);
  eq((await readZip(plainComment)).map((f) => f.path), ['ok.txt'], 'ordinary archive comment accepted');
});

test('zip: an archive whose manifest does not match its files is rejected', async (_e, ctx) => {
  const src = await sampleProject(ctx);
  const files = await readZip(await exportZip(src));
  const manifest = files.find((f) => f.path === MANIFEST_NAME)!;
  const content = files.filter((f) => f.path !== MANIFEST_NAME);
  const raw = (list: { path: string; bytes: Uint8Array }[]) => buildRawZip(list.map((f) => ({ name: f.path, data: f.bytes })));
  const ws = await seededWorkspace({ store: new MemoryStore(), wsId: 'ws-' + crypto.randomUUID() });
  const before = stateOf(ws);
  const tampered = content.map((f) => (f.path === 'src/a.js' ? { ...f, bytes: bytes('export const a = "evil";\n') } : f));
  const duplicate = JSON.parse(new TextDecoder().decode(manifest.bytes));
  duplicate.files[1] = duplicate.files[0];
  const problems: string[] = [];
  const attempts: [string, { path: string; bytes: Uint8Array }[]][] = [
    ['modified file', [...tampered, manifest]],
    ['extra file', [...content, { path: 'injected.js', bytes: bytes('x') }, manifest]],
    ['missing file', [...content.slice(1), manifest]],
    ['duplicate manifest record', [...content, { ...manifest, bytes: bytes(JSON.stringify(duplicate)) }]],
  ];
  for (const [name, list] of attempts) {
    try { await importZip(ws, await raw(list)); problems.push(`${name}: accepted`); } catch (e) { if (!(e instanceof VfsError && e.code === 'INVALID_ARCHIVE')) problems.push(`${name}: wrong error ${String(e)}`); }
  }
  eq(problems, [], 'manifest tamper detection');
  eq(stateOf(ws), before, 'workspace untouched');
});

test('zip: ordinary filenames are preserved as manifest keys', async (_e, ctx) => {
  const ws = await openWs(ctx);
  const repetitive = new Uint8Array(1024 * 1024 + 1);
  await ws.commit([
    { type: 'put', path: 'constructor', bytes: bytes('ordinary file') },
    { type: 'put', path: 'repeated.bin', bytes: repetitive },
  ]);
  const archive = await exportZip(ws);
  const other = await Workspace.open(new MemoryStore(), { workspaceId: crypto.randomUUID() });
  const imported = await importZip(other, archive);
  assert(imported.verified, 'archive manifest verifies');
  eq(other.allPaths(), ['constructor', 'repeated.bin'], 'filename and highly compressible file survive restore');
  eq((await other.readText('constructor')).text, 'ordinary file', 'bytes survive restore');
});

test('zip: restore preview distinguishes unavailable and empty exclusion metadata', async (_e, ctx) => {
  const plain = await planImport(await writeZip([{ path: 'plain.txt', bytes: bytes('plain') }]));
  eq([plain.verified, plain.excluded], [false, null], 'plain ZIP has no exclusion metadata');
  eq(plain.files.map(({ path, bytes }) => [path, bytes.byteLength]), [['plain.txt', 5]], 'plain ZIP exposes file sizes');

  const src = await seededWorkspace(ctx);
  const empty = await planImport(await exportZip(src));
  eq([empty.verified, empty.excluded], [true, []], 'workspace explicitly declares an empty exclusion list');
  const files = await readZip(await exportZip(src));
  const entries = files.map((file) => {
    if (file.path !== MANIFEST_NAME) return file;
    const manifest = JSON.parse(td.decode(file.bytes));
    manifest.excluded = [7];
    return { ...file, bytes: bytes(JSON.stringify(manifest)) };
  });
  const malformed = await planImport(await writeZip(entries));
  eq([malformed.verified, malformed.excluded], [true, null], 'invalid optional metadata is unavailable without affecting file verification');
});

test('zip: a case collision with existing files fails the whole import atomically', async (_e, ctx) => {
  const ws = await openWs(ctx);
  await ws.writeFile('Readme.md', bytes('original'));
  const before = stateOf(ws);
  const zip = await writeZip([{ path: 'first.txt', bytes: bytes('1') }, { path: 'README.md', bytes: bytes('collides') }]);
  await rejectsWith('CASE_COLLISION', importZip(ws, zip), 'collision');
  eq(stateOf(ws), before, 'first.txt was not applied either');
});

test('zip: workspace caps apply to imports atomically', async (_e, ctx) => {
  const ws = await openWs(ctx, { maxFiles: 2 });
  const zip = await writeZip([{ path: 'a', bytes: bytes('1') }, { path: 'b', bytes: bytes('2') }, { path: 'c', bytes: bytes('3') }]);
  await rejectsWith('LIMIT_EXCEEDED', importZip(ws, zip), 'file cap');
  eq(ws.allPaths(), [], 'nothing imported');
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
