import { VfsError } from './errors';
import { sha256Hex } from './hash';
import { collisionKey, normalizePath } from './path';
import type { Store } from './store';

export interface FileEntry {
  hash: string;
  size: number;
  mtime: number;
}
interface Manifest {
  schema: 1;
  workspaceId: string;
  revision: number;
  files: Record<string, FileEntry>;
  undo?: { revision: number; files: Record<string, FileEntry> };
}
interface SnapshotRecord {
  revision: number;
  label: string;
  createdAt: number;
  files: Record<string, FileEntry>;
}
export interface Limits {
  maxFileBytes: number;
  maxFiles: number;
  maxWorkspaceBytes: number;
}
/** Provisional caps from PRD NF-06. */
export const DEFAULT_LIMITS: Limits = { maxFileBytes: 10 * 1024 * 1024, maxFiles: 5000, maxWorkspaceBytes: 100 * 1024 * 1024 };

export type Op =
  /** expectHash: a string means "the file must currently have this hash", null means "the file must not exist". */
  | { type: 'put'; path: string; bytes: Uint8Array; expectHash?: string | null }
  | { type: 'delete'; path: string; expectHash?: string }
  | { type: 'move'; from: string; to: string };

export interface Change {
  path: string;
  before: string | null;
  after: string | null;
}
export interface CommitResult {
  revision: number;
  changes: Change[];
}
interface CommitOptions {
  baseRevision?: number;
  signal?: AbortSignal;
  trackUndo?: boolean;
}
export interface DirEntry {
  name: string;
  type: 'file' | 'dir';
  size?: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const blobKey = (hash: string) => `blob/${hash.slice(0, 2)}/${hash}`;
const copyFiles = (files?: Record<string, FileEntry>): Record<string, FileEntry> =>
  Object.assign(Object.create(null) as Record<string, FileEntry>, files);
const snapKey = (rev: number) => `snap/${String(rev).padStart(10, '0')}`;

/**
 * A workspace is a manifest (path -> content hash) over a content-addressed blob store (PRD FS-01, FS-03).
 *
 * Commit protocol: (1) write new blobs (immutable, so harmless if we crash), (2) atomically replace the manifest.
 * The manifest write is the single commit point. A crash before it leaves only unreferenced blobs, which
 * recovery removes. A commit never exposes a half-applied batch.
 */
export class Workspace {
  private manifest: Manifest;
  private blobs: Set<string>;
  private chain: Promise<unknown> = Promise.resolve();
  /** Hashes referenced by the manifest whose blob is missing from storage, found while opening. */
  readonly missingBlobs: string[] = [];
  /** Number of unreferenced blobs removed while opening (crash leftovers). */
  readonly recoveredOrphans: number;

  private constructor(
    private readonly store: Store,
    readonly id: string,
    private readonly limits: Limits,
    manifest: Manifest,
    blobs: Set<string>,
    recovered: number,
  ) {
    this.manifest = manifest;
    this.blobs = blobs;
    this.recoveredOrphans = recovered;
  }

  static async open(store: Store, opts: { workspaceId: string; limits?: Partial<Limits> }): Promise<Workspace> {
    const limits = { ...DEFAULT_LIMITS, ...opts.limits };
    // Recovery must run under the same lock as commits, or it could delete another tab's staged blob.
    const lockName = `byok-ws:${opts.workspaceId}`;
    const run = async () => {
      let manifest = await Workspace.loadManifest(store);
      if (!manifest) {
        manifest = { schema: 1, workspaceId: opts.workspaceId, revision: 0, files: copyFiles() };
        await store.put('manifest', enc.encode(JSON.stringify(manifest)));
      }
      const blobs = new Set(await store.list('blob/'));
      const referenced = await Workspace.referencedKeys(store, manifest);
      const missing = Object.values(manifest.files).map((f) => f.hash).filter((h) => !blobs.has(blobKey(h)));
      let removed = 0;
      for (const k of [...blobs]) {
        if (!referenced.has(k)) {
          await store.delete(k);
          blobs.delete(k);
          removed++;
        }
      }
      const ws = new Workspace(store, opts.workspaceId, limits, manifest, blobs, removed);
      ws.missingBlobs.push(...missing);
      return ws;
    };
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    return locks ? locks.request(lockName, run) : run();
  }

