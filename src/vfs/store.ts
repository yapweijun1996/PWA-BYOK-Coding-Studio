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
    await w.write(bytes as BufferSource);
    await w.close();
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
