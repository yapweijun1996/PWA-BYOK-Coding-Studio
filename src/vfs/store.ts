import { VfsError } from './errors';

/**
 * Low-level key/value storage. Keys look like "manifest", "snap/0000000003", "blob/ab/abcdef...".
 * Contract every implementation must satisfy:
 *  - put() replaces the whole value atomically: a reader sees the old value or the new one, never a mix.
 *  - get() returns null for a missing key.
 *  - delete() of a missing key is a no-op.
 *  - list(prefix) returns every key that starts with prefix, recursively, in any order.
 */
export interface Store {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export class MemoryStore implements Store {
  private readonly map = new Map<string, Uint8Array>();
  async get(key: string) {
    const v = this.map.get(key);
    return v ? v.slice() : null;
  }
  async put(key: string, bytes: Uint8Array) {
    this.map.set(key, bytes.slice());
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async list(prefix: string) {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix));
  }
}

/** Origin Private File System store (PRD FS-01). One directory per workspace. */
export class OpfsStore implements Store {
  private constructor(
    private readonly root: FileSystemDirectoryHandle,
    private readonly parent: FileSystemDirectoryHandle,
    private readonly dirName: string,
  ) {}

  static async open(workspaceDir: string): Promise<OpfsStore> {
    if (!navigator.storage?.getDirectory) throw new VfsError('IO', 'OPFS is not available in this browser');
    const parent = await navigator.storage.getDirectory();
    const root = await parent.getDirectoryHandle(workspaceDir, { create: true });
    return new OpfsStore(root, parent, workspaceDir);
  }

  private async dirFor(segments: string[], create: boolean): Promise<FileSystemDirectoryHandle | null> {
    let dir = this.root;
    for (const s of segments) {
      try {
        dir = await dir.getDirectoryHandle(s, { create });
      } catch (e) {
        if (!create && (e as DOMException).name === 'NotFoundError') return null;
        throw e;
      }
    }
    return dir;
  }

  async get(key: string) {
    const parts = key.split('/');
    const name = parts.pop() as string;
    const dir = await this.dirFor(parts, false);
    if (!dir) return null;
    try {
      const fh = await dir.getFileHandle(name);
      return new Uint8Array(await (await fh.getFile()).arrayBuffer());
    } catch (e) {
      if ((e as DOMException).name === 'NotFoundError') return null;
      throw e;
    }
  }

  async put(key: string, bytes: Uint8Array) {
    const parts = key.split('/');
    const name = parts.pop() as string;
    const dir = (await this.dirFor(parts, true)) as FileSystemDirectoryHandle;
    const fh = await dir.getFileHandle(name, { create: true });
    // createWritable() writes to a swap file; close() swaps it in, so the replace is atomic.
    const w = await fh.createWritable();
    try {
      await w.write(bytes as BufferSource);
      await w.close();
    } catch (error) {
      // Release the writable/file lock if write or close failed.
      try {
        const writable = w as FileSystemWritableFileStream & { abort?: () => Promise<void> };
        if (typeof writable.abort === 'function') await writable.abort();
        else await w.close();
      } catch {
        try { await w.close(); } catch { /* best-effort cleanup */ }
      }
      throw error;
    }
  }

  async delete(key: string) {
    const parts = key.split('/');
    const name = parts.pop() as string;
    const dir = await this.dirFor(parts, false);
    if (!dir) return;
    try {
      await dir.removeEntry(name);
    } catch (e) {
      if ((e as DOMException).name !== 'NotFoundError') throw e;
    }
  }

  async list(prefix: string) {
    const out: string[] = [];
    const walk = async (dir: FileSystemDirectoryHandle, base: string) => {
      for await (const [name, handle] of dir.entries()) {
        const key = base + name;
        if (handle.kind === 'directory') await walk(handle as FileSystemDirectoryHandle, key + '/');
        else if (key.startsWith(prefix)) out.push(key);
      }
    };
    await walk(this.root, '');
    return out;
  }

  /** Remove the whole workspace directory (used by tests and by project delete). */
  async destroy() {
    await this.parent.removeEntry(this.dirName, { recursive: true });
  }
}

/** True when this browser can do the atomic OPFS write we rely on (Safari before 26 cannot: no createWritable on the main thread). */
export function opfsWritesSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.storage?.getDirectory &&
    typeof FileSystemFileHandle !== 'undefined' &&
    'createWritable' in FileSystemFileHandle.prototype
  );
}

/**
 * IndexedDB store, the fallback where OPFS writes are unavailable. One database per workspace, one object store.
 * A single-key put runs in one transaction, so it is atomic; the manifest commit protocol therefore works unchanged.
 */