  private static async loadManifest(store: Store): Promise<Manifest | null> {
    const raw = await store.get('manifest');
    if (!raw) return null;
    try {
      const m = JSON.parse(dec.decode(raw)) as Manifest;
      if (m.schema !== 1 || typeof m.revision !== 'number' || !m.files || typeof m.files !== 'object' || Array.isArray(m.files)) throw new Error('bad shape');
      m.files = copyFiles(m.files);
      if (m.undo !== undefined) {
        if (!m.undo || !Number.isSafeInteger(m.undo.revision) || m.undo.revision < 0 || m.undo.revision >= m.revision
          || !m.undo.files || typeof m.undo.files !== 'object' || Array.isArray(m.undo.files)) throw new Error('bad undo record');
        m.undo.files = copyFiles(m.undo.files);
      }
      return m;
    } catch (e) {
      // Never overwrite a manifest we cannot parse: that would destroy the user's project.
      throw new VfsError('IO', `manifest is corrupt: ${(e as Error).message}`);
    }
  }

  private static async snapshotRecords(store: Store): Promise<SnapshotRecord[]> {
    const out: SnapshotRecord[] = [];
    for (const k of (await store.list('snap/')).sort()) {
      const raw = await store.get(k);
      if (raw) out.push(JSON.parse(dec.decode(raw)) as SnapshotRecord);
    }
    return out;
  }

  /** Blob keys that must be kept: everything the manifest or any snapshot references. */
  private static async referencedKeys(store: Store, manifest: Manifest): Promise<Set<string>> {
    const keys = new Set<string>();
    for (const f of Object.values(manifest.files)) keys.add(blobKey(f.hash));
    for (const f of Object.values(manifest.undo?.files ?? {})) keys.add(blobKey(f.hash));
    for (const s of await Workspace.snapshotRecords(store)) for (const f of Object.values(s.files)) keys.add(blobKey(f.hash));
    return keys;
  }

  get revision(): number {
    return this.manifest.revision;
  }

  get undoRevision(): number | undefined {
    return this.manifest.undo?.revision;
  }

  /** Re-read the manifest (another tab may have committed). Reads use the last loaded manifest until refreshed. */
  async refresh(): Promise<void> {
    const m = await Workspace.loadManifest(this.store);
    if (m) this.manifest = m;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const run = () => (locks ? locks.request(`byok-ws:${this.id}`, fn) : fn());
    const next = this.chain.then(run, run) as Promise<T>;
    this.chain = next.catch(() => undefined);
    return next;
  }

  private checkRevision(expected?: number): void {
    if (expected !== undefined && expected !== this.revision) {
      throw new VfsError('CONFLICT', `workspace is at revision ${this.revision}, caller expected ${expected}`);
    }
  }

  private async publish(files: Manifest['files'], changes: Change[], trackUndo?: boolean): Promise<CommitResult> {
    // Publish the undo pointer with the files, so a failed commit cannot replace it.
    const undo = trackUndo ? (changes.length ? { revision: this.revision, files: this.manifest.files } : this.manifest.undo) : undefined;
    const next: Manifest = { ...this.manifest, revision: this.revision + 1, files, undo };
    await this.store.put('manifest', enc.encode(JSON.stringify(next)));
    this.manifest = next;
    return { revision: next.revision, changes };
  }

  // ---------- reads ----------

  stat(path: string): { type: 'file'; size: number; hash: string; mtime: number } | { type: 'dir' } | null {
    const p = normalizePath(path, { allowRoot: true });
    if (p === '') return { type: 'dir' };
    const f = this.manifest.files[p];
    if (f) return { type: 'file', size: f.size, hash: f.hash, mtime: f.mtime };
    const prefix = p + '/';
    for (const k of Object.keys(this.manifest.files)) if (k.startsWith(prefix)) return { type: 'dir' };
    return null;
  }

  list(dir = ''): DirEntry[] {
    const d = normalizePath(dir, { allowRoot: true });
    if (d !== '' && this.manifest.files[d]) throw new VfsError('INVALID_PATH', `${d} is a file, not a directory`);
    const prefix = d === '' ? '' : d + '/';
    const seen = new Map<string, DirEntry>();
    for (const [k, f] of Object.entries(this.manifest.files)) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash === -1) seen.set(rest, { name: rest, type: 'file', size: f.size });
      else if (!seen.has(rest.slice(0, slash))) seen.set(rest.slice(0, slash), { name: rest.slice(0, slash), type: 'dir' });
    }
    if (d !== '' && seen.size === 0) throw new VfsError('NOT_FOUND', `no such directory: ${d}`);
    return [...seen.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  }

  allPaths(): string[] {
    return Object.keys(this.manifest.files).sort();
  }

  async readBytes(path: string): Promise<{ bytes: Uint8Array; hash: string; revision: number }> {
    const p = normalizePath(path);
    const entry = this.manifest.files[p];
    if (!entry) throw new VfsError('NOT_FOUND', `no such file: ${p}`);
    const bytes = await this.store.get(blobKey(entry.hash));
    if (!bytes) throw new VfsError('IO', `blob missing for ${p}`);
    if ((await sha256Hex(bytes)) !== entry.hash) throw new VfsError('IO', `content hash mismatch for ${p} (storage corrupt)`);
    return { bytes, hash: entry.hash, revision: this.manifest.revision };
  }