export class IdbStore implements Store {
  private constructor(
    private readonly db: IDBDatabase,
    private readonly dbName: string,
  ) {}

  static async open(workspaceDir: string): Promise<IdbStore> {
    if (typeof indexedDB === 'undefined') throw new VfsError('IO', 'IndexedDB is not available in this browser');
    const dbName = 'byok-vfs-' + workspaceDir;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new VfsError('IO', 'cannot open IndexedDB: ' + String(req.error?.message ?? req.error)));
      req.onblocked = () => reject(new VfsError('IO', 'IndexedDB open is blocked by another tab'));
    });
    return new IdbStore(db, dbName);
  }

  private run<T>(mode: IDBTransactionMode, fn: (os: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req.result); // resolve only after the transaction committed
      tx.onerror = () => reject(new VfsError('IO', 'IndexedDB error: ' + String(tx.error?.message ?? tx.error)));
      tx.onabort = () => reject(new VfsError('IO', 'IndexedDB transaction aborted: ' + String(tx.error?.message ?? tx.error)));
    });
  }

  async get(key: string) {
    const v = await this.run<unknown>('readonly', (os) => os.get(key));
    return v instanceof Uint8Array ? v.slice() : v instanceof ArrayBuffer ? new Uint8Array(v) : null;
  }
  async put(key: string, bytes: Uint8Array) {
    await this.run('readwrite', (os) => os.put(bytes.slice(), key));
  }
  async delete(key: string) {
    await this.run('readwrite', (os) => os.delete(key));
  }
  async list(prefix: string) {
    const keys = await this.run<IDBValidKey[]>('readonly', (os) => os.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff')));
    return keys.map(String);
  }
  /** Release this handle without deleting data (workspace listing and tests). */
  close(): void {
    this.db.close();
  }
  /** Delete the whole workspace database (tests, project delete). */
  async destroy() {
    this.db.close();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(this.dbName);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(new VfsError('IO', 'cannot delete IndexedDB database: ' + String(req.error?.message ?? req.error)));
      req.onblocked = () => reject(new VfsError('IO', 'cannot delete IndexedDB database: blocked by another open connection'));
    });
  }
}

export type StoreKind = 'opfs' | 'idb';
export interface OpenedStore {
  store: Store & { destroy(): Promise<void> };
  kind: StoreKind;
  /** Why OPFS was not used, when kind is 'idb'. */
  reason?: string;
}

/** Reopen the backend that owns the manifest. An unreadable store is not proof of absence. */
export async function openWorkspaceStore(id: string): Promise<OpenedStore> {
  let opfs = false;
  if (navigator.storage?.getDirectory) {
    const root = await navigator.storage.getDirectory();
    try {
      const dir = await root.getDirectoryHandle(id);
      await dir.getFileHandle('manifest');
      opfs = true;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
  }
  const databases = await globalThis.indexedDB?.databases?.();
  if (globalThis.indexedDB && (!databases || databases.some((db) => db.name === `byok-vfs-${id}`))) {
    const store = await IdbStore.open(id);
    let selected = false;
    try {
      if (await store.get('manifest')) {
        if (opfs) throw new VfsError('CONFLICT', 'Workspace exists in OPFS and IndexedDB. Back up both copies before choosing a version.');
        selected = true;
        return { store, kind: 'idb', reason: 'Existing IndexedDB workspace' };
      }
    } finally {
      if (!selected) store.close();
    }
  }
  if (opfs) {
    if (!opfsWritesSupported()) throw new VfsError('IO', 'Existing OPFS workspace requires a browser with writable OPFS.');
    return { store: await OpfsStore.open(id), kind: 'opfs' };
  }
  return openBestStore(id);
}

/** Choose storage for a new workspace only. Use openWorkspaceStore for a stable id. */
export async function openBestStore(workspaceDir: string, opts: { forceIdb?: boolean } = {}): Promise<OpenedStore> {
  if (!opts.forceIdb && opfsWritesSupported()) {
    try {
      return { store: await OpfsStore.open(workspaceDir), kind: 'opfs' };
    } catch (opfsError) {
      const opfsMessage = opfsError instanceof Error ? opfsError.message : String(opfsError);
      try {
        return { store: await IdbStore.open(workspaceDir), kind: 'idb', reason: `OPFS open failed: ${opfsMessage}` };
      } catch (idbError) {
        const idbMessage = idbError instanceof Error ? idbError.message : String(idbError);
        throw new VfsError('IO', `OPFS failed (${opfsMessage}) and IndexedDB fallback failed (${idbMessage})`);
      }
    }
  }
  const reason = opts.forceIdb ? 'forced' : 'this browser has no OPFS createWritable (Safari before 26)';
  return { store: await IdbStore.open(workspaceDir), kind: 'idb', reason };
}