  async readText(path: string): Promise<{ text: string; hash: string; revision: number }> {
    const { bytes, hash, revision } = await this.readBytes(path);
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), hash, revision };
    } catch {
      throw new VfsError('NOT_TEXT', `${path} is binary or not valid UTF-8`);
    }
  }

  usage(): { files: number; bytes: number } {
    const all = Object.values(this.manifest.files);
    return { files: all.length, bytes: all.reduce((n, f) => n + f.size, 0) };
  }

  // ---------- writes ----------

  /**
   * Apply a batch of operations atomically. Either every operation lands in one new revision or none does.
   * baseRevision: if given and not the current revision, fails with CONFLICT (stale editor or stale agent).
   */
  commit(ops: Op[], opts: CommitOptions = {}): Promise<CommitResult> {
    return this.exclusive(async () => {
      opts.signal?.throwIfAborted();
      await this.refresh(); // another tab may have advanced the manifest while we waited for the lock
      this.checkRevision(opts.baseRevision);
      const files = copyFiles(this.manifest.files);
      const changes = new Map<string, Change>();
      const newBlobs = new Map<string, Uint8Array>();
      const now = Date.now();
      const note = (path: string, before: string | null, after: string | null) => {
        const prev = changes.get(path);
        changes.set(path, { path, before: prev ? prev.before : before, after });
      };

      for (const op of ops) {
        if (op.type === 'put') {
          const p = normalizePath(op.path);
          this.checkTreeShape(files, p);
          if (op.expectHash !== undefined) {
            const cur = files[p]?.hash ?? null;
            if (cur !== op.expectHash) throw new VfsError('CONFLICT', `${p} changed since it was read`);
          }
          if (op.bytes.byteLength > this.limits.maxFileBytes) {
            throw new VfsError('LIMIT_EXCEEDED', `${p} is ${op.bytes.byteLength} bytes; limit is ${this.limits.maxFileBytes}`);
          }
          const hash = await sha256Hex(op.bytes);
          note(p, files[p]?.hash ?? null, hash);
          files[p] = { hash, size: op.bytes.byteLength, mtime: now };
          if (!this.blobs.has(blobKey(hash))) newBlobs.set(hash, op.bytes);
        } else if (op.type === 'delete') {
          const p = normalizePath(op.path);
          const cur = files[p];
          if (!cur) throw new VfsError('NOT_FOUND', `no such file: ${p}`);
          if (op.expectHash !== undefined && cur.hash !== op.expectHash) throw new VfsError('CONFLICT', `${p} changed since it was read`);
          note(p, cur.hash, null);
          delete files[p];
        } else {
          const from = normalizePath(op.from);
          const to = normalizePath(op.to);
          const src = files[from];
          if (!src) throw new VfsError('NOT_FOUND', `no such file: ${from}`);
          if (files[to]) throw new VfsError('CONFLICT', `destination exists: ${to}`);
          delete files[from];
          this.checkTreeShape(files, to);
          note(from, src.hash, null);
          note(to, null, src.hash);
          files[to] = { ...src, mtime: now };
        }
      }

      const all = Object.values(files);
      if (all.length > this.limits.maxFiles) throw new VfsError('LIMIT_EXCEEDED', `more than ${this.limits.maxFiles} files`);
      const total = all.reduce((n, f) => n + f.size, 0);
      if (total > this.limits.maxWorkspaceBytes) throw new VfsError('LIMIT_EXCEEDED', `workspace would exceed ${this.limits.maxWorkspaceBytes} bytes`);

      // Step 1: blobs. Immutable and content-addressed, so a crash here only leaves unreferenced blobs.
      for (const [hash, bytes] of newBlobs) {
        await this.store.put(blobKey(hash), bytes);
        this.blobs.add(blobKey(hash));
      }
      // Step 2: the commit point. Atomic replace of the manifest.
      opts.signal?.throwIfAborted();
      return this.publish(files, [...changes.values()].filter((c) => c.before !== c.after), opts.trackUndo);
    });
  }

  writeFile(path: string, bytes: Uint8Array, { expectHash, ...opts }: CommitOptions & { expectHash?: string | null } = {}): Promise<CommitResult> {
    return this.commit([{ type: 'put', path, bytes, expectHash }], opts);
  }

  private checkTreeShape(files: Record<string, FileEntry>, p: string): void {
    const key = collisionKey(p);
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (files[parent]) throw new VfsError('INVALID_PATH', `${parent} is a file, cannot create ${p} inside it`);
    }
    for (const k of Object.keys(files)) {
      if (k === p) continue;
      if (collisionKey(k) === key) throw new VfsError('CASE_COLLISION', `${p} collides with existing ${k} (names differ only by letter case)`);
      if (k.startsWith(p + '/')) throw new VfsError('INVALID_PATH', `${p} is a directory, cannot write a file there`);
    }
  }

  // ---------- snapshots (PRD ED-07) ----------

  snapshot(label: string, baseRevision?: number): Promise<number> {
    return this.exclusive(async () => {
      await this.refresh();
      this.checkRevision(baseRevision);
      const rec: SnapshotRecord = { revision: this.manifest.revision, label, createdAt: Date.now(), files: { ...this.manifest.files } };
      await this.store.put(snapKey(rec.revision), enc.encode(JSON.stringify(rec)));
      return rec.revision;
    });
  }

  async listSnapshots(): Promise<{ revision: number; label: string; createdAt: number; files: number }[]> {
    return (await Workspace.snapshotRecords(this.store)).map((s) => ({ revision: s.revision, label: s.label, createdAt: s.createdAt, files: Object.keys(s.files).length }));
  }

  history() {
    return this.exclusive(async () => {
      await this.refresh();
      return { revision: this.revision, undoRevision: this.undoRevision, snapshots: await this.listSnapshots() };
    });
  }

  /** Restoring never rewrites history: it creates a new revision whose files equal the snapshot's. */
  restore(snapshotRevision: number, opts: Pick<CommitOptions, 'baseRevision' | 'trackUndo'> = {}): Promise<CommitResult> {
    return this.exclusive(async () => {
      await this.refresh();
      this.checkRevision(opts.baseRevision);
      const raw = await this.store.get(snapKey(snapshotRevision));
      if (!raw) throw new VfsError('NOT_FOUND', `no snapshot at revision ${snapshotRevision}`);
      const snap = JSON.parse(dec.decode(raw)) as SnapshotRecord;
      return this.restoreFiles(snap.files, opts.trackUndo);
    });
  }

  undo(baseRevision: number): Promise<CommitResult> {
    return this.exclusive(async () => {
      await this.refresh();
      if (!Number.isSafeInteger(baseRevision)) throw new VfsError('CONFLICT', 'undo requires the confirmed workspace revision');
      this.checkRevision(baseRevision);
      if (!this.manifest.undo) throw new VfsError('NOT_FOUND', 'no undo available at this revision');
      return this.restoreFiles(this.manifest.undo.files, true);
    });
  }

  private async restoreFiles(target: Manifest['files'], trackUndo?: boolean): Promise<CommitResult> {
    const files = copyFiles(target);
    const blobs = new Set(await this.store.list('blob/'));
    for (const [path, entry] of Object.entries(files)) {
      if (!blobs.has(blobKey(entry.hash))) throw new VfsError('IO', `missing checkpoint data for ${path}`);
      if (entry.size > this.limits.maxFileBytes) throw new VfsError('LIMIT_EXCEEDED', `${path} exceeds the file limit`);
    }
    if (Object.keys(files).length > this.limits.maxFiles
      || Object.values(files).reduce((total, entry) => total + entry.size, 0) > this.limits.maxWorkspaceBytes) {
      throw new VfsError('LIMIT_EXCEEDED', 'checkpoint exceeds workspace limits');
    }
    const changes: Change[] = [];
    const paths = new Set([...Object.keys(this.manifest.files), ...Object.keys(files)]);
    for (const path of paths) {
      const before = this.manifest.files[path]?.hash ?? null;
      const after = files[path]?.hash ?? null;
      if (before !== after) changes.push({ path, before, after });
    }
    return this.publish(files, changes, trackUndo);
  }

  /** Delete blobs no manifest or snapshot references. Runs under the write lock. */
  gc(): Promise<number> {
    return this.exclusive(async () => {
      await this.refresh();
      const referenced = await Workspace.referencedKeys(this.store, this.manifest);
      let removed = 0;
      for (const k of [...this.blobs]) {
        if (!referenced.has(k)) {
          await this.store.delete(k);
          this.blobs.delete(k);
          removed++;
        }
      }
      return removed;
    });
  }
}

/** Browser storage quota, where the browser exposes it (PRD FS-06). */
export async function storageEstimate(): Promise<{ usage?: number; quota?: number } | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
  const e = await navigator.storage.estimate();
  const out: { usage?: number; quota?: number } = {};
  if (e.usage !== undefined) out.usage = e.usage;
  if (e.quota !== undefined) out.quota = e.quota;
  return out;
}

/** Ask the browser not to evict this origin's storage. Not a guarantee; iOS behaviour is unconfirmed, so report the result honestly. */
export async function requestPersistence(): Promise<'granted' | 'denied' | 'unsupported'> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) return 'unsupported';
  if (navigator.storage.persisted && (await navigator.storage.persisted())) return 'granted';
  return (await navigator.storage.persist()) ? 'granted' : 'denied';
}

export type QuotaLevel = 'ok' | 'warn' | 'critical' | 'unknown';
/** Turn a storage estimate into a UI-ready level (UI/UX design section 6: warn before data loss, never delete by default). */
export function quotaStatus(est: { usage?: number; quota?: number } | null, warnAt = 0.8, criticalAt = 0.95): { level: QuotaLevel; fraction: number | null } {
  if (!est || !est.quota || est.usage === undefined) return { level: 'unknown', fraction: null };
  const fraction = est.usage / est.quota;
  return { level: fraction >= criticalAt ? 'critical' : fraction >= warnAt ? 'warn' : 'ok', fraction };
}
